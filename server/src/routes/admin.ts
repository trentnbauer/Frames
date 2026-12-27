import { readLog, setLogLevel } from '../logger.js';
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { zipOne } from '../zip.js';
import { setSessionDays, listToAccounts, loadAuth, sessionAgeMs, sessionCookie } from '../auth.js';
import type { Ctx, Row } from '../ctx.js';
import { getSetting, setSetting, type DB } from '../db.js';
import { buildEnvFile, collectEnvConfig, envConfigLoaded, isSecretName, isStateVar, snapshot } from '../envConfig.js';
import { AI_TYPES, aiType, applySource, BadSetting, isReady, loadSources, newSource, removeSourceKey, saveSources, setSourceKey, sourceKey, whyNotReady, type AiSource } from '../aisources.js';
import { getSecret, ping } from '../ai.js';
import { pipeline } from 'node:stream/promises';
import { delayLeft, hasSecret, loadTurnstile, saveTurnstile } from '../turnstile.js';
import { addBan, covers, disabledByEnv as csDisabledByEnv, hasKey as hasCsKey, listDecisions, loadCrowdsec, plainIp, removeBan, saveCrowdsec, setKeys as setCsKeys, streamStatus, target as csTarget, test as csTest } from '../crowdsec.js';
import { edgePossible, loadEdge, syncEdge } from '../crowdsecEdge.js';
import { footer, sendMail, smtpHealthy } from '../email.js';
import { envBool } from '../env.js';
import { tarOf } from '../backup.js';
import { backupNow, cloudState, isArchiveName, loadCloudDest, loadS3, removeCloudDest, removeS3, s3State, saveCloudDest, saveS3, storeOf } from '../backupS3.js';
import { beginConnect, CloudError, finishBackupConnect, isProvider, pendingPurpose } from '../cloud.js';
import { applyRuntime, policyOf, policyPatch } from '../policy.js';
import { trimCache } from '../cache.js';
import { convertPreviews, outdatedPreviews } from '../ingest.js';
import { archivesIn, cancelRestore, pendingRestore, serverParts, stageRestore, writeServerArchive } from '../serverBackup.js';
import { userDir } from '../tenants.js';
import { countAdmins, deleteUserRow, getUser, invite, listUsers, OWNER_ID, signupsOn, updateUser, validFolder, type User } from '../users.js';

/**
 * Administrators: see and manage the people. And anyone: delete their own data.
 * Nothing here opens a person's photographs. An administrator sees names, emails, roles and how much space each uses.
 */

/** What a library takes up inside the data volume. For the owner, whose data sits in the data folder itself, only their own parts count. */
const OWNER_PARTS = ['frames.db', 'frames.db-wal', 'frames.db-shm', 'originals', 'derivatives', 'cloud', 'backups', 'backgrounds', 'buffer', 'xmp', 'avatar.jpg'];
function sizeOf(p: string, budget = { files: 200_000 }): number {
  let n = 0;
  let st: fs.Stats;
  try { st = fs.lstatSync(p); } catch { return 0; }
  if (st.isFile()) return st.size;
  if (!st.isDirectory() || budget.files-- <= 0) return 0;
  for (const e of fs.readdirSync(p)) n += sizeOf(path.join(p, e), budget);
  return n;
}
export const usedBytes = (dataDir: string, id: number) => (id === OWNER_ID ? OWNER_PARTS.reduce((a, f) => a + sizeOf(path.join(dataDir, f)), 0) : sizeOf(userDir({ dataDir } as any, id)));

/**
 * Deletes a person's data held by Frames: their database, uploaded and cloud-copied photographs, previews, backups,
 * share links, settings and saved connections. Photographs in a read-only library folder are not Frames' to delete.
 * A member's account goes too. The owner's account stays (it is the instance's first administrator) but their library is emptied.
 */
export function eraseUserData(x: Ctx, id: number) {
  const base = x.tenants.owner().cfg; // the base config: its dataDir is the data folder
  if (id === OWNER_ID) {
    const t = x.tenants.get(OWNER_ID)!;
    const db: DB = t.db;
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map((r) => r.name);
    db.pragma('foreign_keys = OFF');
    db.transaction(() => { for (const n of tables) db.prepare(`DELETE FROM "${n}"`).run(); })();
    db.pragma('foreign_keys = ON');
    db.exec('VACUUM');
    for (const d of OWNER_PARTS.filter((p) => !p.startsWith('frames.db'))) fs.rmSync(path.join(base.dataDir, d), { recursive: true, force: true });
    fs.mkdirSync(path.join(base.dataDir, 'cloud'), { recursive: true });
    return;
  }
  x.tenants.forget(id);
  fs.rmSync(userDir(base, id), { recursive: true, force: true });
  deleteUserRow(x.sys, id); // their sessions and portfolio hostname go with it
  x.tunnelRefresh?.();
}

const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
export function registerAdmin(app: FastifyInstance, x: Ctx) {
  const { sys } = x;
  const me = (req: any) => req.authUser as User;

  const dto = (u: User) => {
    const t = x.tenants.get(u.id);
    return {
      id: u.id, name: u.name, email: u.email, provider: u.invited ? '' : u.provider, role: u.role, folder: u.folder, disabled: u.disabled, invited: u.invited, created: u.created,
      photos: t ? (t.db.prepare('SELECT COUNT(*) n FROM photos').get() as { n: number }).n : 0,
      bytes: t ? usedBytes(x.tenants.owner().cfg.dataDir, u.id) : 0,
    };
  };

  // ---------- AIs for everyone on this server ----------
  // Set up here once, they appear in everyone's list (read-only) and each person chooses whether to use one. Kept in the server's own database.
  const sharedDto = (s: AiSource) => ({ ...s, hasKey: !!sourceKey(sys, s.id), ready: isReady(s), why: whyNotReady(s) });
  const sharedList = () => ({ types: AI_TYPES, active: '', sources: loadSources(sys).map(sharedDto) });
  app.get('/api/admin/ai/sources', async () => sharedList());
  app.post('/api/admin/ai/sources', async (req, rep) => {
    const b = (req.body ?? {}) as Row;
    try {
      const src = newSource(String(b.type ?? ''), b);
      saveSources(sys, [...loadSources(sys), src]);
      if (typeof b.key === 'string' && b.key) setSourceKey(sys, src.id, b.key.slice(0, 500));
      return rep.code(201).send(sharedList());
    } catch (e) { if (e instanceof BadSetting) return rep.code(400).send({ error: e.message }); throw e; }
  });
  app.put('/api/admin/ai/sources/:id', async (req, rep) => {
    const list = loadSources(sys);
    const i = list.findIndex((s) => s.id === (req.params as Row).id);
    if (i < 0) return x.notFound(rep);
    const b = (req.body ?? {}) as Row;
    try { list[i] = applySource(list[i], b); } catch (e) { if (e instanceof BadSetting) return rep.code(400).send({ error: e.message }); throw e; }
    saveSources(sys, list);
    if (typeof b.key === 'string' && b.key) setSourceKey(sys, list[i].id, b.key.slice(0, 500));
    if (b.clearKey === true) setSourceKey(sys, list[i].id, '');
    return sharedList();
  });
  app.delete('/api/admin/ai/sources/:id', async (req, rep) => {
    const id = (req.params as Row).id;
    if (!loadSources(sys).some((s) => s.id === id)) return x.notFound(rep);
    saveSources(sys, loadSources(sys).filter((s) => s.id !== id));
    removeSourceKey(sys, id);
    return sharedList();
  });
  app.post('/api/admin/ai/sources/:id/test', async (req, rep) => {
    const src = loadSources(sys).find((s) => s.id === (req.params as Row).id);
    if (!src) return x.notFound(rep);
    if (!src.endpoint || !src.model) return rep.code(400).send({ ok: false, detail: whyNotReady(src) });
    const t = aiType(src.type)!;
    return ping({ protocol: t.protocol, local: t.local, name: src.name, endpoint: src.endpoint, model: src.model, embedModel: t.canEmbed ? src.embedModel : '', key: sourceKey(sys, src.id) });
  });

  // ---------- choices that apply to the whole server ----------
  type Instance = { allowOriginals?: boolean; storeOriginalQuality?: boolean; cloudOnly?: boolean; defaultRole?: 'member' | 'guest'; signups?: boolean };
  const instance = () => { const i = getSetting<Instance>(sys, 'instance', {}); return { allowOriginals: !!i.allowOriginals, cloudOnly: !policyOf(sys).localOn, storeOriginalQuality: policyOf(sys).localOrig && policyOf(sys).cloudOrig, defaultRole: i.defaultRole === 'guest' ? 'guest' as const : 'member' as const, signups: signupsOn(sys, x.cfg.allowSignups !== false), signupsLocked: x.cfg.allowSignups === false, ...policyOf(sys), sessionDaysLocked: !!process.env.SESSION_DAYS }; };
  app.get('/api/admin/instance', async () => instance());
  // The server's own log (start-up lines, warnings, errors), for the last week, as a text file.
  app.get('/api/admin/logs/info', async () => ({ bytes: readLog(7).bytes }));
  // The newest lines, parsed, for the log window: { time, level, message }. A continuation line stays with the line before it.
  app.get('/api/admin/logs/tail', async (req) => {
    const n = Math.max(1, Math.min(2000, Number(((req.query ?? {}) as Row).tail) || 200));
    const { text, bytes } = readLog(7);
    const lines: { time: string; level: string; message: string }[] = [];
    for (const raw of text.split('\n')) {
      const m = /^(\d{4}-\d\d-\d\dT[\d:.]+Z) (INFO|DEBUG|WARN|ERROR) (.*)$/.exec(raw);
      if (m) lines.push({ time: m[1], level: m[2], message: m[3] }); else if (raw.trim() && lines.length) lines[lines.length - 1].message += `\n${raw.trim()}`;
    }
    return { lines: lines.slice(-n), bytes, level: (instance() as unknown as { logLevel?: string }).logLevel ?? 'info' };
  });
  app.get('/api/admin/logs/download', async (_req, rep) => rep.header('Content-Type', 'application/zip').header('Content-Disposition', 'attachment; filename="frames-logs.zip"').header('Cache-Control', 'no-store').send(zipOne('frames.log', Buffer.from(readLog(7).text || 'Nothing logged yet.\n'))));
  app.get('/api/admin/logs', async (_req, rep) => rep.header('Content-Type', 'text/plain; charset=utf-8').header('Content-Disposition', 'attachment; filename="frames.log"').header('Cache-Control', 'no-store').send(readLog(7).text || 'Nothing logged yet.\n'));
  // Convert every person's existing previews to the standards in force (each person's own size and quality, held to the server's limits).
  const conv = { running: false, done: 0, total: 0, converted: 0, people: 0 };
  const outdatedAll = () => x.tenants.all().reduce((n, t) => n + outdatedPreviews(t.db), 0);
  app.get('/api/admin/convert-all', async () => ({ ...conv, outdated: outdatedAll() }));
  app.post('/api/admin/convert-all', async (_req, rep) => {
    if (conv.running) return rep.code(409).send({ error: 'Already converting' });
    const tenants = x.tenants.all();
    Object.assign(conv, { running: true, done: 0, total: 0, converted: 0, people: tenants.length });
    void (async () => {
      for (const t of tenants) {
        let seen = 0;
        const r = await convertPreviews(t.db, t.cfg, (d, tot) => { conv.done += d - seen; if (seen === 0) conv.total += tot; seen = d; }).catch(() => ({ converted: 0 }));
        conv.converted += r.converted;
      }
    })().finally(() => { conv.running = false; });
    return rep.code(202).send({ started: true });
  });
  app.put('/api/admin/instance', async (req, rep) => {
    const b = (req.body ?? {}) as Row;
    const cur = getSetting<Instance>(sys, 'instance', {});
    setSetting(sys, 'instance', { ...cur, ...(typeof b.allowOriginals === 'boolean' ? { allowOriginals: b.allowOriginals } : {}), ...(typeof b.cloudOnly === 'boolean' ? { localOn: !b.cloudOnly } : {}), ...(typeof b.storeOriginalQuality === 'boolean' ? { localOrig: b.storeOriginalQuality, cloudOrig: b.storeOriginalQuality } : {}), ...(b.defaultRole === 'guest' || b.defaultRole === 'member' ? { defaultRole: b.defaultRole } : {}), ...(typeof b.signups === 'boolean' ? { signups: b.signups } : {}), ...policyPatch(b) });
    setSessionDays(policyOf(sys).sessionDays);
    applyRuntime(sys);
    setLogLevel(policyOf(sys).logLevel);
    { const p = policyOf(sys); if (p.cacheLimitGb) trimCache(x.tenants.all().map((t) => t.cfg as never), p.cacheLimitGb * 1073741824); }
    return instance();
  });

  // ---------- the whole server's backup ----------
  // The server's own database (people, sign-in, the tunnel) and every person's library database, as one archive. Keys, secrets and
  // sign-in sessions are taken out of every copy, as for a single library. Photographs are not in it: back those up as you already do.
  const backupDir = () => x.cfg.backupDir ?? path.join(x.tenants.owner().cfg.dataDir, 'backups', 'server');
  app.get('/api/admin/backup', async (_req, rep) => {
    const stamp = new Date().toISOString().slice(0, 10);
    const made = await serverParts({ sys, tenants: x.tenants as any }, path.join(x.tenants.owner().cfg.dataDir, 'backups'));
    rep.raw.on('close', () => { for (const m of made) fs.rmSync(m.file, { force: true }); });
    return rep.header('Content-Type', 'application/x-tar').header('Content-Disposition', `attachment; filename="frames-server-backup-${stamp}.tar"`).header('Cache-Control', 'no-store').send(tarOf(made));
  });
  // Restore: the archive is checked and put aside; it is applied when Frames next starts (see serverBackup.ts). The photographs are not touched.
  const dataDirOf = () => x.tenants.owner().cfg.dataDir;
  const stage = (rep: any, file: string) => {
    try { const r = stageRestore(file, dataDirOf()); return { staged: true, ...r }; } catch (e) { return rep.code(400).send({ error: (e as Error).message }); }
  };
  app.get('/api/admin/restore', async () => ({ dir: backupDir(), archives: archivesIn(backupDir()), pending: pendingRestore(dataDirOf()), canRestart: !!(app as any).frames.restart }));
  app.post('/api/admin/restore', async (req, rep) => {
    const name = String(((req.body ?? {}) as Row).name ?? '');
    if (!archivesIn(backupDir()).some((a) => a.name === name)) return x.notFound(rep);
    return stage(rep, path.join(backupDir(), name));
  });
  app.post('/api/admin/restore/upload', async (req, rep) => {
    let part: any;
    try { part = await (req as any).file?.(); } catch { part = null; } // not a file upload at all
    if (!part) return rep.code(400).send({ error: 'Choose a backup file.' });
    const tmp = path.join(dataDirOf(), `upload-${Date.now()}.tar`);
    try { await pipeline(part.file, fs.createWriteStream(tmp)); return stage(rep, tmp); } finally { fs.rmSync(tmp, { force: true }); }
  });
  app.delete('/api/admin/restore', async () => { cancelRestore(dataDirOf()); return { ok: true }; });
  app.post('/api/admin/restart', async (_req, rep) => {
    const restart = (app as any).frames.restart as (() => void) | undefined;
    if (!restart) return rep.code(409).send({ error: 'This server cannot restart itself. Restart it yourself and the restore is applied.' });
    setImmediate(restart);
    return { ok: true };
  });
  // Backups to S3 (or MinIO, Backblaze B2, Wasabi) and to an administrator's own Dropbox, Google Drive or OneDrive: the settings, a copy now,
  // what is there, and a restore from it.
  const ownerCfg = () => x.tenants.owner().cfg;
  app.get('/api/admin/backup/s3', async () => s3State(sys));
  app.put('/api/admin/backup/s3', async (req, rep) => {
    try { saveS3(sys, (req.body ?? {}) as Row); } catch (e) { return rep.code(400).send({ error: (e as Error).message }); }
    return s3State(sys);
  });
  app.delete('/api/admin/backup/s3', async () => { removeS3(sys); return s3State(sys); });
  app.get('/api/admin/backup/cloud', async () => cloudState(sys));
  app.delete('/api/admin/backup/cloud', async () => { removeCloudDest(sys); return cloudState(sys); });
  // Step 1 of the backup sign-in (with write access to a folder Frames makes); step 2 is the callback in routes/cloud.ts.
  app.post('/api/admin/backup/cloud/connect/:provider', async (req, rep) => {
    const { provider } = req.params as Row;
    if (!isProvider(provider)) return x.notFound(rep);
    try { return { url: beginConnect(sys, ownerCfg(), provider, `${x.baseUrl(req)}/api/cloud/callback`, 'backup') }; } catch (e) { return rep.code(400).send({ error: e instanceof CloudError ? e.message : 'Could not start the sign-in.' }); }
  });
  // Make today's archive now, in the backups folder (no copy elsewhere). One a day: a second press the same day says so.
  app.post('/api/admin/backup/now', async (_req, rep) => {
    try {
      const name = await writeServerArchive({ sys, tenants: x.tenants as any }, backupDir(), new Date(), { everyDays: 1, keep: policyOf(sys).backupKeep });
      return { made: name, already: name === null, archives: archivesIn(backupDir()) };
    } catch (e) { return rep.code(400).send({ error: (e as Error).message }); }
  });
  app.post('/api/admin/backup/sync', async (_req, rep) => {
    if (!loadS3(sys) && !loadCloudDest(sys)) return rep.code(400).send({ error: 'Set up S3 or connect a cloud account first.' });
    try {
      const r = await backupNow({ sys, tenants: x.tenants as any }, ownerCfg(), backupDir());
      if (r.errors.length) return rep.code(400).send({ error: r.errors.join(' ') });
      return { ...r, s3: s3State(sys), cloud: cloudState(sys) };
    } catch (e) { return rep.code(400).send({ error: (e as Error).message }); }
  });
  const whichStore = (v: unknown) => (v === 's3' || v === 'cloud' ? v : null);
  app.get('/api/admin/backup/remote', async (req, rep) => {
    const which = whichStore((req.query as Row).from);
    const store = which && storeOf(sys, ownerCfg(), which);
    if (!store) return [];
    try { return (await store.list()).filter((o) => isArchiveName(o.name)).sort((a, b) => b.name.localeCompare(a.name)); } catch (e) { return rep.code(400).send({ error: (e as Error).message }); }
  });
  app.post('/api/admin/backup/remote/restore', async (req, rep) => {
    const b = (req.body ?? {}) as Row;
    const which = whichStore(b.from);
    const store = which && storeOf(sys, ownerCfg(), which);
    const name = String(b.name ?? '');
    if (!store || !isArchiveName(name)) return x.notFound(rep);
    const tmp = path.join(dataDirOf(), `remote-${Date.now()}.tar`);
    try { fs.writeFileSync(tmp, await store.get(name)); return stage(rep, tmp); } catch (e) { return rep.code(400).send({ error: (e as Error).message }); } finally { fs.rmSync(tmp, { force: true }); }
  });
  app.get('/api/admin/backup/list', async () => {
    const out: { name: string; whose: string; bytes: number }[] = [];
    for (const t of x.tenants.all()) {
      const dir = path.join(t.cfg.dataDir, 'backups');
      if (!fs.existsSync(dir)) continue;
      for (const n of fs.readdirSync(dir).filter((f) => /^auto-\d{4}-\d{2}-\d{2}\.db$/.test(f))) out.push({ name: n, whose: t.user.name || t.user.email || `person ${t.user.id}`, bytes: fs.statSync(path.join(dir, n)).size });
    }
    return out.sort((a, b) => b.name.localeCompare(a.name));
  });

  // Cloudflare Turnstile for the sign-in page and share links. The secret key is write-only: it is never sent back, only whether one is set.
  const turnstile = () => { const c = loadTurnstile(sys); return { enabled: c.enabled, siteKey: c.siteKey, signin: c.signin, shares: c.shares, hasSecret: hasSecret(sys), disabledByEnv: envBool('TURNSTILE_DISABLE', false), startsInSec: delayLeft() }; };
  app.get('/api/admin/turnstile', async () => turnstile());
  app.put('/api/admin/turnstile', async (req, rep) => {
    const b = (req.body ?? {}) as Row;
    for (const k of ['siteKey', 'secret']) if (b[k] !== undefined && typeof b[k] !== 'string') return rep.code(400).send({ error: 'Keys must be text.' });
    const next = { ...loadTurnstile(sys), ...(typeof b.siteKey === 'string' ? { siteKey: b.siteKey.trim() } : {}), ...(typeof b.enabled === 'boolean' ? { enabled: b.enabled } : {}) };
    // Switching it on needs both keys: a check with no way to pass would lock everyone out.
    if (next.enabled && (!next.siteKey || !(hasSecret(sys) || (typeof b.secret === 'string' && b.secret.trim())))) return rep.code(400).send({ error: 'Enter the site key and the secret key from Cloudflare first.' });
    saveTurnstile(sys, { enabled: typeof b.enabled === 'boolean' ? b.enabled : undefined, siteKey: typeof b.siteKey === 'string' ? b.siteKey : undefined, signin: typeof b.signin === 'boolean' ? b.signin : undefined, shares: typeof b.shares === 'boolean' ? b.shares : undefined, secret: typeof b.secret === 'string' ? b.secret : undefined });
    return turnstile();
  });

  // CrowdSec: block the addresses it has banned, and manage those bans here. The bouncer key and machine password are write-only.
  const crowdsec = (req: any) => {
    const c = loadCrowdsec(sys), e = loadEdge(sys);
    return { ...c, hasKey: hasCsKey(sys), hasMachinePassword: !!getSecret(sys, 'crowdsecMachine'), disabledByEnv: csDisabledByEnv(), yourIp: plainIp(req.ip), stream: streamStatus(sys),
      edgeStatus: { possible: edgePossible(sys), count: e.count, dropped: e.dropped, at: e.at, error: e.error, pending: !!e.operation } };
  };
  const noTrailingSlash = (u: string) => { let e = u.length; while (e && u[e - 1] === '/') e--; return u.slice(0, e); }; // linear: a regex here is slow on many slashes
  app.get('/api/admin/crowdsec', async (req) => crowdsec(req));
  app.put('/api/admin/crowdsec', async (req, rep) => {
    const b = (req.body ?? {}) as Row;
    for (const k of ['lapiUrl', 'machineId', 'key', 'machinePassword', 'appsecUrl']) if (b[k] !== undefined && typeof b[k] !== 'string') return rep.code(400).send({ error: 'Those settings must be text.' });
    const cur = loadCrowdsec(sys);
    const next = {
      enabled: typeof b.enabled === 'boolean' ? b.enabled : cur.enabled, report: typeof b.report === 'boolean' ? b.report : cur.report,
      lapiUrl: typeof b.lapiUrl === 'string' ? noTrailingSlash(b.lapiUrl.trim()) : cur.lapiUrl, machineId: typeof b.machineId === 'string' ? b.machineId.trim().slice(0, 200) : cur.machineId,
      failure: b.failure === 'pass' || b.failure === 'ban' ? b.failure : cur.failure,
      edge: typeof b.edge === 'boolean' ? b.edge : cur.edge, accessLog: typeof b.accessLog === 'boolean' ? b.accessLog : cur.accessLog,
      appsecUrl: typeof b.appsecUrl === 'string' ? b.appsecUrl.trim() : cur.appsecUrl,
    } as const;
    if (b.failure !== undefined && b.failure !== next.failure) return rep.code(400).send({ error: 'Choose pass or ban.' });
    if (next.lapiUrl && (next.lapiUrl.length > 500 || !/^https?:\/\/[^\s/?#]+$/i.test(next.lapiUrl))) return rep.code(400).send({ error: 'The Local API address is a full address with no path, like http://crowdsec:8080.' });
    if (next.appsecUrl && (next.appsecUrl.length > 500 || !/^https?:\/\/[^\s/?#]+(\/[^\s?#]*)?$/i.test(next.appsecUrl))) return rep.code(400).send({ error: 'The AppSec address is a full address, like http://crowdsec:7422.' });
    if (b.edge === true && !edgePossible(sys)) return rep.code(400).send({ error: 'Set up the Cloudflare tunnel with an account ID and API token first (Settings, Cloudflare tunnel).' });
    if (next.enabled && (!next.lapiUrl || !(hasCsKey(sys) || (typeof b.key === 'string' && b.key.trim())))) return rep.code(400).send({ error: 'Enter the Local API address and the bouncer key first.' });
    saveCrowdsec(sys, next);
    setCsKeys(sys, b.key as string | undefined, b.machinePassword as string | undefined);
    if (b.edge !== undefined) void syncEdge(sys, x.cfg.cloudflareApi).catch(() => undefined); // at once, not at the next tick
    return crowdsec(req);
  });
  app.post('/api/admin/crowdsec/test', async () => csTest(sys));
  app.get('/api/admin/crowdsec/decisions', async (_req, rep) => { try { return await listDecisions(sys); } catch (e) { return rep.code(400).send({ error: (e as Error).message }); } });
  const DURATIONS = new Set(['1h', '4h', '24h', '168h', '720h']);
  app.post('/api/admin/crowdsec/decisions', async (req, rep) => {
    const b = (req.body ?? {}) as Row, t = csTarget(b.value);
    if (!t) return rep.code(400).send({ error: 'Enter an IP address, or a range such as 203.0.113.0/24.' });
    if (!DURATIONS.has(String(b.duration))) return rep.code(400).send({ error: 'Choose how long the ban lasts.' });
    if (covers(t, req.ip)) return rep.code(400).send({ error: 'That would block you: it covers the address you are using now.' });
    const reason = typeof b.reason === 'string' && b.reason.trim() ? b.reason.trim().slice(0, 200) : `Blocked in Frames by ${me(req).name || me(req).email || 'an administrator'}`;
    try { await addBan(sys, t, String(b.duration), reason); return { ok: true }; } catch (e) { return rep.code(400).send({ error: (e as Error).message }); }
  });
  app.delete('/api/admin/crowdsec/decisions/:id', async (req, rep) => {
    const id = Number((req.params as Row).id);
    if (!Number.isSafeInteger(id) || id < 1) return rep.code(400).send({ error: 'No such ban.' });
    try { await removeBan(sys, id); return { ok: true }; } catch (e) { return rep.code(400).send({ error: (e as Error).message }); }
  });

  // ---------- administrators ----------
  app.get('/api/admin/users', async () => ({ users: listUsers(sys).map(dto), signups: signupsOn(sys, x.cfg.allowSignups !== false), libraryRoots: x.tenants.owner().cfg.libraryRoots ?? [] }));

  // The env file: every saved setting, secrets included, as one download for the stack. It is allowed only while ALLOW_ENV_EXPORT is
  // true, and the file it makes sets that to false, so once it is in use the secrets cannot be downloaded again.
  // Off by default, and an administrator's own switch (Settings, Env file). Turning it on needs a sign-in made in the last few minutes, so
  // someone at an unattended screen cannot switch it on. ALLOW_ENV_EXPORT=false (which the file sets) locks it off whatever the switch says.
  const FRESH_SIGN_IN_MS = 5 * 60_000;
  const envExportOn = () => !!getSetting<{ envExport?: boolean }>(sys, 'instance', {}).envExport;
  const envStatus = () => ({
    allowed: x.cfg.allowEnvExport !== false && envExportOn(),
    enabled: envExportOn(),
    lockedByEnv: x.cfg.allowEnvExport === false,
    loaded: envConfigLoaded(),
    settings: { system: Object.keys(snapshot(sys)).length, owner: 0 }, // only the server's settings are written to the file
    version: x.cfg.version ?? 'dev',
  });
  app.get('/api/admin/env', async () => envStatus());
  app.put('/api/admin/env/export-enabled', async (req, rep) => {
    const on = ((req.body ?? {}) as Row).on;
    if (typeof on !== 'boolean') return rep.code(400).send({ error: 'on must be true or false' });
    if (on) {
      if (x.cfg.allowEnvExport === false) return rep.code(403).send({ error: 'Export is locked off by ALLOW_ENV_EXPORT=false in this stack\'s environment (the exported file sets it). Set it to true there and restart to export again.' });
      // Signed in as a person: it must be a sign-in from the last few minutes. With a shared password, or no sign-in at all, there is no one to ask again.
      const session = (req as any).authVia === 'session';
      // Signed in through Cloudflare Access: sending them through Frames' sign-in again proves nothing (Access answers for them) and fails off
      // its address, so the Access sign-in itself must be recent. Their messages never say "Sign in again", which the page takes as a cue to redirect.
      const access = session ? await x.accessAgeMs(req, me(req)) : null;
      if (access === 'no-token') return rep.code(403).send({ error: 'You signed in through Cloudflare Access: open Frames at the address Access protects to turn on the env file export.' });
      if (typeof access === 'number' && access > FRESH_SIGN_IN_MS) return rep.code(401).send({ error: `Cloudflare Access signed you in ${Math.round(access / 60_000)} minutes ago. Sign out of Access (open /cdn-cgi/access/logout on this address), sign in through it again, then turn on the env file export within 5 minutes.` });
      const age = access !== null ? access : session ? sessionAgeMs(sys, req) : 0;
      if (age === null || age > FRESH_SIGN_IN_MS) return rep.code(401).send({ error: 'Sign in again to turn on the env file export.', reauth: true });
      console.warn(`env file export switched on by administrator ${me(req).id}`);
    }
    setSetting(sys, 'instance', { ...getSetting<Record<string, unknown>>(sys, 'instance', {}), envExport: on });
    return envStatus();
  });
  // What the saved settings would write to the file, against what this container was actually started with. Names and verdicts only:
  // a value, a secret above all, is never sent.
  const envCompare = () => {
    const all: [string, string][] = [];
    buildEnvFile(sys, x.tenants.owner().db, { pairs: all });
    // Who passed the sign-in test is a result Frames records and the file may carry (it makes that person the owner of a new install). It is not a setting to keep in step, so it is left out of the comparison.
    // AUTH_ALLOW likewise: its addresses become accounts, which are then managed in the app.
    const result = (k: string) => /^FRAMES_SYSTEM__auth__testedBy__/.test(k) || k === 'AUTH_ALLOW';
    const pairs = all.filter(([k]) => !result(k));
    const env = process.env;
    // A secret is never sent, in either column: only whether it is set. Anything that might hold one is treated as one (and the whole-config variables, which hold every secret).
    const secret = (k: string) => /KEY|SECRET|TOKEN|PASSWORD|AUD|CREDENTIAL|PRIVATE/i.test(k) || /^FRAMES_CONFIG_/.test(k);
    const show = (name: string, v: string | undefined) => (v === undefined || secret(name) ? undefined : v.length > 160 ? `${v.slice(0, 157)}…` : v);
    type Row = { name: string; secret: boolean; status: 'same' | 'differs' | 'app only' | 'env only'; env?: string; app?: string };
    const rows: Row[] = pairs.filter(([k]) => k !== 'ALLOW_ENV_EXPORT').map(([name, text]) => {
      const status = env[name] === undefined ? 'app only' as const : env[name] === text ? 'same' as const : 'differs' as const;
      return { name, secret: secret(name), status, env: show(name, env[name]), app: status === 'same' ? undefined : show(name, text) }; // the app's value is shown only where it is not the same
    });
    const known = new Set(pairs.map(([k]) => k));
    for (const name of Object.keys(env).filter((k) => /^(SHARED_AI|AI|AUTH)_\d+_[A-Z0-9_]+$|^CLOUD_(GOOGLE|DROPBOX|ONEDRIVE)_(CLIENT_ID|CLIENT_SECRET)$|^FRAMES_(SYSTEM|OWNER)__|^FRAMES_CONFIG_/.test(k) && !known.has(k) && !isStateVar(k) && !result(k)).sort()) {
      rows.push({ name, secret: secret(name), status: 'env only', env: show(name, env[name]) });
    }
    return { rows, counts: { same: rows.filter((r) => r.status === 'same').length, differs: rows.filter((r) => r.status === 'differs').length, appOnly: rows.filter((r) => r.status === 'app only').length, envOnly: rows.filter((r) => r.status === 'env only').length } };
  };
  app.get('/api/admin/env/compare', async () => envCompare());
  // Just whether the app and the env file disagree, for the banner every administrator sees.
  app.get('/api/admin/env/drift', async () => { const c = envCompare().counts; return { drift: envConfigLoaded().system ? c.differs + c.appOnly : 0, differs: c.differs, appOnly: c.appOnly }; });
  // The env file parsed (KEY=value lines, quoted the way the export quotes them).
  const parseEnvText = (text: string): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const raw of text.split(/\r?\n/)) {
      const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(raw);
      if (!m || raw.trim().startsWith('#')) continue;
      let v = m[2].trim();
      if (v.startsWith("'") && v.endsWith("'") && v.length >= 2) v = v.slice(1, -1);
      else if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) v = v.slice(1, -1).replace(/\$\$/g, '$').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
      out[m[1]] = v;
    }
    return out;
  };
  // Import: shows what a .env file would change (never a secret's value), and with apply: true, does it.
  app.post('/api/admin/env/import', async (req, rep) => {
    const b = (req.body ?? {}) as Row;
    if (typeof b.text !== 'string' || b.text.length > 400_000) return rep.code(400).send({ error: 'Send the text of a .env file.' });
    const env = parseEnvText(b.text);
    const owner = x.tenants.owner().db;
    const { items, problems } = collectEnvConfig(sys, owner, env);
    const rows = items.map((i) => {
      const cur = getSetting<unknown>(i.db, i.key, undefined as unknown);
      const same = JSON.stringify(cur ?? null) === JSON.stringify(i.value ?? null);
      return { name: i.key, secret: i.key.startsWith('secret:') || isSecretName(i.key), status: cur === undefined ? 'new' as const : same ? 'same' as const : 'changes' as const };
    });
    if (b.apply === true) {
      for (const i of items) setSetting(i.db, i.key, i.value);
      listToAccounts(sys, x.cfg.allowSignups !== false);
      console.warn(`env file imported by administrator ${me(req).id}: ${items.length} settings`);
    }
    return { rows, problems, counts: { new: rows.filter((r) => r.status === 'new').length, changes: rows.filter((r) => r.status === 'changes').length, same: rows.filter((r) => r.status === 'same').length }, applied: b.apply === true ? items.length : 0 };
  });
  app.get('/api/admin/env/export', async (req, rep) => {
    const withSecrets = (req.query as Row).secrets === '1';
    if (!withSecrets) {
      return rep.header('Content-Type', 'text/plain; charset=utf-8').header('Content-Disposition', 'attachment; filename="frames.env"').header('Cache-Control', 'no-store')
        .send(buildEnvFile(sys, x.tenants.owner().db, { version: x.cfg.version, date: new Date(), secrets: false }));
    }
    if (!envExportOn() && x.cfg.allowEnvExport !== false) return rep.code(403).send({ error: 'Export is switched off. Turn it on in Settings, Env file (you will be asked to sign in again).' });
    if (x.cfg.allowEnvExport === false) return rep.code(403).send({ error: 'Export is switched off (ALLOW_ENV_EXPORT=false, which the exported file sets so the secrets cannot be downloaded again). Set it to true in your env file and restart Frames to export again.' });
    console.warn(`env file exported by administrator ${me(req).id}`);
    return rep.header('Content-Type', 'text/plain; charset=utf-8').header('Content-Disposition', 'attachment; filename="frames.env"').header('Cache-Control', 'no-store')
      .send(buildEnvFile(sys, x.tenants.owner().db, { version: x.cfg.version, date: new Date() }));
  });

  // Add someone before they ever sign in. The accounts are the allowed list, so this is what lets them in.
  app.post('/api/admin/users', async (req, rep) => {
    const b = (req.body ?? {}) as Row;
    const email = String(b.email ?? '').trim().toLowerCase();
    if (!EMAIL.test(email)) return rep.code(400).send({ error: 'Enter a valid email address.' });
    if (listUsers(sys).some((u) => u.email.toLowerCase() === email)) return rep.code(409).send({ error: 'That person already has an account.' });
    const u = invite(sys, email, b.role === 'admin' ? 'admin' : b.role === 'guest' ? 'guest' : 'member');
    const conf = loadAuth(sys);
    // If mail works, tell them: a general email with the address to sign in at.
    let emailed = false;
    const base = (conf.publicUrl || '').replace(/\/+$/, '');
    if (smtpHealthy(sys) && base && b.notify !== false) {
      const inviter = me(req);
      const r = await sendMail(sys, { to: email, template: 'general', type: 'invite', params: { ...footer(sys, inviter.name, base), subject: `${inviter.name} invited you to Frames`, preheader: 'You have been invited to a photography archive', eyebrow: 'Invitation', title: 'You’re invited', name: email.split('@')[0], body: `${inviter.name} invited you to their Frames, a private place to keep, rate and plan prints of photographs. Sign in with this email address: you will be sent a one-time code, no password needed.`, button_label: 'Open Frames', button_url: `${base}/signin`, fine_print: 'If you were not expecting this, you can ignore it.', image_url: '', image_alt: '', note: typeof b.note === 'string' ? b.note.slice(0, 400) : '', note_from: typeof b.note === 'string' && b.note ? inviter.name : '' } });
      emailed = r.ok;
    }
    return rep.code(201).send({ ...dto(u), emailed });
  });

  app.patch('/api/admin/users/:id', async (req, rep) => {
    const id = x.num((req.params as Row).id);
    const u = getUser(sys, id);
    if (!u) return x.notFound(rep);
    const b = (req.body ?? {}) as Row;
    const bad = (error: string) => rep.code(400).send({ error });
    if (b.role !== undefined) {
      if (b.role !== 'admin' && b.role !== 'member' && b.role !== 'guest') return bad('Role must be admin, member or guest.');
      if (u.role === 'admin' && b.role !== 'admin' && countAdmins(sys) <= 1) return bad('There must be at least one administrator.');
    }
    if (b.disabled === true) {
      if (id === me(req).id) return bad('You cannot switch off your own account.');
      if (u.role === 'admin' && countAdmins(sys) <= 1) return bad('There must be at least one administrator.');
    }
    if (b.folder !== undefined) {
      const f = String(b.folder).trim();
      if (id === OWNER_ID) return bad('The owner’s library is the libraries mount itself, so it has no folder of its own.');
      if (!validFolder(f)) return bad('A folder name uses lowercase letters, numbers, dots, dashes and underscores, and starts with a letter or number.');
      if (listUsers(sys).some((o) => o.id !== id && o.folder === f)) return bad('Someone else already uses that folder.');
    }
    const email = b.email === undefined ? undefined : String(b.email ?? '').trim().toLowerCase();
    if (email !== undefined) {
      if (!EMAIL.test(email)) return bad('Everyone needs an email address. Enter a valid one.');
      if (listUsers(sys).some((o) => o.id !== id && o.email.toLowerCase() === email)) return rep.code(409).send({ error: 'Another account already uses that address.' });
    }
    updateUser(sys, id, {
      ...(email ? { email } : {}),
      ...(b.role ? { role: b.role } : {}), ...(typeof b.disabled === 'boolean' ? { disabled: b.disabled } : {}),
      ...(b.folder !== undefined ? { folder: String(b.folder).trim() } : {}), ...(typeof b.name === 'string' ? { name: b.name.trim().slice(0, 100) } : {}),
    });
    if (b.folder !== undefined) x.tenants.forget(id); // its library list is built from the folder: rebuild it on the next request
    return dto(getUser(sys, id)!);
  });

  // An administrator deleting someone's data on request (or a person who has left). Needs the confirmation word.
  app.delete('/api/admin/users/:id/data', async (req, rep) => {
    const id = x.num((req.params as Row).id);
    const u = getUser(sys, id);
    if (!u) return x.notFound(rep);
    if (((req.body ?? {}) as Row).confirm !== 'delete') return rep.code(400).send({ error: 'Send {"confirm": "delete"} to confirm.' });
    if (u.role === 'admin' && id !== OWNER_ID && countAdmins(sys) <= 1) return rep.code(400).send({ error: 'There must be at least one administrator.' });
    console.warn(`data deleted for user ${id} by administrator ${me(req).id}`);
    eraseUserData(x, id);
    return { ok: true, accountRemoved: id !== OWNER_ID };
  });

  // ---------- anyone: their own data ----------
  app.delete('/api/me/data', async (req, rep) => {
    const u = me(req);
    if (((req.body ?? {}) as Row).confirm !== 'delete') return rep.code(400).send({ error: 'Send {"confirm": "delete"} to confirm.' });
    if (u.role === 'admin' && u.id !== OWNER_ID && countAdmins(sys) <= 1) return rep.code(400).send({ error: 'You are the only administrator. Make someone else an administrator first.' });
    console.warn(`data deleted for user ${u.id} by themselves`);
    eraseUserData(x, u.id);
    if (u.id !== OWNER_ID) rep.header('Set-Cookie', sessionCookie(null, x.baseUrl(req).startsWith('https://')));
    return { ok: true, accountRemoved: u.id !== OWNER_ID };
  });
}
