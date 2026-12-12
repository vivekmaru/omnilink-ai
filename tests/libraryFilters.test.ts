import { expect, it } from 'vitest';
import { visibleSelection } from '../src/utils/libraryFilters';

it('drops hidden IDs before bulk actions even when the result count matches the selection', () => {
  expect(visibleSelection(['a'], [{ id: 'b' }])).toEqual([]);
  expect(visibleSelection(['a', 'b'], [{ id: 'c' }, { id: 'a' }])).toEqual(['a']);
  expect(visibleSelection(['a'], [])).toEqual([]);
});

it('preserves the selection when results are reordered', () => {
  const selection = ['a', 'b'];
  expect(visibleSelection(selection, [{ id: 'b' }, { id: 'a' }])).toBe(selection);
});
