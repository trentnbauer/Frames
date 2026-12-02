import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { describePhoto, splitNames } from './ai.js';
import { migrate, openDb } from './db.js';

describe('tags from the AI', () => {
  it('a list stays a list, and a name of up to three words stays whole', () => {
    expect(splitNames(['dog', 'golden hour', 'Nature'])).toEqual(['dog', 'golden hour', 'Nature']);
    expect(splitNames('dog, golden hour; forest\nnature')).toEqual(['dog', 'golden hour', 'forest', 'nature']);
  });
  it('a list run together into one entry becomes one tag each', () => {
    expect(splitNames(['dog sign signpost forest nature'])).toEqual(['dog', 'sign', 'signpost', 'forest', 'nature']);
    expect(splitNames('dog sign signpost forest nature')).toEqual(['dog', 'sign', 'signpost', 'forest', 'nature']);
    expect(splitNames(['dog sign signpost forest nature', 'moody'])).toEqual(['dog', 'sign', 'signpost', 'forest', 'nature', 'moody']);
    expect(splitNames(null)).toEqual([]);
  });
  it('three words run together are split too, but two words or a joined name stay whole', () => {
    expect(splitNames(['white car sunset', 'white car', 'black and white', 'rule of thirds'])).toEqual(['white', 'car', 'sunset', 'white car', 'black and white', 'rule of thirds']);
  });
});

describe('tags already stored that way', () => {
  it('are split when the library is opened, keeping whether they were accepted and what they were', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frames-tags-'));
    const db = openDb(dir);
    db.prepare("INSERT INTO shoots(id, name, imported_at) VALUES(1, 's', '2026-01-01')").run();
    db.prepare("INSERT INTO photos(id, shoot_id, path, file, hash, title, file_type, size_bytes, added_at) VALUES(1, 1, 'a.jpg', 'a.jpg', 'h', 'a', 'jpg', 1, '2026-01-01')").run();
    const ins = db.prepare('INSERT INTO tags(photo_id, name, source, accepted, kind) VALUES(1, ?, ?, ?, ?)');
    ins.run('dog sign signpost forest nature', 'ai', 0, 'tag');
    ins.run('golden hour', 'ai', 0, 'tag'); // a real name: kept
    ins.run('my own four word tag', 'user', 1, 'tag'); // the person's own: never touched
    db.pragma('user_version = 16'); // back to the tag-splitting step (migration 17, the 16th in the list), so it and the ones after it run again
    migrate(db);
    const names = (db.prepare('SELECT name, source, accepted, kind FROM tags ORDER BY name').all() as any[]);
    expect(names.map((r) => r.name)).toEqual(['dog', 'forest', 'golden hour', 'my own four word tag', 'nature', 'sign', 'signpost']);
    expect(names.find((r) => r.name === 'dog')).toMatchObject({ source: 'ai', accepted: 0, kind: 'tag' });
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  it('three-word suggestions are split, accepted ones and joined names are kept', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frames-tags-'));
    const db = openDb(dir);
    db.prepare("INSERT INTO shoots(id, name, imported_at) VALUES(1, 's', '2026-01-01')").run();
    db.prepare("INSERT INTO photos(id, shoot_id, path, file, hash, title, file_type, size_bytes, added_at) VALUES(1, 1, 'a.jpg', 'a.jpg', 'h', 'a', 'jpg', 1, '2026-01-01')").run();
    const ins = db.prepare("INSERT INTO tags(photo_id, name, source, accepted, kind) VALUES(1, ?, 'ai', ?, 'tag')");
    ins.run('white car sunset', 0);
    ins.run('car', 1);
    ins.run('black and white', 0);
    ins.run('red brick wall', 1);
    db.pragma('user_version = 16');
    migrate(db);
    const rows = db.prepare('SELECT name, accepted FROM tags ORDER BY name').all() as any[];
    expect(rows).toEqual([{ name: 'black and white', accepted: 0 }, { name: 'car', accepted: 1 }, { name: 'red brick wall', accepted: 1 }, { name: 'sunset', accepted: 0 }, { name: 'white', accepted: 0 }]);
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('light leaks and flare', () => {
  const answer = (json: object) => vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ message: { content: JSON.stringify(json) } }))));
  const c = { protocol: 'ollama', local: true, name: 'test', endpoint: 'http://localhost:1', model: 'm', embedModel: '', key: '' } as const;
  afterEach(() => vi.unstubAllGlobals());
  it('are tagged when the model sees them, once each, and not otherwise', async () => {
    answer({ description: 'd', subjects: [], tags: ['beach', 'lens flare'], light_leak: true, lens_flare: 'true' });
    expect((await describePhoto(c, Buffer.from(''))).tags).toEqual(['beach', 'lens flare', 'light leak']);
    answer({ description: 'd', subjects: [], tags: ['beach'], light_leak: false, lens_flare: 'no' });
    expect((await describePhoto(c, Buffer.from(''))).tags).toEqual(['beach']);
  });
});
