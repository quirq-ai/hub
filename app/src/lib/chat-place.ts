import type { Place } from "@/api";

/**
 * Where a place's one chat lives (module/src/index.ts chatOf agrees): a
 * project's in Chat/chat.json, the hub's at the root of the project "chat"
 * (and so does that project's own).
 */
export function chatPlace(place: Place): { place: Place; path: string } {
  const project = place.project || "chat";
  return { place: { project }, path: project === "chat" ? "chat.json" : "Chat/chat.json" };
}
