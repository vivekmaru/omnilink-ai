import type { LinkItem } from '../types';

export const maxRestoreBytes = 256 * 1024 * 1024;
const requestLimit = 50 * 1024 * 1024;
const batchTarget = 4 * 1024 * 1024;

export function checkBackupFileSize(file: Pick<Blob, 'size'>) {
  if (file.size > 384 * 1024 * 1024) {
    throw new Error('This file exceeds the 384 MiB restore limit. Choose a smaller backup.');
  }
}

export interface RestoreProgress {
  signal: AbortSignal;
  update: (uploaded: number, committing: boolean) => void;
}

export type RestoreLibrary = (
  links: LinkItem[], generation: number, progress: RestoreProgress,
) => Promise<{ message: string; refreshed: boolean }>;

// Count UTF-8 bytes one bookmark at a time. Keep the existing single-request
// API for backups that fit and never split a reader snapshot between batches.
export function restorePlan(links: LinkItem[], mode: 'merge' | 'replace') {
  const encoder = new TextEncoder();
  const sizes = links.map(link => encoder.encode(JSON.stringify(link)).length);
  const bytes = sizes.reduce((total, size) => total + size, 0);
  const envelope = JSON.stringify({ links: [], mode }).length + Math.max(0, links.length - 1);
  if (bytes + envelope <= requestLimit) return [];
  if (bytes > maxRestoreBytes) throw new Error('This backup exceeds the 256 MiB restore limit.');
  // Reserve space for the upload ID and batch metadata.
  if (sizes.some(size => size > requestLimit - 256)) {
    throw new Error('A single bookmark is too large for a 50 MiB upload. Check its saved article.');
  }
  const ends: number[] = [];
  let used = 0;
  for (const [index, size] of sizes.entries()) {
    if (used && used + size > batchTarget) {
      ends.push(index);
      used = 0;
    }
    used += size + 1;
  }
  ends.push(links.length);
  return ends;
}
