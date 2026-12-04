import { type CSSProperties, type ReactNode } from "react";
import { Bot, Download, FolderGit2, GitCommitHorizontal, Github, LayoutTemplate, Plus, Rocket, Target, Users } from "lucide-react";
import { activeBy, activityLine, count, latestOf, newestBy, placeUrl, size, type AgentInfo, type HubMeta, type View } from "@/api";
import { hashOf, onLink, type HubTab } from "@/router";
import { Browser, Glyph } from "@/ui/cards";
import { ClaudeOnboard } from "@/components/claude-onboard";
import { Ago, Avatar, AvatarStack, CommandTabs, Empty, Popover, SkeletonRows } from "@/ui/primitives";
import { ActivityStream, HereNow, LiveNow, PageHeader, People, Tabs } from "./common";
import { ChatSection } from "./chat-section";
import { Meter } from "./goal";

type HomeProps = { tab: Exclude<HubTab, "settings">; view: View<HubMeta> | undefined; me: string | null; signIn: string; seen: Record<string, string> };

/** The hub's page: its projects, its team, its agents, its chat and everything that happened. */
export function HomePage({ tab, view, me, signIn, seen }: HomeProps) {
  if (!view) return <div className="page"><PageHeader title="hub" subtitle="Loading the hub…" /><SkeletonRows rows={6} /></div>;
  const meta = view.meta;
  const team = meta.people.filter(person => person.role);
  const member = !!meta.viewerRole;
  const projects = [...view.snapshot.directory.entries].sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
  const byProject = newestBy(meta.activity, item => item.path);
  const peopleByProject = activeBy(meta.activity, item => item.path);
  const tabLink = (key: string) => key === "projects" ? "/" : "/#" + hashOf(key);
  return <div className="page">
    <PageHeader
      leading={<Avatar name={meta.name} size={64} kind="org" />}
      title={meta.name}
      subtitle={meta.description || `${count(team.length, "member")}, ${count(meta.agents.length, "agent")}, ${count(meta.projects, "project")} · ${size(meta.bytes)} stored`}
      actions={<>
        <Popover label="Clone" icon={<Download size={15} />}><div className="popover-title">Clone every project</div><CommandTabs tabs={[{ label: "hub", lines: ["hub clone"] }]} note={<>Then keep them all in step: <code>hub sync --watch --auto</code></>} /></Popover>
        {member ? <a className="button" href="/-/new"><Plus size={15} />New project</a> : !me ? <Popover label="Get started" icon={<Rocket size={15} />}>
          <div className="popover-title">Push your first project</div>
          <CommandTabs tabs={[{ label: "hub", lines: ["hub auth login", "hub project create notes --source . --push"] }]}
            note={<>Install the CLI with <code>scripts/install-cli.sh</code> (or <code>install-cli.ps1</code> on Windows) from quirq-ai/hub. <a href="/-/guide">Read the guide</a>.</>} />
        </Popover> : null}
      </>}>
      <LiveNow variant="strip" here={meta.here} agents={meta.agents} />
      {meta.github && <div className="profile-facts"><a href={meta.github} target="_blank" rel="noreferrer"><Github size={14} />{meta.github.replace(/^https:\/\/github\.com\//, "")}</a></div>}
    </PageHeader>
    <Tabs active={tab} tabs={[
      { key: "projects", label: "Projects", href: tabLink("projects"), count: meta.projects },
      { key: "team", label: "Team", href: tabLink("team"), count: team.length + meta.agents.filter(agent => agent.member).length || undefined },
      { key: "agents", label: "Agents", href: tabLink("agents"), count: meta.agents.length || undefined },
      { key: "chat", label: "Chat", href: tabLink("chat") },
      { key: "activity", label: "Activity", href: tabLink("activity"), count: meta.activityTotal || undefined },
    ]} />
    {tab === "projects" && <>
      <Overview meta={meta} projects={projects} />
      {projects.length ? <Browser head={count(projects.length, "project")} groups={[{
        key: "projects", title: "Projects", note: "Each one is a git repository that every member pushes to.", cards: projects.map(project => ({
          key: project.name, name: project.name, search: [project.goal, project.detail].filter(Boolean).join(" "), people: peopleByProject.get(project.name), href: placeUrl({ project: project.name }),
          icon: <Glyph tone={project.goal ? "accent" : undefined}>{project.template ? <LayoutTemplate size={17} /> : project.goal ? <Target size={17} /> : <FolderGit2 size={17} />}</Glyph>, title: project.name,
          labels: <GoalLabels progress={project.progress} template={project.template} />,
          detail: project.goal || project.detail || undefined, latest: latestOf(byProject.get(project.name)), time: project.modifiedAt, fresh: !!seen[project.name] && project.modifiedAt > seen[project.name],
        })),
      }]} /> : <Empty icon={<FolderGit2 size={20} />} title="No projects yet"><p>Create one with <code>hub project create &lt;name&gt; --source . --push</code>, or click New project.</p></Empty>}
    </>}
    {tab === "team" && <>
      {meta.here.length > 0 && <><h2 className="section-title">Here now</h2><HereNow here={meta.here} /></>}
      <People here={meta.here} agents={meta.agents.map(agent => agent.name)} groups={[
        { title: "Owners", names: team.filter(person => person.role === "owner").map(person => person.name), note: "They add members, make agents and manage the hub." },
        { title: "Members", names: team.filter(person => person.role === "member").map(person => person.name), note: "They push to every project." },
        { title: "Agents", names: meta.agents.filter(agent => agent.member).map(agent => agent.name), note: "Members with their own identity; each has a home project." },
        { title: "Not on the team yet", names: meta.people.filter(person => !person.role).map(person => person.name), note: meta.join === "open" ? "They signed in before the hub was open." : "They signed in; an owner adds them with hub member add." },
      ]} />
    </>}
    {tab === "agents" && <AgentList agents={meta.agents} canManage={meta.viewerRole === "owner"} />}
    {tab === "chat" && <ChatSection place={{ project: "" }} team={meta.name} me={me} signIn={signIn} canStart={member} />}
    {tab === "activity" && <ActivityStream items={meta.activity} agents={meta.agents.map(agent => agent.name)} place={{ project: "" }} total={meta.activityTotal} />}
  </div>;
}

/** One fact of the overview: a link when it leads somewhere, else plain. */
function Tile({ href, label, icon, value, note }: { href?: string; label: string; icon: ReactNode; value: ReactNode; note?: ReactNode }) {
  const body = <><span className="overview-label">{icon}{label}</span><span className="overview-value">{value}</span>{note && <span className="overview-note">{note}</span>}</>;
  return href ? <a className="overview-tile" href={href} onClick={onLink}>{body}</a> : <div className="overview-tile">{body}</div>;
}

const PUSHED = new Set(["ref_created", "ref_updated", "ref_forced"]);

/** The hub at a glance, above its projects: goals in progress, agents running, who is here, the newest push. */
function Overview({ meta, projects }: { meta: HubMeta; projects: View<HubMeta>["snapshot"]["directory"]["entries"] }) {
  const goals = projects.filter(project => project.progress && !project.template);
  const done = goals.reduce((sum, project) => sum + project.progress!.done, 0);
  const total = goals.reduce((sum, project) => sum + project.progress!.total, 0);
  const running = meta.agents.filter(agent => agent.running.length);
  const here = [...new Set(meta.here.map(who => who.who))];
  const members = meta.people.filter(person => person.role).length;
  const push = meta.activity.find(item => PUSHED.has(item.kind));
  const pushed = push && activityLine(push);
  const tiles = 2 + Number(goals.length > 0) + Number(!!push);
  return <div className="overview-wrap"><div className="overview" style={{ "--tiles": tiles } as CSSProperties} aria-label={`${meta.name} at a glance`}>
    {goals.length > 0 && <Tile href={goals.length === 1 ? placeUrl({ project: goals[0].name }) : undefined} label="Goals" icon={<Target size={13} />}
      value={<><Meter done={done} total={total} size="small" /><span className="overview-clip">{done} of {total} outcomes</span></>}
      note={goals.length === 1 ? goals[0].name : `across ${goals.length} projects`} />}
    <Tile href={"/#" + hashOf("agents")} label="Agents" icon={<Bot size={13} />}
      value={running.length ? <><i className="online-dot" />{running.length} running</> : meta.agents.length ? "None running" : "No agents yet"}
      note={running.length ? running.map(agent => `${agent.name} on ${agent.running.map(run => run.host || "a machine").join(", ")}`).join(", ") : meta.agents.length ? `${meta.agents.length} in all` : "Create one with hub agent create"} />
    <Tile href={"/#" + hashOf("team")} label="Here now" icon={<Users size={13} />}
      value={here.length ? <><AvatarStack names={here} max={4} size={20} /><span className="overview-clip">{here.length} connected</span></> : "Nobody connected"}
      note={count(members, "member")} />
    {push && pushed && <Tile href={pushed.commit || pushed.href || undefined} label="Latest push" icon={<GitCommitHorizontal size={13} />}
      value={<><Avatar name={push.who || "hub"} size={18} /><span className="overview-clip">{push.who || "someone"}</span><span className="overview-when"><Ago iso={push.at} /></span></>}
      note={<>{push.path}{push.text ? `: ${push.text}` : ""}</>} />}
  </div></div>;
}

/** A project card's goal labels: outcomes done, and whether it is a template. */
function GoalLabels({ progress, template }: { progress?: { done: number; total: number }; template?: boolean }) {
  if (!progress && !template) return null;
  return <>
    {progress && !template && <span className={`label goal-label${progress.done === progress.total ? " done" : ""}`} title={`${progress.done} of ${progress.total} outcomes done`}><Meter done={progress.done} total={progress.total} size="small" />{progress.done}/{progress.total}</span>}
    {template && <span className="label quiet-label" title="New projects can start from it"><LayoutTemplate size={11} />Template</span>}
  </>;
}

/** Every agent on the hub, with where it runs. Each one's home is the project with its name. */
export function AgentList({ agents, canManage }: { agents: AgentInfo[]; canManage: boolean }) {
  const running = agents.filter(agent => agent.running.length).length;
  const commands = <CommandTabs tabs={[
    { label: "Create", lines: ['hub agent create <name> -d "what it does"'] },
    { label: "Run", lines: ["hub agent run <name>"] },
    { label: "Elsewhere", lines: ["hub agent token <name>"] },
  ]} note="An agent is a member with its own identity: its home project holds its instructions and memory, and it pushes to every project." />;
  if (!agents.length) return <Empty icon={<Bot size={20} />} title="No agents yet"><p>{canManage ? "Create the first one: it joins the team under its own name." : "Owners create agents; ask one to add an agent for the team."}</p><div className="empty-commands">{commands}{canManage && <ClaudeOnboard />}</div></Empty>;
  return <Browser head={<>{count(agents.length, "agent")}{running ? <> · <span className="strip-here"><i className="online-dot" />{running} running</span></> : null}</>}
    actions={canManage && <Popover label="Add an agent" icon={<Plus size={15} />}><div className="popover-title">Add an agent</div>{commands}<ClaudeOnboard /></Popover>}
    groups={[{ key: "running", title: "Running", note: "Connected now, on the machine named.", keep: (agent: AgentInfo) => agent.running.length > 0 },
    { key: "idle", title: "Not running", note: "Start one with hub agent run.", keep: (agent: AgentInfo) => !agent.running.length }].map(group =>
    ({ key: group.key, title: group.title, note: group.note, cards: agents.filter(group.keep).map(agent => ({
      key: agent.name, name: agent.name, search: agent.description, href: placeUrl({ project: agent.name }), icon: <Avatar name={agent.name} size={34} kind="agent" />, title: agent.name,
      labels: agent.running.length ? <span className="label done"><i className="online-dot" />{agent.running.map(r => r.host || "a machine").join(", ")}</span> : !agent.member ? <span className="label quiet-label">Not on the team</span> : undefined,
      detail: agent.description || undefined, latest: { text: `Home: /${agent.name}` }, time: agent.running[0]?.since,
    })) }))} />;
}
