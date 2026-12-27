import { ShootActions } from '../components/ShootActions';
import { confirmAction } from '../components/dialogs';
import { useEffect, useRef, useState } from 'react';
import { Navigate, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { usePhoneWidth } from '../usePhoneWidth';
import { MobileShoot } from '../mobile/Shoot';
import { ShootPage } from '../desktop/ShootPage';
import { api, imgUrl, useApi } from '../api';
import type { Collection, PhotoLite, Shoot } from '../data';
import { BrowsePage } from '../components/BrowsePage';
import { useStatus } from '../components/AddPhotos';
import { useStore } from '../store';
import { useUi } from '../ui';
import ProtoShoots from '../proto/ProtoShoots';
import { reviewUrl } from '../reviewScope';
import { SharePanel } from '../components/SharePanel';
import { MoveToShoot } from '../components/MoveToShoot';
import { Modal } from '../components/Modal';
import { ShootDate } from '../components/ShootDate';
import { useScrollRestore } from '../useScrollRestore';

type Conn = { id: string; provider: string; account: string; folderId: unknown; enabled: boolean; needsReconnect?: boolean };
type ScanResult = { shootId?: number | null; imported: number; duplicates: number; shootName: string | null; photoIds?: number[] };
type Suggestion = { groups: { name: string; photoIds: number[] }[]; shootId?: number; name?: string };

const dayLabel = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString('en-AU', { weekday: 'short', day: 'numeric', month: 'short' }) : 'No camera date');
const todayName = () => new Date().toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric' });
const PROVIDER: Record<string, [string, string]> = { google: ['GD', 'Google Drive'], gdrive: ['GD', 'Google Drive'], icloud: ['iC', 'iCloud Photos'], dropbox: ['Db', 'Dropbox'], onedrive: ['OD', 'OneDrive'] };

async function waitScan(): Promise<ScanResult | null> {
  await api('/library/scan', { method: 'POST', body: {} });
  for (;;) {
    const s = await api<{ running: boolean; result: ScanResult | null; error: string | null }>('/library/scan/status');
    if (!s.running) { if (s.error) throw new Error(s.error); return s.result; }
    await new Promise((r) => setTimeout(r, 600));
  }
}
/** Sends the files with real progress, one request (the server takes them all as `file`). */
function send(files: File[], onProgress: (pct: number) => void) {
  return new Promise<void>((resolve, reject) => {
    const fd = new FormData(); for (const f of files) fd.append('file', f);
    const x = new XMLHttpRequest(); x.open('POST', '/api/upload');
    x.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100)); };
    x.onload = () => (x.status < 300 ? resolve() : reject(new Error((() => { try { return JSON.parse(x.responseText).error; } catch { return ''; } })() || 'Upload failed')));
    x.onerror = () => reject(new Error('Upload failed'));
    x.send(fd);
  });
}

/** Shoots (the list) and a shoot (the view), from the design. One screen: /shoots and /shoots/:id. */
/** On a phone the shoot list is the Library's Shoots view and one shoot has its own page (mobile/Shoot.tsx). */
export function Shoots() {
  const phone = usePhoneWidth();
  const { id } = useParams();
  const [sp] = useSearchParams();
  if (phone && !id) return <Navigate to={sp.get('upload') ? '/library?view=shoots&add=1' : '/library?view=shoots'} replace />;
  if (phone) return <MobileShoot />;
  // The design's shoot page; `/shoots` alone is the Library's Shoots view, and ?adv=1 is the detailed page (place, dates, gear, tags, filters).
  if (!id) return <Navigate to={sp.get('upload') ? '/library?add=1' : '/library'} replace />;
  return sp.get('adv') ? <DesktopShoots /> : <ShootPage />;
}

function DesktopShoots() {
  const { id } = useParams();
  const sid = id ? Number(id) : null;
  const nav = useNavigate();
  const { settings, me } = useStore();
  const { openNew } = useUi();
  const status = useStatus();
  const shoots = useApi<Shoot[]>('/shoots');
  const pending = useApi<{ count: number }>('/library/pending');
  const sugg = useApi<Suggestion[]>('/shoots/suggestions');
  const colls = useApi<Collection[]>('/collections');
  const lib = useApi<{ photos: PhotoLite[] }>('/photos');
  const cloud = useApi<{ connections: Conn[] }>(status.data?.storage.cloud || status.data?.cloudProviders.length ? '/cloud' : null);
  const shootPhotos = useApi<{ photos: PhotoLite[] }>(sid ? `/photos?shoot=${sid}&order=oldest` : null);
  useScrollRestore(!shoots.loading && !pending.loading && !sugg.loading && (!sid || !shootPhotos.loading));
  const [shareId, setShareId] = useState<number | null>(null);
  const [moving, setMoving] = useState<{ ids: number[]; done: () => void } | null>(null);
  const [moveErr, setMoveErr] = useState('');
  const [q, setQ] = useState('');
  const [newest, setNewest] = useState(true);
  const [filter, setFilter] = useState<'' | 'uncomposed' | 'review'>('');
  const [importing, setImporting] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [files, setFiles] = useState<File[]>([]);
  const [req, setReq] = useState(0);
  const [sp, setSp] = useSearchParams();
  const input = useRef<HTMLInputElement>(null);

  const local = !!status.data?.storage.local;
  const conns = (cloud.data?.connections ?? []).filter((c) => c.folderId !== null && c.enabled && !c.needsReconnect);
  const cloudOn = conns.length > 0;
  // Keep the request until storage settings arrive; otherwise open() runs while uploads look disabled.
  useEffect(() => {
    if (!sp.get('upload') || (!local && !cloudOn)) return;
    setReq((request) => request + 1);
    const next = new URLSearchParams(sp); next.delete('upload');
    setSp(next, { replace: true });
  }, [sp, local, cloudOn, setSp]);
  const shootOf = new Map((lib.data?.photos ?? []).map((p) => [p.id, p.shootId]));
  const compsPerShoot = new Map<number, Set<number>>();
  for (const c of colls.data ?? []) for (const pid of c.photoIds) { const s = shootOf.get(pid); if (s != null) (compsPerShoot.get(s) ?? compsPerShoot.set(s, new Set()).get(s)!).add(c.id); }
  const tagFor = (s: Shoot) => { const n = compsPerShoot.get(s.id)?.size ?? 0; return s.dueCount > 0 ? { tag: 'Due for review', tagColor: 'var(--text)' } : s.waitingCount > 0 ? { tag: '', tagColor: 'var(--muted)' } : n ? { tag: `In ${n} composition${n === 1 ? '' : 's'}`, tagColor: 'var(--text2)' } : { tag: 'Not composed', tagColor: 'var(--text)' }; };
  const all = [...(shoots.data ?? [])].sort((a, b) => (a.dateFrom ?? a.importedAt).localeCompare(b.dateFrom ?? b.importedAt) * (newest ? -1 : 1));
  const needle = q.trim().toLowerCase();
  const shown = all.filter((s) => (!needle || [s.name, s.place, s.dates].join(' ').toLowerCase().includes(needle)) && (filter === '' || (filter === 'uncomposed' ? !(compsPerShoot.get(s.id)?.size) : s.dueCount > 0)));
  const nUncomposed = all.filter((s) => !(compsPerShoot.get(s.id)?.size)).length, nReview = all.filter((s) => s.dueCount > 0).length;
  const years = [...new Set(all.map((s) => (s.dateFrom ?? s.importedAt ?? '').slice(0, 4)).filter(Boolean))];
  const totalPhotos = all.reduce((n, s) => n + s.count, 0);
  const s0 = sugg.data?.[0];

  const reloadAll = () => { shoots.reload(); pending.reload(); sugg.reload(); lib.reload(); shootPhotos.reload(); };

  // The open shoot.
  const sh = sid ? all.find((s) => s.id === sid) : undefined;
  const ph = shootPhotos.data?.photos ?? [];
  const inComp = new Set((colls.data ?? []).flatMap((c) => c.photoIds));
  const view = sh ? {
    id: sh.id, dueCount: sh.dueCount, reviewPct: sh.reviewPct, name: sh.name, place: sh.place || 'No place', dates: sh.dates, dateControl: <ShootDate key={sh.id} shoot={sh} onSaved={reloadAll} />,
    placeVal: sh.place,
    placePin: { name: sh.place, address: ph.find((p) => p.place === sh.place)?.placeAddress ?? '', kind: ph.find((p) => p.place === sh.place)?.placeKind ?? '', suburb: '', city: '', lat: ph.find((p) => p.lat !== null)?.lat ?? null, lng: ph.find((p) => p.lat !== null)?.lon ?? null, precision: ph.find((p) => p.place === sh.place)?.placePrecision ?? 'exact' },
    camVal: sh.gear?.camera || [...new Set(ph.map((p) => p.camera).filter(Boolean))].slice(0, 2).join(' · '),
    kitRest: [sh.gear?.lens, sh.gear?.film].filter(Boolean).join(' · '),
    kit: [sh.gear?.camera, sh.gear?.lens, sh.gear?.film].filter(Boolean).join(' · ') || [...new Set(ph.map((p) => p.camera).filter(Boolean))].slice(0, 2).join(' · '),
  } : null;
  const askAll = async (what: string, v: string) => !v || (await confirmAction(`Set the ${what} to “${v}” on all ${ph.length} photos in this shoot?`));
  const viewPhotos = ph.map((p) => ({ id: p.id, ar: p.ar, src: imgUrl(p.id, 'thumb'), score: p.reviewCount > 0 ? p.avgRating : null, comp: inComp.has(p.id), isNew: Date.now() - new Date(p.addedAt).getTime() < 7 * 864e5 && p.reviewCount === 0, missing: !p.camera, dayLabel: dayLabel(p.dateEdit ?? p.capturedAt) }));

  const place = async (r: ScanResult, o: { mode: string; name: string; existingId: number | null; split: boolean }) => {
    const ids = r.photoIds ?? [];
    if (!ids.length) return;
    // New photographs arrive in the hidden "No shoot" bucket, which cannot be renamed or split: move just these into a real shoot.
    if (o.mode === 'existing' && o.existingId) { await api(`/shoots/${o.existingId}/move`, { body: { photoIds: ids } }); return; }
    const nm = o.name || todayName();
    const made = await api<{ id: number }>('/shoots', { body: { name: nm, photoIds: ids } });
    if (o.split) await api(`/shoots/${made.id}/split-by-day`, { body: { name: nm } }).catch(() => undefined);
  };

  const days = new Set(files.map((f) => new Date(f.lastModified).toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric' })));
  const suggestName = files.length ? (days.size === 1 ? [...days][0] : `${[...days][0]} – ${[...days].pop()}`) : '';
  const mb = files.reduce((n, f) => n + f.size, 0) / 1e6;

  return (
    <BrowsePage>
      <input ref={input} type="file" multiple hidden accept="image/*,.heic,.tif,.tiff,.raw,.cr2,.cr3,.nef,.arw,.dng,.raf,.orf,.rw2" onChange={(e) => { setFiles([...(e.target.files ?? [])]); e.target.value = ''; }} />
      {moving && (
        <Modal title="Move to a shoot" sub={`${moving.ids.length} ${moving.ids.length === 1 ? 'photograph' : 'photographs'} selected`} width={560} onClose={() => setMoving(null)}>
          <MoveToShoot count={moving.ids.length} shoots={all} canOrphan busy={false} error={moveErr}
            onAdd={async (to) => { try { await api(`/shoots/${to.id}/move`, { body: { photoIds: moving.ids } }); moving.done(); setMoving(null); reloadAll(); } catch (e) { setMoveErr((e as Error).message); } }}
            onCreate={async (name) => { try { await api('/shoots', { body: { name, photoIds: moving.ids } }); moving.done(); setMoving(null); reloadAll(); } catch (e) { setMoveErr((e as Error).message); } }}
            onOrphan={async () => { try { await api('/photos/orphan', { body: { photoIds: moving.ids } }); moving.done(); setMoving(null); reloadAll(); } catch (e) { setMoveErr((e as Error).message); } }}
            onClose={() => setMoving(null)} />
        </Modal>
      )}
      {shareId !== null && <SharePanel kind="shoot" id={shareId} name={all.find((s) => s.id === shareId)?.name} onClose={() => setShareId(null)} />}
      <ProtoShoots
        shareControl={sid !== null ? <button className="btn outline" onClick={() => setShareId(sid)}>Share</button> : null}
        uploadReq={req} localOn={local} cloudOn={cloudOn} today={todayName()}
        files={files} onFiles={setFiles} pickFiles={() => input.current?.click()} filesMeta={files.length ? `${mb >= 1000 ? (mb / 1000).toFixed(1) + ' GB' : Math.round(mb) + ' MB'} · ${suggestName}` : ''} suggestName={suggestName}
        storageSub={me?.storeOriginalQuality === false ? 'Uploaded photos are kept as smaller copies' : `To your library on this server`} shrinkUploads={me?.storeOriginalQuality === false} cloudHint={conns.length ? conns.map((c) => c.provider).join(', ') : ''}
        conns={conns.map((c) => ({ id: c.id, icon: (PROVIDER[c.provider] ?? [c.provider.slice(0, 2), c.provider])[0], name: (PROVIDER[c.provider] ?? [c.provider, c.provider])[1], where: c.account }))}
        existing={all.slice(0, 8).map((s) => ({ id: s.id, name: s.name, meta: `${s.count} photos`, src: s.coverId ? imgUrl(s.coverId, 'thumb') : '' }))}
        onUpload={async (o: { mode: string; name: string; split: boolean; existingId: number | null }, onProgress: (n: number) => void) => {
          await send(files, onProgress);
          const out = await waitScan();
          if (out) await place(out, o);
          reloadAll();
          return { imported: out?.imported ?? 0, name: o.mode === 'new' ? o.name || out?.shootName || todayName() : '' };
        }}
        onCloudSync={async (ids: string[]) => { for (const c of ids) await api(`/cloud/${c}/sync?wait=1`, { method: 'POST', body: {} }); const out = await waitScan(); return { imported: out?.imported ?? 0, shootId: out?.shootId ?? null, shootName: out?.shootName ?? null }; }}
        onCloudPlace={async (o: { shootId: number | null; mode: string; name: string; existingId: number | null; split: boolean }) => { if (o.shootId) await place({ shootId: o.shootId, imported: 1, duplicates: 0, shootName: null }, o); reloadAll(); }}
        thumb={(pid: number) => imgUrl(pid, 'thumb')}
        shoots={shown.map((s) => ({ id: s.id, name: s.name, count: s.count, place: s.place || '', dates: s.dates, pct: `${Math.round(s.reviewPct)}%`, src: s.coverId ? imgUrl(s.coverId, 'thumb') : '', ...tagFor(s) }))}
        countLine={`${all.length} ${all.length === 1 ? 'shoot' : 'shoots'} · ${totalPhotos.toLocaleString()} photos`}
        pendingN={pending.data?.count ?? 0} importLabel={importing ? 'Importing…' : `Import ${pending.data?.count ?? 0}`}
        importPending={async () => { setImporting(true); try { await waitScan(); } finally { setImporting(false); reloadAll(); } }}
        sugg={s0 && !dismissed ? { name: s0.name ?? s0.groups[0]?.name ?? 'A shoot', n: s0.groups.length, accept: async () => { for (const g of s0.groups) await api('/shoots', { body: { name: g.name, photoIds: g.photoIds } }); reloadAll(); }, dismiss: () => setDismissed(true) } : null}
        q={q} onQ={(e: React.ChangeEvent<HTMLInputElement>) => setQ(e.target.value)} orderLabel={newest ? 'Newest first' : 'Oldest first'} toggleOrder={() => setNewest(!newest)}
        chips={[{ label: `Not in a composition · ${nUncomposed}`, on: filter === 'uncomposed', go: () => setFilter(filter === 'uncomposed' ? '' : 'uncomposed') }, { label: `Due for review · ${nReview}`, on: filter === 'review', go: () => setFilter(filter === 'review' ? '' : 'review') }]}
        yearLabel={years[0] ?? ''} yearMeta={`${all.length} ${all.length === 1 ? 'shoot' : 'shoots'}${years.length > 1 ? ' · ' + years.slice(1, 5).join(' · ') + (years.length > 5 ? ' · earlier' : '') : ''}`}
        onOpenShoot={(i: number) => nav(`/shoots/${i}`)} onCloseShoot={() => nav('/shoots')}
        shoot={view} shootPhotos={viewPhotos} onOpenPhoto={(pid: number) => nav(`/photo/${pid}`)}
        moveTargets={all.map((s) => ({ id: s.id, name: s.name, meta: `${s.count} photos · ${s.dates}`, src: s.coverId ? imgUrl(s.coverId, 'thumb') : '' }))}
        onOpenMove={(ids: number[], done: () => void) => { setMoveErr(''); setMoving({ ids, done }); }}
        onMove={async (ids: number[], m: { mode: string; name: string; shootId: number | null }) => {
          let dest = '';
          if (m.mode === 'new') { const s = await api<Shoot>('/shoots', { body: { name: m.name || todayName(), photoIds: ids } }); dest = s.name; } else { await api(`/shoots/${m.shootId}/move`, { body: { photoIds: ids } }); dest = all.find((s) => s.id === m.shootId)?.name ?? ''; }
          reloadAll(); return dest;
        }}
        searchPlaces={async (q: string) => api<unknown[]>(`/map/search?q=${encodeURIComponent(q)}`)}
        reversePlace={async (lat: number, lon: number) => api<unknown>(`/map/reverse?lat=${lat}&lon=${lon}`)}
        onSavePlaceFull={async (pl: { name: string; address: string; kind: string; lat: number; lng: number; precision: string }) => { if (await askAll('location', pl.name)) { await api(`/shoots/${sid}`, { method: 'PATCH', body: { place: pl.name, placeInfo: { address: pl.address, kind: pl.kind, lat: pl.lat, lon: pl.lng, precision: pl.precision }, overwrite: true } }); shoots.reload(); shootPhotos.reload(); } }}
        onRemovePlaceFull={async () => { if ((await confirmAction(`Remove the location from all ${ph.length} photos in this shoot?`))) { await api(`/shoots/${sid}`, { method: 'PATCH', body: { place: '', overwrite: true } }); shoots.reload(); shootPhotos.reload(); } }}
        onCamera={async (camera: string) => { if (await askAll('camera', camera)) { await api(`/shoots/${sid}`, { method: 'PATCH', body: { gear: { camera, lens: sh?.gear?.lens ?? '', medium: sh?.gear?.medium ?? '', film: sh?.gear?.film ?? '' }, overwrite: true } }); shoots.reload(); shootPhotos.reload(); } }}
        onRename={async (name: string) => { await api(`/shoots/${sid}`, { method: 'PATCH', body: { name } }); shoots.reload(); }}
        shootActions={sh && <ShootActions key={sh.id} onAddPhotos={local || cloudOn ? () => setReq((r) => r + 1) : undefined} name={sh.name} count={ph.length} protectedShoot={sh.protected} onToggleProtection={async () => { await api(`/shoots/${sid}`, { method: 'PATCH', body: { protected: !sh.protected } }); shoots.reload(); }} aiOn={!!settings && settings.ai !== 'off'} onAnalyse={async () => { await api('/ai/run', { method: 'POST', body: { photoIds: ph.map((p) => p.id) } }); return 'Analysis started · suggestions arrive in To do'; }} onDelete={async () => { await api(`/shoots/${sid}`, { method: 'DELETE' }); reloadAll(); nav('/shoots'); }} />}
        onStartReview={() => { if (sh?.dueCount) nav(reviewUrl(sh.duePhotoIds)); }}
        onCompose={() => openNew({ name: sh?.name, photoIds: ph.map((p) => p.id) })}
      />
    </BrowsePage>
  );
}
