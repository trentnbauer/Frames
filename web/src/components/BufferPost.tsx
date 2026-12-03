import { useState } from 'react';
import { api, useApi } from '../api';
import { Modal } from './Modal';
import { SegSlider } from './SegSlider';

type Channel = { id: string; name: string; avatar: string; paused: boolean };
type State = { connected: boolean; channels: Channel[] };
const CAPTION_MAX = 2196; // Buffer's Instagram caption limit

/** Sends a carousel's slides to Buffer, which posts them to Instagram. Connecting asks once for the person's Buffer API key. */
export function BufferPost({ zineId, slides, onClose, onDone }: { zineId: number; slides: number; onClose: () => void; onDone: (text: string) => void }) {
  const b = useApi<State>('/buffer');
  const [key, setKey] = useState('');
  const [channel, setChannel] = useState('');
  const [text, setText] = useState('');
  const [draft, setDraft] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const channels = b.data?.channels ?? [];
  const chosen = channel || channels[0]?.id || '';

  const run = async (go: () => Promise<void>) => { setBusy(true); setError(''); try { await go(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); } };
  const connect = () => run(async () => { b.set(await api<State>('/buffer', { method: 'PUT', body: { key } })); setKey(''); });
  const disconnect = () => run(async () => { b.set(await api<State>('/buffer', { method: 'DELETE' })); });
  const post = () => run(async () => {
    await api(`/zines/${zineId}/buffer`, { body: { channelId: chosen, text, draft } });
    onDone(draft ? 'Saved to Buffer as a draft' : 'Added to your Buffer queue');
  });

  const connected = !!b.data?.connected;
  const foot = connected
    ? <><button type="button" className="btn outline" onClick={onClose}>Cancel</button><button type="button" className="btn primary" disabled={busy || !chosen} onClick={() => void post()}>{busy ? 'Sending…' : draft ? 'Save draft' : 'Add to queue'}</button></>
    : <><button type="button" className="btn outline" onClick={onClose}>Cancel</button><button type="button" className="btn primary" disabled={busy || !key.trim()} onClick={() => void connect()}>{busy ? 'Checking…' : 'Connect'}</button></>;

  return (
    <Modal title="Post to Buffer" sub={`${slides} ${slides === 1 ? 'slide' : 'slides'} · Instagram`} onClose={onClose} foot={b.data ? foot : undefined}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14, fontSize: 13.5 }}>
        {!b.data && !b.error && <p className="muted">Checking Buffer…</p>}
        {b.error && <p role="alert" className="reason">{String(b.error)}</p>}
        {b.data && !connected && <>
          <p className="muted" style={{ margin: 0, lineHeight: 1.55 }}>Buffer posts the carousel to Instagram for you. Make an API key in Buffer under Settings → API, and paste it here. Frames keeps it to itself and never shows it again.</p>
          <label className="form">API key<input className="field-in" type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && key.trim()) void connect(); }} /></label>
        </>}
        {connected && <>
          {channels.length === 0 ? <p className="muted" style={{ margin: 0 }}>No Instagram channel is connected to your Buffer account. Add one in Buffer, then open this again.</p> :
            <label className="form">Instagram account<select className="field-in" value={chosen} onChange={(e) => setChannel(e.target.value)}>{channels.map((c) => <option key={c.id} value={c.id}>{c.name}{c.paused ? ' (queue paused)' : ''}</option>)}</select></label>}
          <label className="form">Caption<textarea className="field-in" rows={4} maxLength={CAPTION_MAX} value={text} onChange={(e) => setText(e.target.value)} /></label>
          <div className="seg" role="group" aria-label="How to send it"><SegSlider />
            <button type="button" className={!draft ? 'on' : ''} aria-pressed={!draft} onClick={() => setDraft(false)}>Add to queue</button>
            <button type="button" className={draft ? 'on' : ''} aria-pressed={draft} onClick={() => setDraft(true)}>Save as draft</button>
          </div>
          <p className="muted" style={{ margin: 0, fontSize: 12.5, lineHeight: 1.5 }}>Buffer fetches the slides from Frames' public address when it posts, so leave Frames reachable until then. Later changes to this carousel do not change a post already sent.</p>
          <button type="button" style={{ alignSelf: 'flex-start', fontSize: 12.5, color: 'var(--muted)', textDecoration: 'underline' }} onClick={() => void disconnect()}>Disconnect Buffer</button>
        </>}
        {error && <p role="alert" className="reason">{error}</p>}
      </div>
    </Modal>
  );
}
