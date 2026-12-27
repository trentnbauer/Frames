import { Link } from 'react-router-dom';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { imgUrl } from '../api';
import type { PhotoLite } from '../data';
import { useStore } from '../store';

/** The browser tab says where you are: "Library · Frames", the same as the sign-in page. With no name it is just "Frames". */
export function useTitle(name?: string | null) {
  useEffect(() => { document.title = name?.trim() ? `${name.trim()} · Frames` : 'Frames'; }, [name]);
}

type P = Pick<PhotoLite, 'id' | 'ar'> & { hasImage?: boolean; share?: string };

/** The photo preview, or a grey striped stand-in when no preview exists (for example a RAW with no embedded JPEG). */
export function Img({ p, kind = 'thumb', className = '', style }: { p: P; kind?: 'thumb' | 'preview'; className?: string; style?: React.CSSProperties }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [p.id]);
  const hue = 190 + (p.id % 7) * 8;
  const st: React.CSSProperties = { aspectRatio: String(p.ar), ...style };
  if (p.hasImage === false || failed) {
    return <div className={'ph ' + className} role="img" aria-label="No preview available" style={{ ...st, background: `repeating-linear-gradient(135deg, hsl(${hue} 6% 22%) 0 10px, hsl(${hue} 6% 25%) 10px 20px)` }} />;
  }
  return <img className={'ph ' + className} src={imgUrl(p.id, kind, p.share)} alt="" loading="lazy" onError={() => setFailed(true)} style={{ ...st, objectFit: 'cover' }} />;
}

/**
 * A thumbnail that fills its (positioned) parent, for grids. A CSS background is fetched at once however far down the page it is, so a
 * library of thousands would ask for every picture on opening; this is fetched as it is scrolled to.
 */
export const LazyThumb = ({ id }: { id: number }) => <img src={imgUrl(id, 'thumb')} alt="" loading="lazy" decoding="async" draggable={false} style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover', borderRadius: 'inherit', pointerEvents: 'none' }} />;

/** Contained, never cropped. The parent sets --fit-h (the height available to the photo). */
export function Fit({ p, className }: { p: P; className?: string }) {
  return <Img p={p} kind="preview" className={className} style={{ width: `min(100%, calc(var(--fit-h) * ${p.ar}))`, height: 'auto' }} />;
}

/** The colours found in a photograph, widest first. */
export function Swatches({ palette }: { palette: { hex: string; pct: number; name: string }[] }) {
  if (!palette.length) return null;
  return (
    <div className="swatches" role="img" aria-label={`Colours: ${palette.map((s) => `${s.name} ${s.pct}%`).join(', ')}`}>
      {palette.map((s) => <i key={s.hex} title={`${s.name} · ${s.pct}%`} style={{ background: s.hex, flexGrow: Math.max(s.pct, 4) }} />)}
    </div>
  );
}

export { Mark, Header } from './Shell';

export function Title({ children, count }: { children: ReactNode; count?: string }) {
  return (
    <div className="title-row">
      <h1 className="title">{children}</h1>
      {count && <span className="count">{count}</span>}
    </div>
  );
}

export const Loading = ({ error }: { error?: string | null }) => <div className="empty" role={error ? 'alert' : 'status'}>{error ? `Something went wrong: ${error}` : 'Loading…'}</div>;

/** Justified rows: no cropping. Each tile grows by its aspect ratio. */
export function Justified({ photos, h = 190, onPick, captions, badges, picked, onTick, hrefOf }: { hrefOf?: (p: PhotoLite) => string; photos: PhotoLite[]; h?: number; onPick?: (p: PhotoLite) => void; captions?: (p: PhotoLite) => string; badges?: (p: PhotoLite) => string | undefined; picked?: Set<number>; onTick?: (p: PhotoLite) => void }) {
  return (
    <div className="just">
      {photos.map((p) => {
        // Archived photos stay in the grid, just dimmed: they are only left out of review.
        const st = { flex: `${p.ar} ${p.ar} ${p.ar * h}px`, aspectRatio: String(p.ar), opacity: p.archived ? 0.55 : 1 };
        const cap = captions?.(p);
        const on = !!picked?.has(p.id);
        const badge = badges?.(p);
        const inner = <><Img p={p} />{cap && <em className="cap">{cap}</em>}{badge && <span className="badge">{badge}</span>}{onTick && <b className="tick">{on ? '✓' : ''}</b>}</>;
        if (onTick) return <button key={p.id} className={on ? 'picked' : ''} aria-pressed={on} style={{ ...st, position: 'relative' }} onClick={() => onTick(p)} aria-label={`Select ${p.title}`}>{inner}</button>;
        return onPick ? (
          <button key={p.id} style={{ ...st, position: 'relative' }} onClick={() => onPick(p)} aria-label={p.title}>{inner}</button>
        ) : (
          <Link key={p.id} to={hrefOf ? hrefOf(p) : `/photo/${p.id}`} style={{ ...st, position: 'relative' }} aria-label={p.title}>{inner}</Link>
        );
      })}
      <i />
    </div>
  );
}

/**
 * A text field's value that follows the server, but only when the server's value actually changes.
 * Resetting on every refresh would wipe what is being typed into a different field.
 */
export function useField(server: string, scope: string | number = ''): [string, (v: string) => void] {
  const [v, setV] = useState(server);
  const last = useRef(`${scope}\u0000${server}`);
  const now = `${scope}\u0000${server}`; // scope = which record, so moving to another photo never carries typed text over
  if (last.current !== now) { last.current = now; setV(server); }
  return [v, setV];
}

export function useKey(handler: (e: KeyboardEvent) => void, deps: unknown[] = []) {
  useEffect(() => {
    const f = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
      handler(e);
    };
    window.addEventListener('keydown', f);
    return () => window.removeEventListener('keydown', f);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
}
