// One hub, one team: people, members, agents, projects, pushes, presence and
// the GitHub link, run in SpacetimeDB's in-process module harness (no server
// needed): npm test.
import { describe, expect, it } from 'vitest';
import { ConnectionId, TimeDuration } from 'spacetimedb';
import { createModuleTestHarness, TestAuth } from 'spacetimedb/server/test-utils';
import spacetimedb, * as mod from '../src/index';
import { Sha1, objectHeader } from '../src/sha1';
import { renderUi } from '../src/ui';

let nextConnection = 1n;
function as(subject: string) {
  const payload = JSON.stringify({ iss: 'https://test.example', sub: subject, aud: ['spacetimedb'], iat: 0 });
  return TestAuth.fromJwtPayload(payload, new ConnectionId(nextConnection++));
}

const encoder = new TextEncoder();
function object(kind: string, text: string) {
  const data = encoder.encode(text);
  return { oid: new Sha1().update(objectHeader(kind, data.length)).update(data).hex(), kind, data };
}

const TREE = object('tree', '');
function commit(message: string, parent?: string) {
  const who = 'e2e <e2e@example.com> 0 +0000';
  return object('commit', `tree ${TREE.oid}\n${parent ? `parent ${parent}\n` : ''}author ${who}\ncommitter ${who}\n\n${message}\n`);
}

const admin = as('admin');

function hub() {
  const h = createModuleTestHarness(spacetimedb, mod);
  const call = (auth: TestAuth, reducer: (ctx: any, args: any) => void, args: object = {}) =>
    h.withReducerTx(auth, ctx => reducer(ctx, args));
  const hex = (auth: TestAuth) => h.withReducerTx(auth, ctx => ctx.sender.toHexString());
  call(admin, mod.claimAdmin);
  const alice = as('alice');
  const bob = as('bob');
  call(alice, mod.registerPerson, { name: 'alice' });
  call(bob, mod.registerPerson, { name: 'Bob' });
  call(alice, mod.createProject, { name: 'notes', description: '' });
  const push = (auth: TestAuth, c: ReturnType<typeof commit>, oldOid: string, project = 'notes') => {
    call(auth, mod.putObjects, { project, objects: [TREE, c] });
    call(auth, mod.updateRef, { project, name: 'refs/heads/main', oldOid, newOid: c.oid, force: false });
  };
  const kinds = () => [...h.db.activity.iter()].map(e => `${e.who} ${e.kind} ${e.subject}`.trim());
  const role = (name: string) => h.db.member.name.find(name)?.role ?? '';
  return { h, call, hex, alice, bob, push, kinds, role };
}

describe('the team', () => {
  it('makes the first person to join its owner, and the rest wait for an invite', () => {
    const { role, kinds } = hub();
    expect(role('alice')).toBe('owner');
    expect(role('bob')).toBe('');
    expect(kinds()).toEqual(expect.arrayContaining(['alice person_joined', 'alice member_added alice', 'bob person_joined', 'alice project_created']));
  });

  it('lets everyone who signs in join an open hub', () => {
    const { call, alice, role } = hub();
    call(alice, mod.setHub, { name: 'Acme', description: 'we build things', join: 'open' });
    call(as('carol'), mod.registerPerson, { name: 'carol' });
    expect(role('carol')).toBe('member');
    expect(() => call(alice, mod.setHub, { name: '', description: '', join: 'everyone' })).toThrow(/join is/);
  });

  it('lets only owners add members, change roles, and keeps one owner', () => {
    const { call, alice, bob, role, kinds } = hub();
    expect(() => call(bob, mod.addMember, { name: 'bob', role: 'member' })).toThrow(/only owners/);
    expect(() => call(alice, mod.addMember, { name: 'nobody', role: 'member' })).toThrow(/no person or agent/);
    call(alice, mod.addMember, { name: 'Bob', role: 'member' });
    expect(role('bob')).toBe('member');
    expect(kinds()).toContain('alice member_added bob');
    expect(() => call(alice, mod.removeMember, { name: 'alice' })).toThrow(/last owner/);
    expect(() => call(alice, mod.addMember, { name: 'alice', role: 'member' })).toThrow(/last owner/);
    call(alice, mod.addMember, { name: 'bob', role: 'owner' });
    call(alice, mod.addMember, { name: 'alice', role: 'member' });
    expect([role('alice'), role('bob')]).toEqual(['member', 'owner']);
    // A member can leave; only owners remove others.
    call(as('carol'), mod.registerPerson, { name: 'carol' });
    call(bob, mod.addMember, { name: 'carol', role: 'member' });
    expect(() => call(alice, mod.removeMember, { name: 'carol' })).toThrow(/only owners/);
    call(alice, mod.removeMember, { name: 'alice' });
    expect(role('alice')).toBe('');
  });

  it('lets members create projects and push; people who are not members only read', () => {
    const { h, call, alice, bob, push } = hub();
    const first = commit('first');
    expect(() => push(bob, first, '')).toThrow(/not a member/);
    expect(() => call(bob, mod.createProject, { name: 'mine', description: '' })).toThrow(/only members/);
    call(alice, mod.addMember, { name: 'bob', role: 'member' });
    push(bob, first, '');
    expect(h.db.gitRef.projectId.filter(h.db.project.name.find('notes')!.id).next().value?.oid).toBe(first.oid);
    call(bob, mod.createProject, { name: 'mine', description: '' });
    // Edits, imports and deletes stay with owners.
    expect(() => call(bob, mod.editProject, { project: 'notes', description: 'x', defaultBranch: undefined })).toThrow(/only owners/);
    expect(() => call(bob, mod.startImport, { project: 'notes', source: 'https://github.com/o/r' })).toThrow(/only owners/);
    expect(() => call(bob, mod.deleteProject, { project: 'mine' })).toThrow(/only owners/);
    // (Deleting runs an index prefix scan the in-process harness cannot do; scripts/e2e.sh covers it.)
  });

  it('keeps project names to ones the hub can serve at /<project>', () => {
    const { call, alice } = hub();
    for (const name of ['-', '.hidden', 'v1', 'healthz', 'x.git', 'a/b', ''])
      expect(() => call(alice, mod.createProject, { name, description: '' })).toThrow(/project name/);
    expect(() => call(alice, mod.createProject, { name: 'notes', description: '' })).toThrow(/already exists/);
    call(alice, mod.createProject, { name: 'Site.v2', description: '' });
  });

  it('lets a person leave, but not the last owner, and frees the name', () => {
    const { h, call, alice, bob, role } = hub();
    call(alice, mod.addMember, { name: 'bob', role: 'member' });
    expect(() => call(alice, mod.deletePerson)).toThrow(/last owner/);
    call(bob, mod.deletePerson);
    expect(h.db.person.name.find('bob')).toBeFalsy();
    expect(role('bob')).toBe('');
    call(as('bob2'), mod.registerPerson, { name: 'bob' });
  });
});

describe('accounts', () => {
  it('signs people in with GitHub on a GitHub hub, named after their login', () => {
    const { h, call, hex } = hub();
    call(admin, mod.setAccounts, { source: 'github' });
    expect(() => call(as('x'), mod.registerPerson, { name: 'x' })).toThrow(/sign in with GitHub/);
    const me = as('dana-identity');
    expect(() => call(me, mod.githubLinkPerson, { githubId: 7n, login: 'Dana', identity: hex(me), token: 't' })).toThrow(/only the hub admin/);
    call(admin, mod.githubLinkPerson, { githubId: 7n, login: 'Dana', identity: hex(me), token: 't' });
    expect(h.db.person.name.find('dana')?.identity.toHexString()).toBe(hex(me));
    expect(() => call(admin, mod.githubLinkPerson, { githubId: 7n, login: 'Dana', identity: hex(as('other')), token: 't' })).toThrow(/already/);
  });

  it('takes the name from the admin at start, and lets owners change it', () => {
    const { h, call, alice, bob } = hub();
    call(admin, mod.setHub, { name: 'quirq', description: '', join: '' });
    expect(h.db.hubSetting.key.find('name')?.value).toBe('quirq');
    expect(() => call(bob, mod.setHub, { name: 'mine', description: '', join: '' })).toThrow(/only owners/);
    call(alice, mod.setHub, { name: 'Quirq', description: 'the team', join: '' });
    expect(h.db.hubSetting.key.find('name')?.value).toBe('Quirq');
  });
});

describe('agents', () => {
  const id = (n: number) => n.toString(16).padStart(64, '0');

  it('are made by owners, with a home project of their name, as members', () => {
    const { h, call, alice, bob, role, kinds } = hub();
    expect(() => call(bob, mod.createAgent, { name: 'scout', identity: id(1), token: 't', description: '' })).toThrow(/only owners/);
    expect(() => call(alice, mod.createAgent, { name: 'notes', identity: id(1), token: 't', description: '' })).toThrow(/already a project/);
    expect(() => call(alice, mod.createAgent, { name: 'bob', identity: id(1), token: 't', description: '' })).toThrow(/taken/);
    call(alice, mod.createAgent, { name: 'Scout', identity: id(1), token: 'one', description: 'reads the web' });
    expect(h.db.agent.name.find('scout')).toBeDefined();
    expect(h.db.project.name.find('scout')?.description).toBe('reads the web');
    expect(role('scout')).toBe('member');
    expect(kinds()).toContain('alice agent_created scout');
    expect(() => call(alice, mod.createProject, { name: 'other', description: '' })).not.toThrow();
    expect(() => call(alice, mod.addMember, { name: 'scout', role: 'owner' })).toThrow(/not owners/);
    expect(() => call(alice, mod.deleteProject, { project: 'scout' })).toThrow(/home of an agent/);
  });

  it('push as themselves: everywhere while members, always to their home', () => {
    const { h, call, hex, alice, push } = hub();
    const scout = as('scout');
    call(alice, mod.createAgent, { name: 'scout', identity: hex(scout), token: 'one', description: '' });
    const first = commit('first');
    push(scout, first, '');
    const soul = commit('soul');
    push(scout, soul, '', 'scout');
    call(alice, mod.removeMember, { name: 'scout' });
    expect(() => push(scout, commit('late', first.oid), first.oid)).toThrow(/not a member/);
    push(scout, commit('soul 2', soul.oid), soul.oid, 'scout');
    // Back on the team.
    call(alice, mod.addMember, { name: 'scout', role: 'member' });
    push(scout, commit('back', first.oid), first.oid);
  });

  it('are deleted by owners only, leaving their home behind', () => {
    const { h, call, alice, bob, role } = hub();
    call(alice, mod.createAgent, { name: 'scout', identity: id(1), token: 'one', description: '' });
    call(alice, mod.addMember, { name: 'bob', role: 'member' });
    expect(() => call(bob, mod.deleteAgent, { name: 'scout' })).toThrow(/only owners/);
    call(alice, mod.deleteAgent, { name: 'scout' });
    expect(h.db.agent.name.find('scout')).toBeFalsy();
    expect(role('scout')).toBe('');
    expect(h.db.project.name.find('scout')).toBeDefined();
  });
});

describe('presence', () => {
  it('follows a project, and the whole hub, until the connection goes', () => {
    const { h, call, hex, alice } = hub();
    call(alice, mod.watchProject, { project: 'notes', mode: 'sync', branch: 'main' });
    expect([...h.db.presence.iter()].map(p => [p.who, p.mode, p.branch])).toEqual([['alice', 'sync', 'main']]);
    const runner = as('alice-agent-run');
    call(alice, mod.createAgent, { name: 'scout', identity: hex(runner), token: 't', description: '' });
    call(runner, mod.watchHub, { mode: 'agent', host: 'laptop' });
    expect([...h.db.presence.iter()].find(p => p.who === 'scout')).toMatchObject({ projectId: 0n, host: 'laptop' });
    expect(() => call(alice, mod.watchHub, { mode: 'dance', host: '' })).toThrow(/invalid presence mode/);
    expect(() => call(as('stranger'), mod.watchHub, { mode: 'watch', host: '' })).toThrow(/no person or agent/);
    call(alice, mod.unwatch);
    expect([...h.db.presence.iter()].map(p => p.who)).toEqual(['scout']);
  });

  it('sweeps rows whose heartbeat stopped when a client connects', () => {
    const { h, call, alice } = hub();
    call(alice, mod.watchProject, { project: 'notes', mode: 'watch', branch: '' });
    h.clock.advance(TimeDuration.fromMillis(10 * 60 * 1000));
    h.withReducerTx(as('later'), ctx => mod.clientConnected(ctx as any, {}));
    expect([...h.db.presence.iter()]).toEqual([]);
  });
});

describe('GitHub link', () => {
  it('lets owners link the hub to one GitHub account, and the admin sync it', () => {
    const { h, call, alice, bob, kinds } = hub();
    expect(() => call(bob, mod.linkGithub, { source: 'https://github.com/acme' })).toThrow(/only owners/);
    expect(() => call(alice, mod.linkGithub, { source: 'https://gitlab.com/acme' })).toThrow(/GitHub organization/);
    call(alice, mod.linkGithub, { source: 'https://github.com/acme/' });
    expect(h.db.githubLink.key.find('hub')).toMatchObject({ source: 'https://github.com/acme', status: 'requested' });
    expect(kinds()).toContain('alice github_linked https://github.com/acme');
    // The admin, syncing, makes and fills projects like a member.
    call(admin, mod.setLinkStatus, { status: 'running', message: '', projects: 0 });
    call(admin, mod.createProject, { name: 'acme-site', description: 'mirrored' });
    const first = commit('from github');
    call(admin, mod.putObjects, { project: 'acme-site', objects: [TREE, first] });
    call(admin, mod.updateRef, { project: 'acme-site', name: 'refs/heads/main', oldOid: '', newOid: first.oid, force: false });
    call(admin, mod.setLinkStatus, { status: 'done', message: 'ok', projects: 1 });
    expect(h.db.githubLink.key.find('hub')).toMatchObject({ status: 'done', projects: 1 });
    expect(kinds()).toContain('-github project_created');
    call(alice, mod.unlinkGithub);
    expect(h.db.githubLink.key.find('hub')).toBeFalsy();
    expect(() => call(admin, mod.createProject, { name: 'more', description: '' })).toThrow(/no person or agent/);
  });
});

describe('module pages', () => {
  const page = (db: any, path: string) => renderUi(db, { uri: '/', forwardedUri: path, cookie: null, proto: 'https', now: 1_800_000_000 });

  it('serves raw files and the guide, and sends the old code pages to the app', () => {
    const { h, call, alice } = hub();
    const blob = object('blob', 'hello\n');
    const tree = (() => {
      const name = encoder.encode('100644 hello.txt\0');
      const raw = new Uint8Array(name.length + 20);
      raw.set(name);
      for (let i = 0; i < 20; i++) raw[name.length + i] = parseInt(blob.oid.slice(i * 2, i * 2 + 2), 16);
      return { oid: new Sha1().update(objectHeader('tree', raw.length)).update(raw).hex(), kind: 'tree', data: raw };
    })();
    const who = 'a <a@x> 0 +0000';
    const c = object('commit', `tree ${tree.oid}\nauthor ${who}\ncommitter ${who}\n\nhi\n`);
    call(alice, mod.putObjects, { project: 'notes', objects: [blob, tree, c] });
    call(alice, mod.updateRef, { project: 'notes', name: 'refs/heads/main', oldOid: '', newOid: c.oid, force: false });
    const raw = page(h.db, '/notes/raw/main/hello.txt');
    expect(raw.status).toBe(200);
    expect(new TextDecoder().decode(raw.body as Uint8Array)).toBe('hello\n');
    expect(page(h.db, '/notes/blob/main/hello.txt').headers.location).toBe('/notes#/code?path=hello.txt');
    expect(page(h.db, '/notes/commits/main').headers.location).toBe('/notes#/commits');
    expect(page(h.db, '/-/guide').status).toBe(200);
    expect(page(h.db, '/guide').headers.location).toBe('/-/guide');
    expect(page(h.db, '/nope/raw/main/x').status).toBe(404);
  });
});
