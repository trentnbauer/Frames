import net from 'node:net';
import { getSecret, setSecret } from './ai.js';
import { isInternalIp } from './aisources.js';
import { getSetting, setSetting, type DB } from './db.js';
import { envBool } from './env.js';

/**
 * CrowdSec: refuse visitors that an existing CrowdSec Security Engine has banned, and tell it about addresses that keep failing to sign in.
 * Two credentials, both from `cscli` on the CrowdSec side and both write-only here:
 *  - a bouncer key (cscli bouncers add frames) to ask whether an address is banned and to list the bans;
 *  - optionally a machine (cscli machines add frames) to add and remove bans from Settings, and to report repeated failed sign-ins.
 * Checks fail open unless the administrator chose otherwise, and CROWDSEC_DISABLE=true switches it all off (the way back in after a
 * mistake). Nothing here ever throws: the ban check runs on every request.
 */
export type CrowdsecCfg = { enabled: boolean; lapiUrl: string; machineId: string; failure: 'pass' | 'ban'; report: boolean };
const DEFAULTS: CrowdsecCfg = { enabled: false, lapiUrl: '', machineId: '', failure: 'pass', report: true };
/** Failed sign-ins from one address within the window that get it banned, and for how long. */
export const REPORT_AFTER = 5, REPORT_WINDOW_MS = 10 * 60_000, REPORT_BAN = '4h';
/** Bans CrowdSec pulls in from community blocklists: thousands of them, not something to list or manage here. */
const COMMUNITY = new Set(['CAPI', 'lists']);

export const loadCrowdsec = (sys: DB): CrowdsecCfg => ({ ...DEFAULTS, ...getSetting<Partial<CrowdsecCfg>>(sys, 'crowdsec', {}) });
export const saveCrowdsec = (sys: DB, c: CrowdsecCfg) => { setSetting(sys, 'crowdsec', c); stateOf(sys).cache.clear(); stateOf(sys).token = null; };
export const hasKey = (sys: DB) => !!getSecret(sys, 'crowdsec');
export const hasMachine = (sys: DB) => !!loadCrowdsec(sys).machineId && !!getSecret(sys, 'crowdsecMachine');
export const setKeys = (sys: DB, key?: string, machinePassword?: string) => {
  if (key?.trim()) setSecret(sys, 'crowdsec', key.trim().slice(0, 500));
  if (machinePassword?.trim()) setSecret(sys, 'crowdsecMachine', machinePassword.trim().slice(0, 500));
  stateOf(sys).cache.clear(); stateOf(sys).token = null;
};
export const disabledByEnv = () => envBool('CROWDSEC_DISABLE', false);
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

type State = { cache: Map<string, { ban: boolean; until: number }>; token: { jwt: string; until: number } | null; fails: Map<string, { n: number; until: number }> };
const states = new WeakMap<DB, State>();
function stateOf(sys: DB): State { let s = states.get(sys); if (!s) states.set(sys, (s = { cache: new Map(), token: null, fails: new Map() })); return s; }

async function lapi(c: CrowdsecCfg, path: string, init: RequestInit & { timeout?: number }, as: 'bouncer' | 'machine' = 'bouncer'): Promise<unknown> {
  let r: Response;
  try {
    r = await fetch(new URL(path, c.lapiUrl), { ...init, redirect: 'error', signal: AbortSignal.timeout(init.timeout ?? 5000) });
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

/** Is this visitor banned? Answers from a five-second cache; when CrowdSec cannot be asked, follows the "when unreachable" choice (never for the local network). */
export async function banned(sys: DB, ip: string): Promise<boolean> {
  try {
    const c = on(sys);
    ip = plainIp(ip ?? '');
    if (!c || !net.isIP(ip)) return false;
    const s = stateOf(sys), hit = s.cache.get(ip);
    if (hit && hit.until > Date.now()) return hit.ban;
    let ban: boolean;
    try {
      const d = await lapi(c, `/v1/decisions?ip=${encodeURIComponent(ip)}`, { headers: bouncer(sys), timeout: 1000 });
      ban = Array.isArray(d) && d.some((x) => x?.type === 'ban');
    } catch { return c.failure === 'ban' && !isInternalIp(ip); } // not cached: the next request asks again. The local network is spared so it can fix things.
    if (s.cache.size >= 10_000) s.cache.delete(s.cache.keys().next().value!);
    s.cache.set(ip, { ban, until: Date.now() + 5000 });
    return ban;
  } catch { return false; }
}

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
  stateOf(sys).cache.clear();
}

export async function removeBan(sys: DB, id: number): Promise<void> {
  const c = loadCrowdsec(sys);
  if (!c.lapiUrl) throw new Error('Add the Local API address first.');
  await lapi(c, `/v1/decisions/${id}`, { method: 'DELETE', headers: await asMachine(sys, c) }, 'machine');
  stateOf(sys).cache.clear();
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
 * A sign-in, password or PIN was wrong from this address. After REPORT_AFTER of them within REPORT_WINDOW_MS the address is banned in
 * CrowdSec for REPORT_BAN (as a machine, so it needs one). Addresses on this network are never reported: without TRUST_PROXY every
 * visitor seems to come from the reverse proxy, and banning it would lock everyone out.
 */
export function failedSignIn(sys: DB, ip: string): void {
  try {
    const c = on(sys);
    ip = plainIp(ip ?? '');
    if (!c || !c.report || !hasMachine(sys) || !net.isIP(ip) || isInternalIp(ip)) return;
    const s = stateOf(sys), now = Date.now();
    for (const [k, v] of s.fails) if (v.until < now) s.fails.delete(k);
    if (s.fails.size >= 10_000) return;
    const f = s.fails.get(ip) ?? { n: 0, until: now + REPORT_WINDOW_MS };
    f.n++; s.fails.set(ip, f);
    if (f.n < REPORT_AFTER) return;
    s.fails.delete(ip);
    addBan(sys, { scope: 'Ip', value: ip }, REPORT_BAN, 'frames/failed-sign-in', 'crowdsec')
      .then(() => console.log(`CrowdSec: banned ${ip} for ${REPORT_BAN} after ${REPORT_AFTER} failed sign-ins.`))
      .catch((e) => console.warn(`CrowdSec: could not report ${ip}: ${(e as Error).message}`));
  } catch { /* never let reporting break a sign-in */ }
}
