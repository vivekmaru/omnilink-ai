import React, { useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback } from 'react';
import {
  Plus,
  Search,
  Sparkles,
  CheckCircle2,
  Trash2,
  Bookmark,
  ExternalLink,
  FileDown,
  Circle,
  Folder,
} from 'lucide-react';
import { Sidebar } from './components/Sidebar';
import { Navbar } from './components/Navbar';
import { FilterBar } from './components/FilterBar';
import { LinkCard } from './components/LinkCard';
import { LinkListView } from './components/LinkListView';
import { AddLinkModal } from './components/AddLinkModal';
import { ToastContainer, ToastMessage } from './components/Toast';
import { ApiAuthenticationError, ApiHttpError, ApiService, isLocalDraft, sameBookmarkVersion } from './services/api';
import { useRoute } from './hooks/useRoute';
import { clearFeedFilter, defaultLibraryFilters, hasLibraryFilters, matchesLinkFilters } from './utils/libraryFilters';
import { linkPath, settingsPath, SettingsSection } from './utils/route';
import { canManageServiceTokens, useSession } from './components/AuthGate';

// Code-splitting heavy secondary views and modal bundles via React.lazy
const KanbanView = React.lazy(() => import('./components/KanbanView').then((m) => ({ default: m.KanbanView })));
const ClusterView = React.lazy(() => import('./components/ClusterView').then((m) => ({ default: m.ClusterView })));
const LinkArticlePage = React.lazy(() => import('./components/LinkArticlePage').then((m) => ({ default: m.LinkArticlePage })));
const AskRepoModal = React.lazy(() => import('./components/AskRepoModal').then((m) => ({ default: m.AskRepoModal })));
const KeyboardShortcutsModal = React.lazy(() => import('./components/KeyboardShortcutsModal').then((m) => ({ default: m.KeyboardShortcutsModal })));
const SettingsPage = React.lazy(() => import('./components/SettingsPage').then((m) => ({ default: m.SettingsPage })));
const ExportModal = React.lazy(() => import('./components/ExportModal').then((m) => ({ default: m.ExportModal })));
const RssFeedsModal = React.lazy(() => import('./components/RssFeedsModal').then((m) => ({ default: m.RssFeedsModal })));
const AnalyticsModal = React.lazy(() => import('./components/AnalyticsModal').then((m) => ({ default: m.AnalyticsModal })));
import {
  ClusterGroup,
  FilterState,
  LinkItem,
  PlatformType,
  ReaderSnapshot,
  ReadStatus,
  RssFeed,
  SystemStats,
  ViewMode,
} from './types';
import { parseShareTargetParams } from './utils/url';

interface PendingDeletion {
  timer: ReturnType<typeof setTimeout> | null;
}

export default function App() {
  // Theme state - default to dark mode for the developer aesthetic with seamless toggle
  const [darkMode, setDarkMode] = useState<boolean>(() => {
    const saved = localStorage.getItem('omnilink_dark_mode');
    return saved !== null ? saved === 'true' : true;
  });

  // Mobile Sidebar Drawer
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);

  // Core Data - Hydrated immediately from local storage cache for instant 0ms first paint
  const [links, setLinks] = useState<LinkItem[]>(() => ApiService.getLocalCache());
  const [stats, setStats] = useState<SystemStats | null>(() => ApiService.getLocalStats());
  const [clusters, setClusters] = useState<ClusterGroup[]>([]);
  const [loading, setLoading] = useState(() => ApiService.getLocalCache().length === 0);
  const [syncStatus, setSyncStatus] = useState<'synced' | 'syncing' | 'offline' | 'error'>('synced');
  const loadRequestRef = useRef(0);

  // Toasts & Safe Undo Management
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const pendingDeletionsRef = useRef(new Map<string, PendingDeletion>());

  useLayoutEffect(() => {
    const pendingDeletions = pendingDeletionsRef.current;
    return () => {
      for (const { timer } of pendingDeletions.values()) {
        if (timer !== null) clearTimeout(timer);
      }
      pendingDeletions.clear();
    };
  }, []);

  const addToast = (
    type: 'success' | 'info' | 'error' | 'ai',
    message: string,
    options?: { duration?: number; action?: { label: string; onClick: () => void } }
  ) => {
    const id = Math.random().toString(36).substring(2, 9);
    setToasts((prev) => {
      // Prevent stacking identical toast messages
      const filtered = prev.filter((t) => t.message !== message || t.action?.label === 'Undo');
      const nextList = [
        ...filtered,
        {
          id,
          type,
          message,
          duration: options?.duration,
          action: options?.action,
        },
      ];
      // Keep Undo available for each pending deletion until its timer starts.
      return nextList.filter((t, index) => t.action?.label === 'Undo' || index >= nextList.length - 3);
    });
    return id;
  };
  const removeToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  // View & Filters
  const [currentView, setCurrentView] = useState<ViewMode>('grid');
  const [filters, setFilters] = useState<FilterState>({
    ...defaultLibraryFilters,
    sortBy: 'newest',
  });
  const [selectedFeedTitle, setSelectedFeedTitle] = useState('');

  // Selection for Batch Actions
  const [selectedIds, setSelectedIds] = useState<string[]>([]);

  // Modals state
  const [addModalOpen, setAddModalOpen] = useState(false);
  const [askRepoModalOpen, setAskRepoModalOpen] = useState(false);
  const [shortcutsModalOpen, setShortcutsModalOpen] = useState(false);
  const [exportModalOpen, setExportModalOpen] = useState(false);
  const [rssModalOpen, setRssModalOpen] = useState(false);
  const [analyticsModalOpen, setAnalyticsModalOpen] = useState(false);
  const canManageTokens = canManageServiceTokens(useSession());
  const [exportSingleLink, setExportSingleLink] = useState<LinkItem | null>(null);
  const [selectedLink, setSelectedLink] = useState<LinkItem | null>(null);

  // The article page lives at /link/:id; everything else is the library.
  const { route, navigate, goBack } = useRoute();
  // Moving between Settings sections replaces the entry, so Back leaves Settings in one step.
  const openSettings = useCallback(
    (section: SettingsSection) => navigate(settingsPath(section), { replace: route.name === 'settings' }),
    [navigate, route.name]
  );
  const mainScrollRef = useRef<HTMLDivElement>(null);
  const savedLibraryScroll = useRef(0);
  const [rssFeeds, setRssFeeds] = useState<RssFeed[]>([]);
  const rssRequestRef = useRef(0);

  const handleLibraryNavigation = useCallback((updates: Partial<FilterState>) => {
    setFilters((previous) => ({
      ...previous,
      ...(previous.feedId ? clearFeedFilter : {}),
      ...updates,
    }));
    if (route.name !== 'home') navigate('/');
  }, [navigate, route.name]);

  const handleViewChange = useCallback((view: ViewMode) => {
    setCurrentView(view);
    if (view === 'cluster') {
      setFilters((previous) => previous.feedId
        ? { ...previous, ...clearFeedFilter }
        : previous);
    }
  }, []);

  // Pre-fill state for Add Link Modal (e.g. from URL params or Mobile Share)
  const [prefillData, setPrefillData] = useState<{ url?: string; title?: string; notes?: string }>({});

  // Global Keyboard Shortcuts Dispatcher
  useEffect(() => {
    let lastKey = '';
    let lastKeyTime = 0;

    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      const isInput =
        document.activeElement?.tagName === 'INPUT' ||
        document.activeElement?.tagName === 'TEXTAREA' ||
        (document.activeElement as HTMLElement)?.isContentEditable;

      // Escape: Dismiss active top modal
      if (e.key === 'Escape') {
        if (analyticsModalOpen) {
          setAnalyticsModalOpen(false);
          return;
        }
        if (shortcutsModalOpen) {
          setShortcutsModalOpen(false);
          return;
        }
        if (rssModalOpen) {
          setRssModalOpen(false);
          return;
        }
        if (exportModalOpen) {
          setExportModalOpen(false);
          setExportSingleLink(null);
          return;
        }
        if (addModalOpen) {
          setAddModalOpen(false);
          return;
        }
        if (askRepoModalOpen) {
          setAskRepoModalOpen(false);
          return;
        }
        // Leave the article or Settings page last, and never while typing (unsaved notes).
        if (route.name !== 'home' && !isInput) {
          goBack();
          return;
        }
      }

      // Help Dialog: '?' or 'Cmd/Ctrl + /'
      if (
        (e.key === '?' && !isInput) ||
        ((e.metaKey || e.ctrlKey) && e.key === '/')
      ) {
        e.preventDefault();
        setShortcutsModalOpen((prev) => !prev);
        return;
      }

      // List View: Cmd/Ctrl + A selects all rows
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === 'a') {
        if (currentView === 'list' && !isInput) {
          e.preventDefault();
          if (selectedIds.length === filteredLinks.length && filteredLinks.length > 0) {
            setSelectedIds([]);
          } else {
            setSelectedIds(filteredLinks.map((l) => l.id));
          }
          return;
        }
      }

      // Analytics: Cmd/Ctrl + Shift + A (or Cmd/Ctrl + A when not in List view)
      if ((e.metaKey || e.ctrlKey) && ((e.shiftKey && e.key.toLowerCase() === 'a') || (!e.shiftKey && e.key.toLowerCase() === 'a' && currentView !== 'list'))) {
        e.preventDefault();
        setAnalyticsModalOpen(true);
        return;
      }

      // Model Orchestrator: Cmd/Ctrl + O
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === 'o') {
        e.preventDefault();
        openSettings('ai-models');
        return;
      }

      // RSS Feeds: Cmd/Ctrl + R
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === 'r') {
        e.preventDefault();
        setRssModalOpen(true);
        return;
      }

      // Export Markdown: Cmd/Ctrl + Shift + E
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'e') {
        e.preventDefault();
        openSettings('export');
        return;
      }

      // Extension: Cmd/Ctrl + E
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === 'e') {
        e.preventDefault();
        openSettings('extension');
        return;
      }

      // Mobile Share: Cmd/Ctrl + M
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'm') {
        e.preventDefault();
        openSettings('mobile');
        return;
      }

      // Backup: Cmd/Ctrl + B
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'b') {
        e.preventDefault();
        openSettings('backup');
        return;
      }

      // Theme toggle: Cmd/Ctrl + D
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'd') {
        e.preventDefault();
        setDarkMode((prev) => !prev);
        return;
      }

      // Non-input single key shortcuts
      if (!isInput && !e.metaKey && !e.ctrlKey && !e.altKey) {
        // Theme toggle: T
        if (e.key.toLowerCase() === 't') {
          e.preventDefault();
          setDarkMode((prev) => !prev);
          return;
        }

        // View Mode Switchers: 1-4
        if (e.key === '1') {
          e.preventDefault();
          handleViewChange('grid');
          return;
        }
        if (e.key === '2') {
          e.preventDefault();
          handleViewChange('list');
          return;
        }
        if (e.key === '3') {
          e.preventDefault();
          handleViewChange('kanban');
          return;
        }
        if (e.key === '4') {
          e.preventDefault();
          handleViewChange('cluster');
          return;
        }

        // Sequential Navigation: 'G' followed by second key within 800ms
        const now = Date.now();
        if (lastKey === 'g' && now - lastKeyTime < 800) {
          const keyLower = e.key.toLowerCase();
          if (keyLower === 'a') {
            e.preventDefault();
            handleLibraryNavigation({ readStatus: 'all', onlyFavorites: false, includeArchived: false });
          } else if (keyLower === 'u') {
            e.preventDefault();
            handleLibraryNavigation({ readStatus: 'unread', onlyFavorites: false, includeArchived: false });
          } else if (keyLower === 'r') {
            e.preventDefault();
            handleLibraryNavigation({ readStatus: 'reading', onlyFavorites: false, includeArchived: false });
          } else if (keyLower === 'd') {
            e.preventDefault();
            handleLibraryNavigation({ readStatus: 'read', onlyFavorites: false, includeArchived: false });
          } else if (keyLower === 's') {
            e.preventDefault();
            handleLibraryNavigation({ readStatus: 'all', onlyFavorites: true, includeArchived: false });
          } else if (keyLower === 'x') {
            e.preventDefault();
            handleLibraryNavigation({ readStatus: 'all', onlyFavorites: false, includeArchived: true });
          }
          lastKey = '';
          return;
        }

        // Open Analytics: 'A' (when not sequential 'g' command)
        if (e.key.toLowerCase() === 'a' && lastKey !== 'g') {
          e.preventDefault();
          setAnalyticsModalOpen(true);
          return;
        }

        if (e.key.toLowerCase() === 'g') {
          lastKey = 'g';
          lastKeyTime = now;
        }
      }
    };

    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => window.removeEventListener('keydown', handleGlobalKeyDown);
  }, [
    shortcutsModalOpen,
    rssModalOpen,
    exportModalOpen,
    route,
    openSettings,
    goBack,
    addModalOpen,
    askRepoModalOpen,
    analyticsModalOpen,
    currentView,
    filters,
    handleLibraryNavigation,
    handleViewChange,
    links,
    selectedIds,
  ]);

  // Sync dark mode class with HTML tag
  useEffect(() => {
    if (darkMode) {
      document.documentElement.classList.add('dark');
    } else {
      document.documentElement.classList.remove('dark');
    }
    localStorage.setItem('omnilink_dark_mode', String(darkMode));
  }, [darkMode]);

  // Initial Load & Ingest URL query params (for Web Share Target & Bookmarklets)
  useEffect(() => {
    loadData();
    loadRssFeeds();

    // Check for incoming share params: ?url=...&title=...&text=... (from Web Share Target or Apple Shortcuts)
    if (typeof window !== 'undefined' && window.location.search) {
      const shareData = parseShareTargetParams(window.location.search);

      if (shareData.url) {
        setPrefillData({
          url: shareData.url,
          title: shareData.title || '',
          notes: shareData.notes || '',
        });
        setAddModalOpen(true);
        addToast('ai', `Saved from your phone: ${shareData.url.slice(0, 35)}…`);
        window.history.replaceState({}, document.title, window.location.pathname);
      }
    }
  }, []);

  const loadRssFeeds = async () => {
    const generation = ApiService.getWorkspaceGeneration();
    const requestId = ++rssRequestRef.current;
    try {
      const feeds = await ApiService.fetchRssFeeds();
      if (requestId === rssRequestRef.current && generation === ApiService.getWorkspaceGeneration()) {
        setRssFeeds(feeds);
      }
    } catch (e) {
      console.warn('Failed to load RSS feeds list:', e);
    }
  };

  const loadData = async (fresh = false, rssUpdate = false): Promise<boolean> => {
    const generation = ApiService.getWorkspaceGeneration();
    const requestId = ++loadRequestRef.current;
    const isCurrent = () => requestId === loadRequestRef.current && generation === ApiService.getWorkspaceGeneration();
    // Only show full loading spinner if cache is empty
    if (links.length === 0) {
      setLoading(true);
    }
    setSyncStatus('syncing');
    void ApiService.fetchStats().then((fetchedStats) => {
      if (isCurrent()) setStats(fetchedStats);
    }).catch((e) => console.warn('Failed to load workspace stats:', e));

    try {
      const result = await ApiService.fetchAllLinks({ fresh, view: 'library' });
      if (!isCurrent()) return false;
      const visibleLinks = result.links.filter((link) => !pendingDeletionsRef.current.has(link.id));
      setLinks(visibleLinks);
      if (fresh && !result.isOffline) {
        setSelectedLink((previous) => previous ? visibleLinks.find((link) => link.id === previous.id) ?? null : null);
      }
      setSyncStatus(result.isOffline ? 'offline' : 'synced');
      return !result.isOffline;
    } catch (e) {
      if (isCurrent()) {
        console.error('Failed to load links:', e);
        setSyncStatus('error');
        if (rssUpdate) addToast('info', 'Could not refresh the library. Reload to see the latest RSS links.');
      }
      return false;
    } finally {
      if (isCurrent()) setLoading(false);
    }
  };

  const handleRestore = async (restored: LinkItem[], generation: number) => {
    ApiService.assertWorkspace(generation);
    const result = await ApiService.importLinksWithResult(restored, 'merge');
    ApiService.assertWorkspace(generation);
    const refreshed = await loadData(true);
    ApiService.assertWorkspace(generation);
    const message = `Restore complete. ${result.count} added, ${result.skipped} skipped, ${result.total} total.`;
    addToast(
      refreshed ? 'success' : 'info',
      refreshed ? message : `${message} The links could not refresh. Reload to see the restored links.`,
    );
    return { message, refreshed };
  };

  const handleFilterChange = (updates: Partial<FilterState>) => {
    setFilters((prev) => ({ ...prev, ...updates }));
  };

  // Derive categories and tags for filter dropdowns
  const availableCategories = useMemo(() => {
    return Array.from(new Set(links.map((l) => l.category))).filter(Boolean);
  }, [links]);

  const availableTags = useMemo(() => {
    const tagsSet = new Set<string>();
    links.forEach((l) => l.tags?.forEach((t) => tagsSet.add(t)));
    return Array.from(tagsSet);
  }, [links]);

  // Counts for library sections
  const unreadCount = useMemo(() => links.filter((l) => !l.isArchived && l.readStatus === 'unread').length, [links]);
  const readingCount = useMemo(() => links.filter((l) => !l.isArchived && l.readStatus === 'reading').length, [links]);
  const readCount = useMemo(() => links.filter((l) => !l.isArchived && l.readStatus === 'read').length, [links]);
  const favoritesCount = useMemo(() => links.filter((l) => !l.isArchived && l.isFavorite).length, [links]);
  const archivedCount = useMemo(() => links.filter((l) => l.isArchived).length, [links]);
  const rssUnreadCount = useMemo(
    () => links.filter((l) => !l.isArchived && l.isRssFeedItem && l.readStatus === 'unread').length,
    [links]
  );

  // Filter & Sort Pipeline
  const filteredLinks = useMemo(() => {
    return links
      .filter((link) => {
        if (!matchesLinkFilters(link, filters)) return false;

        // Search Query (covers title, URL, author, notes, tags, tldr, takeaways, code)
        if (filters.searchQuery.trim()) {
          const q = filters.searchQuery.toLowerCase();
          const matchTitle = link.title?.toLowerCase().includes(q);
          const matchUrl = link.url?.toLowerCase().includes(q);
          const matchAuthor = link.author?.toLowerCase().includes(q);
          const matchNotes = link.notes?.toLowerCase().includes(q);
          const matchTags = link.tags?.some((t) => t.toLowerCase().includes(q));
          const matchTldr = link.aiSummary?.tldr?.toLowerCase().includes(q) || link.summary?.tldr?.toLowerCase().includes(q);
          const matchTakeaways = (link.aiSummary?.takeaways || link.summary?.keyTakeaways)?.some((k) => k.toLowerCase().includes(q));
          const matchCode = (link.aiSummary?.codeSnippets || link.summary?.codeSnippets)?.some((c) => c.toLowerCase().includes(q));

          if (
            !matchTitle &&
            !matchUrl &&
            !matchAuthor &&
            !matchNotes &&
            !matchTags &&
            !matchTldr &&
            !matchTakeaways &&
            !matchCode
          ) {
            return false;
          }
        }

        return true;
      })
      .sort((a, b) => {
        switch (filters.sortBy) {
          case 'oldest':
            return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
          case 'aiScore':
            return (b.aiScore || 0) - (a.aiScore || 0);
          case 'readingTime':
            return (
              (a.aiSummary?.estimatedReadTimeMinutes || a.readingTimeMinutes || 0) -
              (b.aiSummary?.estimatedReadTimeMinutes || b.readingTimeMinutes || 0)
            );
          case 'title':
            return (a.title || '').localeCompare(b.title || '');
          case 'newest':
          default:
            return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
        }
      });
  }, [links, filters]);
  const libraryFiltered = hasLibraryFilters(filters);

  // Event Handlers for Link Management
  const refreshStats = (generation: number) => {
    void ApiService.fetchStats().then((fetchedStats) => {
      if (generation === ApiService.getWorkspaceGeneration()) setStats(fetchedStats);
    }).catch(() => {});
  };

  const handleLinkAdded = (newLink: LinkItem) => {
    setLinks((prev) => [newLink, ...prev]);
    if (isLocalDraft(newLink)) {
      setSyncStatus('offline');
      addToast('info', 'Saved locally only; it will not sync automatically. Save again when connected.');
      return;
    }
    addToast('success', 'Link saved');
    refreshStats(ApiService.getWorkspaceGeneration());
  };

  const handleLinkUpdated = (updated: LinkItem) => {
    setLinks((prev) => prev.map((l) => (l.id === updated.id ? updated : l)));
    setSelectedLink((prev) => prev?.id === updated.id ? updated : prev);
    if (!isLocalDraft(updated)) refreshStats(ApiService.getWorkspaceGeneration());
  };

  const handleReaderLoaded = useCallback((source: LinkItem, snapshot: ReaderSnapshot, updatedAt = source.updatedAt, readerVersion = source.readerVersion) => {
    // Reader requests can finish after a refresh or an edit. Only attach the
    // body to its original bookmark, preserving the current metadata.
    const attach = (item: LinkItem) => sameBookmarkVersion(item, source)
      ? { ...item, updatedAt, readerSnapshot: snapshot, readerVersion }
      : item;
    setLinks(items => items.map(attach));
    setSelectedLink(item => item && attach(item));
  }, []);

  const reportBookmarkWriteError = (error: unknown, message: string, generation: number) => {
    if (error instanceof ApiAuthenticationError || (error instanceof ApiHttpError && error.status !== 404)) {
      addToast('error', message);
      return;
    }
    addToast('error', error instanceof ApiHttpError && error.status === 404
      ? 'Bookmark not found on the server.'
      : 'Bookmark change unconfirmed.', {
      duration: 8000,
      action: {
        label: 'Reload library',
        onClick: async () => {
          if (generation !== ApiService.getWorkspaceGeneration()) return;
          const refreshed = await loadData(true);
          if (!refreshed && generation === ApiService.getWorkspaceGeneration()) {
            addToast('error', 'Couldn’t reload the library.');
          }
        },
      },
    });
  };

  const waitForBookmark = (id: string) => {
    if (!ApiService.isWritingBookmark(id)) return false;
    addToast('info', 'This bookmark is still saving. Try again in a moment.');
    return true;
  };

  const updateBookmark = async (
    id: string,
    updates: Partial<LinkItem>,
    previousValues: Partial<LinkItem>,
    failureMessage: string,
  ) => {
    if (waitForBookmark(id)) return;
    const generation = ApiService.getWorkspaceGeneration();
    const apply = (values: Partial<LinkItem>) => {
      setLinks((prev) => prev.map((link) => link.id === id ? { ...link, ...values } : link));
      setSelectedLink((prev) => prev?.id === id ? { ...prev, ...values } : prev);
    };
    apply(updates);
    try {
      const updated = await ApiService.updateLink(id, updates);
      if (generation !== ApiService.getWorkspaceGeneration()) return;
      handleLinkUpdated(updated);
      if (isLocalDraft(updated)) addToast('info', 'Changes saved on this device.');
    } catch (e) {
      if (generation !== ApiService.getWorkspaceGeneration()) return;
      apply(previousValues);
      if (links.some((link) => link.id === id && isLocalDraft(link))) addToast('error', failureMessage);
      else reportBookmarkWriteError(e, failureMessage, generation);
    }
  };

  const handleToggleFavorite = (id: string, current: boolean) =>
    updateBookmark(id, { isFavorite: !current }, { isFavorite: current }, 'Couldn’t update the star.');

  const handleToggleArchive = (id: string, current: boolean) =>
    updateBookmark(id, { isArchived: !current }, { isArchived: current }, 'Couldn’t change the archive status.');

  const handleDelete = (id: string) => {
    const linkToDelete = links.find((l) => l.id === id);
    const pendingDeletions = pendingDeletionsRef.current;
    if (!linkToDelete || pendingDeletions.has(id) || waitForBookmark(id)) return;
    const generation = ApiService.getWorkspaceGeneration();
    const localDraft = isLocalDraft(linkToDelete);
    const pending: PendingDeletion = { timer: null };
    const isCurrent = () => generation === ApiService.getWorkspaceGeneration() && pendingDeletions.get(id) === pending;
    const restore = () => {
      setLinks((prev) => prev.some((link) => link.id === id) ? prev : [linkToDelete, ...prev]);
    };

    // Optimistically remove from state
    setLinks((prev) => prev.filter((l) => l.id !== id));
    if (selectedLink?.id === id) {
      setSelectedLink(null);
    }
    if (route.name === 'link' && route.id === id) {
      goBack();
    }

    // Hold deletion in buffer for 6 seconds before persisting to backend
    const toastId = addToast('info', `Deleting ${linkToDelete.title || 'link'} in 6 seconds`, {
      duration: 6000,
      action: {
        label: 'Undo',
        onClick: () => {
          if (!isCurrent() || pending.timer === null) return;
          clearTimeout(pending.timer);
          pendingDeletions.delete(id);
          restore();
          addToast('info', 'Deletion canceled');
        },
      },
    });
    pending.timer = setTimeout(async () => {
      pending.timer = null;
      removeToast(toastId);
      if (!isCurrent()) {
        if (pendingDeletions.get(id) === pending) pendingDeletions.delete(id);
        return;
      }
      try {
        if (!await ApiService.deleteLink(id)) throw new Error('Delete was not confirmed.');
        if (!isCurrent()) return;
        addToast('success', localDraft ? 'Draft deleted from this device' : 'Link deleted');
        if (!localDraft) refreshStats(generation);
      } catch (e) {
        if (!isCurrent()) return;
        restore();
        if (localDraft) addToast('error', 'Couldn’t delete the draft from this device.');
        else reportBookmarkWriteError(e, 'Couldn’t delete the link.', generation);
      } finally {
        if (pendingDeletions.get(id) === pending) pendingDeletions.delete(id);
      }
    }, 6000);
    pendingDeletions.set(id, pending);
  };

  const handleUpdateStatus = (id: string, newStatus: ReadStatus) => {
    const original = links.find((link) => link.id === id);
    if (!original || original.readStatus === newStatus) return;
    return updateBookmark(id, { readStatus: newStatus }, { readStatus: original.readStatus }, 'Couldn’t update the reading status.');
  };

  const handleReExtractAI = async (id: string) => {
    const link = links.find((l) => l.id === id);
    if (!link) return;
    const generation = ApiService.getWorkspaceGeneration();
    setSyncStatus('syncing');
    addToast('ai', 'Re-reading the page…');
    try {
      const extraction = await ApiService.extractAI(link.url, link.title, link.notes, link.id);
      if (generation !== ApiService.getWorkspaceGeneration()) return;
      const tldr = extraction.summary?.tldr || extraction.tldr || link.summary?.tldr || 'Saved in repository';
      const keyTakeaways = extraction.summary?.keyTakeaways || extraction.summary?.takeaways || extraction.keyTakeaways || link.summary?.keyTakeaways || [];
      const codeSnippets = extraction.summary?.codeSnippets || extraction.codeSnippets || link.summary?.codeSnippets || [];
      const quotes = extraction.summary?.quotes || extraction.quotes || link.summary?.quotes || [];

      const updated = await ApiService.updateLink(link.id, {
        title: extraction.title || link.title,
        author: extraction.author || link.author,
        category: extraction.category || link.category,
        tags: Array.from(new Set([...link.tags, ...(extraction.tags || [])])),
        readingTimeMinutes: extraction.readingTimeMinutes || link.readingTimeMinutes,
        aiScore: extraction.aiScore || link.aiScore,
        summary: {
          tldr,
          keyTakeaways,
          takeaways: keyTakeaways,
          codeSnippets,
          quotes,
          quote: quotes[0],
          estimatedReadTimeMinutes: extraction.readingTimeMinutes || link.readingTimeMinutes,
        },
        aiSummary: {
          tldr,
          takeaways: keyTakeaways,
          codeSnippets,
          quote: quotes[0],
          estimatedReadTimeMinutes: extraction.readingTimeMinutes || link.readingTimeMinutes,
        },
      });
      if (generation !== ApiService.getWorkspaceGeneration()) return;
      handleLinkUpdated(updated);
      setSyncStatus(isLocalDraft(updated) ? 'offline' : 'synced');
      addToast('ai', isLocalDraft(updated) ? 'Summary and tags saved on this device.' : 'Summary and tags updated');
    } catch (e) {
      if (generation !== ApiService.getWorkspaceGeneration()) return;
      console.error('AI Re-extraction notice:', e);
      setSyncStatus('error');
      addToast('error', 'Couldn’t refresh the summary.');
    }
  };

  const runBatchAction = async (ids: string[], action: string, value?: string): Promise<boolean> => {
    const generation = ApiService.getWorkspaceGeneration();
    const succeeded = await ApiService.batchAction(ids, action, value).catch(() => false);
    if (generation !== ApiService.getWorkspaceGeneration()) return false;
    if (!succeeded) {
      // The server portion of a mixed batch may already have committed.
      const refreshed = await loadData(true);
      if (generation !== ApiService.getWorkspaceGeneration()) return false;
      addToast('error', refreshed
        ? 'Couldn’t confirm every change. The library has been refreshed.'
        : 'Couldn’t confirm every change. Reload to check the library.');
    }
    return succeeded;
  };

  const handleBatchDelete = () => {
    if (selectedIds.length === 0) return;
    const batchIds = links.filter((link) => selectedIds.includes(link.id)).map((link) => link.id);
    if (batchIds.length === 0) return;
    const generation = ApiService.getWorkspaceGeneration();
    const label = `${batchIds.length} ${batchIds.length === 1 ? 'link' : 'links'}`;
    setSelectedIds([]);

    let started = false;
    const batchTimer = setTimeout(async () => {
      started = true;
      if (generation !== ApiService.getWorkspaceGeneration()) return;
      if (!await runBatchAction(batchIds, 'delete')) return;
      setLinks((prev) => prev.filter((link) => !batchIds.includes(link.id)));
      addToast('success', `Deleted ${label}`);
      ApiService.fetchStats().then(setStats).catch(() => {});
    }, 6000);

    addToast('info', `Deleting ${label} in 6 seconds`, {
      duration: 6000,
      action: {
        label: 'Cancel',
        onClick: () => {
          if (started) return;
          clearTimeout(batchTimer);
          addToast('info', 'Batch deletion canceled');
        },
      },
    });
  };

  const handleBatchMarkRead = async () => {
    if (selectedIds.length === 0) return;
    const batchIds = [...selectedIds];
    if (!await runBatchAction(batchIds, 'markRead')) return;
    setLinks((prev) =>
      prev.map((l) => (batchIds.includes(l.id) ? { ...l, readStatus: 'read' } : l))
    );
    addToast('success', `Marked ${batchIds.length} ${batchIds.length === 1 ? 'link' : 'links'} as read`);
    setSelectedIds([]);
    ApiService.fetchStats().then(setStats).catch(() => {});
  };

  const handleBatchMarkUnread = async () => {
    if (selectedIds.length === 0) return;
    const batchIds = [...selectedIds];
    if (!await runBatchAction(batchIds, 'markUnread')) return;
    setLinks((prev) =>
      prev.map((l) => (batchIds.includes(l.id) ? { ...l, readStatus: 'unread' } : l))
    );
    addToast('success', `Marked ${batchIds.length} ${batchIds.length === 1 ? 'link' : 'links'} as unread`);
    setSelectedIds([]);
    ApiService.fetchStats().then(setStats).catch(() => {});
  };

  const handleBatchCategorize = async (newCategory: string) => {
    if (selectedIds.length === 0 || !newCategory) return;
    const batchIds = [...selectedIds];
    if (!await runBatchAction(batchIds, 'setCategory', newCategory)) return;
    setLinks((prev) =>
      prev.map((l) => (batchIds.includes(l.id) ? { ...l, category: newCategory } : l))
    );
    addToast('success', `Moved ${batchIds.length} ${batchIds.length === 1 ? 'link' : 'links'} to ${newCategory}`);
    setSelectedIds([]);
    ApiService.fetchStats().then(setStats).catch(() => {});
  };

  const handleOpenDetail = (link: LinkItem) => {
    if (route.name === 'home') {
      savedLibraryScroll.current = mainScrollRef.current?.scrollTop ?? 0;
    }
    setSelectedLink(link);
    navigate(linkPath(link.id));
  };

  // Prefer the live copy in `links` so edits made elsewhere show on the page.
  const pageLink =
    route.name === 'link'
      ? links.find((l) => l.id === route.id) ?? (selectedLink?.id === route.id ? selectedLink : null)
      : null;

  // Return to the same spot in the library after leaving an article.
  useLayoutEffect(() => {
    if (route.name === 'home' && mainScrollRef.current) {
      mainScrollRef.current.scrollTop = savedLibraryScroll.current;
    }
  }, [route.name]);

  useEffect(() => {
    if (!pageLink) return;
    const previousTitle = document.title;
    document.title = pageLink.title || pageLink.url;
    return () => {
      document.title = previousTitle;
    };
  }, [pageLink?.id, pageLink?.title]);

  const handleSimulateMobileShare = (url: string, title: string) => {
    setPrefillData({ url, title, notes: 'Saved from Mobile Quick Share sheet' });
    setAddModalOpen(true);
  };

  return (
    <div
      className="flex h-screen w-screen overflow-hidden font-sans transition-colors duration-150"
      style={{
        backgroundColor: 'var(--bg)',
        color: 'var(--ink)',
      }}
    >
      {/* Backdrop overlay for mobile drawer */}
      {mobileSidebarOpen && (
        <div
          onClick={() => setMobileSidebarOpen(false)}
          className="fixed inset-0 z-40 bg-black/50 backdrop-blur-xs md:hidden"
        />
      )}

      {/* Left Sidebar (256px / w-64) */}
      <Sidebar
        currentView={currentView}
        onViewChange={handleViewChange}
        filters={filters}
        onFilterChange={handleLibraryNavigation}
        stats={stats}
        totalLinksCount={links.length - archivedCount}
        unreadCount={unreadCount}
        readingCount={readingCount}
        readCount={readCount}
        favoritesCount={favoritesCount}
        archivedCount={archivedCount}
        rssFeedsCount={rssFeeds.length}
        rssUnreadCount={rssUnreadCount}
        availableCategories={availableCategories}
        darkMode={darkMode}
        onToggleDarkMode={() => setDarkMode(!darkMode)}
        onOpenShortcutsHelp={() => setShortcutsModalOpen(true)}
        onOpenSettings={() => navigate(settingsPath(), { replace: route.name === 'settings' })}
        settingsActive={route.name === 'settings'}
        onOpenRssFeeds={() => setRssModalOpen(true)}
        onOpenAnalytics={() => setAnalyticsModalOpen(true)}
        syncStatus={syncStatus}
        isMobileOpen={mobileSidebarOpen}
        onCloseMobile={() => setMobileSidebarOpen(false)}
      />

      {/* Main Content Pane */}
      <div className="flex-1 flex flex-col h-screen overflow-hidden">
        {/* Cohesive Header Toolbar with Search and Action Buttons */}
        <Navbar
          searchQuery={filters.searchQuery}
          onSearchChange={(searchQuery) => {
            if (route.name === 'home') handleFilterChange({ searchQuery });
            else handleLibraryNavigation({ searchQuery });
          }}
          onOpenAddModal={() => {
            setPrefillData({});
            setAddModalOpen(true);
          }}
          onOpenAskRepo={() => setAskRepoModalOpen(true)}
          onOpenShortcutsHelp={() => setShortcutsModalOpen(true)}
          onToggleMobileSidebar={() => setMobileSidebarOpen(!mobileSidebarOpen)}
          currentView={currentView}
          onViewChange={handleViewChange}
        />

        {route.name === 'settings' ? (
          <main className="flex-1 overflow-hidden">
            <React.Suspense fallback={null}>
              <SettingsPage
                section={route.section}
                onSelectSection={(section) => openSettings(section)}
                onBack={() => goBack()}
                canManageTokens={canManageTokens}
                links={links}
                filteredLinks={filteredLinks}
                selectedIds={selectedIds}
                onRestore={handleRestore}
                onSimulateShare={handleSimulateMobileShare}
                onToast={addToast}
              />
            </React.Suspense>
          </main>
        ) : route.name === 'link' ? (
          <main className="flex-1 overflow-hidden">
            {pageLink ? (
              <React.Suspense fallback={null}>
                <LinkArticlePage
                  key={pageLink.id}
                  link={pageLink}
                  onBack={() => goBack()}
                  onUpdateLink={handleLinkUpdated}
                  onReaderLoaded={handleReaderLoaded}
                  onReloadLibrary={() => loadData(true)}
                  onOpenExportModal={(link) => {
                    setExportSingleLink(link);
                    setExportModalOpen(true);
                  }}
                />
              </React.Suspense>
            ) : loading ? (
              <div className="p-16 text-center">
                <div className="w-8 h-8 border-2 border-accent border-t-transparent rounded-full animate-spin mx-auto" />
              </div>
            ) : (
              <div className="p-16 text-center space-y-3">
                <p className="text-sm text-slate-600 dark:text-slate-300">This link isn't in your library.</p>
                <button
                  type="button"
                  onClick={() => handleLibraryNavigation({})}
                  className="text-sm text-accent hover:underline cursor-pointer"
                >
                  Back to all links
                </button>
              </div>
            )}
          </main>
        ) : (
          <>
          {/* Detailed Filters & Sorters */}
          {currentView !== 'cluster' && (
            <FilterBar
              filters={filters}
              onFilterChange={handleFilterChange}
              feedTitle={rssFeeds.find((feed) => feed.id === filters.feedId)?.title ?? selectedFeedTitle}
              availableCategories={availableCategories}
              availableTags={availableTags}
              activeCount={filteredLinks.length}
              totalCount={links.length}
            />
          )}

          {/* Batch Actions Bar */}
          {selectedIds.length > 0 && (
            <div className="border-b px-3 sm:px-8 py-2 flex flex-wrap items-center justify-between gap-2.5 text-xs shrink-0" style={{ backgroundColor: 'var(--sidebar-bg)', borderColor: 'var(--card-border)' }}>
              <div className="flex items-center gap-3">
                <span className="font-medium text-slate-900 dark:text-ink tabular-nums">
                  {selectedIds.length} selected
                </span>
                {filteredLinks.length > selectedIds.length && (
                  <button
                    type="button"
                    onClick={() => setSelectedIds(filteredLinks.map((l) => l.id))}
                    className="text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 underline-offset-2 hover:underline cursor-pointer"
                  >
                    Select all {filteredLinks.length}
                  </button>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
                {/* Category selector */}
                <div className="relative">
                  <select
                    defaultValue=""
                    onChange={(e) => {
                      if (e.target.value) {
                        handleBatchCategorize(e.target.value);
                        e.target.value = '';
                      }
                    }}
                    className="pl-2.5 pr-6 py-1 bg-white dark:bg-surface rounded-md font-medium text-xs text-slate-700 dark:text-slate-300 border border-black/10 dark:border-white/10 cursor-pointer appearance-none"
                    aria-label="Move selected bookmarks to category"
                  >
                    <option value="" disabled>Move to…</option>
                    {availableCategories.map((cat) => (
                      <option key={cat} value={cat}>
                        {cat}
                      </option>
                    ))}
                  </select>
                  <Folder className="w-3 h-3 absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
                </div>

                <button
                  type="button"
                  onClick={() => {
                    setExportSingleLink(null);
                    setExportModalOpen(true);
                  }}
                  className="flex items-center gap-1.5 px-3 py-1 bg-white dark:bg-surface rounded-md font-medium text-slate-800 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-white/5 border border-black/10 dark:border-white/10 cursor-pointer"
                >
                  <FileDown className="w-3.5 h-3.5" />
                  <span>Export</span>
                </button>

                <button
                  type="button"
                  onClick={handleBatchMarkRead}
                  className="flex items-center gap-1.5 px-3 py-1 bg-white dark:bg-surface rounded-md font-medium text-slate-800 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-white/5 border border-black/10 dark:border-white/10 cursor-pointer"
                >
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  <span>Mark read</span>
                </button>

                <button
                  type="button"
                  onClick={handleBatchMarkUnread}
                  className="flex items-center gap-1.5 px-3 py-1 bg-white dark:bg-surface rounded-md font-medium text-slate-800 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-white/5 border border-black/10 dark:border-white/10 cursor-pointer"
                >
                  <Circle className="w-3.5 h-3.5" />
                  <span>Mark unread</span>
                </button>

                <button
                  type="button"
                  onClick={handleBatchDelete}
                  className="flex items-center gap-1.5 px-3 py-1 rounded-md font-medium text-rose-600 dark:text-rose-400 border border-rose-500/30 hover:bg-rose-500/10 cursor-pointer transition-colors"
                  title="Delete selected links (you can undo)"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>Delete</span>
                </button>

                <button
                  type="button"
                  onClick={() => setSelectedIds([])}
                  className="px-2 py-1 text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 transition-colors cursor-pointer"
                >
                  Done
                </button>
              </div>
            </div>
          )}

          {/* Scrollable Main Content */}
          <div ref={mainScrollRef} className="flex-1 overflow-y-auto p-3.5 sm:p-8">
            {loading ? (
              <div className="p-16 text-center space-y-3">
                <div className="w-8 h-8 border-2 border-accent border-t-transparent rounded-full animate-spin mx-auto" />
                <div className="text-xs text-slate-500 dark:text-slate-400">
                  Loading OmniLink Repository...
                </div>
              </div>
            ) : filteredLinks.length === 0 && currentView !== 'cluster' ? (
              <div
                className="p-8 sm:p-12 text-center border border-black/10 dark:border-white/10 rounded-2xl space-y-5 max-w-lg mx-auto shadow-sm mt-4 sm:mt-8 animate-card-entrance"
                style={{ backgroundColor: 'var(--card-bg)' }}
              >
                <div className="w-14 h-14 rounded-2xl bg-accent/10 flex items-center justify-center mx-auto text-accent">
                  <Search className="w-6 h-6" />
                </div>
                <div className="space-y-1.5">
                  <h3 className="font-semibold text-xl text-slate-900 dark:text-slate-100">
                    {libraryFiltered
                      ? 'No Matching Links'
                      : 'Your Repository is Ready'}
                  </h3>
                  <p className="text-xs text-slate-500 dark:text-slate-400 max-w-sm mx-auto leading-relaxed">
                    {libraryFiltered
                      ? 'No links match your active filters or query. Try resetting filters or adjusting terms.'
                      : 'Extract web articles, GitHub repositories, Reddit threads, or YouTube videos with Gemini AI.'}
                  </p>
                </div>

                <div className="flex items-center justify-center gap-3 pt-2">
                  {libraryFiltered ? (
                    <button
                      onClick={() => handleFilterChange(defaultLibraryFilters)}
                      className="px-4 py-2 bg-black/5 dark:bg-white/10 hover:bg-black/10 dark:hover:bg-white/15 rounded-xl text-xs font-semibold text-slate-800 dark:text-slate-200 transition-colors"
                    >
                      Clear filters
                    </button>
                  ) : (
                    <>
                      <button
                        onClick={() => {
                          setPrefillData({});
                          setAddModalOpen(true);
                        }}
                        className="flex items-center gap-1.5 px-4 py-2 bg-accent hover:bg-accent-hover text-on-accent text-xs font-semibold rounded-xl shadow-xs transition-all active:scale-95"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        <span>Add link</span>
                      </button>
                      <button
                        onClick={() => {
                          setPrefillData({
                            url: 'https://github.com/google/gemini-api',
                            title: 'Google Gemini API Official Repository',
                            notes: 'Official SDKs and examples for Gemini multimodal models',
                          });
                          setAddModalOpen(true);
                        }}
                        className="px-3 py-2 bg-black/5 dark:bg-white/5 hover:bg-black/10 dark:hover:bg-white/10 border border-black/5 dark:border-white/5 rounded-xl text-xs text-slate-700 dark:text-slate-300 transition-colors"
                      >
                        + Sample GitHub Repo
                      </button>
                    </>
                  )}
                </div>
              </div>
            ) : (
              <>
                {/* View 1: 3-Column Card Grid */}
                {currentView === 'grid' && (
                  <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3 sm:gap-4">
                    {filteredLinks.map((link) => (
                      <LinkCard
                        key={link.id}
                        link={link}
                        isSelected={selectedIds.includes(link.id)}
                        onToggleSelect={(id) =>
                          setSelectedIds((prev) =>
                            prev.includes(id) ? prev.filter((i) => i !== id) : [...prev, id]
                          )
                        }
                        selectionMode={selectedIds.length > 0}
                        onSelect={handleOpenDetail}
                        onToggleFavorite={handleToggleFavorite}
                        onToggleArchive={handleToggleArchive}
                        onDelete={handleDelete}
                        onReExtractAI={handleReExtractAI}
                        onExportMarkdown={(link) => {
                          setExportSingleLink(link);
                          setExportModalOpen(true);
                        }}
                      />
                    ))}
                  </div>
                )}

                {/* View 2: High Density List Table */}
                {currentView === 'list' && (
                  <LinkListView
                    links={filteredLinks}
                    selectedIds={selectedIds}
                    onToggleSelectId={(id) =>
                      setSelectedIds((prev) =>
                        prev.includes(id) ? prev.filter((i) => i !== id) : [...prev, id]
                      )
                    }
                    onSelectAll={() => setSelectedIds(filteredLinks.map((l) => l.id))}
                    onClearSelection={() => setSelectedIds([])}
                    onOpenDetail={handleOpenDetail}
                    onToggleFavorite={handleToggleFavorite}
                    onToggleArchive={handleToggleArchive}
                    onDelete={handleDelete}
                  />
                )}

                {/* View 3: Kanban Triaging Lanes */}
                {currentView === 'kanban' && (
                  <React.Suspense
                    fallback={
                      <div className="p-12 text-center text-xs text-slate-400">
                        Loading Kanban Lanes...
                      </div>
                    }
                  >
                    <KanbanView
                      links={filteredLinks}
                      selectedIds={selectedIds}
                      onToggleSelectId={(id) =>
                        setSelectedIds((prev) =>
                          prev.includes(id) ? prev.filter((i) => i !== id) : [...prev, id]
                        )
                      }
                      onOpenDetail={handleOpenDetail}
                      onUpdateStatus={handleUpdateStatus}
                      onToggleFavorite={handleToggleFavorite}
                    />
                  </React.Suspense>
                )}

                {/* View 4: Vector AI Spatial Cluster Map */}
                {currentView === 'cluster' && (
                  <React.Suspense
                    fallback={
                      <div className="p-12 text-center text-xs text-slate-400">
                        Loading Vector Knowledge Space...
                      </div>
                    }
                  >
                    <ClusterView
                      links={links}
                      clusters={clusters}
                      onClustersUpdated={setClusters}
                      onOpenDetail={handleOpenDetail}
                    />
                  </React.Suspense>
                )}
              </>
            )}
          </div>
          </>
        )}
      </div>

      {/* Lazy Loaded Modals */}
      <AddLinkModal
        isOpen={addModalOpen}
        onClose={() => setAddModalOpen(false)}
        onLinkAdded={handleLinkAdded}
        onLinkUpdated={handleLinkUpdated}
        onOpenDetail={handleOpenDetail}
        existingLinks={links}
        initialUrl={prefillData.url}
        initialTitle={prefillData.title}
        initialNotes={prefillData.notes}
      />

      <React.Suspense fallback={null}>
        {askRepoModalOpen && (
          <AskRepoModal
            isOpen={askRepoModalOpen}
            onClose={() => setAskRepoModalOpen(false)}
            links={links}
            onOpenLinkDetail={(link) => {
              setAskRepoModalOpen(false);
              handleOpenDetail(link);
            }}
            onOpenModelOrchestrator={() => openSettings('ai-models')}
          />
        )}

        {exportModalOpen && (
          <ExportModal
            isOpen={exportModalOpen}
            onClose={() => {
              setExportModalOpen(false);
              setExportSingleLink(null);
            }}
            allLinks={links}
            filteredLinks={filteredLinks}
            selectedIds={selectedIds}
            initialSelectedLink={exportSingleLink}
            onToast={addToast}
          />
        )}

        {shortcutsModalOpen && (
          <KeyboardShortcutsModal
            isOpen={shortcutsModalOpen}
            onClose={() => setShortcutsModalOpen(false)}
            onSelectView={handleViewChange}
            onOpenAddModal={() => {
              setPrefillData({});
              setAddModalOpen(true);
            }}
            onOpenAskRepo={() => setAskRepoModalOpen(true)}
            onOpenExtension={() => openSettings('extension')}
            onOpenMobileShare={() => openSettings('mobile')}
            onOpenBackup={() => openSettings('backup')}
            onOpenExportMarkdown={() => openSettings('export')}
            onOpenRssFeeds={() => setRssModalOpen(true)}
            onOpenModelOrchestrator={() => openSettings('ai-models')}
            onOpenAnalytics={() => setAnalyticsModalOpen(true)}
            onToggleTheme={() => {
              setDarkMode((prev) => !prev);
            }}
            onFocusSearch={() => {
              const el = document.getElementById('navbar-search-input') as HTMLInputElement;
              el?.focus();
            }}
            onFilterStatus={(status, onlyFav, archived) => {
              handleLibraryNavigation({
                readStatus: status,
                onlyFavorites: onlyFav ?? false,
                includeArchived: archived ?? false,
              });
            }}
          />
        )}

        {rssModalOpen && (
          <RssFeedsModal
            isOpen={rssModalOpen}
            onClose={() => setRssModalOpen(false)}
            onFeedsUpdated={(update) => {
              const removedFeedId = update?.removedFeedId;
              if (removedFeedId) {
                setFilters((previous) => previous.feedId === removedFeedId
                  ? { ...previous, ...clearFeedFilter }
                  : previous);
              }
              void loadRssFeeds();
              if (update?.refreshLinks) void loadData(true, true);
            }}
            onToast={addToast}
            onFilterByFeed={(feedId, feedTitle) => {
              setFilters((f) => ({
                ...f,
                ...defaultLibraryFilters,
                feedId,
                readStatus: 'unread',
              }));
              setSelectedFeedTitle(feedTitle);
              setSelectedIds([]);
              if (currentView === 'cluster') handleViewChange('grid');
              savedLibraryScroll.current = 0;
              if (mainScrollRef.current) mainScrollRef.current.scrollTop = 0;
              if (route.name !== 'home') navigate('/');
            }}
          />
        )}

        {analyticsModalOpen && (
          <AnalyticsModal
            isOpen={analyticsModalOpen}
            onClose={() => setAnalyticsModalOpen(false)}
            stats={stats}
            links={links}
            onFilterByPlatform={(platform) => handleLibraryNavigation({ platform })}
            onFilterByCategory={(category) => handleLibraryNavigation({ category })}
            onFilterByTag={(tag) => handleLibraryNavigation({ tag })}
            onFilterByStatus={(status) => handleLibraryNavigation({ readStatus: status })}
          />
        )}
      </React.Suspense>

      {/* Micro-Interaction Toast Dispatcher */}
      <ToastContainer toasts={toasts} onDismiss={removeToast} />
    </div>
  );
}
