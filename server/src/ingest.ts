import { startImport, importOutcome, finishImport } from './importRuns.js';
import { discoverPhotoGear } from './gearDiscoveries.js';
import { policyOf, runtime } from './policy.js';
import { addDays, intervalDays } from './schedule.js';
import { loadSettings, previewSpec } from './settings.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { applyGear } from './gear.js';
import exifr from 'exifr';
import sharp from 'sharp';
import { analyseLocal, dHash } from './analysis.js';
import { pruneEmptyShoots, unsortedShootId, type DB } from './db.js';
import { rawInfo, rawToJpeg, type RawInfo } from './raw.js';
import { findSidecar, readSidecar, type XmpData } from './xmp.js';

export const RAW_EXT = new Set(['.raf', '.cr2', '.cr3', '.nef', '.arw', '.dng', '.orf', '.rw2']);
export const IMAGE_EXT = new Set([...RAW_EXT, '.jpg', '.jpeg', '.png', '.tif', '.tiff']);

export type Cfg = { libraries: string[]; dataDir: string; /** Folders to leave out: other people's libraries under a shared root. */ skip?: string[] };

export const internalDir = (cfg: Cfg) => path.join(cfg.dataDir, 'originals');

export function derivPath(cfg: Cfg, id: number, kind: 'thumb' | 'preview') {
  return path.join(cfg.dataDir, 'derivatives', String(id), `${kind}.jpg`);
}

function* walk(dir: string, skip: string[] = []): Generator<string> {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    // Symlinks are skipped on purpose: a link must not pull in files from outside the library.
    if (e.isDirectory()) { if (!skip.includes(p)) yield* walk(p, skip); }
    else if (e.isFile() && IMAGE_EXT.has(path.extname(e.name).toLowerCase())) yield p;
  }
}

/** Files on disk that are not in the database yet, grouped by library folder. */
/** The folders a scan reads: all of them, or with Local storage switched off only the cloud copies (library folders and uploads are left alone). */
export function libsToRead(db: DB, cfg: Cfg): string[] {
  const sys = (db as unknown as { sys?: DB }).sys;
  if (!sys || policyOf(sys).localOn) return cfg.libraries;
  const cloud = path.join(cfg.dataDir, 'cloud') + path.sep;
  return cfg.libraries.filter((l) => (l + path.sep).startsWith(cloud));
}
export function pending(db: DB, cfg: Cfg) {
  const known = new Set([
    ...(db.prepare('SELECT path FROM photos').all() as { path: string }[]).map((r) => r.path),
    ...(db.prepare('SELECT path FROM duplicates').all() as { path: string }[]).map((r) => r.path),
    ...(db.prepare('SELECT path FROM removed').all() as { path: string }[]).map((r) => r.path),
  ]);
  const files: string[] = [];
  const skip = cfg.skip ?? [];
  for (const lib of libsToRead(db, cfg)) for (const f of walk(lib, skip)) if (!known.has(f)) files.push(f);
  const folders = new Map<string, number>();
  for (const f of files) {
    const lib = cfg.libraries.find((l) => f.startsWith(l + path.sep))!; // (every pending file is in one of the folders read)
    const rel = path.relative(lib, path.dirname(f));
    const key = path.join(path.basename(lib), rel) || path.basename(lib);
    folders.set(key, (folders.get(key) ?? 0) + 1);
  }
  return { files, count: files.length, folders: [...folders].map(([folder, n]) => ({ folder, count: n })) };
}

export function hashFile(p: string): Promise<string> {
  return new Promise((res, rej) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(p).on('data', (d) => h.update(d)).on('end', () => res(h.digest('hex'))).on('error', rej);
  });
}

const fmtDate = (d: Date) => d.toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric' });
const titleFromFile = (f: string) => path.basename(f, path.extname(f)).replace(/[_-]+/g, ' ');

type Meta = Record<string, any>;
async function exif(file: string): Promise<Meta> {
  let x: Meta = {};
  try {
    x = (await exifr.parse(file, { tiff: true, exif: true, gps: true, iptc: true, translateValues: true, mergeOutput: true })) ?? {};
  } catch { /* some formats exifr cannot read; ExifTool below covers RAW */ }
  if (RAW_EXT.has(path.extname(file).toLowerCase())) {
    // ExifTool reads every camera maker's RAW format. It only fills in what exifr could not find.
    const info = await rawInfo(file);
    if (info) for (const [k, v] of Object.entries(info.meta)) if (v !== undefined && (x[k] === undefined || x[k] === null)) x[k] = v;
  }
  return x;
}
const arr = (v: unknown): string[] => (Array.isArray(v) ? v : v ? [v] : []).map((s) => String(s).trim()).filter(Boolean);

/**
 * Applies metadata that came from outside Frames (IPTC in the file, an XMP sidecar).
 * Rules: what the user typed always wins. External values only fill blanks, and when they differ
 * from something the user wrote, the difference is recorded as a conflict for the user to decide.
 * Tags are only ever added, never removed.
 */
export function applyExternal(db: DB, id: number, ext: { title?: string; description?: string; keywords?: string[]; rating?: number | null; place?: string }, source: 'xmp' | 'iptc') {
  const p = db.prepare('SELECT title, title_user, description, desc_source, place FROM photos WHERE id = ?').get(id) as { title: string; title_user: number; description: string; desc_source: string; place: string } | undefined;
  if (!p) return;
  for (const k of ext.keywords ?? []) {
    const name = k.toLowerCase().slice(0, 60);
    if (name) db.prepare("INSERT OR IGNORE INTO tags(photo_id, name, source, accepted, kind) VALUES(?, ?, ?, 1, 'tag')").run(id, name, source);
  }
  const conflict = (field: string, mine: string, theirs: string) => db.prepare('INSERT OR REPLACE INTO xmp_conflicts(photo_id, field, mine, theirs) VALUES(?, ?, ?, ?)').run(id, field, mine, theirs);
  const clear = (field: string) => db.prepare('DELETE FROM xmp_conflicts WHERE photo_id = ? AND field = ?').run(id, field);
  if (ext.title) {
    if (!p.title_user) db.prepare('UPDATE photos SET title = ? WHERE id = ?').run(ext.title.slice(0, 200), id);
    else if (ext.title !== p.title) conflict('title', p.title, ext.title);
    else clear('title');
  }
  if (ext.description) {
    if (p.desc_source === 'user') { if (ext.description !== p.description) conflict('description', p.description, ext.description); else clear('description'); }
    else if (source === 'xmp' || p.desc_source !== 'xmp') db.prepare('UPDATE photos SET description = ?, desc_source = ? WHERE id = ?').run(ext.description.slice(0, 2000), source, id);
  }
  if (ext.place && !p.place) db.prepare('UPDATE photos SET place = ? WHERE id = ?').run(ext.place.slice(0, 120), id);
  if (source === 'xmp' && ext.rating !== undefined) db.prepare('UPDATE photos SET xmp_rating = ? WHERE id = ?').run(ext.rating, id);
}

const sidecarSig = (file: string) => {
  const f = findSidecar(file);
  if (!f) return null;
  try { const st = fs.statSync(f); return `${Math.floor(st.mtimeMs)}-${st.size}`; } catch { return null; }
};

function importSidecar(db: DB, id: number, file: string) {
  const sig = sidecarSig(file);
  db.prepare('UPDATE photos SET xmp_sig = ? WHERE id = ?').run(sig, id);
  const x: XmpData | null = sig ? readSidecar(file) : null;
  if (x) applyExternal(db, id, x, 'xmp');
}

async function makeDerivatives(db: DB, cfg: Cfg, id: number, file: string, isRaw: boolean, info: RawInfo | null) {
  const dir = path.dirname(derivPath(cfg, id, 'thumb'));
  fs.mkdirSync(dir, { recursive: true });
  let input: string | Buffer = file;
  if (isRaw) {
    // A RAW file becomes a JPEG first (its biggest embedded preview, or developed by dcraw), and the thumbnail and
    // preview are made from that. The RAW itself is only read.
    const r = await rawToJpeg(file, info);
    if (r) input = r.jpeg;
    else {
      // No helper tools on this machine: fall back to the small thumbnail inside the file, if it has one.
      const t = await exifr.thumbnail(file).catch(() => undefined);
      if (!t) return null;
      input = Buffer.from(t);
    }
  }
  // Upright from the camera's orientation first, then any quarter turns set in Frames (sharp takes one rotation per pipeline).
  const turn = ((db.prepare('SELECT rotation FROM photos WHERE id = ?').get(id) as { rotation?: number } | undefined)?.rotation ?? 0) % 360;
  const base = turn ? sharp(await sharp(input, { failOn: 'none' }).rotate().toBuffer()).rotate(turn) : sharp(input, { failOn: 'none' }).rotate();
  const meta = await base.clone().metadata();
  await base.clone().resize({ width: 480, height: 480, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 80, mozjpeg: true }).toFile(derivPath(cfg, id, 'thumb'));
  const { px, quality } = previewSpec(db); // this person's choice, never above the server's limits
  await base.clone().resize({ width: px, height: px, fit: 'inside', withoutEnlargement: true }).jpeg({ quality, mozjpeg: true }).toFile(derivPath(cfg, id, 'preview'));
  db.prepare('UPDATE photos SET preview_spec = ? WHERE id = ?').run(`${px}:${quality}`, id);
  return meta;
}

/**
 * A photograph held only as a smaller copy of one in a cloud account (at most 4096 px on its longest side): the original's pixel size, the
 * way round the picture is, so PPI and print sizes are worked out for the original and not for the copy. Null for any other photograph.
 */
export function cloudOriginalSize(db: DB, cfg: Cfg, file: string, w: number, h: number): { w: number; h: number } | null {
  let r: { ow: number; oh: number } | undefined;
  const rel = path.relative(path.join(cfg.dataDir, 'cloud'), file);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    const [connId, ...rest] = rel.split(path.sep);
    r = db.prepare('SELECT orig_w ow, orig_h oh FROM cloud_files WHERE conn_id = ? AND rel = ? AND shrunk = 1').get(connId, rest.join('/')) as typeof r;
  } else if (path.dirname(file) === internalDir(cfg)) { // an upload kept as a smaller copy
    r = db.prepare('SELECT orig_w ow, orig_h oh FROM shrunk_uploads WHERE file = ?').get(path.basename(file)) as typeof r;
  }
  if (!r || !r.ow || !r.oh) return null;
  return (r.oh > r.ow) === (h > w) ? { w: r.ow, h: r.oh } : { w: r.oh, h: r.ow }; // the header's size, turned to match the picture
}
/** Gives photographs already kept as smaller copies the size of their originals (copies made before this was recorded for use). */
export function fixCloudSizes(db: DB, cfg: Cfg) {
  const rows = db.prepare('SELECT id, path, w, h FROM photos WHERE path LIKE ? OR path LIKE ?').all(`${path.join(cfg.dataDir, 'cloud')}${path.sep}%`, `${internalDir(cfg)}${path.sep}%`) as { id: number; path: string; w: number; h: number }[];
  const set = db.prepare('UPDATE photos SET w = ?, h = ? WHERE id = ?');
  for (const r of rows) { const o = cloudOriginalSize(db, cfg, r.path, r.w, r.h); if (o && (o.w !== r.w || o.h !== r.h)) set.run(o.w, o.h, r.id); }
}

/** Builds previews and the AI-free analysis for one photo. Safe to run again. */
export async function processPhoto(db: DB, cfg: Cfg, id: number, file: string, opts: { exifW?: number; exifH?: number; derivsOnly?: boolean } = {}) {
  const isRaw = RAW_EXT.has(path.extname(file).toLowerCase());
  const info = isRaw ? await rawInfo(file) : null;
  const meta = await makeDerivatives(db, cfg, id, file, isRaw, info).catch(() => null);
  if (!meta) return false;
  const rot = (meta.orientation ?? 1) >= 5;
  let w = rot ? meta.height : meta.width;
  let h = rot ? meta.width : meta.height;
  const orig = isRaw ? null : cloudOriginalSize(db, cfg, file, w ?? 0, h ?? 0); // a smaller copy of a cloud photograph: the original's size
  if (orig) { w = orig.w; h = orig.h; }
  const turn = ((db.prepare('SELECT rotation FROM photos WHERE id = ?').get(id) as { rotation?: number } | undefined)?.rotation ?? 0) % 180;
  if (turn) [w, h] = [h, w]; // turned a quarter in Frames: the picture is the other way round
  // For RAW the JPEG is a preview, smaller than the real picture, so its size says nothing about the real pixels:
  // keep the size from the file's own header when there is one.
  const keepExif = isRaw && !!(info?.w || opts.exifW);
  db.prepare('UPDATE photos SET has_derivs = 1, w = CASE WHEN ? THEN w ELSE ? END, h = CASE WHEN ? THEN h ELSE ? END WHERE id = ?')
    .run(keepExif ? 1 : 0, w ?? 0, keepExif ? 1 : 0, h ?? 0, id);
  if (opts.derivsOnly) { // converting to new standards: the analysis stays as it was, but the hash must follow the new thumbnail
    try { db.prepare('UPDATE photos SET dhash = ? WHERE id = ?').run(await dHash(derivPath(cfg, id, 'thumb')), id); } catch { /* the check will find it */ }
    return true;
  }
  try {
    const a = await analyseLocal(derivPath(cfg, id, 'thumb'));
    db.prepare('UPDATE photos SET dhash = ?, palette = ?, colors = ?, brightness = ?, contrast = ?, saturation = ? WHERE id = ?')
      .run(a.dhash, JSON.stringify(a.palette), a.colors, a.brightness, a.contrast, a.saturation, id);
  } catch (e) {
    console.error(`analysis failed for photo ${id}`, e);
  }
  return true;
}

export type ScanResult = { imported: number; duplicates: number; relinked: number; changed: number; errors: { file: string; error: string }[]; shootId: number | null; shootName: string | null; photoIds: number[] };

export function readInto(db: DB, id: number, x: Meta, file: string) {
  // EXIF capture times carry no timezone. Keep the wall-clock time as written ("06:30 on 12 Oct"), never
  // converted to UTC, or a dawn shot lands on the previous day.
  const d = x.DateTimeOriginal instanceof Date && !Number.isNaN(+x.DateTimeOriginal) ? x.DateTimeOriginal : null;
  const p2 = (n: number) => String(n).padStart(2, '0');
  const cap = d ? `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}T${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}` : null;
  const shutterOf = (t: unknown) => (typeof t === 'number' && t > 0 ? (t >= 0.5 ? String(Math.round(t * 10) / 10) : `1/${Math.round(1 / t)}`) : '');
  const exposure = [shutterOf(x.ExposureTime) ? `${shutterOf(x.ExposureTime)}s` : null, x.FNumber ? `f/${x.FNumber}` : null, x.ISO ? `ISO ${x.ISO}` : null].filter(Boolean).join(' · ');
  const lat = typeof x.latitude === 'number' ? x.latitude : null;
  const lon = typeof x.longitude === 'number' ? x.longitude : null;
  // Fields a person set by hand (a map pin, ...) are kept as they are.
  const mine = new Set(String((db.prepare('SELECT user_fields f FROM photos WHERE id = ?').get(id) as { f: string } | undefined)?.f ?? '').split(',').filter(Boolean));
  const sets: string[] = [];
  const args: unknown[] = [];
  const put = (field: string, cols: Record<string, unknown>) => { if (mine.has(field)) return; for (const [c, v] of Object.entries(cols)) { sets.push(`${c} = ?`); args.push(v); } };
  put('captured_at', { captured_at: cap });
  // A camera or lens the file names is the file's; a blank in the file leaves one that came from a default alone.
  const srcNow = new Set(String((db.prepare('SELECT gear_src g FROM photos WHERE id = ?').get(id) as { g: string } | undefined)?.g ?? '').split(',').filter(Boolean));
  const fileCamera = [x.Make, x.Model].filter(Boolean).join(' ').trim(), fileLens = String(x.LensModel ?? '');
  if (!mine.has('camera')) db.prepare('UPDATE photos SET raw_camera=? WHERE id=?').run(fileCamera, id);
  if (!mine.has('lens')) db.prepare('UPDATE photos SET raw_lens=? WHERE id=?').run(fileLens, id);
  if (fileCamera || !srcNow.has('camera')) { put('camera', { camera: fileCamera }); if (fileCamera) srcNow.delete('camera'); }
  if (fileLens || !srcNow.has('lens')) { put('lens', { lens: fileLens }); if (fileLens) srcNow.delete('lens'); }
  sets.push('gear_src = ?'); args.push([...srcNow].join(','));
  put('exposure', {
    exposure, iso: typeof x.ISO === 'number' ? Math.round(x.ISO) : null, aperture: typeof x.FNumber === 'number' ? x.FNumber : null,
    shutter: shutterOf(x.ExposureTime), focal_mm: typeof x.FocalLength === 'number' ? x.FocalLength : null,
    focal35: typeof x.FocalLengthIn35mmFormat === 'number' ? x.FocalLengthIn35mmFormat : null,
  });
  put('latlon', { lat, lon });
  const W = x.ExifImageWidth ?? x.ImageWidth ?? 0, H = x.ExifImageHeight ?? x.ImageHeight ?? 0;
  db.prepare(`UPDATE photos SET ${sets.join(', ')}${sets.length ? ', ' : ''}w = CASE WHEN ? > 0 THEN ? ELSE w END, h = CASE WHEN ? > 0 THEN ? ELSE h END WHERE id = ?`).run(...args, W, W, H, H, id);
  // IPTC inside the file, then the sidecar next to it (the sidecar is what other photo apps edit).
  applyExternal(db, id, { title: arr(x.ObjectName)[0], description: arr(x.Caption)[0] ?? arr(x['Caption-Abstract'])[0], keywords: arr(x.Keywords), place: [arr(x.City)[0], arr(x.Country)[0]].filter(Boolean).join(', ') }, 'iptc');
  importSidecar(db, id, file);
  applyGear(db, id, true); // blanks take the photoshoot's defaults, then the person's own
  discoverPhotoGear(db, id);
}

/** Imports every new file into one photoshoot named for today's date, then notices files that changed. Originals are only ever read. */
export async function scan(db: DB, cfg: Cfg, onProgress?: (done: number, total: number) => void, onlyFiles?: string[]): Promise<ScanResult> {
  const files = pending(db,cfg).files.filter(file=>!onlyFiles||onlyFiles.includes(file));
  const runId=startImport(db,files);
  const known = db.prepare('SELECT id, path, size_bytes, mtime, hash, xmp_sig FROM photos WHERE missing = 0').all() as { id: number; path: string; size_bytes: number; mtime: number | null; hash: string; xmp_sig: string | null }[];
  let processed = 0;
  const total = files.length + known.length;
  const tick = () => onProgress?.(++processed, total);
  const result: ScanResult = { imported: 0, duplicates: 0, relinked: 0, changed: 0, errors: [], shootId: null, shootName: null, photoIds: [] };

  const now = new Date();
  if (files.length) {
    // New photographs belong to no photoshoot until the person puts them in one (the To do list asks them to).
    const name = 'No shoot';

    const insert = db.prepare(`INSERT INTO photos(shoot_id, path, file, hash, title, w, h, file_type, size_bytes, mtime, has_derivs, added_at, next_review_at)
      VALUES(@shoot_id, @path, @file, @hash, @title, 0, 0, @file_type, @size_bytes, @mtime, 0, @added_at, @next_review_at)`);

    for (const f of files) {
      try {
        const hash = await hashFile(f);
        if (db.prepare('SELECT 1 FROM removed WHERE hash = ?').get(hash)) {importOutcome(db,runId,f,'removed');continue;} // taken out of Frames on purpose: not imported again
        const same = db.prepare('SELECT id, path FROM photos WHERE hash = ?').get(hash) as { id: number; path: string } | undefined;
        if (same) {
          if (!fs.existsSync(same.path)) {
            // The known file moved: keep its reviews and tags, just point it at the new location.
            db.prepare('UPDATE photos SET path = ?, file = ?, missing = 0, mtime = ? WHERE id = ?').run(f, path.basename(f), Math.floor(fs.statSync(f).mtimeMs), same.id);
            result.relinked++;
          } else {
            db.prepare('INSERT OR IGNORE INTO duplicates(path, hash) VALUES(?, ?)').run(f, hash);
            result.duplicates++;
          }
          importOutcome(db,runId,f,'duplicate',same.id);
          continue;
        }
        const ext = path.extname(f).toLowerCase();
        const st = fs.statSync(f);
        // The user may have moved/deleted every earlier import while metadata was being read.
        result.shootId = unsortedShootId(db); result.shootName = name; // made the first time a new photograph needs it
        const id = Number(insert.run({
          shoot_id: result.shootId, path: f, file: path.basename(f), hash, title: titleFromFile(f),
          file_type: ext.slice(1).toUpperCase().replace('JPEG', 'JPG'), size_bytes: st.size, mtime: Math.floor(st.mtimeMs), added_at: now.toISOString(), next_review_at: addDays(now, intervalDays(loadSettings(db).intervals[0])).toISOString(),
        }).lastInsertRowid);
        importOutcome(db,runId,f,'processing',id);
        const x = await exif(f);
        readInto(db, id, x, f);
        const ready = await processPhoto(db, cfg, id, f, { exifW: x.ExifImageWidth ?? x.ImageWidth, exifH: x.ExifImageHeight ?? x.ImageHeight });
        importOutcome(db,runId,f,ready?'ready':'failed',id,ready?'':'Preview could not be generated');
        result.imported++; result.photoIds.push(id);
      } catch (e) {
        const stored=db.prepare('SELECT id FROM photos WHERE path=?').get(f) as {id:number}|undefined;importOutcome(db,runId,f,'failed',stored?.id??null,'Metadata or file could not be read');
        result.errors.push({ file: f, error: e instanceof Error ? e.message : String(e) });
      } finally {
        tick();
      }
    }
  }

  // Files already known: did the image change, or did its sidecar?
  for (const k of known.filter(item=>!onlyFiles||onlyFiles.includes(item.path))) {
    try {
      const st = await fs.promises.stat(k.path); // waits between files, so that a scan of a big library does not hold up everyone else
      const m = Math.floor(st.mtimeMs);
      if (k.mtime === null) {
        db.prepare('UPDATE photos SET mtime = ? WHERE id = ?').run(m, k.id); // first scan since this was added to Frames
      } else if (st.size !== k.size_bytes || m !== k.mtime) {
        const hash = await hashFile(k.path);
        db.prepare('UPDATE photos SET mtime = ?, size_bytes = ? WHERE id = ?').run(m, st.size, k.id);
        if (hash !== k.hash) {
          // Edited in place. Keep reviews, tags and collections; refresh everything derived from the pixels.
          db.prepare("UPDATE photos SET hash = ?, ai_status = NULL, ai_json = NULL, embedding = NULL, ai_attempts = 0 WHERE id = ?").run(hash, k.id);
          const x = await exif(k.path);
          readInto(db, k.id, x, k.path);
          await processPhoto(db, cfg, k.id, k.path, { exifW: x.ExifImageWidth ?? x.ImageWidth });
          result.changed++;
        }
      } else if (sidecarSig(k.path) !== k.xmp_sig) {
        importSidecar(db, k.id, k.path);
      }
    } catch {
      /* missing or unreadable files are flagged by the caller */
    } finally {
      tick();
    }
  }
  // A scan with only duplicates, removed files or failed reads must not leave an empty grouping.
  if (result.shootId !== null && pruneEmptyShoots(db, result.shootId)) { result.shootId = null; result.shootName = null; }
  finishImport(db,runId);
  return result;
}

/** Re-reads the metadata in every photograph's file and its sidecar. What a person set by hand is kept. */
export async function reindex(db: DB, onProgress?: (done: number, total: number) => void) {
  const rows = db.prepare('SELECT id, path FROM photos WHERE missing = 0').all() as { id: number; path: string }[];
  let done = 0, read = 0;
  for (const r of rows) {
    try { const x = await exif(r.path); readInto(db, r.id, x, r.path); importSidecar(db, r.id, r.path); read++; } catch { /* a file that cannot be read keeps what it had */ }
    onProgress?.(++done, rows.length);
  }
  return { checked: rows.length, read };
}

/** The size and quality a person's previews should have now, as the text stored on each photograph. */
export const specKey = (db: DB) => { const s = previewSpec(db); return `${s.px}:${s.quality}`; };
/** How many photographs have a preview made to different standards than this person's current ones. */
export const outdatedPreviews = (db: DB) => (db.prepare("SELECT COUNT(*) n FROM photos WHERE missing = 0 AND has_derivs = 1 AND preview_spec != ?").get(specKey(db)) as { n: number }).n;

/**
 * Makes the previews and thumbnails of photographs again to this person's current size and quality (and the server's limits). Only the
 * ones made to different standards are touched; the analysis and everything else about the photograph is left as it is.
 */
export async function convertPreviews(db: DB, cfg: Cfg, onProgress?: (done: number, total: number) => void, gate?: () => Promise<void>) {
  const rows = db.prepare("SELECT id, path FROM photos WHERE missing = 0 AND has_derivs = 1 AND preview_spec != ?").all(specKey(db)) as { id: number; path: string }[];
  let done = 0, converted = 0, next = 0;
  const lanes = Math.max(1, runtime.workers || 2);
  await Promise.all(Array.from({ length: Math.min(lanes, rows.length) }, async () => {
    while (next < rows.length) {
      const r = rows[next++];
      if (gate) await gate();
      try { if (await processPhoto(db, cfg, r.id, r.path, { derivsOnly: true })) converted++; } catch { /* left for the next try */ }
      onProgress?.(++done, rows.length);
    }
  }));
  return { checked: rows.length, converted };
}

/** Regenerates previews and analysis for photos that lack them (or all of them). */
export async function rebuild(db: DB, cfg: Cfg, all: boolean, onProgress?: (done: number, total: number) => void, gate?: () => Promise<void>) {
  const rows = db.prepare(`SELECT id, path FROM photos WHERE missing = 0 ${all ? '' : 'AND (has_derivs = 0 OR dhash IS NULL)'}`).all() as { id: number; path: string }[];
  let done = 0, fixed = 0, next = 0;
  const lanes = Math.max(1, runtime.workers || 2); // the Storage & processing setting: how many photographs at once
  await Promise.all(Array.from({ length: Math.min(lanes, rows.length) }, async () => {
    while (next < rows.length) {
      const r = rows[next++];
      if (gate) await gate();
      try { if (await processPhoto(db, cfg, r.id, r.path)) fixed++; } catch { /* leave it for next time */ }
      onProgress?.(++done, rows.length);
    }
  }));
  return { checked: rows.length, rebuilt: fixed };
}

/** Retry a stored import outcome without accepting a path from the network. */
export async function retryImport(db: DB, cfg: Cfg, file: string, photoId: number | null) {
  const stored = photoId ? db.prepare('SELECT id,hash FROM photos WHERE id=? AND path=?').get(photoId,file) as {id:number;hash:string}|undefined : undefined;
  if (stored) {
    const hash=await hashFile(file),stat=fs.statSync(file);
    if (hash!==stored.hash && db.prepare('SELECT 1 FROM reviews WHERE photo_id=?').get(stored.id)) throw new Error('The reviewed original has changed');
    if (db.prepare('SELECT 1 FROM photos WHERE hash=? AND id!=?').get(hash,stored.id)) throw new Error('This photograph is already imported');
    const metadata=await exif(file);
    db.transaction(()=>{readInto(db,stored.id,metadata,file);db.prepare('UPDATE photos SET hash=?,size_bytes=?,mtime=?,missing=0 WHERE id=?').run(hash,stat.size,Math.floor(stat.mtimeMs),stored.id);})();
    const ready=await processPhoto(db,cfg,stored.id,file,{exifW:metadata.ExifImageWidth??metadata.ImageWidth});
    if(!ready)throw new Error('Preview could not be generated');return stored.id;
  }
  await scan(db,cfg,undefined,[file]);
  const photo=db.prepare('SELECT id,has_derivs FROM photos WHERE path=?').get(file)as {id:number;has_derivs:number}|undefined;
  if(!photo?.has_derivs)throw new Error('File could not be imported');return photo.id;
}
