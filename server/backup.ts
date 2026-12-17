import { z } from 'zod';
import type { LinkItem } from '../src/types';

const timestamp = z.string().refine(value => Number.isFinite(Date.parse(value)));
// Validate arrays without allocating a validation issue for every bad tag.
const strings = z.custom<string[]>(value =>
  Array.isArray(value) && value.every(item => typeof item === 'string')
);
const summary = z.object({
  tldr: z.string(),
  keyTakeaways: strings.optional(),
  takeaways: strings.optional(),
  codeSnippets: strings.optional(),
  quotes: strings.optional(),
  quote: z.string().optional(),
  estimatedReadTimeMinutes: z.number().optional(),
});

const bookmark = z.object({
  id: z.string().min(1).refine(id => id.trim() !== '' && id !== '.' && id !== '..'),
  url: z.url({ protocol: /^(https?|mailto|tel|ftp)$/ }),
  title: z.string(),
  description: z.string().optional(),
  author: z.string().optional(),
  platform: z.enum(['github', 'reddit_post', 'reddit_comment', 'instagram_short', 'youtube', 'twitter_x', 'article', 'paper', 'other']),
  category: z.string(),
  tags: strings,
  summary,
  aiSummary: summary.optional(),
  thumbnailUrl: z.string().optional(),
  faviconUrl: z.string().optional(),
  notes: z.string().optional(),
  isFavorite: z.boolean(),
  isArchived: z.boolean(),
  readStatus: z.enum(['unread', 'reading', 'read']),
  createdAt: timestamp,
  updatedAt: timestamp,
  readingTimeMinutes: z.number().optional(),
  aiScore: z.number().optional(),
  feedId: z.string().optional(),
  feedTitle: z.string().optional(),
  isRssFeedItem: z.boolean().optional(),
  readerSnapshot: z.object({
    title: z.string(),
    byline: z.string().optional(),
    excerpt: z.string().optional(),
    siteName: z.string().optional(),
    contentMarkdown: z.string(),
    contentHtml: z.string().optional(),
    readingTimeMinutes: z.number(),
    wordCount: z.number(),
    extractedAt: timestamp,
  }).optional(),
});

const envelope = z.object({
  mode: z.enum(['merge', 'replace']).default('merge'),
  links: z.custom<unknown[]>(Array.isArray),
});

// Stop at the first malformed record. Producing every nested validation error
// for a large upload can use substantially more memory than the request itself.
export function parseBackup(input: unknown, offset = 0) {
  const parsed = envelope.safeParse(input);
  if (!parsed.success) return { error: 'Expected a links array and mode merge or replace.' } as const;
  const { mode } = parsed.data;
  const links: LinkItem[] = [];
  const urls = new Set<string>();
  for (const [index, item] of parsed.data.links.entries()) {
    const result = bookmark.safeParse(item);
    if (!result.success) {
      const field = result.error.issues[0].path.join('.');
      return { error: `Invalid bookmark at links[${offset + index}]${field ? '.' + field : ''}.` } as const;
    }
    if (mode === 'replace') {
      if (urls.has(result.data.url)) return { error: `Duplicate URL at links[${offset + index}].` } as const;
      urls.add(result.data.url);
    }
    links.push(result.data);
  }
  return { mode, links } as const;
}
