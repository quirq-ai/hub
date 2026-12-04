// hub:// URLs and which token goes where (npm test).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { githubTokenTarget, hubUrl, parseHubUrl, serverOfHost } from '../src/url.ts';
import { loadConfig, saveToken } from '../src/config.ts';

test('quirq URLs name their hub; short ones mean the logged-in hub', () => {
  assert.deepEqual(parseHubUrl('hub://data.quirq.dev/notes'), { server: 'wss://data.quirq.dev', project: 'notes' });
  assert.deepEqual(parseHubUrl('hub://127.0.0.1:3197/b.git'), { server: 'ws://127.0.0.1:3197', project: 'b' });
  assert.deepEqual(parseHubUrl('hub:notes'), { project: 'notes' });
  for (const bad of ['hub://a', 'hub://h/a/b', 'spacehub://h/a', 'hub://bad host/a', 'https://github.com/a/b', 'hub://h/a@b'])
    assert.equal(parseHubUrl(bad), null, bad);
  assert.equal(hubUrl('wss://data.quirq.dev', 'notes'), 'hub://data.quirq.dev/notes');
});

test('only this machine gets plain ws://', () => {
  for (const host of ['localhost', 'localhost:3000', '127.0.0.1', '127.0.0.1:3197', '[::1]:3000'])
    assert.match(serverOfHost(host), /^ws:\/\//, host);
  for (const host of ['localhost.evil.com', '127.evil.com', '127.0.0.1.evil.com', 'data.quirq.dev', '[::1].evil.com'])
    assert.match(serverOfHost(host), /^wss:\/\//, host);
});

test('SPACEHUB_TOKEN goes only to the configured hub', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-cfg-'));
  process.env.SPACEHUB_HOME = home;
  process.env.SPACEHUB_SERVER = 'wss://data.quirq.dev';
  process.env.SPACEHUB_TOKEN = 'env-token';
  try {
    assert.equal(loadConfig().token, 'env-token');
    assert.equal(loadConfig('wss://data.quirq.dev').token, 'env-token');
    assert.equal(loadConfig('wss://evil.example').token, undefined);
    saveToken('wss://other.example', 'saved-other');
    assert.equal(loadConfig('wss://other.example').token, 'saved-other');
  } finally {
    delete process.env.SPACEHUB_TOKEN;
    delete process.env.SPACEHUB_SERVER;
    delete process.env.SPACEHUB_HOME;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('the GitHub token goes only over https, and to another hub only after a yes', () => {
  assert.equal(githubTokenTarget('https://data.quirq.dev/-/api/auth/github'), 'send');
  for (const here of ['http://127.0.0.1:3002/-/api/auth/github', 'http://localhost:3000/x', 'http://[::1]:3000/x'])
    assert.equal(githubTokenTarget(here), 'send', here);
  assert.equal(githubTokenTarget('https://hub.example.com/-/api/auth/github'), 'ask');
  assert.equal(githubTokenTarget('https://data.quirq.dev.evil.com/x'), 'ask');
  for (const bad of ['http://data.quirq.dev/x', 'http://hub.example.com/x', 'http://localhost.evil.com/x', 'http://127.0.0.1.evil.com/x', 'ftp://data.quirq.dev/x'])
    assert.throws(() => githubTokenTarget(bad), /only over https/, bad);
  assert.throws(() => githubTokenTarget('https://u:p@data.quirq.dev/x'), /login in it/);
});
