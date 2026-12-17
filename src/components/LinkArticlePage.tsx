import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ExternalLink,
  Sparkles,
  Copy,
  Check,
  BookOpen,
  Send,
  FileDown,
  Rss,
  ArrowLeft,
  RotateCw,
} from 'lucide-react';
import { LinkItem, ReadStatus } from '../types';
import { ApiAuthenticationError, ApiHttpError, ApiService, canAttachReader, isLocalDraft, isLocalSession } from '../services/api';
import { analyzeAndSuggestTags } from '../services/autoTagging';
import { useSession } from './AuthGate';
import { MarkdownRenderer } from './MarkdownRenderer';

interface LinkArticlePageProps {
  link: LinkItem;
  onBack: () => void;
  onUpdateLink: (updated: LinkItem) => void;
  onReaderLoaded: (source: LinkItem, confirmed: LinkItem) => void;
  onReloadLibrary: () => Promise<boolean>;
  onOpenExportModal?: (link: LinkItem) => void;
}

const STATUS_OPTIONS: { value: ReadStatus; label: string }[] = [
  { value: 'unread', label: 'Unread' },
  { value: 'reading', label: 'Reading' },
  { value: 'read', label: 'Read' },
];

const fieldClass =
  'w-full px-3 py-2 text-sm bg-white dark:bg-surface border border-black/10 dark:border-white/10 rounded-lg focus:outline-none focus:border-accent text-slate-900 dark:text-ink transition-colors';

const iconButtonClass =
  'p-2 rounded-full text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 hover:bg-black/5 dark:hover:bg-white/10 transition-colors cursor-pointer';

const readerNoticeClass =
  'py-10 px-6 rounded-2xl border border-dashed border-black/15 dark:border-white/15 text-center space-y-3';

const PanelSection: React.FC<{ title: string; children: React.ReactNode }> = ({ title, children }) => (
  <section className="space-y-2">
    <h3 className="text-sm font-medium text-slate-500 dark:text-slate-400">{title}</h3>
    {children}
  </section>
);

function OfflineReadingOption({ link }: { link: LinkItem }) {
  const session = useSession();
  const [enabled, setEnabled] = useState(() => ApiService.isOfflineReadingEnabled());
  const [cacheRevision, setCacheRevision] = useState(0);
  const [error, setError] = useState(false);
  const [controlled, setControlled] = useState(() => !!navigator.serviceWorker?.controller);
  useEffect(() => {
    const update = () => setControlled(!!navigator.serviceWorker?.controller);
    const sync = () => {
      setEnabled(ApiService.isOfflineReadingEnabled());
      setCacheRevision(revision => revision + 1);
    };
    navigator.serviceWorker?.addEventListener('controllerchange', update);
    window.addEventListener('storage', sync);
    update();
    return () => {
      navigator.serviceWorker?.removeEventListener('controllerchange', update);
      window.removeEventListener('storage', sync);
    };
  }, []);

  const cached = useMemo(() => enabled && ApiService.offlineArticles().some(article =>
    article.id === link.id && article.markdown === link.readerSnapshot?.contentMarkdown),
    [enabled, cacheRevision, link.id, link.readerSnapshot]);

  if (!import.meta.env.PROD || !isLocalSession(session) || !controlled) return null;
  return (
    <div className="mt-3 text-sm">
      <label className="inline-flex gap-2 py-1 items-center cursor-pointer">
        <input
          type="checkbox"
          className="size-4 accent-accent"
          checked={enabled}
          aria-describedby="offline-reading-info"
          onChange={event => {
            const next = event.target.checked;
            const saved = next ? ApiService.enableOfflineReading(session) : ApiService.disableOfflineReading();
            setError(!saved);
            if (saved) setEnabled(next);
          }}
        />
        Read cached articles offline on this device
      </label>
      <p id="offline-reading-info" className="text-xs leading-relaxed text-[var(--ink-muted)]">
        {enabled
          ? cached ? 'This article is available offline.' : 'This article is not cached. Check browser storage.'
          : 'Anyone using this browser can read cached copies when offline. Enable only on a trusted device.'}
      </p>
      {error && <p role="alert">Couldn’t save this preference. Check browser storage.</p>}
    </div>
  );
}

export const LinkArticlePage: React.FC<LinkArticlePageProps> = ({
  link,
  onBack,
  onUpdateLink,
  onReaderLoaded,
  onReloadLibrary,
  onOpenExportModal,
}) => {
  const [notes, setNotes] = useState(link.notes || '');
  const [category, setCategory] = useState(link.category);
  const [readStatus, setReadStatus] = useState<ReadStatus>(link.readStatus);
  const [tagInput, setTagInput] = useState('');
  const [tags, setTags] = useState<string[]>(link.tags || []);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [copiedSnippetIdx, setCopiedSnippetIdx] = useState<number | null>(null);

  const [readerCapturing, setReaderCapturing] = useState(false);
  const [captureError, setCaptureError] = useState<'capture' | 'reload' | null>(null);
  const [readerFailure, setReaderFailure] = useState<{ version: string; reload: boolean } | null>(null);
  const [readerLoadAttempt, setReaderLoadAttempt] = useState(0);
  const [copiedReaderMd, setCopiedReaderMd] = useState(false);

  const [aiQuestion, setAiQuestion] = useState('');
  const [aiAnswer, setAiAnswer] = useState<string | null>(null);
  const [aiLoading, setAiLoading] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [savedSuccess, setSavedSuccess] = useState(false);
  const [saveError, setSaveError] = useState<'rejected' | 'unconfirmed' | null>(null);
  const [isReloading, setIsReloading] = useState(false);
  const [reloadFailed, setReloadFailed] = useState(false);
  const localDraft = isLocalDraft(link);
  const previousLink = useRef(link);
  const workspaceGeneration = ApiService.getWorkspaceGeneration();
  const shouldLoadReader = !localDraft && !!link.readerVersion && !link.readerSnapshot;
  const readerVersion = JSON.stringify([workspaceGeneration, link.id, link.url, link.updatedAt, link.readerVersion]);

  // Preserve edits while refreshing untouched fields from the server.
  useEffect(() => {
    const before = previousLink.current;
    previousLink.current = link;
    setNotes(value => value === (before.notes || '') ? link.notes || '' : value);
    setCategory(value => value === before.category ? link.category : value);
    setReadStatus(value => value === before.readStatus ? link.readStatus : value);
    setTags(value => value.join('\n') === before.tags.join('\n') ? link.tags : value);
  }, [link]);

  useEffect(() => {
    if (!shouldLoadReader) return;
    const controller = new AbortController();
    const source = previousLink.current;
    const isCurrent = () => !controller.signal.aborted && workspaceGeneration === ApiService.getWorkspaceGeneration();
    void ApiService.fetchSavedReader(source, controller.signal).then(
      snapshot => {
        if (isCurrent()) onReaderLoaded(source, { ...source, readerSnapshot: snapshot });
      },
      error => {
        const reload = error instanceof ApiHttpError && (error.status === 404 || error.status === 409);
        if (isCurrent()) setReaderFailure({ version: readerVersion, reload });
      },
    );
    return () => controller.abort();
  }, [onReaderLoaded, readerLoadAttempt, readerVersion, shouldLoadReader, workspaceGeneration]);

  useEffect(() => {
    if (!savedSuccess) return;
    const timer = setTimeout(() => setSavedSuccess(false), 2000);
    return () => clearTimeout(timer);
  }, [savedSuccess]);

  let linkHost = link.url;
  try {
    linkHost = new URL(link.url).hostname.replace(/^www\./, '');
  } catch {
    /* keep the raw url */
  }

  const tldr = link.summary?.tldr || link.aiSummary?.tldr;
  const takeaways =
    link.summary?.keyTakeaways ||
    link.summary?.takeaways ||
    link.aiSummary?.takeaways ||
    link.aiSummary?.keyTakeaways ||
    [];
  const snippets = link.summary?.codeSnippets || link.aiSummary?.codeSnippets || [];
  const quotes =
    link.summary?.quotes ||
    (link.summary?.quote ? [link.summary.quote] : null) ||
    link.aiSummary?.quotes ||
    (link.aiSummary?.quote ? [link.aiSummary.quote] : []);
  const hasChanges =
    notes !== (link.notes || '') ||
    category !== link.category ||
    readStatus !== link.readStatus ||
    tags.join('\n') !== (link.tags || []).join('\n') ||
    tagInput.trim() !== '';
  const showSaved = savedSuccess && !hasChanges;

  const handleCopyUrl = () => {
    navigator.clipboard.writeText(link.url);
    setCopiedUrl(true);
    setTimeout(() => setCopiedUrl(false), 1500);
  };

  const handleCaptureReaderSnapshot = async () => {
    setReaderCapturing(true);
    setCaptureError(null);
    try {
      const { link: updated, needsReload } = await ApiService.captureReaderSnapshot(link);
      if (workspaceGeneration !== ApiService.getWorkspaceGeneration()) return;
      const current = previousLink.current;
      if (needsReload || !canAttachReader(current, link, updated)) {
        // The listing changed during extraction. Revalidate before attaching
        // the body, even when the bookmark still has the same URL.
        const refreshed = await onReloadLibrary();
        if (workspaceGeneration !== ApiService.getWorkspaceGeneration()) return;
        if (!refreshed) {
          setCaptureError('reload');
          return;
        }
        if (updated.readerSnapshot) ApiService.cacheReader(updated, updated.readerSnapshot);
        onReaderLoaded(updated, updated);
      } else {
        onReaderLoaded(link, updated);
      }
    } catch {
      if (workspaceGeneration === ApiService.getWorkspaceGeneration()) setCaptureError('capture');
    } finally {
      setReaderCapturing(false);
    }
  };

  const handleRetrySavedReader = async () => {
    if (readerFailure?.reload) {
      setIsReloading(true);
      try {
        if (!await onReloadLibrary()) return;
      } finally {
        setIsReloading(false);
      }
    }
    setReaderFailure(null);
    setReaderLoadAttempt(attempt => attempt + 1);
  };

  const handleCopyReaderMarkdown = () => {
    if (!link.readerSnapshot?.contentMarkdown) return;
    navigator.clipboard.writeText(link.readerSnapshot.contentMarkdown);
    setCopiedReaderMd(true);
    setTimeout(() => setCopiedReaderMd(false), 1500);
  };

  const handleCopySnippet = (code: string, idx: number) => {
    navigator.clipboard.writeText(code);
    setCopiedSnippetIdx(idx);
    setTimeout(() => setCopiedSnippetIdx(null), 1500);
  };

  // Tags including whatever is still typed in the tag box, so Save never drops it
  const withPendingTag = () => {
    const clean = tagInput.trim().toLowerCase();
    return clean && !tags.includes(clean) ? [...tags, clean] : tags;
  };

  // Tag updates are functional so a blur-commit and a following click never overwrite each other
  const addTags = (incoming: string[]) =>
    setTags((prev) => [...prev, ...incoming.filter((t, i) => t && !prev.includes(t) && incoming.indexOf(t) === i)]);

  const handleAddTag = () => {
    if (!tagInput.trim()) return;
    addTags([tagInput.trim().toLowerCase()]);
    setTagInput('');
  };

  const handleSuggestTags = () => {
    const res = analyzeAndSuggestTags({
      url: link.url,
      title: link.title,
      description: link.description || link.summary?.tldr,
      notes,
    });
    addTags(res.suggestedTags.map((s) => s.tag.toLowerCase()));
  };

  const handleSave = async () => {
    const generation = ApiService.getWorkspaceGeneration();
    setIsSaving(true);
    setSavedSuccess(false);
    setSaveError(null);
    setReloadFailed(false);
    try {
      const nextTags = withPendingTag();
      setTags(nextTags);
      setTagInput('');
      const updates: Partial<LinkItem> = {};
      if (notes !== (link.notes || '')) updates.notes = notes;
      if (category !== link.category) updates.category = category;
      if (readStatus !== link.readStatus) updates.readStatus = readStatus;
      if (nextTags.join('\n') !== link.tags.join('\n')) updates.tags = nextTags;
      const updated = await ApiService.updateLink(link.id, updates);
      if (generation !== ApiService.getWorkspaceGeneration()) return;
      onUpdateLink(updated);
      setSavedSuccess(true);
    } catch (e) {
      if (generation !== ApiService.getWorkspaceGeneration()) return;
      setSaveError(localDraft || e instanceof ApiAuthenticationError || e instanceof ApiHttpError ? 'rejected' : 'unconfirmed');
    } finally {
      setIsSaving(false);
    }
  };

  const handleReloadLibrary = async () => {
    const generation = ApiService.getWorkspaceGeneration();
    setIsReloading(true);
    setReloadFailed(false);
    try {
      const refreshed = await onReloadLibrary();
      if (generation !== ApiService.getWorkspaceGeneration()) return;
      if (refreshed) {
        setSaveError(null);
        setCaptureError(error => error === 'reload' ? null : error);
      } else setReloadFailed(true);
    } finally {
      setIsReloading(false);
    }
  };

  const handleAskAIAboutLink = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!aiQuestion.trim()) return;
    setAiLoading(true);
    try {
      const response = await ApiService.askRepository(
        `Focus specifically on the saved link titled "${link.title}" (URL: ${link.url}). Question: ${aiQuestion}`
      );
      setAiAnswer(response.answer);
    } catch (e) {
      setAiAnswer('Failed to retrieve AI analysis.');
    } finally {
      setAiLoading(false);
    }
  };

  return (
    <div
      id="link-article-page"
      role="article"
      aria-labelledby="link-article-title"
      className="h-full flex flex-col"
      style={{ backgroundColor: 'var(--card-bg)' }}
    >
      {/* Top bar: back, source, actions */}
      <div className="flex items-center justify-between gap-3 px-4 sm:px-6 py-2.5 border-b border-black/10 dark:border-white/10 shrink-0">
        <div className="flex items-center gap-2 min-w-0 text-sm text-slate-500 dark:text-slate-400">
          <button
            type="button"
            onClick={onBack}
            className="flex items-center gap-1 -ml-2 mr-1 px-2 py-1 rounded-full text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white hover:bg-black/5 dark:hover:bg-white/10 transition-colors cursor-pointer shrink-0"
            aria-label="Back to links"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>Back</span>
          </button>
          {link.feedTitle || link.isRssFeedItem ? <Rss className="w-3.5 h-3.5 shrink-0" /> : null}
          <span className="truncate capitalize">{link.feedTitle || link.platform.replace('_', ' ')}</span>
        </div>

        <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
          <button type="button" onClick={handleCopyUrl} title="Copy link" aria-label="Copy link" className={iconButtonClass}>
            {copiedUrl ? <Check className="w-4 h-4 text-emerald-500" /> : <Copy className="w-4 h-4" />}
          </button>
          {onOpenExportModal && (
            <button
              type="button"
              onClick={() => onOpenExportModal(link)}
              title="Export as Markdown"
              aria-label="Export as Markdown"
              className={iconButtonClass}
            >
              <FileDown className="w-4 h-4" />
            </button>
          )}
          <a
            href={link.url}
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center gap-1.5 ml-1 px-3 py-1.5 rounded-full text-xs bg-accent hover:bg-accent-hover text-on-accent font-semibold transition-colors"
          >
            <span>Open original</span>
            <ExternalLink className="w-3.5 h-3.5" />
          </a>
        </div>
      </div>

      {/* Article on the left, details panel on the right; stacked on narrow screens */}
      <div className="flex-1 min-h-0 overflow-y-auto lg:overflow-hidden lg:flex">
        <div className="lg:flex-1 lg:min-w-0 lg:overflow-y-auto">
          <div className="max-w-2xl mx-auto px-5 sm:px-8 py-8 space-y-6">
            <header>
              <h1
                id="link-article-title"
                className="font-semibold text-xl sm:text-2xl text-slate-900 dark:text-ink leading-tight"
              >
                {link.title || link.url}
              </h1>
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 mt-2 text-sm text-slate-500 dark:text-slate-400">
                {link.author && <span>By {link.author}</span>}
                {link.author && <span aria-hidden="true">·</span>}
                <span className="truncate max-w-sm">{linkHost}</span>
                {(link.readerSnapshot?.readingTimeMinutes || link.readingTimeMinutes) && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>{link.readerSnapshot?.readingTimeMinutes || link.readingTimeMinutes} min read</span>
                  </>
                )}
              </div>
              {link.readerSnapshot && !localDraft && <OfflineReadingOption link={link} />}
            </header>

            {link.readerSnapshot ? (
              <>
                <article className="py-2">
                  <MarkdownRenderer content={link.readerSnapshot.contentMarkdown} variant="article" />
                </article>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pt-4 border-t border-black/10 dark:border-white/10 text-xs text-slate-500 dark:text-slate-400">
                  <span>Saved copy · {link.readerSnapshot.wordCount} words</span>
                  <button
                    type="button"
                    onClick={handleCopyReaderMarkdown}
                    className="inline-flex items-center gap-1 hover:text-slate-800 dark:hover:text-slate-200 transition-colors cursor-pointer"
                  >
                    {copiedReaderMd ? <Check className="w-3 h-3 text-emerald-500" /> : <Copy className="w-3 h-3" />}
                    <span>{copiedReaderMd ? 'Copied' : 'Copy as Markdown'}</span>
                  </button>
                  {!localDraft && (
                    <button
                      type="button"
                      onClick={handleCaptureReaderSnapshot}
                      disabled={readerCapturing}
                      className="inline-flex items-center gap-1 hover:text-slate-800 dark:hover:text-slate-200 transition-colors disabled:opacity-50 cursor-pointer"
                    >
                      <RotateCw className={`w-3 h-3 ${readerCapturing ? 'animate-spin' : ''}`} />
                      <span>{readerCapturing ? 'Refreshing…' : 'Refresh copy'}</span>
                    </button>
                  )}
                </div>
              </>
            ) : captureError === 'reload' ? null : shouldLoadReader ? (
              <div className={readerNoticeClass}>
                <BookOpen className="w-6 h-6 mx-auto text-slate-400" aria-hidden="true" />
                {readerFailure?.version === readerVersion ? (
                  <>
                    <p role="alert" className="text-sm text-slate-600 dark:text-slate-300">
                      {readerFailure.reload ? 'The saved article changed or is no longer available.' : 'Couldn’t load the saved article.'}
                    </p>
                    <button
                      type="button"
                      onClick={handleRetrySavedReader}
                      disabled={isReloading}
                      className="text-sm font-medium text-accent hover:underline cursor-pointer"
                    >
                      {readerFailure.reload ? 'Reload library' : 'Retry loading saved article'}
                    </button>
                  </>
                ) : (
                  <p role="status" className="text-sm text-slate-600 dark:text-slate-300">Loading saved article…</p>
                )}
              </div>
            ) : (
              <div className={readerNoticeClass}>
                <BookOpen className="w-6 h-6 mx-auto text-slate-400" />
                <p className="text-sm text-slate-600 dark:text-slate-300 max-w-sm mx-auto leading-relaxed">
                  {localDraft
                    ? 'You can save the article text after this link is saved to the server.'
                    : "The article text hasn't been saved yet. Save a clean copy to read it here, even if the original goes away."}
                </p>
                {!localDraft && (
                  <button
                    type="button"
                    onClick={handleCaptureReaderSnapshot}
                    disabled={readerCapturing}
                    className="inline-flex items-center gap-2 px-4 py-2 bg-accent hover:bg-accent-hover text-on-accent text-sm font-medium rounded-full disabled:opacity-50 transition-colors cursor-pointer"
                  >
                    {readerCapturing ? (
                      <div className="w-3.5 h-3.5 border-2 border-white border-t-transparent rounded-full animate-spin" />
                    ) : (
                      <BookOpen className="w-3.5 h-3.5" />
                    )}
                    <span>{readerCapturing ? 'Saving article…' : 'Save article text'}</span>
                  </button>
                )}
              </div>
            )}
            {captureError === 'reload' && (
              <p role="alert" className="text-sm text-slate-600 dark:text-slate-300">
                Article saved. Reload the library to see the latest copy.
                <button type="button" disabled={isReloading} className="ml-2 text-accent hover:underline" onClick={handleReloadLibrary}>
                  Reload library
                </button>
              </p>
            )}
            {captureError === 'capture' && (
              <p role="alert" className="text-sm text-slate-600 dark:text-slate-300">
                {link.readerSnapshot ? 'Couldn’t refresh the saved article.' : 'Couldn’t save the article text.'}
              </p>
            )}
          </div>
        </div>

        {/* Details panel */}
        <aside
          aria-label="Summary and details"
          className="lg:w-[22rem] lg:shrink-0 lg:overflow-y-auto border-t lg:border-t-0 lg:border-l border-black/10 dark:border-white/10 bg-black/[0.015] dark:bg-white/[0.015]"
        >
          <div className="max-w-2xl mx-auto px-5 sm:px-6 py-6 space-y-6">
            {tldr && (
              <PanelSection title="Summary">
                <p className="text-sm text-slate-700 dark:text-slate-300 leading-relaxed">{tldr}</p>
              </PanelSection>
            )}

            {takeaways.length > 0 && (
              <PanelSection title="Key points">
                <ul className="space-y-2">
                  {takeaways.map((takeaway, idx) => (
                    <li key={idx} className="flex items-start gap-2 text-sm text-slate-700 dark:text-slate-300 leading-relaxed">
                      <span className="w-1 h-1 rounded-full bg-slate-400 mt-2.5 shrink-0" />
                      <span>{takeaway}</span>
                    </li>
                  ))}
                </ul>
              </PanelSection>
            )}

            {snippets.length > 0 && (
              <PanelSection title="Code">
                <div className="space-y-2">
                  {snippets.map((snippet, idx) => (
                    <div
                      key={idx}
                      className="relative bg-code border border-white/10 rounded-xl p-3 text-xs font-mono text-zinc-200 overflow-x-auto"
                    >
                      <button
                        type="button"
                        onClick={() => handleCopySnippet(snippet, idx)}
                        className="absolute top-2 right-2 p-1 rounded-md bg-white/10 hover:bg-white/20 text-zinc-300 transition-colors"
                        aria-label="Copy code"
                      >
                        {copiedSnippetIdx === idx ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                      </button>
                      <pre className="pr-8">{snippet}</pre>
                    </div>
                  ))}
                </div>
              </PanelSection>
            )}

            {quotes.length > 0 && (
              <PanelSection title="Quotes">
                <div className="space-y-2">
                  {quotes.map((quote, idx) => (
                    <blockquote
                      key={idx}
                      className="pl-3 border-l-2 border-black/15 dark:border-white/15 italic text-sm text-slate-700 dark:text-slate-300 leading-relaxed"
                    >
                      {quote}
                    </blockquote>
                  ))}
                </div>
              </PanelSection>
            )}

            <div className="space-y-5 pt-5 border-t border-black/10 dark:border-white/10">
              <PanelSection title="Status">
                <div className="grid grid-cols-3 p-0.5 rounded-lg bg-black/5 dark:bg-white/5" role="radiogroup" aria-label="Status">
                  {STATUS_OPTIONS.map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      role="radio"
                      aria-checked={readStatus === opt.value}
                      onClick={() => setReadStatus(opt.value)}
                      className={`py-1.5 rounded-md text-sm transition-colors cursor-pointer ${
                        readStatus === opt.value
                          ? 'bg-white dark:bg-raised text-slate-900 dark:text-white shadow-xs'
                          : 'text-slate-500 hover:text-slate-800 dark:hover:text-slate-200'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </PanelSection>

              <PanelSection title="Category">
                <input
                  type="text"
                  aria-label="Category"
                  value={category}
                  onChange={(e) => setCategory(e.target.value)}
                  className={fieldClass}
                />
              </PanelSection>

              <section className="space-y-2">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-medium text-slate-500 dark:text-slate-400">Tags</h3>
                  <button
                    type="button"
                    onClick={handleSuggestTags}
                    className="text-xs text-accent hover:underline flex items-center gap-1 cursor-pointer"
                  >
                    <Sparkles className="w-3 h-3" />
                    <span>Suggest</span>
                  </button>
                </div>
                {tags.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {tags.map((t) => (
                      <span
                        key={t}
                        className="text-xs px-2 py-1 rounded-md bg-white dark:bg-surface border border-black/10 dark:border-white/10 flex items-center gap-1.5 text-slate-700 dark:text-slate-300"
                      >
                        <span>{t}</span>
                        <button
                          type="button"
                          onClick={() => setTags((prev) => prev.filter((item) => item !== t))}
                          className="hover:text-rose-500 text-slate-400 cursor-pointer"
                          aria-label={`Remove tag ${t}`}
                        >
                          ×
                        </button>
                      </span>
                    ))}
                  </div>
                )}
                <input
                  type="text"
                  aria-label="Add a tag"
                  value={tagInput}
                  onChange={(e) => setTagInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleAddTag();
                    }
                  }}
                  onBlur={handleAddTag}
                  placeholder="Add a tag"
                  className={fieldClass}
                />
              </section>

              <PanelSection title="Notes">
                <textarea
                  rows={4}
                  aria-label="Notes"
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  placeholder="Your thoughts, next steps…"
                  className={fieldClass}
                />
              </PanelSection>

              <button
                type="button"
                onClick={handleSave}
                disabled={isSaving || isReloading || !hasChanges}
                className={`w-full flex items-center justify-center gap-2 py-2 text-sm font-medium rounded-lg transition-colors disabled:opacity-40 cursor-pointer ${
                  showSaved ? 'bg-emerald-600 dark:bg-emerald-500 text-white disabled:opacity-100' : 'bg-accent hover:bg-accent-hover text-on-accent'
                }`}
              >
                {showSaved && <Check className="w-4 h-4" />}
                <span>{isSaving ? 'Saving…' : showSaved ? (localDraft ? 'Saved on this device' : 'Saved') : 'Save changes'}</span>
              </button>
              {saveError && (
                <div className="space-y-2 text-sm">
                  <p role="alert" className="text-rose-700 dark:text-rose-400">
                    {reloadFailed ? 'Couldn’t reload the library. Your edits are still here.' : saveError === 'unconfirmed'
                      ? 'Couldn’t verify the save. Reload the library to check, or try saving again.'
                      : 'Couldn’t save your changes. Try again.'}
                  </p>
                  {saveError === 'unconfirmed' && (
                    <button
                      type="button"
                      onClick={handleReloadLibrary}
                      disabled={isReloading}
                      className="text-accent hover:underline disabled:opacity-40 cursor-pointer"
                    >
                      {isReloading ? 'Reloading…' : 'Reload library'}
                    </button>
                  )}
                </div>
              )}
            </div>

            <div className="pt-5 border-t border-black/10 dark:border-white/10">
              <PanelSection title="Ask about this link">
                <form onSubmit={handleAskAIAboutLink} className="flex gap-2">
                  <input
                    type="text"
                    aria-label="Question about this link"
                    value={aiQuestion}
                    onChange={(e) => setAiQuestion(e.target.value)}
                    placeholder="Ask a question"
                    className={fieldClass}
                  />
                  <button
                    type="submit"
                    disabled={aiLoading || !aiQuestion.trim()}
                    aria-label="Ask"
                    className="px-3 bg-black/5 dark:bg-white/10 hover:bg-black/10 dark:hover:bg-white/15 text-slate-700 dark:text-slate-200 rounded-lg disabled:opacity-40 flex items-center transition-colors cursor-pointer"
                  >
                    {aiLoading ? (
                      <div className="w-3.5 h-3.5 border-2 border-slate-400 border-t-transparent rounded-full animate-spin" />
                    ) : (
                      <Send className="w-3.5 h-3.5" />
                    )}
                  </button>
                </form>
                {aiAnswer && (
                  <div className="text-sm text-slate-700 dark:text-slate-300 leading-relaxed">
                    <MarkdownRenderer content={aiAnswer} />
                  </div>
                )}
              </PanelSection>
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
};
