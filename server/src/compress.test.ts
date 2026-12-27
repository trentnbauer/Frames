import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { cleanup, makeEnv, type Env } from './testutil.js';

let env: Env;
const get = (url: string, encoding?: string) => env.app.inject({ url, headers: encoding ? { 'accept-encoding': encoding } : {} });
beforeAll(() => {
  const web = fs.mkdtempSync('/tmp/frames-web-');
  fs.mkdirSync(path.join(web, 'assets'));
  fs.writeFileSync(path.join(web, 'index.html'), '<p>app</p>');
  fs.writeFileSync(path.join(web, 'assets', 'app-abc.js'), 'plain');
  fs.writeFileSync(path.join(web, 'assets', 'app-abc.js.br'), zlib.brotliCompressSync('plain'));
  env = makeEnv({ webDir: web });
  env.db.prepare("INSERT INTO shoots(name, imported_at) VALUES('S', '2026-01-01')").run();
  const ins = env.db.prepare("INSERT INTO photos(shoot_id, path, file, hash, title, file_type, size_bytes, added_at) VALUES(1, ?, 'é.jpg', ?, 'é', 'JPG', 1, '2026-01-01')");
  for (let i = 0; i < 20; i++) ins.run(`/x/${i}`, `h${i}`);
});
afterAll(() => { fs.rmSync(env.cfg.webDir!, { recursive: true, force: true }); cleanup(env); });

it('sends a long answer compressed to a browser that takes it, and says the same thing', async () => {
  const plain = await get('/api/photos'), zipped = await get('/api/photos', 'gzip, deflate, br');
  expect(plain.headers['content-encoding']).toBeUndefined();
  expect(zipped.headers['content-encoding']).toBe('gzip');
  expect(zipped.headers.vary).toContain('Accept-Encoding');
  expect(Number(zipped.headers['content-length'])).toBe(zipped.rawPayload.length);
  expect(zlib.gunzipSync(zipped.rawPayload).toString()).toBe(plain.body);
});
it('leaves an answer alone when it is short or gzip is refused', async () => {
  expect((await get('/api/health', 'gzip')).headers['content-encoding']).toBeUndefined();
  expect((await get('/api/photos', 'gzip;q=0, br')).headers['content-encoding']).toBeUndefined();
});
it('sends the compressed copy of the app, kept by the browser for good, but asks about the page itself every time', async () => {
  const js = await get('/assets/app-abc.js', 'br');
  expect(js.headers['content-encoding']).toBe('br');
  expect(js.headers['content-type']).toContain('javascript');
  expect(js.headers['cache-control']).toContain('immutable');
  expect((await get('/assets/app-abc.js')).body).toBe('plain');
  for (const url of ['/', '/library']) expect(String((await get(url, 'br')).headers['cache-control'])).not.toContain('immutable');
});
