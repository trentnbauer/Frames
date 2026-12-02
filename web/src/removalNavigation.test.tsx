import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import { BottomNav } from './components/Shell';
import { PhoneTabBar } from './mobile/Chrome';
import { RemovalReviewScreen } from './screens/RemovalReview';
const state = vi.hoisted(() => ({ todo: 0, removals: 0, refreshSummary: vi.fn() }));
vi.mock('./store', () => ({ useStore: () => state }));
vi.mock('./ui', () => ({ useUi: () => ({ openSearch: vi.fn() }) }));
vi.mock('./components/RemovalReview', () => ({ RemovalReview: () => <section>Photo and personal rating history</section> }));
beforeEach(() => { state.removals = 0; });
it('groups desktop tasks under To do and has no separate removal tab on phones', () => {
  const desktop = renderToStaticMarkup(<MemoryRouter><BottomNav /></MemoryRouter>);
  expect(desktop).toContain('aria-controls="todo-navigation"');
  expect(desktop).not.toContain('href="/removals"');
  state.removals = 2;
  const phone = renderToStaticMarkup(<MemoryRouter><PhoneTabBar /></MemoryRouter>);
  expect(phone).not.toContain('/removals');
  for (const tab of ['Home', 'Library', 'To do', 'Compositions']) expect(phone).toContain(`>${tab}<`);
  expect(phone).not.toContain('>Gear<'); // Gear lives in the account menu, as on desktop
  state.removals = 0;
});
it('renders a dedicated immersive review view with an exit control', () => {
  const html = renderToStaticMarkup(<MemoryRouter><RemovalReviewScreen /></MemoryRouter>);
  expect(html).toContain('class="removal-screen"');
  expect(html).toContain('Done <');
  expect(html).toContain('Photo and personal rating history');
});
