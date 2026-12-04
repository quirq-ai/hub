// Reading git data back out of the tables; shared by the push rules and the
// web UI.
import type { InferSchema, ReducerCtx } from 'spacetimedb/server';
import type spacetimedb from './index';

export type Db = ReducerCtx<InferSchema<typeof spacetimedb>>['db'];

// Objects up to this size are stored inline; larger ones go to object_chunk.
export const CHUNK_SIZE = 1024 * 1024;

export function objectKey(projectId: bigint, oid: string) {
  return `${projectId}:${oid}`;
}

export function refKey(projectId: bigint, name: string) {
  return `${projectId}:${name}`;
}

// Who is on the hub's team (the member table): owners manage the hub
// (members, agents, GitHub link, project deletes), members push to every
// project. An agent can always push to its own home project, the project with
// its name.
export function roleOf(db: Db, actor: string | null): 'owner' | 'member' | null {
  if (!actor) return null;
  const role = db.member.name.find(actor)?.role;
  return role === 'owner' || role === 'member' ? role : null;
}

export function isOwner(db: Db, actor: string | null): boolean {
  return roleOf(db, actor) === 'owner';
}

export function isMember(db: Db, actor: string | null): boolean {
  return roleOf(db, actor) !== null;
}

// Who pushes to a project: the team, and an agent to its own home.
export function canPush(db: Db, project: string, actor: string | null): boolean {
  if (!actor) return false;
  if (isMember(db, actor)) return true;
  return actor === project && !!db.agent.name.find(actor);
}

// Clients repeat watchProject and watchHub about once a minute; a presence
// row this much older belongs to a connection that is gone.
export const PRESENCE_STALE_SECONDS = 180;

export function readObject(db: Db, projectId: bigint, oid: string): { kind: string; data: Uint8Array } | null {
  const row = db.gitObject.key.find(objectKey(projectId, oid));
  if (!row) return null;
  if (row.chunks === 0) return { kind: row.kind, data: row.data };
  const data = new Uint8Array(Number(row.size));
  for (const chunk of db.objectChunk.byProjectOid.filter([projectId, oid])) {
    if (chunk.idx < row.chunks) data.set(chunk.data, chunk.idx * CHUNK_SIZE);
  }
  return { kind: row.kind, data };
}

export function objectSize(db: Db, projectId: bigint, oid: string): number | null {
  const row = db.gitObject.key.find(objectKey(projectId, oid));
  return row ? Number(row.size) : null;
}

/** Bytes start to end (exclusive) of an object, reading only the chunks they fall in. */
export function readObjectRange(db: Db, projectId: bigint, oid: string, start: number, end: number): Uint8Array | null {
  const row = db.gitObject.key.find(objectKey(projectId, oid));
  if (!row) return null;
  end = Math.min(end, Number(row.size));
  if (row.chunks === 0) return row.data.slice(start, end);
  const data = new Uint8Array(Math.max(0, end - start));
  for (let idx = Math.floor(start / CHUNK_SIZE); idx * CHUNK_SIZE < end; idx++) {
    const chunk = db.objectChunk.key.find(`${projectId}:${oid}:${idx}`);
    if (!chunk) return null;
    const at = idx * CHUNK_SIZE;
    data.set(chunk.data.subarray(Math.max(start, at) - at, Math.min(end, at + chunk.data.length) - at), Math.max(start, at) - start);
  }
  return data;
}

// "parent <oid>" lines of a commit header, which ends at the first blank line.
export function commitParents(data: Uint8Array): string[] {
  const parents: string[] = [];
  let i = 0;
  while (i < data.length && data[i] !== 0x0a) {
    let end = i;
    while (end < data.length && data[end] !== 0x0a) end++;
    if (end - i === 47 && String.fromCharCode(...data.subarray(i, i + 7)) === 'parent ') {
      parents.push(String.fromCharCode(...data.subarray(i + 7, end)));
    }
    i = end + 1;
  }
  return parents;
}
