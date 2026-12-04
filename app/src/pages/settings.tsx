import { useState } from "react";
import { Github, Save, Settings } from "lucide-react";
import { saveHubSettings, type HubMeta } from "@/api";
import { PageHeader } from "./common";
import { RunnersSection } from "./runners";

/** The hub's settings: its name and who may join, and its GitHub link (owners), then your own runners. */
export function SettingsPage({ meta, signedIn }: { meta: HubMeta | undefined; signedIn: boolean }) {
  const owner = meta?.viewerRole === "owner";
  return <div className="page settings-page">
    <PageHeader leading={<span className="instance-mark"><Settings size={24} /></span>} title="Settings" subtitle={meta ? `Manage ${meta.name}.` : "Manage this hub."} />
    {meta && owner && <HubSettings meta={meta} />}
    {meta && owner && <GithubLink meta={meta} />}
    {meta && !owner && signedIn && <p className="quiet">Only owners change the hub's name and GitHub link{meta.viewerRole ? "" : "; ask one to add you to the team"}.</p>}
    {signedIn ? <RunnersSection /> : <p className="quiet">Sign in to manage your runners.</p>}
  </div>;
}

function HubSettings({ meta }: { meta: HubMeta }) {
  const [form, setForm] = useState({ name: meta.name, description: meta.description, join: meta.join || "invite" });
  const [state, setState] = useState<"idle" | "saving" | "saved">("idle");
  const [error, setError] = useState("");
  const save = async () => {
    setState("saving"); setError("");
    try { await saveHubSettings(form); setState("saved"); } catch (problem) { setError(problem instanceof Error ? problem.message : String(problem)); setState("idle"); }
  };
  const change = (key: keyof typeof form) => (event: { target: { value: string } }) => { setForm(current => ({ ...current, [key]: event.target.value })); setState("idle"); };
  return <section className="settings-section">
    <h2 className="section-title">The hub <span>Its name shows across the app; the team decides who joins.</span></h2>
    <form className="settings-form" onSubmit={event => { event.preventDefault(); void save(); }}>
      <label>Name<input value={form.name} onChange={change("name")} maxLength={60} required /></label>
      <label>Description<input value={form.description} onChange={change("description")} maxLength={200} placeholder="What the team works on" /></label>
      <label>Who may join<select value={form.join} onChange={change("join")}>
        <option value="invite">Owners add members</option>
        <option value="open">Everyone who signs in is a member</option>
      </select></label>
      <div className="settings-actions">
        <button className="button primary" type="submit" disabled={state === "saving"}><Save size={15} />{state === "saving" ? "Saving…" : "Save"}</button>
        {state === "saved" && <span className="quiet" role="status">Saved.</span>}
        {error && <span className="settings-error" role="alert">{error}</span>}
      </div>
    </form>
  </section>;
}

function GithubLink({ meta }: { meta: HubMeta }) {
  return <section className="settings-section">
    <h2 className="section-title">GitHub <span>Mirror a GitHub organization: every public repository becomes a project, kept in step every hour.</span></h2>
    {meta.github ? <form className="settings-form" method="post" action="/-/link">
      <p><Github size={14} /> Linked to <a href={meta.github} target="_blank" rel="noreferrer">{meta.github.replace(/^https:\/\/github\.com\//, "")}</a>.</p>
      <div className="settings-actions">
        <button className="button" type="submit" name="action" value="sync">Sync now</button>
        <button className="button ghost" type="submit" name="action" value="unlink">Unlink</button>
      </div>
    </form> : <form className="settings-form" method="post" action="/-/link">
      <label>GitHub organization or user<input name="source" placeholder="anthropics, or https://github.com/anthropics" spellCheck={false} autoCapitalize="off" required /></label>
      <div className="settings-actions"><button className="button primary" type="submit" name="action" value="link"><Github size={15} />Link</button></div>
    </form>}
  </section>;
}
