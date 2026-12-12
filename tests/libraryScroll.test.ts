// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rememberLibraryScroll, restoreLibraryScroll } from '../src/utils/libraryScroll';

function grid() {
  const pane = document.createElement('div');
  const card = document.createElement('div');
  card.id = 'link-card-example';
  const grid = document.createElement('div');
  grid.className = 'bookmark-grid';
  grid.append(card);
  pane.append(grid);
  document.body.append(pane);
  pane.scrollTop = 5000;
  pane.getBoundingClientRect = () => new DOMRect(0, 80, 900, 700);
  card.getBoundingClientRect = () => new DOMRect(0, 280, 300, 140);
  let cardTop = 5200;
  Object.defineProperty(card, 'offsetTop', { get: () => cardTop });
  const position = rememberLibraryScroll(pane);
  pane.scrollTop = 0;
  cardTop = 6200;
  return { pane, card, position, measure: () => { cardTop = 5880; } };
}

describe('returning from a bookmark to the grid', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => {
    vi.useRealTimers();
    document.body.replaceChildren();
  });

  it('keeps the bookmark at the same offset when estimated rows are measured', () => {
    const { pane, position, measure } = grid();
    restoreLibraryScroll(pane, position);
    expect(pane.scrollTop).toBe(6000);
    vi.advanceTimersToNextFrame();
    measure();
    vi.advanceTimersToNextFrame();
    expect(pane.scrollTop).toBe(5680);
  });

  it('respects user scrolling before the second frame', () => {
    const { pane, position, measure } = grid();
    restoreLibraryScroll(pane, position);
    pane.scrollTop = 6200;
    measure();
    vi.advanceTimersByTime(50);
    expect(pane.scrollTop).toBe(6200);
  });

  it('cancels the correction when leaving the grid again', () => {
    const { pane, position, measure } = grid();
    const cancel = restoreLibraryScroll(pane, position);
    vi.advanceTimersToNextFrame();
    cancel?.();
    measure();
    vi.advanceTimersToNextFrame();
    expect(pane.scrollTop).toBe(6000);
  });

  it('falls back to the saved scroll position when the card was removed', () => {
    const { pane, card, position } = grid();
    card.remove();
    restoreLibraryScroll(pane, position);
    expect(pane.scrollTop).toBe(5000);
  });

  it('anchors the first visible row even if a filter replaces its first bookmark', () => {
    const { pane, card } = grid();
    const gridElement = card.parentElement;
    for (const bottom of [40, 40, 80, 80, 200]) {
      const item = document.createElement('div');
      item.getBoundingClientRect = () => new DOMRect(0, bottom - 100, 300, 100);
      gridElement.insertBefore(item, card);
    }
    Object.defineProperty(gridElement.children[4], 'offsetTop', { value: 1720 });
    pane.scrollTop = 1700;
    const position = rememberLibraryScroll(pane);
    expect(position.anchor?.index).toBe(4);
    gridElement.children[4].remove();
    restoreLibraryScroll(pane, position);
    expect(pane.scrollTop).toBe(6180);
  });

  it('keeps raw scrolling for other views and the top of the grid', () => {
    const { pane, card } = grid();
    expect(rememberLibraryScroll(pane)).toEqual({ top: 0 });
    card.parentElement.remove();
    pane.scrollTop = 820;
    expect(rememberLibraryScroll(pane)).toEqual({ top: 820 });
  });
});
