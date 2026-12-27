import net from 'node:net';
import { getSecret, setSecret } from './ai.js';
import { isInternalIp } from './aisources.js';
import { getSetting, setSetting, type DB } from './db.js';
import { envBool } from './env.js';

/**
 * CrowdSec: refuse visitors that an existing CrowdSec Security Engine has banned, challenge the ones it wants a captcha from, and tell it
 * about addresses that misbehave (failed sign-ins, floods, scanners, guessed share links).
 * Two credentials, both from `cscli` on the CrowdSec side and both write-only here:
 *  - a bouncer key (cscli bouncers add frames) to read the bans, and to ask the AppSec component (CrowdSec's firewall) about a request;
 *  - optionally a machine (cscli machines add frames) to add and remove bans from Settings, and to report misbehaving addresses.
 * The bans are read as a stream (all of them once, then only the changes) and kept in memory, so checking a visitor never waits on
 * CrowdSec. Checks fail open unless the administrator chose otherwise, and CROWDSEC_DISABLE=true switches it all off (the way back in
 * after a mistake). Nothing here ever throws: the checks run on every request and from a timer.
 */
export type CrowdsecCfg = {
  enabled: boolean; lapiUrl: string; machineId: string; failure: 'pass' | 'ban'; report: boolean;
  /** Also block the bans at Cloudflare's edge (see crowdsecEdge.ts), so banned visitors never reach the tunnel. */
  edge: boolean;
  /** CrowdSec's AppSec component (its web application firewall), for example http://crowdsec:7422; '' = not used. */
  appsecUrl: string;
  /** Write one line per request to standard output, in the nginx "combined" format, for CrowdSec's agent to read. */
  accessLog: boolean;
};
const DEFAULTS: CrowdsecCfg = { enabled: false, lapiUrl: '', machineId: '', failure: 'pass', report: true, edge: false, appsecUrl: '', accessLog: false };
/** What gets an address reported: this many events within the window bans it for that long, as CrowdSec scenario frames/<kind>. */
export const SIGNALS = {
  'failed-sign-in': { after: 5, windowMs: 10 * 60_000, ban: '4h' }, // wrong passwords, two-factor codes or share-link PINs
  flood: { after: 100, windowMs: 10 * 60_000, ban: '4h' }, // requests refused by the per-visitor ceiling (6000 a minute)
  probe: { after: 3, windowMs: 10 * 60_000, ban: '24h' }, // asking for things Frames never serves (/wp-login.php, /.env)
  'share-guess': { after: 10, windowMs: 10 * 60_000, ban: '4h' }, // share-link addresses that do not exist
} as const;
export type Signal = keyof typeof SIGNALS;
export const REPORT_AFTER = SIGNALS['failed-sign-in'].after;
/** How often the bans are read again, and how old they may be before they count as "CrowdSec cannot be reached". */
export const STREAM_EVERY_MS = 10_000, STREAM_STALE_MS = 60_000;
/** Bans CrowdSec pulls in from community blocklists: thousands of them, not something to list or manage here. */
const COMMUNITY = new Set(['CAPI', 'lists']);

export const loadCrowdsec = (sys: DB): CrowdsecCfg => ({ ...DEFAULTS, ...getSetting<Partial<CrowdsecCfg>>(sys, 'crowdsec', {}) });
export const saveCrowdsec = (sys: DB, c: CrowdsecCfg) => { setSetting(sys, 'crowdsec', c); reset(sys); };
export const hasKey = (sys: DB) => !!getSecret(sys, 'crowdsec');
export const hasMachine = (sys: DB) => !!loadCrowdsec(sys).machineId && !!getSecret(sys, 'crowdsecMachine');
export const setKeys = (sys: DB, key?: string, machinePassword?: string) => {
  if (key?.trim()) setSecret(sys, 'crowdsec', key.trim().slice(0, 500));
  if (machinePassword?.trim()) setSecret(sys, 'crowdsecMachine', machinePassword.trim().slice(0, 500));
  reset(sys);
};
export const disabledByEnv = () => envBool('CROWDSEC_DISABLE', false);
export const crowdsecOn = (sys: DB): CrowdsecCfg | null => on(sys);
const on = (sys: DB) => { const c = loadCrowdsec(sys); return !disabledByEnv() && c.enabled && !!c.lapiUrl && hasKey(sys) ? c : null; };

/** An address as CrowdSec writes it: IPv4 seen through an IPv6 socket loses its ::ffff: prefix. */
export const plainIp = (ip: string) => (/^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(ip) ? ip.slice(7) : ip);
/** An address or a range (1.2.3.4, 2001:db8::1, 1.2.3.0/24), as CrowdSec's scope and value, or null. */
export function target(v: unknown): { scope: 'Ip' | 'Range'; value: string } | null {
  if (typeof v !== 'string') return null;
  const [addr, bits, extra] = v.trim().split('/');
  const fam = net.isIP(addr ?? '');
  if (!fam || extra !== undefined) return null;
  if (bits === undefined) return { scope: 'Ip', value: plainIp(addr) };
  if (!/^\d{1,3}$/.test(bits) || Number(bits) > (fam === 4 ? 32 : 128)) return null;
  return { scope: 'Range', value: `${addr}/${Number(bits)}` };
}
/** Does this address or range cover `ip`? (So an administrator cannot ban themselves.) */
export function covers(t: { scope: string; value: string }, ip: string): boolean {
  ip = plainIp(ip);
  if (!net.isIP(ip)) return false;
  if (t.scope === 'Ip') return t.value === ip;
  const [addr, bits] = t.value.split('/'), fam = net.isIP(addr) === 6 ? 'ipv6' : 'ipv4';
  const bl = new net.BlockList(); bl.addSubnet(addr, Number(bits), fam);
  return bl.check(ip, net.isIP(ip) === 6 ? 'ipv6' : 'ipv4');
}

/** One decision from the stream. Single addresses are kept by their written-out form, ranges in a BlockList. */
type Dec = { value: string; range: boolean; type: string; origin: string };
type Index = { ips: Map<string, string>; ban: net.BlockList; captcha: net.BlockList; counts: { ban: number; captcha: number; community: number } };
type State = {
  token: { jwt: string; until: number } | null; fails: Map<string, { n: number; until: number }>;
  decisions: Map<string, Dec>; index: Index | null; loaded: boolean; lastOk: number; lastTry: number; error: string | null; pulling: Promise<void> | null;
  /** Bumped by every reset, so a pull that was under way when the settings changed does not write over the new state. */
  gen: number;
};
const states = new WeakMap<DB, State>();
function stateOf(sys: DB): State {
  let s = states.get(sys);
  if (!s) states.set(sys, (s = { token: null, fails: new Map(), decisions: new Map(), index: null, loaded: false, lastOk: 0, lastTry: 0, error: null, pulling: null, gen: 0 }));
  return s;
}
/** The settings or keys changed: sign in again and read every ban again. */
function reset(sys: DB) { const s = stateOf(sys); s.token = null; s.decisions.clear(); s.index = null; s.loaded = false; s.lastOk = 0; s.lastTry = 0; s.error = null; s.pulling = null; s.gen++; }

/** An address written the one way, so 2001:DB8:0::1 and 2001:db8::1 are the same entry. */
export function canonIp(ip: string): string {
  ip = plainIp(ip.trim());
  if (net.isIP(ip) !== 6) return ip;
  try { return new URL(`http://[${ip}]`).hostname.slice(1, -1); } catch { return ip.toLowerCase(); }
}
const family = (ip: string) => (net.isIP(ip) === 6 ? 'ipv6' : 'ipv4');

async function lapi(c: CrowdsecCfg, path: string, init: RequestInit & { timeout?: number }, as: 'bouncer' | 'machine' = 'bouncer'): Promise<unknown> {
  let r: Response;
  try {
    // CrowdSec 1.8 refuses a machine sign-in whose User-Agent is not "name/version" (Node's default is just "node"), answering 401.
    r = await fetch(new URL(path, c.lapiUrl), { ...init, headers: { 'user-agent': `Frames/${process.env.APP_VERSION || 'dev'}`, ...(init.headers as Record<string, string>) }, redirect: 'error', signal: AbortSignal.timeout(init.timeout ?? 5000) });
  } catch (e) {
    throw new Error((e as Error).name === 'TimeoutError' ? 'CrowdSec did not answer in time.' : `Could not reach CrowdSec at ${c.lapiUrl}.`);
  }
  if (r.status === 401 || r.status === 403) throw new Error(as === 'machine' ? 'CrowdSec did not accept the machine ID and password. Check them with cscli machines list.' : 'CrowdSec did not accept the bouncer key. Check it with cscli bouncers list.');
  if (!r.ok) throw new Error(`CrowdSec answered ${r.status}.`);
  const text = await r.text();
  try { return text ? JSON.parse(text) : null; } catch { throw new Error('CrowdSec sent something that is not JSON. Is the address its Local API?'); }
}
const bouncer = (sys: DB) => ({ 'X-Api-Key': getSecret(sys, 'crowdsec') });

async function machineToken(sys: DB, c: CrowdsecCfg): Promise<string> {
  const s = stateOf(sys);
  if (s.token && s.token.until > Date.now()) return s.token.jwt;
  if (!hasMachine(sys)) throw new Error('Add the machine ID and password first: adding and removing bans needs them.');
  const r = (await lapi(c, '/v1/watchers/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ machine_id: c.machineId, password: getSecret(sys, 'crowdsecMachine') }) }, 'machine')) as { token?: unknown; expire?: unknown } | null;
  if (typeof r?.token !== 'string') throw new Error('CrowdSec did not give a sign-in token.');
  const exp = Date.parse(String(r.expire ?? ''));
  s.token = { jwt: r.token, until: Number.isFinite(exp) ? Math.min(exp - 60_000, Date.now() + 3_600_000) : Date.now() + 600_000 };
  return r.token;
}
const asMachine = async (sys: DB, c: CrowdsecCfg) => ({ Authorization: `Bearer ${await machineToken(sys, c)}`, 'content-type': 'application/json' });

/** Reads the bans: all of them the first time (startup=true), then only what changed. Never throws; a failure is kept for the page. */
export function pullDecisions(sys: DB): Promise<void> {
  const s = stateOf(sys);
  if (s.pulling) return s.pulling;
  const c = on(sys);
  if (!c) return Promise.resolve();
  const gen = s.gen, startup = !s.loaded;
  s.lastTry = Date.now();
  s.pulling = (async () => {
    try {
      // dedup=false: otherwise removing two bans on one address reports only one, and the other is enforced until a restart.
      const d = (await lapi(c, `/v1/decisions/stream?startup=${startup}&scopes=ip,range&dedup=false`, { headers: bouncer(sys), timeout: 10_000 })) as { new?: unknown; deleted?: unknown } | null;
      if (gen !== s.gen) return;
      if (startup) s.decisions.clear();
      const key = (x: any) => (x.id != null ? `#${x.id}` : `${String(x.scope).toLowerCase()}|${x.value}|${x.type}|${x.origin}`);
      for (const x of Array.isArray(d?.deleted) ? d.deleted : []) if (x && typeof x === 'object') s.decisions.delete(key(x));
      for (const x of Array.isArray(d?.new) ? d.new : []) {
        if (!x || typeof x !== 'object' || typeof x.value !== 'string') continue;
        const scope = String(x.scope).toLowerCase();
        if (scope === 'ip' && net.isIP(plainIp(x.value))) s.decisions.set(key(x), { value: canonIp(x.value), range: false, type: String(x.type), origin: String(x.origin ?? '') });
        else if (scope === 'range' && target(x.value)?.scope === 'Range') s.decisions.set(key(x), { value: x.value, range: true, type: String(x.type), origin: String(x.origin ?? '') });
        if (s.decisions.size > 500_000) break; // a guard on memory, far past any real blocklist
      }
      s.index = null; s.loaded = true; s.lastOk = Date.now(); s.error = null;
    } catch (e) {
      if (gen === s.gen) s.error = (e as Error).message;
    } finally {
      if (gen === s.gen) s.pulling = null;
    }
  })();
  return s.pulling;
}

/** A read that starts after now: one already under way may have begun before a change just made. */
export async function refresh(sys: DB): Promise<void> { await stateOf(sys).pulling; await pullDecisions(sys); }

function indexOf(s: State): Index {
  if (s.index) return s.index;
  const ix: Index = { ips: new Map(), ban: new net.BlockList(), captcha: new net.BlockList(), counts: { ban: 0, captcha: 0, community: 0 } };
  for (const d of s.decisions.values()) {
    if (d.type !== 'ban' && d.type !== 'captcha') continue;
    ix.counts[d.type]++;
    if (COMMUNITY.has(d.origin)) ix.counts.community++;
    if (!d.range) { if (d.type === 'ban' || !ix.ips.has(d.value)) ix.ips.set(d.value, d.type); continue; } // a ban wins over a captcha
    const [addr, bits] = d.value.split('/');
    try { ix[d.type].addSubnet(addr, Number(bits), family(addr)); } catch { /* a range Node cannot read is skipped */ }
  }
  return (s.index = ix);
}

/** The bans as read, for Cloudflare (crowdsecEdge.ts): addresses and ranges that are banned, apart from the community blocklists unless asked. */
export function bannedValues(sys: DB, community = false): string[] {
  const s = stateOf(sys);
  return [...new Set([...s.decisions.values()].filter((d) => d.type === 'ban' && (community || !COMMUNITY.has(d.origin))).map((d) => d.value))];
}
export const streamReady = (sys: DB) => { const s = stateOf(sys); return s.loaded && Date.now() - s.lastOk < STREAM_STALE_MS; };
/** For the settings page: how the reading of the bans is going. */
export function streamStatus(sys: DB) {
  const s = stateOf(sys), ix = indexOf(s);
  return { loaded: s.loaded, lastOk: s.lastOk ? new Date(s.lastOk).toISOString() : null, error: s.error, bans: ix.counts.ban, captchas: ix.counts.captcha, community: ix.counts.community };
}

/**
 * What CrowdSec wants done with this visitor: 'ban', 'captcha' or null. Answers from the bans in memory; reads them first if they have
 * never been read or are stale (waiting at most a second), and starts a fresh read in the background when they are older than
 * STREAM_EVERY_MS. When they cannot be read, follows the "when unreachable" choice (never for the local network).
 */
export async function decisionFor(sys: DB, ip: string): Promise<'ban' | 'captcha' | null> {
  try {
    const c = on(sys);
    ip = canonIp(ip ?? '');
    if (!c || !net.isIP(ip)) return null;
    const s = stateOf(sys), since = Date.now() - s.lastTry;
    // Never read, or too old to trust: wait (a second at most, and not again for two seconds after a failed try). Otherwise refresh behind.
    if (!streamReady(sys) && (s.pulling || since > 2000)) await Promise.race([pullDecisions(sys), new Promise((r) => setTimeout(r, 1000).unref())]);
    else if (since > STREAM_EVERY_MS) void pullDecisions(sys);
    // CrowdSec cannot be read. "Block everyone" does so (the local network is spared so it can fix things); "let people in" still keeps
    // out the bans it last read.
    if (!streamReady(sys) && (c.failure === 'ban' || !s.loaded)) return c.failure === 'ban' && !isInternalIp(ip) ? 'ban' : null;
    const ix = indexOf(s), fam = family(ip), hit = ix.ips.get(ip);
    if (hit === 'ban' || ix.ban.check(ip, fam)) return 'ban';
    if (hit === 'captcha' || ix.captcha.check(ip, fam)) return 'captcha';
    return null;
  } catch { return null; }
}
export const banned = async (sys: DB, ip: string) => (await decisionFor(sys, ip)) === 'ban';

export type Decision = { id: number; value: string; scope: string; type: string; origin: string; scenario: string; duration: string };
/** The bans now in force, apart from community blocklists (counted, not listed). */
export async function listDecisions(sys: DB): Promise<{ items: Decision[]; community: number }> {
  const c = loadCrowdsec(sys);
  if (!c.lapiUrl || !hasKey(sys)) throw new Error('Add the Local API address and the bouncer key first.');
  const d = await lapi(c, '/v1/decisions', { headers: bouncer(sys) });
  const all = (Array.isArray(d) ? d : []).filter((x) => x && typeof x === 'object');
  const mine = all.filter((x) => !COMMUNITY.has(String(x.origin)));
  const items = mine.slice(0, 1000).map((x): Decision => ({
    id: Number(x.id), value: String(x.value ?? ''), scope: String(x.scope ?? ''), type: String(x.type ?? ''), origin: String(x.origin ?? ''), scenario: String(x.scenario ?? ''), duration: String(x.duration ?? ''),
  }));
  return { items, community: all.length - mine.length };
}

/** Ban an address or range, as `cscli decisions add` does: one alert carrying one decision. */
export async function addBan(sys: DB, t: { scope: 'Ip' | 'Range'; value: string }, duration: string, reason: string, origin = 'cscli'): Promise<void> {
  const c = loadCrowdsec(sys);
  if (!c.lapiUrl) throw new Error('Add the Local API address first.');
  const now = new Date().toISOString();
  const alert = {
    scenario: reason, scenario_hash: '', scenario_version: '', message: reason, events_count: 1, start_at: now, stop_at: now, capacity: 0, leakspeed: '0', simulated: false, events: [],
    source: { scope: t.scope, value: t.value, ...(t.scope === 'Ip' ? { ip: t.value } : { range: t.value }) },
    decisions: [{ duration, type: 'ban', scope: t.scope, value: t.value, origin, scenario: reason }],
  };
  await lapi(c, '/v1/alerts', { method: 'POST', headers: await asMachine(sys, c), body: JSON.stringify([alert]) }, 'machine');
  await refresh(sys); // so the ban applies now, not at the next read
}

export async function removeBan(sys: DB, id: number): Promise<void> {
  const c = loadCrowdsec(sys);
  if (!c.lapiUrl) throw new Error('Add the Local API address first.');
  await lapi(c, `/v1/decisions/${id}`, { method: 'DELETE', headers: await asMachine(sys, c) }, 'machine');
  await refresh(sys);
}

/** For Settings → Test: '' when each credential works, else the reason. The machine is only tried when one is saved. */
export async function test(sys: DB): Promise<{ bouncer: string; machine: string | null }> {
  const c = loadCrowdsec(sys);
  if (!c.lapiUrl || !hasKey(sys)) return { bouncer: 'Add the Local API address and the bouncer key first.', machine: null };
  const why = async (fn: () => Promise<unknown>) => { try { await fn(); return ''; } catch (e) { return (e as Error).message; } };
  stateOf(sys).token = null;
  return {
    bouncer: await why(() => lapi(c, '/v1/decisions?ip=127.0.0.1', { headers: bouncer(sys), timeout: 3000 })),
    machine: c.machineId || getSecret(sys, 'crowdsecMachine') ? await why(() => machineToken(sys, c)) : null,
  };
}

/**
 * Something suspicious came from this address. After the signal's `after` of them within its window the address is banned in CrowdSec
 * (as a machine, so it needs one). Addresses on this network are never reported: without TRUST_PROXY every visitor seems to come from the
 * reverse proxy, and banning it would lock everyone out.
 */
export function report(sys: DB, ip: string, kind: Signal): void {
  try {
    const c = on(sys);
    ip = plainIp(ip ?? '');
    if (!c || !c.report || !hasMachine(sys) || !net.isIP(ip) || isInternalIp(ip)) return;
    const sig = SIGNALS[kind], s = stateOf(sys), now = Date.now(), k = `${kind}|${ip}`;
    if (s.fails.size >= 10_000) for (const [key, v] of s.fails) if (v.until < now) s.fails.delete(key);
    if (s.fails.size >= 10_000) return;
    const old = s.fails.get(k), f = old && old.until > now ? old : { n: 0, until: now + sig.windowMs };
    f.n++; s.fails.set(k, f);
    if (f.n < sig.after) return;
    s.fails.delete(k);
    addBan(sys, { scope: 'Ip', value: ip }, sig.ban, `frames/${kind}`, 'crowdsec')
      .then(() => console.log(`CrowdSec: banned ${ip} for ${sig.ban} (frames/${kind}).`))
      .catch((e) => console.warn(`CrowdSec: could not report ${ip}: ${(e as Error).message}`));
  } catch { /* never let reporting break a request */ }
}
/** A sign-in, password, two-factor code or PIN was wrong from this address. */
export const failedSignIn = (sys: DB, ip: string) => report(sys, ip, 'failed-sign-in');

/** Paths Frames never serves and scanners always ask for. A visitor asking for several is looking for a way in. */
const PROBE = /^\/(?:wp-|wordpress\/|xmlrpc\.php|phpmyadmin|pma\/|\.env|\.git\/|\.aws\/|\.ssh\/|\.htaccess|\.DS_Store|cgi-bin\/|actuator\/|vendor\/phpunit|boaform\/|HNAP1|server-status)|\.(?:php\d?|aspx?|jsp|cgi)(?:$|\/)/i;
export const isProbe = (url: string) => PROBE.test((url ?? '').split('?')[0]);

// ---------- AppSec: CrowdSec's web application firewall ----------
/** Headers that carry the visitor's sign-in. CrowdSec does not need them to judge a request, and they must not end up in its alerts. */
const PRIVATE_HEADERS = new Set(['cookie', 'authorization', 'cf-access-jwt-assertion', 'x-api-key', 'proxy-authorization']);
const HOP_HEADERS = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'expect', 'content-length', 'host']);
const APPSEC_BODY_MAX = 256 * 1024;
let appsecWarned = 0;
export type AppsecReq = { ip: string; method: string; url: string; host: string; headers: Record<string, string | string[] | undefined>; body?: unknown };

/**
 * Asks the AppSec component about one request: 'allow', 'ban' or 'captcha'. It sees the method, address, headers (not the sign-in ones)
 * and a JSON body of up to 256 KB; uploads are not sent. It fails open: a slow, missing or misconfigured AppSec lets the request through.
 */
export async function appsec(sys: DB, r: AppsecReq): Promise<'allow' | 'ban' | 'captcha'> {
  try {
    const c = on(sys);
    const ip = plainIp(r.ip ?? '');
    if (!c || !c.appsecUrl || !net.isIP(ip) || isInternalIp(ip)) return 'allow';
    let body: string | undefined;
    if (r.body && typeof r.body === 'object') { const b = JSON.stringify(r.body); if (b.length <= APPSEC_BODY_MAX) body = b; }
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(r.headers)) if (v !== undefined && !PRIVATE_HEADERS.has(k) && !HOP_HEADERS.has(k) && !k.startsWith('x-crowdsec-')) headers[k] = Array.isArray(v) ? v.join(', ') : String(v);
    Object.assign(headers, {
      'X-Crowdsec-Appsec-Ip': ip, 'X-Crowdsec-Appsec-Uri': r.url, 'X-Crowdsec-Appsec-Host': r.host, 'X-Crowdsec-Appsec-Verb': r.method,
      'X-Crowdsec-Appsec-Api-Key': getSecret(sys, 'crowdsec'), 'X-Crowdsec-Appsec-User-Agent': String(r.headers['user-agent'] ?? ''), 'X-Crowdsec-Appsec-Http-Version': '11',
    });
    const res = await fetch(c.appsecUrl, { method: body ? 'POST' : 'GET', headers, body, redirect: 'error', signal: AbortSignal.timeout(1000) });
    if (res.status === 200) return 'allow';
    if (res.status === 403) { const j = (await res.json().catch(() => ({}))) as { action?: unknown }; return j.action === 'captcha' ? 'captcha' : 'ban'; }
    throw new Error(res.status === 401 ? 'AppSec did not accept the bouncer key.' : `AppSec answered ${res.status}.`);
  } catch (e) {
    if (Date.now() - appsecWarned > 600_000) { appsecWarned = Date.now(); console.warn(`CrowdSec AppSec: letting requests through: ${(e as Error).name === 'TimeoutError' ? 'it did not answer in time.' : (e as Error).message}`); }
    return 'allow';
  }
}

// ---------- the access log, for CrowdSec's agent to read ----------
export const accessLogOn = (sys: DB) => !!on(sys)?.accessLog;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const two = (n: number) => String(n).padStart(2, '0');
/** As nginx writes text in its log: a quote, a backslash, control and non-ASCII characters become \xNN, so a line can never be forged. */
const logText = (v: string) => v.replace(/[^\x20-\x7e]|["\\]/g, (ch) => [...Buffer.from(ch)].map((b) => `\\x${b.toString(16).toUpperCase().padStart(2, '0')}`).join(''));
/**
 * One request as an nginx "combined" log line, which CrowdSec's nginx parser reads. Long random path segments (share-link and slide
 * tokens) are left out, and so is the query of any request Frames answered (sign-in codes travel there); a query on an address Frames
 * does not have is kept, since that is where probes put their payload.
 */
export function accessLine(r: { ip: string; method: string; url: string; status: number; bytes: number; referer?: string; ua?: string; known: boolean; at?: Date }): string {
  const t = r.at ?? new Date();
  const time = `${two(t.getUTCDate())}/${MONTHS[t.getUTCMonth()]}/${t.getUTCFullYear()}:${two(t.getUTCHours())}:${two(t.getUTCMinutes())}:${two(t.getUTCSeconds())} +0000`;
  const [path, ...q] = (r.url ?? '').split('?');
  const shown = path.replace(/\/[A-Za-z0-9_-]{16,}(?=\/|$)/g, '/-') + (q.length && !r.known ? `?${q.join('?')}` : '');
  const ref = (r.referer ?? '').split('?')[0].replace(/\/[A-Za-z0-9_-]{16,}(?=\/|$)/g, '/-');
  return `${plainIp(r.ip)} - - [${time}] "${logText(r.method)} ${logText(shown)} HTTP/1.1" ${r.status} ${r.bytes} "${logText(ref) || '-'}" "${logText(r.ua ?? '') || '-'}"`;
}
