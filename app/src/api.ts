import type { WorkspaceSnapshot } from "@/lib/types";
import { hashOf } from "@/router";

/** Where the page is: the hub (no project), or a project. */
export type Place = { project: string };

export type Here = { who: string; mode: string; project: string };
/** One activity row; `id` grows with time, and pages of older rows go `before` one (activityUrl). */
export type ActivityItem = { id: string; at: string; who: string; kind: string; path: string; subject: string; text: string; count: number; oid: string };
/** Someone who signed in: on the team (role owner or member) or not yet (role ""). */
export type Person = { name: string; role: string; githubLogin: string };
/** An agent: whether it is a member (pushes everywhere) and where it runs. Its home is the project with its name. */
export type AgentInfo = { name: string; description: string; member: boolean; running: { host: string; since: string }[] };
export type ProjectCard = { name: string; description: string; pushedAt: string };
/** A project's SPACE.md, read by the hub: what it is for and how far along it is. */
export type SpaceGoal = {
  title: string; goal: string; due: string; outcomes: { text: string; done: boolean; owner: string }[];
  owners: string[]; rules: string[]; routines: string[]; template: string | null;
};

export type HubMeta = {
  level: "hub"; name: string; description: string; join: string; projects: number; bytes: number; events: number;
  people: Person[]; agents: AgentInfo[]; github: string; viewerRole: string;
  here: Here[]; activity: ActivityItem[]; activityTotal?: number; allProjects: ProjectCard[];
};
export type ProjectMeta = {
  level: "project"; name: string; description: string; defaultBranch: string; bytes: number;
  head: { oid: string; subject: string; author: string; time: string } | null; deps: number; canWrite: boolean; viewerRole: string;
  /** The agent whose home this project is, if any. */
  agent: AgentInfo | null;
  /** Who may push here: the people on the team, and every agent (by name). */
  people: string[]; agents: string[];
  here: Here[]; activity: ActivityItem[]; activityTotal?: number; goal: SpaceGoal | null;
};
export type Meta = HubMeta | ProjectMeta;
export type View<M extends Meta = Meta> = { snapshot: WorkspaceSnapshot; meta: M };

export type CommitSummary = { oid: string; subject: string; author: string; time: string; parents: string[] };
export type Refs = { defaultBranch: string; branches: RefRow[]; tags: RefRow[] };
export type RefRow = { name: string; kind: "branch" | "tag"; oid: string; updatedAt: string; commit: CommitSummary | null; diverged: boolean };
export type TreeEntry = { name: string; type: "tree" | "blob" | "commit" | "link"; size: number; last: CommitSummary | null };
export type CodeTree = { kind: "tree"; ref: string; commit: CommitSummary; path: string; last: CommitSummary | null; entries: TreeEntry[]; readme: { name: string; content: string } | null };
export type CodeBlob = { kind: "blob"; ref: string; commit: CommitSummary; path: string; size: number; binary: boolean; text: string | null; last: CommitSummary | null };
export type Commits = { ref: string; path: string; page: number; commits: CommitSummary[]; more: boolean };
export type DiffLine = [kind: " " | "+" | "-", before: number | null, after: number | null, text: string];
export type DiffFile = { status: "A" | "D" | "M"; path: string; adds: number; dels: number; note?: string; hunks?: { header: string; lines: DiffLine[] }[] };
export type CommitDetail = { oid: string; subject: string; body: string; author: { name: string; time: string }; committer: { name: string; time: string }; parents: string[]; files: DiffFile[]; truncated: boolean };
export type Files = { ref: string; paths: string[]; truncated: boolean };
export type PinCommit = { oid: string; subject: string; author: string; time: string };
export type Dep = {
  path: string; url: string; pin: string; github: string; project: string; defaultBranch: string;
  status: "current" | "behind" | "elsewhere" | "missing" | "external" | "invalid"; behind: number; pinned: PinCommit | null; head: PinCommit | null;
};
export type Deps = { ref: string; path: string; found: boolean; valid: boolean; deps: Dep[] };

function query(params: Record<string, string | number | undefined>) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== "") search.set(key, String(value));
  return search.size ? "?" + search : "";
}

/** The hub's or a project's workspace (open-chat snapshots). */
export function viewUrl(place: Place, path = ""): string {
  return "/-/api/view" + query({ project: place.project, path });
}

/** A project's code views. */
export function codeUrl(place: Place, view: "refs" | "tree" | "commits" | "commit" | "files" | "deps", params: { ref?: string; path?: string; page?: number; oid?: string } = {}): string {
  return "/-/api/view" + query({ project: place.project, view, ...params });
}

/**
 * Older activity of the hub or a project: the `limit` rows before
 * the row `before` (module/src/workspace.ts activityPage). The hub keeps
 * every row, so paging back reaches its very first.
 */
export function activityUrl(place: Place, before = "", limit = 100): string {
  return "/-/api/view" + query({ activity: 1, project: place.project, before, limit });
}

export type ActivityPage = { items: ActivityItem[]; total: number; more: boolean };

export async function fetchActivity(place: Place, before: string, limit = 100): Promise<ActivityPage> {
  const response = await fetch(activityUrl(place, before, limit));
  const body = await response.json().catch(() => null) as (ActivityPage & { error?: string }) | null;
  if (!response.ok || !body) throw new Error(body?.error ?? `Could not load older activity (${response.status}).`);
  return body;
}

export function placeUrl(place: Place, hash = ""): string {
  return "/" + (place.project ? encodeURIComponent(place.project) : "") + (hash ? "#" + hash : "");
}

/** Where a name leads: the team page, which lists every person and agent. */
export function whoHref(_name: string): string {
  return "/#/team";
}

export function avatarUrl(name: string): string {
  return "/-/avatar/" + encodeURIComponent(name.toLowerCase());
}

/** A change the web service makes as the signed-in person (cli/src/app.ts ACTIONS); throws the hub's reason when refused. */
async function act(route: string, body: Record<string, string>, what: string): Promise<void> {
  const response = await fetch(route, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error((await response.json().catch(() => null) as { error?: string } | null)?.error ?? `Could not ${what} (${response.status}).`);
}

/** Start the hub's chat or a project's (lib/chat-place.ts says where it goes). */
export async function startChat(place: Place): Promise<void> {
  await act("/-/api/start-chat", { project: place.project }, "start the chat");
}

/** Owners: the hub's name, description and who may join. */
export async function saveHubSettings(settings: { name: string; description: string; join: string }): Promise<void> {
  await act("/-/api/hub-settings", settings, "save the settings");
}

/** The module's raw view of a file, for image previews and PDFs. */
export function rawUrl(place: Place, ref: string, path: string): string {
  return `${placeUrl(place)}/raw/${ref.split("/").map(encodeURIComponent).join("/")}/${path.split("/").map(encodeURIComponent).join("/")}`;
}

/** "1 event", "1,234 events". */
export function count(n: number, word: string): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? word : `${word}s`}`;
}

export function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

export function ago(iso: string): string {
  const seconds = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (seconds < 45) return "just now";
  if (seconds < 3600) return `${Math.round(seconds / 60)} min ago`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)} h ago`;
  if (seconds < 86400 * 30) return `${Math.round(seconds / 86400)} d ago`;
  return new Date(iso).toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
}

const VERBS: Record<string, string> = {
  person_joined: "joined the hub", person_left: "left the hub", member_added: "added to the team:", member_removed: "removed from the team:", hub_edited: "changed the hub's settings",
  project_created: "created", project_edited: "edited", project_deleted: "deleted",
  ref_created: "pushed a new branch to", ref_updated: "pushed to", ref_forced: "force-pushed to", ref_deleted: "deleted a branch of", ref_diverged: "diverged from GitHub on",
  import_done: "imported", import_failed: "could not import", github_linked: "linked the hub to GitHub:", github_unlinked: "unlinked GitHub:",
  github_synced: "synced from GitHub:", github_sync_failed: "could not sync from GitHub:",
  agent_created: "created the agent", agent_edited: "edited the agent", agent_deleted: "deleted the agent",
};

/** One activity row: who, what, where, and link targets when there are some (the place, and the commit pushed). */
export function activityLine(item: ActivityItem): { verb: string; where: string; detail: string; href: string; commit: string } {
  const verb = VERBS[item.kind] ?? item.kind.replace(/_/g, " ");
  const branch = item.subject.replace(/^refs\/(heads|tags)\//, "");
  const project = PROJECT_KINDS.test(item.kind) ? item.path : "";
  const href = project ? placeUrl({ project }) : "";
  const commits = item.kind === "ref_updated" && item.count > 1 ? ` · ${item.count} commits` : "";
  const commit = project && item.oid && PUSHES.has(item.kind) ? placeUrl({ project }, hashOf("commit", { oid: item.oid })) : "";
  return { verb, where: item.path || item.subject, detail: (item.kind.startsWith("ref_") ? branch + (item.text ? " · " + item.text : "") : item.text) + commits, href, commit };
}

const PUSHES = new Set(["ref_created", "ref_updated", "ref_forced"]);
// Rows whose path is a project (the rest name a person, an agent or nothing).
const PROJECT_KINDS = /^(project_created|project_edited|ref_|import_)/;
const GROUP_GAP_MS = 15 * 60_000;

/**
 * Pushes to one branch of one project, each within minutes of the next, as
 * one entry: a chat turn and the autosync after it, or a run of small
 * commits, read as one thing that happened. Items are newest first.
 */
export function groupActivity(items: ActivityItem[]): ActivityItem[][] {
  const groups: ActivityItem[][] = [];
  for (const item of items) {
    const group = groups[groups.length - 1];
    const last = group?.[group.length - 1];
    const joins = last && item.kind === "ref_updated" && last.kind === "ref_updated" && item.path === last.path && item.subject === last.subject
      && Math.abs(Date.parse(last.at) - Date.parse(item.at)) <= GROUP_GAP_MS;
    if (joins) group.push(item);
    else groups.push([item]);
  }
  return groups;
}

/** The files a push changed, when its subject is one the hub writes: a chat turn, or autosync. */
export function pushedFiles(subject: string): string[] | null {
  const chat = /^chat: \d+ messages? in (.+)$/.exec(subject);
  if (chat) return [chat[1]];
  const sync = /^autosync: (.+?)(?: and \d+ more)?$/.exec(subject);
  return sync ? sync[1].split(", ") : null;
}

/** The newest activity of each place, by `key` (items are newest first). */
export function newestBy(items: ActivityItem[], key: (item: ActivityItem) => string): Map<string, ActivityItem> {
  const newest = new Map<string, ActivityItem>();
  for (const item of items) { const at = key(item); if (at && !newest.has(at)) newest.set(at, item); }
  return newest;
}

/** One activity as a card's last line: who, and the commit message or what they did. */
export function latestOf(item: ActivityItem | undefined): { who: string; text: string } | undefined {
  if (!item) return;
  const line = activityLine(item);
  return { who: item.who || "someone", text: PUSHES.has(item.kind) && item.text ? item.text : `${line.verb} ${line.where}` };
}

/** Who has been at work in each place, by `key`, newest first, each name once. */
export function activeBy(items: ActivityItem[], key: (item: ActivityItem) => string): Map<string, string[]> {
  const people = new Map<string, string[]>();
  for (const item of items) {
    const at = key(item);
    if (!at || !item.who) continue;
    const names = people.get(at) ?? [];
    if (!names.includes(item.who)) names.push(item.who);
    people.set(at, names);
  }
  return people;
}
