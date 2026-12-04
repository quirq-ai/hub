// Pieces for pages that show how to do something: command blocks, numbered
// steps, and the ways to sign in. One source for the guide (module) and the
// web service's sign-in and sign-up pages, so they never disagree. They are
// drawn with the app's classes (style.ts); /-/app/copy.js adds the copy button
// to every .command.
import { esc } from './style';

// The hub the CLI talks to when no --server is given.
export const DEFAULT_HOST = 'data.quirq.dev';

export const INSTALL_CLI = 'd="$(mktemp -d)" && git clone -q --depth 1 https://github.com/quirq-ai/hub "$d" && "$d/scripts/install-cli.sh"';
// The same on Windows, in PowerShell (scripts/install-cli.ps1).
export const INSTALL_CLI_WINDOWS = 'irm https://raw.githubusercontent.com/quirq-ai/hub/main/scripts/install-cli.ps1 | iex';

// One or more command lines, copied together.
export const cmd = (...lines: string[]) => `<div class="command"><code>${esc(lines.join('\n'))}</code></div>`;

// The install command block, then the Windows one under it.
export const installCmd = () =>
  `${cmd(INSTALL_CLI)}<p class="or">On Windows, in PowerShell:</p>${cmd(INSTALL_CLI_WINDOWS)}`;

// A numbered step, as a row: a title, what it does, and the commands to run.
export const step = (title: string, text: string, ...blocks: string[]) =>
  `<li class="step"><div class="step-main"><strong>${title}</strong>${text ? `<span>${text}</span>` : ''}${blocks.join('')}</div></li>`;
export const steps = (...items: string[]) => `<ol class="rows steps">${items.join('')}</ol>`;

export interface Hub {
  server: string; // ws:// or wss:// address
  host: string;
  accounts: string; // "open" or "github"
  github?: boolean; // this website signs in with GitHub (the hub's OAuth App)
}

// `hub auth login` for this hub: --server only when it is not the default.
export function loginCommand(hub: Hub) {
  const server = hub.host === DEFAULT_HOST ? '' : ` --server ${hub.server}`;
  return hub.accounts === 'github' ? `hub auth login${server}` : `hub auth login${server} --name <name>`;
}

// One click on this website: with GitHub (githubsignin.ts in the web service,
// shown while the hub has its OAuth App). Your name is your GitHub login.
export function signInButtons(hub: Hub, verb: 'Sign in' | 'Sign up', next: string, or = 'Or from the terminal') {
  if (!hub.github) return '';
  const query = next && next !== '/' ? `?next=${encodeURIComponent(next)}` : '';
  return `<div class="xo-signin"><a class="btn primary" href="${esc(`/-/login/github${query}`)}">${verb} with GitHub</a><span>Your name here is your GitHub login.</span></div><h2 class="section-title or-terminal">${esc(or)}</h2>`;
}

// Every way to sign in to this hub. forWebsite adds the last step: print the
// token to paste into this site's sign-in form.
export function signInWays(hub: Hub, forWebsite: boolean) {
  const token = forWebsite ? [step('Print your token', 'Paste it below.', cmd('hub auth token'))] : [];
  const cli =
    hub.accounts === 'github'
      ? `<section class="way"><h2 class="section-title">With GitHub <span>Your name here is your GitHub login.</span></h2>
${steps(
  step("Install the hub's CLI", 'Needs git and Node 22 or newer.', installCmd()),
  step('Log in', 'If it asks you to log in to GitHub first, run <code>gh auth login</code> and try again.', cmd(loginCommand(hub))),
  ...token
)}</section>`
      : `<section class="way"><h2 class="section-title">With a name <span>Pick a name once; the CLI keeps your token.</span></h2>
${steps(
  step("Install the hub's CLI", 'Needs git and Node 22 or newer.', installCmd()),
  step('Log in', 'The first time, it registers the name. You can also <a href="/-/signup">register here</a>.', cmd(loginCommand(hub))),
  ...token
)}</section>`;
  return `<div class="ways">${cli}</div>`;
}
