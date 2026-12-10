import fs from 'node:fs';
import sharp, { type OverlayOptions } from 'sharp';
import type { FastifyInstance } from 'fastify';
import type { Ctx, Row } from './ctx.js';
import { derivPath } from './ingest.js';
import { zipOf } from './carousel.js';
import { forgetBufferSlides } from './buffer.js';

/**
 * Zines: a booklet laid out page by page. A page holds one, two or three photographs, or nothing; a spread is one photograph
 * across two facing pages, borderless only at the fold. Page 1 is the cover, on its own on the right, so facing pages are 2–3, 4–5 and so on: a
 * spread that would start on a right-hand page gets a blank page before it, and the booklet is filled out with blank pages to a
 * multiple of four (a folded sheet holds four pages). Zine pages can carry a line or two of text. The PDF is made from the previews, at 300 dpi.
 * A notebook is kept with them too: each entry is one photograph on a right-hand page, facing a left-hand page with its number and a note (or blank).
 * It is exported as the original files, from the web app, so it has no PDF.
 * A calendar is a cover and twelve months, each a page with its photographs above and the month's dates below.
 * A card is a postcard (a front, and a back with room for a message, the address and a stamp) or a folded greetings card (a front,
 * the inside left and right, and a back), told apart by its size. Both are printed from a PDF, a folded card on two sheets for duplex.
 * A set is only a collection of photographs (its candidates, in order) with no pages, exported as the original files to make the artwork in another app.
 */
export const LAYOUTS = { one: 1, two: 2, three: 3, spread: 1, blank: 0 } as const;
export type Layout = keyof typeof LAYOUTS;
export type PageText = { on: boolean; body: string; pos: 'top' | 'middle' | 'bottom'; font: 'serif' | 'mono' };
export type Arrange = 'portraits-top' | 'landscape-top';
export type ZinePage = { layout: Layout; photos: (number | null)[]; text?: PageText; arrange?: Arrange };
/** Page sizes in millimetres. Carousel slides are 1080 px wide, Instagram's width: 91.44 mm at 300 dpi. */
export const SIZES = {
  'a3-fold': [105, 148.5], 'a4-fold': [74.25, 105], a5: [148, 210], a6: [105, 148], square: [200, 200], '4:5': [91.44, 114.3], '3:4': [91.44, 121.92], '1:1': [91.44, 91.44], pocket: [90, 140],
  a4: [210, 297], a3: [297, 420], postcard: [148, 105], 'postcard-6x4': [152.4, 101.6], '5x7': [127, 177.8],
} as const;
export const KINDS = ['zine', 'carousel', 'notebook', 'calendar', 'card', 'set'] as const;
export type Kind = (typeof KINDS)[number];
/** The same three stages as a composition. Done is read-only: only the stage itself can change. */
export const STAGES = ['progress', 'review', 'done'] as const;
export type Stage = (typeof STAGES)[number];
const SHAPES = ['4:5', '3:4', '1:1'], NOTEBOOK_SIZES = ['pocket', 'a6', 'a5'], ZINE_SIZES = ['a3-fold', 'a4-fold', 'a5', 'a6', 'square'];
const CALENDAR_SIZES = ['a4', 'a3'], POSTCARDS = ['postcard', 'postcard-6x4'], FOLDED = ['a6', '5x7'];
/** The page sizes each kind takes: a zine's sheet (or the sizes of zines made before), a carousel's slide shape, a notebook's paper, a calendar's page, a card's face. */
const SIZES_OF: Record<Kind, string[]> = { zine: ZINE_SIZES, carousel: SHAPES, notebook: NOTEBOOK_SIZES, calendar: CALENDAR_SIZES, card: [...POSTCARDS, ...FOLDED], set: ['a5'] };
const sizeOk = (kind: Kind, size: string) => SIZES_OF[kind].includes(size);
const sizeError = (kind: Kind) => ({ carousel: 'The slide shape must be 4:5, 3:4 or 1:1.', notebook: 'The paper must be pocket, a6 or a5.', calendar: 'A calendar is a4 or a3.', card: 'A card is postcard, postcard-6x4 (postcards), a6 or 5x7 (folded cards).', zine: 'Choose the sheet to print on: a3-fold or a4-fold.', set: 'A set has no page size.' })[kind];
/** A card of this size is folded (front, inside left, inside right, back); otherwise it is a postcard (front and back). */
export const isFolded = (size: string) => FOLDED.includes(size);
/** How many pages a calendar or card always has: a cover and twelve months; a postcard's two sides; a folded card's four. */
export const fixedPages = (kind: Kind, size: string) => (kind === 'calendar' ? 13 : kind === 'card' ? (isFolded(size) ? 4 : 2) : 0);
/** A calendar's first month (YYYY-MM) and the day its weeks start on. */
export type ZineOptions = { start?: string; weekStart?: 'mon' | 'sun' };
export function parseOptions(v: unknown): ZineOptions | string {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return 'The options are an object.';
  const o = v as Row, out: ZineOptions = {};
  if (o.start !== undefined) { if (typeof o.start !== 'string' || !/^(19[7-9]\d|2[01]\d\d)-(0[1-9]|1[0-2])$/.test(o.start)) return 'The calendar starts on a month written YYYY-MM, like 2027-01.'; out.start = o.start; }
  if (o.weekStart !== undefined) { if (o.weekStart !== 'mon' && o.weekStart !== 'sun') return 'Weeks start on mon or sun.'; out.weekStart = o.weekStart; }
  return out;
}
/** A calendar made late in the year is for the next one. */
export const defaultStart = (now = new Date()) => `${now.getMonth() >= 8 ? now.getFullYear() + 1 : now.getFullYear()}-01`;
/** The year and month (0–11) of a calendar's page `entry` (1–12; 0 is the cover). */
export function monthOf(start: string, entry: number): { year: number; month: number } {
  const [y, mo] = start.split('-').map(Number), k = mo - 1 + entry - 1;
  return { year: y + Math.floor(k / 12), month: ((k % 12) + 12) % 12 };
}
/** Which photographs an image set takes: portrait, landscape or both (mixed). It is kept in the options. */
export const ORIENTATIONS = ['portrait', 'landscape', 'mixed'] as const;
export const orientationOf = (s: string | undefined): (typeof ORIENTATIONS)[number] => { try { const o = JSON.parse(s ?? '{}')?.orientation; return ORIENTATIONS.includes(o) ? o : 'mixed'; } catch { return 'mixed'; } };
export const MAX_SLIDES = 20; // Instagram's carousel limit
export type PageSize = keyof typeof SIZES;
/**
 * A one-sheet zine: printed on one side of a sheet (landscape, in millimetres), cut along the middle and folded into 8 pages, each an
 * eighth of the sheet. The page sizes a5, a6 and square are kept for zines made before, which print one page per PDF page.
 */
export const SHEETS: Partial<Record<PageSize, [number, number]>> = { 'a3-fold': [420, 297], 'a4-fold': [297, 210] };
/** Where each page goes on the sheet, by printed page number: the top row upside down, so the pages read in order once folded. */
export const FOLD_ORDER = [[5, 4, 3, 2], [6, 7, 8, 1]] as const;
export const MAX_PAGES = 100; // entries a person lays out; with spreads and padding, at most about 200 printed pages
export const MAX_TEXT = 280;
const DPI = 300;

/** One printed page: what is on it, and whether Frames added it (a blank before a spread, or padding at the end). */
export type Printed = { layout: Layout | 'left' | 'right' | 'note' | 'photo'; photos: (number | null)[]; entry: number | null };

export const PAGE_COUNTS = [8, 16, 24] as const;
export const MAX_CANDIDATES = 500;

/** The printed pages, in order, for the pages a person laid out: filled out with blank pages to `count`, or (0) to a multiple of four. */
export function printedPages(pages: ZinePage[], count = 0, kind: Kind = 'zine'): Printed[] {
  const out: Printed[] = [];
  pages.forEach((p, entry) => {
    // A notebook entry is a facing pair: the note on the left, the photograph on the right (turned upright if it is landscape).
    if (kind === 'notebook') out.push({ layout: 'note', photos: [], entry }, { layout: 'photo', photos: p.photos.slice(0, 1), entry });
    else if (p.layout === 'spread') {
      // A carousel has no cover or facing pages: a photograph across two slides can start on any slide.
      if (kind === 'zine' && out.length % 2 === 0) out.push({ layout: 'blank', photos: [], entry: null });
      out.push({ layout: 'left', photos: p.photos, entry }, { layout: 'right', photos: p.photos, entry });
    } else out.push({ layout: p.layout, photos: p.photos, entry });
  });
  while (kind === 'zine' && (count ? out.length < count : out.length % 4)) out.push({ layout: 'blank', photos: [], entry: null });
  return out;
}

const POS = ['top', 'middle', 'bottom'], FONTS = ['serif', 'mono'], ARRANGE = ['portraits-top', 'landscape-top'];
/** The pages from a request body, or a sentence saying what is wrong with them. */
export function parsePages(v: unknown): ZinePage[] | string {
  if (!Array.isArray(v) || v.length > MAX_PAGES) return `A zine holds up to ${MAX_PAGES} pages.`;
  const out: ZinePage[] = [];
  for (const p of v) {
    const layout = (p as Row)?.layout, photos = (p as Row)?.photos, text = (p as Row)?.text, arrange = (p as Row)?.arrange;
    if (typeof layout !== 'string' || !(layout in LAYOUTS)) return 'Each page needs a layout: one, two, three, spread or blank.';
    const n = LAYOUTS[layout as Layout];
    if (!Array.isArray(photos) || photos.length > 3 || !photos.every((id) => id === null || (Number.isInteger(id) && id > 0))) return 'Each page lists its photographs by number.';
    const page: ZinePage = { layout: layout as Layout, photos: Array.from({ length: n }, (_, i) => (photos[i] as number | null | undefined) ?? null) };
    if (text !== undefined && text !== null) {
      const t = text as Row;
      if (typeof t.on !== 'boolean' || typeof t.body !== 'string' || t.body.length > MAX_TEXT || !POS.includes(t.pos as string) || !FONTS.includes(t.font as string)) return `Page text is on or off, up to ${MAX_TEXT} characters, at the top, middle or bottom, in serif or mono.`;
      page.text = { on: t.on, body: t.body, pos: t.pos as PageText['pos'], font: t.font as PageText['font'] };
    }
    if (arrange !== undefined && arrange !== null) { if (!ARRANGE.includes(arrange as string)) return 'Three photos go portraits-top or landscape-top.'; page.arrange = arrange as Arrange; }
    out.push(page);
  }
  return out;
}

const px = (mm: number) => Math.round((mm / 25.4) * DPI);
type Box = [number, number, number, number];

/**
 * Where two photographs go on one page of W × H: one above the other, or side by side, whichever shows more of them (two landscapes
 * stack, two portraits sit side by side; a missing one counts as square). The margin is round the page and between them. [left, top, width, height].
 */
export function pairBoxes(a: { w: number; h: number }, b: { w: number; h: number }, W: number, H: number, m: number): Box[] {
  const area = (cw: number, ch: number) => [a, b].reduce((n, p) => { const k = Math.min(cw / p.w, ch / p.h); return n + p.w * p.h * k * k; }, 0);
  const sw = W - 2 * m, sh = Math.floor((H - 3 * m) / 2), bw = Math.floor((W - 3 * m) / 2), bh = H - 2 * m;
  return area(sw, sh) >= area(bw, bh) ? [[m, m, sw, sh], [m, 2 * m + sh, sw, sh]] : [[m, m, bw, bh], [2 * m + bw, m, bw, bh]];
}

/** Three photographs: two portraits side by side in one half, a landscape across the other. [portrait, portrait, landscape]. */
export function threeBoxes(W: number, H: number, m: number, arrange: Arrange = 'portraits-top'): Box[] {
  const h = Math.floor((H - 3 * m) / 2), bw = Math.floor((W - 3 * m) / 2), sw = W - 2 * m;
  const pt = arrange === 'landscape-top' ? 2 * m + h : m, lt = arrange === 'landscape-top' ? m : 2 * m + h;
  return [[m, pt, bw, h], [2 * m + bw, pt, bw, h], [m, lt, sw, h]];
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const isDark = (hex: string) => { const n = parseInt(hex.replace('#', ''), 16); const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255; return 0.2126 * r + 0.7152 * g + 0.0722 * b < 128; };
/**
 * A page's text as an SVG layer, centred, wrapped to the page, with a band of the paper colour behind it when it sits over a photo.
 * Matches the editor: serif at 12% of the page width, mono (uppercase, tracked) at 5.2%, 9% / 8% in from the edges.
 * Fonts: Instrument Serif and IBM Plex Mono if installed on the server (fontconfig), else Georgia / monospace.
 */
export function textLayer(t: PageText, W: number, H: number, bg: string, band: boolean, scale = 1): Buffer | null {
  if (!t.on || !t.body.trim()) return null;
  const serif = t.font !== 'mono', fs = Math.round(W * (serif ? 0.12 : 0.052) * scale), lh = Math.round(fs * (scale < 1 ? 1.3 : 1.1));
  const charW = fs * (serif ? 0.46 : 0.66), perLine = Math.max(4, Math.floor((W * 0.84) / charW));
  const lines: string[] = [];
  for (const para of (serif ? t.body : t.body.toUpperCase()).split('\n')) {
    let cur = '';
    for (const w of para.trim().split(/\s+/).filter(Boolean)) { if (cur && (cur + ' ' + w).length > perLine) { lines.push(cur); cur = w; } else cur = cur ? `${cur} ${w}` : w; }
    if (cur) lines.push(cur);
  }
  if (!lines.length) return null;
  const block = lines.length * lh, padY = Math.round(H * 0.09);
  const top = t.pos === 'top' ? padY : t.pos === 'middle' ? Math.round((H - block) / 2) : H - padY - block;
  const ink = isDark(bg) ? '#ffffff' : '#1a1a1a', widest = Math.max(...lines.map((l) => l.length)) * charW;
  const family = serif ? "'Instrument Serif', Georgia, serif" : "'IBM Plex Mono', monospace";
  const rect = band ? `<rect x="${Math.round((W - widest) / 2 - fs * 0.5)}" y="${Math.round(top - fs * 0.25)}" width="${Math.round(widest + fs)}" height="${Math.round(block + fs * 0.5)}" fill="${bg}"/>` : '';
  const tspans = lines.map((l, k) => `<text x="${W / 2}" y="${Math.round(top + k * lh + fs * 0.85)}" text-anchor="middle" font-family="${family}" font-size="${fs}" letter-spacing="${serif ? 0 : Math.round(fs * 0.06)}" fill="${ink}">${esc(l)}</text>`).join('');
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">${rect}${tspans}</svg>`);
}

/** One printed page as a JPEG. `src` is the laid-out page it comes from (for text and three-photo arrangement). */
export async function renderPage(p: Printed, size: PageSize, marginPct: number, file: (id: number | null) => string | null, bg = '#ffffff', src?: ZinePage): Promise<Buffer> {
  const W = px(SIZES[size][0]), H = px(SIZES[size][1]), m = Math.round((W * marginPct) / 100);
  const layers = await photoLayers(p, W, H, m, file, src);
  // Text sits on a page, or on the left page of a spread.
  if (src?.text && p.layout !== 'right') { const t = textLayer(src.text, W, H, bg, src.photos.some((x) => x != null)); if (t) layers.push({ input: t, left: 0, top: 0 }); }
  return sharp({ create: { width: W, height: H, channels: 3, background: bg } }).composite(layers).jpeg({ quality: 88 }).toBuffer();
}

/** A page's photographs, laid out in a W × H box with margin m round them, as layers placed from its top left corner. */
async function photoLayers(p: Printed, W: number, H: number, m: number, file: (id: number | null) => string | null, src?: ZinePage): Promise<OverlayOptions[]> {
  const layers: OverlayOptions[] = [];
  const fit = async (id: number | null, w: number, h: number, left: number, top: number) => {
    const f = file(id);
    if (!f || w < 1 || h < 1) return;
    const img = await sharp(f).resize({ width: w, height: h, fit: 'inside' }).toBuffer({ resolveWithObject: true });
    layers.push({ input: img.data, left: left + Math.round((w - img.info.width) / 2), top: top + Math.round((h - img.info.height) / 2) });
  };
  if (p.layout === 'left' || p.layout === 'right') {
    // The spread is made once across both pages inside the outer margin, and this page is its half: the halves meet at the fold, borderless only there.
    const f = file(p.photos[0]), half = W - m, h = H - 2 * m;
    if (f && half > 0 && h > 0) {
      const wide = await sharp(f).resize({ width: half * 2, height: h, fit: 'cover' }).toBuffer();
      layers.push({ input: await sharp(wide).extract({ left: p.layout === 'left' ? 0 : half, top: 0, width: half, height: h }).toBuffer(), left: p.layout === 'left' ? m : 0, top: m });
    }
  }
  if (p.layout === 'one') await fit(p.photos[0], W - 2 * m, H - 2 * m, m, m);
  if (p.layout === 'two') {
    const dims = async (id: number | null) => { const f = file(id); if (!f) return { w: 1, h: 1 }; const meta = await sharp(f).metadata(); return { w: meta.width ?? 1, h: meta.height ?? 1 }; };
    const boxes = pairBoxes(await dims(p.photos[0]), await dims(p.photos[1]), W, H, m);
    for (const k of [0, 1]) await fit(p.photos[k], boxes[k][2], boxes[k][3], boxes[k][0], boxes[k][1]);
  }
  if (p.layout === 'three') {
    const boxes = threeBoxes(W, H, m, src?.arrange);
    for (const k of [0, 1, 2]) await fit(p.photos[k], boxes[k][2], boxes[k][3], boxes[k][0], boxes[k][1]);
  }
  return layers;
}

/** The share of a calendar page its photographs take; the month's dates fill the rest. */
export const CALENDAR_PHOTO = 0.6;
const WEEKDAYS = { mon: ['M', 'T', 'W', 'T', 'F', 'S', 'S'], sun: ['S', 'M', 'T', 'W', 'T', 'F', 'S'] };
/** Where the 1st falls (0 = first column) and how many days the month has. Six rows always fit. */
export function monthCells(year: number, month: number, weekStart: 'mon' | 'sun') {
  const first = new Date(Date.UTC(year, month, 1)).getUTCDay();
  return { offset: weekStart === 'mon' ? (first + 6) % 7 : first, days: new Date(Date.UTC(year, month + 1, 0)).getUTCDate() };
}
export const monthName = (month: number) => new Intl.DateTimeFormat('en-GB', { month: 'long', timeZone: 'UTC' }).format(new Date(Date.UTC(2000, month, 1)));
/** A month's dates as an SVG of w × h: its name and year, the days of the week, then the dates in six rows. As the editor draws it. */
export function monthGrid(year: number, month: number, weekStart: 'mon' | 'sun', w: number, h: number, ink: string): Buffer {
  const { offset, days } = monthCells(year, month, weekStart);
  const head = h * 0.2, dayRow = h * 0.09, cellW = w / 7, cellH = (h - head - dayRow) / 6;
  const serifF = "'Instrument Serif', Georgia, serif", monoF = "'IBM Plex Mono', monospace";
  const num = Math.round(Math.min(cellH * 0.42, cellW * 0.3)), small = Math.round(dayRow * 0.45);
  const parts = [
    `<text x="0" y="${Math.round(head * 0.72)}" font-family="${serifF}" font-size="${Math.round(head * 0.66)}" fill="${ink}">${monthName(month)}</text>`,
    `<text x="${w}" y="${Math.round(head * 0.72)}" text-anchor="end" font-family="${monoF}" font-size="${Math.round(head * 0.24)}" letter-spacing="${Math.round(head * 0.02)}" fill="${ink}">${year}</text>`,
    ...WEEKDAYS[weekStart].map((d, c) => `<text x="${Math.round((c + 1) * cellW - cellW * 0.12)}" y="${Math.round(head + dayRow * 0.7)}" text-anchor="end" font-family="${monoF}" font-size="${small}" fill="${ink}" fill-opacity="0.6">${d}</text>`),
    ...Array.from({ length: 6 }, (_, r) => `<rect x="0" y="${Math.round(head + dayRow + r * cellH)}" width="${w}" height="${Math.max(1, Math.round(h / 500))}" fill="${ink}" fill-opacity="0.22"/>`),
    ...Array.from({ length: days }, (_, d) => { const k = offset + d, c = k % 7, r = Math.floor(k / 7); return `<text x="${Math.round((c + 1) * cellW - cellW * 0.12)}" y="${Math.round(head + dayRow + r * cellH + num * 1.25)}" text-anchor="end" font-family="${monoF}" font-size="${num}" fill="${ink}">${d + 1}</text>`; }),
  ];
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${Math.round(w)}" height="${Math.round(h)}">${parts.join('')}</svg>`);
}

/** One calendar page as a JPEG: the cover (entry 0) like a zine page, a month with its photographs above its dates. */
export async function renderCalendarPage(entry: number, page: ZinePage, size: PageSize, marginPct: number, file: (id: number | null) => string | null, bg: string, opts: ZineOptions): Promise<Buffer> {
  const p: Printed = { layout: page.layout, photos: page.photos, entry };
  if (entry === 0) return renderPage(p, size, marginPct, file, bg, page);
  const W = px(SIZES[size][0]), H = px(SIZES[size][1]), m = Math.round((W * marginPct) / 100), top = Math.round(H * CALENDAR_PHOTO);
  const layers = await photoLayers(p, W, top, m, file, page);
  const gm = Math.max(m, Math.round(W * 0.06)), { year, month } = monthOf(opts.start ?? defaultStart(), entry);
  const gw = W - 2 * gm, gh = H - top - gm - Math.round(gm * 0.4);
  if (gw > 10 && gh > 10) layers.push({ input: monthGrid(year, month, opts.weekStart ?? 'mon', gw, gh, isDark(bg) ? '#ffffff' : '#1a1a1a'), left: gm, top: top + Math.round(gm * 0.4) });
  return sharp({ create: { width: W, height: H, channels: 3, background: bg } }).composite(layers).jpeg({ quality: 88 }).toBuffer();
}

/** A postcard's back: the message on the left (the page's text, smaller), a line down the middle, a stamp box and address lines on the right. */
export async function renderPostcardBack(page: ZinePage, size: PageSize, bg: string): Promise<Buffer> {
  const W = px(SIZES[size][0]), H = px(SIZES[size][1]), pad = Math.round(W * 0.06), ink = isDark(bg) ? '#ffffff' : '#1a1a1a', line = Math.max(2, Math.round(W / 900));
  const sw = Math.round(W * 0.13), sh = Math.round(sw * 1.2), lx = Math.round(W / 2 + pad * 0.6);
  const lines = [0, 1, 2, 3].map((k) => Math.round(H * 0.46 + k * ((H - pad - H * 0.46) / 3.4)));
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><rect x="${Math.round(W / 2 - line / 2)}" y="${pad}" width="${line}" height="${H - 2 * pad}" fill="${ink}" fill-opacity="0.35"/>`
    + `<rect x="${W - pad - sw}" y="${pad}" width="${sw}" height="${sh}" fill="none" stroke="${ink}" stroke-opacity="0.45" stroke-width="${line}" stroke-dasharray="${line * 4} ${line * 3}"/>`
    + lines.map((y) => `<rect x="${lx}" y="${y}" width="${W - pad - lx}" height="${line}" fill="${ink}" fill-opacity="0.35"/>`).join('') + '</svg>';
  const layers: OverlayOptions[] = [{ input: Buffer.from(svg), left: 0, top: 0 }];
  const t = page.text && textLayer(page.text, Math.round(W / 2), H, bg, false, 0.45);
  if (t) layers.push({ input: t, left: 0, top: 0 });
  return sharp({ create: { width: W, height: H, channels: 3, background: bg } }).composite(layers).jpeg({ quality: 88 }).toBuffer();
}

/** Two faces side by side on one sheet (a folded card's outside or inside), with small fold marks at the top and bottom of the middle. */
export async function sideBySide(left: Buffer, right: Buffer, W: number, H: number, marks: boolean): Promise<{ data: Buffer; w: number; h: number }> {
  const tick = Math.round(H * 0.025), lw = Math.max(2, Math.round(W / 900));
  const fold = marks ? [0, H - tick].map((top) => ({ input: { create: { width: lw, height: tick, channels: 3 as const, background: '#9a9a9a' } }, left: W - Math.round(lw / 2), top })) : [];
  const data = await sharp({ create: { width: W * 2, height: H, channels: 3, background: '#ffffff' } }).composite([{ input: left, left: 0, top: 0 }, { input: right, left: W, top: 0 }, ...fold]).jpeg({ quality: 88 }).toBuffer();
  return { data, w: W * 2, h: H };
}

/** The 8 pages (in reading order) laid on one sheet for folding, as FOLD_ORDER says, the top row turned upside down. */
export async function imposeFold(pages: Buffer[], pw: number, ph: number, bg = '#ffffff'): Promise<{ data: Buffer; w: number; h: number }> {
  const layers = await Promise.all(FOLD_ORDER.flatMap((row, r) => row.map(async (n, c) => {
    const page = pages[n - 1];
    const input = page ? (r === 0 ? await sharp(page).rotate(180).toBuffer() : page) : await sharp({ create: { width: pw, height: ph, channels: 3, background: bg } }).png().toBuffer();
    return { input, left: c * pw, top: r * ph };
  })));
  // The one cut: along the middle of the sheet, across the centre two pages' width. A thin grey line, gone once cut.
  const cut = { input: { create: { width: pw * 2, height: Math.max(2, Math.round(ph / 600)), channels: 3 as const, background: '#9a9a9a' } }, left: pw, top: ph - Math.max(1, Math.round(ph / 1200)) };
  const data = await sharp({ create: { width: pw * 4, height: ph * 2, channels: 3, background: '#ffffff' } }).composite([...layers, cut]).jpeg({ quality: 88 }).toBuffer();
  return { data, w: pw * 4, h: ph * 2 };
}

/** A PDF with one full-page JPEG on each page. */
export function pdfOf(jpegs: { data: Buffer; w: number; h: number }[], ptW: number, ptH: number): Buffer {
  const chunks: Buffer[] = [], offsets: number[] = [];
  let length = 0;
  const put = (b: Buffer | string) => { const buf = typeof b === 'string' ? Buffer.from(b, 'latin1') : b; chunks.push(buf); length += buf.length; };
  const obj = (n: number, body: (Buffer | string)[]) => { offsets[n] = length; put(`${n} 0 obj\n`); body.forEach(put); put('\nendobj\n'); };
  put('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n');
  const n = jpegs.length, pageObj = (i: number) => 3 + i * 3;
  obj(1, ['<< /Type /Catalog /Pages 2 0 R >>']);
  obj(2, [`<< /Type /Pages /Count ${n} /Kids [${jpegs.map((_, i) => `${pageObj(i)} 0 R`).join(' ')}] >>`]);
  const W = ptW.toFixed(2), H = ptH.toFixed(2);
  jpegs.forEach((j, i) => {
    const p = pageObj(i), img = p + 1, content = p + 2, draw = `q ${W} 0 0 ${H} 0 0 cm /Im Do Q`;
    obj(p, [`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /XObject << /Im ${img} 0 R >> >> /Contents ${content} 0 R >>`]);
    obj(img, [`<< /Type /XObject /Subtype /Image /Width ${j.w} /Height ${j.h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${j.data.length} >>\nstream\n`, j.data, '\nendstream']);
    obj(content, [`<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`]);
  });
  const xref = length, count = 3 + n * 3;
  put(`xref\n0 ${count}\n0000000000 65535 f \n${Array.from({ length: count - 1 }, (_, i) => `${String(offsets[i + 1]).padStart(10, '0')} 00000 n \n`).join('')}`);
  put(`trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return Buffer.concat(chunks);
}

type ZineRow = { id: number; kind: Kind; colour: string; name: string; page_size: PageSize; margin: number; pages: string; page_count: number; candidates: string; options: string; stage: Stage; created_at: string; updated_at: string };
const readOptions = (s: string | undefined): ZineOptions => { try { const o = parseOptions(JSON.parse(s ?? '{}')); return typeof o === 'string' ? {} : o; } catch { return {}; } };
/** A new calendar's or card's pages from the photographs picked: a calendar's months take them in order and its cover the thirteenth
 *  (or the first again), with the year on it; a card's front takes the first, the rest starts empty with room to write. */
function startPages(kind: Kind, size: string, ids: number[], start: string): ZinePage[] {
  const blank = (body = ''): ZinePage => ({ layout: 'blank', photos: [], text: { on: true, body, pos: 'middle', font: 'serif' } });
  if (kind === 'calendar') return [{ layout: 'one', photos: [ids[12] ?? ids[0] ?? null], text: { on: true, body: start.slice(0, 4), pos: 'bottom', font: 'serif' } }, ...Array.from({ length: 12 }, (_, i): ZinePage => ({ layout: 'one', photos: [ids[i] ?? null] }))];
  return [{ layout: 'one', photos: [ids[0] ?? null] }, ...(isFolded(size) ? [{ layout: 'blank', photos: [] } as ZinePage, blank(), { layout: 'blank', photos: [] } as ZinePage] : [blank()])];
}
const readPages = (s: string): ZinePage[] => { try { const p = parsePages(JSON.parse(s)); return typeof p === 'string' ? [] : p; } catch { return []; } };
const readIds = (s: string): number[] => { try { const v = JSON.parse(s); return Array.isArray(v) ? v.filter((id) => Number.isInteger(id) && id > 0) : []; } catch { return []; } };
/** Photograph numbers from a request: whole and positive, each once, at most `max`; null when it is not a list. */
export const parseIds = (v: unknown, max = MAX_CANDIDATES): number[] | null => (Array.isArray(v) ? [...new Set(v.filter((id): id is number => Number.isInteger(id) && id > 0))].slice(0, max) : null);
/** `count` pages laid out as one photograph each, empty: a new zine of that length. */
const emptyPages = (count: number): ZinePage[] => Array.from({ length: count }, () => ({ layout: 'one', photos: [null] }));

/** A carousel's slides as JPEGs, in order. */
export async function carouselSlides(x: Ctx, z: { pages: string; page_size: string; margin: number; colour: string }): Promise<Buffer[]> {
  const live = new Set((x.db.prepare('SELECT id FROM photos WHERE missing = 0').all() as { id: number }[]).map((r) => r.id));
  const file = (id: number | null) => { if (id == null || !live.has(id)) return null; const f = derivPath(x.cfg, id, 'preview'); return fs.existsSync(f) ? f : null; };
  const pages = readPages(z.pages), out: Buffer[] = [];
  for (const p of printedPages(pages, 0, 'carousel')) out.push(await renderPage(p, z.page_size as PageSize, z.margin, file, `#${z.colour}`, p.entry != null ? pages[p.entry] : undefined));
  return out;
}

export function registerZines(app: FastifyInstance, x: Ctx) {
  const { db, cfg, num, notFound } = x;
  // A photograph taken out of Frames drops out of the candidates (its page slot just shows empty).
  const dto = (z: ZineRow) => {
    const pages = readPages(z.pages), ids = readIds(z.candidates);
    const live = ids.length ? new Set((db.prepare(`SELECT id FROM photos WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids) as { id: number }[]).map((r) => r.id)) : new Set<number>();
    return { id: z.id, kind: z.kind, colour: z.colour, name: z.name, pageSize: z.page_size, margin: z.margin, pages, pageCount: z.page_count, options: readOptions(z.options), candidates: ids.filter((id) => live.has(id)), printedCount: printedPages(pages, z.page_count, z.kind).length, coverId: pages.flatMap((p) => p.photos).find((id) => id != null) ?? (z.kind === 'set' ? ids.find((id) => live.has(id)) ?? null : null), stage: z.stage ?? 'progress', ...(z.kind === 'set' ? { orientation: orientationOf(z.options) } : {}), createdAt: z.created_at, updatedAt: z.updated_at };
  };
  const get = (id: unknown) => db.prepare('SELECT * FROM zines WHERE id = ?').get(num(id)) as ZineRow | undefined;
  const name = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 120) : null);

  app.get('/api/zines', async () => (db.prepare('SELECT * FROM zines ORDER BY updated_at DESC, id DESC').all() as ZineRow[]).map(dto));
  app.post('/api/zines', async (req, rep) => {
    const b = (req.body ?? {}) as Row;
    const kind = b.kind === undefined ? 'zine' : b.kind;
    if (!KINDS.includes(kind as Kind)) return rep.code(400).send({ error: 'Make a zine, a carousel, a notebook, a calendar, a card or a set.' });
    const carousel = kind === 'carousel', notebook = kind === 'notebook';
    const count = kind !== 'zine' ? 0 : b.pageCount === undefined ? 8 : b.pageCount;
    if (kind === 'zine' && !PAGE_COUNTS.includes(count as 8)) return rep.code(400).send({ error: 'A zine has 8, 16 or 24 pages.' });
    const size = b.pageSize === undefined ? ({ carousel: '4:5', notebook: 'a6', zine: 'a3-fold', calendar: 'a4', card: 'postcard', set: 'a5' } as Record<Kind, string>)[kind as Kind] : b.pageSize;
    if (typeof size !== 'string' || !sizeOk(kind as Kind, size)) return rep.code(400).send({ error: sizeError(kind as Kind) });
    if (SHEETS[size as PageSize] && count !== 8) return rep.code(400).send({ error: 'A zine folded from one sheet has 8 pages.' });
    // The chosen photographs become candidates to lay out, as in a composition. A zine's pages start empty; a carousel starts with one
    // slide a photograph, in the order they were picked, since that order is usually the point. So does a notebook, a page pair a photograph.
    const opts = b.options === undefined ? {} : parseOptions(b.options);
    if (typeof opts === 'string') return rep.code(400).send({ error: opts });
    if (kind === 'calendar') opts.start ??= defaultStart();
    const ids = parseIds(b.photoIds) ?? [];
    const pages = carousel || notebook ? ids.slice(0, carousel ? MAX_SLIDES : MAX_PAGES).map((id): ZinePage => ({ layout: 'one', photos: [id] })) : kind === 'zine' ? emptyPages(count as number) : kind === 'set' ? [] : startPages(kind as Kind, size, ids, opts.start ?? '');
    const now = new Date().toISOString();
    const id = Number(db.prepare('INSERT INTO zines(kind, name, page_size, margin, pages, page_count, candidates, options, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(kind, name(b.name) ?? `Untitled ${kind}`, size, carousel ? 5 : 6, JSON.stringify(pages), count, JSON.stringify(ids), JSON.stringify(opts), now, now).lastInsertRowid);
    return rep.code(201).send(dto(get(id)!));
  });
  app.get('/api/zines/:id', async (req, rep) => { const z = get((req.params as Row).id); return z ? dto(z) : notFound(rep); });
  app.put('/api/zines/:id', async (req, rep) => {
    const z = get((req.params as Row).id);
    if (!z) return notFound(rep);
    const b = (req.body ?? {}) as Row, set: Partial<ZineRow> = {};
    if (b.stage !== undefined) { if (!STAGES.includes(b.stage as Stage)) return rep.code(400).send({ error: 'The stage is progress, review or done.' }); set.stage = b.stage as Stage; }
    // Done is read-only, as for a composition: move it back to Progress or Review first.
    const editing = Object.keys(b).some((k) => k !== 'stage');
    if (editing && (set.stage ?? z.stage) === 'done') return rep.code(409).send({ error: `This ${z.kind} is done. Choose Progress or Review to change it.` });
    if (b.name !== undefined) { const n = name(b.name); if (!n) return rep.code(400).send({ error: `Give the ${z.kind} a name.` }); set.name = n; }
    if (b.pageSize !== undefined) { if (typeof b.pageSize !== 'string' || !sizeOk(z.kind, b.pageSize)) return rep.code(400).send({ error: sizeError(z.kind) }); set.page_size = b.pageSize as PageSize; }
    if (b.colour !== undefined) { const c = typeof b.colour === 'string' ? b.colour.replace(/^#/, '').toLowerCase() : ''; if (!/^[0-9a-f]{6}$/.test(c)) return rep.code(400).send({ error: 'The colour must be six hex digits, like ffffff.' }); set.colour = c; }
    if (b.margin !== undefined) { if (typeof b.margin !== 'number' || !Number.isFinite(b.margin) || b.margin < 0 || b.margin > 20) return rep.code(400).send({ error: 'The margin must be from 0 to 20 per cent.' }); set.margin = b.margin; }
    if (b.pages !== undefined) {
      const p = parsePages(b.pages);
      if (typeof p === 'string') return rep.code(400).send({ error: p });
      if (z.kind === 'set' && p.length) return rep.code(400).send({ error: 'A set has no pages, only its photographs.' });
      if (z.kind === 'notebook' && p.some((x) => x.layout !== 'one')) return rep.code(400).send({ error: 'A notebook page holds one photograph.' });
      if ((z.kind === 'calendar' || z.kind === 'card') && p.some((x) => x.layout === 'spread')) return rep.code(400).send({ error: `A ${z.kind} has no spreads.` });
      set.pages = JSON.stringify(p);
    }
    if (b.pageCount !== undefined) { if (z.kind !== 'zine' || !PAGE_COUNTS.includes(b.pageCount as 8)) return rep.code(400).send({ error: 'A zine has 8, 16 or 24 pages.' }); set.page_count = b.pageCount as number; }
    if (b.options !== undefined) { if (z.kind !== 'calendar') return rep.code(400).send({ error: 'Only a calendar has options.' }); const o = parseOptions(b.options); if (typeof o === 'string') return rep.code(400).send({ error: o }); set.options = JSON.stringify({ ...readOptions(z.options), ...o }); }
    if (b.orientation !== undefined) {
      if (z.kind !== 'set') return rep.code(400).send({ error: 'Only an image set has an orientation.' });
      if (!ORIENTATIONS.includes(b.orientation as 'mixed')) return rep.code(400).send({ error: 'The orientation is portrait, landscape or mixed.' });
      set.options = JSON.stringify({ orientation: b.orientation });
    }
    if (b.candidates !== undefined) { const c = parseIds(b.candidates); if (!c) return rep.code(400).send({ error: 'List the candidates by photograph number.' }); set.candidates = JSON.stringify(c); }
    // Adding photographs (from Add to… Zine) puts them at the end of the candidates.
    if (b.addCandidates !== undefined) { const c = parseIds(b.addCandidates); if (!c) return rep.code(400).send({ error: 'List the photographs by number.' }); set.candidates = JSON.stringify([...new Set([...readIds(set.candidates ?? z.candidates), ...c])].slice(0, MAX_CANDIDATES)); }
    const next = { ...z, ...set, updated_at: new Date().toISOString() };
    if (next.kind === 'carousel' && printedPages(readPages(next.pages), 0, 'carousel').length > MAX_SLIDES) return rep.code(400).send({ error: `A carousel holds ${MAX_SLIDES} slides.` });
    // A calendar or card always has the same pages; a card changed between postcard and folded comes with its new pages.
    const fixed = fixedPages(next.kind, next.page_size);
    if (fixed && readPages(next.pages).length !== fixed) return rep.code(400).send({ error: next.kind === 'calendar' ? 'A calendar has a cover and twelve months.' : isFolded(next.page_size) ? 'A folded card has a front, an inside left and right, and a back. Send its pages with the size.' : 'A postcard has a front and a back. Send its pages with the size.' });
    if (SHEETS[next.page_size] && next.page_count !== 8) return rep.code(400).send({ error: 'A zine folded from one sheet has 8 pages.' });
    if (next.page_count && printedPages(readPages(next.pages), next.page_count).length > next.page_count)
      return rep.code(400).send({ error: `That needs more than ${next.page_count} pages. Remove a page, or choose more pages.` });
    db.prepare('UPDATE zines SET name = ?, page_size = ?, margin = ?, colour = ?, pages = ?, page_count = ?, candidates = ?, options = ?, stage = ?, updated_at = ? WHERE id = ?').run(next.name, next.page_size, next.margin, next.colour, next.pages, next.page_count, next.candidates, next.options ?? '{}', next.stage ?? 'progress', next.updated_at, z.id);
    return dto(next);
  });
  app.delete('/api/zines/:id', async (req, rep) => {
    const id = num((req.params as Row).id);
    if (!db.prepare('DELETE FROM zines WHERE id = ?').run(id).changes) return notFound(rep);
    forgetBufferSlides(cfg, id);
    return { ok: true };
  });
  const fileOf = () => {
    const live = new Set((db.prepare('SELECT id FROM photos WHERE missing = 0').all() as { id: number }[]).map((r) => r.id));
    return (id: number | null) => { if (id == null || !live.has(id)) return null; const f = derivPath(cfg, id, 'preview'); return fs.existsSync(f) ? f : null; };
  };
  const safeName = (z: ZineRow) => z.name.replace(/[^\w .-]+/g, '_').slice(0, 80) || z.kind;
  // A carousel's slides, as a zip of JPEGs in order, ready to post.
  app.get('/api/zines/:id/zip', async (req, rep) => {
    const z = get((req.params as Row).id);
    if (!z || z.kind !== 'carousel') return notFound(rep);
    const files = (await carouselSlides(x, z)).map((data, i) => ({ name: `slide-${String(i + 1).padStart(2, '0')}.jpg`, data }));
    if (!files.length) return rep.code(404).send({ error: 'This carousel has no slides yet.' });
    return rep.type('application/zip').header('Content-Disposition', `attachment; filename="${safeName(z)}.zip"`).header('Cache-Control', 'no-store').send(zipOf(files));
  });
  app.get('/api/zines/:id/pdf', async (req, rep) => {
    const z = get((req.params as Row).id);
    if (!z || !['zine', 'calendar', 'card'].includes(z.kind)) return notFound(rep);
    const pages = readPages(z.pages), printed = printedPages(pages, z.page_count);
    const file = fileOf(), bg = `#${z.colour ?? 'ffffff'}`;
    const [mmW, mmH] = SIZES[z.page_size] ?? SIZES.a5;
    const send = (pdf: Buffer) => rep.type('application/pdf').header('Content-Disposition', `attachment; filename="${safeName(z)}.pdf"`).header('Cache-Control', 'no-store').send(pdf);
    const W = px(mmW), H = px(mmH), pt = (mm: number) => (mm / 25.4) * 72;
    if (z.kind === 'calendar') {
      const opts = readOptions(z.options), out = [];
      for (const [i, p] of pages.entries()) out.push({ data: await renderCalendarPage(i, p, z.page_size, z.margin, file, bg, opts), w: W, h: H });
      return send(pdfOf(out, pt(mmW), pt(mmH)));
    }
    if (z.kind === 'card') {
      const face = (i: number) => (pages[i] ? renderPage({ layout: pages[i].layout, photos: pages[i].photos, entry: i }, z.page_size, z.margin, file, bg, pages[i]) : renderPage({ layout: 'blank', photos: [], entry: null }, z.page_size, z.margin, file, bg));
      if (!isFolded(z.page_size)) return send(pdfOf([{ data: await face(0), w: W, h: H }, { data: await renderPostcardBack(pages[1] ?? { layout: 'blank', photos: [] }, z.page_size, bg), w: W, h: H }], pt(mmW), pt(mmH)));
      // A folded card on two sheets, printed on both sides (flip on the short edge): outside [back | front], inside [left | right].
      const sheets = [await sideBySide(await face(3), await face(0), W, H, true), await sideBySide(await face(1), await face(2), W, H, false)];
      return send(pdfOf(sheets, pt(mmW * 2), pt(mmH)));
    }
    // shortcut: the whole PDF is built in memory (about 1 MB a page at 300 dpi); stream it page by page if zines grow past ~200 pages.
    const jpegs = [];
    for (const p of printed) jpegs.push({ data: await renderPage(p, z.page_size, z.margin, file, bg, p.entry != null ? pages[p.entry] : undefined), w: px(mmW), h: px(mmH) });
    const sheet = SHEETS[z.page_size];
    return send(sheet ? pdfOf([await imposeFold(jpegs.map((j) => j.data), px(mmW), px(mmH), bg)], pt(sheet[0]), pt(sheet[1])) : pdfOf(jpegs, pt(mmW), pt(mmH)));
  });
}
