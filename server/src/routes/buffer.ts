import fs from 'node:fs';
import type { FastifyInstance } from 'fastify';
import type { Ctx, Row } from '../ctx.js';
import { getSecret, setSecret } from '../ai.js';
import { loadAuth } from '../auth.js';
import { BufferError, createCarouselPost, dropSlides, instagramChannels, saveSlides, slideFile } from '../buffer.js';
import { carouselSlides } from '../zine.js';

const KEY = 'buffer:key';
const INSTAGRAM_TEXT = 2196; // Buffer's limit for an Instagram caption, in UTF-16 units

/** Post a carousel to Buffer: each person connects their own Buffer account with its API key (write-only). */
export function registerBuffer(app: FastifyInstance, x: Ctx) {
  const { db, cfg, num, notFound } = x;
  const fail = (rep: any, e: unknown) => { if (e instanceof BufferError) return rep.code(502).send({ error: e.message }); throw e; };

  app.get('/api/buffer', async (_req, rep) => {
    const key = getSecret(db, KEY);
    if (!key) return { connected: false, channels: [] };
    try { return { connected: true, channels: await instagramChannels(cfg.bufferApi, key) }; } catch (e) { return fail(rep, e); }
  });
  app.put('/api/buffer', async (req, rep) => {
    const key = (req.body as Row)?.key;
    if (typeof key !== 'string' || !/^[\w.-]{20,300}$/.test(key.trim())) return rep.code(400).send({ error: 'Paste the API key from Buffer: Settings → API.' });
    try { const channels = await instagramChannels(cfg.bufferApi, key.trim()); setSecret(db, KEY, key.trim()); return { connected: true, channels }; } catch (e) { return fail(rep, e); }
  });
  app.delete('/api/buffer', async () => { setSecret(db, KEY, ''); return { connected: false, channels: [] }; });

  app.post('/api/zines/:id/buffer', async (req, rep) => {
    const z = db.prepare("SELECT * FROM zines WHERE id = ? AND kind = 'carousel'").get(num((req.params as Row).id)) as Row | undefined;
    if (!z) return notFound(rep);
    const b = req.body as Row ?? {};
    const key = getSecret(db, KEY);
    if (!key) return rep.code(400).send({ error: 'Connect Buffer first.' });
    if (typeof b.channelId !== 'string' || !/^[\w-]{1,100}$/.test(b.channelId)) return rep.code(400).send({ error: 'Choose an Instagram channel.' });
    const text = b.text ?? '';
    if (typeof text !== 'string' || text.length > INSTAGRAM_TEXT) return rep.code(400).send({ error: `A caption holds ${INSTAGRAM_TEXT} characters.` });
    if (b.draft !== undefined && typeof b.draft !== 'boolean') return rep.code(400).send({ error: 'Draft is true or false.' });
    const base = loadAuth(x.sys).publicUrl.replace(/\/+$/, '');
    if (!/^https:\/\//.test(base)) return rep.code(400).send({ error: 'Buffer fetches the slides from Frames, so Frames needs a public https address. Set it under Settings → Sign-in & access.' });
    const slides = await carouselSlides(x, z as any);
    if (!slides.length) return rep.code(400).send({ error: 'This carousel has no slides yet.' });
    const token = saveSlides(cfg, x.tenant().user.id, z.id, slides);
    try {
      const postId = await createCarouselPost(cfg.bufferApi, key, { channelId: b.channelId, text, draft: !!b.draft, urls: slides.map((_, i) => `${base}/b/${token}/${String(i + 1).padStart(2, '0')}.jpg`) });
      return { ok: true, postId, slides: slides.length };
    } catch (e) { dropSlides(cfg, z.id, token); return fail(rep, e); }
  });

  // Public: Buffer fetches the slides from here. The address is the secret; nothing else is served under /b/.
  app.get('/b/:token/:file', async (req, rep) => {
    const p = req.params as Row;
    const f = slideFile(cfg, String(p.token), String(p.file));
    if (!f) return notFound(rep);
    return rep.type('image/jpeg').header('Cache-Control', 'public, max-age=86400, immutable').header('X-Robots-Tag', 'noindex').send(fs.createReadStream(f));
  });
}
