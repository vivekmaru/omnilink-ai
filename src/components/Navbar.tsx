import React, { useRef } from 'react';
import { Search, Plus, Menu, X, MessageCircleQuestion } from 'lucide-react';

interface HeaderProps {
  searchQuery: string;
  onSearchChange: (q: string) => void;
  onOpenAddModal: () => void;
  onOpenAskRepo: () => void;
  onToggleMobileSidebar: () => void;
  sidebarOpen: boolean;
}

export const Navbar: React.FC<HeaderProps> = ({
  searchQuery, onSearchChange, onOpenAddModal, onOpenAskRepo, onToggleMobileSidebar, sidebarOpen,
}) => {
  const search = useRef<HTMLInputElement>(null);

  return (
    <header className="flex shrink-0 items-center gap-1 sm:gap-3 p-2 sm:px-6 sm:py-4 xl:px-8 border-b border-[var(--card-border)]">
      <button
        onClick={onToggleMobileSidebar}
        className="md:hidden grid size-10 place-items-center rounded-lg hover:bg-raised-hover shrink-0"
        aria-label="Toggle navigation menu"
        aria-expanded={sidebarOpen}
        aria-controls="main-sidebar"
      >
        <Menu className="size-5" />
      </button>
      <div className="flex flex-1 min-w-0 max-w-xl mr-auto items-center rounded-lg bg-surface border border-[var(--input-border)] focus-within:border-accent focus-within:ring-1 focus-within:ring-accent">
        <Search className="shrink-0 size-4 ml-3 text-[var(--ink-muted)]" />
        <input
          id="navbar-search-input"
          ref={search}
          type="text"
          value={searchQuery}
          onChange={(e) => onSearchChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== 'Escape' || e.nativeEvent.isComposing) return;
            e.stopPropagation();
            if (searchQuery) onSearchChange('');
            else e.currentTarget.blur();
          }}
          placeholder="Search links"
          aria-label="Search links"
          className="flex-1 min-w-0 h-10 px-2 text-base sm:text-sm placeholder:text-[var(--ink-muted)] outline-none"
        />
        {searchQuery ? (
          <button
            onClick={() => { onSearchChange(''); search.current?.focus(); }}
            className="grid place-items-center size-9 text-[var(--ink-muted)] hover:text-ink"
            title="Clear search (Esc)"
          >
            <X className="size-4" />
          </button>
        ) : (
          <kbd className="hidden lg:block text-xs px-2 py-0.5 mr-2 text-[var(--ink-muted)] rounded border border-[var(--input-border)]">/</kbd>
        )}
      </div>
      <button
        id="btn-ask-repo-ai"
        onClick={onOpenAskRepo}
        className="flex items-center justify-center gap-2 h-10 min-w-10 sm:px-3 rounded-lg text-sm font-medium hover:bg-raised-hover"
        title="Ask a question about your links"
        aria-label="Ask AI"
      >
        <MessageCircleQuestion className="size-5 sm:size-4" />
        <span className="hidden sm:inline">Ask AI</span>
      </button>
      <button
        id="btn-add-new-link"
        onClick={onOpenAddModal}
        className="flex items-center justify-center gap-1.5 h-10 min-w-10 min-[380px]:px-3 sm:px-4 rounded-lg text-sm font-semibold bg-accent hover:bg-accent-hover text-on-accent"
        title="Add link (N)"
        aria-label="Add link"
      >
        <Plus className="size-5 sm:size-4" />
        <span className="hidden min-[380px]:inline">Add link</span>
      </button>
    </header>
  );
};
