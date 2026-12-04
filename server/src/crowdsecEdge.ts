import crypto from 'node:crypto';
import net from 'node:net';
import { getSecret } from './ai.js';
import { cloudflare, type Cloudflare } from './cloudflare.js';
import { bannedValues, crowdsecOn, streamReady } from './crowdsec.js';
import { getSetting, setSetting, type DB } from './db.js';
import { hasApi, loadTunnel } from './tunnel.js';
import { readEnvTunnel } from './tunnelEnv.js';

/**
 * CrowdSec's bans, blocked at Cloudflare's edge: a banned visitor is turned away by Cloudflare and never reaches the tunnel or this
 * server, which is what keeps a flood off it. Frames keeps one Cloudflare IP list (frames_crowdsec) equal to the bans it has read, and
 * one custom firewall rule in each zone it serves that blocks the list. It uses the tunnel's Cloudflare API token, which then also needs
 * Account Filter Lists: Edit and Zone WAF: Edit. Only the rule and the list it made are touched; the zone's other rules are kept.
 * The free plan allows one list of 10,000 addresses, so the community blocklists are left out and the rest is cut at 10,000.
 */
export const LIST_NAME = 'frames_crowdsec';
export const RULE_NAME = 'Frames: block CrowdSec bans';
export const MAX_ITEMS = 10_000;
export type EdgeState = { listId: string; zones: string[]; sent: string; count: number; operation: string; at: string | null; error: string | null; dropped: number };
const KEY = 'crowdsecEdge';
const EMPTY: EdgeState = { listId: '', zones: [], sent: '', count: 0, operation: '', at: null, error: null, dropped: 0 };
export const loadEdge = (sys: DB): EdgeState => ({ ...EMPTY, ...getSetting<Partial<EdgeState>>(sys, KEY, {}) });
const saveEdge = (sys: DB, s: EdgeState) => setSetting(sys, KEY, s);

/** The tunnel's Cloudflare API access, from Settings or from the environment variables, and the zones it serves. */
export function edgeApi(sys: DB, apiBase?: string): { cf: Cloudflare; zones: string[] } | null {
  const t = loadTunnel(sys);
  const env = t.env ? readEnvTunnel().cfg : null;
  const creds = env ? { token: env.token, accountId: env.accountId } : hasApi(sys) ? { token: getSecret(sys, 'cloudflare:apiToken'), accountId: t.accountId } : null;
  if (!creds) return null;
  return { cf: cloudflare(creds.token, creds.accountId, apiBase), zones: [...new Set(Object.values(t.dns ?? {}).map((d) => d.zoneId))].sort() };
}
export const edgePossible = (sys: DB) => !!edgeApi(sys);

/** A ban as Cloudflare's IP lists take it, or null for one it cannot hold (a range wider than /8, or /12 for IPv6). */
export function listItem(v: string): string | null {
  const [addr, bits] = v.split('/');
  const fam = net.isIP(addr ?? '');
  if (!fam) return null;
  if (bits === undefined) return addr;
  return Number(bits) >= (fam === 4 ? 8 : 12) ? v : null;
}

const running = new WeakSet<DB>();
/**
 * Makes Cloudflare match: the list holds the bans now in force (nothing, once blocking at the edge is off), and each zone has the rule.
 * Safe to repeat and cheap when nothing changed. Never throws (it runs from a timer); a problem is kept for the settings page.
 */
export async function syncEdge(sys: DB, apiBase?: string): Promise<void> {
  if (running.has(sys)) return;
  running.add(sys);
  let st = loadEdge(sys);
  try {
    const c = crowdsecOn(sys), wanted = !!c?.edge;
    if (!wanted && (!st.listId || !st.count)) return; // nothing at Cloudflare to empty
    if (wanted && !streamReady(sys)) return; // the bans could not be read: keep what Cloudflare has rather than empty it
    const api = edgeApi(sys, apiBase);
    if (!api) { if (wanted) saveEdge(sys, { ...st, error: 'Set up the Cloudflare tunnel with an account ID and API token first.' }); return; }
    const { cf } = api;
    // One bulk change at a time per account: wait for the last one.
    if (st.operation) {
      const op = await cf.listOperation(st.operation);
      if (op.status === 'pending' || op.status === 'running') return;
      const failed = op.status === 'failed';
      st = { ...st, operation: '', ...(failed ? { sent: '', error: `Cloudflare could not update the list: ${op.error ?? 'no reason given'}` } : {}) };
      saveEdge(sys, st);
      if (failed) return;
    }
    const all = wanted ? [...new Set(bannedValues(sys).map(listItem).filter((x): x is string => !!x))].sort() : [];
    const items = all.slice(0, MAX_ITEMS);
    const hash = crypto.createHash('sha256').update(items.join(',')).digest('hex');
    if (wanted && !st.listId) {
      const found = (await cf.ipLists()).find((l) => l.name === LIST_NAME);
      st = { ...st, listId: found?.id ?? (await cf.createIpList(LIST_NAME, 'Kept by Frames: the addresses CrowdSec has banned. Changes made here are replaced.')) };
      saveEdge(sys, st);
    }
    if (wanted) {
      for (const zone of api.zones.filter((z) => !st.zones.includes(z))) {
        const rs = await cf.firewallRules(zone);
        if (!rs?.rules.some((r) => r.description === RULE_NAME)) await cf.addFirewallRule(zone, rs?.id ?? null, { description: RULE_NAME, expression: `ip.src in $${LIST_NAME}`, action: 'block' });
        st = { ...st, zones: [...st.zones, zone] };
        saveEdge(sys, st);
      }
    }
    if (hash !== st.sent) {
      const operation = await cf.replaceIpList(st.listId, items, 'CrowdSec ban');
      st = { ...st, sent: hash, count: items.length, operation, dropped: all.length - items.length };
    }
    saveEdge(sys, { ...st, at: new Date().toISOString(), error: null });
  } catch (e) {
    saveEdge(sys, { ...st, error: (e as Error).message || 'Cloudflare could not be reached.' });
  } finally {
    running.delete(sys);
  }
}
