// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LinkListView } from '../src/components/LinkListView';
import type { LinkItem } from '../src/types';

const first: LinkItem = {
  id: 'a', title: 'First', url: 'https://example.com/a', category: 'Reading', platform: 'article',
  tags: [], summary: { tldr: 'Summary' }, isFavorite: false, isArchived: false, readStatus: 'unread',
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
};
const links = [first, { ...first, id: 'b', title: 'Second', url: 'https://example.com/b' }];
let root: Root;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  root = createRoot(document.body.appendChild(document.createElement('div')));
});

afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

function render(selectedIds: string[]) {
  const actions = {
    onOpenDetail: vi.fn(), onToggleFavorite: vi.fn(), onToggleSelectId: vi.fn(),
    onSelectAll: vi.fn(), onClearSelection: vi.fn(),
  };
  act(() => root.render(<LinkListView links={links} selectedIds={selectedIds} {...actions} />));
  return actions;
}

it('keeps the table and selection controls accessible for partial and complete selections', () => {
  const partial = render(['a']);
  const table = document.querySelector('[role="table"]')!;
  expect(table.getAttribute('aria-label')).toBe('Bookmarks');
  expect(table.querySelectorAll('tbody [role="row"]')).toHaveLength(2);
  const all = table.querySelector<HTMLInputElement>('[aria-label="Select all bookmarks"]')!;
  expect(all.indeterminate).toBe(true);
  act(() => all.click());
  expect(partial.onSelectAll).toHaveBeenCalledOnce();

  const complete = render(['a', 'b']);
  expect(all.checked).toBe(true);
  expect(all.indeterminate).toBe(false);
  act(() => all.click());
  expect(complete.onClearSelection).toHaveBeenCalledOnce();
});

it('keeps the row controls separate from the article opener', () => {
  const actions = render([]);
  const row = document.querySelector('tbody tr')!;
  act(() => row.querySelector<HTMLInputElement>('[aria-label="Select First"]')!.click());
  act(() => row.querySelector<HTMLButtonElement>('[aria-label="Star First"]')!.click());
  expect(actions.onToggleSelectId).toHaveBeenCalledExactlyOnceWith('a');
  expect(actions.onToggleFavorite).toHaveBeenCalledExactlyOnceWith('a', false);
  expect(actions.onOpenDetail).not.toHaveBeenCalled();
  act(() => row.querySelector<HTMLButtonElement>('[title="First"]')!.click());
  expect(actions.onOpenDetail).toHaveBeenCalledExactlyOnceWith(first);
});
