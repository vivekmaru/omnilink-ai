// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LinkGrid } from '../src/components/LinkGrid';
import type { LinkItem } from '../src/types';

const first: LinkItem = {
  id: 'a', title: 'First', url: 'https://example.com/a', category: 'Reading', platform: 'article',
  tags: [], summary: { tldr: 'Summary' }, isFavorite: false, isArchived: false, readStatus: 'unread',
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
};
const links = [first, { ...first, id: 'b', title: 'Second', url: 'https://example.com/b' }];
const empty = new Set<string>();
let root: Root;

function render(selectedIds = empty, items = links) {
  const actions = {
    onSelect: vi.fn(), onToggleSelect: vi.fn(), onToggleFavorite: vi.fn(), onToggleArchive: vi.fn(),
    onDelete: vi.fn(), onReExtractAI: vi.fn(), onExportMarkdown: vi.fn(),
  };
  act(() => root.render(<LinkGrid links={items} selectedIds={selectedIds} {...actions} />));
  return actions;
}

function click(selector: string, options: MouseEventInit = {}) {
  const element = document.querySelector(selector);
  if (!element) throw new Error(`Missing ${selector}`);
  act(() => { element.dispatchEvent(new MouseEvent('click', { bubbles: true, ...options })); });
}

describe('bookmark grid', () => {
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    root = createRoot(document.body.appendChild(document.createElement('div')));
  });

  afterEach(() => {
    act(() => root.unmount());
    document.body.replaceChildren();
    vi.unstubAllGlobals();
  });

  it('switches an untouched card between opening and selecting as the selection changes', () => {
    const initial = render();
    click('#link-card-a h3', { shiftKey: true });
    expect(initial.onToggleSelect).toHaveBeenCalledWith('a');
    expect(initial.onSelect).not.toHaveBeenCalled();

    const selecting = render(new Set(['a']));
    expect(document.querySelector('.bookmark-grid')?.getAttribute('data-selecting')).toBe('true');
    click('#link-card-b h3');
    expect(selecting.onToggleSelect).toHaveBeenCalledWith('b');
    expect(selecting.onSelect).not.toHaveBeenCalled();
    click('#link-card-a [aria-label="Deselect"]');
    expect(selecting.onToggleSelect).toHaveBeenCalledTimes(2);
    expect(selecting.onToggleSelect).toHaveBeenLastCalledWith('a');

    const cleared = render();
    expect(document.querySelector('.bookmark-grid')?.getAttribute('data-selecting')).toBe('false');
    click('#link-card-b h3');
    expect(cleared.onSelect).toHaveBeenCalledWith(links[1]);
    expect(cleared.onToggleSelect).not.toHaveBeenCalled();
  });

  it('runs the latest action even when a menu stays open across an unrelated update', () => {
    const initial = render();
    click('#link-card-a [aria-label="Actions"]');
    const latest = render();
    const star = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'))
      .find(item => item.textContent === 'Star');
    if (!star) throw new Error('Missing Star action');
    act(() => star.click());
    expect(latest.onToggleFavorite).toHaveBeenCalledWith('a', false);
    expect(initial.onToggleFavorite).not.toHaveBeenCalled();
    expect(latest.onSelect).not.toHaveBeenCalled();
  });

  it('shows edits and sends the updated bookmark after a reorder', () => {
    render();
    const edited = { ...first, title: 'Edited', isFavorite: true };
    const latest = render(empty, [links[1], edited]);
    expect(document.querySelector('#link-card-a h3')?.textContent).toBe('Edited');
    click('#link-card-a [aria-label="Remove star"]');
    expect(latest.onToggleFavorite).toHaveBeenCalledWith('a', true);
    click('#link-card-a h3');
    expect(latest.onSelect).toHaveBeenCalledExactlyOnceWith(edited);
  });

  it('opens the keyboard menu, wraps around and restores focus without opening the article', () => {
    const actions = render(empty, [{ ...first, readingTimeMinutes: 3 }]);
    expect(document.querySelector('footer')?.textContent).toBe('example.com');
    click('[aria-label="Actions"]');
    expect(document.activeElement?.textContent).toBe('Open original');
    const press = (key: string) => act(() => {
      document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
    });
    press('ArrowUp');
    expect(document.activeElement?.textContent).toBe('Delete');
    press('Escape');
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Actions');
    expect(actions.onSelect).not.toHaveBeenCalled();
  });
});
