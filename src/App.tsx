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
import type { RestoreLibrary } from './services/restore';
import { Navbar } from './components/Navbar';
import { FilterBar } from './components/FilterBar';
import { LinkGrid } from './components/LinkGrid';
import { LinkListView } from './components/LinkListView';
import { AddLinkModal } from './components/AddLinkModal';
import { ToastContainer, ToastMessage } from './components/Toast';
import { ApiAuthenticationError, ApiHttpError, ApiService, attachReader, isLocalDraft } from './services/api';
import { useRoute } from './hooks/useRoute';
import { rememberLibraryScroll, restoreLibraryScroll, type LibraryScroll } from './utils/libraryScroll';
import { clearFeedFilter, defaultLibraryFilters, hasLibraryFilters, matchesLinkFilters, visibleSelection } from './utils/libraryFilters';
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
  const [selection, setSelectedIds] = useState<string[]>([]);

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
  const savedLibraryScroll = useRef<LibraryScroll>({ top: 0 });
  const [rssFeeds, setRssFeeds] = useState<RssFeed[]>([]);
  const rssRequestRef = useRef(0);

  const handleLibraryNavigation = useCallback((updates: Partial<FilterState>) => {
    setCurrentView((view) => view === 'cluster' ? 'grid' : view);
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
      setSelectedIds([]);
      setFilters((previous) => ({ ...previous, ...defaultLibraryFilters }));
    }
    if (route.name !== 'home') navigate('/');
  }, [navigate, route.name]);

  // A mobile drawer must stop blocking keyboard navigation after a resize.
  useEffect(() => {
    if (!mobileSidebarOpen) return;
    const desktop = window.matchMedia('(min-width: 48rem)');
    const close = () => setMobileSidebarOpen(false);
    desktop.addEventListener('change', close);
    document.querySelector<HTMLElement>('#main-sidebar button')?.focus();
    return () => desktop.removeEventListener('change', close);
  }, [mobileSidebarOpen]);

  // Pre-fill state for Add Link Modal (e.g. from URL params or Mobile Share)
  const [prefillData, setPrefillData] = useState<{ url?: string; title?: string; notes?: string }>({});

  // Filter & Sort Pipeline
  const filteredLinks = useMemo(() => {
    const q = filters.searchQuery.trim().toLowerCase();
    return links
      .filter((link) => {
        if (!matchesLinkFilters(link, filters)) return false;

        // Search Query (covers title, URL, author, notes, tags, tldr, takeaways, code)
        if (q) {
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
  const selectedIds = useMemo(() => visibleSelection(selection, filteredLinks), [selection, filteredLinks]);
  const selectedIdSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  useLayoutEffect(() => {
    if (selection !== selectedIds) setSelectedIds(selectedIds);
  }, [selection, selectedIds]);

  // Global Keyboard Shortcuts Dispatcher
  useEffect(() => {
    let lastKey = '';
    let lastKeyTime = 0;

    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || addModalOpen) return;
      if (mobileSidebarOpen) {
        if (e.key === 'Escape') {
          setMobileSidebarOpen(false);
          requestAnimationFrame(() => document.querySelector<HTMLElement>('[aria-controls="main-sidebar"]')?.focus());
        }
        return;
      }
      const isInput =
        document.activeElement?.tagName === 'SELECT' ||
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
        if (askRepoModalOpen) {
          setAskRepoModalOpen(false);
          return;
        }
        if (document.querySelector('[role="menu"], [role="dialog"], dialog[open]')) return;
        if (route.name === 'home' && selectedIds.length && !isInput) {
          setSelectedIds([]);
          return;
        }
        // Leave the article or Settings page last, and never while typing (unsaved notes).
        if (route.name !== 'home' && !isInput) {
          goBack();
          return;
        }
      }

      if (isInput || analyticsModalOpen || shortcutsModalOpen || rssModalOpen || exportModalOpen ||
          askRepoModalOpen || document.querySelector('[role="menu"], [role="dialog"], dialog[open]')) return;

      const command = e.metaKey || e.ctrlKey;
      if ((e.key === '/' && !command && !e.altKey) || (command && e.key.toLowerCase() === 'k')) {
        e.preventDefault();
        document.getElementById('navbar-search-input')?.focus();
        return;
      }
      if (command && e.key.toLowerCase() === 'j') {
        e.preventDefault();
        setAskRepoModalOpen(true);
        return;
      }
      if (!command && !e.altKey && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        setPrefillData({});
        setAddModalOpen(true);
        return;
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
        if (route.name === 'home' && currentView === 'list') {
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
      if ((e.metaKey || e.ctrlKey) && ((e.shiftKey && e.key.toLowerCase() === 'a') || (!e.shiftKey && e.key.toLowerCase() === 'a' && route.name === 'home' && currentView !== 'list'))) {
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
    mobileSidebarOpen,
    handleLibraryNavigation,
    handleViewChange,
    filteredLinks,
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

  const handleRestore: RestoreLibrary = async (restored, generation, progress) => {
    ApiService.assertWorkspace(generation);
    const result = await ApiService.importLinksWithResult(restored, 'merge', progress);
    ApiService.assertWorkspace(generation);
    const refreshed = await loadData(true);
    ApiService.assertWorkspace(generation);
    const message = `Restore complete. ${result.count} added, ${result.skipped} skipped, ${result.total} total.`;
    // Settings shows the result inline unless the user navigated away during commit.
    if (progress.signal.aborted) addToast(
      refreshed ? 'success' : 'info',
      refreshed ? message : `${message} The links could not refresh. Reload to see the restored links.`,
    );
    return { message, refreshed };
  };

  const handleFilterChange = (updates: Partial<FilterState>) => {
    if (currentView === 'cluster') setCurrentView('grid');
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

  const unavailable = !links.length && (syncStatus === 'offline' || syncStatus === 'error');
  const libraryFiltered = hasLibraryFilters(filters);

  // Event Handlers for Link Management
  const refreshStats = (generation: number) => {
    void ApiService.fetchStats().then((fetchedStats) => {
      if (generation === ApiService.getWorkspaceGeneration()) setStats(fetchedStats);
    }).catch(() => {});
  };

  const handleLinkAdded = (newLink: LinkItem) => {
    setLinks((prev) => prev.some((item) => item.id === newLink.id) ? prev : [newLink, ...prev]);
    if (isLocalDraft(newLink)) {
      setSyncStatus('offline');
      addToast('info', 'Saved on this device. Save again when connected to sync.');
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

  const handleReaderLoaded = useCallback((source: LinkItem, confirmed: LinkItem) => {
    const attach = (item: LinkItem) => attachReader(item, source, confirmed);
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
      if (!isLocalDraft(link)) {
        const saved = await ApiService.reExtractBookmark(link);
        if (generation !== ApiService.getWorkspaceGeneration()) return;
        handleLinkUpdated(saved);
        setSyncStatus('synced');
        addToast('ai', 'Summary and tags updated');
        return;
      }
      const extraction = await ApiService.extractAI(link.url, link.title, link.notes);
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
      setSyncStatus('offline');
      addToast('ai', 'Summary and tags saved on this device.');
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
    const batchIds = links.filter((link) => selectedIdSet.has(link.id)).map((link) => link.id);
    if (batchIds.length === 0) return;
    const generation = ApiService.getWorkspaceGeneration();
    const label = `${batchIds.length} ${batchIds.length === 1 ? 'link' : 'links'}`;
    setSelectedIds([]);

    let started = false;
    const batchTimer = setTimeout(async () => {
      started = true;
      if (generation !== ApiService.getWorkspaceGeneration()) return;
      if (!await runBatchAction(batchIds, 'delete')) return;
      setLinks((prev) => prev.filter((link) => !selectedIdSet.has(link.id)));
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
      prev.map((l) => (selectedIdSet.has(l.id) ? { ...l, readStatus: 'read' } : l))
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
      prev.map((l) => (selectedIdSet.has(l.id) ? { ...l, readStatus: 'unread' } : l))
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
      prev.map((l) => (selectedIdSet.has(l.id) ? { ...l, category: newCategory } : l))
    );
    addToast('success', `Moved ${batchIds.length} ${batchIds.length === 1 ? 'link' : 'links'} to ${newCategory}`);
    setSelectedIds([]);
    ApiService.fetchStats().then(setStats).catch(() => {});
  };

  const handleOpenDetail = (link: LinkItem) => {
    const pane = mainScrollRef.current;
    if (route.name === 'home' && pane) {
      savedLibraryScroll.current = rememberLibraryScroll(pane);
    }
    setSelectedLink(link);
    navigate(linkPath(link.id));
  };

  // Prefer the live copy in `links` so edits made elsewhere show on the page.
  const pageLink =
    route.name === 'link'
      ? links.find((l) => l.id === route.id) ?? (selectedLink?.id === route.id ? selectedLink : null)
      : null;

  useLayoutEffect(() => {
    const pane = mainScrollRef.current;
    if (route.name === 'home' && pane) return restoreLibraryScroll(pane, savedLibraryScroll.current);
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
      className="flex h-dvh w-full overflow-hidden font-sans transition-colors duration-150"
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
      <div inert={mobileSidebarOpen} className="flex-1 flex flex-col min-w-0 overflow-hidden">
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
          onToggleMobileSidebar={() => setMobileSidebarOpen(true)}
          sidebarOpen={mobileSidebarOpen}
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
          {currentView === 'cluster' ? (
            <button className="self-start mx-4 sm:mx-8 mt-4 py-1 text-sm text-accent hover:underline" onClick={() => handleViewChange('grid')}>
              ← Back to all links
            </button>
          ) : (
            <FilterBar
              currentView={currentView}
              onViewChange={handleViewChange}
              filters={filters}
              onFilterChange={handleFilterChange}
              feedTitle={rssFeeds.find((feed) => feed.id === filters.feedId)?.title ?? selectedFeedTitle}
              availableCategories={availableCategories}
              availableTags={availableTags}
              activeCount={filteredLinks.length}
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
          <div ref={mainScrollRef} className="flex-1 overflow-y-auto px-3 py-1 pb-5 sm:px-6 xl:px-8">
            {loading ? (
              <div className="p-16 text-center space-y-3">
                <div className="w-8 h-8 border-2 border-accent border-t-transparent rounded-full animate-spin mx-auto" />
                <div className="text-xs text-slate-500 dark:text-slate-400">
                  Loading your links…
                </div>
              </div>
            ) : filteredLinks.length === 0 && currentView !== 'cluster' ? (
              <section className="mx-auto max-w-md px-4 py-12 sm:py-20 text-center">
                {libraryFiltered && !unavailable
                  ? <Search className="mx-auto size-6 text-accent" />
                  : <Bookmark className="mx-auto size-6 text-accent" />}
                <h2 className="mt-4 text-xl font-semibold">
                  {unavailable ? 'Couldn’t load your links' : libraryFiltered ? 'No matching links' : 'Save a link for later'}
                </h2>
                <p className="mt-2 text-sm text-[var(--ink-muted)] leading-relaxed">
                  {unavailable ? 'Check your connection and try again.'
                    : libraryFiltered ? 'Try a different search or clear your filters to see all links.'
                    : 'Paste a URL to start your reading list, or restore links from an OmniLink backup.'}
                </p>
                <div className="mt-5 flex flex-wrap justify-center gap-3 text-sm font-medium">
                  {unavailable ? (
                    <button className="rounded-lg bg-accent text-on-accent px-4 py-2" onClick={() => void loadData(true)}>Try again</button>
                  ) : libraryFiltered ? (
                    <button className="rounded-lg bg-accent text-on-accent px-4 py-2" onClick={() => handleFilterChange(defaultLibraryFilters)}>Clear filters</button>
                  ) : (
                    <>
                      <button
                        className="flex items-center gap-1.5 rounded-lg bg-accent text-on-accent px-4 py-2"
                        onClick={() => { setPrefillData({}); setAddModalOpen(true); }}
                      >
                        <Plus className="size-4" /> Add link
                      </button>
                      <button className="rounded-lg px-3 py-2 hover:bg-raised-hover" onClick={() => openSettings('backup')}>
                        Restore backup
                      </button>
                    </>
                  )}
                </div>
              </section>
            ) : (
              <>
                {/* View 1: 3-Column Card Grid */}
                {currentView === 'grid' && (
                  <LinkGrid
                    links={filteredLinks}
                    selectedIds={selectedIdSet}
                    onToggleSelect={(id) =>
                      setSelectedIds((prev) =>
                        prev.includes(id) ? prev.filter((i) => i !== id) : [...prev, id]
                      )
                    }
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
      {addModalOpen && <AddLinkModal
        isOpen
        onClose={() => setAddModalOpen(false)}
        onLinkAdded={handleLinkAdded}
        onLinkUpdated={handleLinkUpdated}
        onOpenDetail={handleOpenDetail}
        existingLinks={links}
        initialUrl={prefillData.url}
        initialTitle={prefillData.title}
        initialNotes={prefillData.notes}
      />}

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
              if (currentView === 'cluster') setCurrentView('grid');
              savedLibraryScroll.current = { top: 0 };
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
