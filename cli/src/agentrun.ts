// hub agent run: an agent at work. One folder holds every project of the hub,
// its home (the project with its name) among them, kept current by autosync
// and pushing as the agent:
//
//   <dir>/<agent>/...     its home: instructions, memory, skills
//   <dir>/<project>/...   every other project
//
// The connection shows the agent as running ("agent" presence, with the
// host). Projects made while it runs are cloned and followed too. Another
// machine starts this with the agent's token in SPACEHUB_TOKEN.
import fs from 'node:fs';
import path from 'node:path';
import { connectTo, errorMessage, listProjects } from './conn';
import { cloneProject, findManifest, HubSync, writeManifest } from './hubsync';

const HEARTBEAT_MS = 60_000;

export interface AgentRunOptions {
  server: string;
  db: string;
  token: string; // the agent's
  agent: string;
  dir: string;
  intervalMs: number;
  host: string;
  log: (line: string) => void;
}

export class AgentRun {
  private o: AgentRunOptions;
  private env: Record<string, string>;

  constructor(options: AgentRunOptions) {
    this.o = options;
    // git (and git-remote-quirq) push as the agent, whatever else is set up.
    this.env = { SPACEHUB_TOKEN: options.token, SPACEHUB_SERVER: options.server, SPACEHUB_DB: options.db, SPACEHUB_HOME: path.join(options.dir, '.hub', 'home') };
  }

  async run() {
    const { dir } = this.o;
    fs.mkdirSync(dir, { recursive: true });
    const { conn } = await connectTo(this.o.server, this.o.db, this.o.token, { reconnect: true });
    let found = findManifest(dir);
    if (!found || found.dir !== dir) {
      const manifest = { hub: this.o.server, projects: [] as string[] };
      for (const p of await listProjects(conn)) {
        if (!fs.existsSync(path.join(dir, p.name))) await cloneProject(this.o.server, p.name, path.join(dir, p.name), p.defaultBranch, this.env);
        manifest.projects.push(p.name);
      }
      writeManifest(dir, manifest);
      found = { dir, manifest };
    }
    const sync = new HubSync({
      conn,
      dir,
      manifest: found.manifest,
      server: this.o.server,
      mode: 'auto',
      intervalMs: this.o.intervalMs,
      agent: this.o.agent,
      restart: `hub agent run ${this.o.agent}`,
      log: this.o.log,
      env: this.env,
      author: this.o.agent,
    });
    const beat = () => conn.reducers.watchHub({ mode: 'agent', host: this.o.host }).catch(err => this.o.log(`could not show presence: ${errorMessage(err)}`));
    await beat();
    const timer = setInterval(beat, HEARTBEAT_MS);
    this.o.log(`following ${found.manifest.projects.length} projects`);
    const stop = () => void sync.stop();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    const paused = await sync.run();
    if (paused) this.o.log('every project is paused; resolve them and restart');
    clearInterval(timer);
    conn.disconnect();
  }
}
