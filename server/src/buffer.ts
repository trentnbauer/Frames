import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Cfg } from './ingest.js';

/**
 * Buffer (buffer.com) posts a carousel to Instagram for its owner. Its API only fetches pictures from public addresses, when the post
 * goes out (which may be days later), so the slides are saved under the person's data folder and served at a secret address (/b/…)
 * until the carousel is deleted. Each post gets its own copy, so editing the carousel never changes a post already sent.
 */
export const BUFFER_API = 'https://api.buffer.com';
export class BufferError extends Error {}

/** One GraphQL call. Buffer answers 200 even for most errors, listing them in `errors`. */
export async function bufferCall(base: string | undefined, key: string, query: string, variables?: unknown): Promise<any> {
  let r: Response;
  try {
    r = await fetch(base ?? BUFFER_API, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` }, body: JSON.stringify({ query, variables }), redirect: 'error', signal: AbortSignal.timeout(30_000) });
  } catch { throw new BufferError('Buffer could not be reached. Try again in a moment.'); }
  if (r.status === 401) throw new BufferError('Buffer did not accept the API key.');
  if (r.status === 429) throw new BufferError('Buffer says too many requests. Try again in a few minutes.');
  const j = (await r.json().catch(() => null)) as any;
  if (!r.ok || !j) throw new BufferError(`Buffer answered ${r.status}.`);
  if (Array.isArray(j.errors) && j.errors.length) {
    const code = j.errors[0]?.extensions?.code;
    throw new BufferError(code === 'UNAUTHORIZED' || code === 'FORBIDDEN' ? 'Buffer did not accept the API key.' : `Buffer: ${String(j.errors[0]?.message ?? 'error').slice(0, 300)}`);
  }
  return j.data;
}

export type Channel = { id: string; name: string; avatar: string; paused: boolean };
/** The person's Instagram channels, across all their Buffer organisations (a Frames carousel is an Instagram carousel). */
export async function instagramChannels(base: string | undefined, key: string): Promise<Channel[]> {
  const d = await bufferCall(base, key, 'query { account { organizations { id } } }');
  const out: Channel[] = [];
  for (const o of (d?.account?.organizations ?? []) as { id: string }[]) {
    // The id is written into the query (as a quoted string) because the docs do not name its variable type.
    const c = await bufferCall(base, key, `query { channels(input: { organizationId: ${JSON.stringify(String(o.id))} }) { id name displayName service avatar isQueuePaused } }`);
    for (const ch of (c?.channels ?? []) as any[]) if (ch?.service === 'instagram') out.push({ id: String(ch.id), name: String(ch.displayName || ch.name || ''), avatar: String(ch.avatar ?? ''), paused: !!ch.isQueuePaused });
  }
  return out;
}

/** Sends the post. Slide addresses must be public https. Returns Buffer's post id. */
export async function createCarouselPost(base: string | undefined, key: string, p: { channelId: string; text: string; urls: string[]; draft: boolean }): Promise<string> {
  const input = {
    channelId: p.channelId, text: p.text, schedulingType: 'automatic', mode: 'addToQueue', ...(p.draft ? { saveToDraft: true } : {}),
    assets: p.urls.map((url) => ({ image: { url } })),
    metadata: { instagram: { type: p.urls.length > 1 ? 'carousel' : 'post', shouldShareToFeed: true } },
  };
  const d = await bufferCall(base, key, 'mutation($input: CreatePostInput!) { createPost(input: $input) { ... on PostActionSuccess { post { id } } ... on MutationError { message } } }', { input });
  const r = d?.createPost;
  if (r?.post?.id) return String(r.post.id);
  throw new BufferError(`Buffer: ${String(r?.message ?? 'the post was not made').slice(0, 300)}`);
}

// ---------- the slides Buffer fetches ----------
export const SLIDE_TOKEN = /^[0-9a-z]{1,8}_[A-Za-z0-9_-]{22}$/;
const root = (cfg: Cfg) => path.join(cfg.dataDir, 'buffer');

/** Saves a post's slides; returns their token. The token starts with the person's number, as share links do, so the public route finds whose they are. */
export function saveSlides(cfg: Cfg, personId: number, zineId: number, slides: Buffer[]): string {
  const token = `${personId.toString(36)}_${crypto.randomBytes(16).toString('base64url')}`;
  const dir = path.join(root(cfg), String(zineId), token);
  fs.mkdirSync(dir, { recursive: true });
  slides.forEach((s, i) => fs.writeFileSync(path.join(dir, `${String(i + 1).padStart(2, '0')}.jpg`), s));
  return token;
}
export const dropSlides = (cfg: Cfg, zineId: number, token: string) => fs.rmSync(path.join(root(cfg), String(zineId), token), { recursive: true, force: true });
export const forgetBufferSlides = (cfg: Cfg, zineId: number) => fs.rmSync(path.join(root(cfg), String(zineId)), { recursive: true, force: true });

/** The file behind a public slide address, or null. */
export function slideFile(cfg: Cfg, token: string, file: string): string | null {
  if (!SLIDE_TOKEN.test(token) || !/^\d{2}\.jpg$/.test(file)) return null;
  let zines: string[];
  try { zines = fs.readdirSync(root(cfg)); } catch { return null; }
  for (const z of zines) { const f = path.join(root(cfg), z, token, file); if (fs.existsSync(f)) return f; }
  return null;
}
