import { memo, useLayoutEffect, useMemo, useRef, type ComponentProps } from 'react';
import type { LinkItem } from '../types';
import { LinkCard } from './LinkCard';

const MemoCard = memo(LinkCard);

type CardActions = Required<Omit<ComponentProps<typeof LinkCard>, 'link' | 'isSelected'>>;

interface GridProps extends CardActions {
  links: LinkItem[];
  selectedIds: ReadonlySet<string>;
}

export function LinkGrid(props: GridProps) {
  const { links, selectedIds } = props;
  // Card actions close over the library and route. Forward clicks to the
  // latest committed handlers without invalidating every memoized card.
  const latest = useRef(props);
  useLayoutEffect(() => { latest.current = props; });
  const actions = useMemo<CardActions>(() => ({
    onSelect(link) {
      if (latest.current.selectedIds.size) latest.current.onToggleSelect(link.id);
      else latest.current.onSelect(link);
    },
    onToggleSelect: id => latest.current.onToggleSelect(id),
    onToggleFavorite: (id, favorite) => latest.current.onToggleFavorite(id, favorite),
    onToggleArchive: (id, archived) => latest.current.onToggleArchive(id, archived),
    onDelete: id => latest.current.onDelete(id),
    onReExtractAI: id => latest.current.onReExtractAI(id),
    onExportMarkdown: link => latest.current.onExportMarkdown(link),
  }), []);

  const cards = useMemo(() => links.map(link => (
    <MemoCard key={link.id} link={link} isSelected={selectedIds.has(link.id)} {...actions} />
  )), [links, selectedIds, actions]);

  return (
    <div
      className="bookmark-grid relative grid grid-cols-1 min-[940px]:grid-cols-2 xl:grid-cols-3 gap-3 sm:gap-4"
      data-selecting={selectedIds.size > 0}
    >
      {cards}
    </div>
  );
}
