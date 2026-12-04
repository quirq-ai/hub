// One connection to the hub's database plus small read helpers. Reads are
// short-lived subscriptions: subscribe, take what arrived, unsubscribe.
import { DbConnection, tables } from './module_bindings';
import type { Identity, RowTypedQuery } from 'spacetimedb';
import { loadConfig, saveToken } from './config';
import { isDecodeError, protocolProblem, unreadableData, type HubProtocol } from './compat';
import { PROTOCOL } from '../../module/src/protocol';

export { tables, PROTOCOL };
export type Conn = DbConnection;

const debug = !!process.env.SPACEHUB_DEBUG;

// The SDK logs connection chatter through console.log/info. stdout belongs to
// git when we run as a remote helper, so route it to stderr (debug only).
export function quietSdkLogs() {
  const toStderr = (...args: unknown[]) => {
    if (debug) process.stderr.write(args.map(String).join(' ') + '\n');
  };
  console.log = toStderr;
  console.info = toStderr;
  console.debug = toStderr;
}

// Connect with an explicit token (or none, which creates a new identity).
// Long-lived connections pass `reconnect`: if the hub goes away after the
// connection opened, the SDK reconnects and replays the subscriptions.
export interface ConnectOptions {
  reconnect?: boolean;
}

export function connectTo(
  server: string,
  database: string,
  token?: string,
  options: ConnectOptions = {}
): Promise<{ conn: Conn; identity: Identity; token: string }> {
  guardHubData(server);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out connecting to ${server} (database "${database}")`)), 15_000);
    const builder = DbConnection.builder().withUri(server).withDatabaseName(database).withToken(token);
    if (options.reconnect) {
      // The hub may have been updated while it was away.
      builder.withAutomaticReconnect().onAutomaticReconnect(conn => {
        void hubProtocol(conn).then(hub => {
          const problem = protocolProblem(PROTOCOL, hub, server);
          if (problem) quit(problem);
        });
      });
    }
    builder
      .onConnect((conn, identity, issued) => {
        clearTimeout(timer);
        void hubProtocol(conn).then(hub => {
          const problem = protocolProblem(PROTOCOL, hub, server);
          if (!problem) return resolve({ conn, identity, token: issued });
          conn.disconnect();
          reject(new Error(problem));
        });
      })
      .onConnectError((_ctx, err) => {
        clearTimeout(timer);
        reject(new Error(`cannot connect to ${server} (database "${database}"): ${err?.message ?? err}`));
      })
      .build();
  });
}

// The client protocol the hub speaks, or null when it is too old to say (no
// client_protocol procedure) or does not answer in time.
export function hubProtocol(conn: Conn): Promise<HubProtocol | null> {
  const asked = conn.procedures.clientProtocol({}).then(
    p => ({ current: p.current, oldest: p.oldest }),
    () => null
  );
  const late = new Promise<null>(resolve => setTimeout(() => resolve(null), 10_000).unref());
  return Promise.race([asked, late]);
}

// A long-running command cannot go on with a hub it no longer matches.
function quit(message: string): never {
  process.stderr.write(`hub: ${message}\n`);
  process.exit(1);
}

// Rows this CLI cannot decode surface as an uncaught RangeError from the SDK.
// Say what it means instead of printing the SDK's stack; anything else ends
// the process as Node would.
let guarded = false;
function guardHubData(server: string) {
  if (guarded) return;
  guarded = true;
  process.on('uncaughtException', err => {
    if (!isDecodeError(err)) {
      process.stderr.write(`${err instanceof Error && err.stack ? err.stack : err}\n`);
      process.exit(1);
    }
    if (debug) process.stderr.write(`${err.stack}\n`);
    quit(unreadableData(server));
  });
}

// Connect as the identity saved for `server` (default: the configured one),
// creating and saving one on first use.
export async function connect(server?: string, options: ConnectOptions = {}): Promise<{ conn: Conn; identity: Identity; server: string; database: string }> {
  const cfg = loadConfig(server);
  const { conn, identity, token } = await connectTo(cfg.server, cfg.database, cfg.token, options);
  if (!cfg.token && !process.env.SPACEHUB_TOKEN) saveToken(cfg.server, token);
  return { conn, identity, server: cfg.server, database: cfg.database };
}

// Subscribe to `query`, run `read` once the rows are in the cache, then drop
// the subscription so the rows do not linger in memory.
export function snapshot<T>(conn: Conn, query: string | RowTypedQuery<any, any>, read: () => T): Promise<T> {
  return new Promise((resolve, reject) => {
    const handle = conn
      .subscriptionBuilder()
      .onApplied(() => {
        let value: T;
        try {
          value = read();
        } catch (err) {
          reject(err);
          return;
        }
        handle.unsubscribeThen(() => resolve(value));
      })
      .onError(ctx => reject(new Error(`query failed: ${(ctx as { event?: unknown }).event ?? 'unknown error'}`)))
      .subscribe(query);
  });
}

export function findProject(conn: Conn, name: string) {
  return snapshot(conn, tables.project.where(p => p.name.eq(name)), () => [...conn.db.project.iter()].find(p => p.name === name));
}

export function listProjects(conn: Conn) {
  return snapshot(conn, 'SELECT * FROM project', () => [...conn.db.project.iter()].sort((a, b) => a.name.localeCompare(b.name)));
}

// The team: owners first, then members, by name.
export function listMembers(conn: Conn) {
  return snapshot(conn, 'SELECT * FROM member', () =>
    [...conn.db.member.iter()].sort((a, b) => (a.role === b.role ? a.name.localeCompare(b.name) : a.role === 'owner' ? -1 : 1))
  );
}

export function findAgent(conn: Conn, name: string) {
  return snapshot(conn, tables.agent.where(a => a.name.eq(name)), () => [...conn.db.agent.iter()].find(a => a.name === name));
}

// The hub's settings (name, description, join, accounts) as a map.
export function hubSettings(conn: Conn): Promise<Map<string, string>> {
  return snapshot(conn, 'SELECT * FROM hub_setting', () => new Map([...conn.db.hubSetting.iter()].map(row => [row.key, row.value])));
}

export function listRefs(conn: Conn, projectId: bigint) {
  return snapshot(conn, tables.gitRef.where(r => r.projectId.eq(projectId)), () =>
    [...conn.db.gitRef.iter()].filter(r => r.projectId === projectId).sort((a, b) => a.name.localeCompare(b.name))
  );
}

export function findPerson(conn: Conn, identity: Identity) {
  return snapshot(conn, tables.person.where(u => u.identity.eq(identity)), () =>
    [...conn.db.person.iter()].find(u => u.identity.isEqual(identity))
  );
}

export function errorMessage(err: unknown) {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.replace(/^Error: /, '');
}
