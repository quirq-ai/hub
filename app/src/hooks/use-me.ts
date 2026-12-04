import { useEffect, useState } from "react";

/** Who is signed in (checked by the web service). */
export function useMe() {
  const [me, setMe] = useState<{ name: string | null }>();
  useEffect(() => {
    void fetch("/-/api/me", { cache: "no-store" }).then(response => (response.ok ? response.json() : { name: null })).then(setMe).catch(() => setMe({ name: null }));
  }, []);
  return { checked: !!me, name: me?.name ?? null };
}

const RECENT = "hub:recent:v1";

/** Projects opened recently in this browser, newest first. */
export function recentProjects(): string[] {
  try { const value = JSON.parse(localStorage.getItem(RECENT) || "[]"); return Array.isArray(value) ? value.filter(item => typeof item === "string").slice(0, 6) : []; } catch { return []; }
}

export function rememberProject(name: string) {
  try { localStorage.setItem(RECENT, JSON.stringify([name, ...recentProjects().filter(item => item !== name)].slice(0, 6))); } catch { /* Storage may be blocked. */ }
}
