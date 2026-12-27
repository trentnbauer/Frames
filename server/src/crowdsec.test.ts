import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { accessLine, covers, failedSignIn, refresh, report, REPORT_AFTER, SIGNALS, target } from './crowdsec.js';
import { listItem, LIST_NAME, loadEdge, RULE_NAME, syncEdge } from './crowdsecEdge.js';
import { setSecret } from './ai.js';
import { setSetting } from './db.js';
import { cleanup, makeEnv, type Env } from './testutil.js';

/** CrowdSec, against a stand-in for its Local API that keeps decisions the way the real one answers them. */
const KEY = ['bouncer', 'key'].join('-'), PASS = ['machine', 'pw'].join('-'), JWT = ['signed', 'token'].join('.');
type D = { id: number; origin: string; type: string; scope: string; value: string; duration: string; scenario: string };
let env: Env, srv: http.Server, url: string, decisions: D[] = [], alerts: any[] = [], down = false, nextId = 1;
// What the stream has handed out, so the next read gets only the changes; and what the AppSec and Cloudflare stand-ins were sent.
let streamed = new Map<number, D>(), appsecSeen: Record<string, string>[] = [];
const cf = { lists: [] as { id: string; name: string }[], items: [] as { ip: string }[], puts: 0, rules: null as null | { id: string; rules: any[] }, ruleAdds: 0 };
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
      if (u.pathname === '/siteverify') return send(200, { success: new URLSearchParams(b).get('response') === 'good' });
      if (u.pathname.startsWith('/cf/')) {
        const ok = (result: unknown) => send(200, { success: true, errors: [], result });
        const p = u.pathname.slice(3);
        if (req.method === 'GET' && /^\/accounts\/\w+\/rules\/lists$/.test(p)) return ok(cf.lists);
        if (req.method === 'POST' && /^\/accounts\/\w+\/rules\/lists$/.test(p)) { const l = { id: 'list1', name: JSON.parse(b).name }; cf.lists.push(l); return ok(l); }
        if (req.method === 'PUT' && /\/rules\/lists\/list1\/items$/.test(p)) { cf.items = JSON.parse(b); cf.puts++; return ok({ operation_id: `op${cf.puts}` }); }
        if (req.method === 'GET' && /\/rules\/lists\/bulk_operations\/op\d+$/.test(p)) return ok({ status: 'completed' });
        if (/^\/zones\/z1\/rulesets\/phases\/http_request_firewall_custom\/entrypoint$/.test(p)) {
          if (req.method === 'GET') return cf.rules ? ok(cf.rules) : send(404, { success: false, errors: [{ message: 'not found' }] });
          cf.rules = { id: 'rs1', rules: JSON.parse(b).rules }; cf.ruleAdds++; return ok(cf.rules);
        }
        if (req.method === 'POST' && p === '/zones/z1/rulesets/rs1/rules') { cf.rules!.rules.push(JSON.parse(b)); cf.ruleAdds++; return ok(cf.rules); }
        return send(404, { success: false, errors: [{ message: `no ${req.method} ${p}` }] });
      }
      if (u.pathname === '/appsec') {
        appsecSeen.push(Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, String(v)])));
        if (req.headers['x-crowdsec-appsec-api-key'] !== KEY) return send(401, { message: 'bad key' });
        const uri = String(req.headers['x-crowdsec-appsec-uri']);
        return uri.includes('evil') ? send(403, { action: 'ban', http_status: 403 }) : uri.includes('sus') || b.includes('sus') ? send(403, { action: 'captcha', http_status: 403 }) : send(200, { action: 'allow' });
      }
      if (req.method === 'GET' && u.pathname === '/v1/decisions/stream') {
        if (!bouncer) return send(403, { message: 'access forbidden' });
        const startup = u.searchParams.get('startup') === 'true';
        const fresh = decisions.filter((d) => startup || !streamed.has(d.id)), gone = startup ? [] : [...streamed.values()].filter((d) => !decisions.some((x) => x.id === d.id));
        streamed = new Map(decisions.map((d) => [d.id, d]));
        // Unless told dedup=false, the real one names only one of the removed decisions for an address.
        const told = u.searchParams.get('dedup') === 'false' ? gone : [...new Map([...gone].reverse().map((d) => [d.value, d])).values()];
        return send(200, { new: fresh.length ? fresh : null, deleted: told.length ? told : null }); // the real Local API answers null for an empty list
      }
      if (req.method === 'GET' && u.pathname === '/v1/decisions') {
        if (!bouncer) return send(403, { message: 'access forbidden' });
        const ip = u.searchParams.get('ip'), hit = ip ? decisions.filter((d) => d.value === ip) : decisions;
        return send(200, hit.length ? hit : null); // the real Local API answers null, not [], when there is nothing
      }
      if (req.method === 'POST' && u.pathname === '/v1/watchers/login') {
        const j = JSON.parse(b);
        // The real CrowdSec 1.8 answers 401 to a User-Agent that is not name/version, such as Node's bare "node".
        return j.machine_id === 'frames' && j.password === PASS && /^[\w.-]+\/\S+/.test(String(req.headers['user-agent'] ?? '')) ? send(200, { code: 200, expire: new Date(Date.now() + 3600_000).toISOString(), token: JWT }) : send(401, { code: 401, message: 'incorrect Username or Password' });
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
  env = makeEnv({ turnstileUrl: `${url}/siteverify`, cloudflareApi: `${url}/cf` });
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
  it('lets an address back in when both of its bans are removed somewhere else', async () => {
    const ip = '198.51.100.77';
    for (const reason of ['first', 'second']) await call('POST', '/api/admin/crowdsec/decisions', { value: ip, duration: '4h', reason });
    expect((await call('GET', '/api/me', undefined, ip)).status).toBe(403);
    decisions = decisions.filter((d) => d.value !== ip); // as cscli or another web page would
    await refresh(sys());
    expect((await call('GET', '/api/me', undefined, ip)).status).toBe(200);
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
    await refresh(sys());
    expect((await call('GET', '/api/me', undefined, '192.0.2.77')).status).toBe(403); // but they are enforced
    decisions = decisions.filter((x) => x.origin !== 'CAPI');
    await refresh(sys());
    expect((await call('GET', '/api/me', undefined, '192.0.2.77')).status).toBe(200);
  });
  it('blocks a whole range, and an IPv6 address however it is written', async () => {
    decisions.push({ id: nextId++, origin: 'cscli', type: 'ban', scope: 'Range', value: '198.51.100.128/25', duration: '1h', scenario: 'manual' });
    decisions.push({ id: nextId++, origin: 'cscli', type: 'ban', scope: 'Ip', value: '2001:DB8:0:0::7', duration: '1h', scenario: 'manual' });
    await refresh(sys());
    expect((await call('GET', '/api/me', undefined, '198.51.100.200')).status).toBe(403);
    expect((await call('GET', '/api/me', undefined, '198.51.100.100')).status).toBe(200);
    expect((await call('GET', '/api/me', undefined, '2001:db8::7')).status).toBe(403);
    decisions = decisions.filter((x) => x.scenario !== 'manual');
    await refresh(sys());
    expect((await call('GET', '/api/me', undefined, '198.51.100.200')).status).toBe(200);
  });
  it('keeps out the bans it last read while CrowdSec is briefly down', async () => {
    decisions.push({ id: nextId++, origin: 'cscli', type: 'ban', scope: 'Ip', value: '203.0.113.99', duration: '1h', scenario: 'manual' });
    await refresh(sys());
    down = true;
    expect((await call('GET', '/api/me', undefined, '203.0.113.99')).status).toBe(403);
    expect((await call('GET', '/api/me', undefined, '203.0.113.98')).status).toBe(200);
    down = false;
    decisions = decisions.filter((x) => x.scenario !== 'manual');
    await refresh(sys());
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

describe('captcha decisions', () => {
  it('let people through while the bot check is not set up, then ask for it, and remember who passed', async () => {
    decisions.push({ id: nextId++, origin: 'cscli', type: 'captcha', scope: 'Ip', value: '203.0.113.120', duration: '1h', scenario: 'manual' });
    await refresh(sys());
    expect((await call('GET', '/api/me', undefined, '203.0.113.120')).status).toBe(200);
    process.env.TURNSTILE_DELAY_SECONDS = '0';
    try {
      expect((await call('PUT', '/api/admin/turnstile', { enabled: true, siteKey: 'site-key', secret: ['ts', 'secret'].join('-'), signin: false, shares: false })).status).toBe(200);
      const api = await call('GET', '/api/me', undefined, '203.0.113.120');
      expect(api.status).toBe(403);
      expect(api.body.challenge).toEqual({ siteKey: 'site-key' });
      const page = await env.app.inject({ method: 'GET', url: '/library?x=1', headers: { accept: 'text/html' }, remoteAddress: '203.0.113.120' });
      expect(page.statusCode).toBe(403);
      expect(page.body).toContain('class="cf-turnstile"');
      expect(page.body).toContain('value="/library?x=1"');
      expect(String(page.headers['content-security-policy'])).toContain('https://challenges.cloudflare.com');
      expect((await call('GET', '/api/me', undefined, '203.0.113.121')).status).toBe(200); // only that address
      const bad = await env.app.inject({ method: 'GET', url: '/api/public/auth/human?to=/library&cf-turnstile-response=wrong', remoteAddress: '203.0.113.120' });
      expect(bad.headers['set-cookie']).toBeUndefined();
      const away = await env.app.inject({ method: 'GET', url: '/api/public/auth/human?to=//evil.example&cf-turnstile-response=good', remoteAddress: '203.0.113.120' });
      expect(away.headers.location).toBe('/');
      const good = await env.app.inject({ method: 'GET', url: '/api/public/auth/human?to=/library&cf-turnstile-response=good', remoteAddress: '203.0.113.120' });
      expect(good.statusCode).toBe(303);
      expect(good.headers.location).toBe('/library');
      const cookie = String(good.headers['set-cookie']).split(';')[0];
      expect((await env.app.inject({ method: 'GET', url: '/api/me', headers: { cookie }, remoteAddress: '203.0.113.120' })).statusCode).toBe(200);
    } finally {
      delete process.env.TURNSTILE_DELAY_SECONDS;
      await call('PUT', '/api/admin/turnstile', { enabled: false });
      decisions = decisions.filter((x) => x.scenario !== 'manual');
      await refresh(sys());
    }
  });
});

describe('AppSec', () => {
  it('refuses what it bans, challenges what it doubts, never sees sign-in headers, and lets people through when it is down', async () => {
    expect((await call('PUT', '/api/admin/crowdsec', { appsecUrl: 'not a url' })).status).toBe(400);
    await call('PUT', '/api/admin/crowdsec', { appsecUrl: `${url}/appsec` });
    try {
      expect((await call('GET', '/api/me?q=evil', undefined, '203.0.113.130')).status).toBe(403);
      expect((await call('GET', '/api/me?q=evil', undefined, '192.168.1.9')).status).toBe(200); // the local network is not judged
      appsecSeen = [];
      const ok = await env.app.inject({ method: 'GET', url: '/api/me', headers: { cookie: 'frames_session=abc', authorization: 'Bearer abc', 'user-agent': 'tester' }, remoteAddress: '203.0.113.130' });
      expect(ok.statusCode).toBe(200);
      expect(appsecSeen[0]).toMatchObject({ 'x-crowdsec-appsec-ip': '203.0.113.130', 'x-crowdsec-appsec-verb': 'GET', 'x-crowdsec-appsec-uri': '/api/me', 'x-crowdsec-appsec-user-agent': 'tester' });
      expect(appsecSeen[0].cookie).toBeUndefined();
      expect(appsecSeen[0].authorization).toBeUndefined();
      expect((await call('POST', '/api/collections', { name: 'sus' }, '203.0.113.131')).status).toBe(200); // a captcha with no bot check set up lets them in
      down = true; // a broken AppSec answers 503: fail open
      await call('PUT', '/api/admin/crowdsec', { appsecUrl: `${url}/v1/nothing` });
      expect((await call('GET', '/api/me?q=evil', undefined, '203.0.113.132')).status).toBe(200);
    } finally { down = false; await call('PUT', '/api/admin/crowdsec', { appsecUrl: '' }); }
  });
});

describe('the access log', () => {
  it('writes nginx combined lines, without share tokens, sign-in codes or anything that could forge a line', () => {
    const at = new Date(Date.UTC(2026, 11, 4, 9, 5, 7));
    expect(accessLine({ ip: '::ffff:203.0.113.5', method: 'GET', url: '/wp-login.php?x=1', status: 404, bytes: 12, ua: 'curl/8', known: false, at }))
      .toBe('203.0.113.5 - - [04/Dec/2026:09:05:07 +0000] "GET /wp-login.php?x=1 HTTP/1.1" 404 12 "-" "curl/8"');
    expect(accessLine({ ip: '203.0.113.5', method: 'GET', url: '/auth/callback/g?code=secret', status: 302, bytes: 0, known: true, at })).toContain('"GET /auth/callback/g HTTP/1.1"');
    expect(accessLine({ ip: '203.0.113.5', method: 'GET', url: '/api/s/ab_0123456789abcdefghij/photos', status: 200, bytes: 0, referer: 'https://x/s/ab_0123456789abcdefghij?y', known: true, at }))
      .toContain('"GET /api/s/-/photos HTTP/1.1" 200 0 "https://x/s/-"');
    expect(accessLine({ ip: '203.0.113.5', method: 'GET', url: '/a"b', status: 404, bytes: 0, ua: 'x"\n1.2.3.4 é', known: false, at })).toContain('"GET /a\\x22b HTTP/1.1" 404 0 "-" "x\\x22\\x0A1.2.3.4 \\xC3\\xA9"');
  });
  it('is written to standard output only when switched on', async () => {
    const lines: string[] = [], write = process.stdout.write;
    (process.stdout as any).write = (c: unknown) => { lines.push(String(c)); return true; };
    try {
      await call('GET', '/api/me', undefined, '203.0.113.140');
      await call('PUT', '/api/admin/crowdsec', { accessLog: true });
      await call('GET', '/api/me', undefined, '203.0.113.141');
      await call('GET', '/api/health', undefined, '203.0.113.141');
    } finally { (process.stdout as any).write = write; await call('PUT', '/api/admin/crowdsec', { accessLog: false }); }
    expect(lines.filter((l) => l.includes('203.0.113.14'))).toHaveLength(1);
    expect(lines.find((l) => l.includes('203.0.113.141'))).toMatch(/^203\.0\.113\.141 - - \[.+\] "GET \/api\/me HTTP\/1\.1" 200 \d+ "-" "[^"]*"\n$/);
  });
});

describe('more reasons to ban', () => {
  it('scanners asking for things Frames never serves', async () => {
    const before = alerts.length;
    for (const p of ['/wp-login.php', '/.env', '/phpmyadmin/index.php']) await call('GET', p, undefined, '203.0.113.150');
    await waitFor(() => alerts.length > before);
    expect(alerts.at(-1).decisions[0]).toMatchObject({ value: '203.0.113.150', scenario: 'frames/probe', duration: '24h' });
    await refresh(sys());
    expect((await call('GET', '/api/me', undefined, '203.0.113.150')).status).toBe(403);
  });
  it('share-link addresses that do not exist', async () => {
    const before = alerts.length;
    for (let i = 0; i < SIGNALS['share-guess'].after; i++) await call('GET', `/api/s/${'x'.repeat(22)}${i}`, undefined, '203.0.113.151');
    await waitFor(() => alerts.length > before);
    expect(alerts.at(-1).decisions[0]).toMatchObject({ value: '203.0.113.151', scenario: 'frames/share-guess' });
  });
  it('floods, counted separately from failed sign-ins', async () => {
    const before = alerts.length;
    for (let i = 0; i < SIGNALS.flood.after - 1; i++) report(sys(), '203.0.113.152', 'flood');
    failedSignIn(sys(), '203.0.113.152');
    await new Promise((r) => setTimeout(r, 50));
    expect(alerts.length).toBe(before);
    report(sys(), '203.0.113.152', 'flood');
    await waitFor(() => alerts.length > before);
    expect(alerts.at(-1).decisions[0]).toMatchObject({ value: '203.0.113.152', scenario: 'frames/flood' });
  });
});

describe('blocking at Cloudflare', () => {
  it('takes only what an IP list can hold', () => {
    expect(listItem('203.0.113.5')).toBe('203.0.113.5');
    expect(listItem('10.0.0.0/7')).toBeNull();
    expect(listItem('2001:db8::/12')).toBe('2001:db8::/12');
    expect(listItem('2001:db8::/8')).toBeNull();
    expect(listItem('nonsense')).toBeNull();
  });
  it('needs the tunnel set up with an API token, then keeps a list and one rule in step with the bans', async () => {
    expect((await call('PUT', '/api/admin/crowdsec', { edge: true })).status).toBe(400);
    setSecret(sys(), 'cloudflare:apiToken', ['cf', 'api', 'token'].join('-'));
    setSetting(sys(), 'tunnel', { accountId: 'a'.repeat(32), dns: { 'frames.example.com': { zoneId: 'z1', recordId: 'r1' } } });
    decisions = decisions.filter((d) => d.origin !== 'crowdsec');
    decisions.push({ id: nextId++, origin: 'cscli', type: 'ban', scope: 'Ip', value: '203.0.113.160', duration: '1h', scenario: 'manual' });
    decisions.push({ id: nextId++, origin: 'CAPI', type: 'ban', scope: 'Ip', value: '192.0.2.160', duration: '1h', scenario: 'community' });
    decisions.push({ id: nextId++, origin: 'cscli', type: 'captcha', scope: 'Ip', value: '203.0.113.161', duration: '1h', scenario: 'manual' });
    expect((await call('PUT', '/api/admin/crowdsec', { edge: true })).status).toBe(200);
    await refresh(sys());
    const cfApi = `${url}/cf`;
    await syncEdge(sys(), cfApi);
    expect(loadEdge(sys()).error).toBeNull();
    expect(cf.lists).toEqual([{ id: 'list1', name: LIST_NAME }]);
    expect(cf.items.map((i) => i.ip)).toEqual(['203.0.113.160']); // no community blocklists, no captchas
    expect(cf.rules!.rules).toEqual([expect.objectContaining({ description: RULE_NAME, expression: `ip.src in $${LIST_NAME}`, action: 'block' })]);
    const puts = cf.puts;
    await syncEdge(sys(), cfApi); // nothing changed: nothing sent
    expect(cf.puts).toBe(puts);
    decisions = decisions.filter((x) => x.value !== '203.0.113.160');
    await refresh(sys());
    await syncEdge(sys(), cfApi);
    expect(cf.items).toEqual([]);
    expect(cf.ruleAdds).toBe(1);
    decisions.push({ id: nextId++, origin: 'cscli', type: 'ban', scope: 'Ip', value: '203.0.113.162', duration: '1h', scenario: 'manual' });
    await refresh(sys());
    await syncEdge(sys(), cfApi);
    expect(cf.items.map((i) => i.ip)).toEqual(['203.0.113.162']);
    await call('PUT', '/api/admin/crowdsec', { edge: false }); // switched off: Cloudflare's list is emptied
    await waitFor(() => cf.items.length === 0);
    expect(cf.items).toEqual([]);
    decisions = decisions.filter((x) => x.scenario !== 'manual' && x.scenario !== 'community');
  });
});
