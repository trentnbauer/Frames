import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { setSetting } from './db.js';
import { api, cleanup, jpg, makeEnv, svg, type Env } from './testutil.js';

/** Posting a carousel to Buffer, against a stand-in for its GraphQL API that answers as its documentation describes. */
const KEY = ['buffer', 'test', 'key', 'abcdefghij'].join('-');
let srv: http.Server, base: string, posts: any[] = [], fail = '';
beforeAll(async () => {
  srv = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => (b += c));
    req.on('end', () => {
      const send = (code: number, v: unknown) => { res.statusCode = code; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(v)); };
      if (req.headers.authorization !== `Bearer ${KEY}`) return send(401, { errors: [{ message: 'Not authorized', extensions: { code: 'UNAUTHORIZED' } }] });
      const { query, variables } = JSON.parse(b);
      if (query.includes('organizations')) return send(200, { data: { account: { organizations: [{ id: 'org1' }] } } });
      if (query.includes('channels')) return send(200, { data: { channels: [{ id: 'ig1', name: 'me', displayName: 'Me on Instagram', service: 'instagram', avatar: '', isQueuePaused: false }, { id: 'x1', name: 'x', service: 'twitter' }] } });
      if (query.includes('createPost')) {
        if (fail) return send(200, { data: { createPost: { message: fail } } });
        posts.push(variables.input);
        return send(200, { data: { createPost: { post: { id: `p${posts.length}` } } } });
      }
      send(200, { errors: [{ message: 'unknown', extensions: { code: 'UNEXPECTED' } }] });
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
});
afterAll(() => srv.close());

let env: Env, a: ReturnType<typeof api>, carousel: number;
beforeEach(async () => {
  posts = []; fail = '';
  env = makeEnv({ bufferApi: base }); a = api(env);
  fs.writeFileSync(env.lib + '/a.jpg', await jpg(svg(600, 400, '#203040', '#405060', [0.5, 0.5])));
  fs.writeFileSync(env.lib + '/b.jpg', await jpg(svg(500, 700, '#102030', '#a0b0c0', [0.2, 0.5])));
  await a.scan();
  const ids = ((await a.get('/api/photos')).body.photos as { id: number }[]).map((p) => p.id).sort((x, y) => x - y);
  carousel = (await a.post('/api/zines', { kind: 'carousel', photoIds: ids })).body.id;
  setSetting((env.app as any).frames.sys, 'auth', { enabled: false, providers: [], allow: [], publicUrl: 'https://frames.example.test', testedBy: null });
});
afterEach(async () => { await env.app.close(); cleanup(env); });

it('connects with an API key it checks first, lists only Instagram channels, and never gives the key back', async () => {
  expect((await a.get('/api/buffer')).body).toEqual({ connected: false, channels: [] });
  expect((await a.put('/api/buffer', { key: 'short' })).status).toBe(400);
  expect((await a.put('/api/buffer', { key: KEY.replace('test', 'nope') })).body.error).toMatch(/did not accept/);
  expect((await a.get('/api/buffer')).body.connected).toBe(false);
  const r = await a.put('/api/buffer', { key: KEY });
  expect(r.body.channels).toEqual([{ id: 'ig1', name: 'Me on Instagram', avatar: '', paused: false }]);
  expect(JSON.stringify((await a.get('/api/buffer')).body)).not.toContain(KEY);
  expect((await a.del('/api/buffer')).body.connected).toBe(false);
});

it('posts the slides as a carousel at public addresses Buffer can fetch, and refuses what it cannot post', async () => {
  expect((await a.post(`/api/zines/${carousel}/buffer`, { channelId: 'ig1' })).body.error).toMatch(/Connect Buffer/);
  await a.put('/api/buffer', { key: KEY });
  expect((await a.post(`/api/zines/${carousel}/buffer`, { channelId: 'ig1', text: 'x'.repeat(2197) })).status).toBe(400);
  const r = await a.post(`/api/zines/${carousel}/buffer`, { channelId: 'ig1', text: 'Two frames', draft: true });
  expect(r.body).toMatchObject({ ok: true, postId: 'p1', slides: 2 });
  const p = posts[0];
  expect(p).toMatchObject({ channelId: 'ig1', text: 'Two frames', mode: 'addToQueue', saveToDraft: true, metadata: { instagram: { type: 'carousel', shouldShareToFeed: true } } });
  expect(p.assets).toHaveLength(2);
  const url = p.assets[0].image.url as string;
  expect(url).toMatch(/^https:\/\/frames\.example\.test\/b\/1_[\w-]{22}\/01\.jpg$/);
  // Anyone (Buffer) can fetch the slide without signing in; a wrong address gets nothing.
  const path = new URL(url).pathname;
  const img = await env.app.inject({ url: path });
  expect(img.statusCode).toBe(200);
  expect(img.headers['content-type']).toBe('image/jpeg');
  expect((await env.app.inject({ url: path.replace(/_[\w-]{22}/, '_' + 'a'.repeat(22)) })).statusCode).toBe(404);
  // Deleting the carousel takes its posted slides with it.
  await a.del(`/api/zines/${carousel}`);
  expect((await env.app.inject({ url: path })).statusCode).toBe(404);
});

it('needs a public https address, and shows what Buffer says when it refuses the post', async () => {
  await a.put('/api/buffer', { key: KEY });
  setSetting((env.app as any).frames.sys, 'auth', { enabled: false, providers: [], allow: [], publicUrl: '', testedBy: null });
  expect((await a.post(`/api/zines/${carousel}/buffer`, { channelId: 'ig1' })).body.error).toMatch(/public https address/);
  setSetting((env.app as any).frames.sys, 'auth', { enabled: false, providers: [], allow: [], publicUrl: 'https://frames.example.test', testedBy: null });
  fail = 'Failed to create post: Failed to fetch image dimensions: Not Found';
  const r = await a.post(`/api/zines/${carousel}/buffer`, { channelId: 'ig1' });
  expect(r.status).toBe(502);
  expect(r.body.error).toContain('Failed to fetch image dimensions');
  expect(fs.existsSync(`${env.data}/buffer/${carousel}`) ? fs.readdirSync(`${env.data}/buffer/${carousel}`) : []).toEqual([]);
});

it('serves the slides without the sign-in that guards everything else', async () => {
  await env.app.close();
  env = makeEnv({ bufferApi: base, authUser: 'me', authPassword: 'pw' });
  const owner = { authorization: 'Basic ' + Buffer.from('me:pw').toString('base64') };
  const call = (method: string, url: string, payload?: unknown) => env.app.inject({ method: method as any, url, payload: payload as any, headers: owner });
  fs.writeFileSync(env.lib + '/a.jpg', await jpg(svg(600, 400, '#203040', '#405060', [0.5, 0.5])));
  await call('POST', '/api/library/scan?wait=1', {});
  const id = (await call('GET', '/api/photos')).json().photos[0].id;
  const z = (await call('POST', '/api/zines', { kind: 'carousel', photoIds: [id] })).json().id;
  setSetting((env.app as any).frames.sys, 'auth', { enabled: false, providers: [], allow: [], publicUrl: 'https://frames.example.test', testedBy: null });
  await call('PUT', '/api/buffer', { key: KEY });
  expect((await call('POST', `/api/zines/${z}/buffer`, { channelId: 'ig1' })).json().ok).toBe(true);
  expect(posts.at(-1).metadata.instagram.type).toBe('post'); // a single slide is a plain post
  expect((await env.app.inject({ url: '/api/buffer' })).statusCode).toBe(401);
  expect((await env.app.inject({ url: new URL(posts.at(-1).assets[0].image.url).pathname })).statusCode).toBe(200);
});
