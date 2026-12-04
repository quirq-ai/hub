// The hub's data folder (SPACEHUB_DATA_ROOT, /data in the server image), read
// live while SpacetimeDB runs, for the hub's own backups (hubbackup.ts).
//
// SpacetimeDB keeps each database as an append-only commit log beside its
// snapshots, so a copy taken while it writes is like the state after a
// crash: it starts from the last whole transaction. The commit logs are
// listed and copied last, so they reach at least as far as the snapshots
// before them.

// Not part of a backup: the vault, logs and caches, the
// running server's pid file, and a volume's own lost+found. A database's
// module logs (what `spacetime logs` shows) are left out too; their folders
// are kept, empty.
export const SKIP = new Set(['.spacehub', 'data/logs', 'data/cache', 'data/spacetime.pid', 'lost+found']);
export const COMMIT_LOG = /^data\/replicas\/[^/]+\/clog$/;
export const MODULE_LOGS = /^data\/replicas\/[^/]+\/module_logs$/;
