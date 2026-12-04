// hub: git hosting for one team, where the database is the server.
//
// One hub belongs to one team. Its projects (git repositories) sit at the top
// level, addressed by name (/<project>), and its people and agents are the
// team's members:
//
//   person          someone who signed in: one identity per name
//   member          who is on the team: owners manage the hub, members push
//                   to every project (people and agents alike)
//   agent           an agent: an identity of its own, whose home is the
//                   project with its name
//   agent_secret    (private) an agent's token, for owners to launch it with
//   project         a repository
//   git_ref         branch and tag pointers of a project (refs/heads/main -> oid)
//   git_object      content-addressed git objects of a project
//   object_chunk    bodies of objects larger than one chunk, split in order
//   presence        which connected clients follow which project right now
//   project_size    how many bytes of git objects each project stores
//   github_link     the GitHub organization (or user) the hub mirrors
//   ref_sync        where GitHub had each mirrored ref at the last sync
//
// Reducers are the only write path, so every push is checked here: the
// caller must be on the team (or be the agent whose home it is), every object
// must hash to its id, and a ref only moves if the caller saw its current
// value (compare-and-swap) and, unless forced, the move is a fast-forward.
import { schema, table, t, Router, SenderError, SyncResponse, type InferSchema, type ReducerCtx } from 'spacetimedb/server';
import { Identity, Timestamp } from 'spacetimedb';
import { Sha1, objectHeader } from './sha1';
import { CHUNK_SIZE, PRESENCE_STALE_SECONDS, canPush, commitParents, isMember, isOwner, objectKey, readObject, refKey } from './store';
import { renderUi } from './ui';
import { ApiError, parseQuery, renderApi, templateFiles } from './workspace';
import { addFiles, appendTurns, type NewObject } from './chat';
import { commitFiles, instantiate } from './space';
import { BUILTIN_TEMPLATE } from './spacetemplate';
import { OLDEST_PROTOCOL, PROTOCOL } from './protocol';

const MAX_OBJECT_SIZE = 100 * 1024 * 1024;
// Fetch windows are cut on `pos`, a running total of row weights per project.
const ROW_OVERHEAD = 64;

const person = table(
  { name: 'person', public: true },
  {
    identity: t.identity().primaryKey(),
    name: t.string().unique(),
    createdAt: t.timestamp(),
  }
);

// The team. A person who signed in but is not here can read, not push.
const member = table(
  { name: 'member', public: true },
  {
    name: t.string().primaryKey(), // a person or an agent
    kind: t.string(), // person | agent
    role: t.string(), // owner | member
    addedBy: t.string(),
    addedAt: t.timestamp(),
  }
);

const project = table(
  { name: 'project', public: true },
  {
    id: t.u64().primaryKey().autoInc(),
    name: t.string().unique(),
    description: t.string(),
    defaultBranch: t.string(),
    objectCount: t.u64(),
    objectPos: t.u64(),
    createdBy: t.string(),
    createdAt: t.timestamp(),
    pushedAt: t.timestamp(),
  }
);

const gitRef = table(
  { name: 'git_ref', public: true },
  {
    id: t.u64().primaryKey().autoInc(),
    key: t.string().unique(),
    projectId: t.u64().index('btree'),
    name: t.string(),
    oid: t.string(),
    updatedAt: t.timestamp(),
    updatedBy: t.identity(),
  }
);

const gitObject = table(
  {
    name: 'git_object',
    public: true,
    indexes: [{ accessor: 'byProjectPos', algorithm: 'btree', columns: ['projectId', 'pos'] }],
  },
  {
    id: t.u64().primaryKey().autoInc(),
    key: t.string().unique(),
    projectId: t.u64(),
    pos: t.u64(),
    oid: t.string(),
    kind: t.string(),
    size: t.u64(),
    chunks: t.u32(),
    data: t.byteArray(),
  }
);

const objectChunk = table(
  {
    name: 'object_chunk',
    public: true,
    indexes: [{ accessor: 'byProjectOid', algorithm: 'btree', columns: ['projectId', 'oid'] }],
  },
  {
    id: t.u64().primaryKey().autoInc(),
    key: t.string().unique(),
    projectId: t.u64(),
    oid: t.string(),
    idx: t.u32(),
    data: t.byteArray(),
  }
);

// Where a project was imported from (GitHub) and how the last import went.
// Written by the web service on behalf of an owner.
const projectImport = table(
  { name: 'project_import', public: true },
  {
    projectId: t.u64().primaryKey(),
    source: t.string(),
    status: t.string(), // running | done | failed
    message: t.string(),
    startedAt: t.timestamp(),
    updatedAt: t.timestamp(),
  }
);

// The hub's activity feed: every change, oldest first. Pages sort by `at`.
// Append-only: no reducer deletes a row, and the web service journals every
// row to disk (activityjournal.ts).
const activity = table(
  { name: 'activity', public: true },
  {
    id: t.u64().primaryKey().autoInc(),
    at: t.timestamp().index('btree'),
    projectId: t.u64().index('btree'), // the project; 0 for events about the hub (someone joining)
    path: t.string(), // the project's name at the time, or a person's or agent's; kept after a delete
    who: t.string(), // who did it: a person or an agent
    kind: t.string(), // person_joined, project_created, ref_updated, member_added, ...
    subject: t.string(), // ref name, GitHub source or a name
    oid: t.string(), // commit or tag the event points at
    count: t.u32(), // new commits in a push, or refs in an import
    text: t.string(), // commit subject, import message, what changed
  }
);

// One row per client connection that said which project (watchProject) or
// the whole hub (watchHub) it follows: `project watch`, `project sync --watch`,
// autosync, `hub sync` and running agents. The row goes with the connection
// (clientDisconnected). Clients repeat the call as a heartbeat; a row whose
// heartbeat stopped belongs to a connection the server never saw close, and
// is swept when the next client connects.
const presence = table(
  { name: 'presence', public: true },
  {
    connectionId: t.connectionId().primaryKey(),
    projectId: t.u64().index('btree'), // the project; 0 when following the whole hub
    who: t.string(),
    mode: t.string(), // watch | sync | autosync | agent
    branch: t.string(), // what sync and autosync keep current ("" for watch)
    since: t.timestamp(),
    seenAt: t.timestamp(),
    host: t.string(), // where a running agent runs, as it says
  }
);

// How much a project stores: the bytes of its git objects as git counts them
// (uncompressed), kept as objects arrive. Every project has a row from the
// start.
const projectSize = table(
  { name: 'project_size', public: true },
  {
    projectId: t.u64().primaryKey(),
    bytes: t.u64(),
  }
);

// An agent: an identity of its own, which pushes as itself. Its home is the
// project with its name, and while it is a member it pushes everywhere the
// team does. `hub agent run` launches it with its token.
const agent = table(
  { name: 'agent', public: true },
  {
    name: t.string().primaryKey(),
    identity: t.identity().unique(),
    description: t.string(),
    createdBy: t.string(),
    createdAt: t.timestamp(),
  }
);

// Private: only the module reads it, for owners (agentToken).
const agentSecret = table({ name: 'agent_secret' }, { name: t.string().primaryKey(), token: t.string() });

// The GitHub organization (or user) the hub mirrors: its public repositories
// become projects with the same names, kept in step by the web service, which
// syncs as the hub admin. GitHub to hub only. At most one row, key "hub".
const githubLink = table(
  { name: 'github_link', public: true },
  {
    key: t.string().primaryKey(),
    source: t.string(), // https://github.com/<login>
    status: t.string(), // requested | running | done | failed
    message: t.string(),
    requestedAt: t.timestamp(),
    updatedAt: t.timestamp(),
    syncedAt: t.timestamp(), // the last sync that finished (the epoch before one has)
    projects: t.u32(), // repositories mirrored at the last sync
  }
);

// Where GitHub had each ref of a mirrored project at the last sync. A ref
// that still holds that value has no work done here, so it follows GitHub,
// force pushes included; a ref that moved here only moves forward, and is
// left alone and marked diverged when GitHub went another way.
const refSync = table(
  { name: 'ref_sync', public: true },
  {
    key: t.string().primaryKey(), // "<projectId>:<ref>"
    projectId: t.u64().index('btree'),
    ref: t.string(),
    githubOid: t.string(),
    status: t.string(), // synced | diverged
    at: t.timestamp(),
  }
);

// The hub's settings, public so every client can show them: "name" and
// "description" (the team), "join" ("invite": owners add members; "open":
// everyone who signs in is a member) and "accounts" ("github" for sign-in
// with GitHub; no row is open sign-up). The admin's identity is in
// hub_secret, which is private.
const hubSetting = table({ name: 'hub_setting', public: true }, { key: t.string().primaryKey(), value: t.string() });
const hubSecret = table({ name: 'hub_secret' }, { key: t.string().primaryKey(), value: t.string() });

// People who signed in with GitHub: the GitHub account (by its id, which
// stays when the login is renamed), and the hub token the web service hands
// back whenever that account signs in again, on any machine. Private: only
// the admin (the server's own web service) reads or writes it.
const githubAccount = table(
  { name: 'github_account' },
  {
    githubId: t.u64().primaryKey(),
    login: t.string(), // the GitHub login at sign-up
    name: t.string().unique(),
    identity: t.identity().unique(),
    token: t.string(),
    createdAt: t.timestamp(),
  }
);

// A runner a person connected: a service that runs tasks and speaks the Worker Protocol
// (worker/1). Its token is sealed by the web service (AES-256-GCM with
// SPACEHUB_SECRET_KEY, kept out of /data). Private: only the admin (the web service) reads or writes it.
const runner = table(
  { name: 'runner' },
  {
    id: t.string().primaryKey(),
    owner: t.string().index('btree'), // the person who connected it
    name: t.string(),
    kind: t.string(), // what the runner says it is, a label only
    url: t.string(),
    sealedToken: t.string(),
    capabilities: t.string(), // JSON from GET /api/worker
    isDefault: t.bool(),
    connectedAt: t.timestamp(),
    checkedAt: t.timestamp(),
  }
);

// A task launched from a chat: which runner (and its address, to link it back after a reconnect), who
// launched it where, and a copy of its last result. Private, like runner.
const worker = table(
  { name: 'worker' },
  {
    taskId: t.string().primaryKey(),
    runnerId: t.string().index('btree'),
    runnerUrl: t.string(),
    launcher: t.string().index('btree'),
    project: t.string(),
    conversation: t.string(),
    title: t.string(),
    status: t.string(),
    result: t.string(), // JSON {summary, links, error}, copied when a turn ends
    createdAt: t.timestamp(),
    updatedAt: t.timestamp(),
  }
);

const spacetimedb = schema({
  person,
  member,
  project,
  gitRef,
  gitObject,
  objectChunk,
  projectImport,
  activity,
  presence,
  projectSize,
  agent,
  agentSecret,
  githubLink,
  refSync,
  hubSetting,
  hubSecret,
  githubAccount,
  runner,
  worker,
});
export default spacetimedb;

type Ctx = ReducerCtx<InferSchema<typeof spacetimedb>>;

const ObjectIn = t.object('ObjectIn', {
  oid: t.string(),
  kind: t.string(),
  data: t.byteArray(),
});

// Names of people and agents are GitHub logins, lowercased, so anyone's
// GitHub login is their name here.
const NAME = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/;
const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
// Project names are GitHub repository names, minus the few first path
// segments the server and the app need for themselves (/-/..., /v1/...).
const PROJECT_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;
const RESERVED_PROJECTS = new Set(['v1', 'healthz', 'favicon.ico', 'robots.txt']);
const OID = /^[0-9a-f]{40}$/;
const KINDS = new Set(['commit', 'tree', 'blob', 'tag']);
const ZERO_OID = '';

// The hub admin acting for the GitHub mirror (the web service's sync). Shown
// in the activity feed as "GitHub sync".
const SYNCER = '-github';

function isAdmin(ctx: Ctx) {
  return ctx.db.hubSecret.key.find('admin')?.value === ctx.sender.toHexString();
}

function isSyncer(ctx: Ctx) {
  return isAdmin(ctx) && !!ctx.db.githubLink.key.find('hub');
}

function requirePerson(ctx: Ctx) {
  const me = ctx.db.person.identity.find(ctx.sender);
  if (!me) throw new SenderError('not signed in yet: run hub auth login');
  return me;
}

// Who is calling: a person's name, an agent's name, or null.
function actorName(ctx: Ctx): string | null {
  return ctx.db.person.identity.find(ctx.sender)?.name ?? ctx.db.agent.identity.find(ctx.sender)?.name ?? null;
}

function requireActor(ctx: Ctx): string {
  const me = actorName(ctx);
  if (!me) throw new SenderError('no person or agent for this identity: run hub auth login');
  return me;
}

function requireOwner(ctx: Ctx) {
  const me = requireActor(ctx);
  if (!isOwner(ctx.db, me)) throw new SenderError('permission denied: only owners of this hub can do this');
  return me;
}

function requireProject(ctx: Ctx, name: string) {
  const row = ctx.db.project.name.find(name.trim());
  if (!row) throw new SenderError(`project "${name}" not found`);
  return row;
}

// Owner-only actions on a project: imports, mirror bookkeeping, delete.
function requireProjectAdmin(ctx: Ctx, name: string) {
  const row = requireProject(ctx, name);
  if (!isOwner(ctx.db, actorName(ctx)) && !isSyncer(ctx)) {
    throw new SenderError(`permission denied: only owners of this hub can change "${row.name}"`);
  }
  return row;
}

// Pushes: the team, and an agent to its home.
function requireWritable(ctx: Ctx, name: string) {
  const row = requireProject(ctx, name);
  if (canPush(ctx.db, row.name, actorName(ctx)) || isSyncer(ctx)) return row;
  throw new SenderError(`permission denied: you are not a member of this hub`);
}

function validRefName(name: string) {
  if (!name.startsWith('refs/') || name.length > 255) return false;
  if (name.endsWith('/') || name.endsWith('.') || name.endsWith('.lock')) return false;
  if (name.includes('..') || name.includes('//') || name.includes('@{')) return false;
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(name)) return false;
  return !name.split('/').some(part => part === '' || part.startsWith('.'));
}

const textDecoder = new TextDecoder('utf-8');
const IMPORT_STALE_MICROS = 3_600_000_000n;

interface ActivityIn {
  kind: string;
  at?: Timestamp;
  projectId?: bigint;
  path?: string;
  who?: string;
  subject?: string;
  oid?: string;
  count?: number;
  text?: string;
}

function logActivity(ctx: Ctx, e: ActivityIn) {
  ctx.db.activity.insert({
    id: 0n,
    at: e.at ?? ctx.timestamp,
    projectId: e.projectId ?? 0n,
    path: e.path ?? '',
    who: e.who ?? actorName(ctx) ?? (isAdmin(ctx) ? SYNCER : ''),
    kind: e.kind,
    subject: e.subject ?? '',
    oid: e.oid ?? '',
    count: e.count ?? 0,
    text: (e.text ?? '').slice(0, 300),
  });
}

// While a GitHub import runs its many ref updates are not logged one by
// one; the import's own events summarize them.
function importing(ctx: Ctx, projectId: bigint) {
  const row = ctx.db.projectImport.projectId.find(projectId);
  return !!row && row.status === 'running' && ctx.timestamp.microsSinceUnixEpoch - row.updatedAt.microsSinceUnixEpoch < IMPORT_STALE_MICROS;
}

// First line of a commit's (or annotated tag's) message.
function subjectOf(ctx: Ctx, projectId: bigint, oid: string) {
  const obj = readObject(ctx.db, projectId, oid);
  if (!obj) return '';
  const text = textDecoder.decode(obj.data.subarray(0, 64 * 1024));
  const split = text.indexOf('\n\n');
  return split >= 0 ? text.slice(split + 2).split('\n')[0].slice(0, 200) : '';
}

// Commits from `from` back to `to` along first parents (0 when unknown).
function firstParentDistance(ctx: Ctx, projectId: bigint, from: string, to: string, cap = 1000) {
  let oid = from;
  for (let n = 0; n < cap; n++) {
    if (oid === to) return n;
    const obj = readObject(ctx.db, projectId, oid);
    if (!obj || obj.kind !== 'commit') return 0;
    const parent = commitParents(obj.data)[0];
    if (!parent) return 0;
    oid = parent;
  }
  return 0;
}

function isAncestor(ctx: Ctx, projectId: bigint, ancestor: string, tip: string): boolean {
  const seen = new Set<string>([tip]);
  const queue = [tip];
  while (queue.length > 0) {
    const oid = queue.shift()!;
    if (oid === ancestor) return true;
    const obj = readObject(ctx.db, projectId, oid);
    if (!obj || obj.kind !== 'commit') continue;
    for (const parent of commitParents(obj.data)) {
      if (!seen.has(parent)) {
        seen.add(parent);
        queue.push(parent);
      }
    }
  }
  return false;
}

// Count `bytes` more for a project that is already counted.
function grow(ctx: Ctx, projectId: bigint, bytes: bigint) {
  const row = ctx.db.projectSize.projectId.find(projectId);
  if (row && bytes > 0n) ctx.db.projectSize.projectId.update({ ...row, bytes: row.bytes + bytes });
}

function insertObject(ctx: Ctx, sp: { id: bigint; objectCount: bigint; objectPos: bigint }, oid: string, kind: string, size: number, chunks: number, data: Uint8Array) {
  sp.objectCount += 1n;
  sp.objectPos += BigInt(data.length + ROW_OVERHEAD);
  ctx.db.gitObject.insert({
    id: 0n,
    key: objectKey(sp.id, oid),
    projectId: sp.id,
    pos: sp.objectPos,
    oid,
    kind,
    size: BigInt(size),
    chunks,
    data,
  });
}

// A new name for a person or an agent: free across both, and not a project
// of someone else (an agent's home takes its name).
function checkName(ctx: Ctx, name: string) {
  if (!NAME.test(name)) throw new SenderError('a name is 1-39 lowercase letters, digits or inner hyphens');
  if (RESERVED_PROJECTS.has(name)) throw new SenderError(`the name "${name}" is reserved`);
  if (ctx.db.person.name.find(name) || ctx.db.agent.name.find(name)) throw new SenderError(`the name "${name}" is taken`);
}

function setting(ctx: Ctx, key: string) {
  return ctx.db.hubSetting.key.find(key)?.value ?? '';
}

function putSetting(ctx: Ctx, key: string, value: string) {
  const row = ctx.db.hubSetting.key.find(key);
  if (row) ctx.db.hubSetting.key.update({ ...row, value });
  else ctx.db.hubSetting.insert({ key, value });
}

// A person joins: the first one owns the hub; on an open hub everyone after
// is a member; on an invite-only hub (the default) owners add them.
function addPerson(ctx: Ctx, identity: Identity, name: string) {
  checkName(ctx, name);
  ctx.db.person.insert({ identity, name, createdAt: ctx.timestamp });
  logActivity(ctx, { kind: 'person_joined', path: name, who: name });
  const owned = [...ctx.db.member.iter()].some(m => m.role === 'owner');
  const role = !owned ? 'owner' : setting(ctx, 'join') === 'open' ? 'member' : '';
  if (role) {
    ctx.db.member.insert({ name, kind: 'person', role, addedBy: name, addedAt: ctx.timestamp });
    logActivity(ctx, { kind: 'member_added', path: name, who: name, subject: name, text: role });
  }
}

// Where people come from: "open" (anyone registers a name) or "github" (sign
// in with a GitHub account, through the web service).
function accounts(ctx: Ctx) {
  return setting(ctx, 'accounts') || 'open';
}

export const registerPerson = spacetimedb.reducer({ name: t.string() }, (ctx, { name }) => {
  if (accounts(ctx) === 'github') {
    throw new SenderError('people on this hub sign in with GitHub: log in with gh auth login, then run hub auth login');
  }
  const existing = ctx.db.person.identity.find(ctx.sender);
  if (existing) throw new SenderError(`this identity is already "${existing.name}"`);
  const agent = ctx.db.agent.identity.find(ctx.sender);
  if (agent) throw new SenderError(`this identity is the agent "${agent.name}"`);
  addPerson(ctx, ctx.sender, name.trim().toLowerCase());
});

// A person leaves the hub: their sign-in, their place on the team and their
// runners (their activity stays). The last owner cannot leave. Their name is
// free again afterwards.
export const deletePerson = spacetimedb.reducer(ctx => {
  const name = requirePerson(ctx).name;
  const row = ctx.db.member.name.find(name);
  if (row?.role === 'owner' && [...ctx.db.member.iter()].filter(m => m.role === 'owner').length === 1) {
    throw new SenderError(`${name} is the last owner of this hub; make someone else an owner first`);
  }
  if (row) ctx.db.member.name.delete(name);
  for (const p of [...ctx.db.presence.iter()]) if (p.who === name) ctx.db.presence.connectionId.delete(p.connectionId);
  logActivity(ctx, { kind: 'person_left', path: name, who: name, subject: name });
  ctx.db.githubAccount.name.delete(name);
  // Their runners go (the tokens are theirs); their tasks stay, so the chats still show what was done.
  for (const r of [...ctx.db.runner.owner.filter(name)]) ctx.db.runner.id.delete(r.id);
  ctx.db.person.identity.delete(ctx.sender);
});

// ---------------------------------------------------------------- admin and settings

// The first identity to call this becomes the hub's admin, for good. The
// server's entrypoint calls it right after publishing, as the identity that
// owns the database, and refuses to start if someone else holds it.
export const claimAdmin = spacetimedb.reducer(ctx => {
  const admin = ctx.db.hubSecret.key.find('admin');
  if (admin) {
    if (admin.value !== ctx.sender.toHexString()) throw new SenderError('the hub admin is already another identity');
    return;
  }
  ctx.db.hubSecret.insert({ key: 'admin', value: ctx.sender.toHexString() });
});

function requireAdmin(ctx: Ctx) {
  if (!isAdmin(ctx)) throw new SenderError('permission denied: only the hub admin can do this');
}

// "open": anyone can register a name; "github": people sign in with a GitHub
// account and get its login as their name.
export const setAccounts = spacetimedb.reducer({ source: t.string() }, (ctx, { source }) => {
  requireAdmin(ctx);
  if (source !== 'open' && source !== 'github') throw new SenderError('accounts are "open" or "github"');
  putSetting(ctx, 'accounts', source);
});

// The team's name and description, and how people join ("invite" or
// "open"). The admin sets them at start (HUB_NAME, ...); owners change them
// later. Empty strings keep the current value.
export const setHub = spacetimedb.reducer(
  { name: t.string(), description: t.string(), join: t.string() },
  (ctx, { name, description, join }) => {
    if (!isAdmin(ctx)) requireOwner(ctx);
    const changed: string[] = [];
    if (name.trim() && name.trim() !== setting(ctx, 'name')) {
      if (name.trim().length > 60) throw new SenderError('a hub name is at most 60 characters');
      putSetting(ctx, 'name', name.trim());
      changed.push(`renamed the hub ${name.trim()}`);
    }
    if (description && description !== setting(ctx, 'description')) {
      putSetting(ctx, 'description', description.slice(0, 500));
      changed.push('changed the description');
    }
    if (join && join !== setting(ctx, 'join')) {
      if (join !== 'open' && join !== 'invite') throw new SenderError('join is "open" or "invite"');
      putSetting(ctx, 'join', join);
      changed.push(join === 'open' ? 'opened the hub to everyone who signs in' : 'made the hub invite-only');
    }
    if (changed.length && !isAdmin(ctx)) logActivity(ctx, { kind: 'hub_edited', text: changed.join(' and ') });
  }
);

// Make `identity` (a new identity whose token the admin holds) the person for
// the GitHub account `githubId`, named after its login. The web service calls
// this once it has checked the account with GitHub.
export const githubLinkPerson = spacetimedb.reducer(
  { githubId: t.u64(), login: t.string(), identity: t.string(), token: t.string() },
  (ctx, { githubId, login, identity: hex, token }) => {
    requireAdmin(ctx);
    if (githubId === 0n) throw new SenderError('invalid GitHub account id');
    if (!GITHUB_LOGIN.test(login)) throw new SenderError(`invalid GitHub login "${login}"`);
    const known = ctx.db.githubAccount.githubId.find(githubId);
    if (known) throw new SenderError(`that GitHub account is already "${known.name}"`);
    if (!/^(0x)?[0-9a-fA-F]{64}$/.test(hex)) throw new SenderError('identity must be 64 hex digits');
    if (!token || token.length > 4096) throw new SenderError('invalid token');
    const identity = Identity.fromString(hex.replace(/^0x/, '').toLowerCase());
    if (ctx.db.person.identity.find(identity) || ctx.db.agent.identity.find(identity)) throw new SenderError('that identity is already a person or an agent');
    const name = login.toLowerCase();
    addPerson(ctx, identity, name);
    ctx.db.githubAccount.insert({ githubId, login, name, identity, token, createdAt: ctx.timestamp });
  }
);

// ---------------------------------------------------------------- members

// Add a person or an agent to the team, or change their role.
export const addMember = spacetimedb.reducer({ name: t.string(), role: t.string() }, (ctx, { name: raw, role }) => {
  const me = requireOwner(ctx);
  const name = raw.trim().toLowerCase();
  const kind = ctx.db.person.name.find(name) ? 'person' : ctx.db.agent.name.find(name) ? 'agent' : '';
  if (!kind) throw new SenderError(`no person or agent named "${name}" (people sign in once before they are added)`);
  if (role !== 'owner' && role !== 'member') throw new SenderError('a role is "owner" or "member"');
  if (kind === 'agent' && role === 'owner') throw new SenderError('agents are members, not owners');
  const current = ctx.db.member.name.find(name);
  if (current?.role === role) return;
  if (current?.role === 'owner' && [...ctx.db.member.iter()].filter(m => m.role === 'owner').length === 1) {
    throw new SenderError(`${name} is the last owner; make someone else an owner first`);
  }
  if (current) ctx.db.member.name.update({ ...current, role });
  else ctx.db.member.insert({ name, kind, role, addedBy: me, addedAt: ctx.timestamp });
  logActivity(ctx, { kind: 'member_added', path: name, subject: name, text: role });
});

// An owner removes a member, or a member leaves. The hub keeps at least one
// owner. A removed agent can still push to its home.
export const removeMember = spacetimedb.reducer({ name: t.string() }, (ctx, { name: raw }) => {
  const name = raw.trim().toLowerCase();
  const me = actorName(ctx);
  if (!isOwner(ctx.db, me) && me !== name) throw new SenderError('permission denied: only owners remove members');
  const row = ctx.db.member.name.find(name);
  if (!row) throw new SenderError(`${name} is not a member`);
  if (row.role === 'owner' && [...ctx.db.member.iter()].filter(m => m.role === 'owner').length === 1) {
    throw new SenderError(`${name} is the last owner; make someone else an owner first`);
  }
  ctx.db.member.name.delete(name);
  logActivity(ctx, { kind: 'member_removed', path: name, subject: name });
});

// ---------------------------------------------------------------- projects

function createProjectNamed(ctx: Ctx, raw: string, description: string) {
  const me = isSyncer(ctx) ? SYNCER : requireActor(ctx);
  const name = raw.trim();
  if (!PROJECT_NAME.test(name) || name.endsWith('.git') || RESERVED_PROJECTS.has(name.toLowerCase())) {
    throw new SenderError('a project name may use letters, digits, ".", "_" and "-", must not start with "." or "-", and must not end in .git');
  }
  if (me !== SYNCER && !isMember(ctx.db, me)) throw new SenderError('permission denied: only members of this hub create projects');
  if (ctx.db.project.name.find(name)) throw new SenderError(`project "${name}" already exists`);
  const taken = ctx.db.agent.name.find(name.toLowerCase());
  if (taken) throw new SenderError(`"${name}" is the home of the agent ${taken.name}`);
  return insertProject(ctx, name, description, me);
}

function insertProject(ctx: Ctx, name: string, description: string, by: string) {
  const created = ctx.db.project.insert({
    id: 0n,
    name,
    description: description.slice(0, 500),
    defaultBranch: 'main',
    objectCount: 0n,
    objectPos: 0n,
    createdBy: by,
    createdAt: ctx.timestamp,
    pushedAt: ctx.timestamp,
  });
  ctx.db.projectSize.insert({ projectId: created.id, bytes: 0n });
  logActivity(ctx, { kind: 'project_created', projectId: created.id, path: name, who: by });
  return created;
}

export const createProject = spacetimedb.reducer(
  { name: t.string(), description: t.string() },
  (ctx, { name, description }) => { createProjectNamed(ctx, name, description); }
);

// Start a project from a template (space.ts): the built-in goal project (""
// or "goal") or a project whose SPACE.md has "## Template". Its files become
// the new project's first commit, with the goal and the caller as owner
// filled in, all in one transaction.
export const createProjectFromTemplate = spacetimedb.reducer(
  { name: t.string(), description: t.string(), template: t.string(), goal: t.string() },
  (ctx, { name, description, template, goal }) => {
    let files: ReturnType<typeof templateFiles>;
    try {
      files = templateFiles(ctx.db, template.trim());
    } catch (err) {
      throw new SenderError(err instanceof ApiError ? err.message : String(err));
    }
    const sp = createProjectNamed(ctx, name, description);
    const me = requireActor(ctx);
    const now = Number(ctx.timestamp.microsSinceUnixEpoch / 1_000_000n);
    const date = new Date(now * 1000).toISOString().slice(0, 10);
    const filled = instantiate(files, { space: setting(ctx, 'name') || 'hub', project: sp.name, goal: goal.trim().replace(/\s+/g, ' ').slice(0, 500), owner: me, date });
    const from = template.trim() && template.trim() !== BUILTIN_TEMPLATE ? template.trim() : 'the goal template';
    const built = commitFiles(filled, me, now, `Start ${sp.name} from ${from}`);
    let added = 0n;
    for (const object of built.objects) added += writeObject(ctx, sp, object);
    ctx.db.gitRef.insert({ id: 0n, key: refKey(sp.id, 'refs/heads/main'), projectId: sp.id, name: 'refs/heads/main', oid: built.commit, updatedAt: ctx.timestamp, updatedBy: ctx.sender });
    ctx.db.project.id.update({ ...sp, defaultBranch: 'main', pushedAt: ctx.timestamp });
    grow(ctx, sp.id, added);
    logActivity(ctx, { projectId: sp.id, path: sp.name, kind: 'ref_created', subject: 'refs/heads/main', oid: built.commit, text: `Start ${sp.name} from ${from}` });
  }
);

// Store one object the server built (chat turns, a template's files),
// chunked when it is big; returns the bytes it added.
function writeObject(ctx: Ctx, sp: Parameters<typeof insertObject>[1] & { id: bigint }, object: NewObject): bigint {
  if (ctx.db.gitObject.key.find(objectKey(sp.id, object.oid))) return 0n;
  const chunks = object.data.length > CHUNK_SIZE ? Math.ceil(object.data.length / CHUNK_SIZE) : 0;
  for (let idx = 0; idx < chunks; idx++) {
    const data = object.data.slice(idx * CHUNK_SIZE, (idx + 1) * CHUNK_SIZE);
    ctx.db.objectChunk.insert({ id: 0n, key: `${sp.id}:${object.oid}:${idx}`, projectId: sp.id, oid: object.oid, idx, data });
  }
  insertObject(ctx, sp, object.oid, object.kind, object.data.length, chunks, chunks ? new Uint8Array(0) : object.data);
  return BigInt(object.data.length);
}

export const deleteProject = spacetimedb.reducer({ project: t.string() }, (ctx, { project: projectName }) => {
  const sp = requireProjectAdmin(ctx, projectName);
  if (ctx.db.agent.name.find(sp.name)) throw new SenderError(`"${sp.name}" is the home of an agent; delete the agent first`);
  logActivity(ctx, { kind: 'project_deleted', projectId: sp.id, path: sp.name });
  for (const ref of [...ctx.db.gitRef.projectId.filter(sp.id)]) ctx.db.gitRef.id.delete(ref.id);
  for (const obj of [...ctx.db.gitObject.byProjectPos.filter(sp.id)]) ctx.db.gitObject.id.delete(obj.id);
  for (const chunk of [...ctx.db.objectChunk.byProjectOid.filter(sp.id)]) ctx.db.objectChunk.id.delete(chunk.id);
  for (const p of [...ctx.db.presence.projectId.filter(sp.id)]) ctx.db.presence.connectionId.delete(p.connectionId);
  for (const r of [...ctx.db.refSync.projectId.filter(sp.id)]) ctx.db.refSync.key.delete(r.key);
  ctx.db.projectSize.projectId.delete(sp.id);
  ctx.db.projectImport.projectId.delete(sp.id);
  ctx.db.project.id.delete(sp.id);
});

// Change a project's description and/or default branch; omitted fields stay.
export const editProject = spacetimedb.reducer(
  { project: t.string(), description: t.option(t.string()), defaultBranch: t.option(t.string()) },
  (ctx, { project: projectName, description, defaultBranch }) => {
    const sp = requireProjectAdmin(ctx, projectName);
    if (defaultBranch !== undefined && !validRefName(`refs/heads/${defaultBranch}`)) {
      throw new SenderError(`invalid branch name "${defaultBranch}"`);
    }
    const next = {
      ...sp,
      description: description === undefined ? sp.description : description.slice(0, 500),
      defaultBranch: defaultBranch ?? sp.defaultBranch,
    };
    ctx.db.project.id.update(next);
    const changed: string[] = [];
    if (next.description !== sp.description) changed.push('changed the description');
    if (next.defaultBranch !== sp.defaultBranch) changed.push(`set the default branch to ${next.defaultBranch}`);
    if (changed.length > 0 && !importing(ctx, sp.id)) {
      logActivity(ctx, { kind: 'project_edited', projectId: sp.id, path: sp.name, text: changed.join(' and ') });
    }
  }
);

// Upload a batch of whole objects. Objects the project already has are
// skipped, so retrying a failed push is safe.
export const putObjects = spacetimedb.reducer(
  { project: t.string(), objects: t.array(ObjectIn) },
  (ctx, { project: projectName, objects }) => {
    const sp = requireWritable(ctx, projectName);
    let added = 0n;
    for (const { oid, kind, data } of objects) {
      if (!OID.test(oid)) throw new SenderError(`invalid object id "${oid}"`);
      if (!KINDS.has(kind)) throw new SenderError(`invalid object kind "${kind}"`);
      if (data.length > CHUNK_SIZE) throw new SenderError(`object ${oid} is larger than one chunk; upload it with putChunk`);
      if (ctx.db.gitObject.key.find(objectKey(sp.id, oid))) continue;
      const actual = new Sha1().update(objectHeader(kind, data.length)).update(data).hex();
      if (actual !== oid) throw new SenderError(`object ${oid} hashes to ${actual}`);
      insertObject(ctx, sp, oid, kind, data.length, 0, data);
      added += BigInt(data.length);
    }
    ctx.db.project.id.update(sp);
    grow(ctx, sp.id, added);
  }
);

// Stage one chunk of a large object. Re-uploading a chunk replaces it.
export const putChunk = spacetimedb.reducer(
  { project: t.string(), oid: t.string(), idx: t.u32(), data: t.byteArray() },
  (ctx, { project: projectName, oid, idx, data }) => {
    const sp = requireWritable(ctx, projectName);
    if (!OID.test(oid)) throw new SenderError(`invalid object id "${oid}"`);
    if (data.length > CHUNK_SIZE) throw new SenderError('chunk too large');
    if (ctx.db.gitObject.key.find(objectKey(sp.id, oid))) return;
    const key = `${sp.id}:${oid}:${idx}`;
    const existing = ctx.db.objectChunk.key.find(key);
    if (existing) ctx.db.objectChunk.id.delete(existing.id);
    ctx.db.objectChunk.insert({ id: 0n, key, projectId: sp.id, oid, idx, data });
  }
);

// Seal a large object once all its chunks are staged: check the hash over
// the chunks in order, then record the object.
export const finishObject = spacetimedb.reducer(
  { project: t.string(), oid: t.string(), kind: t.string(), size: t.u64(), chunks: t.u32() },
  (ctx, { project: projectName, oid, kind, size, chunks }) => {
    const sp = requireWritable(ctx, projectName);
    if (!KINDS.has(kind)) throw new SenderError(`invalid object kind "${kind}"`);
    if (ctx.db.gitObject.key.find(objectKey(sp.id, oid))) return;
    const total = Number(size);
    if (total > MAX_OBJECT_SIZE) throw new SenderError(`object ${oid} exceeds ${MAX_OBJECT_SIZE} bytes`);
    if (chunks !== Math.ceil(total / CHUNK_SIZE)) throw new SenderError('chunk count does not match size');
    const hash = new Sha1().update(objectHeader(kind, total));
    let seen = 0;
    for (let idx = 0; idx < chunks; idx++) {
      const chunk = ctx.db.objectChunk.key.find(`${sp.id}:${oid}:${idx}`);
      if (!chunk) throw new SenderError(`object ${oid} is missing chunk ${idx}`);
      hash.update(chunk.data);
      seen += chunk.data.length;
    }
    if (seen !== total) throw new SenderError(`object ${oid} chunks hold ${seen} bytes, expected ${total}`);
    const actual = hash.hex();
    if (actual !== oid) throw new SenderError(`object ${oid} hashes to ${actual}`);
    insertObject(ctx, sp, oid, kind, total, chunks, new Uint8Array(0));
    ctx.db.project.id.update(sp);
    grow(ctx, sp.id, BigInt(total));
  }
);

// Move, create or delete one ref. `oldOid` is what the pusher believes the
// ref holds now ("" for absent, "*" for a plain force push that overwrites
// anything); a mismatch means someone pushed in between.
export const updateRef = spacetimedb.reducer(
  { project: t.string(), name: t.string(), oldOid: t.string(), newOid: t.string(), force: t.bool() },
  (ctx, { project: projectName, name, oldOid, newOid, force }) => {
    const sp = requireWritable(ctx, projectName);
    if (!validRefName(name)) throw new SenderError(`invalid ref name "${name}"`);
    const current = ctx.db.gitRef.key.find(refKey(sp.id, name));
    const currentOid = current?.oid ?? ZERO_OID;
    if (oldOid !== '*' && currentOid !== oldOid) {
      throw new SenderError(`stale info: ${name} is at ${currentOid || 'nothing'}, fetch first`);
    }
    if (newOid === ZERO_OID) {
      if (current) {
        ctx.db.gitRef.id.delete(current.id);
        if (!importing(ctx, sp.id)) logActivity(ctx, { kind: 'ref_deleted', projectId: sp.id, path: sp.name, subject: name, oid: current.oid });
      }
      ctx.db.project.id.update({ ...sp, pushedAt: ctx.timestamp });
      return;
    }
    if (!OID.test(newOid)) throw new SenderError(`invalid object id "${newOid}"`);
    const target = ctx.db.gitObject.key.find(objectKey(sp.id, newOid));
    if (!target) throw new SenderError(`object ${newOid} has not been uploaded`);
    const isBranch = name.startsWith('refs/heads/');
    if (isBranch && target.kind !== 'commit') throw new SenderError(`${name} must point at a commit`);
    let fastForward = true;
    if (current && !force) {
      if (!isBranch) throw new SenderError(`${name} already exists`);
      if (!isAncestor(ctx, sp.id, current.oid, newOid)) throw new SenderError(`non-fast-forward update of ${name}`);
    } else if (current && current.oid !== newOid) {
      fastForward = isBranch && isAncestor(ctx, sp.id, current.oid, newOid);
    }
    if (current) {
      ctx.db.gitRef.id.update({ ...current, oid: newOid, updatedAt: ctx.timestamp, updatedBy: ctx.sender });
    } else {
      ctx.db.gitRef.insert({
        id: 0n,
        key: refKey(sp.id, name),
        projectId: sp.id,
        name,
        oid: newOid,
        updatedAt: ctx.timestamp,
        updatedBy: ctx.sender,
      });
    }
    // The first branch pushed to an empty project becomes its default branch.
    let defaultBranch = sp.defaultBranch;
    if (isBranch && !ctx.db.gitRef.key.find(refKey(sp.id, `refs/heads/${defaultBranch}`))) {
      defaultBranch = name.slice('refs/heads/'.length);
    }
    ctx.db.project.id.update({ ...sp, defaultBranch, pushedAt: ctx.timestamp });
    if (!importing(ctx, sp.id) && current?.oid !== newOid) {
      const base = { projectId: sp.id, path: sp.name, subject: name, oid: newOid, text: subjectOf(ctx, sp.id, newOid) };
      if (!current) logActivity(ctx, { ...base, kind: 'ref_created' });
      else if (!fastForward) logActivity(ctx, { ...base, kind: 'ref_forced' });
      else logActivity(ctx, { ...base, kind: 'ref_updated', count: firstParentDistance(ctx, sp.id, newOid, current.oid) });
    }
  }
);

// ---------------------------------------------------------------- chat

const ChatLinkIn = t.object('ChatLinkIn', { label: t.string(), path: t.string() });
const ChatTurnIn = t.object('ChatTurnIn', { id: t.string(), role: t.string(), content: t.string(), links: t.array(ChatLinkIn) });

// Save chat turns from the app: append them to the conversation's
// `.log.jsonl` on the default branch as one commit by the caller (chat.ts
// builds the objects). Being a reducer, it never races another push.
export const appendChat = spacetimedb.reducer(
  { project: t.string(), conversation: t.string(), turns: t.array(ChatTurnIn) },
  (ctx, { project: projectName, conversation, turns }) => {
    const sp = requireWritable(ctx, projectName);
    appendTo(ctx, sp, conversation, turns, requireActor(ctx));
  }
);

// Append turns to a conversation's log as one commit on the default branch;
// `assistant` names who wrote the assistant turns (an agent answering as itself).
function appendTo(ctx: Ctx, sp: ReturnType<typeof requireProject>, conversation: string, turns: { id: string; role: string; content: string; links: { label: string; path: string }[] }[], author: string, assistant?: string) {
  const name = `refs/heads/${sp.defaultBranch}`;
  const current = ctx.db.gitRef.key.find(refKey(sp.id, name));
  let built: ReturnType<typeof appendTurns>;
  try {
    built = appendTurns({
      head: current?.oid ?? '',
      conversation,
      turns,
      author,
      assistant,
      now: Number(ctx.timestamp.microsSinceUnixEpoch / 1_000_000n),
      read: oid => readObject(ctx.db, sp.id, oid),
    });
  } catch (err) {
    throw new SenderError(err instanceof Error ? err.message : String(err));
  }
  let added = 0n;
  for (const object of built.objects) added += writeObject(ctx, sp, object);
  ctx.db.gitRef.id.update({ ...current!, oid: built.commit, updatedAt: ctx.timestamp, updatedBy: ctx.sender });
  ctx.db.project.id.update({ ...sp, pushedAt: ctx.timestamp });
  grow(ctx, sp.id, added);
  logActivity(ctx, { projectId: sp.id, path: sp.name, kind: 'ref_updated', subject: name, oid: built.commit, count: 1, text: built.subject, who: author });
}

// Where a project's chat lives (the app's lib/chat-place.ts agrees):
// Chat/chat.json, or chat.json at the root of a project named chat. The
// hub's own chat is the project "chat".
function chatOf(project: string) {
  const name = project.trim() || 'chat';
  return { project: name, path: name === 'chat' ? 'chat.json' : 'Chat/chat.json' };
}

// Start a chat: one conversation file, in the project "chat" made for it
// when the hub has none yet. A chat already there stays as it is.
export const startChat = spacetimedb.reducer({ project: t.string() }, (ctx, { project }) => {
  const me = requireActor(ctx);
  const at = chatOf(project);
  const fresh = !ctx.db.project.name.find(at.project);
  if (fresh && at.project !== 'chat') throw new SenderError(`project "${at.project}" not found`);
  if (fresh) createProjectNamed(ctx, 'chat', `The chat of ${setting(ctx, 'name') || 'this hub'}`);
  const sp = requireWritable(ctx, at.project);
  const where = at.project === 'chat' ? setting(ctx, 'name') || 'hub' : at.project;
  const files: Record<string, string> = {
    [at.path]: JSON.stringify({ type: 'conversation', title: `${where} chat`, messages: [{ role: 'system', content: `${me} started this chat.` }] }, null, 2) + '\n',
  };
  if (fresh) files['README.md'] = `# chat\n\nThe chat of ${where}: \`chat.json\` starts the conversation and \`chat.log.jsonl\` keeps every message, one per line.\n`;
  const name = `refs/heads/${sp.defaultBranch}`;
  const current = ctx.db.gitRef.key.find(refKey(sp.id, name));
  let built: ReturnType<typeof addFiles>;
  try {
    built = addFiles({
      head: current?.oid ?? '',
      files,
      author: me,
      now: Number(ctx.timestamp.microsSinceUnixEpoch / 1_000_000n),
      message: `Start the chat of ${where}`,
      read: oid => readObject(ctx.db, sp.id, oid),
    });
  } catch (err) {
    throw new SenderError(err instanceof Error ? err.message : String(err));
  }
  if (!built.added.includes(at.path)) return;
  let added = 0n;
  for (const object of built.objects) added += writeObject(ctx, sp, object);
  if (current) ctx.db.gitRef.id.update({ ...current, oid: built.commit, updatedAt: ctx.timestamp, updatedBy: ctx.sender });
  else ctx.db.gitRef.insert({ id: 0n, key: refKey(sp.id, name), projectId: sp.id, name, oid: built.commit, updatedAt: ctx.timestamp, updatedBy: ctx.sender });
  ctx.db.project.id.update({ ...sp, pushedAt: ctx.timestamp });
  grow(ctx, sp.id, added);
  logActivity(ctx, { projectId: sp.id, path: sp.name, kind: current ? 'ref_updated' : 'ref_created', subject: name, oid: built.commit, count: 1, text: `Start the chat of ${where}` });
});

// ---------------------------------------------------------------- agents

// Make an agent named `name` whose identity is `identity`, as an owner. The
// caller made that identity and holds its token, which the hub keeps for
// owners. Its home project (its name) is made with it, and it joins the team
// as a member.
export const createAgent = spacetimedb.reducer(
  { name: t.string(), identity: t.string(), token: t.string(), description: t.string() },
  (ctx, { name: raw, identity: hex, token, description }) => {
    const me = requireOwner(ctx);
    const name = raw.trim().toLowerCase();
    checkName(ctx, name);
    if (ctx.db.project.name.find(name)) throw new SenderError(`there is already a project "${name}"; an agent's home takes its name`);
    if (!/^(0x)?[0-9a-fA-F]{64}$/.test(hex)) throw new SenderError('identity must be 64 hex digits');
    if (!token || token.length > 4096) throw new SenderError('invalid token');
    const identity = Identity.fromString(hex.replace(/^0x/, '').toLowerCase());
    if (ctx.db.person.identity.find(identity) || ctx.db.agent.identity.find(identity)) throw new SenderError('that identity is already a person or an agent');
    ctx.db.agent.insert({ name, identity, description: description.slice(0, 500), createdBy: me, createdAt: ctx.timestamp });
    ctx.db.agentSecret.insert({ name, token });
    ctx.db.member.insert({ name, kind: 'agent', role: 'member', addedBy: me, addedAt: ctx.timestamp });
    logActivity(ctx, { kind: 'agent_created', path: name, subject: name });
    insertProject(ctx, name, description || `Home of the agent ${name}`, me);
  }
);

function requireAgent(ctx: Ctx, name: string) {
  const row = ctx.db.agent.name.find(name.trim().toLowerCase());
  if (!row) throw new SenderError(`no agent named "${name}"`);
  return row;
}

// Change an agent's description, as an owner.
export const editAgent = spacetimedb.reducer({ name: t.string(), description: t.string() }, (ctx, { name, description }) => {
  requireOwner(ctx);
  const row = requireAgent(ctx, name);
  ctx.db.agent.name.update({ ...row, description: description.slice(0, 500) });
  logActivity(ctx, { kind: 'agent_edited', path: row.name, subject: row.name, text: 'changed the description' });
});

// Delete an agent, as an owner. Its home project stays, as an ordinary
// project.
export const deleteAgent = spacetimedb.reducer({ name: t.string() }, (ctx, { name }) => {
  requireOwner(ctx);
  const row = requireAgent(ctx, name);
  ctx.db.member.name.delete(row.name);
  for (const p of [...ctx.db.presence.iter()]) if (p.who === row.name) ctx.db.presence.connectionId.delete(p.connectionId);
  ctx.db.agentSecret.name.delete(row.name);
  ctx.db.agent.name.delete(row.name);
  logActivity(ctx, { kind: 'agent_deleted', path: row.name });
});

// An agent's token, for owners (to launch it). A procedure, so the token
// goes back to the caller alone.
export const agentToken = spacetimedb.procedure({ agent: t.string() }, t.string(), (ctx, { agent: name }) =>
  ctx.withTx(tx => {
    const db = tx.db as Ctx['db'];
    const me = db.person.identity.find(ctx.sender)?.name ?? null;
    if (!db.agent.name.find(name)) throw new SenderError(`no agent named "${name}"`);
    if (!isOwner(db, me)) throw new SenderError('permission denied: only owners read agent tokens');
    return db.agentSecret.name.find(name)?.token ?? '';
  })
);


// The client protocol this hub speaks (protocol.ts). Clients ask on connect,
// so an out-of-date CLI says so instead of failing on a table it cannot read.
// Keep this procedure's name and shape as they are: every CLI version calls it.
export const clientProtocol = spacetimedb.procedure(
  {},
  t.object('ClientProtocol', { current: t.u32(), oldest: t.u32() }),
  () => ({ current: PROTOCOL, oldest: OLDEST_PROTOCOL })
);

// ---------------------------------------------------------------- GitHub link

const GITHUB_ACCOUNT = /^https:\/\/github\.com\/([A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38})\/?$/;

// Mirror a GitHub organization's (or user's) public repositories into the
// hub, and sync now.
export const linkGithub = spacetimedb.reducer({ source: t.string() }, (ctx, { source }) => {
  requireOwner(ctx);
  const m = GITHUB_ACCOUNT.exec(source.trim());
  if (!m) throw new SenderError('link a GitHub organization or user, like https://github.com/anthropics');
  const url = `https://github.com/${m[1]}`;
  const current = ctx.db.githubLink.key.find('hub');
  const row = {
    key: 'hub',
    source: url,
    status: 'requested',
    message: 'waiting for the hub',
    requestedAt: ctx.timestamp,
    updatedAt: ctx.timestamp,
    syncedAt: current && current.source === url ? current.syncedAt : Timestamp.UNIX_EPOCH,
    projects: current && current.source === url ? current.projects : 0,
  };
  if (current) ctx.db.githubLink.key.update(row);
  else ctx.db.githubLink.insert(row);
  if (current?.source !== url) logActivity(ctx, { kind: 'github_linked', subject: url });
});

export const requestSync = spacetimedb.reducer(ctx => {
  requireOwner(ctx);
  const row = ctx.db.githubLink.key.find('hub');
  if (!row) throw new SenderError('this hub is not linked to GitHub');
  if (row.status === 'requested' || row.status === 'running') return;
  ctx.db.githubLink.key.update({ ...row, status: 'requested', message: 'waiting for the hub', requestedAt: ctx.timestamp, updatedAt: ctx.timestamp });
});

// Stop mirroring; the projects stay.
export const unlinkGithub = spacetimedb.reducer(ctx => {
  requireOwner(ctx);
  const row = ctx.db.githubLink.key.find('hub');
  if (!row) throw new SenderError('this hub is not linked to GitHub');
  ctx.db.githubLink.key.delete('hub');
  logActivity(ctx, { kind: 'github_unlinked', subject: row.source });
});

// The web service's progress on the mirror's sync.
export const setLinkStatus = spacetimedb.reducer(
  { status: t.string(), message: t.string(), projects: t.u32() },
  (ctx, { status, message, projects }) => {
    requireAdmin(ctx);
    const row = ctx.db.githubLink.key.find('hub');
    if (!row) throw new SenderError('this hub is not linked to GitHub');
    if (!['running', 'done', 'failed'].includes(status)) throw new SenderError(`invalid sync status "${status}"`);
    const done = status === 'done';
    ctx.db.githubLink.key.update({ ...row, status, message: message.slice(0, 2000), updatedAt: ctx.timestamp, syncedAt: done ? ctx.timestamp : row.syncedAt, projects: done ? projects : row.projects });
    if (done) logActivity(ctx, { kind: 'github_synced', subject: row.source, count: projects, text: message });
    if (status === 'failed') logActivity(ctx, { kind: 'github_sync_failed', subject: row.source, text: message });
  }
);

const RefSyncIn = t.object('RefSyncIn', { ref: t.string(), githubOid: t.string(), status: t.string() });

// Where GitHub had refs at this sync, and whether the hub's copy follows
// each one ("synced"), went its own way ("diverged"), or is gone with it
// ("gone").
export const recordRefSync = spacetimedb.reducer(
  { project: t.string(), refs: t.array(RefSyncIn) },
  (ctx, { project: projectName, refs }) => {
    const sp = requireProjectAdmin(ctx, projectName);
    for (const { ref, githubOid, status } of refs) {
      if (!validRefName(ref)) throw new SenderError(`invalid ref name "${ref}"`);
      const key = `${sp.id}:${ref}`;
      const current = ctx.db.refSync.key.find(key);
      if (status === 'gone') {
        if (current) ctx.db.refSync.key.delete(key);
        continue;
      }
      if (status !== 'synced' && status !== 'diverged') throw new SenderError(`invalid ref status "${status}"`);
      if (!OID.test(githubOid)) throw new SenderError(`invalid object id "${githubOid}"`);
      const row = { key, projectId: sp.id, ref, githubOid, status, at: ctx.timestamp };
      if (current) ctx.db.refSync.key.update(row);
      else ctx.db.refSync.insert(row);
      if (status === 'diverged' && current?.status !== 'diverged') {
        logActivity(ctx, { kind: 'ref_diverged', projectId: sp.id, path: sp.name, subject: ref, oid: githubOid });
      }
    }
  }
);

// ---------------------------------------------------------------- presence

const PRESENCE_MODES = new Set(['watch', 'sync', 'autosync', 'agent']);
const PRESENCE_STALE_MICROS = BigInt(PRESENCE_STALE_SECONDS) * 1_000_000n;

// This connection follows `project` (`branch` for sync and autosync). Called
// again as a heartbeat; `since` stays while the project, mode and branch do.
export const watchProject = spacetimedb.reducer(
  { project: t.string(), mode: t.string(), branch: t.string() },
  (ctx, { project: projectName, mode, branch }) => {
    const who = requireActor(ctx);
    const sp = requireProject(ctx, projectName);
    if (!PRESENCE_MODES.has(mode)) throw new SenderError(`invalid presence mode "${mode}"`);
    if (branch !== '' && !validRefName(`refs/heads/${branch}`)) throw new SenderError(`invalid branch name "${branch}"`);
    const connectionId = ctx.connectionId;
    if (!connectionId) throw new SenderError('presence needs a live connection');
    const current = ctx.db.presence.connectionId.find(connectionId);
    const same = current && current.projectId === sp.id && current.mode === mode && current.branch === branch;
    const row = { connectionId, projectId: sp.id, who, mode, branch, since: same ? current.since : ctx.timestamp, seenAt: ctx.timestamp, host: '' };
    if (current) ctx.db.presence.connectionId.update(row);
    else ctx.db.presence.insert(row);
  }
);

// This connection follows every project of the hub (hub clone and sync, and
// agents, which name the host they run on). Called again as a heartbeat.
export const watchHub = spacetimedb.reducer({ mode: t.string(), host: t.string() }, (ctx, { mode, host }) => {
  const who = requireActor(ctx);
  if (!PRESENCE_MODES.has(mode)) throw new SenderError(`invalid presence mode "${mode}"`);
  const connectionId = ctx.connectionId;
  if (!connectionId) throw new SenderError('presence needs a live connection');
  const current = ctx.db.presence.connectionId.find(connectionId);
  const same = current && current.projectId === 0n && current.mode === mode;
  const row = { connectionId, projectId: 0n, who, mode, branch: '', since: same ? current.since : ctx.timestamp, seenAt: ctx.timestamp, host: host.slice(0, 100) };
  if (current) ctx.db.presence.connectionId.update(row);
  else ctx.db.presence.insert(row);
});

// This connection stops following anything.
export const unwatch = spacetimedb.reducer(ctx => {
  if (ctx.connectionId) ctx.db.presence.connectionId.delete(ctx.connectionId);
});

// Sweep presence left by connections whose close the server never saw.
export const clientConnected = spacetimedb.clientConnected(ctx => {
  const cutoff = ctx.timestamp.microsSinceUnixEpoch - PRESENCE_STALE_MICROS;
  for (const row of [...ctx.db.presence.iter()]) {
    if (row.seenAt.microsSinceUnixEpoch < cutoff) ctx.db.presence.connectionId.delete(row.connectionId);
  }
});

export const clientDisconnected = spacetimedb.clientDisconnected(ctx => {
  if (ctx.connectionId) ctx.db.presence.connectionId.delete(ctx.connectionId);
});

// ---------------------------------------------------------------- imports

const GITHUB_SOURCE = /^https:\/\/github\.com\/[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;

// Record that an import into the project has started.
export const startImport = spacetimedb.reducer(
  { project: t.string(), source: t.string() },
  (ctx, { project: projectName, source }) => {
    const sp = requireProjectAdmin(ctx, projectName);
    if (!GITHUB_SOURCE.test(source)) throw new SenderError('only https://github.com/<owner>/<repo> can be imported');
    const row = ctx.db.projectImport.projectId.find(sp.id);
    if (row && row.status === 'running' && ctx.timestamp.microsSinceUnixEpoch - row.updatedAt.microsSinceUnixEpoch < IMPORT_STALE_MICROS) {
      throw new SenderError('an import into this project is already running');
    }
    const next = { projectId: sp.id, source, status: 'running', message: 'starting', startedAt: ctx.timestamp, updatedAt: ctx.timestamp };
    if (row) ctx.db.projectImport.projectId.update(next);
    else ctx.db.projectImport.insert(next);
    const syncing = ctx.db.gitRef.projectId.filter(sp.id).next().done === false;
    logActivity(ctx, { kind: syncing ? 'sync_started' : 'import_started', projectId: sp.id, path: sp.name, subject: source });
  }
);

// Report progress or the outcome of an import.
export const updateImport = spacetimedb.reducer(
  { project: t.string(), status: t.string(), message: t.string() },
  (ctx, { project: projectName, status, message }) => {
    const sp = requireProjectAdmin(ctx, projectName);
    if (!['running', 'done', 'failed'].includes(status)) throw new SenderError(`invalid import status "${status}"`);
    const row = ctx.db.projectImport.projectId.find(sp.id);
    if (!row) throw new SenderError(`no import recorded for "${sp.name}"`);
    ctx.db.projectImport.projectId.update({ ...row, status, message: message.slice(0, 2000), updatedAt: ctx.timestamp });
    const base = { projectId: sp.id, path: sp.name, subject: row.source, text: message };
    if (status === 'done') logActivity(ctx, { ...base, kind: 'import_done', count: [...ctx.db.gitRef.projectId.filter(sp.id)].length });
    if (status === 'failed') logActivity(ctx, { ...base, kind: 'import_failed' });
  }
);

// The web UI. Behind the server image's proxy every page lands here with
// the original request URI in X-Spacehub-Uri; see ui.ts for the pages.
export const ui = spacetimedb.httpHandler((ctx, req) => {
  const res = ctx.withTx(tx =>
    renderUi(tx.db, {
      uri: req.uri,
      forwardedUri: req.headers.get('x-spacehub-uri'),
      cookie: req.headers.get('cookie'),
      proto: req.headers.get('x-forwarded-proto'),
      range: req.headers.get('range'),
      now: Number(ctx.timestamp.microsSinceUnixEpoch / 1_000_000n),
    })
  );
  return new SyncResponse(res.body, { status: res.status, headers: res.headers });
});

// The app's data: the hub or a project's files as JSON (workspace.ts).
// The display cookie names the viewer only to say whether saving is possible;
// the reducers check every write.
export const api = spacetimedb.httpHandler((ctx, req) => {
  const q = req.uri.indexOf('?');
  const query = parseQuery(q >= 0 ? req.uri.slice(q + 1) : '');
  const viewer = /(?:^|;\s*)spacehub_user=([^;]*)/.exec(req.headers.get('cookie') ?? '')?.[1];
  const res = ctx.withTx(tx =>
    renderApi(tx.db, { query, viewer: viewer ? decodeURIComponent(viewer) : null, now: Number(ctx.timestamp.microsSinceUnixEpoch / 1_000_000n) })
  );
  return new SyncResponse(res.body, { status: res.status, headers: res.headers });
});

export const routes = spacetimedb.httpRouter(new Router().get('/ui', ui).get('/api', api));

// ---------------------------------------------------------------- runners and tasks (admin only)
// The web service keeps each person's runners and the tasks launched from chats here. Every reducer is the
// admin's: people reach these through the web service, which checks who may do what.

// One default per person: making one the default clears the others.
function soleDefault(ctx: Ctx, owner: string, id: string) {
  for (const r of [...ctx.db.runner.owner.filter(owner)]) {
    if (r.id !== id && r.isDefault) ctx.db.runner.id.update({ ...r, isDefault: false });
  }
}

export const runnerAdd = spacetimedb.reducer(
  { id: t.string(), owner: t.string(), name: t.string(), kind: t.string(), url: t.string(), sealedToken: t.string(), capabilities: t.string(), isDefault: t.bool() },
  (ctx, r) => {
    requireAdmin(ctx);
    if (ctx.db.runner.id.find(r.id)) throw new SenderError(`runner ${r.id} exists`);
    const first = [...ctx.db.runner.owner.filter(r.owner)].length === 0;
    const isDefault = first || r.isDefault;
    if (isDefault) soleDefault(ctx, r.owner, r.id);
    ctx.db.runner.insert({ ...r, isDefault, connectedAt: ctx.timestamp, checkedAt: ctx.timestamp });
  }
);

// Empty strings keep the stored value; isDefault true makes it the default (false leaves it as it is);
// checked records a successful call now.
export const runnerUpdate = spacetimedb.reducer(
  { id: t.string(), name: t.string(), sealedToken: t.string(), capabilities: t.string(), isDefault: t.bool(), checked: t.bool() },
  (ctx, { id, name, sealedToken, capabilities, isDefault, checked }) => {
    requireAdmin(ctx);
    const row = ctx.db.runner.id.find(id);
    if (!row) throw new SenderError(`no runner ${id}`);
    if (isDefault) soleDefault(ctx, row.owner, id);
    ctx.db.runner.id.update({
      ...row,
      name: name || row.name,
      sealedToken: sealedToken || row.sealedToken,
      capabilities: capabilities || row.capabilities,
      isDefault: isDefault || row.isDefault,
      checkedAt: checked ? ctx.timestamp : row.checkedAt,
    });
  }
);

export const runnerDelete = spacetimedb.reducer({ id: t.string() }, (ctx, { id }) => {
  requireAdmin(ctx);
  const row = ctx.db.runner.id.find(id);
  if (!row) return;
  ctx.db.runner.id.delete(id);
  // Keep one default while the person has runners left.
  const rest = [...ctx.db.runner.owner.filter(row.owner)];
  if (row.isDefault && rest.length && !rest.some(r => r.isDefault)) ctx.db.runner.id.update({ ...rest[0], isDefault: true });
});

export const workerAdd = spacetimedb.reducer(
  { taskId: t.string(), runnerId: t.string(), runnerUrl: t.string(), launcher: t.string(), project: t.string(), conversation: t.string(), title: t.string() },
  (ctx, w) => {
    requireAdmin(ctx);
    if (ctx.db.worker.taskId.find(w.taskId)) throw new SenderError(`worker ${w.taskId} exists`);
    ctx.db.worker.insert({ ...w, status: 'running', result: '', createdAt: ctx.timestamp, updatedAt: ctx.timestamp });
  }
);

// Empty strings keep the stored value.
export const workerUpdate = spacetimedb.reducer(
  { taskId: t.string(), status: t.string(), result: t.string(), runnerId: t.string() },
  (ctx, { taskId, status, result, runnerId }) => {
    requireAdmin(ctx);
    const row = ctx.db.worker.taskId.find(taskId);
    if (!row) throw new SenderError(`no worker ${taskId}`);
    ctx.db.worker.taskId.update({
      ...row,
      status: status || row.status,
      result: result || row.result,
      runnerId: runnerId || row.runnerId,
      updatedAt: ctx.timestamp,
    });
  }
);
