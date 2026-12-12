export interface LibraryScroll {
  top: number;
  anchor?: { index: number; offset: number };
}

export function rememberLibraryScroll(pane: HTMLElement): LibraryScroll {
  const top = pane.scrollTop;
  const cards = pane.querySelector('.bookmark-grid')?.children;
  if (!top || !cards?.length) return { top };

  // Save a visible position even when a dialog opens an unrelated bookmark
  // or an edit removes the opened card from the filter. Grid rows are in DOM
  // order, so finding the first visible row takes only a few layout reads.
  const edge = pane.getBoundingClientRect().top;
  let start = 0;
  let end = cards.length;
  while (start < end) {
    const mid = Math.floor((start + end) / 2);
    if (cards[mid].getBoundingClientRect().bottom <= edge) start = mid + 1;
    else end = mid;
  }
  const card = cards[start];
  if (!(card instanceof HTMLElement)) return { top };
  return { top, anchor: { index: start, offset: card.offsetTop - top } };
}

export function restoreLibraryScroll(pane: HTMLElement, { top, anchor }: LibraryScroll) {
  const target = anchor && pane.querySelector('.bookmark-grid')?.children[anchor.index];
  if (!(target instanceof HTMLElement)) {
    pane.scrollTop = top;
    return;
  }

  // Remounted offscreen rows start with estimated heights. Align the row now
  // and again after the browser has laid out the newly visible cards.
  pane.scrollTop = target.offsetTop - anchor.offset;
  const initial = pane.scrollTop;
  let frame = requestAnimationFrame(() => {
    frame = requestAnimationFrame(() => {
      if (pane.scrollTop === initial && pane.contains(target)) {
        pane.scrollTop = target.offsetTop - anchor.offset;
      }
    });
  });
  return () => cancelAnimationFrame(frame);
}
