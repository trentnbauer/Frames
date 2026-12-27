import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import type { MfaStatus } from './components/TwoFactor';
import { api } from './api';

export type Settings = {
  sessions: number; intervals: string[]; adaptive: boolean; archiveSuggest: boolean; autoRemove: boolean; autoRemoveBelow: number; autoRemoveAfter: number; protectNewShoots?: boolean; binVotes: number; deleteBelow: number; todoReasons: string[]; gear?: { camera: string; lens: string; medium: '' | 'digital' | 'film'; film: string };
  ai: 'off' | 'local' | 'external'; aiActive: string; aiAutoAnalyse: boolean;
  xmpWriteBack: boolean;
  reviewSize: number; ratingStyle: 'emoji' | 'stars'; newShootsFirst: boolean;
};
export type Summary = { due: number; resumable: boolean; early: number; nextId: number | null; shootNames: string[]; shootsMore?: number; total: number; minutes: number; sessions: number };

export type Me = { mfa?: MfaStatus; mode: 'none' | 'password' | 'oauth'; user: { name: string; email: string; provider: string; folder: string } | null; id: number; owner: boolean; role: 'admin' | 'member' | 'guest'; canSignOut: boolean; displayName?: string; hasAvatar?: boolean; cloudOnly?: boolean; storeOriginalQuality?: boolean; signups: boolean; envConfig: boolean };

export type TodoNavItem = { key: string; count: number; title?: string; ids?: number[]; link?: string };

type Ctx = {
  todoItems: TodoNavItem[];
  me: Me | null;
  /** /me could not be read: the app is shown anyway, so that it can say what is wrong. */
  meFailed: boolean;
  refreshMe: () => void;
  settings: Settings | null;
  setSettings: (s: Partial<Settings>) => Promise<void>;
  summary: Summary | null;
  refreshSummary: () => void;
  /** How many things are waiting on the person; 0 hides the To do button. */
  todo: number;
  removals: number;
};
const C = createContext<Ctx>(null!);
export const useStore = () => useContext(C);

export function StoreProvider({ children }: { children: ReactNode }) {
  const [settings, setS] = useState<Settings | null>(null);
  const [summary, setSum] = useState<Summary | null>(null);
  const [me, setMe] = useState<Me | null>(null);
  const [meFailed, setMeFailed] = useState(false);
  const [todoItems, setTodoItems] = useState<TodoNavItem[]>([]);
  const [todo, setTodo] = useState(0);
  const [removals, setRemovals] = useState(0);
  const refreshMe = useCallback(() => { api<Me>('/me').then(setMe).catch(() => {}); }, []);
  const refreshSummary = useCallback(() => { api<Summary>('/review/summary').then(setSum).catch(() => {}); api<{ total: number; items: TodoNavItem[] }>('/todo').then((t) => { setTodo(t.total); setTodoItems(t.items); setRemovals(t.items.find((item) => item.key === 'delete')?.count ?? 0); }).catch(() => {}); }, []);
  useEffect(() => {
    // A share link's page has no login, and these calls need one: skip them there, or the browser asks a guest for a password.
    if (window.location.pathname.startsWith('/s/') || /^\/(signin|signup|signed-out|terms)\/?$/.test(window.location.pathname)) return;
    api<Me>('/me').then(setMe).catch(() => setMeFailed(true));
    api<{ settings: Settings }>('/settings').then((r) => setS(r.settings)).catch(() => {});
    refreshSummary();
  }, [refreshSummary]);
  useEffect(() => { const refresh = () => refreshMe(); window.addEventListener('frames:mfa-required', refresh); return () => window.removeEventListener('frames:mfa-required', refresh); }, [refreshMe]);
  const setSettings = async (p: Partial<Settings>) => {
    setS(await api<Settings>('/settings', { method: 'PUT', body: p }));
    refreshSummary();
  };
  return <C.Provider value={{ me, meFailed, refreshMe, settings, setSettings, summary, refreshSummary, todo, removals, todoItems }}>{children}</C.Provider>;
}
