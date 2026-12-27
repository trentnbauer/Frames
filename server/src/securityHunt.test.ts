import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ACCESS_KEY } from './access.js';
import { assertPublicEndpoint, isInternalIp } from './aisources.js';
import { createSession, SESSION_COOKIE } from './auth.js';
import { setSetting, type DB } from './db.js';
import { getUser, resolveUser, type User } from './users.js';
import { adopt, api, cleanup, jpg, makeEnv, svg, type Env } from './testutil.js';

let env: Env;
const sysOf = () => (env.app as any).frames.sys as DB;
const cookie = (u: User) => ({ cookie: `${SESSION_COOKIE}=${createSession(sysOf(), u.id)}` });
const photo = async (name = 'one.jpg') => { fs.writeFileSync(path.join(env.lib, name), await jpg(svg(150, 100, '#336699', '#eeeeee', [0.5, 0.3]))); await api(env).scan(); return (await api(env).get('/api/photos')).body.photos[0].id as number; };
afterEach(async () => { await env.app.close(); cleanup(env); });

describe('the address a visitor asked for', () => {
  beforeEach(() => { env = makeEnv({ trustProxy: true }); });
  const get = (url: string, headers: Record<string, string>) => env.app.inject({ url, headers });

  it('keeps a portfolio address to the portfolio whatever the forwarded host says', async () => {
    expect((await api(env).put('/api/portfolio', { enabled: true, host: 'photos.test' })).status).toBe(200);
    for (const headers of [
      { host: 'photos.test' }, { host: 'photos.test.' }, { host: 'photos.test', 'x-forwarded-host': 'elsewhere.test' },
      { host: 'frames.internal:3000', 'x-forwarded-host': 'photos.test' },
    ]) expect((await get('/api/photos', headers)).statusCode, JSON.stringify(headers)).toBe(404);
    expect((await get('/api/photos', { host: 'frames.test' })).statusCode).toBe(200);
  });
  it('keeps the Access-protected address protected whatever the forwarded host says', async () => {
    setSetting(sysOf(), ACCESS_KEY, { appHost: 'frames.test', aud: 'a', authDomain: 'team.test', emails: ['me@x.test'] });
    for (const headers of [
      { host: 'frames.test' }, { host: 'frames.test.' }, { host: 'frames.test', 'x-forwarded-host': 'elsewhere.test' },
      { host: 'frames.internal:3000', 'x-forwarded-host': 'frames.test' },
    ]) expect((await get('/api/photos', headers)).statusCode, JSON.stringify(headers)).toBe(403);
  });
});

describe('claiming the owner account', () => {
  const basic = { authorization: `Basic ${Buffer.from('me:pw').toString('base64')}` };
  const auth = { enabled: false, providers: [{ id: 'gh', type: 'github', name: 'GitHub', clientId: 'x' }], allow: [], open: true, publicUrl: '', testedBy: null };
  beforeEach(() => { env = makeEnv({ authUser: 'me', authPassword: 'pw' }); setSetting(sysOf(), 'auth', auth); });

  it('takes the shared password to start a sign-in while the owner has no account of their own', async () => {
    for (const url of ['/auth/login/gh?test=1', '/auth/login/gh']) {
      expect((await env.app.inject({ url })).statusCode, url).toBe(401);
      expect((await env.app.inject({ url, headers: basic })).headers.location, url).toContain('github.com');
    }
  });
  it('lets only an administrator run the test sign-in once sign-in is on', async () => {
    const sys = sysOf();
    const who = (sub: string) => ({ provider: 'gh', sub, email: `${sub}@x.test`, emailVerified: true, name: sub });
    const owner = resolveUser(sys, who('owner'), true)!, member = resolveUser(sys, who('member'), true)!;
    setSetting(sys, 'auth', { ...auth, enabled: true, testedBy: who('owner') });
    const at = (url: string, headers = {}) => env.app.inject({ url, headers });
    expect((await at('/auth/login/gh?test=1')).statusCode).toBe(401);
    expect((await at('/auth/login/gh?test=1', cookie(member))).statusCode).toBe(403);
    expect((await at('/auth/login/gh?test=1', cookie(owner))).statusCode).toBe(302);
    expect((await at('/auth/login/gh')).statusCode).toBe(302); // an ordinary sign-in is for everyone
  });
});

describe('sharing', () => {
  beforeEach(() => { env = makeEnv(); });

  it('limits how many invitation emails can be asked for in an hour', async () => {
    const codes: number[] = [];
    for (let i = 0; i < 8; i++) codes.push((await api(env).post('/api/shares/999/invites', { emails: ['a@x.test'] })).status);
    expect(codes).toEqual([404, 404, 404, 404, 404, 404, 429, 429]);
  });
  it('does not tell a guest the name behind a PIN before the PIN is given', async () => {
    const id = await photo(), sys = sysOf(), a = api(env);
    const shoot = (await a.get(`/api/photos/${id}`)).body.shootId;
    await a.patch(`/api/shoots/${shoot}`, { name: 'Secret surprise' });
    const locked = (await a.post('/api/shares', { kind: 'shoot', id: shoot, pin: '4829' })).body;
    const open = (await a.post('/api/shares', { kind: 'photo', id })).body;
    const who = (sub: string) => ({ provider: 'email', sub, email: `${sub}@x.test`, emailVerified: true, name: sub });
    resolveUser(sys, who('owner'), true);
    const guest = resolveUser(sys, who('guest'), true, true)!;
    setSetting(sys, 'auth', { enabled: true, providers: [], email: true, allow: ['@x.test'], publicUrl: '', testedBy: who('owner') });
    const headers = cookie(guest);
    const links = () => sys.prepare('SELECT token FROM guest_links WHERE user_id = ?').all(guest.id);
    expect((await env.app.inject({ url: `/api/s/${locked.token}`, headers })).statusCode).toBe(401);
    expect(links()).toEqual([]);
    expect((await env.app.inject({ url: `/api/s/${open.token}`, headers })).statusCode).toBe(200);
    expect(links()).toEqual([{ token: open.token }]);
  });
});

describe('people on one server', () => {
  let owner: User, member: User;
  beforeEach(() => {
    env = makeEnv();
    const who = (sub: string) => ({ provider: 'email', sub, email: `${sub}@x.test`, emailVerified: true, name: sub });
    owner = resolveUser(sysOf(), who('owner'), true)!; member = resolveUser(sysOf(), who('member'), true)!;
  });
  const on = () => setSetting(sysOf(), 'auth', { enabled: true, providers: [], email: true, allow: ['@x.test'], publicUrl: '', testedBy: null });

  it('stops showing and rating a community photo once it is withdrawn', async () => {
    const id = await photo();
    await api(env).put('/api/community/prefs', { optIn: true });
    on();
    const headers = cookie(member);
    const token = (await env.app.inject({ url: '/api/community/next', headers })).json().photo.token;
    const image = async () => (await env.app.inject({ url: `/api/community/image/${token}`, headers })).statusCode;
    const rate = async () => (await env.app.inject({ method: 'POST', url: '/api/community/rate', headers, payload: { token, rating: 4 } })).statusCode;
    expect([await image(), await rate(), await image()]).toEqual([200, 200, 200]); // rating it does not take the picture off the screen
    env.db.prepare("INSERT INTO tags(photo_id, name, source, accepted, kind) VALUES(?, 'nudity', 'user', 1, 'tag')").run(id);
    expect([await image(), await rate()]).toEqual([404, 400]);
    env.db.prepare('DELETE FROM tags').run();
    env.db.prepare('UPDATE photos SET archived = 1 WHERE id = ?').run(id);
    expect([await image(), await rate()]).toEqual([404, 400]);
    env.db.prepare('UPDATE photos SET archived = 0 WHERE id = ?').run(id);
    setSetting(env.db, 'community', { optIn: true, share: 'portfolio' });
    expect([await image(), await rate()]).toEqual([404, 400]);
  });
  it('leaves the photographs that are in no photoshoot out of the list others see', async () => {
    fs.writeFileSync(path.join(env.lib, 'loose.jpg'), await jpg(svg(150, 100, '#336699', '#eeeeee', [0.5, 0.3])));
    await api(env).post('/api/library/scan?wait=1');
    setSetting(sysOf(), 'instance', { membersSeeShoots: true });
    on();
    const names = async () => (await env.app.inject({ url: '/api/shoots/others', headers: cookie(member) })).json().shoots.map((s: any) => s.name);
    expect(await names()).toEqual([]);
    adopt(env, 'Beach');
    expect(await names()).toEqual(['Beach']);
  });
  it('removes the profile picture and saved metadata files when the owner deletes their data', async () => {
    fs.writeFileSync(path.join(env.data, 'avatar.jpg'), 'x');
    for (const d of ['xmp', 'buffer']) { fs.mkdirSync(path.join(env.data, d), { recursive: true }); fs.writeFileSync(path.join(env.data, d, 'a'), 'x'); }
    const { eraseUserData } = await import('./routes/admin.js');
    eraseUserData((env.app as any).frames, owner.id);
    for (const d of ['avatar.jpg', 'xmp', 'buffer']) expect(fs.existsSync(path.join(env.data, d)), d).toBe(false);
    expect(getUser(sysOf(), owner.id)).toBeTruthy();
  });
});

describe('a member’s own AI address', () => {
  beforeEach(() => { env = makeEnv(); });
  it('may not be an internal address written as IPv6', async () => {
    expect(isInternalIp('::ffff:7f00:1')).toBe(true);
    expect(isInternalIp('::ffff:808:808')).toBe(false);
    for (const h of ['[::ffff:127.0.0.1]', '[::ffff:10.0.0.5]', '[::127.0.0.1]', '[64:ff9b::a9fe:a9fe]', '127.1', '0x7f000001'])
      await expect(assertPublicEndpoint(`http://${h}/v1`), h).rejects.toThrow();
    await expect(assertPublicEndpoint('http://[2606:4700::1111]/v1')).resolves.toBeUndefined();
  });
});

describe('small things that were wrong', () => {
  beforeEach(() => { env = makeEnv(); });
  it('does not tick "first photoshoot" for photographs that are in none, and refuses a day that does not exist', async () => {
    fs.writeFileSync(path.join(env.lib, 'loose.jpg'), await jpg(svg(150, 100, '#336699', '#eeeeee', [0.5, 0.3])));
    const a = api(env);
    await a.post('/api/library/scan?wait=1');
    const step = async () => (await a.get('/api/getting-started')).body.steps.find((s: any) => s.key === 'photoshoot').done;
    expect(await step()).toBe(false);
    adopt(env);
    expect(await step()).toBe(true);
    const id = (await a.get('/api/photos')).body.photos[0].id;
    expect((await a.patch(`/api/photos/${id}`, { dateEdit: '2026-02-31' })).status).toBe(400);
    expect((await a.patch(`/api/photos/${id}`, { dateEdit: '2026-02-28' })).status).toBe(200);
  });
});
