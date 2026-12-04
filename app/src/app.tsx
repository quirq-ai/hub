import { useEffect, useRef, useState } from "react";
import { Bot, BookOpen, Hash, Folder, FolderGit2, History, Settings } from "lucide-react";
import { placeUrl, viewUrl, type HubMeta, type Place, type ProjectMeta, type View } from "@/api";
import { useLive } from "@/hooks/use-live";
import { channelSeenKey, ChannelsContext, useChannels } from "@/hooks/use-channels";
import { channelCards, channelOf } from "@/lib/channels";
import { recentProjects, rememberProject, useMe } from "@/hooks/use-me";
import { hashOf, useRoute } from "@/router";
import { Crumbs, Dock, InsetHeader, Inspector, Progress, Sidebar, type DockItem, type SideSection } from "@/shell/shell";
import { PathBar } from "@/shell/path-bar";
import { SearchPalette } from "@/shell/search";
import { Avatar } from "@/ui/primitives";
import { HomePage } from "@/pages/home";
import { ActivityPanel } from "@/pages/common";
import { ProjectPage } from "@/pages/project";
import { FOLDER_ICONS, SECTION_ICONS, SECTION_ORDER } from "@/pages/files";
import { SettingsPage } from "@/pages/settings";

const HUB: Place = { project: "" };
const SEEN = "hub:seen:v1";
const RAIL = "hub:rail:v1";
const ACTIVITY = "hub:activity:v1";
const TAB_TITLES: Record<string, string> = { team: "Team", agents: "Agents", chat: "Chat", activity: "Activity", settings: "Settings" };

function readSeen(): Record<string, string> { try { return JSON.parse(localStorage.getItem(SEEN) || "{}") ?? {}; } catch { return {}; } }
// The activity panel starts open on wide windows unless the viewer closed it; narrower ones open it on demand.
function readActivity() { let stored = ""; try { stored = localStorage.getItem(ACTIVITY) ?? ""; } catch { /* Storage may be blocked. */ } return stored !== "closed" && matchMedia("(min-width: 1180px)").matches; }
function markSeen(key: string) { try { localStorage.setItem(SEEN, JSON.stringify({ ...readSeen(), [key]: new Date().toISOString() })); } catch { /* Storage may be blocked. */ } }

export function App() {
  const route = useRoute();
  const me = useMe();
  const place = route.page === "home" ? HUB : route.place;
  const filesPath = route.page === "project" && route.tab === "files" ? route.path : "";
  const homeTab = route.page === "home" ? route.tab : "";
  const live = useLive<View>(viewUrl(place, filesPath));
  // The hub itself, for its name and the sidebar's list of projects while you are in one.
  const hubLive = useLive<View<HubMeta>>(route.page === "project" ? viewUrl(HUB) : undefined, 30_000);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [searching, setSearching] = useState(false);
  const [rail, setRail] = useState(() => { try { return localStorage.getItem(RAIL) === "on"; } catch { return false; } });
  const toggleRail = () => setRail(on => { try { localStorage.setItem(RAIL, on ? "off" : "on"); } catch { /* Storage may be blocked. */ } return !on; });
  // The trigger in the page header, and ⌘B as in shadcn's sidebar: fold to icons on wide windows, open the drawer on narrow ones.
  const toggleSidebar = () => matchMedia("(max-width: 760px)").matches ? setSidebarOpen(open => !open) : toggleRail();
  const [seen, setSeen] = useState(readSeen);
  const [activityOpen, setActivityOpen] = useState(readActivity);
  const toggleActivity = () => setActivityOpen(open => { try { localStorage.setItem(ACTIVITY, open ? "closed" : "open"); } catch { /* Storage may be blocked. */ } return !open; });

  // Keep the place's last view while another path of the same place loads, so nothing goes blank.
  const kept = useRef<{ key: string; view: View }>(undefined);
  const placeKey = place.project;
  if (live.data) kept.current = { key: placeKey, view: live.data };
  const view = live.data ?? (kept.current?.key === placeKey ? kept.current.view : undefined);
  const meta = view?.meta;
  const hub = (route.page === "home" ? (meta?.level === "hub" ? view as View<HubMeta> : undefined) : hubLive.data);
  const hubName = hub?.meta.name ?? "hub";

  // Inside a project's Chat folder, its channels: in the sidebar like a chat app's, and on the folder's own page.
  const chatRoot = route.page === "project" ? view?.snapshot.roots.find(root => root.name.toLowerCase() === "chat")?.path : undefined;
  const inChat = !!chatRoot && route.page === "project" && route.tab === "files" && (filesPath === chatRoot || filesPath.startsWith(chatRoot + "/"));
  const channels = useChannels(place, inChat ? chatRoot : undefined);
  const activeChannel = channels ? channelOf(channels.root, filesPath) : undefined;
  const activeLast = activeChannel ? channels?.last[activeChannel]?.time ?? "" : "";
  useEffect(() => {
    if (!activeChannel) return;
    markSeen(channelSeenKey(place, activeChannel));
    setSeen(readSeen());
  }, [activeChannel, activeLast, place.project]);

  // The search box of the server-rendered pages links to /#search.
  useEffect(() => {
    if (location.hash === "#search") { history.replaceState(null, "", location.pathname); setSearching(true); }
  }, []);
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") { event.preventDefault(); setSearching(true); }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "b") { event.preventDefault(); toggleSidebar(); }
      if (event.key === "/" && !(event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement || (event.target as HTMLElement)?.isContentEditable)) { event.preventDefault(); setSearching(true); }
    };
    addEventListener("keydown", key);
    return () => removeEventListener("keydown", key);
  }, []);
  useEffect(() => {
    if (route.page !== "project") return;
    rememberProject(placeKey);
    markSeen(placeKey);
    setSeen(readSeen());
  }, [route.page, placeKey]);
  useEffect(() => {
    document.title = route.page === "project" ? `${placeKey} · ${hubName}` : homeTab && TAB_TITLES[homeTab] ? `${TAB_TITLES[homeTab]} · ${hubName}` : hubName;
  }, [homeTab, route.page, placeKey, hubName]);

  const signIn = `/-/login?next=${encodeURIComponent(location.pathname + location.hash)}`;
  const state = live.error && view ? "offline" : !view ? "loading" : "live";

  // The sidebar: short lists of where you are and where you were.
  const sideSections: SideSection[] = [];
  if (channels && meta?.level === "project") {
    const seenHere = Object.fromEntries(Object.entries(seen).filter(([key]) => key.startsWith(channelSeenKey(place, ""))).map(([key, at]) => [key.slice(channelSeenKey(place, "").length), at]));
    const cards = channelCards(channels.entries, { agents: meta.agents, people: meta.people, last: channels.last, seen: seenHere, me: me.name });
    const item = (card: typeof cards[number]) => ({
      key: "c:" + card.entry.path, label: card.entry.name, href: placeUrl(place, hashOf("files", { path: card.entry.path })), active: activeChannel === card.entry.path, fresh: card.unread, dim: card.done,
      icon: card.kind === "channel" ? <Hash size={16} /> : <Avatar name={card.entry.name} size={18} kind={card.kind === "agent" ? "agent" : undefined} />,
    });
    const all = { label: "All channels", href: placeUrl(place, hashOf("files", { path: channels.root })) };
    sideSections.push({ key: "channels", title: "Channels", icon: <Hash size={16} />, limit: 8, items: cards.filter(card => card.kind !== "agent").map(item), more: all });
    const agents = cards.filter(card => card.kind === "agent");
    if (agents.length) sideSections.push({ key: "agents", title: "Agents", icon: <Bot size={16} />, limit: 6, items: agents.map(item) });
  }
  const projects = hub?.snapshot.directory.entries;
  if (projects?.length) sideSections.push({
    key: "projects", title: "Projects", icon: <FolderGit2 size={16} />, limit: 6,
    items: [...projects].sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt)).map(entry => ({ key: "p:" + entry.name, label: entry.name, href: placeUrl({ project: entry.name }), icon: <FolderGit2 size={16} />, active: place.project === entry.name, fresh: !!seen[entry.name] && entry.modifiedAt > seen[entry.name] })),
  });
  const recent = recentProjects().filter(name => name !== placeKey);
  if (recent.length) sideSections.push({ key: "recent", title: "Recent", icon: <History size={16} />, limit: 4, items: recent.map(name => ({ key: "r:" + name, label: name, href: placeUrl({ project: name }), icon: <History size={16} /> })) });
  // The hub's own pages, in the dock's account menu.
  const hubLinks = [
    { key: "guide", label: "Guide", href: "/-/guide", icon: <BookOpen size={15} /> },
    { key: "settings", label: "Settings", href: "/#" + hashOf("settings"), icon: <Settings size={15} />, active: homeTab === "settings" },
  ];

  // Navigation has one job per piece: the breadcrumb goes up, the dock goes
  // down (the places inside where you are), the tabs switch how you look at
  // the place, and the sidebar goes across (other projects, and where you were).
  let places: DockItem[];
  if (route.page === "project") {
    const roots = [...(meta?.level === "project" ? view?.snapshot.roots ?? [] : [])].sort((a, b) => {
      const left = SECTION_ORDER.indexOf(a.name.toLowerCase());
      const right = SECTION_ORDER.indexOf(b.name.toLowerCase());
      return (left < 0 ? 99 : left) - (right < 0 ? 99 : right) || a.name.localeCompare(b.name);
    });
    const top = route.tab === "files" ? route.path.split("/")[0] : "";
    places = roots.slice(0, 8).map(root => { const Icon = SECTION_ICONS.get(root.name.toLowerCase()) ?? FOLDER_ICONS.get(root.name.toLowerCase()) ?? Folder; return { key: root.path, label: root.name, href: placeUrl(place, hashOf("files", { path: root.path })), icon: <Icon size={22} strokeWidth={1.7} />, active: top === root.path }; });
  } else {
    // The hub's own parts, one tab each.
    places = [
      { key: "projects", label: "Projects", href: "/", art: "home", active: homeTab === "projects" },
      { key: "team", label: "Team", href: "/#" + hashOf("team"), art: "builders", active: homeTab === "team" },
      { key: "agents", label: "Agents", href: "/#" + hashOf("agents"), blob: "agents", active: homeTab === "agents" },
    ];
  }

  // The page header says where you are; a project's segments open the places beside them.
  const crumbs = route.page === "home"
    ? <Crumbs items={[{ label: hubName, href: "/" }, ...(TAB_TITLES[route.tab] ? [{ label: TAB_TITLES[route.tab] }] : [])]} />
    : <PathBar place={place} path={filesPath} />;
  const sectionsTitle = route.page === "project" ? placeKey : hubName;

  // The hub's activity on its page, a project's on its own; Settings has none.
  const hasActivity = homeTab !== "settings";
  const activity = hasActivity && activityOpen;
  const activityOf = meta && (route.page === "home" ? meta.level === "hub" : meta.level === "project") ? meta : undefined;

  return <div className={`shell${activity ? " with-inspector" : ""}${rail ? " rail" : ""}`}>
    <Progress />
    <Sidebar hubName={hubName} sectionsTitle={sectionsTitle} sections={sideSections} open={sidebarOpen} onClose={() => setSidebarOpen(false)} rail={rail} onRail={toggleRail} />
    <main className="main" id="main">
      <InsetHeader crumbs={crumbs} live={state} activityTotal={hasActivity ? meta?.activityTotal : undefined} rail={rail} onToggleSidebar={toggleSidebar} activity={hasActivity ? { open: activityOpen, onToggle: toggleActivity } : undefined} />
      <div className="main-scroll">
        {route.page === "home" && route.tab !== "settings" && <HomePage tab={route.tab} view={hub} me={me.name} signIn={signIn} seen={seen} />}
        {route.page === "home" && route.tab === "settings" && <SettingsPage meta={hub?.meta} signedIn={!!me.name} />}
        {route.page === "project" && <ChannelsContext.Provider value={channels}><ProjectPage route={route} view={view as View<ProjectMeta> | undefined} error={live.error} me={me.name} signIn={signIn} refresh={live.refresh} /></ChannelsContext.Provider>}
      </div>
      <Dock places={places} onSearch={() => setSearching(true)} account={{ me, signIn, links: hubLinks }} />
    </main>
    {activity && <Inspector title="Activity" note={route.page === "project" ? placeKey : undefined} onClose={toggleActivity}><ActivityPanel meta={activityOf} /></Inspector>}
    {searching && <SearchPalette place={place} onClose={() => setSearching(false)} />}
  </div>;
}
