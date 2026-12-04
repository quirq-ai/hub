// hub: the client for a hub server, shaped like gh. A hub belongs to one
// team: `auth` says who you are, `member` manages the team, `project` (alias
// `repo`) manages its git projects and `agent` its agents. Moving code is
// plain git through git-remote-quirq, on a remote always named quirq that
// points at a quirq URL (quirq://hub.example.com/<project>).
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { configFile, githubLogin, loadConfig, removeToken, saveSettings, saveToken } from './config';
import os from 'node:os';
import { connect, connectTo, errorMessage, findAgent, findPerson, findProject, hubProtocol, hubSettings, listMembers, listProjects, listRefs, PROTOCOL, quietSdkLogs, snapshot, tables, type Conn } from './conn';
import { accountCheck, binDir, findOnPath, hubCheck, pathCheck, report, restartCheck, type Account, type Check } from './doctor';
import { isRefusal, permissionHelp } from './permission';
import { AgentRun } from './agentrun';
import { agentTemplate } from './agenttemplate';
import { Autosync, AutosyncLoop, AutosyncStop, conflictHelp, UNFINISHED, unfinishedWork } from './autosync';
import { git } from './git';
import { cloneProject, findManifest, HubSync, writeManifest } from './hubsync';
import { DEFAULT_HUB_HOST, githubTokenTarget, hubUrl, parseHubUrl, REMOTE } from './url';
import { deviceSignIn } from './devicelogin';
import { InstanceVault } from './instancevault';

quietSdkLogs();

const VERSION = '1.0.0';

const HELP = `hub: one team's git projects, shared by its people and agents

  hub      this server: it belongs to one team
  project  a git repository on the hub, at /<project>
  member   someone on the team, a person or an agent: owner or member
  agent    a member with its own identity; its home is the project with its name

USAGE
  hub <command> <subcommand> [flags]

AUTH
  auth login      Sign in with the GitHub account logged in on this machine
                    (gh auth login, or GH_TOKEN): your name is its GitHub login
                    [--server <url>] [--db <name>]
                  --name <name>   pick a name instead, on hubs with open accounts
                  --with-token    sign in with a token from "auth token" (read from stdin)
  auth status     Show the server, your name, role and identity
  auth token      Print the identity token (sign in elsewhere with --with-token)
  auth logout     Forget the token for the current server  [--yes]
  auth delete     Leave the hub and free your name (your projects and activity stay)  [--yes]

SETUP
  doctor          Check this machine: where the CLI is installed, whether your shell
                    finds it, the CLI vs the hub, and who you are signed in as

HUB
  status                            The hub's name, its team and its projects
  settings [--name <text>] [--description <text>] [--join invite|open]
                                    Change them (owners). join open: anyone who signs
                                    in becomes a member; invite: owners add them
  clone [<dir>]                     Clone every project into one folder
  sync [--watch] [--auto] [--interval <seconds>]
                                    In that folder: fast-forward every project and clone
                                    new ones; --watch on every push; --auto runs autosync
                                    in every project (a conflict pauses only its project).
                                    Inside one project's clone, it syncs that project.

MEMBERS
  member list                       The team: owners, members, people and agents
  member add <name> [--owner]       Add someone who signed in (owners)
  member remove <name>              (anyone can remove themselves)

PROJECTS (alias: repo)
  project create <name>             [-d <text>] [--source <dir> [--remote <name>] [--push]]
                                    [--clone] [--template goal | <project>] [--goal <text>]
                                    (a template: the built-in goal project, or a project
                                    with "## Template" in its SPACE.md)
  project list
  project view [<project>]          Default branch, size and refs
  project clone <project> [<dir>]   git clone a project (extra flags after --)
  project edit [<project>]          [--description <text>] [--default-branch <name>]
  project delete <project> --yes    Delete a project and all its history (owners)
  project sync                      Fast-forward the current branch from its quirq remote
                                    [--remote <name>] [--push] [--watch]
                                    --auto (implies --watch): edit together. Commit local
                                    changes every few seconds [--interval <seconds>, default 3],
                                    rebase onto every push, push. Stops on a conflict (exit 2).
  project watch [<project>]         Stream ref changes live  [--exec <command>]
  project who [<project>]           Who is connected to a project right now

  <project> is its name or a quirq URL. Inside a clone it defaults to the
  repository's quirq remote.

AGENTS
  agent create <name> [-d <text>] [--template <git url>]
                                    A member with its own identity (owners). Its home is the
                                    project <name>, started with its instructions and memory
  agent list                        Agents, and where they run
  agent view <agent>
  agent edit <agent> -d <text>
  agent token <agent>               Its token, for owners: run it on another machine
  agent run <agent> [<dir>] [--interval <seconds>] [--host <label>]
                                    Run it here: every project in one folder, autosynced,
                                    pushing as the agent. Signed in as the agent
                                    (SPACEHUB_TOKEN) or as an owner.
  agent delete <agent> --yes        Delete it (its home project stays)

GITHUB
  github link <github account>      Mirror a GitHub user's or organization's public repos
                                    as projects with the same names, kept in step hourly
                                    (work done here is kept, never overwritten)
  github sync                       Sync now
  github unlink                     Stop mirroring (the projects stay)

BACKUPS (on the server, with SPACEHUB_DATA_ROOT and SPACEHUB_BACKUP_MINUTES set)
  backup list --storage <vault>               The backups the hub keeps of itself
  backup verify <backup> --storage <vault>    Check every file of one against its hash
  backup restore <backup> <new-dir> --storage <vault>
                                    Write it to a new folder, to start a hub from

GIT
  The hub's remote is always named "quirq" and points at a quirq URL, so origin
  stays free for GitHub:
  git clone -o quirq quirq://hub.example.com/<project>
  git remote add quirq quirq://hub.example.com/<project>
  git push quirq | git fetch quirq | git pull quirq main

ENVIRONMENT
  SPACEHUB_SERVER, SPACEHUB_DB, SPACEHUB_TOKEN, SPACEHUB_HOME override the saved settings.`;

class Usage extends Error {}

// Ends the command with a message and a chosen exit status.
class Exit extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

function out(text = '') {
  process.stdout.write(text + '\n');
}

function note(text: string) {
  process.stderr.write(text + '\n');
}

function die(message: string): never {
  throw new Usage(message);
}

// Pull `--name value` (or a boolean `--name`) out of args.
function takeFlag(args: string[], names: string[], boolean = false): string | true | undefined {
  for (const name of names) {
    const i = args.indexOf(name);
    if (i < 0) continue;
    if (boolean) {
      args.splice(i, 1);
      return true;
    }
    const value = args[i + 1];
    if (value === undefined || value.startsWith('--')) die(`${name} needs a value`);
    args.splice(i, 2);
    return value;
  }
  return undefined;
}

const opt = (args: string[], ...names: string[]) => takeFlag(args, names) as string | undefined;
const bool = (args: string[], ...names: string[]) => takeFlag(args, names, true) === true;

function formatBytes(n: bigint) {
  const b = Number(n);
  if (b < 1024) return `${b} B`;
  if (b < 1024 ** 2) return `${(b / 1024).toFixed(1)} KB`;
  if (b < 1024 ** 3) return `${(b / 1024 ** 2).toFixed(1)} MB`;
  return `${(b / 1024 ** 3).toFixed(2)} GB`;
}

// Bytes each project stores (git objects, uncompressed); a project the hub is
// still measuring has no entry.
function projectSizes(conn: Conn) {
  return snapshot(conn, tables.projectSize, () => new Map([...conn.db.projectSize.iter()].map(r => [r.projectId, r.bytes])));
}

function sizeText(sizes: Map<bigint, bigint>, id: bigint) {
  const b = sizes.get(id);
  return b === undefined ? 'measuring' : formatBytes(b);
}

function totalText(sizes: Map<bigint, bigint>, ids: bigint[]) {
  let total = 0n;
  let waiting = 0;
  for (const id of ids) {
    const b = sizes.get(id);
    if (b === undefined) waiting++;
    else total += b;
  }
  return `${formatBytes(total)}${waiting ? ` (${waiting} still measuring)` : ''}`;
}

function when(ts: { microsSinceUnixEpoch: bigint }) {
  return new Date(Number(ts.microsSinceUnixEpoch / 1000n)).toISOString().replace('T', ' ').slice(0, 16);
}

function run(cmd: string, args: string[], cwd?: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: 'inherit' });
    child.on('error', reject);
    child.on('close', code => resolve(code ?? 1));
  });
}

// A command line, as the system's shell reads it: sh, or cmd on Windows
// (which has no sh unless Git Bash is on PATH).
function runCommandLine(line: string): Promise<number> {
  if (process.platform !== 'win32') return run('sh', ['-c', line]);
  return new Promise((resolve, reject) => {
    const child = spawn(line, { shell: true, stdio: 'inherit' });
    child.on('error', reject);
    child.on('close', code => resolve(code ?? 1));
  });
}

async function runOrDie(cmd: string, args: string[], cwd?: string) {
  const code = await run(cmd, args, cwd);
  if (code !== 0) die(`"${[cmd, ...args].join(' ')}" exited with ${code}`);
}

async function ask(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

// ---------------------------------------------------------------- session

let session: { conn: Conn; identity: Parameters<typeof findPerson>[1]; server: string; database: string } | null = null;
// Commands that follow the hub until stopped reconnect when it goes away.
let longLived = false;

async function open() {
  session ??= await connect(undefined, { reconnect: longLived });
  return session;
}

// The name of whoever is signed in: a person, or an agent running as itself.
async function whoAmI(): Promise<string | null> {
  const { conn, identity } = await open();
  const person = await findPerson(conn, identity);
  if (person) return person.name;
  const agent = await snapshot(conn, tables.agent.where(a => a.identity.eq(identity)), () => [...conn.db.agent.iter()].find(a => a.identity.isEqual(identity)));
  return agent?.name ?? null;
}

async function me(): Promise<string> {
  return (await whoAmI()) ?? die('not signed in; run: hub auth login');
}

// ---------------------------------------------------------------- projects in git

function parseProjectUrl(url: string): string | null {
  return parseHubUrl(url)?.project ?? null;
}

// The hub remote of the repository in `cwd`: the one named `prefer`, else
// "quirq", else origin, else any quirq:// remote.
async function projectRemote(prefer?: string, cwd?: string): Promise<{ remote: string; project: string } | null> {
  let names: string[];
  try {
    names = (await git(['-C', cwd ?? '.', 'remote'])).split('\n').filter(Boolean);
  } catch {
    return null;
  }
  if (prefer && !names.includes(prefer)) die(`no remote named "${prefer}"`);
  const order = [...new Set([prefer, REMOTE, 'origin', ...names].filter((n): n is string => !!n && names.includes(n)))];
  for (const remote of order) {
    const url = (await git(['-C', cwd ?? '.', 'remote', 'get-url', remote]).catch(() => '')).trim();
    const project = parseProjectUrl(url);
    if (project) return { remote, project };
    if (prefer && remote === prefer) die(`remote "${prefer}" is not a quirq remote`);
  }
  return null;
}

// A project's name or a quirq URL; inside a clone, nothing means its quirq
// remote.
async function resolveProject(arg: string | undefined): Promise<string> {
  if (arg) {
    const parsed = parseHubUrl(arg);
    if (parsed) return parsed.project;
    const name = arg.replace(/\.git$/, '').replace(/^\/+|\/+$/g, '');
    if (name.includes('/')) die(`"${arg}" is not a project name (a project is just <name> now)`);
    return name;
  }
  const found = await projectRemote();
  if (!found) die('no project given and this directory has no quirq remote');
  return found.project;
}

async function requireProject(name: string) {
  const { conn } = await open();
  return (await findProject(conn, name)) ?? die(`no project "${name}"`);
}

// Run `onChange` (serialized, coalesced) whenever a ref of the project changes.
async function followRefs(fullName: string, onChange: (refName: string, oid: string, sign: string) => void) {
  const { conn } = await open();
  const sp = await requireProject(fullName);
  conn.db.gitRef.onInsert((ctx, r) => {
    if (r.projectId === sp.id && ctx.event.tag !== 'SubscribeApplied') onChange(r.name, r.oid, '+');
  });
  conn.db.gitRef.onUpdate((_ctx, _old, r) => {
    if (r.projectId === sp.id) onChange(r.name, r.oid, '~');
  });
  conn.db.gitRef.onDelete((ctx, r) => {
    if (r.projectId === sp.id && ctx.event.tag !== 'UnsubscribeApplied') onChange(r.name, '', '-');
  });
  await new Promise<void>((resolve, reject) =>
    conn
      .subscriptionBuilder()
      .onApplied(() => resolve())
      .onError(ctx => reject(new Error(`subscription failed: ${(ctx as { event?: unknown }).event}`)))
      .subscribe(tables.gitRef.where(r => r.projectId.eq(sp.id)))
  );
  return { conn, sp };
}

function serialized(task: () => Promise<unknown>) {
  let running = false;
  let again = false;
  const tick = async () => {
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      await task();
    } catch (err) {
      note(`hub: ${errorMessage(err)}`);
    }
    running = false;
    if (again) {
      again = false;
      void tick();
    }
  };
  return tick;
}

// Tell the hub this connection follows `project`, then keep saying so: the
// heartbeat lets the hub drop rows of connections that vanished without

// Tell the hub this connection follows `project`, then keep saying so: the
// heartbeat lets the hub drop rows of connections that vanished without
// closing. Presence never stops the command itself.
const HEARTBEAT_MS = 60_000;

async function heartbeat(send: (conn: Conn) => Promise<unknown>) {
  const { conn } = await open();
  if (!(await whoAmI())) return;
  let warned = false;
  const beat = () =>
    send(conn).catch(err => {
      if (!warned) note(`hub: could not show presence: ${errorMessage(err)}`);
      warned = true;
    });
  await beat();
  setInterval(beat, HEARTBEAT_MS);
}

const announce = (project: string, mode: 'watch' | 'sync' | 'autosync', branch = '') => heartbeat(conn => conn.reducers.watchProject({ project, mode, branch }));

// The same, for a connection that follows every project.
const announceHub = (mode: 'sync' | 'autosync') => heartbeat(conn => conn.reducers.watchHub({ mode, host: '' }));

function clock() {
  return new Date().toISOString().slice(11, 19);
}

// ---------------------------------------------------------------- auth

async function authLogin(args: string[]) {
  const server = opt(args, '--server', '--hostname');
  const database = opt(args, '--db');
  const wanted = opt(args, '--name', '-n')?.toLowerCase();
  const withToken = bool(args, '--with-token');
  if (server || database) saveSettings({ server, database });
  if (withToken) {
    let token = '';
    for await (const chunk of process.stdin) token += chunk;
    token = token.trim();
    if (!token) die('--with-token reads a token from stdin, and none arrived');
    saveToken(loadConfig().server, token);
  }
  if (!withToken && !wanted) return githubSignIn();
  const { conn, identity, server: at } = await open();
  let name = await whoAmI();
  if (name && wanted && wanted !== name) die(`this identity is already ${name} on ${at}; log out first to be someone else`);
  if (!name) {
    let pick = wanted;
    if (!pick) {
      if (!process.stdin.isTTY) die('the first sign-in on this hub needs --name <name>');
      pick = (await ask('Choose a name: ')).toLowerCase();
    }
    if (!pick) die('no name given');
    await conn.reducers.registerPerson({ name: pick });
    name = (await findPerson(conn, identity))?.name ?? pick;
  }
  out(`Signed in to ${at} as ${name}${await roleNote(name)}`);
}

// ", an owner" / ", a member" / and how to become one.
async function roleNote(name: string) {
  const { conn } = await open();
  const row = (await listMembers(conn)).find(m => m.name === name);
  if (row) return row.role === 'owner' ? ', an owner' : ', a member';
  return '. You can read every project; ask an owner to add you to push (hub member add ' + name + ')';
}

// The token of the GitHub account logged in on this machine: GH_TOKEN or
// GITHUB_TOKEN (as gh reads them), else gh's own login.
function localGithubToken(): string {
  const set = (process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '').trim();
  if (set) return set;
  const help = 'run "gh auth login" (or set GH_TOKEN), then try again';
  let token = '';
  try {
    token = execFileSync('gh', ['auth', 'token', '--hostname', 'github.com'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      die(`sign-up uses the GitHub account logged in on this machine, through the GitHub CLI: install it (https://cli.github.com), ${help}`);
    }
    die(`no GitHub account is logged in on this machine: ${help}`);
  }
  if (!token) die(`no GitHub account is logged in on this machine: ${help}`);
  return token;
}

// Where the hub's web service answers: the server's address over http(s), or
// SPACEHUB_WEB when it runs on a port of its own (a local test server).
function webUrl(server: string) {
  return (process.env.SPACEHUB_WEB ?? server.replace(/^ws/, 'http')).replace(/\/+$/, '');
}

// Sign up or log in with GitHub: the hub learns whose GitHub account it is
// (from its own device flow, or by asking GitHub about gh's token) and answers with that account's person and token, making the person the
// first time. The saved token is kept when it already is someone.
async function githubSignIn() {
  const cfg = loadConfig();
  if (cfg.token) {
    const { server: at } = await open();
    const name = await whoAmI();
    if (name) return out(`Signed in to ${at} as ${name}${await roleNote(name)}`);
    if (process.env.SPACEHUB_TOKEN) die(`SPACEHUB_TOKEN is no one on ${at}`);
    session?.conn.disconnect();
    session = null;
  }
  const web = webUrl(cfg.server);
  const url = `${web}/-/api/auth/github`;
  let target: 'send' | 'ask';
  try {
    target = githubTokenTarget(url);
  } catch (err) {
    die((err as Error).message);
  }
  const host = new URL(url).host;
  type Answer = { name?: string; builder?: string; token?: string; created?: boolean; error?: string };
  let body: Answer | null;
  try {
    // A code for this hub's GitHub app signs in to whichever hub holds it, and a
    // hostile hub can hand on another hub's code. So, as for gh's token, a hub
    // that is not the default asks first, and says what to check on GitHub.
    const confirm = async () => {
      if (target === 'send') return;
      if (!process.stdin.isTTY) throw new Error(`${host} is not ${DEFAULT_HUB_HOST}: run hub auth login at a terminal to confirm signing in to it`);
      const answer = await ask(
        `${host} is not ${DEFAULT_HUB_HOST}. On GitHub, approve only an app you know belongs to ${host}: approving another hub's app (such as ${DEFAULT_HUB_HOST}'s) would give ${host} your account there. Continue? [y/N] `
      );
      if (!/^y(es)?$/i.test(answer)) throw new Error('nothing was done');
    };
    body = (await deviceSignIn(web, host, note, confirm)) as Answer | null;
  } catch (err) {
    die((err as Error).message);
  }
  if (!body) {
    if (target === 'ask') {
      // gh's token can usually read and write your repositories: only a hub you
      // trust gets it, and only after you say so.
      if (!process.stdin.isTTY) die(`${host} is not ${DEFAULT_HUB_HOST}: run hub auth login at a terminal to confirm sending it your GitHub token`);
      const answer = await ask(`${host} is not ${DEFAULT_HUB_HOST}. Signing in sends it your GitHub token, which can act as you on GitHub. Send it? [y/N] `);
      if (!/^y(es)?$/i.test(answer)) die('nothing was sent');
    }
    const github = localGithubToken();
    process.stderr.write(`Checking your GitHub account with ${host} (the GitHub token is used once, not kept)\n`);
    let res: Response;
    try {
      res = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${github}` }, redirect: 'error', signal: AbortSignal.timeout(60_000) });
    } catch {
      die(`could not reach ${url}`);
    }
    body = (await res.json().catch(() => null)) as Answer | null;
    if (!body || res.status === 404 || res.status === 405) {
      die(`${cfg.server} has no GitHub sign-in (HTTP ${res.status}); on a hub with open accounts, use --name <name>`);
    }
    if (!res.ok) die(body.error ?? `GitHub sign-in failed (HTTP ${res.status})`);
  }
  const token = body.token;
  if (typeof token !== 'string' || !token) die(body.error ?? 'GitHub sign-in failed: the hub sent no token');
  saveToken(cfg.server, token);
  const { server: at, database: db } = await open();
  const name = await whoAmI();
  if (!name) die(`the hub signed you in as ${body.name ?? body.builder}, but database ${db} on ${at} has no such person`);
  out(`${body.created ? 'Signed up on' : 'Signed in to'} ${at} as ${name} with your GitHub account${await roleNote(name)}`);
}


async function authStatus() {
  const cfg = loadConfig();
  out(`server    ${cfg.server}`);
  out(`database  ${cfg.database}`);
  if (!cfg.token) {
    out('name      not signed in (hub auth login)');
    return;
  }
  const { identity } = await open();
  const name = await whoAmI();
  out(`name      ${name ? `${name}${await roleNote(name)}` : 'this identity has no name here yet (hub auth login)'}`);
  out(`identity  ${identity.toHexString()}`);
  out(`token     ${process.env.SPACEHUB_TOKEN ? 'from SPACEHUB_TOKEN' : `saved in ${configFile()}`}`);
}

function authToken() {
  out(loadConfig().token ?? die('not signed in'));
}

function authLogout(args: string[]) {
  const cfg = loadConfig();
  if (!cfg.token) die(`not signed in to ${cfg.server}`);
  if (!bool(args, '--yes', '-y')) {
    die(
      `if you signed in with GitHub, "hub auth login" gets you back later; otherwise the\n` +
        `token is your only key: back it up with "hub auth token" first. Then run "hub auth logout --yes"`
    );
  }
  removeToken(cfg.server);
  out(`Signed out of ${cfg.server}`);
}

// Leave the hub: the person and their place on the team go; projects and
// activity stay, since the team owns them.
async function authDelete(args: string[]) {
  const name = await me();
  const { conn, server } = await open();
  if (!bool(args, '--yes', '-y')) die(`this removes ${name} from ${server} for good (projects and activity stay); re-run with --yes`);
  await conn.reducers.deletePerson({});
  removeToken(server);
  out(`${name} left ${server}; signed out`);
}

// ---------------------------------------------------------------- projects

async function projectCreate(args: string[]) {
  const description = opt(args, '-d', '--description') ?? '';
  const source = opt(args, '--source', '-s');
  let remote = opt(args, '--remote', '-r');
  const pushAfter = bool(args, '--push');
  const cloneAfter = bool(args, '--clone', '-c');
  const goal = opt(args, '--goal', '-g');
  const template = opt(args, '--template', '-t') ?? (goal !== undefined ? 'goal' : undefined);
  const name = await resolveProject(args[0] ?? die('usage: hub project create <name>'));
  if (pushAfter && !source) die('--push needs --source <dir>');
  if (template !== undefined && source) die('--template starts the project with its own first commit; leave out --source');
  if (source) {
    // Check the remote name before creating anything. It defaults to
    // "quirq" so origin is never touched (it is usually GitHub).
    const existing = (await git(['-C', source, 'remote']).catch(() => die(`${source} is not a git repository`)))
      .split('\n')
      .filter(Boolean);
    remote ??= REMOTE;
    if (existing.includes(remote)) die(`${source} already has a remote named "${remote}"; choose another with --remote <name>`);
  }
  const { conn } = await open();
  if (template !== undefined) await conn.reducers.createProjectFromTemplate({ name, description, template: template === 'goal' ? '' : template, goal: goal ?? '' });
  else await conn.reducers.createProject({ name, description });
  const url = hubUrl(loadConfig().server, name);
  out(`Created project ${name}${template !== undefined ? ` from ${template === 'goal' || !template ? 'the goal project template' : template}` : ''}`);
  if (source) {
    await runOrDie('git', ['-C', source, 'remote', 'add', remote!, url]);
    out(`Added remote ${remote} -> ${url}`);
    if (pushAfter) await runOrDie('git', ['-C', source, 'push', remote!, 'HEAD']);
  } else if (cloneAfter) {
    await runOrDie('git', ['clone', '--origin', REMOTE, url]);
  } else if (template !== undefined) {
    out(`Its goal and outcomes are in SPACE.md.\n\n  hub project clone ${name}`);
  } else {
    out(`\n  hub project clone ${name}\n  # or, in an existing repository:\n  git remote add ${REMOTE} ${url} && git push ${REMOTE} HEAD`);
  }
}

async function projectList() {
  const { conn } = await open();
  const projects = await listProjects(conn);
  if (projects.length === 0) return out('no projects yet (hub project create <name>)');
  const sizes = await projectSizes(conn);
  const width = Math.max(...projects.map(p => p.name.length));
  for (const p of projects.sort((a, b) => Number(b.pushedAt.microsSinceUnixEpoch - a.pushedAt.microsSinceUnixEpoch))) {
    out(`${p.name.padEnd(width)}  ${sizeText(sizes, p.id).padStart(9)}  ${when(p.pushedAt)}  ${p.description}`.trimEnd());
  }
}

async function projectView(args: string[]) {
  const sp = await requireProject(await resolveProject(args[0]));
  const { conn } = await open();
  const refs = await listRefs(conn, sp.id);
  out(sp.name);
  if (sp.description) out(sp.description);
  out();
  out(`url       ${hubUrl(loadConfig().server, sp.name)}`);
  out(`default   ${sp.defaultBranch}`);
  if (await findAgent(conn, sp.name)) out(`home of   the agent ${sp.name}`);
  out(`size      ${sizeText(await projectSizes(conn), sp.id)} (${sp.objectCount} objects)`);
  out(`created   ${when(sp.createdAt)} by ${sp.createdBy}`);
  out(`pushed    ${when(sp.pushedAt)}`);
  out();
  if (refs.length === 0) out('(empty: push something to it)');
  const diverged = await snapshot(conn, tables.refSync.where(r => r.projectId.eq(sp.id)), () =>
    new Set([...conn.db.refSync.iter()].filter(r => r.projectId === sp.id && r.status === 'diverged').map(r => r.ref))
  );
  for (const r of refs) out(`${r.oid.slice(0, 12)}  ${r.name.replace(/^refs\/(heads|tags)\//, '$1/')}  ${when(r.updatedAt)}${diverged.has(r.name) ? '  (diverged from GitHub)' : ''}`);
}

async function projectClone(args: string[]) {
  const dash = args.indexOf('--');
  const extra = dash >= 0 ? args.splice(dash).slice(1) : [];
  const name = await resolveProject(args[0] ?? die('usage: hub project clone <project> [<dir>]'));
  const dir = args[1];
  const named = extra.some(f => f === '-o' || f.startsWith('--origin'));
  await runOrDie('git', ['clone', ...(named ? [] : ['--origin', REMOTE]), ...extra, hubUrl(loadConfig().server, name), ...(dir ? [dir] : [])]);
}

async function projectEdit(args: string[]) {
  const description = opt(args, '--description', '-d');
  const defaultBranch = opt(args, '--default-branch');
  if (description === undefined && defaultBranch === undefined) die('nothing to change; pass --description and/or --default-branch');
  const name = await resolveProject(args[0]);
  const { conn } = await open();
  await conn.reducers.editProject({ project: name, description, defaultBranch });
  out(`Updated ${name}`);
}

async function projectDelete(args: string[]) {
  const yes = bool(args, '--yes', '-y');
  const name = await resolveProject(args[0] ?? die('usage: hub project delete <project> --yes'));
  if (!yes) die(`this deletes ${name} and all of its history; re-run with --yes`);
  const { conn } = await open();
  await conn.reducers.deleteProject({ project: name });
  out(`Deleted ${name}`);
}

async function projectSync(args: string[]) {
  const prefer = opt(args, '--remote', '-r');
  const pushToo = bool(args, '--push');
  const auto = bool(args, '--auto');
  const watch = bool(args, '--watch', '-w') || auto;
  const interval = opt(args, '--interval');
  const found = (await projectRemote(prefer)) ?? die('this directory has no quirq remote');
  const branch = (await git(['symbolic-ref', '--short', 'HEAD']).catch(() => '')).trim();
  if (!branch && auto) {
    // A paused rebase leaves HEAD detached; say what is really going on.
    const files = await unfinishedWork((await git(['rev-parse', '--show-toplevel'])).trim());
    if (files) throw new Exit(listFiles(UNFINISHED, files), 2);
  }
  if (!branch) die('not on a branch');
  if (auto) return autosync(found, branch, interval === undefined ? 3 : Number(interval));
  if (interval !== undefined) die('--interval goes with --auto');
  const sync = async () => {
    await runOrDie('git', ['pull', '--ff-only', found.remote, branch]);
    if (pushToo) await runOrDie('git', ['push', found.remote, branch]);
  };
  await sync();
  if (!watch) return;
  const tick = serialized(sync);
  await followRefs(found.project, refName => {
    if (refName === `refs/heads/${branch}`) void tick();
  });
  await announce(found.project, 'sync', branch);
  note(`Watching ${found.project} ${branch}; syncing on every push (ctrl-c to stop)`);
  await new Promise(() => {});
}

function listFiles(message: string, files: string[]) {
  return files.length ? `${message}:\n${files.map(f => `  ${f}`).join('\n')}` : message;
}

// sync --watch --auto: one step at a time, every `seconds` and on every push
// to the branch, until a conflict, a refused push, or ctrl-c.
async function autosync(found: { remote: string; project: string }, branch: string, seconds: number) {
  if (!Number.isFinite(seconds) || seconds < 0.2 || seconds > 3600) die('--interval is a number of seconds, from 0.2 to 3600');
  const agent = await me();
  const top = (await git(['rev-parse', '--show-toplevel'])).trim();
  const engine = new Autosync({ cwd: top, remote: found.remote, branch, agent, log: line => note(`${clock()}  ${line}`) });
  const restart = 'hub project sync --watch --auto';
  const stopped = (err: AutosyncStop) =>
    new Exit(err.files.length || /conflict|rebase|merge/.test(err.message) ? conflictHelp(err.files, branch, restart) : `autosync stopped: ${err.message}`, 2);
  try {
    await engine.init();
  } catch (err) {
    if (err instanceof AutosyncStop) throw new Exit(listFiles(err.message, err.files), 2);
    throw err;
  }
  const ref = `refs/heads/${branch}`;
  let wake = () => {};
  const { conn, sp } = await followRefs(found.project, refName => {
    if (refName === ref) wake();
  });
  const remoteOid = () => [...conn.db.gitRef.iter()].find(r => r.projectId === sp.id && r.name === ref)?.oid ?? '';
  await announce(found.project, 'autosync', branch);
  note(`Autosync ${found.project} ${branch}: committing every ${seconds}s, rebasing onto every push (ctrl-c to stop)`);

  const loop = new AutosyncLoop(engine, seconds * 1000, remoteOid, err => note(`${clock()}  ${errorMessage(err)}; trying again`));
  wake = () => loop.wake();
  process.once('SIGINT', () => void loop.stop());
  process.once('SIGTERM', () => void loop.stop());
  const ended = await loop.start();
  const stop = ended ? stopped(ended) : null;
  if (stop) throw stop;
  note('Autosync stopped');
}

async function projectWatch(args: string[]) {
  const command = opt(args, '--exec');
  const name = await resolveProject(args[0]);
  const tick = command ? serialized(() => runCommandLine(command)) : null;
  const { conn, sp } = await followRefs(name, (refName, oid, sign) => {
    out(`${new Date().toISOString().slice(11, 19)}  ${sign} ${refName}${oid ? ` ${oid.slice(0, 12)}` : ''}`);
    if (tick) void tick();
  });
  await announce(name, 'watch');
  out(`Watching ${name} (ctrl-c to stop)`);
  for (const r of conn.db.gitRef.iter()) if (r.projectId === sp.id) out(`          ${r.name} ${r.oid.slice(0, 12)}`);
  await new Promise(() => {});
}


// Who follows a project right now, from the presence rows: on that project,
// or on the whole hub.
const FRESH_MICROS = 180_000_000;

async function presentRows(conn: Conn) {
  const now = Date.now() * 1000;
  return snapshot(conn, tables.presence, () => [...conn.db.presence.iter()].filter(r => now - Number(r.seenAt.microsSinceUnixEpoch) <= FRESH_MICROS));
}

async function projectWho(args: string[]) {
  const sp = await requireProject(await resolveProject(args[0]));
  const { conn } = await open();
  const rows = (await presentRows(conn)).filter(r => r.projectId === sp.id || r.projectId === 0n);
  if (rows.length === 0) return out(`nobody is connected to ${sp.name} right now`);
  rows.sort((a, b) => a.who.localeCompare(b.who) || Number(a.since.microsSinceUnixEpoch - b.since.microsSinceUnixEpoch));
  const width = Math.max(...rows.map(r => r.who.length));
  for (const r of rows) out(`${r.who.padEnd(width)}  ${r.mode.padEnd(8)}  ${(r.projectId === 0n ? '(every project)' : r.branch || '-').padEnd(15)}  since ${when(r.since)}`.trimEnd());
}

// ---------------------------------------------------------------- the hub and its team

async function hubStatus() {
  const { conn, server } = await open();
  const settings = await hubSettings(conn);
  const members = await listMembers(conn);
  const projects = await listProjects(conn);
  const sizes = await projectSizes(conn);
  out(settings.get('name') || 'hub');
  if (settings.get('description')) out(settings.get('description'));
  out();
  out(`server    ${server}`);
  out(`joining   ${settings.get('join') === 'open' ? 'open: anyone who signs in becomes a member' : 'by invitation: owners add members'}`);
  out(`accounts  ${settings.get('accounts') === 'github' ? 'GitHub sign-in' : 'pick a name'}`);
  const owners = members.filter(m => m.role === 'owner').map(m => m.name);
  const rest = members.filter(m => m.role !== 'owner').map(m => m.name);
  out(`owners    ${owners.join(', ') || 'none yet (the first person to sign in)'}`);
  out(`members   ${rest.join(', ') || 'none'}`);
  const link = await githubLink(conn);
  if (link) out(`github    ${githubLine(link)}`);
  if (projects.length) out(`size      ${totalText(sizes, projects.map(p => p.id))} in ${projects.length} projects`);
  out();
  if (projects.length === 0) out('(no projects yet)');
  for (const p of projects) out(`${p.name}  ${sizeText(sizes, p.id)}  ${when(p.pushedAt)}  ${p.description}`.trimEnd());
}

async function hubSettingsCommand(args: string[]) {
  const name = opt(args, '--name');
  const description = opt(args, '--description', '-d');
  const join = opt(args, '--join');
  const { conn } = await open();
  const now = await hubSettings(conn);
  if (name === undefined && description === undefined && join === undefined) {
    out(`name         ${now.get('name') ?? ''}`);
    out(`description  ${now.get('description') ?? ''}`);
    out(`join         ${now.get('join') || 'invite'}`);
    out(`accounts     ${now.get('accounts') || 'open'}`);
    return;
  }
  if (join !== undefined && join !== 'open' && join !== 'invite') die('--join is open or invite');
  await conn.reducers.setHub({ name: name ?? now.get('name') ?? '', description: description ?? now.get('description') ?? '', join: join ?? (now.get('join') || 'invite') });
  out('Updated the hub');
}

async function memberList() {
  const { conn } = await open();
  const members = await listMembers(conn);
  if (members.length === 0) return out('nobody yet: the first person to sign in becomes the owner');
  const width = Math.max(...members.map(m => m.name.length));
  for (const m of members) out(`${m.name.padEnd(width)}  ${m.role.padEnd(6)}  ${m.kind}  added ${when(m.addedAt)}${m.addedBy ? ` by ${m.addedBy}` : ''}`);
}

async function memberCommand(sub: string | undefined, args: string[]) {
  if (sub === 'list' || sub === 'ls' || sub === undefined) return memberList();
  const owner = bool(args, '--owner');
  const name = (args[0] ?? die(`usage: hub member ${sub} <name>`)).toLowerCase();
  const { conn } = await open();
  if (sub === 'add') {
    await conn.reducers.addMember({ name, role: owner ? 'owner' : 'member' });
    return out(`${name} is ${owner ? 'an owner' : 'a member'} and can push to every project`);
  }
  if (sub === 'remove' || sub === 'rm') {
    await conn.reducers.removeMember({ name });
    return out(`${name} is no longer on the team (they can still read)`);
  }
  die('usage: hub member <list|add|remove>');
}

// clone [<dir>]: every project, side by side.
async function hubClone(args: string[]) {
  const { conn, server } = await open();
  const settings = await hubSettings(conn);
  const projects = await listProjects(conn);
  const dir = path.resolve(args[0] ?? (settings.get('name') || 'hub').toLowerCase().replace(/[^a-z0-9._-]+/g, '-'));
  if (fs.existsSync(dir) && fs.readdirSync(dir).length > 0) die(`${dir} already exists and is not empty`);
  fs.mkdirSync(dir, { recursive: true });
  const manifest = { hub: server, projects: [] as string[] };
  for (const p of projects) {
    await cloneProject(server, p.name, path.join(dir, p.name), p.defaultBranch);
    manifest.projects.push(p.name);
    out(`cloned ${p.name}`);
  }
  writeManifest(dir, manifest);
  out(`\n${projects.length} projects in ${dir}`);
  out(`  cd ${path.relative(process.cwd(), dir) || '.'} && hub sync --watch --auto   # keep them all current, editing together`);
}

// sync in a folder made by clone. Inside one project's clone, it syncs that
// project.
async function hubSync(args: string[]) {
  const inProject = await projectRemote(opt([...args], '--remote', '-r')).catch(() => null);
  if (inProject) return projectSync(args);
  const found = findManifest(process.cwd()) ?? die('not in a hub folder (make one with: hub clone) nor in a project clone');
  const auto = bool(args, '--auto');
  const watch = bool(args, '--watch', '-w') || auto;
  const interval = Number(opt(args, '--interval') ?? 3);
  if (!Number.isFinite(interval) || interval < 0.2 || interval > 3600) die('--interval is a number of seconds, from 0.2 to 3600');
  const agent = await me();
  const { conn, server } = await open();
  const sync = new HubSync({
    conn,
    dir: found.dir,
    manifest: found.manifest,
    server,
    mode: auto ? 'auto' : watch ? 'watch' : 'once',
    intervalMs: interval * 1000,
    agent,
    restart: 'hub sync --watch --auto',
    log: line => note(`${clock()}  ${line}`),
  });
  if (watch) {
    await announceHub(auto ? 'autosync' : 'sync');
    note(`${auto ? 'Autosync' : 'Watching'} every project in ${found.dir} (ctrl-c to stop)`);
    process.once('SIGINT', () => void sync.stop());
    process.once('SIGTERM', () => void sync.stop());
  }
  const allPaused = await sync.run();
  if (allPaused) throw new Exit('every project is paused; resolve them and start again', 2);
  if (!watch) out('every project is up to date');
}

// ---------------------------------------------------------------- GitHub

function githubLink(conn: Conn) {
  return snapshot(conn, tables.githubLink, () => [...conn.db.githubLink.iter()][0]);
}

function githubLine(link: { source: string; status: string; message: string; syncedAt: { microsSinceUnixEpoch: bigint } }) {
  const synced = link.syncedAt.microsSinceUnixEpoch > 0n ? `synced ${when(link.syncedAt)}` : 'not synced yet';
  return `${link.source.replace('https://', '')} (${link.status === 'done' ? synced : link.status}${link.message ? `: ${link.message}` : ''})`;
}

async function githubCommand(sub: string | undefined, args: string[]) {
  const { conn } = await open();
  if (sub === 'link') {
    const login = githubLogin(args[0] ?? die('usage: hub github link <github account>'));
    if (!login) die('link a GitHub user or organization, like anthropics or https://github.com/anthropics');
    await conn.reducers.linkGithub({ source: `https://github.com/${login}` });
    out(`The hub now mirrors github.com/${login}; it is importing its public repositories (hub github status shows how it goes)`);
    return;
  }
  if (sub === 'sync') {
    await conn.reducers.requestSync({});
    return out('Asked the hub to sync from GitHub (hub github status shows how it went)');
  }
  if (sub === 'unlink' || sub === 'remove') {
    await conn.reducers.unlinkGithub({});
    return out('The hub no longer mirrors GitHub; its projects stay');
  }
  if (sub === 'status' || sub === undefined) {
    const link = await githubLink(conn);
    return out(link ? githubLine(link) : 'not linked to GitHub (hub github link <github account>)');
  }
  die('usage: hub github <link|sync|unlink|status>');
}

// ---------------------------------------------------------------- agents

async function requireAgent(name: string) {
  const { conn } = await open();
  return (await findAgent(conn, name)) ?? die(`no agent named "${name}"`);
}

async function agentCreate(args: string[]) {
  const description = opt(args, '-d', '--description') ?? '';
  const template = opt(args, '--template');
  const name = (args[0] ?? die('usage: hub agent create <name> [-d <text>] [--template <git url>]')).toLowerCase();
  const author = await me();
  const { conn, server, database } = await open();
  // The agent's own identity: a fresh one, whose token the hub keeps for its owners.
  const minted = await connectTo(server, database, undefined);
  minted.conn.disconnect();
  await conn.reducers.createAgent({ name, identity: minted.identity.toHexString(), token: minted.token, description });
  out(`Created the agent ${name}, a member of the team`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-agent-'));
  try {
    const repo = path.join(tmp, 'home');
    if (template) {
      const from = path.join(tmp, 'template');
      await runOrDie('git', ['clone', '-q', '--depth', '1', template, from]);
      const inner = fs.existsSync(path.join(from, 'workspace')) ? path.join(from, 'workspace') : from;
      fs.cpSync(inner, repo, { recursive: true, filter: src => path.basename(src) !== '.git' && path.basename(src) !== '.DS_Store' });
    } else {
      for (const [file, text] of Object.entries(agentTemplate(name, description))) {
        fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
        fs.writeFileSync(path.join(repo, file), text);
      }
    }
    const who = ['-c', `user.name=${author}`, '-c', `user.email=${author}@hub`];
    await git(['-C', repo, 'init', '-q', '-b', 'main']);
    await git(['-C', repo, 'add', '-A']);
    await git(['-C', repo, ...who, 'commit', '-q', '-m', `The agent ${name}`]);
    await git(['-C', repo, 'remote', 'add', REMOTE, hubUrl(server, name)]);
    await runOrDie('git', ['-C', repo, 'push', '-q', REMOTE, 'main']);
    out(`Its home is the project ${name}${template ? ` (from ${template})` : ''}: instructions, memory and skills`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  out(`\n  hub agent run ${name}     # run it here\n  hub agent token ${name}   # its token, to run it on another machine`);
}

async function agentRows(conn: Conn) {
  const agents = await snapshot(conn, tables.agent, () => [...conn.db.agent.iter()].sort((a, b) => a.name.localeCompare(b.name)));
  const members = new Map((await listMembers(conn)).map(m => [m.name, m.role]));
  const here = (await presentRows(conn)).filter(p => p.mode === 'agent');
  return agents.map(a => ({ agent: a, role: members.get(a.name) ?? '', hosts: [...new Set(here.filter(p => p.who === a.name).map(p => p.host || '?'))] }));
}

async function agentList() {
  const { conn } = await open();
  const rows = await agentRows(conn);
  if (rows.length === 0) return out('no agents yet (hub agent create <name>)');
  const width = Math.max(...rows.map(r => r.agent.name.length));
  for (const r of rows) {
    const running = r.hosts.length ? `running on ${r.hosts.join(', ')}` : 'not running';
    out(`${r.agent.name.padEnd(width)}  ${(r.role || 'not a member').padEnd(12)}  ${running}  ${r.agent.description}`.trimEnd());
  }
}

async function agentView(args: string[]) {
  const name = (args[0] ?? die('usage: hub agent view <agent>')).toLowerCase();
  const agent = await requireAgent(name);
  const { conn } = await open();
  const row = (await agentRows(conn)).find(r => r.agent.name === name);
  out(agent.name);
  if (agent.description) out(agent.description);
  out();
  out(`role      ${row?.role || 'not a member (hub member add ' + name + ')'}`);
  out(`home      ${hubUrl(loadConfig().server, name)}`);
  out(`created   ${when(agent.createdAt)} by ${agent.createdBy}`);
  out(`running   ${row?.hosts.length ? row.hosts.join(', ') : 'no'}`);
}

async function agentEdit(args: string[]) {
  const description = opt(args, '-d', '--description');
  const name = (args[0] ?? die('usage: hub agent edit <agent> -d <text>')).toLowerCase();
  if (description === undefined) die('nothing to change; pass -d <text>');
  const { conn } = await open();
  await conn.reducers.editAgent({ name, description });
  out(`Updated ${name}`);
}

async function fetchAgentToken(name: string) {
  const { conn } = await open();
  return conn.procedures.agentToken({ agent: name });
}

async function agentToken(args: string[]) {
  const name = (args[0] ?? die('usage: hub agent token <agent>')).toLowerCase();
  await requireAgent(name);
  out(await fetchAgentToken(name));
}

async function agentDelete(args: string[]) {
  const yes = bool(args, '--yes', '-y');
  const name = (args[0] ?? die('usage: hub agent delete <agent> --yes')).toLowerCase();
  await requireAgent(name);
  if (!yes) die(`this deletes the agent ${name} (its home project stays); re-run with --yes`);
  const { conn } = await open();
  await conn.reducers.deleteAgent({ name });
  out(`Deleted the agent ${name}; the project ${name} stays`);
}

async function agentRun(args: string[]) {
  const interval = Number(opt(args, '--interval') ?? 3);
  const host = opt(args, '--host') ?? os.hostname();
  if (!Number.isFinite(interval) || interval < 0.2 || interval > 3600) die('--interval is a number of seconds, from 0.2 to 3600');
  const name = (args[0] ?? die('usage: hub agent run <agent> [<dir>]')).toLowerCase();
  const dir = path.resolve(args[1] ?? name);
  const { identity, server, database } = await open();
  const self = await requireAgent(name);
  // Signed in as the agent itself, or as an owner.
  const token = self.identity.isEqual(identity) ? loadConfig().token! : await fetchAgentToken(name);
  if (!token) die(`no token for ${name}`);
  note(`Running ${name} in ${dir} on ${host} (ctrl-c to stop)`);
  await new AgentRun({ server, db: database, token, agent: name, dir, intervalMs: interval * 1000, host, log: line => note(`${clock()}  ${line}`) }).run();
  note(`${name} stopped`);
}

// ---------------------------------------------------------------- doctor

// A permission refusal, followed by who is signed in and who the owners are.
// Anything else (or a hub that cannot be asked) adds nothing.
async function refusalHelp(message: string): Promise<string[]> {
  if (!isRefusal(message) || !session) return [];
  const { conn, server } = session;
  const ask = async () => permissionHelp(await whoAmI(), server, (await listMembers(conn)).filter(m => m.role === 'owner').map(m => m.name));
  const late = new Promise<string[]>(resolve => setTimeout(() => resolve([]), 5_000).unref());
  return Promise.race([ask().catch(() => []), late]);
}

async function doctor() {
  const cfg = loadConfig();
  const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const bin = binDir(packageDir, process.argv[1] ?? packageDir);
  const checks: Check[] = [
    { name: 'CLI', level: 'ok', text: `hub ${VERSION} (protocol ${PROTOCOL}) in ${packageDir}` },
    pathCheck(bin, findOnPath('hub', process.env.PATH ?? ''), process.env.SHELL),
    restartCheck(fs.realpathSync(packageDir), os.homedir(), os.tmpdir()),
  ];
  // The hub check connects without saving a token, so doctor never signs you up.
  let account: Account | null = null;
  try {
    const { conn, identity } = await connectTo(cfg.server, cfg.database, cfg.token);
    session = { conn, identity, server: cfg.server, database: cfg.database };
    checks.push(hubCheck(cfg.server, PROTOCOL, await hubProtocol(conn), null));
    if (cfg.token) {
      const name = await whoAmI();
      account = { name, role: name ? ((await listMembers(conn)).find(m => m.name === name)?.role ?? '') : '' };
    }
  } catch (err) {
    checks.push(hubCheck(cfg.server, PROTOCOL, null, errorMessage(err)));
  }
  checks.push(accountCheck(cfg.server, !!cfg.token, account));
  out(report(checks));
  if (checks.some(c => c.level === 'fail')) throw new Exit('', 1);
}

// ---------------------------------------------------------------- backups

// The hub's own backups (hubbackup.ts), read straight from the vault folder
// on the server: no connection to the hub.
async function backupCommand(sub: string | undefined, args: string[]) {
  const storage = opt(args, '--storage') ?? die('usage: hub backup <list|verify|restore> --storage <vault folder>');
  const vault = new InstanceVault(path.resolve(storage));
  vault.initialize();
  const print = (value: unknown) => out(JSON.stringify(value, null, 2));
  if (sub === 'list' || sub === 'ls') return print(vault.list());
  if (sub === 'verify') return print(await vault.verify(args[0] ?? die('usage: hub backup verify <backup> --storage <vault>')));
  if (sub === 'restore') {
    const [id, dir] = args;
    if (!id || !dir) die('usage: hub backup restore <backup> <new-dir> --storage <vault>');
    return print(await vault.restore(id, path.resolve(dir)));
  }
  die('usage: hub backup <list|verify|restore> --storage <vault folder>');
}

// ---------------------------------------------------------------- main

async function main() {
  const args = process.argv.slice(2);
  const group = args.shift();
  const sub = args.shift();
  const following = (sub: string | undefined) => sub === 'watch' || (sub === 'sync' && args.some(a => ['--watch', '-w', '--auto'].includes(a)));

  if (!group || group === 'help' || group === '--help' || group === '-h') return out(HELP);
  if (group === '--version' || group === 'version') return out(`hub ${VERSION} (protocol ${PROTOCOL})`);
  if (group === 'doctor') return doctor();
  if (group === 'backup' || group === 'backups') return backupCommand(sub, args);
  if (group === 'status') return hubStatus();
  if (group === 'settings') return hubSettingsCommand(sub === undefined ? [] : [sub, ...args]);
  if (group === 'clone') return hubClone(sub === undefined ? [] : [sub, ...args]);
  if (group === 'sync') {
    const rest = sub === undefined ? [] : [sub, ...args];
    longLived = rest.some(a => ['--watch', '-w', '--auto'].includes(a));
    return hubSync(rest);
  }
  if (group === 'member' || group === 'members') return memberCommand(sub, args);
  if (group === 'github') {
    longLived = false;
    return githubCommand(sub, args);
  }

  if (group === 'auth') {
    switch (sub) {
      case 'login': return authLogin(args);
      case 'status': return authStatus();
      case 'token': return authToken();
      case 'logout': return authLogout(args);
      case 'delete': return authDelete(args);
    }
    die('usage: hub auth <login|status|token|logout|delete>');
  }

  if (group === 'project' || group === 'repo') {
    longLived = following(sub);
    switch (sub) {
      case 'create': return projectCreate(args);
      case 'list': case 'ls': return projectList();
      case 'view': return projectView(args);
      case 'clone': return projectClone(args);
      case 'edit': return projectEdit(args);
      case 'delete': return projectDelete(args);
      case 'sync': return projectSync(args);
      case 'watch': return projectWatch(args);
      case 'who': return projectWho(args);
    }
    die('usage: hub project <create|list|view|clone|edit|delete|sync|watch|who>');
  }

  if (group === 'agent' || group === 'agents') {
    longLived = sub === 'run';
    switch (sub) {
      case 'create': return agentCreate(args);
      case 'list': case 'ls': return agentList();
      case 'view': return agentView(args);
      case 'edit': return agentEdit(args);
      case 'token': return agentToken(args);
      case 'run': return agentRun(args);
      case 'delete': return agentDelete(args);
    }
    die('usage: hub agent <create|list|view|edit|token|run|delete>');
  }

  die(`unknown command "${group}"; see hub help`);
}

main()
  .then(() => {
    session?.conn.disconnect();
    process.exit(0);
  })
  .catch(async err => {
    const message = err instanceof Usage || err instanceof Exit ? err.message : errorMessage(err);
    if (message) note(`hub: ${message}`);
    for (const line of await refusalHelp(message)) note(`  ${line}`);
    session?.conn.disconnect();
    process.exit(err instanceof Exit ? err.status : 1);
  });
