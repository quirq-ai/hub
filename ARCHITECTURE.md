# Architecture

hub is space-hub (tag v1) cut down to one team per server. This page says how
the pieces fit, what the database holds, and what was taken out and why.

## The pieces

```
 git ─ git-remote-hub ─┐                      ┌─ SpacetimeDB (127.0.0.1:3001)
 hub CLI ──────────────┼─ websocket ─ Caddy ──┤    module: tables, reducers, /route/ui, /route/api
 browser ─ app ────────┘   (:3000)            └─ web service (127.0.0.1:3002, cli/src/web.ts)
                                                   sign in, new project, app + API, runners, backups
```

- **The module** (`module/src`) runs inside SpacetimeDB. It holds git
  objects and refs as rows, checks every push (hashes, fast-forwards,
  compare-and-swap on refs, who may push), and renders the two things the
  app does not: raw files (`/<project>/raw/<ref>/<path>`) and the guide
  (`/-/guide`). `workspace.ts` turns the hub or a project into open-chat
  snapshots for the app (`/route/api`).
- **The CLI** (`cli/src/cli.ts`, `hub`) and **git-remote-hub**
  (`cli/src/remote.ts`) speak to the module over its websocket: reducers to
  write, subscriptions to read. Objects go up in ~4 MiB batches and come down
  in ~8 MiB windows ordered by their place in the project's object log.
- **The web service** (`cli/src/web.ts`) is the write side of the website:
  sign in (a session is the person's identity token in an HttpOnly cookie, so
  every action runs as that person and the module's checks apply), New
  project, GitHub link, and the app's API (`app.ts`: views, chat turns, start
  a chat, hub settings). As the hub's admin it also mirrors GitHub, signs
  people in with GitHub, keeps runners and workers, journals activity and
  backs the hub up.
- **The app** (`app/`, React) is the website at `/` (the hub) and
  `/<project>`; everything inside lives in the hash (`#/team`, `#/files?path=`).

## One team

| Table | Key | Holds |
| --- | --- | --- |
| `person` | identity | someone who signed in, and their name |
| `member` | name | who is on the team, a person or an agent, and their role: `owner` or `member` |
| `agent` | name | an agent's identity and description; its home is the project with its name |
| `agent_secret` | name | (private) an agent's token, for owners |
| `project` | name | a repository: description, default branch, timestamps |
| `git_ref`, `git_object`, `object_chunk` | project + name / oid | refs, objects, and 1 MiB pieces of big objects |
| `project_import` | project | a GitHub import in progress |
| `project_size` | project | bytes of its objects |
| `activity` | id | one row per change: who, what, which project, ref, commit, text; never deleted |
| `presence` | connection | who is connected to which project (or the whole hub), and how |
| `hub_setting` | key | the hub's name, description, `join` (`invite` or `open`) and `accounts` |
| `hub_secret` | key | (private) the admin identity |
| `github_link` | `hub` | the one GitHub organization the hub mirrors, and the last sync's status |
| `ref_sync` | project + ref | GitHub's value at the last sync, and whether the hub's copy diverged |
| `github_account` | GitHub id | (private) a person who signed in with GitHub |
| `runner`, `worker` | id | (private) people's runners (tokens sealed) and the workers launched from chats |

**Who may do what.** Reading needs nothing. Pushing needs a `member` row.
Owners add and remove members, create agents, delete projects, change the
settings and link GitHub. The first person to sign in becomes an owner; with
`join = open`, everyone who signs in after becomes a member. The admin (the
identity that published the module) is not a person: it only switches
sign-in, links GitHub accounts to people, and runs the GitHub mirror.

**Addresses.** A project is `/<project>` on the website and
`hub://<host>/<project>` (or `hub:<project>` on the hub you are signed in to)
for git. An agent `euler` lives at `/euler`, its home project.

**Chat.** A project's chat is `Chat/chat.json` in it, with its turns in
`Chat/chat.log.jsonl`; the hub's own chat is the project `chat`, made when
someone starts it. `Chat/<channel>/` folders are channels.

## What was cut, and why

| From space-hub | In hub |
| --- | --- |
| Spaces: personal, org and agent spaces, each with owners and members | One team: the `member` table |
| `space/project` names, two path segments everywhere | One segment: `/<project>`, `hub://host/<project>` |
| Builders, orgs, the Orgs and Builders pages, space switcher | The hub page: Projects, Team, Agents, Chat, Activity |
| Project collaborators, credited GitHub builders | Members push everywhere; commits carry their own authors |
| Agents owned by spaces and connected to others | Agents are members; owners create them |
| GitHub links per space | One link for the hub |
| Repo rooms (`/gh/<owner>/<repo>`) | Removed |
| xo sign-up and xo's API | Removed (Connect Agents Hub keeps its short XO sign-in) |
| Sub-hubs, the backup container, instance recovery UI | The hub's own backups, and `hub backup list/verify/restore` |
| Live server-rendered pages | Removed: the app is live on its own |

Kept as they were: the git engine and remote helper, autosync, `project
watch`, agent run, goals and templates (`SPACE.md`), channels, file
previews, Code, DEPS, workers on your own runners, Connect Agents Hub,
GitHub sign-in, the activity journal and backups.

## Compatibility

hub is a new product, not an upgrade: a space-hub database cannot be
published over, and space-hub's CLI cannot talk to a hub. The CLI is `hub`
(npm package `quirq-hub`, login in `~/.hub`) and git's helper is
`git-remote-hub`, so both CLIs install side by side. Environment variables
keep their `SPACEHUB_` names. The client protocol (`module/src/protocol.ts`)
starts at 2.
