// A visitor who is not signed in lands on the hub's front project (npm test).
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { forgetVisitorLanding, visitorHome, visitorLanding } from '../src/visitor.ts';

// The module's API: the project "front" is on the hub, nothing else.
async function module() {
  const asked: string[] = [];
  const server = http.createServer((req, res) => {
    asked.push(req.url!);
    const q = new URL(req.url!, 'http://x').searchParams;
    res.writeHead(q.get('project') === 'front' ? 200 : 404).end('{}');
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  return { server, asked, deps: { internalHttp: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, db: 'spacehub' } };
}
const visitor = (cookie?: string) => ({ headers: cookie === undefined ? {} : { cookie } }) as http.IncomingMessage;

const ENV = { SPACEHUB_VISITOR_HOME: 'front' };

beforeEach(() => forgetVisitorLanding());

test('the front project is the one SPACEHUB_VISITOR_HOME names; unset or off, there is none', () => {
  assert.equal(visitorHome({}), null);
  assert.equal(visitorHome({ SPACEHUB_VISITOR_HOME: 'front' }), 'front');
  assert.equal(visitorHome({ SPACEHUB_VISITOR_HOME: 'off' }), null);
  assert.equal(visitorHome({ SPACEHUB_VISITOR_HOME: '//evil.example' }), null);
  assert.equal(visitorHome({ SPACEHUB_VISITOR_HOME: 'a/b' }), null);
  assert.equal(visitorHome({ SPACEHUB_VISITOR_HOME: '..' }), null, 'never back to / itself');
});

test('a visitor lands there; a signed-in person stays home', async () => {
  const m = await module();
  assert.equal(await visitorLanding(m.deps, visitor(), ENV), '/front');
  assert.equal(await visitorLanding(m.deps, visitor('theme=dark'), ENV), '/front');
  assert.equal(await visitorLanding(m.deps, visitor('theme=dark; spacehub_session=tok'), ENV), null);
  // A signed-out browser's emptied cookie is no session.
  assert.equal(await visitorLanding(m.deps, visitor('spacehub_session='), ENV), '/front');
  assert.equal(m.asked.length, 1, 'asked once a minute');
  m.server.close();
});

test('a hub without the place, or one that does not answer, shows its home page', async () => {
  const m = await module();
  assert.equal(await visitorLanding(m.deps, visitor(), { SPACEHUB_VISITOR_HOME: 'site' }), null);
  forgetVisitorLanding();
  assert.equal(await visitorLanding(m.deps, visitor(), { SPACEHUB_VISITOR_HOME: 'off' }), null);
  m.server.close();
  forgetVisitorLanding();
  assert.equal(await visitorLanding(m.deps, visitor(), ENV), null);
});
