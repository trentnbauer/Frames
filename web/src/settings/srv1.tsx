import { confirmAction } from '../components/dialogs';
import { SegSlider } from '../components/SegSlider';
import { useEffect, useState } from 'react';
import { api, useApi } from '../api';
import { parseMb, parseSize, showMb, showSize } from './size';
import { Modal } from '../components/Modal';
import { Access } from '../pages/Access';
import { CloudServices } from '../pages/CloudSettings';
import { People } from '../pages/People';
import { fmtDate } from '../data';
import { useStore } from '../store';
import { usePrefs } from './hooks';
import { AddAi } from './lib2';
import type { Ctx } from './sections';
import type { R, Section } from './ui';

const msg = (e: unknown) => (e instanceof Error ? e.message : 'That did not work.');
const close = (ctx: Ctx) => () => ctx.modal(null);
const act = async (ctx: Ctx, fn: () => Promise<unknown>, ok = 'Saved') => { try { await fn(); ctx.toast(ok); } catch (e) { ctx.toast(msg(e)); } };
const gb = (n: number) => (n >= 1e12 ? `${(n / 1e12).toFixed(1)} TB` : n >= 1e9 ? `${Math.round(n / 1e9)} GB` : n >= 1e6 ? `${Math.max(1, Math.round(n / 1e6))} MB` : `${Math.round(n / 1e3)} KB`);
const ROLE: Record<string, string> = { admin: 'Admin', member: 'Member', guest: 'Guest only' };
const ROLES = ['Admin', 'Member', 'Guest only'];
const roleKey = (l: string) => Object.entries(ROLE).find((e) => e[1] === l)![0];
type Inst = Record<string, any>;

/* ------------------------------------------------------------ Sign-in */
type Prov = { id: string; type: string; name: string; hasSecret?: boolean; off?: boolean };
const METHODS: [string, string, string, string, string, string][] = [
  ['passkey', 'PK', 'Passkey', 'Face ID, Touch ID or a security key. Built in.', '', ''],
  ['cloudflare', 'CF', 'Cloudflare Access', 'No sign-in screen: Access vouches for the email.', 'cloudflare', 'No team domain yet'],
  ['google', 'G', 'Google', 'Sign in with a Google account.', 'google', 'No client ID yet'],
  ['github', 'GH', 'GitHub', 'Sign in with a GitHub account.', 'github', 'No client ID yet'],
  ['dropbox', 'DB', 'Dropbox', 'Sign in with a Dropbox account.', 'dropbox', 'No app key yet'],
  ['microsoft', 'MS', 'Microsoft', 'Work or school (Entra ID). Needs your tenant ID.', 'microsoft', 'No tenant ID yet'],
  ['oidc', 'ID', 'OpenID Connect', 'Authentik, Keycloak, Authelia or any OIDC server.', 'oidc', 'Issuer address not set'],
  ['oauth2', 'O2', 'Other OAuth 2', 'Anything that gives out OAuth 2 tokens.', 'oauth2', 'Token address not set'],
];
const SESSION: [string, number][] = [['1 day', 1], ['1 week', 7], ['30 days', 30], ['90 days', 90]];
const EXPIRY: [string, number][] = [['1 week', 7], ['3 weeks', 21], ['3 months', 90], ['Never', 0]];

/* ------------------------------------------------------------ CrowdSec */
type Cs = {
  enabled: boolean; lapiUrl: string; machineId: string; failure: 'pass' | 'ban'; report: boolean; hasKey: boolean; hasMachinePassword: boolean; disabledByEnv: boolean; yourIp: string;
  edge: boolean; appsecUrl: string; accessLog: boolean;
  stream: { loaded: boolean; lastOk: string | null; error: string | null; bans: number; captchas: number; community: number };
  edgeStatus: { possible: boolean; count: number; dropped: number; at: string | null; error: string | null; pending: boolean };
};
/** How the reading of the bans is going, in a line. */
const streamLine = (cs: Cs | null) => {
  const s = cs?.stream;
  if (!cs?.enabled || !s) return '';
  if (s.error && !s.loaded) return ` CrowdSec cannot be read: ${s.error}`;
  const n = (k: number, w: string) => `${k.toLocaleString()} ${w}${k === 1 ? '' : 's'}`;
  return ` In force now: ${n(s.bans, 'ban')}${s.community ? ` (${s.community.toLocaleString()} from community blocklists)` : ''}${s.captchas ? `, ${n(s.captchas, 'captcha')}` : ''}.${s.error ? ` The last read failed: ${s.error}` : ''}`;
};
const edgeLine = (cs: Cs | null) => {
  const e = cs?.edgeStatus;
  if (!e?.possible) return ' Needs the Cloudflare tunnel set up with an account ID and API token (Settings, Cloudflare tunnel).';
  if (!cs?.edge) return '';
  if (e.error) return ` Cloudflare: ${e.error}`;
  return e.at ? ` ${e.count.toLocaleString()} address${e.count === 1 ? '' : 'es'} at Cloudflare${e.pending ? ', updating' : ''}.${e.dropped ? ` ${e.dropped.toLocaleString()} more did not fit in the 10,000 a list holds.` : ''}` : ' Setting up at Cloudflare…';
};
type Ban = { id: number; value: string; scope: string; type: string; origin: string; scenario: string; duration: string };
const BAN_FOR: [string, string][] = [['1 hour', '1h'], ['4 hours', '4h'], ['1 day', '24h'], ['1 week', '168h'], ['30 days', '720h']];
/** "3h59m12.5s" as CrowdSec writes time left, shortened to the largest unit or two. */
const left = (d: string) => { const m = /^(?:(\d+)h)?(?:(\d+)m)?/.exec(d); const h = Number(m?.[1] ?? 0), min = Number(m?.[2] ?? 0); return h >= 48 ? `${Math.round(h / 24)} days` : h ? `${h} h${min ? ` ${min} min` : ''}` : min ? `${min} min` : 'under a minute'; };

function BlockedAddresses({ ctx, cs }: { ctx: Ctx; cs: Cs | null }) {
  const list = useApi<{ items: Ban[]; community: number }>('/admin/crowdsec/decisions');
  const [value, setValue] = useState('');
  const [dur, setDur] = useState('24h');
  const [reason, setReason] = useState('');
  const [err, setErr] = useState('');
  const canWrite = !!cs?.machineId && !!cs?.hasMachinePassword;
  const add = async () => { setErr(''); try { await api('/admin/crowdsec/decisions', { body: { value: value.trim(), duration: dur, reason } }); ctx.toast(`${value.trim()} is blocked`); setValue(''); setReason(''); list.reload(); } catch (e) { setErr(msg(e)); } };
  const remove = async (b: Ban) => { if (!(await confirmAction(`Unblock ${b.value}? CrowdSec removes the ban straight away.`, { confirm: 'Unblock' }))) return; try { await api(`/admin/crowdsec/decisions/${b.id}`, { method: 'DELETE' }); ctx.toast(`${b.value} is unblocked`); list.reload(); } catch (e) { ctx.toast(msg(e)); } };
  const items = list.data?.items ?? [];
  return (
    <Modal title="Blocked addresses" sub="The bans CrowdSec holds now. Frames refuses every request from these addresses." width={760} onClose={close(ctx)}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14, marginTop: 14 }}>
        {canWrite ? (
          <form style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }} onSubmit={(e) => { e.preventDefault(); if (value.trim()) void add(); }}>
            <input className="field-in" style={{ flex: '1 1 180px', width: 'auto', minWidth: 0 }} value={value} placeholder="203.0.113.7 or 203.0.113.0/24" aria-label="Address or range to block" onChange={(e) => setValue(e.target.value)} />
            <select className="field-in" style={{ flex: '0 0 auto', width: 'auto' }} value={dur} aria-label="Block for" onChange={(e) => setDur(e.target.value)}>{BAN_FOR.map(([l, v]) => <option key={v} value={v}>{l}</option>)}</select>
            <input className="field-in" style={{ flex: '1 1 160px', width: 'auto', minWidth: 0 }} value={reason} placeholder="Reason (optional)" aria-label="Reason" maxLength={200} onChange={(e) => setReason(e.target.value)} />
            <button className="btn primary" type="submit" disabled={!value.trim()}>Block</button>
          </form>
        ) : <div style={{ fontSize: 13, color: 'var(--muted)' }}>To block and unblock addresses here, add a CrowdSec machine ID and password in the CrowdSec settings.</div>}
        {err && <div role="alert" style={{ fontSize: 13, color: 'var(--danger)' }}>{err}</div>}
        {cs?.yourIp && <div style={{ fontSize: 12.5, color: 'var(--muted)' }}>You are connecting from {cs.yourIp}. Frames will not let you block it.</div>}
        {list.error ? <div role="alert" style={{ fontSize: 13, color: 'var(--danger)' }}>{list.error}</div>
          : !list.data ? <div style={{ fontSize: 13, color: 'var(--muted)' }}>Asking CrowdSec…</div>
          : !items.length ? <div style={{ fontSize: 13, color: 'var(--muted)' }}>No addresses are blocked.</div>
          : <div style={{ overflowX: 'auto' }}><table className="cmp-table" style={{ marginTop: 0, fontSize: 13 }}>
              <thead><tr><th style={{ width: 'auto' }}>Address</th><th style={{ width: 'auto' }}>Why</th><th style={{ width: 'auto' }}>Ends in</th><th style={{ width: 'auto' }}></th></tr></thead>
              <tbody>{items.map((b) => <tr key={b.id}>
                <td style={{ fontFamily: "'IBM Plex Mono',monospace", whiteSpace: 'nowrap' }}>{b.value}{b.type !== 'ban' && <span style={{ color: 'var(--muted)' }}> · {b.type}</span>}</td>
                <td style={{ overflowWrap: 'break-word' }}>{b.scenario || b.origin}</td>
                <td style={{ whiteSpace: 'nowrap' }}>{left(b.duration)}</td>
                <td style={{ textAlign: 'right' }}>{canWrite && <button className="btn" onClick={() => void remove(b)} aria-label={`Unblock ${b.value}`}>Unblock</button>}</td>
              </tr>)}</tbody>
            </table></div>}
        {!!list.data?.community && <div style={{ fontSize: 12.5, color: 'var(--muted)' }}>{list.data.community.toLocaleString()} more come from CrowdSec community blocklists. They are enforced but not listed here.</div>}
        <div style={{ fontSize: 12.5, color: 'var(--muted)' }}>A captcha decision asks that visitor to pass the bot check (Cloudflare Turnstile, above) instead of blocking them. Until the bot check is set up, they are let in.</div>
      </div>
    </Modal>
  );
}

export function useSignin(ctx: Ctx): Section {
  const a = useApi<{ enabled: boolean; password?: boolean; providers: Prov[]; testedBy: { provider: string } | null; publicUrl: string; disabledByEnv?: boolean }>('/auth/config');
  const inst = useApi<Inst>('/admin/instance');
  const mfa = useApi<{ policy: 'off' | 'admins' | 'members' }>('/auth/mfa');
  const ts = useApi<{ enabled: boolean; siteKey: string; signin: boolean; shares: boolean; hasSecret: boolean; disabledByEnv: boolean; startsInSec?: number }>('/admin/turnstile');
  const saveTs = async (body: object, ok: string) => { await act(ctx, () => api('/admin/turnstile', { method: 'PUT', body }), ok); ts.reload(); };
  const cs = useApi<Cs>('/admin/crowdsec');
  const saveCs = async (body: object, ok: string) => { await act(ctx, () => api('/admin/crowdsec', { method: 'PUT', body }), ok); cs.reload(); };
  const [csTest, setCsTest] = useState<{ ok: boolean; text: string } | null>(null);
  const testCs = async () => {
    setCsTest({ ok: true, text: 'Testing…' });
    try {
      const r = await api<{ bouncer: string; machine: string | null }>('/admin/crowdsec/test', { body: {} });
      const bad = [r.bouncer, r.machine].filter(Boolean).join(' ');
      setCsTest(bad ? { ok: false, text: bad } : { ok: true, text: r.machine === null ? 'The bouncer key works.' : 'The bouncer key and the machine both work.' });
    } catch (e) { setCsTest({ ok: false, text: msg(e) }); }
  };
  const reload = () => { a.reload(); inst.reload(); ts.reload(); cs.reload(); };
  const put = async (body: object) => { await act(ctx, () => api('/admin/instance', { method: 'PUT', body })); inst.reload(); };
  const i = inst.data;
  const configure = (type?: string) => ctx.modal(<Modal title={METHODS.find((m) => m[4] === type)?.[2] ?? "Sign-in methods"} sub="Set up and test this sign-in method." width={760} onClose={() => { ctx.modal(null); reload(); }}><Access focus={type} /></Modal>);
  const rows: R[] = METHODS.map(([k, icon, label, hint, type, fail]) => {
    const p = a.data?.providers.find((x) => x.type === type);
    const on = k === 'passkey' ? true : !!p && !p.off;
    const tested = !!p && a.data?.testedBy?.provider === p.id;
    return {
      id: `m_${k}`, t: 'method', icon, label, hint, value: on, togDisabled: k === 'passkey' ? 'Built in: people add passkeys under Settings, Password & security' : undefined,
      method: {
        on, configured: !!p, builtIn: k === 'passkey', test: tested || on ? 'pass' : 'none', failWith: fail, configure: () => (k === 'passkey' ? ctx.goto('lib', 'security') : configure(type)),
        setOn: async (v) => { if (!p) { ctx.toast(`Set up ${label} first: press Configure`); return; } await act(ctx, () => api(`/auth/methods/${p.id}`, { method: 'PUT', body: { on: v } })); a.reload(); },
        runTest: () => { if (!p) { ctx.toast(`${fail} · press Configure`); return; } window.location.assign(`/auth/login/${p.id}?test=1`); },
      },
    };
  });
  const closeSess = (n: number) => SESSION.find((s) => s[1] === n)?.[0] ?? `${n} days`;
  return {
    key: 'signin', name: 'Sign-in & access', hint: 'How people get in.',
    groups: [
      { title: 'Sign-in methods · test before turning on', rows },
      { title: 'Password sign-in', rows: [{ id: 'passwordSignin', t: 'toggle', label: 'Allow password sign-in', hint: 'People set their own password in Password & security. Turn this off to hide the option and refuse all password sign-in attempts. Does not affect the temporary emergency administrator or the separate AUTH_PASSWORD shared password.', value: !!a.data?.password, set: async (v: boolean) => { await act(ctx, () => api('/auth/config', { method: 'PUT', body: { password: v } })); a.reload(); } }] },
      { title: 'Two-factor authentication', rows: [{ id: 'mfaPolicy', t: 'select', label: 'Require two-factor authentication', hint: 'Passkey with device verification or an authenticator app. Guests are exempt. Verify your own factor before enforcing this.', opts: ['Not enforced', 'Enforced for Admins', 'Enforced for All Members'], value: ({ off: 'Not enforced', admins: 'Enforced for Admins', members: 'Enforced for All Members' })[mfa.data?.policy ?? 'off'], set: async (value) => { await act(ctx, () => api('/auth/mfa', { method: 'PUT', body: { policy: ({ 'Not enforced': 'off', 'Enforced for Admins': 'admins', 'Enforced for All Members': 'members' } as Record<string, string>)[value] } })); mfa.reload(); } }] },
      { title: 'Sessions', rows: [
        { id: 'signup', t: 'toggle', label: 'Allow anyone to sign up', hint: 'Off: invite only.', value: !!i?.signups, togDisabled: i?.signupsLocked ? 'Set by ALLOW_SIGNUPS on this server' : undefined, env: i?.signupsLocked ? 'ALLOW_SIGNUPS' : undefined, set: (v) => void put({ signups: v }) },
        { id: 'newRole', t: 'select', label: 'New people join as', opts: ROLES, value: ROLE[i?.defaultRole ?? 'member'], set: (v) => void put({ defaultRole: roleKey(v) }) },
        { id: 'session', t: 'select', label: 'Stay signed in for', opts: [...SESSION.map((s) => s[0]), ...(i && !SESSION.some((s) => s[1] === i.sessionDays) ? [closeSess(i.sessionDays)] : [])], value: closeSess(i?.sessionDays ?? 14), env: i?.sessionDaysLocked ? 'SESSION_DAYS' : undefined, set: (v) => { if (i?.sessionDaysLocked) { ctx.toast('Set by SESSION_DAYS on this server'); return; } const n = SESSION.find((s) => s[0] === v)?.[1]; if (n) void put({ sessionDays: n }); } },
      ] },
      { title: 'Guest links', rows: [
        { id: 'guestExpiry', t: 'select', label: 'Expire after', opts: EXPIRY.map((e) => e[0]), value: EXPIRY.find((e) => e[1] === i?.shareExpireDays)?.[0] ?? '3 weeks', set: (v) => void put({ shareExpireDays: EXPIRY.find((e) => e[0] === v)![1] }) },
        { id: 'guestDl', t: 'toggle', label: 'Guests can download files', value: !!i?.shareDownload, set: (v) => void put({ shareDownload: v }) },
        { id: 'guestName', t: 'toggle', label: 'Ask guests for their name', hint: 'So you know whose ratings are whose.', value: i?.shareAskName !== false, set: (v) => void put({ shareAskName: v }) },
      ] },
      { title: 'Bot check · Cloudflare Turnstile', rows: [
        { id: 'tsOn', t: 'toggle', label: 'Use the bot check', hint: ts.data?.disabledByEnv ? 'Switched off by TURNSTILE_DISABLE=true on this server. Remove that setting and restart to use it.' : 'Ask people to pass a short check, run by Cloudflare, before they sign in or open a share link. If Cloudflare cannot be reached, or does not accept the secret key, people are let through rather than locked out. The check is not asked for the first five minutes after Frames starts or restarts.' + ((ts.data?.startsInSec ?? 0) > 0 && ts.data?.enabled ? ` It starts in ${Math.ceil((ts.data?.startsInSec ?? 0) / 60)} min.` : ''), value: !!ts.data?.enabled, togDisabled: ts.data?.disabledByEnv ? 'Switched off by TURNSTILE_DISABLE=true on this server' : undefined, env: ts.data?.disabledByEnv ? 'TURNSTILE_DISABLE' : undefined, set: (v: boolean) => void saveTs({ enabled: v }, v ? 'The bot check is on' : 'The bot check is off') },
        { id: 'tsSite', t: 'text', label: 'Site key', hint: 'From your Turnstile widget in the Cloudflare dashboard. A wrong site key cannot be detected: if the check stops showing, start Frames with TURNSTILE_DISABLE=true and correct the keys.', dep: 'tsOn', value: ts.data?.siteKey ?? '', ph: '0x4AAAAAAA…', set: (v: string) => void saveTs({ siteKey: v }, 'Site key saved') },
        { id: 'tsSecret', t: 'text', label: 'Secret key', hint: 'Never shown again.', dep: 'tsOn', inputType: 'password', value: '', ph: ts.data?.hasSecret ? 'Saved. Type to replace' : '0x4AAAAAAA…', set: (v: string) => { if (v.trim()) void saveTs({ secret: v }, 'Secret key saved'); } },
        { id: 'tsSignin', t: 'toggle', label: 'On the sign-in page', dep: 'tsOn', value: !!ts.data?.signin, set: (v: boolean) => void saveTs({ signin: v }, 'Saved') },
        { id: 'tsShares', t: 'toggle', label: 'On share links', hint: 'A signed-in person is not asked.', dep: 'tsOn', value: !!ts.data?.shares, set: (v: boolean) => void saveTs({ shares: v }, 'Saved') },
      ] },
      { title: 'Blocking · CrowdSec', rows: [
        { id: 'csOn', t: 'toggle', label: 'Block addresses CrowdSec has banned', hint: cs.data?.disabledByEnv ? 'Switched off by CROWDSEC_DISABLE=true on this server. Remove that setting and restart to use it.' : 'Read the bans from your CrowdSec Security Engine and refuse those visitors. Behind a reverse proxy or the tunnel, TRUST_PROXY must be true so Frames sees the visitor’s address.', value: !!cs.data?.enabled, togDisabled: cs.data?.disabledByEnv ? 'Switched off by CROWDSEC_DISABLE=true on this server' : undefined, env: cs.data?.disabledByEnv ? 'CROWDSEC_DISABLE' : undefined, set: (v: boolean) => void saveCs({ enabled: v }, v ? 'CrowdSec blocking is on' : 'CrowdSec blocking is off') },
        { id: 'csUrl', t: 'text', label: 'Local API address', hint: 'Where Frames reaches CrowdSec, with no path.', value: cs.data?.lapiUrl ?? '', ph: 'http://crowdsec:8080', set: (v: string) => void saveCs({ lapiUrl: v }, 'Address saved') },
        { id: 'csKey', t: 'text', label: 'Bouncer key', hint: 'From cscli bouncers add frames. Never shown again.', inputType: 'password', value: '', ph: cs.data?.hasKey ? 'Saved. Type to replace' : 'Paste the key', set: (v: string) => { if (v.trim()) void saveCs({ key: v }, 'Bouncer key saved'); } },
        { id: 'csMachine', t: 'text', label: 'Machine ID', hint: 'Optional, with its password: lets Frames add and remove bans, and report addresses that misbehave. From cscli machines add frames --auto -f - (it prints the login and password).', value: cs.data?.machineId ?? '', ph: 'frames', set: (v: string) => void saveCs({ machineId: v }, 'Machine ID saved') },
        { id: 'csPass', t: 'text', label: 'Machine password', hint: 'Never shown again.', inputType: 'password', value: '', ph: cs.data?.hasMachinePassword ? 'Saved. Type to replace' : 'Paste the password', set: (v: string) => { if (v.trim()) void saveCs({ machinePassword: v }, 'Machine password saved'); } },
        { id: 'csReport', t: 'toggle', label: 'Ban addresses that misbehave', hint: 'Five wrong passwords, two-factor codes or share-link PINs within ten minutes ban the address for four hours; so do ten share links that do not exist, or a flood of requests. Three requests for things scanners look for (/wp-login.php, /.env) ban it for a day. Needs the machine. Addresses on your own network are never reported.', dep: 'csOn', value: !!cs.data?.report, set: (v: boolean) => void saveCs({ report: v }, 'Saved') },
        { id: 'csEdge', t: 'toggle', label: 'Also block them at Cloudflare', hint: 'Copies the bans to a Cloudflare IP list with a firewall rule that blocks it, so banned visitors are turned away before they reach the tunnel. The API token also needs Account Filter Lists: Edit and Zone WAF: Edit. Community blocklists are left out; a list holds 10,000.' + edgeLine(cs.data), dep: 'csOn', value: !!cs.data?.edge, togDisabled: cs.data && !cs.data.edgeStatus.possible && !cs.data.edge ? 'Set up the Cloudflare tunnel with an API token first' : undefined, set: (v: boolean) => void saveCs({ edge: v }, v ? 'Blocking at Cloudflare is on' : 'Blocking at Cloudflare is off') },
        { id: 'csAppsec', t: 'text', label: 'AppSec address', hint: 'Optional: CrowdSec’s web application firewall. Each request (its address, headers and a JSON body, never the sign-in cookie) is checked by it first. Leave empty not to use it. If it does not answer within a second the request goes through.', dep: 'csOn', value: cs.data?.appsecUrl ?? '', ph: 'http://crowdsec:7422', set: (v: string) => void saveCs({ appsecUrl: v }, v.trim() ? 'AppSec address saved' : 'AppSec is off') },
        { id: 'csLog', t: 'toggle', label: 'Write an access log for CrowdSec', hint: 'One line per request, in the nginx format, to the container’s log. Point CrowdSec at it (Docker source, label type: nginx) and its web scenarios can ban scanners and crawlers. Share-link tokens and sign-in codes are left out.', dep: 'csOn', value: !!cs.data?.accessLog, set: (v: boolean) => void saveCs({ accessLog: v }, v ? 'Access log on' : 'Access log off') },
        { id: 'csFail', t: 'select', label: 'If CrowdSec cannot be reached', hint: 'Blocking everyone is safer but means an outage of CrowdSec is an outage of Frames. Your own network is always let in.', dep: 'csOn', opts: ['Let people in', 'Block everyone'], value: cs.data?.failure === 'ban' ? 'Block everyone' : 'Let people in', set: (v: string) => void saveCs({ failure: v === 'Block everyone' ? 'ban' : 'pass' }, 'Saved') },
        { id: 'csTest', t: 'button', label: 'Test connection', hint: <>Checks the address, the bouncer key and, if set, the machine.{csTest && <div style={{ marginTop: 4, color: csTest.text === 'Testing…' ? 'var(--text2)' : csTest.ok ? 'var(--ok)' : 'var(--danger)' }}>{csTest.text}</div>}</>, meta: 'Test', act: () => void testCs() },
        { id: 'csList', t: 'link', label: 'Blocked addresses', hint: 'See who is blocked, block an address or range, and unblock.' + streamLine(cs.data), meta: 'Open', act: () => ctx.modal(<BlockedAddresses ctx={ctx} cs={cs.data} />) },
      ] },
      { title: 'Access control', rows: [
        { id: 'requireSignin', t: 'toggle', label: 'Require sign-in', hint: 'Off: anyone who can reach Frames can use it. Test a method first.', value: !!a.data?.enabled && !a.data?.disabledByEnv, env: a.data?.disabledByEnv ? 'AUTH_DISABLE' : undefined, togDisabled: a.data?.disabledByEnv ? 'All sign-in is switched off by AUTH_DISABLE on this server' : undefined, set: async (v: boolean) => { await act(ctx, () => api('/auth/config', { method: 'PUT', body: { enabled: v } })); a.reload(); } },
        { id: 'allowList', t: 'link', label: 'Who is allowed in and the public address', hint: 'The allowed list (from the accounts under Members) and the address sign-in comes back to.', meta: 'Open', act: () => configure() },
      ] },
    ],
  };
}

/* ------------------------------------------------------------ Members */
type U = { id: number; name: string; email: string; provider: string; role: 'admin' | 'member' | 'guest'; disabled: boolean; invited: boolean; created: string; photos: number; bytes: number };
function Invite({ ctx, reload }: { ctx: Ctx; reload: () => void }) {
  const [email, setEmail] = useState('');
  const [role, setRole] = useState('Member');
  const [note, setNote] = useState('');
  const [err, setErr] = useState('');
  const ok = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email.trim());
  const send = async () => { try { await api('/admin/users', { body: { email: email.trim(), role: roleKey(role), note } }); ctx.toast(`Invite sent to ${email.trim()} · added to Members, so they can sign in`); ctx.modal(null); reload(); } catch (e) { setErr(msg(e)); } };
  return (
    <Modal title="Invite someone" sub="They get an account, which puts them on the allowed list, and are sent an email if email is set up." width={540} onClose={close(ctx)} foot={<><span className="grow" /><button className="btn primary" disabled={!ok} onClick={() => void send()}>Send invite</button></>}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14, marginTop: 14 }}>
        <input className="field-in" autoFocus value={email} placeholder="name@example.com" aria-label="Email address" onChange={(e) => setEmail(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && ok) void send(); }} />
        <div className="seg" role="group" aria-label="Role" style={{ alignSelf: 'flex-start' }}><SegSlider />{ROLES.map((r) => <button key={r} className={role === r ? 'on' : ''} aria-pressed={role === r} onClick={() => setRole(r)}>{r}</button>)}</div>
        <div style={{ fontSize: 12.5, color: 'var(--muted)' }}>{{ Admin: 'Everything, including these server settings.', Member: 'Their own library, shoots and compositions.', 'Guest only': 'Only sees compositions shared with them. Can rate and suggest.' }[role]}</div>
        <textarea className="field-in" rows={3} value={note} placeholder="Add a note…" aria-label="A note" onChange={(e) => setNote(e.target.value)} />
        {err && <div role="alert" style={{ fontSize: 13, color: 'var(--danger)' }}>{err}</div>}
      </div>
    </Modal>
  );
}

export function useMembers(ctx: Ctx): Section {
  const d = useApi<{ users: U[] }>('/admin/users');
  const sys = useApi<{ dataDisk: { total: number; free: number } }>('/admin/system');
  const inst = useApi<Inst>('/admin/instance');
  const { me } = useStore();
  const users = d.data?.users ?? [];
  const total = users.reduce((n, u) => n + u.bytes, 0);
  const disk = sys.data?.dataDisk;
  const first = (u: U) => (u.name || u.email).split(' ')[0];
  const manage = () => ctx.modal(<Modal title="Manage people" sub="Folders, security recovery, switching someone off, deleting their data, the privacy page and reports." width={760} onClose={() => { ctx.modal(null); d.reload(); }}><People /></Modal>);
  return {
    key: 'people', name: 'Members', hint: 'Who can sign in to this Frames.',
    action: { label: '+ Invite', act: () => ctx.modal(<Invite ctx={ctx} reload={d.reload} />) },
    groups: [
      { title: 'Members', rows: [
        { id: 'pStorage', t: 'meter', label: 'Storage used', hint: users.filter((u) => u.bytes > 0).map((u) => `${first(u)} ${gb(u.bytes)}`).join(' · ') || 'Nothing yet', pct: disk?.total ? ((disk.total - disk.free) / disk.total) * 100 : 0, text: disk?.total ? `${gb(disk.total - disk.free)} of ${gb(disk.total)}` : gb(total) },
        ...users.map((u): R => ({
          id: `u${u.id}`, t: 'select', icon: (u.name || u.email).split(/\s+/).map((w) => w[0] ?? '').join('').slice(0, 2).toUpperCase(), label: u.name || u.email,
          hint: `${u.email || (u.provider === 'emergency' ? 'temporary' : 'No email address: add one under Manage people')}${u.id === me?.id ? ' · you' : u.invited ? ` · invited ${fmtDate(u.created, { day: 'numeric', month: 'short' })}` : ''}${u.disabled ? ' · switched off' : ''}${u.role === 'guest' ? ' · guests store nothing' : ` · ${gb(u.bytes)} · ${u.photos.toLocaleString()} photos`}`,
          opts: ROLES, value: ROLE[u.role], set: async (v: string) => { await act(ctx, () => api(`/admin/users/${u.id}`, { method: 'PATCH', body: { role: roleKey(v) } })); d.reload(); },
        })),
      ] },
      { title: 'Defaults', rows: [
        { id: 'shareLib', t: 'toggle', label: 'Members can see each other’s shoots', value: !!inst.data?.membersSeeShoots, set: async (v: boolean) => { await act(ctx, () => api('/admin/instance', { method: 'PUT', body: { membersSeeShoots: v } })); inst.reload(); } },
        { id: 'manage', t: 'link', label: 'Folders, security recovery, switching off, deleting data, privacy page', hint: 'Per-person tools and the page everyone can read about their data.', meta: 'Manage people', act: manage },
      ] },
    ],
  };
}

/* ------------------------------------------------- Storage */
const PREVIEW: [string, number][] = [['1600 px', 1600], ['2400 px', 2400], ['3072 px', 3072], ['4096 px', 4096]];
const QUALITY = [70, 75, 80, 85, 88, 90, 95];
const WHO: [string, string][] = [['Admins and members', 'members'], ['Admins only', 'admins']];
const SYNC: [string, number][] = [['Every 15 min', 15], ['Every hour', 60], ['Every 6 hours', 360]];
const COPY_PX = ['2048 px', '3072 px', '4096 px', '6144 px'];
const OTHER_PROV: [string, string, string, string][] = [['cpIcloud', 'iC', 'iCloud shared albums', 'Public shared-album links only. No sign-in needed.'], ['cpS3', 'S3', 'S3-compatible', 'AWS S3, Backblaze B2, Cloudflare R2, MinIO.'], ['cpWebdav', 'WD', 'WebDAV / Nextcloud', 'Members enter their own server address.'], ['cpSmb', 'SM', 'Network share (SMB)', 'A NAS folder on your network.']];
export function useFolders(ctx: Ctx): Section {
  const info = useApi<{ internalDir: string; libraries: { path: string }[] }>('/settings');
  const sys = useApi<{ libraryDisk: { path: string; total: number; free: number } }>('/admin/system');
  const inst = useApi<Inst>('/admin/instance');
  const xmp = useApi<{ location: 'next' | 'folder' }>('/admin/xmp-location');
  const conv = useApi<{ running: boolean; done: number; total: number; converted: number; outdated: number }>('/admin/convert-all');
  useEffect(() => { if (!conv.data?.running) return; const t = setInterval(conv.reload, 1500); return () => clearInterval(t); }, [conv.data?.running]); // eslint-disable-line react-hooks/exhaustive-deps
  const cl = useApi<{ providers: { id: string; label: string; configured: boolean; clientId?: string; hasSecret?: boolean }[]; redirectUri: string }>('/cloud');
  const prefs = usePrefs('server');
  const put = async (body: object) => { await act(ctx, () => api('/admin/instance', { method: 'PUT', body })); inst.reload(); };
  const libs = (info.data?.libraries ?? []).filter((l) => l.path !== info.data?.internalDir);
  const dk = sys.data?.libraryDisk;
  const [cfgOpen, setCfgOpen] = useState<string | null>(null); // the provider whose app ID and secret are showing
  const provs = cl.data?.providers ?? [];
  const ABBR: Record<string, string> = { google: 'GD', dropbox: 'DB', onedrive: 'OD' };
  const C = inst.data?.cloudOn !== false, L = inst.data?.localOn !== false;
  const cOrig = !!inst.data?.cloudOrig, lOrig = !!inst.data?.localOrig;
  const used = dk?.total ? dk.total - dk.free : 0;
  const redirect = cl.data?.redirectUri ?? '';
  const providerRows: R[] = [
    ...provs.flatMap((p): R[] => {
      const open = cfgOpen === p.id;
      const row: R = { id: `cp_${p.id}`, t: 'method', icon: ABBR[p.id] ?? p.id.slice(0, 2).toUpperCase(), label: p.label, hint: p.configured ? `Uses your ${p.label} app · client ID set` : 'Needs an app ID.', value: p.configured, togDisabled: 'Set or clear the app under Configure',
        method: { open, on: p.configured, configured: p.configured, test: p.configured ? 'pass' : 'none', failWith: 'App ID not set', configure: () => setCfgOpen(open ? null : p.id), setOn: () => ctx.toast('Set or clear the app under Configure'), runTest: () => ctx.toast(p.configured ? `${p.label} is set up` : 'App ID not set · press Configure') } };
      if (!open) return [row];
      return [row,
        { id: `cpId_${p.id}`, t: 'text', indent: true, label: 'App ID', value: p.clientId ?? '', ph: 'Paste the app ID', set: async (v: string) => { await act(ctx, () => api(`/cloud/client/${p.id}`, { method: 'PUT', body: { clientId: v } })); cl.reload(); } },
        { id: `cpSec_${p.id}`, t: 'text', indent: true, label: 'Client secret', inputType: 'password', value: '', ph: p.hasSecret ? 'Saved. Type to replace' : 'Paste the client secret', set: async (v: string) => { if (v) { await act(ctx, () => api(`/cloud/client/${p.id}`, { method: 'PUT', body: { clientSecret: v } })); cl.reload(); } } },
        { id: `cpRedirect_${p.id}`, t: 'link', indent: true, label: 'Redirect URL', hint: `${redirect} · paste this into your ${p.label} app settings`, meta: 'Copy', act: () => { void navigator.clipboard?.writeText(redirect); ctx.toast('Copied the redirect URL'); } },
      ];
    }),
    ...OTHER_PROV.map(([id, icon, label, hint]): R => ({ id, t: 'method', icon, label, hint, value: false, togDisabled: 'Not in this version of Frames', method: { on: false, test: 'none', failWith: 'Not available', configure: () => ctx.toast(`${label} is not in this version of Frames`), setOn: () => ctx.toast(`${label} is not in this version of Frames`), runTest: () => ctx.toast(`${label} is not in this version of Frames`) } })),
  ];
  const setSize = (key: 'maxUploadMb' | 'cloudMaxFileMb') => (v: string) => { const mb = parseMb(v); if (mb === null || mb > 102400) { ctx.toast('Type a size like 500 MB or 2 GB (up to 100 GB)'); return; } void put({ [key]: mb }); };
  const copyPx = (key: 'localPx' | 'cloudPx', dflt: number): R['value'] => `${inst.data?.[key] ?? dflt} px`;
  const notice = !L && !C ? 'No storage is on, so nobody can add photos. Photos already in Frames stay where they are.'
    : !L && C && !cOrig ? 'Originals live only in the cloud. Frames keeps smaller copies and fetches the original when someone exports it, so deleting a photo in the cloud deletes its only full-size original.' : undefined;
  return {
    key: 'folders', name: 'Storage', hint: 'Where photos are kept: on this server, in members’ cloud accounts, or both.', notice,
    groups: [
      { title: 'App limits', rows: [
        { id: 'userQuota', t: 'text', label: 'Storage per person', hint: 'Total space each member can use in Frames, across local and cloud storage. Type a size such as 2 GB, 500 MB or 1 TB. Leave empty for no limit. Uploads and syncs pause at the limit. Administrators aren’t limited.', value: showSize((inst.data as unknown as { userQuotaGb?: number })?.userQuotaGb ?? 0), ph: 'No limit', set: (v: string) => { const gb = parseSize(v); if (gb === null) { ctx.toast('Type a size like 2 GB or 500 MB, or leave it empty for no limit'); return; } void put({ userQuotaGb: gb }); } },
      ] },
      { title: 'Previews · both', rows: [
        { id: 'previewSize', t: 'select', label: 'Largest preview', hint: 'The most pixels any photo’s preview can have on this server. Everyone can choose smaller in their own settings.', opts: PREVIEW.map((p) => p[0]), value: PREVIEW.find((p) => p[1] === inst.data?.previewPx)?.[0] ?? '2400 px', set: (v) => void put({ previewPx: PREVIEW.find((p) => p[0] === v)![1] }) },
        { id: 'previewQuality', t: 'select', label: 'Highest preview quality', hint: 'JPEG quality, 70 to 95. Lower makes smaller files; 85 is hard to tell apart on screen. Everyone can choose lower.', opts: QUALITY.map(String), value: String(inst.data?.previewQuality ?? 90), set: (v) => void put({ previewQuality: Number(v) }) },
        { id: 'convertAll', t: 'button', label: 'Convert everyone’s previews', hint: conv.data?.running ? `Converting… ${conv.data.done.toLocaleString()} of ${conv.data.total.toLocaleString()}` : (conv.data?.outdated ?? 0) > 0 ? `${conv.data!.outdated.toLocaleString()} preview${conv.data!.outdated === 1 ? ' was' : 's were'} made to other standards (a new size or quality limit, or a person’s own setting). Converts them to what is allowed now. Originals are not touched.` : 'Every preview matches the current standards.', meta: conv.data?.running ? 'Working…' : 'Convert', act: async () => { if (conv.data?.running) return; if (!(conv.data?.outdated ?? 0)) { ctx.toast('Nothing to convert'); return; } if (!(await confirmAction(`Convert ${conv.data!.outdated.toLocaleString()} preview${conv.data!.outdated === 1 ? '' : 's'} across all members now?\n\nThis runs in the background and can take a while on a large library.`))) return; await act(ctx, () => api('/admin/convert-all', { body: {} }), 'Converting previews in the background'); conv.reload(); } },
      ] },
      { title: 'Local storage', meta: L ? (used ? `${gb(used)} of ${gb(dk!.total)} used` : '') : 'Off', rows: [
        { id: 'localOn', t: 'toggle', icon: 'LS', label: 'Local storage', hint: L ? 'Upload photos to this server and read the library folder.' : 'Off: nobody can upload, and the library folder isn’t read. Photos already here stay.', value: L, set: async (v: boolean) => { if (!v && !(await confirmAction('Turn off local storage?\n\nNobody will be able to upload photos to Frames, and the library folder will not be read. Photos already in Frames stay where they are.'))) return; void put({ localOn: v }); } },
        { id: 'libPath', t: 'text', indent: true, show: L, label: 'Library folder', value: libs[0]?.path ?? '', disabled: true, env: 'LIBRARY_DIRS' },
        { id: 'disk', t: 'meter', indent: true, show: L, label: 'Disk', hint: dk?.path, pct: dk?.total ? ((dk.total - dk.free) / dk.total) * 100 : 0, text: dk?.total ? `${gb(dk.total - dk.free)} of ${gb(dk.total)}` : '' },
        { id: 'localOrig', t: 'toggle', indent: true, show: L, label: 'Store original quality', hint: lOrig ? 'Uploads are kept exactly as they are.' : 'Uploads are kept as smaller copies, so downloading one later gives that copy, not the file that was uploaded.', value: lOrig, set: (v: boolean) => void put({ localOrig: v }) },
        { id: 'localPx', t: 'seg', indent: true, show: L && !lOrig, label: 'Resize to', hint: 'Longest side. Print sizes still use the original’s size.', opts: COPY_PX, value: copyPx('localPx', 6144), set: (v: string) => void put({ localPx: parseInt(v, 10) }) },
        { id: 'localQ', t: 'select', indent: true, show: L && !lOrig, label: 'JPEG quality', hint: 'Lower makes smaller files.', opts: QUALITY.map(String), value: String(inst.data?.localQ ?? 80), set: (v: string) => void put({ localQ: Number(v) }) },
        { id: 'maxUpload', t: 'text', indent: true, show: L, label: 'Largest upload', hint: 'The biggest single photo, such as 500 MB or 2 GB. Overrides MAX_UPLOAD_MB.', value: showMb(Number(inst.data?.maxUploadMb) || 2048), ph: '2 GB', set: setSize('maxUploadMb') },
      ] },
      { title: 'Cloud storage', meta: C ? `${provs.filter((p) => p.configured).length} of ${provs.length} providers set up` : 'Off', rows: [
        { id: 'cloudOn', t: 'toggle', icon: 'CS', label: 'Cloud storage', hint: C ? 'Members bring photos in from their own cloud accounts. Frames only reads: it never changes, moves or deletes files there.' : 'Off: nobody can connect a cloud account. Photos already copied in stay.', value: C, set: (v: boolean) => void put({ cloudOn: v }) },
        { id: 'cloudOrig', t: 'toggle', indent: true, show: C, label: 'Store original quality', hint: cOrig ? 'Cloud photos are copied here exactly as they are.' : 'Cloud photos are kept here as smaller copies. The original stays in the cloud and is fetched when someone exports it.', value: cOrig, set: (v: boolean) => void put({ cloudOrig: v }) },
        { id: 'cloudPx', t: 'seg', indent: true, show: C && !cOrig, label: 'Resize to', hint: 'Longest side. Print sizes still use the original’s size.', opts: COPY_PX, value: copyPx('cloudPx', 4096), set: (v: string) => void put({ cloudPx: parseInt(v, 10) }) },
        { id: 'cloudQ', t: 'select', indent: true, show: C && !cOrig, label: 'JPEG quality', hint: 'Lower makes smaller files.', opts: QUALITY.map(String), value: String(inst.data?.cloudQ ?? 80), set: (v: string) => void put({ cloudQ: Number(v) }) },
        { id: 'cpWho', t: 'select', indent: true, show: C, label: 'Who can connect cloud storage', hint: 'Guests never can.', opts: WHO.map((w) => w[0]), value: WHO.find((w) => w[1] === inst.data?.cloudWho)?.[0] ?? 'Admins and members', set: (v) => void put({ cloudWho: WHO.find((w) => w[0] === v)![1] }) },
        { id: 'cpMinSync', t: 'select', indent: true, show: C, label: 'Fastest sync allowed', hint: 'Members can’t check more often than this.', opts: SYNC.map((s) => s[0]), value: SYNC.find((s) => s[1] === inst.data?.cloudMinSyncMin)?.[0] ?? 'Every 15 min', set: (v) => void put({ cloudMinSyncMin: SYNC.find((s) => s[0] === v)![1] }) },
        { id: 'maxCloudFile', t: 'text', indent: true, show: C, label: 'Largest cloud import', hint: 'Larger files are skipped and listed as errors. Overrides CLOUD_MAX_FILE_MB.', value: showMb(Number(inst.data?.cloudMaxFileMb) || 1024), ph: '1 GB', set: setSize('cloudMaxFileMb') },
      ] },
      { title: 'Cloud providers', rows: C ? providerRows : [] },
      { title: 'Files · both', rows: [
        { id: 'sidecar', t: 'seg', label: 'Where sidecar files go', hint: 'Next to photo is what Lightroom and Capture One expect.', opts: ['Next to photo', 'Frames folder'], value: xmp.data?.location === 'folder' ? 'Frames folder' : 'Next to photo', set: async (v: string) => { await act(ctx, () => api('/admin/xmp-location', { method: 'PUT', body: { location: v === 'Frames folder' ? 'folder' : 'next' } })); xmp.reload(); } },
        { id: 'allowOrig', t: 'toggle', label: 'Allow original downloads on portfolios', hint: 'Only for photos stored at original quality.', value: !!inst.data?.allowOriginals, set: (v) => void put({ allowOriginals: v }) },
      ] },
    ],
  };
}

/* ------------------------------------------------------------ Backup */
const EVERY: [string, number][] = [['Day', 1], ['Week', 7], ['Month', 30]];
export function useBackup(ctx: Ctx): Section {
  const inst = useApi<Inst>('/admin/instance');
  const list = useApi<{ archives: { name: string; bytes: number; at: string }[] }>('/admin/restore');
  const s3 = useApi<{ configured: boolean }>('/admin/backup/s3');
  const cloud = useApi<{ connected: boolean; provider: string }>('/admin/backup/cloud');
  const put = async (body: object) => { await act(ctx, () => api('/admin/instance', { method: 'PUT', body })); inst.reload(); };
  const to = s3.data?.configured ? 'S3 bucket' : cloud.data?.connected ? 'Google Drive' : 'This server';
  const dest = to === 'This server' ? 'This server' : to;
  const configure = async () => { const { Restore, S3Backup, CloudBackup } = await import('../pages/ServerSettings'); ctx.modal(<Modal title="Off-server copies and restore" sub="Copy backups to S3 or a cloud account, or restore from a file." width={760} onClose={() => { ctx.modal(null); s3.reload(); cloud.reload(); list.reload(); }}><S3Backup /><CloudBackup /><Restore /></Modal>); };
  const restore = async (name: string) => { if (!(await confirmAction(`Restore from ${name}? It is checked first and applied the next time Frames starts. Everyone is signed out.`))) return; await act(ctx, () => api('/admin/restore', { body: { name } }), 'Checked · applied the next time Frames starts'); list.reload(); };
  const when = (iso: string) => { const d = new Date(iso); const day = d.toDateString() === new Date().toDateString() ? 'Today' : d.toDateString() === new Date(Date.now() - 86_400_000).toDateString() ? 'Yesterday' : fmtDate(iso, { day: 'numeric', month: 'short' }); return `${day}, ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })}`; };
  return {
    key: 'backup', name: 'Backup', hint: 'Ratings, tags and compositions. Not the photos.',
    action: { label: 'Back up now', act: async () => { await act(ctx, () => api('/admin/backup/now', { body: {} }), 'Backup started'); list.reload(); } },
    groups: [
      { rows: [
        { id: 'backupOn', t: 'toggle', label: 'Back up automatically', value: inst.data?.backupAuto !== false, set: (v) => void put({ backupAuto: v }) },
        { id: 'backupEvery', t: 'select', label: 'Every', dep: 'backupOn', opts: EVERY.map((e) => e[0]), value: EVERY.find((e) => e[1] === inst.data?.backupEveryDays)?.[0] ?? 'Day', set: (v) => void put({ backupEveryDays: EVERY.find((e) => e[0] === v)![1] }) },
        { id: 'backupKeep', t: 'stepper', label: 'Keep the last', dep: 'backupOn', value: inst.data?.backupKeep ?? 14, min: 1, max: 90, set: (v) => void put({ backupKeep: v }) },
        { id: 'backupTo', t: 'select', label: 'Save to', dep: 'backupOn', opts: ['This server', 'Google Drive', 'S3 bucket'], value: to, set: () => void configure() },
      ] },
      { title: 'History', rows: [
        ...(list.data?.archives ?? []).slice(0, 14).map((a): R => ({ id: `b-${a.name}`, t: 'button', label: when(a.at), hint: `${(a.bytes / 1e6).toFixed(1)} MB · ${dest}`, meta: 'Restore…', act: () => void restore(a.name) })),
        ...(list.data?.archives.length === 0 ? [{ id: 'b0', t: 'link', label: 'Nothing yet', hint: 'The first is made shortly after start-up, or press Back up now.', meta: '' } as R] : []),
        { id: 'bDl', t: 'button', label: 'Download a backup', hint: 'One archive of everyone’s libraries, made now.', meta: 'Download', act: () => { window.location.href = '/api/admin/backup'; } },
        { id: 'bMore', t: 'button', label: 'Off-server copies and restore from a file', meta: 'Open…', act: () => void configure() },
      ] },
    ],
  };
}

export { AddAi };
