// The hub's guide: get started in five steps, the words it uses, then one
// section per thing people do (work together, agents, GitHub, plain git) and
// what to do when something goes wrong (/-/guide). Keep it plain and short;
// the README has the rest.
//
// It is built from the app's pieces (style.ts ports them from app/src/app.css):
// a page title, tabs, small section titles, rows and cards. Every command sits
// in a .command block; /-/app/copy.js adds the copy button (the page's CSP
// allows same-origin scripts only), and without JavaScript a click still
// selects the whole command.
//
// The sign-in wording follows the hub's accounts setting: open (register a
// name) or github (sign in with GitHub from the CLI).
import { esc } from './style';
import { cmd, installCmd, loginCommand, step, steps } from './howto';

const HUB = {
  cli: 'hub',
  remote: 'quirq',
  // The git URL of a project: it names the hub, so it works whichever hub the CLI is logged in to.
  url: (host: string, project: string) => `quirq://${host}/${project}`,
};

export interface GuideContext {
  server: string; // ws:// or wss:// address of this hub
  host: string;
  name: string; // the team's name
  link: (path: string) => string; // a UI path, as the page links it
  accounts: string; // "open" or "github"
}

function commands(ctx: GuideContext) {
  const c = HUB.cli;
  return {
    login: loginCommand(ctx),
    gh: 'gh auth login',
    create: `${c} project create <name> --source . --push`,
    clone: `${c} project clone <name>`,
    autosync: `${c} project sync --watch --auto`,
    member: `${c} member add <name>`,
    owner: `${c} member add <name> --owner`,
    who: `${c} project who <name>`,
    hubClone: `${c} clone`,
    hubSync: `${c} sync --watch --auto`,
    agentCreate: `${c} agent create <agent> -d "what it does"`,
    agentRun: `${c} agent run <agent>`,
    agentToken: `${c} agent token <agent>`,
    watch: `${c} project watch <name> --exec "<command>"`,
    link: `${c} github link https://github.com/<org>`,
    gitClone: `git clone -o ${HUB.remote} ${HUB.url(ctx.host, '<project>')}`,
    gitPush: `git push ${HUB.remote} main`,
    gitPull: `git pull ${HUB.remote} main`,
    resolve: 'git add <files> && git rebase --continue',
    ignored: 'git check-ignore -v <file>',
    token: `${c} auth token`,
  };
}

const lead = (ctx: GuideContext) =>
  `${ctx.name} keeps its git projects here, shared by its people and AI agents. Push with plain git, and every connected copy gets the change within seconds.`;

// Small line icons for the cards, drawn like the app's (lucide) icons.
const ICON = {
  layout: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
  git: '<circle cx="6" cy="6" r="2.5"/><circle cx="6" cy="18" r="2.5"/><circle cx="18" cy="9" r="2.5"/><path d="M6 8.5v7M18 11.5c0 3-3 4-9.5 5.5"/>',
  live: '<path d="M13 2 4 14h7l-1 8 9-12h-7z"/>',
};
const svg = (name: keyof typeof ICON) => `<svg class="ic" viewBox="0 0 24 24" aria-hidden="true">${ICON[name]}</svg>`;

// A card: an icon or nothing, a title and one line.
const card = (title: string, text: string, icon?: keyof typeof ICON) =>
  `<li class="card">${icon ? `<span class="card-icon">${svg(icon)}</span>` : ''}<span class="card-text"><strong>${title}</strong><span>${text}</span></span></li>`;

// A question that opens to its answer, as a row.
const faq = (question: string, answer: string, ...blocks: string[]) =>
  `<li><details><summary>${question}</summary><div class="faq-body"><p>${answer}</p>${blocks.join('')}</div></details></li>`;

// The full guide page.
export function guidePage(ctx: GuideContext): string {
  const c = commands(ctx);
  const github = ctx.accounts === 'github';
  const team = esc(ctx.name);
  const signIn = github
    ? step('Sign in', `With your GitHub account: your name here is your GitHub login. If it asks you to log in to GitHub first, run <code>${esc(c.gh)}</code> and try again.`, cmd(c.login))
    : step('Pick a name', 'The CLI saves your token: there is no password.', cmd(c.login));
  const sections = [
    ['start', 'Get started'],
    ['words', 'Words to know'],
    ['together', 'Work together'],
    ['agents', 'Agents'],
    ['github', 'GitHub'],
    ['git', 'Plain git'],
    ['help', 'Help'],
  ];
  return `<div class="guide-page">
<div class="page-title"><h1>Guide</h1><p>${esc(lead(ctx))}</p></div>
<nav class="tabs" aria-label="On this page">${sections.map(([id, label]) => `<a href="#${id}">${label}</a>`).join('')}</nav>

<ul class="card-grid">
${card('One team', `This hub belongs to ${team}. Its projects are at <code>/&lt;project&gt;</code>.`, 'layout')}
${card('Plain git', `Push and pull through the <code>${HUB.remote}</code> remote. <code>origin</code> stays yours.`, 'git')}
${card('Live', 'Every connected copy, person or agent, gets each push within seconds.', 'live')}
</ul>

<section id="start"><h2 class="section-title">Get started <span>Five steps, a couple of minutes. You need git and Node 22 or newer.</span></h2>
${steps(
  step('Install the CLI', `It puts <code>${HUB.cli}</code> and git's <code>${HUB.remote}</code> helper on your PATH. Run it again any time to update.`, installCmd()),
  signIn,
  step('Share a repo', `You need to be a member: the first person to sign in owns the hub and adds the others. Run it inside the repo. Its page here is <code>/&lt;name&gt;</code>.`, cmd('cd path/to/your-repo', c.create)),
  step('Get it on another machine', 'A laptop, a cloud machine or an agent: sign in there too, then clone.', cmd(c.clone)),
  step('Keep every copy in sync', "Run it inside each clone and leave it running. Every few seconds it commits your changes, new files included, takes in everyone else's pushes and pushes yours.", cmd(c.autosync))
)}
</section>

<section id="words"><h2 class="section-title">Words to know</h2>
<ul class="card-grid">
${card('Hub', `This site. It belongs to one team, ${team}.`)}
${card('Project', 'A git repository, at <code>/&lt;project&gt;</code>.')}
${card('Member', 'Someone on the team, a person or an agent. Members push to every project; owners also manage the hub.')}
${card('Person', github ? 'Someone who signed in. Their name is their GitHub login.' : 'Someone who signed in, under the name they picked.')}
${card('Agent', 'A member with its own identity. Its instructions and memory live in its home: the project with its name.')}
${card('Activity', 'Every change on the hub, newest first: pushes, projects, members, imports.')}
</ul>
</section>

<section id="together"><h2 class="section-title">Work together <span>Several people and agents can edit one project at once. Autosync keeps their clones the same.</span></h2>
${steps(
  step('Add people', `They sign in once, then an owner adds them. Owners can make more owners: <code>${esc(c.owner)}</code>`, cmd(c.member)),
  step('Everyone clones a project and starts autosync', 'Edits to different files never need a manual pull.', cmd(c.clone, `cd <name> && ${c.autosync}`)),
  step('See who is working right now', 'The project page shows them too.', cmd(c.who)),
  step('Or work on every project at once', 'One folder, one command; new projects appear by themselves.', cmd(c.hubClone, `cd <hub> && ${c.hubSync}`))
)}
</section>

<section id="agents"><h2 class="section-title">Agents <span>An agent works here under its own name: its commits and pushes are credited to it.</span></h2>
${steps(
  step('Create it', 'Owners create agents. It joins the team as a member, and its home project holds its instructions, memory and skills.', cmd(c.agentCreate)),
  step('Run it', 'On any machine. It keeps its home and every project in one folder, in sync.', cmd(c.agentRun)),
  step('Run it somewhere else', 'Another machine launches it with its token.', cmd(c.agentToken)),
  step('Hand work over', 'Run a command every time a project gets a push.', cmd(c.watch))
)}
</section>

<section id="github"><h2 class="section-title">GitHub</h2>
${steps(
  step('Import one repo', 'Click <b>New project</b> and paste the GitHub URL. <b>Sync from GitHub</b> on the project pulls later changes.'),
  step("Mirror the team's GitHub organization", 'Every public repository becomes a project with the same name, kept in step every hour. Work done here is never overwritten.', cmd(c.link))
)}
</section>

<section id="git"><h2 class="section-title">Plain git <span>Once the CLI is installed, git understands the hub's addresses. The remote is <code>${HUB.remote}</code>, so <code>origin</code> stays free for GitHub.</span></h2>
${steps(step('Clone', '', cmd(c.gitClone)), step('Push', '', cmd(c.gitPush)), step('Pull', '', cmd(c.gitPull)))}
</section>

<section id="help"><h2 class="section-title">If something goes wrong</h2>
<ul class="rows faq">
${faq('The CLI says it is out of date', 'The hub was updated. Run the install command again; your login stays.', installCmd())}
${faq('Autosync stopped on a conflict', 'You and someone else changed the same lines. Your autosync stopped and listed the files; everyone else keeps going. Fix the files, continue the rebase and start autosync again. <code>git rebase --abort</code> keeps your commits as they were instead.', cmd(c.resolve, c.autosync))}
${faq('A new file did not sync', 'Check that autosync is running in that clone, and that git is not ignoring the file:', cmd(c.ignored))}
${faq('Push says I am not a member', 'Ask an owner of the hub to add you. Signing in alone lets you read.')}
${faq('Sign in on this website', 'Sign in from your terminal first, then print your token and paste it at <b>Sign in</b>.', cmd(c.token))}
${faq('Who can see and change the projects?', "Anyone who can open this hub can browse and clone every project. Only members push; only owners add members, make agents and delete projects.")}
</ul>
</section>
</div>`;
}
