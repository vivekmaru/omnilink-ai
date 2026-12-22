import { isDeepStrictEqual } from 'node:util';
import type { LinkItem } from '../src/types';

/**
 * The part of an AI update that is still safe to write after a slow call.
 * `before` is the bookmark as it was read before the call and `current` as it
 * is now. A field that differs was edited in between, so the edit wins. Use it
 * for fields people edit; summaries and scores only come from AI runs, where
 * the latest one wins, and AI tags are added to the current ones.
 */
export function keepEdits(before: LinkItem, current: LinkItem, update: Partial<LinkItem>): Partial<LinkItem> {
  return Object.fromEntries(
    Object.entries(update).filter(([field]) => isDeepStrictEqual(before[field as keyof LinkItem], current[field as keyof LinkItem])),
  );
}
