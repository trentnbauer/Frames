import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { App } from './App';
const state = vi.hoisted(() => ({ me: null as unknown, meFailed: false }));
vi.mock('./store', () => ({ useStore: () => state }));

it('starts nothing of the signed-in app before it knows who is signed in', () => {
  expect(renderToStaticMarkup(<MemoryRouter><App /></MemoryRouter>)).toBe('');
});
