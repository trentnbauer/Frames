import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { covers, failedSignIn, REPORT_AFTER, target } from './crowdsec.js';
import { cleanup, makeEnv, type Env } from './testutil.js';

/** CrowdSec, against a stand-in for its Local API that keeps decisions the way the real one answers them. */
const KEY = ['bouncer', 'key'].join('-'), PASS = ['machine', 'pw'].join('-'), JWT = ['signed', 'token'].join('.');
type D = { id: number; origin: string; type: string; scope: string; value: string; duration: string; scenario: string };
let env: Env, srv: http.Server, url: string, decisions: D[] = [], alerts: any[] = [], down = false, nextId = 1;
const call = async (method: string, path: string, payload?: unknown, remoteAddress = '127.0.0.1') => {
  const r = await env.app.inject({ method: method as any, url: path, payload: payload as any, remoteAddress });
  return { status: r.statusCode, body: String(r.headers['content-type'] ?? '').includes('json') ? r.json() : r.body };
};
const waitFor = async (ok: () => boolean) => { for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 10)); };

beforeAll(async () => {
  srv = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => (b += c));
    req.on('end', () => {
      const u = new URL(req.url!, 'http://x'), send = (code: number, v: unknown) => { res.statusCode = code; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(v)); };
      if (down) return send(503, { message: 'down' });
      const bouncer = req.headers['x-api-key'] === KEY, machine = req.headers.authorization === `Bearer ${JWT}`;
      if (req.method === 'GET' && u.pathname === '/v1/decisions') {
        if (!bouncer) return send(403, { message: 'access forbidden' });
        const ip = u.searchParams.get('ip'), hit = ip ? decisions.filter((d) => d.value === ip) : decisions;
        return send(200, hit.length ? hit : null); // the real Local API answers null, not [], when there is nothing
      }
      if (req.method === 'POST' && u.pathname === '/v1/watchers/login') {
        const j = JSON.parse(b);
        return j.machine_id === 'frames' && j.password === PASS ? send(200, { code: 200, expire: new Date(Date.now() + 3600_000).toISOString(), token: JWT }) : send(401, { code: 401, message: 'incorrect Username or Password' });
      }
      if (!machine) return send(401, { message: 'token required' });
      if (req.method === 'POST' && u.pathname === '/v1/alerts') {
        for (const a of JSON.parse(b)) { alerts.push(a); for (const d of a.decisions) decisions.push({ id: nextId++, ...d }); }
        return send(201, [String(alerts.length)]);
      }
      const del = /^\/v1\/decisions\/(\d+)$/.exec(u.pathname);
      if (req.method === 'DELETE' && del) { decisions = decisions.filter((d) => d.id !== Number(del[1])); return send(200, { nbDeleted: '1' }); }
      send(404, { message: 'not found' });
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  env = makeEnv();
});
afterAll(() => { env.app.close(); srv.close(); cleanup(env); });
beforeEach(() => { down = false; });
const sys = () => (env.app as any).frames.sys;

describe('addresses', () => {
  it('reads addresses and ranges, and knows which cover an address', () => {
    expect(target(' 203.0.113.9 ')).toEqual({ scope: 'Ip', value: '203.0.113.9' });
    expect(target('203.0.113.0/24')).toEqual({ scope: 'Range', value: '203.0.113.0/24' });
    expect(target('2001:db8::/32')).toEqual({ scope: 'Range', value: '2001:db8::/32' });
    for (const bad of ['', 'example.com', '1.2.3.4/33', '1.2.3.4/x', '1.2.3.4/8/8', 7, null]) expect(target(bad)).toBeNull();
    expect(covers(target('203.0.113.0/24')!, '::ffff:203.0.113.7')).toBe(true);
    expect(covers(target('203.0.113.0/24')!, '203.0.114.7')).toBe(false);
    expect(covers(target('203.0.113.9')!, '203.0.113.9')).toBe(true);
  });
});

describe('settings', () => {
  it('start off, never give the keys back, and cannot be switched on without an address and a bouncer key', async () => {
    expect((await call('GET', '/api/admin/crowdsec')).body).toMatchObject({ enabled: false, hasKey: false, hasMachinePassword: false, failure: 'pass', report: true });
    expect((await call('PUT', '/api/admin/crowdsec', { enabled: true })).status).toBe(400);
    expect((await call('PUT', '/api/admin/crowdsec', { lapiUrl: 'crowdsec:8080' })).status).toBe(400);
    expect((await call('PUT', '/api/admin/crowdsec', { lapiUrl: 'http://crowdsec:8080/v1' })).status).toBe(400);
    expect((await call('PUT', '/api/admin/crowdsec', { failure: 'maybe' })).status).toBe(400);
    const r = await call('PUT', '/api/admin/crowdsec', { enabled: true, lapiUrl: `${url}/`, key: KEY, machineId: 'frames', machinePassword: PASS });
    expect(r.body).toMatchObject({ enabled: true, lapiUrl: url, machineId: 'frames', hasKey: true, hasMachinePassword: true });
    expect(JSON.stringify(r.body)).not.toContain(KEY);
    expect(JSON.stringify(r.body)).not.toContain(PASS);
  });
  it('test both credentials and say which one is wrong', async () => {
    expect((await call('POST', '/api/admin/crowdsec/test')).body).toEqual({ bouncer: '', machine: '' });
    await call('PUT', '/api/admin/crowdsec', { key: 'wrong' });
    expect((await call('POST', '/api/admin/crowdsec/test')).body.bouncer).toMatch(/bouncer key/);
    await call('PUT', '/api/admin/crowdsec', { key: KEY });
  });
});

describe('blocking', () => {
  it('adds a ban from Settings, blocks that address, lists it, and lifts it', async () => {
    expect((await call('GET', '/api/health', undefined, '198.51.100.4')).status).toBe(200);
    expect((await call('POST', '/api/admin/crowdsec/decisions', { value: '198.51.100.4', duration: '4h', reason: 'testing' })).body).toEqual({ ok: true });
    expect(alerts.at(-1).decisions[0]).toMatchObject({ value: '198.51.100.4', scope: 'Ip', type: 'ban', duration: '4h', scenario: 'testing' });
    expect((await call('GET', '/api/me', undefined, '198.51.100.4')).status).toBe(403);
    expect((await call('GET', '/api/health', undefined, '198.51.100.4')).status).toBe(200); // the container's probe still works
    expect((await call('GET', '/api/me', undefined, '198.51.100.5')).status).toBe(200);
    const list = (await call('GET', '/api/admin/crowdsec/decisions')).body;
    const d = list.items.find((x: D) => x.value === '198.51.100.4');
    expect(d).toMatchObject({ type: 'ban', origin: 'cscli' });
    expect((await call('DELETE', `/api/admin/crowdsec/decisions/${d.id}`)).body).toEqual({ ok: true });
    expect((await call('GET', '/api/me', undefined, '198.51.100.4')).status).toBe(200);
  });
  it('does not let an administrator block their own address', async () => {
    const r = await call('POST', '/api/admin/crowdsec/decisions', { value: '127.0.0.0/8', duration: '1h' });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/block you/);
    expect((await call('POST', '/api/admin/crowdsec/decisions', { value: 'nope', duration: '1h' })).status).toBe(400);
    expect((await call('POST', '/api/admin/crowdsec/decisions', { value: '192.0.2.1', duration: '9y' })).status).toBe(400);
  });
  it('leaves community blocklists out of the list, only counting them', async () => {
    decisions.push({ id: nextId++, origin: 'CAPI', type: 'ban', scope: 'Ip', value: '192.0.2.77', duration: '100h', scenario: 'crowdsecurity/ssh-bf' });
    const list = (await call('GET', '/api/admin/crowdsec/decisions')).body;
    expect(list.community).toBe(1);
    expect(list.items.some((x: D) => x.value === '192.0.2.77')).toBe(false);
    decisions = decisions.filter((x) => x.origin !== 'CAPI');
  });
  it('lets people through when CrowdSec is down, unless told to block', async () => {
    down = true;
    expect((await call('GET', '/api/me', undefined, '198.51.100.20')).status).toBe(200);
    await call('PUT', '/api/admin/crowdsec', { failure: 'ban' });
    expect((await call('GET', '/api/me', undefined, '198.51.100.21')).status).toBe(403);
    expect((await call('GET', '/api/me', undefined, '192.168.1.5')).status).toBe(200); // the local network can still get in to fix it
    expect((await call('GET', '/api/admin/crowdsec/decisions')).status).toBe(400);
    process.env.CROWDSEC_DISABLE = 'true'; // the way back in
    try { expect((await call('GET', '/api/me', undefined, '198.51.100.21')).status).toBe(200); } finally { delete process.env.CROWDSEC_DISABLE; }
    await call('PUT', '/api/admin/crowdsec', { failure: 'pass' });
  });
});

describe('failed sign-ins', () => {
  it(`ban an address in CrowdSec after ${REPORT_AFTER} of them, but never one on this network`, async () => {
    const before = alerts.length;
    for (let i = 0; i < REPORT_AFTER - 1; i++) failedSignIn(sys(), '203.0.113.50');
    for (let i = 0; i < REPORT_AFTER * 2; i++) failedSignIn(sys(), '192.168.1.10');
    await new Promise((r) => setTimeout(r, 50));
    expect(alerts.length).toBe(before);
    failedSignIn(sys(), '::ffff:203.0.113.50');
    await waitFor(() => alerts.length > before);
    expect(alerts.length).toBe(before + 1);
    expect(alerts.at(-1).decisions[0]).toMatchObject({ value: '203.0.113.50', scenario: 'frames/failed-sign-in', duration: '4h' });
  });
  it('are counted from wrong share-link PINs', async () => {
    const c = (await call('POST', '/api/collections', { name: 'Locked' })).body;
    const { token, pin } = (await call('POST', '/api/shares', { kind: 'collection', id: c.id, pin: true })).body;
    const wrong = pin === '1111' ? '2222' : '1111', before = alerts.length;
    for (let i = 0; i < REPORT_AFTER; i++) await call('POST', `/api/s/${token}/pin`, { pin: wrong }, '203.0.113.61');
    await waitFor(() => alerts.length > before);
    expect(alerts.at(-1).decisions[0]).toMatchObject({ value: '203.0.113.61', scenario: 'frames/failed-sign-in' });
  });
  it('are not reported when reporting is off', async () => {
    await call('PUT', '/api/admin/crowdsec', { report: false });
    const before = alerts.length;
    for (let i = 0; i < REPORT_AFTER; i++) failedSignIn(sys(), '203.0.113.70');
    await new Promise((r) => setTimeout(r, 50));
    expect(alerts.length).toBe(before);
    await call('PUT', '/api/admin/crowdsec', { report: true });
  });
});
