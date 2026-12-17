import { restorePlan, type RestoreLibrary } from '../services/restore';
import React, { useEffect, useRef, useState } from 'react';
import {
  X,
  ShieldCheck,
  Lock,
  Unlock,
  Download,
  Upload,
  FileJson,
  FileText,
  AlertCircle,
  CheckCircle2,
  Key,
} from 'lucide-react';
import { decryptBackup, encryptBackup } from '../services/crypto';
import { LinkItem } from '../types';
import { ApiService } from '../services/api';

interface BackupModalProps {
  isOpen: boolean;
  onClose: () => void;
  /** 'page' renders inline in the Settings page instead of as a pop-up. */
  variant?: 'modal' | 'page';
  onRestore: RestoreLibrary;
}

function downloadBackup(content: string, filename: string, type: string): void {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
    URL.revokeObjectURL(url);
  }
}

function formatMarkdownDigest(links: LinkItem[]): string {
  let md = `# OmniLink AI - Knowledge Repository Digest\nExported: ${new Date().toLocaleString()}\nTotal Bookmarks: ${links.length}\n\n---\n\n`;
  for (const link of links) {
    md += `### [${link.title}](${link.url})\n`;
    md += `- **Platform:** ${link.platform}\n`;
    md += `- **Category:** ${link.category}\n`;
    md += `- **Tags:** ${link.tags.map((t) => `#${t}`).join(' ')}\n`;
    md += `- **Status:** ${link.readStatus}\n\n`;

    if (link.summary?.tldr) {
      md += `> **TL;DR:** ${link.summary.tldr}\n\n`;
    }
    if (link.summary?.keyTakeaways?.length) {
      md += `**Takeaways:**\n`;
      link.summary.keyTakeaways.forEach((takeaway) => (md += `- ${takeaway}\n`));
      md += '\n';
    }
    if (link.notes) {
      md += `**Notes:** ${link.notes}\n\n`;
    }
    md += `---\n\n`;
  }
  return md;
}

export const BackupModal: React.FC<BackupModalProps> = ({
  isOpen,
  onClose,
  onRestore,
  variant = 'modal',
}) => {
  const [passphrase, setPassphrase] = useState('');
  const [confirmPassphrase, setConfirmPassphrase] = useState('');
  const [decryptPassphrase, setDecryptPassphrase] = useState('');
  const [operation, setOperation] = useState<'exporting' | 'reading' | 'restoring' | null>(null);
  const [preview, setPreview] = useState<{ links: LinkItem[]; generation: number; name: string } | null>(null);
  const [progress, setProgress] = useState({ uploaded: 0, committing: false });
  const upload = useRef<AbortController | null>(null);
  useEffect(() => () => { upload.current?.abort(); }, []);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);

  if (!isOpen) return null;
  const isPage = variant === 'page';

  const handleExport = async (format: 'encrypted' | 'json' | 'markdown') => {
    if (operation) return;
    setError(null);
    setSuccess(null);
    setWarning(null);
    if (format === 'encrypted' && passphrase.length < 6) {
      setError('Passphrase must be at least 6 characters long.');
      return;
    }
    if (format === 'encrypted' && passphrase !== confirmPassphrase) {
      setError('Passphrases do not match.');
      return;
    }

    const generation = ApiService.getWorkspaceGeneration();
    setOperation('exporting');
    try {
      const { links } = await ApiService.fetchAllLinks({ fresh: true, cacheResult: false });
      const date = new Date().toISOString().slice(0, 10);
      let content: string;
      let filename: string;
      if (format === 'encrypted') {
        content = JSON.stringify(await encryptBackup(links, passphrase), null, 2);
        filename = `omnilink-encrypted-vault-${date}.enc`;
      } else if (format === 'json') {
        content = JSON.stringify(links, null, 2);
        filename = `omnilink-backup-${date}.json`;
      } else {
        content = formatMarkdownDigest(links);
        filename = `omnilink-knowledge-digest-${date}.md`;
      }
      ApiService.assertWorkspace(generation);
      downloadBackup(content, filename, format === 'markdown' ? 'text/markdown' : 'application/json');
      setSuccess(`Exported ${links.length} ${links.length === 1 ? 'link' : 'links'}.`);
      if (format !== 'markdown') {
        try {
          restorePlan(links, 'merge');
        } catch (err) {
          setWarning(err instanceof Error ? err.message : 'The backup may be too large to restore.');
        }
      }
      if (format === 'encrypted') {
        setPassphrase('');
        setConfirmPassphrase('');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not download the workspace backup.');
    } finally {
      setOperation(null);
    }
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || operation) return;

    const generation = ApiService.getWorkspaceGeneration();
    setOperation('reading');
    setError(null);
    setSuccess(null);
    setWarning(null);

    try {
      // Allow room for encrypted base64 or indented JSON before reading into memory.
      if (file.size > 384 * 1024 * 1024) throw new Error('Backup files must be 384 MiB or smaller.');
      const parsed = JSON.parse(await file.text());
      let links: LinkItem[];
      if (parsed?.ciphertext && parsed.iv && parsed.salt) {
        if (!decryptPassphrase) throw new Error('Enter the backup passphrase and choose the file again.');
        links = await decryptBackup(parsed, decryptPassphrase);
      } else if (Array.isArray(parsed) || Array.isArray(parsed?.links)) {
        links = Array.isArray(parsed) ? parsed : parsed.links;
      } else {
        throw new Error('Unrecognized backup format.');
      }
      ApiService.assertWorkspace(generation);
      if (!links.length) throw new Error('This backup contains no bookmarks.');
      restorePlan(links, 'merge');
      setPreview({ links, generation, name: file.name });
      setDecryptPassphrase('');
    } catch (err) {
      setError(err instanceof SyntaxError ? 'This file contains invalid backup JSON.'
        : err instanceof Error ? err.message : 'Could not read the backup.');
    } finally {
      setOperation(null);
    }
  };

  const restore = async () => {
    if (!preview || operation) return;
    const controller = new AbortController();
    upload.current = controller;
    setOperation('restoring');
    setProgress({ uploaded: 0, committing: false });
    setError(null);
    try {
      const result = await onRestore(preview.links, preview.generation, {
        signal: controller.signal,
        update: (uploaded, committing) => setProgress({ uploaded, committing }),
      });
      if (result.refreshed) setSuccess(result.message);
      else setWarning(`${result.message} The links could not refresh. Reload to see the restored links.`);
    } catch (err) {
      if (controller.signal.aborted) setWarning('Restore cancelled before any links were saved.');
      else setError(err instanceof Error ? err.message : 'Could not restore the backup.');
    } finally {
      upload.current = null;
      setPreview(null);
      setOperation(null);
    }
  };

  return (
    <div
      id="backup-modal-backdrop"
      className={isPage ? 'h-full' : 'fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs animate-in fade-in duration-150'}
      onClick={isPage ? undefined : onClose}
    >
      <div
        id="backup-modal-card"
        role={isPage ? 'region' : 'dialog'}
        aria-modal={isPage ? undefined : true}
        aria-labelledby="backup-modal-title"
        className={isPage ? 'h-full flex flex-col overflow-hidden text-slate-900 dark:text-ink' : 'w-full max-w-2xl max-h-[90vh] rounded-2xl border shadow-2xl flex flex-col overflow-hidden text-slate-900 dark:text-ink transition-all'}
        style={{
          backgroundColor: 'var(--card-bg)',
          borderColor: 'var(--card-border)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-5 border-b border-black/10 dark:border-white/10 bg-black/[0.02] dark:bg-white/[0.02] shrink-0">
          <div className="flex items-center gap-3.5">
            <div className="w-9 h-9 rounded-xl bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/20 flex items-center justify-center shrink-0">
              <ShieldCheck className="w-5 h-5" />
            </div>
            <div>
              <h3 id="backup-modal-title" className="text-lg font-semibold tracking-tight text-slate-900 dark:text-ink">
                Backup and restore
              </h3>
              <p className="text-sm text-slate-500 dark:text-slate-400 mt-0.5">
                Download a password-protected copy of your library, or restore one
              </p>
            </div>
          </div>
          {!isPage && (
            <button
              id="btn-close-backup-modal"
              onClick={onClose}
              className="p-1.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 rounded-lg hover:bg-black/5 dark:hover:bg-white/5 transition-colors"
            >
              <X className="w-5 h-5" />
            </button>
          )}
        </div>

        {/* Status Alerts */}
        {error && (
          <div role="alert" className="mx-6 mt-4 p-3 bg-rose-500/10 border border-rose-500/20 rounded-xl text-rose-600 dark:text-rose-400 text-xs flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{error}</span>
          </div>
        )}
        {success && (
          <div role="status" className="mx-6 mt-4 p-3 bg-emerald-500/10 border border-emerald-500/20 rounded-xl text-emerald-600 dark:text-emerald-400 text-xs flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span>{success}</span>
          </div>
        )}
        {warning && (
          <div role="status" className="mx-6 mt-4 p-3 bg-amber-500/10 border border-amber-500/20 rounded-xl text-amber-800 dark:text-amber-400 text-xs flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{warning}</span>
          </div>
        )}

        {/* Modal Body */}
        <div className="flex-1 overflow-y-auto p-6 space-y-6">
          {/* Encrypted Export Form */}
          <div className="p-5 rounded-xl bg-accent/5 dark:bg-accent/10 border border-accent/20 space-y-4">
            <div className="flex items-center gap-2">
              <Lock className="w-4 h-4 text-accent" />
              <h4 className="font-semibold text-sm text-slate-900 dark:text-ink">
                Encrypted backup
              </h4>
            </div>
            <p className="text-xs text-slate-600 dark:text-slate-400">
              Your links are encrypted with a passphrase you choose (AES-256). Keep it safe: without it the backup can't be restored.
            </p>

            <form onSubmit={(event) => {
              event.preventDefault();
              void handleExport('encrypted');
            }} className="space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <input
                  type="password"
                  required
                  placeholder="Master Passphrase (min 6 chars)"
                  value={passphrase}
                  onChange={(e) => setPassphrase(e.target.value)}
                  className="px-4 py-2 text-xs bg-white dark:bg-surface border border-black/10 dark:border-white/10 rounded-lg text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:border-accent"
                />
                <input
                  type="password"
                  required
                  placeholder="Confirm Master Passphrase"
                  value={confirmPassphrase}
                  onChange={(e) => setConfirmPassphrase(e.target.value)}
                  className="px-4 py-2 text-xs bg-white dark:bg-surface border border-black/10 dark:border-white/10 rounded-lg text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:border-accent"
                />
              </div>

              <button
                type="submit"
                disabled={operation !== null || !!preview}
                className="flex items-center justify-center gap-2 w-full py-2.5 bg-accent hover:bg-accent-hover text-on-accent text-xs font-semibold rounded-xl shadow-xs transition-all disabled:opacity-50 active:scale-[0.99]"
              >
                <Download className="w-3.5 h-3.5" />
                <span>{operation === 'exporting' ? 'Preparing download…' : 'Download encrypted backup'}</span>
              </button>
            </form>
          </div>

          {/* Decrypt & Restore Vault */}
          <div className="p-5 rounded-xl bg-black/[0.02] dark:bg-white/[0.02] border border-black/10 dark:border-white/10 space-y-4">
            <div className="flex items-center gap-2">
              <Unlock className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
              <h4 className="font-semibold text-sm text-slate-900 dark:text-ink">
                Restore
              </h4>
            </div>

            {preview ? (
              <div className="space-y-3 text-sm">
                <p className="font-medium break-all">{preview.name}</p>
                <p>Merge {preview.links.length.toLocaleString()} {preview.links.length === 1 ? 'bookmark' : 'bookmarks'} into this library. Existing URLs will be skipped.</p>
                {operation === 'restoring' && (
                  <div role="status">
                    {progress.committing ? 'Saving bookmarks and refreshing your library…' : (
                      <>
                        <progress className="block w-full accent-accent" value={progress.uploaded} max={preview.links.length} />
                        Uploaded {progress.uploaded.toLocaleString()} of {preview.links.length.toLocaleString()}. Changes apply after upload.
                      </>
                    )}
                  </div>
                )}
                <div className="flex flex-wrap gap-2">
                  {!operation && (
                    <button className="px-4 py-2.5 bg-accent text-on-accent rounded-lg font-medium" onClick={restore}>
                      Restore bookmarks
                    </button>
                  )}
                  {(!operation || !progress.committing) && (
                    <button
                      className="px-4 py-2.5 rounded-lg border border-ink/15"
                      onClick={() => upload.current ? upload.current.abort() : setPreview(null)}
                    >
                      Cancel
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <div className="space-y-3">
                <label className="block text-sm">
                  Backup passphrase <span className="text-[var(--ink-muted)]">(encrypted files only)</span>
                  <input
                    type="password"
                    autoComplete="off"
                    value={decryptPassphrase}
                    onChange={(e) => setDecryptPassphrase(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-ink/15 bg-surface px-3 py-2 text-base focus:border-accent"
                  />
                </label>
                <label className="relative flex items-center justify-center gap-2 w-full py-2.5 bg-black/5 dark:bg-white/5 rounded-lg text-sm font-medium focus-within:ring-2 focus-within:ring-accent">
                  <Upload className="size-4" />
                  <span>{operation === 'reading' ? 'Reading backup…' : 'Choose a .enc or .json backup file'}</span>
                  <input
                    type="file"
                    accept=".json,.enc"
                    onChange={handleFileUpload}
                    disabled={operation !== null}
                    className="absolute inset-0 w-full opacity-0 cursor-pointer"
                  />
                </label>
              </div>
            )}
          </div>

          {/* Unencrypted & Portable Digests */}
          <div className="space-y-3">
            <div className="text-xs font-semibold text-slate-400 dark:text-slate-500">
              Unencrypted exports
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <button
                onClick={() => void handleExport('json')}
                disabled={operation !== null || !!preview}
                className="flex items-center justify-center gap-2 p-3.5 rounded-xl bg-white dark:bg-surface border border-black/10 dark:border-white/10 hover:border-accent text-xs font-semibold text-slate-800 dark:text-slate-200 transition-all shadow-2xs"
              >
                <FileJson className="w-4 h-4 text-accent" />
                <span>Export Standard JSON</span>
              </button>
              <button
                onClick={() => void handleExport('markdown')}
                disabled={operation !== null || !!preview}
                className="flex items-center justify-center gap-2 p-3.5 rounded-xl bg-white dark:bg-surface border border-black/10 dark:border-white/10 hover:border-accent text-xs font-semibold text-slate-800 dark:text-slate-200 transition-all shadow-2xs"
              >
                <FileText className="w-4 h-4 text-amber-500" />
                <span>Export Markdown Notes</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
