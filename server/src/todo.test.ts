import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cleanup, jpg, makeEnv, svg, api, type Env } from './testutil.js';

/** The To do list: what is waiting on the person, and nothing else. */
let env: Env, A: ReturnType<typeof api>;
const idOf = async (file: string) => ((await A.get('/api/photos')).body.photos as any[]).find((p) => p.file === file)?.id as number;
const kinds = async () => ((await A.get('/api/todo')).body.items as any[]).map((i) => i.key);

beforeAll(async () => {
  env = makeEnv(); A = api(env);
  (env.cfg as any).libraries = [env.lib];
  for (const [n, c] of [['a.jpg', '#336699'], ['b.jpg', '#993333']] as const) fs.writeFileSync(path.join(env.lib, n), await jpg(svg(900, 600, c, '#eeeeee', [0.3, 0.3])));
  await A.post('/api/library/scan?wait=1');
});
afterAll(() => { env.app.close(); cleanup(env); });

describe('the To do list', () => {
  it('is empty with no photographs, and lists new photographs that have no tag', async () => {
    const t = (await A.get('/api/todo')).body;
    expect(t.total).toBe(3); // each photograph counts once, even with several missing details, plus the one group of near-duplicates the two test photographs make
    expect(await kinds()).toEqual(expect.arrayContaining(['tags']));
    expect(t.items.find((i: any) => i.key === 'tags')).toMatchObject({ count: 2 });
  });

  it('drops a photograph from the list once it has a tag', async () => {
    const id = await idOf('a.jpg');
    await A.put(`/api/photos/${id}/tags`, { name: 'coast', kind: 'tag' });
    await A.put(`/api/photos/${id}/tags`, { name: 'moody', kind: 'tag' });
    const items = (await A.get('/api/todo')).body.items as any[];
    expect(items.find((i) => i.key === 'tags')).toMatchObject({ count: 1 });
    expect(items.find((i) => i.key === 'tags').photoIds).not.toContain(id);
  });

  it('lists the AI’s suggested tags and description until they are accepted or rejected', async () => {
    const id = await idOf('b.jpg');
    env.db.prepare("INSERT INTO tags(photo_id, name, source, accepted, kind) VALUES(?, 'harbour', 'ai', 0, 'tag')").run(id);
    env.db.prepare("UPDATE photos SET ai_status = 'done', ai_json = ? WHERE id = ?").run(JSON.stringify({ description: 'A boat at dawn' }), id);
    let items = (await A.get('/api/todo')).body.items as any[];
    expect(items.find((i) => i.key === 'ai-tags')).toMatchObject({ count: 1, photoIds: [id] });
    expect(items.find((i) => i.key === 'ai-description')).toMatchObject({ count: 1, photoIds: [id] });
    await A.put(`/api/photos/${id}/tags`, { name: 'harbour', action: 'accept' });
    await A.patch(`/api/photos/${id}`, { rejectAiDescription: true });
    items = (await A.get('/api/todo')).body.items as any[];
    expect(items.find((i) => i.key === 'ai-tags')).toBeUndefined();
    expect(items.find((i) => i.key === 'ai-description')).toBeUndefined();
  });

  it('leaves out a photograph hidden from To do, everywhere it is counted', async () => {
    const id = await idOf('b.jpg');
    const before = (await A.get('/api/todo')).body;
    expect(before.items.some((i: any) => i.ids?.includes(id))).toBe(true);
    expect((await A.post('/api/todo/hide', { id })).body).toEqual({ hidden: true });
    const after = (await A.get('/api/todo')).body;
    expect(after.items.some((i: any) => i.ids?.includes(id))).toBe(false);
    expect(after.total).toBe(before.total - 1);
    expect(((await A.get('/api/todo/walk')).body.photos as any[]).map((p) => p.id)).not.toContain(id);
    expect((await A.post('/api/todo/hide', { id: 999999 })).status).toBe(404);
    env.db.prepare("DELETE FROM dismissed WHERE kind = 'todo'").run();
  });

  it('does not count a photograph that is missing from the library', async () => {
    const id = await idOf('b.jpg');
    env.db.prepare('UPDATE photos SET missing = 1 WHERE id = ?').run(id);
    expect(((await A.get('/api/todo')).body.items as any[]).flatMap((i) => i.photoIds)).not.toContain(id);
  });
});

describe('accepting the AI’s suggestions in one go, and finding what has nothing set', () => {
  it('accepts every waiting AI tag and description, only those, and refuses any other kind', async () => {
    const id = await idOf('a.jpg');
    env.db.prepare("INSERT INTO tags(photo_id, name, source, accepted, kind) VALUES(?, 'mist', 'ai', 0, 'tag')").run(id);
    env.db.prepare("INSERT INTO tags(photo_id, name, source, accepted, kind) VALUES(?, 'noise', 'ai', -1, 'tag')").run(id); // rejected before: stays rejected
    env.db.prepare("UPDATE photos SET ai_status = 'done', ai_json = ?, description = '' WHERE id = ?").run(JSON.stringify({ description: 'Mist over water' }), id);
    expect((await A.post('/api/todo/accept-ai', { kind: 'tags' })).body.accepted).toBe(1);
    expect((await A.post('/api/todo/accept-ai', { kind: 'description' })).body.accepted).toBe(1);
    expect(env.db.prepare("SELECT accepted FROM tags WHERE photo_id = ? AND name = 'noise'").get(id)).toEqual({ accepted: -1 });
    expect(env.db.prepare('SELECT description FROM photos WHERE id = ?').get(id)).toEqual({ description: 'Mist over water' });
    expect((await A.post('/api/todo/accept-ai', { kind: 'everything' })).status).toBe(400);
  });

  it('filters the Library to photographs with no tag', async () => {
    const id = await idOf('a.jpg');
    const ids = async (q: string) => ((await A.get(`/api/photos?${q}`)).body.photos as any[]).map((p) => p.id);
    expect(await ids('missing=tag')).not.toContain(id);
    env.db.prepare('DELETE FROM tags WHERE photo_id = ?').run(id);
    expect(await ids('missing=tag')).toContain(id);
  });
});

describe('the one-at-a-time list', () => {
  it('lists each photograph that needs something, newest first, with what it needs', async () => {
    env.db.prepare('UPDATE photos SET missing = 0').run();
    const walk = (await A.get('/api/todo/walk')).body;
    expect(walk.photos.length).toBeGreaterThan(0);
    const first = walk.photos[0];
    expect(first).toMatchObject({ need: { place: true, desc: true }, shoot: expect.any(String) });
    expect(first.ar).toBeGreaterThan(0);
    expect(walk.photos.map((p: any) => p.id)).toEqual([...walk.photos.map((p: any) => p.id)].sort((a: number, b: number) => b - a));
    expect(walk.things).toBe(walk.photos.reduce((n: number, p: any) => n + +p.need.tags + +p.need.place + +p.need.desc, 0));
  });

  it('drops a photograph once it has a tag and a place, and does not ask for a description on its own', async () => {
    const id = (await A.get('/api/todo/walk')).body.photos[0].id as number;
    await A.put(`/api/photos/${id}/tags`, { name: 'harbour', kind: 'tag' });
    await A.put(`/api/photos/${id}/tags`, { name: 'dawn', kind: 'tag' });
    await A.patch(`/api/photos/${id}`, { place: 'Fremantle' });
    expect(((await A.get('/api/todo/walk')).body.photos as any[]).some((p) => p.id === id)).toBe(false); // no description, but nothing else is outstanding
    expect(((await A.get('/api/todo')).body.items as any[]).find((i) => i.key === 'place')?.photoIds ?? []).not.toContain(id);
  });

  it('asks for a description when the AI has suggested one, even if everything else is done', async () => {
    const id = (await A.get('/api/photos')).body.photos.find((p: any) => p.place === 'Fremantle').id as number;
    env.db.prepare("UPDATE photos SET ai_status = 'done', ai_json = ? WHERE id = ?").run(JSON.stringify({ description: 'Boats at dawn' }), id);
    const got = ((await A.get('/api/todo/walk')).body.photos as any[]).find((p) => p.id === id);
    expect(got.need).toEqual({ tags: false, place: false, desc: true, camera: false, lens: false });
  });

  it('the getting-started list keeps a finished step, ticked, for three loads and then drops it', async () => {
    const get = async () => ((await A.get('/api/getting-started')).body.steps as { key: string; done: boolean }[]);
    for (let i = 0; i < 3; i++) expect((await get()).find((s) => s.key === 'library')).toMatchObject({ done: true });
    const after = await get();
    expect(after.find((s) => s.key === 'library')).toBeUndefined();
    expect(after.find((s) => s.key === 'composition')).toMatchObject({ done: false }); // not done stays until it is
  });

  it('lists every place in use, so it can be offered like a tag', async () => {
    const id = (await A.get('/api/photos')).body.photos[0].id as number;
    await A.patch(`/api/photos/${id}`, { place: 'Geelong' });
    const places = (await A.get('/api/places')).body as { name: string; n: number }[];
    expect(places.find((p) => p.name === 'Geelong')).toMatchObject({ n: 1 });
  });

  it('library search finds a photograph by its exposure (ISO, aperture, shutter)', async () => {
    const id = (await A.get('/api/photos')).body.photos[0].id as number;
    env.db.prepare("UPDATE photos SET exposure = '1/250s · f/2.8 · ISO 800' WHERE id = ?").run(id);
    for (const q of ['iso 800', 'f/2.8', '1/250s']) expect(((await A.get(`/api/photos?q=${encodeURIComponent(q)}`)).body.photos as any[]).map((p) => p.id)).toEqual([id]);
  });

  it('re-checking with the AI says the AI is off when it is, and a missing photograph is not found', async () => {
    expect((await A.post('/api/photos/1/recheck')).body).toMatchObject({ ai: false, added: [] });
    expect((await A.post('/api/photos/99999/recheck')).status).toBe(404);
  });

  it('leaves out a reason that is switched off, lists opt-in reasons only when on, and lists poorly reviewed photographs', async () => {
    const photos = (await A.get('/api/photos')).body.photos as any[];
    expect((await A.get('/api/settings')).body.settings.todoReasons).toEqual(['shoot', 'location', 'tags', 'description']);
    expect(await kinds()).not.toContain('camera');
    await A.put('/api/settings', { todoReasons: ['camera', 'nonsense'] });
    expect((await A.get('/api/settings')).body.settings.todoReasons).toEqual(['camera']); // unknown reasons are dropped
    const k = await kinds();
    expect(k).toContain('camera');
    expect(k).not.toContain('place');
    expect(((await A.get('/api/todo/walk')).body.photos as any[]).map((p) => p.id).sort()).toEqual(photos.filter((p) => !p.camera.trim()).map((p) => p.id).sort());
    await A.put('/api/settings', { archiveSuggest: true });
    // A photograph averaging under the default line of 2 after every session is listed for deleting.
    const id = photos[0].id as number;
    const { sessions } = (await A.get('/api/settings')).body.settings;
    for (let i = 1; i <= sessions; i++) env.db.prepare("INSERT INTO reviews(photo_id, session, run_id, date, rating) VALUES (?, ?, ?, '2026-01-01T00:00:00.000Z', 1)").run(id, i, `d${i}`);
    expect(((await A.get('/api/todo')).body.items as any[]).find((i) => i.key === 'delete')).toMatchObject({ count: 1, photoIds: [id] });
    await A.put('/api/settings', { todoReasons: ['location', 'tags', 'description'] });
  });
});
