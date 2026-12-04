// hub web service: the write side of the web UI. It runs next to
// SpacetimeDB inside the server image, behind the same proxy, at /-/*:
//
//   GET/POST /-/login            sign in with an identity token
//   GET/POST /-/signup           pick a name (new identity), or how to sign up with GitHub
//                                on a hub where people do
//   POST     /-/api/auth/github  sign up or in with a GitHub token (signin.ts), for the CLI
//   GET      /-/login/github     sign up or in with GitHub in the browser, and its callback
//                                (githubsignin.ts), with the hub's OAuth App
//   POST     /-/logout           forget the session
//   GET/POST /-/new              create a project: from a template (with its goal), empty,
//                                or imported from GitHub
//   POST     /-/sync/<project>   pull a project's GitHub source again
//   POST     /-/link             link the hub to a GitHub account (or sync it, or unlink)
//   GET      /, /<project>, /-/app/*, /-/api/view, /-/api/me,
//   POST     /-/api/chat         the hub's app: open-chat's interface over the hub (app.ts)
//   *        /-/api/runners/...  each person's own runners (Worker Protocol), and
//   *        /-/api/workers/...  the workers launched from a chat on them (workers.ts);
//                                tokens are sealed with SPACEHUB_SECRET_KEY
//   *        /-/runners/agents-hub/...  "Connect Agents Hub": finds the person's Agents Hub on Launchpad
//                                with a short XO sign-in, then the usual Connect (agentshub.ts)
//
// Pages are read by the module (ui.ts); this service only acts. A session is
// the person's identity token in an HttpOnly cookie, so every action runs as
// that person and the module's own checks apply.
import http from 'node:http';
import { connectTo, errorMessage, findPerson, findProject, quietSdkLogs, snapshot, tables, type Conn } from './conn';
import { githubLogin, normalizeServer } from './config';
import { esc, PAGE_CSP, shell } from '../../module/src/style';
import { signInButtons, signInWays, type Hub } from '../../module/src/howto';
import { Fail, GithubSync, githubApi, githubInfo as infoOf, mirrorProject } from './github';
import { accountsSetting, handleSignIn, signInConfig } from './signin';
import * as githubWeb from './githubsignin';
import { appDir, handleApp } from './app';
import { Reply } from './admin';
import { beginConnect, CONNECT_CALLBACK, handleWorkers } from './workers';
import { agentsHubConfig, CALLBACK_ROUTE, handleAgentsHub } from './agentshub';
import { adminStore } from './runnerstore';
import { sealKeyOrOff } from './seal';
import { hubBackupConfig, startHubBackups } from './hubbackup';
import { activityJournalDir, startActivityJournal } from './activityjournal';

quietSdkLogs();

const PORT = Number(process.env.SPACEHUB_WEB_PORT ?? 3002);
const SERVER = normalizeServer(process.env.SPACEHUB_SERVER ?? 'ws://127.0.0.1:3001');
const DB = process.env.SPACEHUB_DB ?? 'spacehub';
const MAX_IMPORT_MB = Number(process.env.SPACEHUB_IMPORT_MAX_MB ?? 500);
const MAX_CONCURRENT_IMPORTS = 2;
const YEAR = 60 * 60 * 24 * 365;
// SpacetimeDB's HTTP side, where the module renders pages.
const INTERNAL_HTTP = (process.env.SPACEHUB_INTERNAL_HTTP ?? SERVER.replace(/^ws/, 'http')).replace(/\/+$/, '');
const GITHUB = githubApi();
const APP_DIR = appDir();
const githubInfo = (owner: string, repo: string) => infoOf(GITHUB, owner, repo);
// GitHub sign-in makes people as the hub admin.
const SIGNIN = signInConfig(DB, INTERNAL_HTTP, GITHUB);
// The GitHub link syncs as the hub admin, whose token the entrypoint hands over.
const ADMIN_TOKEN = process.env.SPACEHUB_ADMIN_TOKEN ?? '';
// Runners and workers live in the module's private tables; without the admin token or the sealing key, connecting is off.
// "Connect Agents Hub" (SPACEHUB_LAUNCHPAD_API): Launchpad finds the hub with a pass from a fresh XO sign-in, never
// stored. A mistyped setting turns the button off (and says so) rather than stopping the hub.
const AGENTS_HUB = (() => {
  try {
    return agentsHubConfig();
  } catch (err) {
    process.stderr.write(`hub-web: Connect Agents Hub is off: ${errorMessage(err)}\n`);
    return null;
  }
})();
const WORKERS = { key: ADMIN_TOKEN ? sealKeyOrOff() : null, store: adminStore({ adminToken: ADMIN_TOKEN, http: INTERNAL_HTTP, db: DB }), allowLocal: process.env.SPACEHUB_RUNNER_ALLOW_LOCAL === "1", launchpad: !!AGENTS_HUB, launchpadCreatePage: AGENTS_HUB?.createPage ?? null };
// With SPACEHUB_DATA_ROOT and SPACEHUB_BACKUP_MINUTES the hub keeps backups of
// itself on its own disk (hubbackup.ts).
const HUB_BACKUP = hubBackupConfig(process.env, process.env.SPACEHUB_PUBLIC_URL ?? DB);
if (HUB_BACKUP) {
  HUB_BACKUP.vault.initialize();
  startHubBackups(HUB_BACKUP);
}
const SYNC = ADMIN_TOKEN
  ? new GithubSync({
      server: SERVER,
      db: DB,
      adminToken: ADMIN_TOKEN,
      api: GITHUB,
      maxRepos: Number(process.env.SPACEHUB_GITHUB_MAX_REPOS ?? 100),
      maxImportMb: MAX_IMPORT_MB,
      everyMinutes: Number(process.env.SPACEHUB_GITHUB_SYNC_MINUTES ?? 60),
    })
  : null;

const USERNAME = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/;
const PROJECT_NAME = /^[A-Za-z0-9._-]{1,100}$/;

// ---------------------------------------------------------------- http bits

function send(res: http.ServerResponse, status: number, html: string, extra: Record<string, string | string[]> = {}) {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy': PAGE_CSP,
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'same-origin',
    'cache-control': 'no-store',
    ...extra,
  });
  res.end(html);
}

function redirect(res: http.ServerResponse, to: string, cookies: string[] = [], extra: Record<string, string> = {}) {
  res.writeHead(303, { location: to, 'cache-control': 'no-store', ...(cookies.length ? { 'set-cookie': cookies } : {}), ...extra });
  res.end();
}

// A form page in a narrow card; wide pages (the sign-in steps) use the page's width, like the guide.
function page(title: string, viewer: string | null, body: string, wide = false) {
  return shell(title, wide ? `<div class="wide-page">${body}</div>` : `<div class="narrow">${body}</div>`, '', { viewer });
}

function cookieValue(req: http.IncomingMessage, name: string): string | null {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) {
      try {
        return decodeURIComponent(part.slice(eq + 1).trim());
      } catch {
        return null;
      }
    }
  }
  return null;
}

function sessionCookies(req: http.IncomingMessage, token: string, username: string, maxAge = YEAR) {
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  const attrs = `; Path=/; SameSite=Lax; Max-Age=${maxAge}${secure}`;
  return [`spacehub_session=${encodeURIComponent(token)}${attrs}; HttpOnly`, `spacehub_user=${encodeURIComponent(username)}${attrs}`];
}

// The same for a sign-in with GitHub.
function githubCookie(req: http.IncomingMessage, state: string, maxAge = githubWeb.WAIT_SECONDS) {
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  return `${githubWeb.STATE_COOKIE}=${state}; Path=${githubWeb.START_ROUTE}; SameSite=Lax; Max-Age=${maxAge}; HttpOnly${secure}`;
}

// Form posts must come from this site: compare Origin (or Referer) with Host.
function sameOrigin(req: http.IncomingMessage) {
  const host = req.headers.host;
  const from = req.headers.origin ?? req.headers.referer;
  if (!host || !from) return false;
  try {
    return new URL(from).host === host;
  } catch {
    return false;
  }
}

async function readForm(req: http.IncomingMessage): Promise<URLSearchParams> {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 64 * 1024) throw new Fail('form too large');
  }
  return new URLSearchParams(body);
}

function localPath(next: string | null) {
  return next && next.startsWith('/') && !next.startsWith('//') ? next : '/';
}

// ---------------------------------------------------------------- sessions

async function withConn<T>(token: string | undefined, fn: (conn: Conn, identity: Parameters<typeof findPerson>[1], token: string) => Promise<T>) {
  const { conn, identity, token: issued } = await connectTo(SERVER, DB, token);
  try {
    return await fn(conn, identity, issued);
  } finally {
    conn.disconnect();
  }
}

// The signed-in person for this request, checked against the database.
async function sessionOf(req: http.IncomingMessage): Promise<{ token: string; username: string } | null> {
  const token = cookieValue(req, 'spacehub_session');
  if (!token) return null;
  try {
    const person = await withConn(token, (conn, identity) => findPerson(conn, identity));
    return person ? { token, username: person.name } : null;
  } catch {
    return null;
  }
}

// Save chat turns as the person; the module's push rules decide who may.
async function appendChat(session: { token: string }, input: { project: string; conversation: string; turns: { id: string; role: string; content: string; links: { label: string; path: string }[] }[] }) {
  await withConn(session.token, conn => conn.reducers.appendChat(input));
}

// Whether the person is on the hub's team: members push to every project.
async function placesOf(session: { token: string; username: string }): Promise<{ member: boolean }> {
  const member = await withConn(session.token, conn =>
    snapshot(conn, tables.member.where(m => m.name.eq(session.username)), () => [...conn.db.member.iter()].some(m => m.name === session.username))
  ).catch(() => false);
  return { member };
}

// ---------------------------------------------------------------- GitHub

function parseGithub(input: string) {
  const s = input.trim().replace(/\/+$/, '').replace(/\.git$/, '');
  const m =
    /^(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})$/.exec(s) ??
    /^git@github\.com:([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})$/.exec(s);
  return m ? { owner: m[1], repo: m[2], url: `https://github.com/${m[1]}/${m[2]}` } : null;
}

// ---------------------------------------------------------------- imports

interface Job {
  token: string;
  project: string;
  source: string;
  sync: boolean;
}

const queue: Job[] = [];
let running = 0;

// An import or sync of one project, as the person who asked: the same
// rules as the GitHub link, so work done on the hub is never overwritten.
async function runJob(job: Job) {
  await withConn(job.token, async conn => {
    const report = (status: string, message: string) =>
      conn.reducers.updateImport({ project: job.project, status, message }).catch(() => undefined);
    try {
      await report('running', 'copying from GitHub');
      const project = (await findProject(conn, job.project)) ?? (() => { throw new Error(`no project ${job.project}`); })();
      const result = await mirrorProject(conn, project, `${job.source}.git`, { SPACEHUB_TOKEN: job.token, SPACEHUB_SERVER: SERVER, SPACEHUB_DB: DB });
      if (result.head && !job.sync) await conn.reducers.editProject({ project: job.project, description: undefined, defaultBranch: result.head }).catch(() => undefined);
      if (result.failed && result.failed === result.refs) throw new Error(`no refs could be pushed`);
      const note = `${result.diverged ? `; ${result.diverged} refs diverged (kept here)` : ''}${result.failed ? `; ${result.failed} refs not pushed` : ''}`;
      await report('done', `${job.sync ? 'synced' : 'imported'}${note}`);
    } catch (err) {
      await report('failed', errorMessage(err).slice(-500));
    }
  }).catch(err => process.stderr.write(`hub-web: import of ${job.project} could not report: ${errorMessage(err)}\n`));
}

function pump() {
  while (running < MAX_CONCURRENT_IMPORTS && queue.length > 0) {
    const job = queue.shift()!;
    running++;
    runJob(job).finally(() => {
      running--;
      pump();
    });
  }
}

// ---------------------------------------------------------------- pages

// Sign in: the ways to get a token from the terminal (howto.ts), then the
// form that takes it.
function loginPage(viewer: string | null, hub: Hub, error = '', next = '/') {
  return page(
    'Sign in · hub',
    viewer,
    `<div class="page-title"><h1>Sign in</h1><p>${hub.github ? 'There are no passwords here: your account is your GitHub account. Sign in with GitHub, or once from your terminal, then paste your token.' : 'There are no passwords here. Sign in once from your terminal, then paste your token to use this site.'}</p></div>
${error ? `<div class="banner err">${esc(error)}</div>` : ''}
${signInButtons(hub, 'Sign in', next)}
${signInWays(hub, true)}
<h2 class="section-title">Paste your token</h2>
<form class="signin-form" method="post" action="/-/login"><input type="hidden" name="next" value="${esc(next)}">
<label for="token">Identity token</label><textarea id="token" name="token" required spellcheck="false" autocomplete="off"></textarea>
<p><button class="btn primary" type="submit">Sign in</button></p></form>
${hub.accounts === 'open' ? '<p class="muted">New here? <a href="/-/signup">Pick a name</a>.</p>' : ''}`,
    true
  );
}

function signupPage(viewer: string | null, hub: Hub, error = '', username = '') {
  return page(
    'Sign up · hub',
    viewer,
    `<h1><b>Sign up</b></h1>
<p class="desc">Pick your name on this hub. You can read every project right away; an owner adds you to the team so you can push.</p>
${error ? `<div class="banner err">${esc(error)}</div>` : ''}
${signInButtons(hub, 'Sign up', '/', 'Or pick a name')}
<form method="post" action="/-/signup"><label for="username">Name <span class="muted">lowercase letters, digits and hyphens</span></label>
<input type="text" id="username" name="username" value="${esc(username)}" required pattern="[a-z0-9][a-z0-9-]{0,38}" autocomplete="username">
<p><button class="btn primary" type="submit">Sign up</button></p></form>
<p class="muted">Already signed up? <a href="/-/login">Sign in</a>.</p>`
  );
}

// On a hub where people sign up with GitHub, they do it with GitHub or from the terminal.
function terminalSignupPage(viewer: string | null, hub: Hub, error = '') {
  return page(
    'Sign up · hub',
    viewer,
    `<div class="page-title"><h1>Sign up</h1><p>Your name on this hub is your GitHub login. There is no password: sign in the same way on any machine to get back in.</p></div>
${error ? `<div class="banner err">${esc(error)}</div>` : ''}
${signInButtons(hub, 'Sign up', '/')}
${signInWays(hub, true).replace('Paste it below.', 'Paste it at <a href="/-/login">Sign in</a> to use this site too.')}`,
    true
  );
}

// How people get a name here: "open" or "github" (unknown without the admin: open).
async function accountsMode() {
  if (!SIGNIN) return 'open';
  try {
    return await accountsSetting(SIGNIN);
  } catch {
    return 'open';
  }
}

// This hub as the sign-in pages describe it.
async function hubOf(req: http.IncomingMessage): Promise<Hub> {
  return { server: serverOf(req), host: req.headers.host ?? 'localhost', accounts: await accountsMode(), github: !!SIGNIN?.app };
}

// Where a sign-in sends the browser back to this hub, as the browser reached it.
function callbackOf(req: http.IncomingMessage, route: string) {
  const scheme = req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http';
  return `${scheme}://${req.headers.host ?? 'localhost'}${route}`;
}

// This hub's websocket address, as the browser reached it.
function serverOf(req: http.IncomingMessage) {
  const scheme = req.headers['x-forwarded-proto'] === 'https' ? 'wss' : 'ws';
  return `${scheme}://${req.headers.host ?? 'localhost'}`;
}

// The templates a project can start from (the module's ?templates view);
// the built-in goal project alone when the module cannot be asked.
type Template = { id: string; title: string; about: string; builtin: boolean };
async function templatesList(): Promise<Template[]> {
  const builtin: Template[] = [{ id: 'goal', title: 'Goal project', about: '', builtin: true }];
  try {
    const response = await fetch(`${INTERNAL_HTTP}/v1/database/${encodeURIComponent(DB)}/route/api?templates`);
    if (!response.ok) return builtin;
    const body = (await response.json()) as { templates?: Template[] };
    return body.templates?.length ? body.templates : builtin;
  } catch {
    return builtin;
  }
}

function newPage(viewer: string, templates: Template[], error = '', values: Record<string, string> = {}) {
  const v = (k: string) => esc(values[k] ?? '');
  const template = values.template ?? 'goal';
  const known = templates.some(t => t.id === template) || template === '';
  const choices = [
    ...templates.map(t => ({ id: t.id, label: t.builtin ? `${t.title} (built in)` : `${t.title} · ${t.id}`, about: t.about })),
    ...(known ? [] : [{ id: template, label: template, about: '' }]),
    { id: '', label: 'Empty project', about: 'No files: push your own.' },
  ];
  const picker = choices
    .map(c => `<option value="${esc(c.id)}"${c.id === template ? ' selected' : ''}${c.about ? ` title="${esc(c.about)}"` : ''}>${esc(c.label)}</option>`)
    .join('');
  const about = choices.find(c => c.id === template)?.about ?? '';
  return page(
    'New project · hub',
    viewer,
    `<h1><b>Create a new project</b></h1>
<p class="desc">Start a project around a goal from a template, start empty, or import a public GitHub repository with its branches, tags and history.</p>
${error ? `<div class="banner err">${esc(error)}</div>` : ''}
<form method="post" action="/-/new">
<label for="goal">Goal <span class="muted">what this project is for, in one sentence; it opens the project, above its outcomes</span></label>
<textarea id="goal" name="goal" rows="2" maxlength="500" style="font:inherit;min-height:56px" placeholder="Ship the new site by December 1, with sign-ups working.">${v('goal')}</textarea>
<label for="template">Start from <span class="muted">a template brings its files: SPACE.md (goal, outcomes, owners, rules, routines), channels and guides</span></label>
<select id="template" name="template">${picker}</select>
${about ? `<p class="muted">${esc(about)}</p>` : ''}
<label for="github">Or import from GitHub <span class="muted">optional, e.g. https://github.com/owner/repo; an import ignores the template</span></label>
<input type="url" id="github" name="github" value="${v('github')}" placeholder="https://github.com/owner/repo">
<label for="name">Project name <span class="muted">the name defaults to the repository's</span></label>
<input type="text" id="name" name="name" value="${v('name')}" pattern="[A-Za-z0-9_][A-Za-z0-9._-]{0,99}">
<label for="description">Description <span class="muted">optional; defaults to GitHub's</span></label>
<input type="text" id="description" name="description" value="${v('description')}" maxlength="500">
<p><button class="btn primary" type="submit">Create project</button></p></form>`
  );
}

function welcomePage(username: string, token: string) {
  return page(
    'Welcome · hub',
    username,
    `<h1>Welcome, <b>${esc(username)}</b></h1>
<div class="banner ok">You are signed up and signed in on this browser.</div>
<h2>Save your identity token</h2>
<p class="desc">This token is your login. There is no password reset, so keep it somewhere safe. Use it to sign in elsewhere, or with the CLI: <code>hub auth login --with-token</code>.</p>
<code class="clone">${esc(token)}</code>
<p><a class="btn primary" href="/">Go to the hub</a></p>`
  );
}

// ---------------------------------------------------------------- routes

async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
  const url = new URL(req.url ?? '/', 'http://local');
  const route = url.pathname;
  // Called by the CLI with a GitHub token, not from the site's forms.
  if (await handleSignIn(SIGNIN, req, res)) return;
  if (req.method === 'POST' && !sameOrigin(req)) return send(res, 403, page('Forbidden', null, '<h1>Forbidden</h1><p class="desc">This form must be sent from this site.</p>'));
  if (await handleAgentsHub(WORKERS.key ? AGENTS_HUB : null, {
    sessionOf,
    callbackUrl: r => callbackOf(r, CALLBACK_ROUTE),
    connect: (owner, address, r) => beginConnect(WORKERS, owner, address, callbackOf(r, CONNECT_CALLBACK)),
    page: (title, body) => page(title, null, body, true),
    send,
    allowLocal: WORKERS.allowLocal,
  }, req, res)) return;
  if (await handleWorkers(WORKERS, { sessionOf, placesOf, appendChat, sameOrigin, callbackUrl: r => callbackOf(r, CONNECT_CALLBACK) }, req, res, url)) return;
  if (await handleApp({ dir: APP_DIR, internalHttp: INTERNAL_HTTP, db: DB, withConn, sessionOf }, req, res, url)) return;

  if (route === '/-/login') {
    const session = await sessionOf(req);
    if (req.method === 'GET') return send(res, 200, loginPage(session?.username ?? null, await hubOf(req), '', localPath(url.searchParams.get('next'))));
    const form = await readForm(req);
    const token = (form.get('token') ?? '').trim();
    const next = localPath(form.get('next'));
    if (!token) return send(res, 400, loginPage(null, await hubOf(req), 'Paste your identity token.', next));
    let username: string | null = null;
    try {
      username = (await withConn(token, (conn, identity) => findPerson(conn, identity)))?.name ?? null;
    } catch {
      return send(res, 400, loginPage(null, await hubOf(req), 'That token is not valid on this server.', next));
    }
    if (!username) return send(res, 400, loginPage(null, await hubOf(req), 'That identity has no name here yet. Sign in from the terminal first, as above.', next));
    return redirect(res, next, sessionCookies(req, token, username));
  }

  if (route === githubWeb.START_ROUTE && req.method === 'GET') {
    const next = localPath(url.searchParams.get('next'));
    if (!SIGNIN?.app) return send(res, 404, loginPage(null, await hubOf(req), 'Sign-in with GitHub is not set up on this hub. Sign in from the terminal below.', next));
    try {
      const { state, location } = githubWeb.startSignIn(SIGNIN, callbackOf(req, githubWeb.CALLBACK_ROUTE), next);
      return redirect(res, location, [githubCookie(req, state)]);
    } catch (err) {
      return send(res, err instanceof Reply ? err.status : 500, loginPage(null, await hubOf(req), errorMessage(err), next));
    }
  }

  if (route === githubWeb.CALLBACK_ROUTE && req.method === 'GET') {
    // The URL holds a one-time code: it goes to no other page, and the state cookie is spent.
    const quiet = { 'referrer-policy': 'no-referrer' };
    const spent = githubCookie(req, '', 0);
    try {
      if (!SIGNIN) throw new Reply(404, 'Sign-in with GitHub is not set up on this hub.');
      const q = url.searchParams;
      const out = await githubWeb.finishSignIn(SIGNIN, { state: q.get('state'), cookie: cookieValue(req, githubWeb.STATE_COOKIE), code: q.get('code'), error: q.get('error') });
      const username = (await withConn(out.token, (conn, identity) => findPerson(conn, identity)))?.name;
      if (username !== out.username) throw new Reply(502, `${out.username} cannot sign in on this hub.`);
      return redirect(res, out.next, [...sessionCookies(req, out.token, username), spent], quiet);
    } catch (err) {
      const status = err instanceof Reply ? err.status : 500;
      if (!(err instanceof Reply)) process.stderr.write(`hub-web: sign-in with GitHub: ${errorMessage(err)}\n`);
      return send(res, status, loginPage(null, await hubOf(req), err instanceof Reply ? err.message : 'Sign-in with GitHub failed. Try again.'), { ...quiet, 'set-cookie': spent });
    }
  }

  if (route === '/-/signup') {
    const session = await sessionOf(req);
    const hub = await hubOf(req);
    if (hub.accounts !== 'open') {
      const error = req.method === 'POST' ? 'People on this hub sign up with GitHub.' : '';
      return send(res, error ? 400 : 200, terminalSignupPage(session?.username ?? null, hub, error));
    }
    if (req.method === 'GET') return send(res, 200, signupPage(session?.username ?? null, hub));
    const form = await readForm(req);
    const username = (form.get('username') ?? '').trim().toLowerCase();
    if (!USERNAME.test(username)) return send(res, 400, signupPage(null, hub, 'Use 1 to 39 lowercase letters, digits or inner hyphens.', username));
    try {
      const token = await withConn(undefined, async (conn, _identity, issued) => {
        await conn.reducers.registerPerson({ name: username });
        return issued;
      });
      return send(res, 200, welcomePage(username, token), { 'set-cookie': sessionCookies(req, token, username) });
    } catch (err) {
      return send(res, 400, signupPage(null, hub, errorMessage(err), username));
    }
  }

  if (route === '/-/logout' && req.method === 'POST') {
    return redirect(res, '/', sessionCookies(req, '', '', 0));
  }

  if (route === '/-/new') {
    const session = await sessionOf(req);
    // Keep ?template= through sign-in, so "Use this template" still picks it.
    if (!session) return redirect(res, `/-/login?next=${encodeURIComponent('/-/new' + url.search)}`);
    const templates = await templatesList();
    if (req.method === 'GET') {
      const template = url.searchParams.get('template');
      return send(res, 200, newPage(session.username, templates, '', template === null ? {} : { template }));
    }
    const form = await readForm(req);
    const values = Object.fromEntries(['github', 'name', 'description', 'template', 'goal'].map(k => [k, (form.get(k) ?? '').trim()]));
    try {
      const source = values.github ? parseGithub(values.github) : null;
      if (values.github && !source) throw new Fail('Use a GitHub repository URL like https://github.com/owner/repo.');
      const name = (values.name || source?.repo || '').replace(/\.git$/, '');
      if (!PROJECT_NAME.test(name) || name.startsWith('.') || name.startsWith('-')) throw new Fail('Pick a project name: letters, digits, ".", "_" and "-".');
      let description = values.description;
      if (source) {
        const info = await githubInfo(source.owner, source.repo);
        if (info?.private) throw new Fail('Only public GitHub repositories can be imported.');
        if (info && info.sizeKb > MAX_IMPORT_MB * 1024) throw new Fail(`That repository is about ${Math.round(info.sizeKb / 1024)} MB; this server imports up to ${MAX_IMPORT_MB} MB.`);
        description ||= info?.description ?? '';
      }
      await withConn(session.token, async conn => {
        if (!source && values.template) await conn.reducers.createProjectFromTemplate({ name, description, template: values.template === 'goal' ? '' : values.template, goal: values.goal });
        else await conn.reducers.createProject({ name, description });
        if (source) await conn.reducers.startImport({ project: name, source: source.url });
      });
      if (source) {
        queue.push({ token: session.token, project: name, source: source.url, sync: false });
        pump();
      }
      return redirect(res, `/${encodeURIComponent(name)}`);
    } catch (err) {
      return send(res, 400, newPage(session.username, templates, errorMessage(err), values));
    }
  }

  const sync = /^\/-\/sync\/([^/]+)$/.exec(route);
  if (sync && req.method === 'POST') {
    const session = await sessionOf(req);
    if (!session) return redirect(res, `/-/login?next=${encodeURIComponent(route)}`);
    const project = decodeURIComponent(sync[1]);
    const back = `/${sync[1]}`;
    try {
      const source = await withConn(session.token, async conn => {
        const sp = await findProject(conn, project);
        if (!sp) throw new Fail(`No project ${project}.`);
        const row = await snapshot(conn, tables.projectImport.where(r => r.projectId.eq(sp.id)), () =>
          [...conn.db.projectImport.iter()].find(r => r.projectId === sp.id)
        );
        if (!row) throw new Fail(`${project} was not imported from GitHub.`);
        await conn.reducers.startImport({ project, source: row.source });
        return row.source;
      });
      queue.push({ token: session.token, project, source, sync: true });
      pump();
      return redirect(res, back);
    } catch (err) {
      return send(res, 400, page('Sync failed · hub', session.username, `<h1><b>Sync failed</b></h1><div class="banner err">${esc(errorMessage(err))}</div><p><a href="${esc(back)}">Back to ${esc(project)}</a></p>`));
    }
  }

  // The hub's GitHub link: link (with a source), sync now, or unlink.
  if (route === '/-/link' && req.method === 'POST') {
    const session = await sessionOf(req);
    if (!session) return redirect(res, '/-/login?next=/');
    const form = await readForm(req);
    const action = form.get('action') ?? 'link';
    try {
      await withConn(session.token, async conn => {
        if (action === 'sync') await conn.reducers.requestSync({});
        else if (action === 'unlink') await conn.reducers.unlinkGithub({});
        else {
          const login = githubLogin((form.get('source') ?? '').trim());
          if (!login) throw new Fail('Link a GitHub user or organization, like anthropics or https://github.com/anthropics.');
          await conn.reducers.linkGithub({ source: `https://github.com/${login}` });
        }
      });
      return redirect(res, '/#/settings');
    } catch (err) {
      return send(res, 400, page('GitHub link · hub', session.username, `<h1><b>Could not change the GitHub link</b></h1><div class="banner err">${esc(errorMessage(err))}</div><p><a href="/#/settings">Back to settings</a></p>`));
    }
  }

  return send(res, 404, page('Not found · hub', null, '<h1>Not found</h1>'));
}

http
  .createServer((req, res) => {
    handle(req, res).catch(err => {
      process.stderr.write(`hub-web: ${errorMessage(err)}\n`);
      if (!res.headersSent) send(res, err instanceof Fail ? 400 : 500, page('Error · hub', null, `<h1>Something went wrong</h1><div class="banner err">${esc(errorMessage(err))}</div>`));
      else res.end();
    });
  })
  .listen(PORT, '127.0.0.1', () => process.stderr.write(`hub-web: listening on 127.0.0.1:${PORT} (database ${DB} at ${SERVER})\n`));
if (SYNC) SYNC.start();
else process.stderr.write('hub-web: no SPACEHUB_ADMIN_TOKEN, so the GitHub link is not synced\n');
// Every activity row, also on the hub's disk, append-only (activityjournal.ts).
const ACTIVITY_DIR = activityJournalDir();
if (ACTIVITY_DIR) {
  startActivityJournal(ACTIVITY_DIR, async () => {
    const { conn } = await connectTo(SERVER, DB, undefined, { reconnect: true });
    return Object.assign(conn, {
      subscribeNewer(after: bigint, onApplied: () => void, onError: (message: string) => void) {
        conn
          .subscriptionBuilder()
          .onApplied(onApplied)
          .onError(ctx => onError(`subscription failed: ${(ctx as { event?: unknown }).event}`))
          .subscribe(tables.activity.where(r => r.id.gt(after)));
      },
    });
  });
}
