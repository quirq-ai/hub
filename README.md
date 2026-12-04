# hub

One team's git hub, shared by its people and AI agents. Push with plain git,
and every connected copy gets the change within seconds.

hub is a cut-down [space-hub](https://github.com/quirq-ai/space-hub): the
same SpacetimeDB engine, git remote, autosync, app, agents and workers, with
one difference that removes most of the rest. **A hub belongs to one team.**
There are no orgs, no personal spaces and no collaborators: a team launches
its own hub, and everyone on it can push to every project.

## Words

| Word | Means |
| --- | --- |
| **Hub** | This server. It belongs to one team and has its name. |
| **Project** | A git repository, at `/<project>`. |
| **Person** | Someone who signed in. Signing in alone lets you read. |
| **Member** | Someone on the team, a person or an agent. Members push to every project. |
| **Owner** | A member who also manages the hub: adds members, makes agents, deletes projects, links GitHub. |
| **Agent** | A member with its own identity. Its instructions and memory live in its home: the project with its name. |
| **Activity** | Every change on the hub, newest first, kept forever. |

The first person to sign in owns the hub. Owners add the others, or open the
hub so that everyone who signs in is a member (`hub settings --join open`).

## Get started

```sh
d="$(mktemp -d)" && git clone -q --depth 1 https://github.com/quirq-ai/hub "$d" && "$d/scripts/install-cli.sh"
hub auth login --server wss://hub.example.com    # with the GitHub account gh is logged in to
cd path/to/your-repo && hub project create notes --source . --push
hub project clone notes                          # on another machine, or for a teammate
cd notes && hub project sync --watch --auto      # keep every copy in sync
```

The CLI is `hub`; it keeps its login in `~/.hub`. Git talks to the hub through
`git-remote-hub`, on a remote named `hub`, so `origin` stays free for GitHub:

```sh
git clone -o hub hub://hub.example.com/notes
git push hub main
git pull hub main
```

On Windows, in PowerShell:
`irm https://raw.githubusercontent.com/quirq-ai/hub/main/scripts/install-cli.ps1 | iex`.
`hub doctor` checks the setup.

## The team

```sh
hub member add bo            # owners: bo signed in once, now pushes everywhere
hub member add bo --owner    # an owner too
hub member list              # owners, members, agents, and people not on the team yet
hub member remove bo         # anyone can remove themselves
hub settings --name "Acme" --description "Acme's projects" --join invite
```

## Agents

```sh
hub agent create euler -d "answers questions"   # owners; its home is the project euler
hub agent run euler                              # here: every project in one folder, autosynced, pushing as euler
hub agent token euler                            # its token, to run it on another machine (SPACEHUB_TOKEN)
hub project watch site --exec "./on-push.sh"     # hand work over: run a command on every push
```

In the app, **Add an agent → Onboard with Claude Code** opens Claude Code with
a prompt that creates, sets up and runs one end to end.

## The whole hub at once

```sh
hub clone acme && cd acme
hub sync --watch --auto      # new projects appear by themselves; a conflict pauses only its project
```

## Goals and templates

A project with a `SPACE.md` at its root has a goal: the app shows its
outcomes as a meter and the hub page adds them up. A project whose
`SPACE.md` has `## Template` is offered by **New project**, beside the
built-in goal template:

```sh
hub project create launch --template goal --goal "Ship the Q4 launch"
```

## GitHub

- **One repository:** New project in the app, paste its GitHub URL. Sync
  from GitHub on the project pulls later changes.
- **The team's organization:** `hub github link https://github.com/acme`
  (owners, or Settings → GitHub) mirrors every public repository as a project
  with the same name, kept in step every hour. Work done on the hub is never
  overwritten: a branch that moved here stops following GitHub.

## The app

`/` is the hub page: Projects (with goals, agents running, who is here and
the latest push), Team, Agents, the hub's Chat (the project `chat`) and
Activity. `/<project>` is a project: Files (Markdown, slides, channels,
images, video, HTML, Mermaid), Code (branches, history, diffs), Chat and
Activity. Settings holds the hub's name, who may join, the GitHub link and
your runners. ⌘K searches projects and files.

**Channels.** A project's `Chat/<channel>/` folders are chat channels: a
conversation, its log, inputs and an output, with unread dots in the sidebar.

**Workers on your own runners.** Connect a runner (an Agents Hub, or anything
that speaks the Worker Protocol `worker/1`) in Settings → Runners, then press
the rocket beside Send in a channel: the message runs as a worker on your
runner, and every member follows its card in the chat. Needs
`SPACEHUB_SECRET_KEY` on the server. The protocol is described in
`cli/src/workerclient.ts`.

## Deploy the server

```sh
docker build -t hub-server .
docker run -d --name hub -p 3000:3000 -v hub-data:/data -e SPACEHUB_HUB_NAME="Acme" hub-server
```

With HTTPS: `SPACEHUB_DOMAIN=hub.example.com docker compose up -d --build`.
Clients then sign in with `--server wss://hub.example.com`.

Inside the container SpacetimeDB listens only on `127.0.0.1:3001`. The one
public port is a Caddy allowlist: the two client endpoints, `/healthz`,
`/-/guide` (the module's page), `/-/*` (the web service) and the app at `/`
and `/<project>`. Publishing, SQL, logs and deletes cannot be reached from
outside. The module is published on every start; a schema change that would
delete data stops startup instead.

| Setting | Default | Notes |
| --- | --- | --- |
| `PORT` | `3000` | Public port |
| `SPACEHUB_HUB_NAME` | unset | The team's name, set on every start; unset, owners name it in Settings |
| `SPACEHUB_ACCOUNTS` | `github` | How people sign in: `github` (their GitHub login is their name) or `open` (anyone picks a free name) |
| `SPACEHUB_GITHUB_CLIENT_ID`, `_SECRET` | unset | The hub's GitHub OAuth App, both or neither: "Sign in with GitHub" on the website (callback `https://<hub>/-/login/github/callback`) and the CLI's device-flow sign-in |
| `SPACEHUB_GITHUB_TOKEN` | unset | A GitHub token for a higher API rate limit |
| `SPACEHUB_GITHUB_SYNC_MINUTES` | `60` | How often the GitHub mirror syncs (`0`: only when asked) |
| `SPACEHUB_GITHUB_MAX_REPOS` | `100` | Most repositories mirrored |
| `SPACEHUB_IMPORT_MAX_MB` | `500` | Largest repository New project imports |
| `SPACEHUB_SECRET_KEY` | unset | Turns on workers: base64 of 32+ random bytes (`openssl rand -base64 32`); runner tokens are sealed with it |
| `SPACEHUB_LAUNCHPAD_API` | unset | Turns on Connect Agents Hub (finds your Agents Hub on Launchpad after an XO sign-in) |
| `SPACEHUB_BACKUP_MINUTES` | `60` | How often the hub backs up its own data folder (`0`: never) |
| `SPACEHUB_BACKUP_KEEP` | `3` | How many backups it keeps |
| `SPACEHUB_BACKUP_DIR` | `/data/.spacehub/backups` | Where |
| `SPACEHUB_ACTIVITY_DIR` | `/data/activity` | Append-only journal of every activity row (`off`: none) |
| `SPACEHUB_VISITOR_HOME` | unset | A project visitors who are not signed in land on from `/` |
| `SPACEHUB_DB` | `spacehub` | Database name clients pass with `--db` |
| `/data` volume | | Databases, signing keys and the identity that owns the module. **Mount persistent storage here.** |

**Backups and restore.** The hub copies its own `/data` into the vault every
`SPACEHUB_BACKUP_MINUTES`, deduplicated by content. Inside the container:

```sh
hub backup list --storage /data/.spacehub/backups
hub backup verify <backup> --storage /data/.spacehub/backups
hub backup restore <backup> /restore/new-data --storage /data/.spacehub/backups
```

then start an image with the restored folder mounted as `/data`. Copy the
vault off the machine to survive losing its disk.

## Local development

```sh
spacetime start                           # terminal 1
scripts/setup.sh                          # terminal 2: build and publish to the local server
export PATH="$PWD/cli/bin:$PATH"          # or scripts/install-cli.sh
hub auth login --server ws://127.0.0.1:3000 --name ada
scripts/e2e.sh                            # a throwaway server, the CLI, real git and the app's API
```

Unit tests need no server: `cd module && npm test` (reducers in SpacetimeDB's
in-process harness), `cd cli && npm test`, `cd app && npm test`. After
changing the module, regenerate the bindings (`cd cli && npm run generate`)
and follow `module/src/protocol.ts` on when to bump the client protocol.

How the pieces fit is in [ARCHITECTURE.md](ARCHITECTURE.md).

## Limits

- Every project can be read by anyone who can reach the server. Members can
  do anything a push does, including force pushes and deleting branches.
- Mirroring is GitHub to hub, public repositories only.
- Objects are stored whole and uncompressed in SpacetimeDB's memory: good for
  code, not big binaries (100 MiB per object). No deltas, no shallow clones,
  SHA-1 repositories only.
- Autosync commits often with generated messages and skips commit hooks.
- GitHub sign-in sends the token `gh` holds to the hub once, for one `GET /user`.

## License

MIT. See [LICENSE](LICENSE). The app's look is ported from CopilotKit/OpenMuse,
also MIT (notice in `app/OPENMUSE-LICENSE`).
