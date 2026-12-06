import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from "react";

import {
  VIRTUAL_THRESHOLD,
  applyRowMeasurements,
  buildVirtualRows,
  computeVirtualLayout,
  estimateCardRowHeight,
  findGameRowIndex,
  gridColumns,
  visibleRowRange,
  type GamesBlockLike,
} from "../lib/gamesVirtual";
import type { Game } from "../lib/types";

interface VirtualGamesGridProps {
  blocks: readonly GamesBlockLike<Game>[];
  totalCount: number;
  scrollRef: RefObject<HTMLDivElement | null>;
  isWish: boolean;
  active: boolean;
  pinnedId?: number | null;
  pendingScrollTop?: RefObject<number | null>;
  renderCard: (game: Game) => ReactNode;
}

export function VirtualGamesGrid({
  blocks,
  totalCount,
  scrollRef,
  isWish,
  active,
  pinnedId,
  pendingScrollTop,
  renderCard,
}: VirtualGamesGridProps) {
  const virtual = totalCount > VIRTUAL_THRESHOLD;
  const listRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(1200);
  const widthRef = useRef(width);
  widthRef.current = width;
  const cols = gridColumns(width);

  const measuredRef = useRef(new Map<string, number>());
  const measuredWidthRef = useRef(width);
  const measuredColsRef = useRef(cols);
  const pendingScrollAdjustRef = useRef(0);

  const [measureTick, setMeasureTick] = useState(0);
  const rows = useMemo(() => (virtual ? buildVirtualRows(blocks, cols) : []), [virtual, blocks, cols]);
  const rowsIndex = useMemo(() => {
    const map = new Map<string, number>();
    for (let i = 0; i < rows.length; i++) map.set(rows[i].key, i);
    return map;
  }, [rows]);
  const defaultCardHeight = estimateCardRowHeight(width, cols, isWish);
  const layout = useMemo(
    () => computeVirtualLayout(rows, measuredRef.current, defaultCardHeight),
    [rows, defaultCardHeight, measureTick],
  );

  const [range, setRange] = useState<[number, number]>([0, 0]);
  const activeRef = useRef(active);
  activeRef.current = active;
  const listOffsetTopRef = useRef(0);
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const rowsIndexRef = useRef(rowsIndex);
  rowsIndexRef.current = rowsIndex;
  const defaultCardHeightRef = useRef(defaultCardHeight);
  defaultCardHeightRef.current = defaultCardHeight;

  const syncListOffset = useCallback(() => {
    const scrollEl = scrollRef.current;
    const listEl = listRef.current;
    if (!scrollEl || !listEl) return;
    let top = 0;
    let node: HTMLElement | null = listEl;
    while (node && node !== scrollEl) {
      top += node.offsetTop;
      node = node.offsetParent as HTMLElement | null;
    }
    listOffsetTopRef.current =
      node === scrollEl
        ? top
        : listEl.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top + scrollEl.scrollTop;
  }, [scrollRef]);

  const computeRange = useCallback((): [number, number] => {
    const scrollEl = scrollRef.current;
    if (!scrollEl || layout.offsets.length === 0) return [0, 0];
    const viewTop = scrollEl.scrollTop - listOffsetTopRef.current;
    const viewBottom = viewTop + scrollEl.clientHeight;
    return visibleRowRange(layout.offsets, layout.heights, viewTop, viewBottom);
  }, [scrollRef, layout]);

  const computeRangeRef = useRef(computeRange);
  computeRangeRef.current = computeRange;

  const applyWidth = useCallback((w: number): boolean => {
    if (w <= 0) return false;
    let dirty = false;
    const nextCols = gridColumns(w);
    if (nextCols !== measuredColsRef.current || Math.abs(measuredWidthRef.current - w) > 2) {
      const sameCols = nextCols === measuredColsRef.current;
      measuredRef.current.clear();
      pendingScrollAdjustRef.current = 0;
      measuredWidthRef.current = w;
      measuredColsRef.current = nextCols;
      if (sameCols && listRef.current) {
        for (const child of listRef.current.children) {
          if (
            child instanceof HTMLElement &&
            child.dataset.vrowKey &&
            child.firstElementChild?.classList.contains("games-vrow-grid")
          ) {
            const h = child.getBoundingClientRect().height;
            if (h > 0) measuredRef.current.set(child.dataset.vrowKey, h);
          }
        }
      }
      setMeasureTick((t) => t + 1);
      dirty = true;
    }
    if (Math.abs(widthRef.current - w) > 0.5) {
      setWidth(w);
      dirty = true;
    }
    return dirty;
  }, []);

  useLayoutEffect(() => {
    if (!virtual || !active) return;
    const el = listRef.current;
    if (!el) return;
    const scrollEl = scrollRef.current;
    applyWidth(el.clientWidth);
    syncListOffset();
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver((entries) => {
      if (!activeRef.current) return;
      for (const entry of entries) {
        if (entry.target === el) {
          applyWidth(el.clientWidth);
          syncListOffset();
        } else if (entry.target === scrollEl) {
          syncListOffset();
          const next = computeRangeRef.current();
          setRange((cur) => (cur[0] === next[0] && cur[1] === next[1] ? cur : next));
        }
      }
    });
    observer.observe(el);
    if (scrollEl) observer.observe(scrollEl);
    return () => observer.disconnect();
  }, [virtual, active, scrollRef, applyWidth, syncListOffset]);

  useLayoutEffect(() => {
    if (!active) return;
    const scrollEl = scrollRef.current;
    if (!scrollEl) return;
    if (!virtual) {
      if (pendingScrollTop && pendingScrollTop.current !== null) {
        scrollEl.scrollTop = pendingScrollTop.current;
        pendingScrollTop.current = null;
      }
      return;
    }
    const el = listRef.current;
    if (!el) return;
    const clientW = el.clientWidth;
    if (clientW <= 0) return;
    if (applyWidth(clientW)) return;
    syncListOffset();
    if (pendingScrollTop && pendingScrollTop.current !== null) {
      scrollEl.scrollTop = pendingScrollTop.current;
      pendingScrollTop.current = null;
    }
    const next = computeRange();
    setRange((cur) => (cur[0] === next[0] && cur[1] === next[1] ? cur : next));
  }, [virtual, active, width, applyWidth, syncListOffset, computeRange, scrollRef, pendingScrollTop]);

  useEffect(() => {
    if (!virtual || !active) return;
    const scrollEl = scrollRef.current;
    if (!scrollEl) return;
    let raf = 0;
    const onScroll = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        if (!activeRef.current) return;
        syncListOffset();
        const next = computeRangeRef.current();
        setRange((cur) => (cur[0] === next[0] && cur[1] === next[1] ? cur : next));
      });
    };
    scrollEl.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      scrollEl.removeEventListener("scroll", onScroll);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [virtual, active, scrollRef, syncListOffset]);

  const rowObserverRef = useRef<ResizeObserver | null>(null);
  const observedRowsRef = useRef(new Set<Element>());

  useLayoutEffect(() => {
    if (typeof ResizeObserver !== "function") return;
    let raf = 0;
    const observer = new ResizeObserver((entries) => {
      if (!activeRef.current) return;
      const scrollEl = scrollRef.current;
      const batch: { key: string; height: number }[] = [];
      for (const entry of entries) {
        const el = entry.target as HTMLElement;
        const key = el.dataset.vrowKey;
        if (!key) continue;
        const height = entry.borderBoxSize?.[0]?.blockSize ?? el.getBoundingClientRect().height;
        batch.push({ key, height });
      }
      const viewTop = scrollEl ? scrollEl.scrollTop - listOffsetTopRef.current : 0;
      const { changed, scrollAdjust } = applyRowMeasurements(
        measuredRef.current,
        batch,
        rowsIndexRef.current,
        layoutRef.current.offsets,
        defaultCardHeightRef.current,
        viewTop,
      );
      if (scrollAdjust !== 0 && scrollEl) {
        pendingScrollAdjustRef.current += scrollAdjust;
      }
      if (changed && !raf) {
        raf = requestAnimationFrame(() => {
          raf = 0;
          if (!activeRef.current) {
            pendingScrollAdjustRef.current = 0;
            return;
          }
          const adjust = pendingScrollAdjustRef.current;
          pendingScrollAdjustRef.current = 0;
          const currentScrollEl = scrollRef.current;
          if (Math.abs(adjust) > 0.5 && currentScrollEl && currentScrollEl.scrollTop > 0) {
            currentScrollEl.scrollTop = Math.max(0, currentScrollEl.scrollTop + adjust);
          }
          setMeasureTick((t) => t + 1);
        });
      }
    });
    rowObserverRef.current = observer;
    return () => {
      observer.disconnect();
      observedRowsRef.current.clear();
      rowObserverRef.current = null;
      if (raf) cancelAnimationFrame(raf);
    };
  }, [scrollRef]);

  const safeStart = Math.min(range[0], rows.length);
  const safeEnd = Math.min(Math.max(safeStart, range[1]), rows.length);
  const pinnedIdx = virtual && pinnedId != null ? findGameRowIndex(rows, pinnedId) : -1;

  useLayoutEffect(() => {
    const observer = rowObserverRef.current;
    if (!observer) return;
    const observed = observedRowsRef.current;
    if (!virtual || !active || !listRef.current) {
      for (const el of observed) observer.unobserve(el);
      observed.clear();
      return;
    }
    const current = new Set<Element>();
    for (const child of listRef.current.children) {
      if (
        child instanceof HTMLElement &&
        child.dataset.vrowKey &&
        child.firstElementChild?.classList.contains("games-vrow-grid")
      ) {
        current.add(child);
        if (!observed.has(child)) {
          observer.observe(child);
          observed.add(child);
        }
      }
    }
    for (const el of observed) {
      if (!current.has(el)) {
        observer.unobserve(el);
        observed.delete(el);
      }
    }
  }, [virtual, active, rows, safeStart, safeEnd, pinnedIdx]);

  if (!virtual) {
    return (
      <>
        {blocks.map((block) => (
          <section key={block.key} className="games-block" aria-label={block.label || undefined}>
            {block.label ? (
              <h2 className="band-head games-block-head">
                <span>{block.label}</span>
                <span className="band-head-count">{block.items.length}</span>
              </h2>
            ) : null}
            <div className="games-grid">{block.items.map(renderCard)}</div>
          </section>
        ))}
      </>
    );
  }

  const visibleIndices: number[] = [];
  if (pinnedIdx >= 0 && pinnedIdx < safeStart) visibleIndices.push(pinnedIdx);
  for (let i = safeStart; i < safeEnd; i++) visibleIndices.push(i);
  if (pinnedIdx >= safeEnd && pinnedIdx < rows.length) visibleIndices.push(pinnedIdx);

  return (
    <div ref={listRef} className="games-vlist" style={{ height: `${layout.totalHeight}px` }}>
      {visibleIndices.map((i) => {
        const row = rows[i];
        return (
          <div
            key={row.key}
            className="games-vrow"
            data-vrow-key={row.key}
            style={{ top: `${layout.offsets[i]}px` }}
          >
            {row.kind === "head" ? (
              <h2 className="band-head games-block-head">
                <span>{row.label}</span>
                <span className="band-head-count">{row.count}</span>
              </h2>
            ) : (
              <div className="games-grid games-vrow-grid" style={{ "--vcols": cols } as CSSProperties}>
                {row.items.map(renderCard)}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
