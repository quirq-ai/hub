import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";

// Exercise the actual shell components without browser effects or production data.
const appDirectory = fileURLToPath(new URL("..", import.meta.url));
const built = await build({ absWorkingDir: appDirectory, stdin: { contents: 'export { AccountMenu, Dock, InsetHeader, Sidebar } from "./src/shell/shell"; export { SettingsPage } from "./src/pages/settings"; export { FOLDER_ICONS, SECTION_ICONS } from "./src/pages/files"; export { HomePage } from "./src/pages/home";', resolveDir: appDirectory, loader: "tsx" }, bundle: true, write: false, platform: "node", format: "cjs", jsx: "automatic", external: ["react", "react/jsx-runtime", "react-dom", "react-dom/server"], logLevel: "silent" });
const compiled: { exports: Record<string, ComponentType<any>> } = { exports: {} };
new Function("require", "module", "exports", built.outputFiles[0].text)(createRequire(import.meta.url), compiled, compiled.exports);
const { AccountMenu, Dock, InsetHeader, Sidebar, SettingsPage, HomePage } = compiled.exports;
const nothing = () => {};

test("the page header: sidebar trigger, where you are, live state and Activity", () => {
  const props = { crumbs: createElement("span", null, "acme / site"), live: "live", rail: false, onToggleSidebar: nothing };
  const header = renderToStaticMarkup(createElement(InsetHeader, { ...props, activity: { open: false, onToggle: nothing } }));
  assert.match(header, /Toggle the sidebar/);
  assert.match(header, /acme \/ site/);
  assert.match(header, /Live/);
  assert.match(header, /aria-label="Activity"/);
  assert.doesNotMatch(renderToStaticMarkup(createElement(InsetHeader, props)), /aria-label="Activity"/);
  assert.match(renderToStaticMarkup(createElement(InsetHeader, { ...props, activityTotal: 1234 })), /live-count[\s\S]*>1,234<\/b> <span>activities</);
  assert.match(renderToStaticMarkup(createElement(InsetHeader, { ...props, activityTotal: 1 })), />1<\/b> <span>activity</);
});

test("the dock: Search, then the places inside where you are, then you", () => {
  const places = [{ key: "chat", label: "Chat", href: "/site#/files?path=Chat", icon: null }];
  const dock = renderToStaticMarkup(createElement(Dock, { places, onSearch: nothing, account: { me: { checked: true, name: "ada" }, signIn: "/-/login" } }));
  assert.ok(dock.indexOf(">Search<") < dock.indexOf(">Chat<"));
  assert.ok(dock.indexOf(">Chat<") < dock.indexOf("Account: ada"));
  assert.doesNotMatch(dock, /Switch space|All spaces/);
  assert.match(renderToStaticMarkup(createElement(Dock, { places: [], account: { me: { checked: true, name: null }, signIn: "/-/login" } })), /Account: Guest/);
  assert.equal(renderToStaticMarkup(createElement(Dock, { places: [] })), "");
});

test("a dock place can show a blobatar on its tile instead of an icon", () => {
  const dock = renderToStaticMarkup(createElement(Dock, { places: [{ key: "agents", label: "Agents", href: "/#/agents", blob: "agents" }] }));
  assert.match(dock, /class="dock-icon art"/);
  assert.match(dock, /class="dock-blob"[\s\S]*<svg/);
  assert.match(dock, />Agents</);
});

test("the sidebar names the hub and holds where you are", () => {
  const sidebar = renderToStaticMarkup(createElement(Sidebar, {
    hubName: "acme", sections: [{ key: "recent", title: "Recent", limit: 4, items: [{ key: "site", label: "site", href: "/site", icon: null }] }],
    open: false, onClose: nothing, rail: false, onRail: nothing,
  }));
  assert.match(sidebar, /acme home/);
  assert.match(sidebar, />site</);
  assert.doesNotMatch(sidebar, /spacehub|Switch space|>Settings<|Your profile/);
});

test("the account's menu: sign in or the team, then the hub's pages, then sign out", () => {
  const links = [{ key: "guide", label: "Guide", href: "/-/guide", icon: null }, { key: "settings", label: "Settings", href: "/#/settings", icon: null, active: true }];
  const account = (name: string | null) => renderToStaticMarkup(createElement(AccountMenu, { me: { checked: true, name }, signIn: "/-/login", links, onClose: nothing }));
  const guest = account(null);
  assert.ok(guest.indexOf(">Sign in<") < guest.indexOf(">Guide<"));
  assert.match(guest, /class="on"[^>]*aria-current="page"[^>]*>(?:<[^>]*>)*Settings/);
  const ada = account("ada");
  assert.ok(ada.indexOf(">The team<") < ada.indexOf(">Guide<"));
  assert.ok(ada.indexOf(">Settings<") < ada.indexOf(">Sign out<"));
  assert.doesNotMatch(ada, /Your profile|Builders|Local recovery/);
});

const hubMeta = (viewerRole: string) => ({
  level: "hub", name: "acme", description: "", join: "invite", projects: 2, bytes: 0, events: 0, github: "", viewerRole, here: [], activity: [], activityTotal: 0, allProjects: [],
  people: [{ name: "ada", role: "owner", githubLogin: "" }, { name: "bo", role: "member", githubLogin: "" }, { name: "cy", role: "", githubLogin: "" }],
  agents: [{ name: "euler", description: "Answers questions", member: true, running: [{ host: "mac-mini", since: "2026-12-01T00:00:00.000Z" }] }],
});
const entry = (name: string) => ({ name, path: name, kind: "directory", size: 0, modifiedAt: "2026-12-01T00:00:00.000Z" });
const view = (role = "member") => ({ snapshot: { directory: { path: "", name: "acme", entries: [entry("site"), entry("euler")] } }, meta: hubMeta(role) });
const home = (tab: string, role = "member", me: string | null = "bo") => renderToStaticMarkup(createElement(HomePage, { tab, view: view(role), me, signIn: "/-/login", seen: {} }));

test("the hub page is the team's: its name, its projects and its tabs", () => {
  const page = home("projects");
  assert.match(page, /<h1>acme<\/h1>/);
  for (const tab of ["Projects", "Team", "Agents", "Chat", "Activity"]) assert.match(page, new RegExp(`>${tab}<`));
  assert.match(page, />site</);
  assert.match(page, /href="\/site"/);
  assert.match(page, /New project/);
  assert.doesNotMatch(page, /Orgs|Builders|spacehub/);
});

test("the Team tab groups owners, members, agents and people not on the team yet", () => {
  const page = home("team");
  for (const group of ["Owners", "Members", "Agents", "Not on the team yet"]) assert.match(page, new RegExp(`>${group} <`));
  assert.ok(page.indexOf(">ada<") < page.indexOf(">bo<"));
  assert.ok(page.indexOf(">bo<") < page.indexOf(">euler<"));
  assert.ok(page.indexOf(">euler<") < page.indexOf(">cy<"));
});

test("the Agents tab lists every agent with where it runs; only owners add one", () => {
  const member = home("agents");
  assert.match(member, />euler</);
  assert.match(member, /mac-mini/);
  assert.doesNotMatch(member, /Add an agent/);
  assert.match(home("agents", "owner", "ada"), /Add an agent/);
});

test("Settings: owners change the hub and its GitHub link; everyone signed in manages runners", () => {
  const owner = renderToStaticMarkup(createElement(SettingsPage, { meta: hubMeta("owner"), signedIn: true }));
  assert.match(owner, /<h1>Settings<\/h1>/);
  assert.match(owner, /Who may join/);
  assert.match(owner, /action="\/-\/link"/);
  const member = renderToStaticMarkup(createElement(SettingsPage, { meta: hubMeta("member"), signedIn: true }));
  assert.doesNotMatch(member, /Who may join|\/-\/link/);
  assert.match(member, /Only owners/);
  assert.match(renderToStaticMarkup(createElement(SettingsPage, { meta: hubMeta(""), signedIn: false })), /Sign in to manage your runners/);
  assert.doesNotMatch(owner, /Sub-hubs|recovery/i);
});

test("the dock's folder icons change no layout: those folders do not become sections", () => {
  const { FOLDER_ICONS, SECTION_ICONS } = compiled.exports as unknown as Record<string, Map<string, unknown>>;
  for (const name of ["posts", "media", "videos", "sources", "hidden"]) {
    assert.ok(FOLDER_ICONS.has(name), name);
    assert.ok(!SECTION_ICONS.has(name), name);
  }
});
