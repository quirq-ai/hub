// The module's own pages: raw files and the guide. Everything else people
// see is the app (app/), which the web service serves at / and /<project>;
// the app reads the module through /api (workspace.ts, code.ts).
//
//   /<project>/raw/<ref>/<path>       a file, as plain bytes (images, video
//                                     in byte ranges, sandboxed HTML pages)
//   /-/guide                          get started, words, working together,
//                                     agents, GitHub, git, help
//   /<project>/tree|blob|commits|commit|refs|activity/...
//                                     redirect to the app's tab for them
//
// Behind the server's proxy the original request URI arrives in an
// X-Spacehub-Uri header and links are written as /<path>. Opened directly on
// SpacetimeDB (/v1/database/<db>/route/ui?p=<path>) links stay as ?p=<path>.
// Sign-in state comes from a display-only cookie; every write goes through
// the web service (/-/...), which checks the real session.
//
// The Renderer's git helpers (commit, tree, locate, resolve, history,
// touches, lastChanges, changes, blobText, refs) also serve the app's code
// views (code.ts) and DEPS (deps.ts).
import { objectSize, readObject, readObjectRange, type Db } from './store';
import { DELETE, INSERT, diffLines, toHunks } from './diff';
import { esc, PAGE_CSP, shell, type Current } from './style';
import { guidePage } from './guide';

export interface UiRequest {
  uri: string;
  forwardedUri: string | null;
  cookie: string | null;
  proto: string | null;
  /** The Range header, for raw files a video plays in pieces. */
  range?: string | null;
  now: number;
}

export interface UiResponse {
  status: number;
  headers: Record<string, string>;
  body: string | Uint8Array;
}

type Project = NonNullable<ReturnType<Db['project']['name']['find']>>;
type Activity = NonNullable<ReturnType<Db['activity']['id']['find']>>;
type Presence = NonNullable<ReturnType<Db['presence']['connectionId']['find']>>;

interface Person {
  name: string;
  email: string;
  time: number;
}

export interface Commit {
  oid: string;
  tree: string;
  parents: string[];
  author: Person;
  committer: Person;
  message: string;
}

export interface Entry {
  mode: string;
  name: string;
  oid: string;
  type: 'tree' | 'blob' | 'commit';
}

// Who built a project's code: a GitHub account (an explicit project_builder
// row, else the owner of the project's GitHub import source), else the
// builder here who made it (a personal space's builder, or whoever created
// the project in an org).
interface Builder {
  kind: 'github' | 'hub';
  handle: string; // GitHub login (lowercase) or builder name
  name: string;
  url: string; // GitHub profile, or "" for a builder here
}

export interface Change {
  status: string;
  path: string;
  before: string | null;
  after: string | null;
}

export class NotFound extends Error {}

const decoder = new TextDecoder('utf-8');
const MAX_SHOWN_BYTES = 1024 * 1024;
const PAGE_SIZE = 50;
const ACTIVITY_PAGE = 30;
const HISTORY_SCAN = 5000;
const LAST_COMMIT_SCAN = 400;
const COUNT_CAP = 10000;
const DIFF_FILES = 300;
const DIFF_MAX_BYTES = 256 * 1024;
const DIFF_MAX_ROWS = 4000;
const IMAGE_TYPES: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  avif: 'image/avif', svg: 'image/svg+xml', bmp: 'image/bmp', ico: 'image/x-icon',
};
const VIDEO_TYPES: Record<string, string> = { mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', ogv: 'video/ogg' };
// A web page pushed to a project, and the scripts and styles beside it, so
// the page can be shown. The page runs only in a sandbox with an origin of
// its own (HTML_CSP): never as this site, so it cannot read its cookies or
// act as the signed-in builder.
const PAGE_TYPES: Record<string, string> = { html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8' };
const ASSET_TYPES: Record<string, string> = { js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8' };
export const HTML_CSP = [
  'sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads',
  "default-src 'none'",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' https: data: blob:",
  "style-src 'self' 'unsafe-inline' https:",
  "img-src 'self' https: data: blob:",
  "media-src 'self' https: data: blob:",
  "font-src 'self' https: data:",
  'connect-src https: data: blob:',
  "frame-src 'self' https: data: blob:",
  "worker-src 'self' blob:",
  "form-action 'none'",
  "base-uri 'self'",
  "frame-ancestors 'self'",
].join('; ');
// The most one ranged answer carries; a player asks again for what follows.
export const MAX_RANGE = 4 * 1024 * 1024;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// ---------------------------------------------------------------- request

function decodeParam(s: string) {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '));
  } catch {
    return s;
  }
}

function parseQuery(qs: string) {
  const query = new Map<string, string>();
  for (const pair of qs.split('&')) {
    if (!pair) continue;
    const eq = pair.indexOf('=');
    query.set(decodeParam(eq < 0 ? pair : pair.slice(0, eq)), eq < 0 ? '' : decodeParam(pair.slice(eq + 1)));
  }
  return query;
}

function parseRequest(req: UiRequest) {
  if (req.forwardedUri !== null) {
    const [path, qs = ''] = req.forwardedUri.split('#')[0].split('?', 2);
    const segs = path
      .split('/')
      .filter(Boolean)
      .map(seg => {
        try {
          return decodeURIComponent(seg);
        } catch {
          return seg;
        }
      });
    return { segs, query: parseQuery(qs) };
  }
  const q = req.uri.indexOf('?');
  const query = parseQuery(q >= 0 ? req.uri.slice(q + 1) : '');
  const segs = (query.get('p') ?? '').split('/').filter(Boolean);
  query.delete('p');
  return { segs, query };
}

function cookie(header: string | null, name: string): string | null {
  for (const part of (header ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return decodeParam(part.slice(eq + 1).trim());
  }
  return null;
}

function hostOf(uri: string) {
  const m = /^[a-z]+:\/\/([^/?#]+)/i.exec(uri);
  return m ? m[1] : 'localhost';
}

// ---------------------------------------------------------------- formatting

function hex(bytes: Uint8Array) {
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

function size(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function seconds(ts: { microsSinceUnixEpoch: bigint }) {
  return Number(ts.microsSinceUnixEpoch / 1_000_000n);
}

function shortRef(name: string) {
  return name.replace(/^refs\/(heads|tags)\//, '');
}

function dayLabel(t: number) {
  const d = new Date(t * 1000);
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
}

function plural(n: number, word: string) {
  return `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`;
}

function isBinary(data: Uint8Array) {
  return data.subarray(0, 8000).includes(0);
}

/**
 * The bytes a Range header asks for, from start to end (exclusive), at most
 * MAX_RANGE of them. Null means the whole file: no header, or one this does
 * not take (several ranges). 'unsatisfiable' starts past the end.
 */
export function byteRange(header: string | null | undefined, size: number): { start: number; end: number } | 'unsatisfiable' | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? '');
  if (!m || (!m[1] && !m[2])) return null;
  let start: number;
  let end = size;
  if (!m[1]) start = Math.max(0, size - Number(m[2]));
  else {
    start = Number(m[1]);
    if (m[2]) {
      if (Number(m[2]) < start) return null;
      end = Math.min(size, Number(m[2]) + 1);
    }
  }
  if (start >= size || end <= start) return 'unsatisfiable';
  return { start, end: Math.min(end, start + MAX_RANGE) };
}

function extOf(path: string) {
  const m = /\.([A-Za-z0-9]+)$/.exec(path);
  return m ? m[1].toLowerCase() : '';
}

function textLines(data: Uint8Array) {
  if (data.length === 0) return [];
  const lines = decoder.decode(data).split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

// ---------------------------------------------------------------- git parsing

function parsePerson(value: string): Person {
  const m = /^(.*) <(.*)> (\d+) [+-]\d{4}$/.exec(value);
  return m ? { name: m[1], email: m[2], time: Number(m[3]) } : { name: value, email: '', time: 0 };
}

function parseHeaders(data: Uint8Array) {
  const text = decoder.decode(data);
  const split = text.indexOf('\n\n');
  const headers: [string, string][] = [];
  for (const line of (split >= 0 ? text.slice(0, split) : text).split('\n')) {
    if (line.startsWith(' ')) continue;
    const sp = line.indexOf(' ');
    headers.push([line.slice(0, sp), line.slice(sp + 1)]);
  }
  return { headers, message: split >= 0 ? text.slice(split + 2) : '' };
}

function parseCommit(oid: string, data: Uint8Array): Commit {
  const { headers, message } = parseHeaders(data);
  const commit: Commit = { oid, tree: '', parents: [], author: parsePerson(''), committer: parsePerson(''), message };
  for (const [key, value] of headers) {
    if (key === 'tree') commit.tree = value;
    else if (key === 'parent') commit.parents.push(value);
    else if (key === 'author') commit.author = parsePerson(value);
    else if (key === 'committer') commit.committer = parsePerson(value);
  }
  return commit;
}

function parseTree(data: Uint8Array): Entry[] {
  const entries: Entry[] = [];
  let i = 0;
  while (i < data.length) {
    let sp = i;
    while (data[sp] !== 0x20) sp++;
    let nul = sp + 1;
    while (data[nul] !== 0) nul++;
    const mode = String.fromCharCode(...data.subarray(i, sp));
    const type = mode === '40000' ? 'tree' : mode === '160000' ? 'commit' : 'blob';
    entries.push({ mode, name: decoder.decode(data.subarray(sp + 1, nul)), oid: hex(data.subarray(nul + 1, nul + 21)), type });
    i = nul + 21;
  }
  return entries.sort((a, b) =>
    a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'tree' ? -1 : b.type === 'tree' ? 1 : a.name.localeCompare(b.name)
  );
}

// ---------------------------------------------------------------- rendering
// Also the app's code views (code.ts) reuse its git helpers: commit, tree,
// locate, resolve, history, touches, lastChanges, changes, blobText, refs.
export class Renderer {
  private base: string | null;
  private host: string;
  private secure: boolean;
  private viewer: string | null;
  private now: number;
  private range: string | null;
  private commits = new Map<string, Commit | null>();
  private trees = new Map<string, Entry[]>();
  private refreshing = false;
  // Set by route() for pages the web service keeps live.
  live = false;
  // Which place of the sidebar the page belongs to (set by route()).
  current: Current = '';

  constructor(
    private db: Db,
    req: UiRequest,
    private query: Map<string, string>
  ) {
    const proxied = req.forwardedUri !== null;
    this.base = proxied ? '/' : null;
    this.host = hostOf(req.uri);
    this.secure = req.proto === 'https' || !/^(localhost|127\.|\[::1\])/.test(this.host);
    const who = proxied ? cookie(req.cookie, 'spacehub_user') : null;
    // Display only (the web service checks the real session); still, never
    // show a username this database does not know.
    this.viewer = who && /^[a-z0-9-]{1,39}$/.test(who) && db.person.name.find(who) ? who : null;
    this.now = req.now;
    this.range = req.range ?? null;
  }

  // ------------------------------------------------------------ links

  link(path: string, query: Record<string, string | number> = {}) {
    const clean = path.split('/').filter(Boolean);
    const qs = Object.entries(query)
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
      .join('&');
    if (this.base === null) return `?p=${encodeURIComponent(clean.join('/'))}${qs ? `&${qs}` : ''}`;
    return `/${clean.map(encodeURIComponent).join('/')}${qs ? `?${qs}` : ''}`;
  }

  a(path: string, text: string, cls = '', query: Record<string, string | number> = {}) {
    return `<a href="${esc(this.link(path, query))}"${cls ? ` class="${cls}"` : ''}>${text}</a>`;
  }

  ago(t: number) {
    const d = this.now - t;
    const unit = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'} ago`;
    if (d < 60) return 'just now';
    if (d < 3600) return unit(Math.floor(d / 60), 'minute');
    if (d < 86400) return unit(Math.floor(d / 3600), 'hour');
    if (d < 86400 * 30) return unit(Math.floor(d / 86400), 'day');
    return `on ${dayLabel(t)}`;
  }

  page(title: string, body: string, status = 200): UiResponse {
    // Live pages update themselves; without JavaScript they fall back to
    // reloading while an import runs.
    const live = this.live && this.base !== null;
    const refresh = '<meta http-equiv="refresh" content="4">';
    const head = `${this.refreshing ? (live ? `<noscript>${refresh}</noscript>` : refresh) : ''}${live ? '<script src="/-/live.js" defer></script>' : ''}`;
    return { status, headers: { 'content-type': 'text/html; charset=utf-8' }, body: shell(title, body, head, this.base === null ? null : { viewer: this.viewer, current: this.current }) };
  }

  notFound(message: string) {
    return this.page('Not found', `<h1>Not found</h1><p class="desc">${esc(message)}</p><p>${this.a('', 'Back to the hub')}</p>`, 404);
  }

  // ------------------------------------------------------------ git access

  commit(sp: Project, oid: string): Commit | null {
    if (this.commits.has(oid)) return this.commits.get(oid)!;
    let target = oid;
    let obj = readObject(this.db, sp.id, target);
    for (let hops = 0; obj && obj.kind === 'tag' && hops < 8; hops++) {
      const m = /^object ([0-9a-f]{40})$/m.exec(decoder.decode(obj.data));
      target = m ? m[1] : '';
      obj = m ? readObject(this.db, sp.id, target) : null;
    }
    const commit = obj && obj.kind === 'commit' ? parseCommit(target, obj.data) : null;
    this.commits.set(oid, commit);
    return commit;
  }

  tree(sp: Project, oid: string): Entry[] {
    const cached = this.trees.get(oid);
    if (cached) return cached;
    const obj = readObject(this.db, sp.id, oid);
    if (!obj || obj.kind !== 'tree') throw new NotFound(`tree ${oid} is missing`);
    const entries = parseTree(obj.data);
    this.trees.set(oid, entries);
    return entries;
  }

  // The entry at `path` under a root tree, or null when it does not exist.
  locate(sp: Project, root: string, path: string[]): { type: Entry['type']; oid: string } | null {
    let current: { type: Entry['type']; oid: string } = { type: 'tree', oid: root };
    for (const name of path) {
      if (current.type !== 'tree') return null;
      const entry = this.tree(sp, current.oid).find(e => e.name === name);
      if (!entry) return null;
      current = { type: entry.type, oid: entry.oid };
    }
    return current;
  }

  refs(sp: Project) {
    return [...this.db.gitRef.projectId.filter(sp.id)].sort((a, b) => a.name.localeCompare(b.name));
  }

  // "<ref>/<path...>": the longest prefix naming a branch or tag wins, else
  // a full commit id.
  resolve(sp: Project, segs: string[]) {
    const refs = this.refs(sp);
    for (let k = segs.length; k >= 1; k--) {
      const name = segs.slice(0, k).join('/');
      const ref = refs.find(r => r.name === `refs/heads/${name}`) ?? refs.find(r => r.name === `refs/tags/${name}`);
      if (ref) return { ref: name, oid: ref.oid, rest: segs.slice(k) };
    }
    if (segs[0] && /^[0-9a-f]{40}$/.test(segs[0])) return { ref: segs[0], oid: segs[0], rest: segs.slice(1) };
    throw new NotFound(`no branch, tag or commit "${segs.join('/')}"`);
  }

  // Commits reachable from `tip`, newest first by commit time.
  history(sp: Project, tip: string, limit: number): Commit[] {
    const first = this.commit(sp, tip);
    if (!first) return [];
    const seen = new Set([first.oid]);
    const frontier = [first];
    const out: Commit[] = [];
    while (frontier.length > 0 && out.length < limit) {
      let best = 0;
      for (let i = 1; i < frontier.length; i++) if (frontier[i].committer.time > frontier[best].committer.time) best = i;
      const c = frontier.splice(best, 1)[0];
      out.push(c);
      for (const p of c.parents) {
        if (seen.has(p)) continue;
        seen.add(p);
        const pc = this.commit(sp, p);
        if (pc) frontier.push(pc);
      }
    }
    return out;
  }

  countCommits(sp: Project, tip: string) {
    const first = this.commit(sp, tip);
    if (!first) return 0;
    const seen = new Set([first.oid]);
    const stack = [first];
    while (stack.length > 0 && seen.size < COUNT_CAP) {
      for (const p of stack.pop()!.parents) {
        if (seen.has(p)) continue;
        seen.add(p);
        const pc = this.commit(sp, p);
        if (pc) stack.push(pc);
      }
    }
    return seen.size;
  }

  // Did `c` change `path` compared with its first parent?
  touches(sp: Project, c: Commit, path: string[]) {
    if (path.length === 0) return true;
    const now = this.locate(sp, c.tree, path)?.oid ?? null;
    const parent = c.parents[0] ? this.commit(sp, c.parents[0]) : null;
    const before = parent ? (this.locate(sp, parent.tree, path)?.oid ?? null) : null;
    return now !== before;
  }

  // The most recent commit that changed each named entry of a folder, and
  // the folder itself, scanning back at most LAST_COMMIT_SCAN commits.
  lastChanges(sp: Project, tip: string, folder: string[], names: string[]) {
    const byName = new Map<string, Commit>();
    let folderCommit: Commit | null = null;
    const folderAt = (c: Commit) => (folder.length ? (this.locate(sp, c.tree, folder)?.oid ?? null) : c.tree);
    const entriesAt = (oid: string | null) => new Map(oid ? this.tree(sp, oid).map(e => [e.name, e.oid] as [string, string]) : []);
    for (const c of this.history(sp, tip, LAST_COMMIT_SCAN)) {
      const now = folderAt(c);
      const parent = c.parents[0] ? this.commit(sp, c.parents[0]) : null;
      const before = parent ? folderAt(parent) : null;
      if (now === before) continue;
      folderCommit ??= c;
      const cur = entriesAt(now);
      const prev = entriesAt(before);
      for (const name of names) {
        if (byName.has(name)) continue;
        const oid = cur.get(name);
        if (oid !== undefined && oid !== prev.get(name)) byName.set(name, c);
      }
      if (byName.size === names.length) break;
    }
    return { folderCommit, byName };
  }


  fileAt(sp: Project, segs: string[]) {
    const { ref, oid, rest } = this.resolve(sp, segs);
    const tip = this.commit(sp, oid);
    if (!tip) throw new NotFound(`"${ref}" does not point at a commit`);
    if (rest.length === 0) throw new NotFound('no file path given');
    const target = this.locate(sp, tip.tree, rest);
    if (!target) throw new NotFound(`"${rest.join('/')}" not found at ${ref}`);
    return { ref, rest, tip, target };
  }

  raw(sp: Project, segs: string[]): UiResponse {
    const { rest, target } = this.fileAt(sp, segs);
    if (target.type !== 'blob') throw new NotFound(`"${rest.join('/')}" is not a file`);
    const length = objectSize(this.db, sp.id, target.oid);
    const head = length === null ? null : readObjectRange(this.db, sp.id, target.oid, 0, 8000);
    if (length === null || !head) throw new NotFound(`blob ${target.oid} is missing`);
    const ext = extOf(rest[rest.length - 1]);
    // A real PDF opens in the browser's viewer (the app frames it); a viewer
    // will not run inside a sandbox, so it gets no scripts or fetches instead.
    // Nothing is ever text/html without the sandbox: a pushed file must not
    // run as a page on this origin.
    const pdf = ext === 'pdf' && decoder.decode(head.subarray(0, 5)) === '%PDF-';
    // A text .html file is a page, sandboxed by HTML_CSP even when opened on
    // its own; .js and .css beside it load into that page with their types.
    const text = !head.includes(0);
    const headers: Record<string, string> = pdf
      ? { 'content-type': 'application/pdf', 'content-security-policy': "default-src 'none'; frame-ancestors 'self'" }
      : text && PAGE_TYPES[ext] ? { 'content-type': PAGE_TYPES[ext], 'content-security-policy': HTML_CSP }
      : text && ASSET_TYPES[ext] ? { 'content-type': ASSET_TYPES[ext], 'content-security-policy': "default-src 'none'; sandbox" }
      : {
          'content-type': IMAGE_TYPES[ext] ?? VIDEO_TYPES[ext] ?? (head.includes(0) ? 'application/octet-stream' : 'text/plain; charset=utf-8'),
          'content-security-policy': "default-src 'none'; sandbox",
        };
    headers['accept-ranges'] = 'bytes';
    // A video plays in pieces: the player asks for byte ranges, and only the
    // chunks they cover are read.
    const range = byteRange(this.range, length);
    if (range === 'unsatisfiable') return { status: 416, headers: { ...headers, 'content-range': `bytes */${length}` }, body: '' };
    if (range) {
      const body = readObjectRange(this.db, sp.id, target.oid, range.start, range.end);
      if (!body) throw new NotFound(`blob ${target.oid} is missing`);
      return { status: 206, headers: { ...headers, 'content-range': `bytes ${range.start}-${range.end - 1}/${length}` }, body };
    }
    const obj = readObject(this.db, sp.id, target.oid);
    if (!obj) throw new NotFound(`blob ${target.oid} is missing`);
    return { status: 200, headers, body: obj.data };
  }


  changes(sp: Project, before: string | null, after: string | null, prefix: string, out: Change[]) {
    const a = new Map(before ? this.tree(sp, before).map(e => [e.name, e] as [string, Entry]) : []);
    const b = new Map(after ? this.tree(sp, after).map(e => [e.name, e] as [string, Entry]) : []);
    for (const name of [...new Set([...a.keys(), ...b.keys()])].sort()) {
      if (out.length >= DIFF_FILES) return;
      const x = a.get(name);
      const y = b.get(name);
      if (x && y && x.oid === y.oid && x.mode === y.mode) continue;
      const path = prefix + name;
      if (x?.type === 'tree' || y?.type === 'tree') {
        this.changes(sp, x?.type === 'tree' ? x.oid : null, y?.type === 'tree' ? y.oid : null, `${path}/`, out);
        if (x && x.type !== 'tree') out.push({ status: 'D', path, before: x.oid, after: null });
        if (y && y.type !== 'tree') out.push({ status: 'A', path, before: null, after: y.oid });
      } else {
        out.push({ status: !x ? 'A' : !y ? 'D' : 'M', path, before: x?.oid ?? null, after: y?.oid ?? null });
      }
    }
  }

  blobText(sp: Project, oid: string | null): string[] | 'binary' | 'large' {
    if (!oid) return [];
    const obj = readObject(this.db, sp.id, oid);
    if (!obj) return [];
    if (obj.data.length > DIFF_MAX_BYTES) return 'large';
    if (isBinary(obj.data)) return 'binary';
    return textLines(obj.data);
  }


  diverged(sp: Project) {
    return new Map([...this.db.refSync.projectId.filter(sp.id)].filter(r => r.status === 'diverged').map(r => [r.ref, r.githubOid]));
  }

  private guideContext() {
    const scheme = this.secure ? 'wss' : 'ws';
    const accounts = this.db.hubSetting.key.find('accounts')?.value ?? 'open';
    const name = this.db.hubSetting.key.find('name')?.value || 'hub';
    return { server: `${scheme}://${this.host}`, host: this.host, name, link: (p: string) => this.link(p), accounts };
  }

  redirect(path: string, hash = ''): UiResponse {
    return { status: 301, headers: { location: this.link(path) + hash, 'content-type': 'text/plain; charset=utf-8' }, body: '' };
  }

  route(segs: string[]): UiResponse {
    this.current = segs[0] === '-' && segs[1] === 'guide' ? 'guide' : '';
    if (segs.length === 0) return this.redirect('');
    if (segs[0] === '-') {
      if (segs[1] === 'guide' && segs.length === 2) return this.page(`Guide · ${this.guideContext().name}`, guidePage(this.guideContext()));
      return this.notFound(`No page "${segs.join('/')}".`);
    }
    if (segs[0] === 'guide' && segs.length === 1 && !this.db.project.name.find('guide')) return this.redirect('-/guide');
    const sp = this.db.project.name.find(segs[0]);
    if (!sp) return this.notFound(`No project "${segs[0]}".`);
    const [view, ...rest] = segs.slice(1);
    const hash = (tab: string, params: Record<string, string>) => {
      const qs = Object.entries(params).filter(([, v]) => v).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
      return `#/${tab}${qs ? `?${qs}` : ''}`;
    };
    switch (view) {
      case 'raw':
        return this.raw(sp, rest);
      case undefined:
        return this.redirect(sp.name);
      case 'tree':
      case 'blob': {
        const { ref, rest: path } = this.resolve(sp, rest);
        return this.redirect(sp.name, hash('code', { ref: ref === sp.defaultBranch ? '' : ref, path: path.join('/') }));
      }
      case 'commits': {
        const { ref, rest: path } = this.resolve(sp, rest);
        return this.redirect(sp.name, hash('commits', { ref: ref === sp.defaultBranch ? '' : ref, path: path.join('/') }));
      }
      case 'commit':
        return this.redirect(sp.name, hash('commit', { oid: rest[0] ?? '' }));
      case 'refs':
      case 'branches':
      case 'tags':
        return this.redirect(sp.name, '#/branches');
      case 'activity':
        return this.redirect(sp.name, '#/activity');
    }
    return this.notFound(`No page "${segs.join('/')}".`);
  }
}

export function renderUi(db: Db, req: UiRequest): UiResponse {
  const { segs, query } = parseRequest(req);
  const r = new Renderer(db, req, query);
  let res: UiResponse;
  try {
    res = r.route(segs);
  } catch (err) {
    if (err instanceof NotFound) res = r.notFound(err.message);
    else res = r.page('Error', `<h1>Something went wrong</h1><pre>${esc(String(err))}</pre>`, 500);
  }
  res.headers['x-content-type-options'] = 'nosniff';
  res.headers['content-security-policy'] ??= PAGE_CSP;
  res.headers['referrer-policy'] = 'same-origin';
  return res;
}
