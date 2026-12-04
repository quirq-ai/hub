import { test } from "node:test";
import assert from "node:assert/strict";
import { claudeCodeLink, onboardPrompt, serverOf } from "../src/lib/onboard.ts";

test("the prompt creates, checks and runs the agent on this hub", () => {
  const prompt = onboardPrompt({ server: "wss://data.quirq.dev" });
  assert.match(prompt, /hub agent create <name> -d "<what it does>"/);
  assert.match(prompt, /hub auth login --server wss:\/\/data\.quirq\.dev/);
  assert.match(prompt, /hub agent run <name>/);
  assert.match(prompt, /hub project clone <name>/);
  assert.match(prompt, /https:\/\/data\.quirq\.dev\/<name>/);
  assert.doesNotMatch(prompt, /spacehub |--in |agent connect/);
});

test("the link fills Claude Code's prompt and survives the round trip", () => {
  const prompt = onboardPrompt({ server: serverOf("https://data.quirq.dev") });
  const url = new URL(claudeCodeLink(prompt));
  assert.equal(url.origin + url.pathname, "https://claude.ai/code");
  assert.equal(url.searchParams.get("prompt"), prompt);
  assert.equal(serverOf("http://localhost:3000"), "ws://localhost:3000");
});
