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

function render(selectedIds: string[], items = links) {
  const actions = {
    onOpenDetail: vi.fn(), onToggleFavorite: vi.fn(), onToggleSelectId: vi.fn(),
    onSelectAll: vi.fn(), onClearSelection: vi.fn(),
  };
  act(() => root.render(<LinkListView links={items} selectedIds={selectedIds} {...actions} />));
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

it('keeps every title and action available across groups and a short final group', () => {
  const items = Array.from({ length: 101 }, (_, index) => ({
    ...first, id: String(index), title: 'Bookmark ' + index, url: 'https://example.com/' + index,
  }));
  const actions = render(['100'], items);
  const groups = Array.from(document.querySelectorAll('tbody'));
  expect(groups.length).toBeGreaterThan(1);
  for (const group of groups) {
    expect(Number(group.style.getPropertyValue('--row-count'))).toBe(group.rows.length);
  }
  const rows = document.querySelectorAll('tbody tr');
  expect(Array.from(rows, row => row.querySelector('button[title^="Bookmark"]')?.textContent))
    .toEqual(items.map(item => item.title));
  const last = rows[100];
  expect(last.querySelector<HTMLInputElement>('input')!.checked).toBe(true);
  expect(last.querySelector('a')!.href).toBe(items[100].url);
  expect(last.querySelector('[aria-label="Copy link for Bookmark 100"]')).not.toBeNull();
  act(() => last.querySelector<HTMLButtonElement>('[title="Bookmark 100"]')!.click());
  expect(actions.onOpenDetail).toHaveBeenCalledExactlyOnceWith(items[100]);
  // Filtering can leave a previously full offscreen group with one row.
  // Reserve only the space needed by the remaining bookmarks.
  const length = groups[0].rows.length;
  render([], items.slice(0, length + 1));
  const tail = document.querySelectorAll('tbody')[1];
  expect(tail.rows).toHaveLength(1);
  expect(tail.style.getPropertyValue('--row-count')).toBe('1');
  render([], items);
  expect(document.querySelectorAll('tbody')[1].style.getPropertyValue('--row-count')).toBe(String(length));
  render(['100'], items.slice(-1));
  expect(document.querySelectorAll('tbody tr')).toHaveLength(1);
  expect(document.querySelector<HTMLInputElement>('[aria-label="Select all bookmarks"]')!.checked).toBe(true);
});

it('dispatches actions to current callbacks when unchanged bookmarks are reused', () => {
  const initial = render([]);
  const title = document.querySelector<HTMLButtonElement>('[title="First"]')!;
  title.focus();
  const current = render(['b']);
  expect(document.activeElement).toBe(title);
  act(() => title.click());
  act(() => document.querySelector<HTMLButtonElement>('[aria-label="Star First"]')!.click());
  act(() => document.querySelector<HTMLInputElement>('[aria-label="Select First"]')!.click());
  expect(initial.onOpenDetail).not.toHaveBeenCalled();
  expect(current.onOpenDetail).toHaveBeenCalledExactlyOnceWith(first);
  expect(current.onToggleFavorite).toHaveBeenCalledExactlyOnceWith('a', false);
  expect(current.onToggleSelectId).toHaveBeenCalledExactlyOnceWith('a');
});
