/**
 * Response schemas for structured AI calls. Every provider validates against
 * these, and replies that do not match fall back to the non-AI result.
 *
 * Optional fields use `.nullable()`, not `.optional()`: OpenAI's strict mode
 * requires every property to be listed as required. The provider layer drops
 * null fields before callers see the data.
 */
import { z } from 'zod';

const CATEGORIES =
  'Dev & Tech, AI & Machine Learning, Design & UI, Reddit Discussions, Instagram & Social, Tutorials & Guides, Research & Papers, Productivity, Other';

export const AutoTagSchema = z.object({
  tags: z.array(z.string()).describe('4-6 lowercase specific tags'),
  category: z.string().describe('One of the allowed categories'),
  reason: z.string().nullable().describe('Brief reason for classification'),
});
export type AutoTagResult = z.infer<typeof AutoTagSchema>;

export const ExtractionSchema = z.object({
  title: z.string().describe('Clean, accurate, informative title'),
  author: z.string().nullable().describe('Author, handle, or creator name if discernable'),
  category: z.string().describe(`One of: ${CATEGORIES}`),
  tags: z.array(z.string()).describe('5-8 lowercase specific tags'),
  summary: z.object({
    tldr: z.string().describe('A punchy 1-2 sentence core summary of actual ideas and conclusions'),
    keyTakeaways: z.array(z.string()).describe('3-5 crisp bullet points of concrete insights, citing specific tools and arguments'),
    codeSnippets: z.array(z.string()).nullable().describe('Code snippets, CLI commands, or configs mentioned'),
    quotes: z.array(z.string()).nullable().describe('Memorable quotes or key sentences'),
  }),
  readingTimeMinutes: z.number().int().nullable().describe('Estimated time to consume in minutes (1-60)'),
  aiScore: z.number().int().nullable().describe('Relevance and knowledge density score (50-100)'),
});
export type ExtractionResult = z.infer<typeof ExtractionSchema>;

export const ClusterListSchema = z.array(z.object({
  id: z.string(),
  title: z.string(),
  description: z.string(),
  themeColor: z.string().nullable(),
  tags: z.array(z.string()).nullable(),
  linkIds: z.array(z.string()),
}));
export type ClusterListResult = z.infer<typeof ClusterListSchema>;

export const AskAnswerSchema = z.object({
  answer: z.string().describe('Markdown formatted detailed answer with citations'),
  referencedLinkIds: z.array(z.string()).describe('Exact IDs of links referenced in the answer'),
  suggestions: z.array(z.string()).describe('2-3 follow-up questions or actions'),
});
export type AskAnswerResult = z.infer<typeof AskAnswerSchema>;

export const RssSummarySchema = z.object({
  tldr: z.string().describe('1-2 sentence punchy summary of article ideas'),
  keyTakeaways: z.array(z.string()).describe('3 key takeaways'),
  tags: z.array(z.string()).nullable().describe('4-6 lowercase tags'),
});
export type RssSummaryResult = z.infer<typeof RssSummarySchema>;
