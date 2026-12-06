import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent, ReactNode } from "react";
import { useDroppable } from "@dnd-kit/core";

import { crumbDropId, SPRING_LOAD_MS, treeDropId } from "../lib/dragIds";
import { DragTargetContext } from "../lib/dragTargetContext";
import type { Rect } from "../lib/menuPosition";
import { pathTo, buildTree, subtreeCount } from "../lib/tree";
import type { TreeNode } from "../lib/tree";
import type { Crumb, FolderNode, TagCount } from "../lib/types";
import { Icon } from "./Icon";
import { TagMark } from "./TagMark";

const VISIBLE_ROOT_LIMIT = 5;

interface BookmarksShelfProps {
  treeNodes: FolderNode[];
  treeTotal: number;
  currentFolderId: number | null;
  crumbs: Crumb[];
  onSelectFolder: (folderId: number | null) => void;
  onFolderMenu: (node: FolderNode, anchor: Rect, triggerId: string) => void;
  searchText: string;
  onClearSearch: () => void;
  onOpenSearch: () => void;
  tagCounts: TagCount[];
  selectedTags: string[];
  onToggleTag: (name: string) => void;
  onClearTags: () => void;
  modeSwitch: ReactNode;
}

function dropClass(
  folderId: number | null,
  isOver: boolean,
  overTreeFolderId: number | null | undefined,
  allowed: boolean,
): string {
  if (!isOver || overTreeFolderId !== folderId) return "";
  return allowed ? " drop-target" : " no-drop";
}

function triggerMenu(
  e: ReactMouseEvent<HTMLButtonElement>,
  node: FolderNode | undefined,
  triggerId: string,
  onFolderMenu: (node: FolderNode, anchor: Rect, triggerId: string) => void,
) {
  if (!node) return;
  e.preventDefault();
  e.stopPropagation();
  const keyboard = e.detail === 0 && e.button !== 2;
  const anchor: Rect = keyboard
    ? e.currentTarget.getBoundingClientRect()
    : { left: e.clientX, top: e.clientY, right: e.clientX, bottom: e.clientY };
  e.currentTarget.focus({ preventScroll: true });
  onFolderMenu(node, anchor, triggerId);
}

interface ShelfTabButtonProps {
  id: string;
  folderId: number | null;
  active: boolean;
  label: string;
  count: number;
  buttonRef: (el: HTMLButtonElement | null) => void;
  onClick: () => void;
  onContextMenu?: (e: ReactMouseEvent<HTMLButtonElement>) => void;
}

function ShelfTabButton({
  id,
  folderId,
  active,
  label,
  count,
  buttonRef,
  onClick,
  onContextMenu,
}: ShelfTabButtonProps) {
  const { setNodeRef, isOver } = useDroppable({ id: treeDropId(folderId) });
  const { overTreeFolderId, allowed } = useContext(DragTargetContext);
  const cls = "shelf-tab" + (active ? " active" : "") + dropClass(folderId, isOver, overTreeFolderId, allowed);

  return (
    <button
      ref={(el) => {
        setNodeRef(el);
        buttonRef(el);
      }}
      id={id}
      type="button"
      className={cls}
      aria-current={active ? "page" : undefined}
      onClick={onClick}
      onContextMenu={onContextMenu}
    >
      <span className="shelf-tab-label">{label}</span>
      <span className="shelf-cnt">{count}</span>
    </button>
  );
}

interface PopMoreRowProps {
  node: TreeNode;
  folderNode: FolderNode | undefined;
  active: boolean;
  onSelect: () => void;
  onFolderMenu: (node: FolderNode, anchor: Rect, triggerId: string) => void;
}

function PopMoreRow({ node, folderNode, active, onSelect, onFolderMenu }: PopMoreRowProps) {
  const domId = `shelf-more-f${node.id}`;
  const { setNodeRef, isOver } = useDroppable({ id: treeDropId(node.id) });
  const { overTreeFolderId, allowed } = useContext(DragTargetContext);
  const cls = "pop-more-row" + (active ? " active" : "") + dropClass(node.id, isOver, overTreeFolderId, allowed);

  return (
    <button
      ref={setNodeRef}
      id={domId}
      type="button"
      className={cls}
      aria-current={active ? "page" : undefined}
      onClick={onSelect}
      onContextMenu={(e) => triggerMenu(e, folderNode, domId, onFolderMenu)}
    >
      <span className="pop-more-name">{node.name}</span>
      <span className="shelf-cnt">{subtreeCount(node)}</span>
    </button>
  );
}

interface CrumbPillProps {
  domId: string;
  folderId: number | null;
  label: string;
  current: boolean;
  onClick: () => void;
  onContextMenu?: (e: ReactMouseEvent<HTMLButtonElement>) => void;
}

function CrumbPill({ domId, folderId, label, current, onClick, onContextMenu }: CrumbPillProps) {
  const { setNodeRef, isOver } = useDroppable({ id: crumbDropId(folderId) });
  const { overTreeFolderId, allowed } = useContext(DragTargetContext);
  const cls = "shelf-crumb" + (current ? " current" : "") + dropClass(folderId, isOver, overTreeFolderId, allowed);

  return (
    <button
      ref={setNodeRef}
      id={domId}
      type="button"
      className={cls}
      aria-current={current ? "page" : undefined}
      onClick={onClick}
      onContextMenu={onContextMenu}
    >
      <span className="shelf-crumb-label">{label}</span>
    </button>
  );
}

export function BookmarksShelf({
  treeNodes,
  treeTotal,
  currentFolderId,
  crumbs,
  onSelectFolder,
  onFolderMenu,
  searchText,
  onClearSearch,
  onOpenSearch,
  tagCounts,
  selectedTags,
  onToggleTag,
  onClearTags,
  modeSwitch,
}: BookmarksShelfProps) {
  const [openPopover, setOpenPopover] = useState<"more" | "tags" | null>(null);
  const moreWrapRef = useRef<HTMLDivElement>(null);
  const tagsWrapRef = useRef<HTMLDivElement>(null);
  const moreBtnRef = useRef<HTMLButtonElement | null>(null);
  const tabsRef = useRef<HTMLDivElement>(null);
  const tabRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [bar, setBar] = useState({ left: 0, width: 0, ready: false });
  const [barAnimated, setBarAnimated] = useState(false);
  const openedByDragRef = useRef(false);
  const { dragging } = useContext(DragTargetContext);

  const byId = useMemo(() => new Map(treeNodes.map((n) => [n.id, n])), [treeNodes]);
  const tree = useMemo(() => buildTree(treeNodes), [treeNodes]);
  const topFolders = useMemo(() => tree.slice(0, VISIBLE_ROOT_LIMIT), [tree]);
  const extraFolders = useMemo(() => tree.slice(VISIBLE_ROOT_LIMIT), [tree]);

  const activeRootId = useMemo(() => {
    if (currentFolderId === null) return null;
    const ancestors = pathTo(treeNodes, currentFolderId);
    return ancestors[0] ?? currentFolderId;
  }, [treeNodes, currentFolderId]);

  const extraActiveFolder = useMemo(
    () => (activeRootId === null ? undefined : extraFolders.find((n) => n.id === activeRootId)),
    [extraFolders, activeRootId],
  );

  const activeTabKey = useMemo(() => {
    if (currentFolderId === null) return "all";
    if (activeRootId !== null && topFolders.some((n) => n.id === activeRootId)) return String(activeRootId);
    if (extraActiveFolder) return "more";
    return null;
  }, [currentFolderId, activeRootId, topFolders, extraActiveFolder]);

  useLayoutEffect(() => {
    const container = tabsRef.current;
    const activeEl = activeTabKey ? tabRefs.current[activeTabKey] : null;
    if (!container || !activeEl) {
      setBar((prev) => (prev.ready ? { ...prev, ready: false } : prev));
      return;
    }

    const measure = () => {
      const left = activeEl.offsetLeft;
      const width = activeEl.offsetWidth;
      setBar((prev) =>
        prev.ready && prev.left === left && prev.width === width ? prev : { left, width, ready: true },
      );
    };

    measure();
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
    observer?.observe(container);
    observer?.observe(activeEl);

    let cancelled = false;
    void document.fonts?.ready.then(() => {
      if (!cancelled) measure();
    });

    return () => {
      cancelled = true;
      observer?.disconnect();
    };
  }, [activeTabKey, treeTotal, topFolders, extraActiveFolder]);

  useEffect(() => {
    if (!bar.ready || barAnimated) return;
    const frame = requestAnimationFrame(() => setBarAnimated(true));
    return () => cancelAnimationFrame(frame);
  }, [bar.ready, barAnimated]);

  useEffect(() => {
    if (openPopover === null) return;

    function onPointerDown(e: PointerEvent) {
      const target = e.target as Node | null;
      if (!target) return;
      if (openPopover === "more" && moreWrapRef.current?.contains(target)) return;
      if (openPopover === "tags" && tagsWrapRef.current?.contains(target)) return;
      setOpenPopover(null);
    }

    function onKeyDown(e: KeyboardEvent) {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setOpenPopover(null);
    }

    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [openPopover]);

  useEffect(() => {
    if (!dragging) {
      if (openedByDragRef.current) {
        openedByDragRef.current = false;
        setOpenPopover(null);
      }
      return;
    }
    if (extraFolders.length === 0 || openPopover === "more") return;

    let timer: number | null = null;
    function clearTimer() {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
    }

    function onPointerMove(e: PointerEvent) {
      const btn = moreBtnRef.current;
      if (!btn) return;
      const r = btn.getBoundingClientRect();
      const inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
      if (inside) {
        if (timer === null) {
          timer = window.setTimeout(() => {
            openedByDragRef.current = true;
            setOpenPopover("more");
          }, SPRING_LOAD_MS);
        }
      } else {
        clearTimer();
      }
    }

    window.addEventListener("pointermove", onPointerMove);
    return () => {
      clearTimer();
      window.removeEventListener("pointermove", onPointerMove);
    };
  }, [dragging, extraFolders.length, openPopover]);

  const visibleTags = useMemo(() => {
    const known = new Set(tagCounts.map((t) => t.name));
    const missing = selectedTags.filter((name) => !known.has(name)).map((name) => ({ name, count: 0 }));
    return [...tagCounts.filter((t) => t.count > 0 || selectedTags.includes(t.name)), ...missing];
  }, [tagCounts, selectedTags]);

  const showTagsButton = tagCounts.length > 0 || selectedTags.length > 0;
  const trimmedSearch = searchText.trim();

  return (
    <div className="bookmarks-shelf">
      <div className="shelf-bar-row">
        <div ref={tabsRef} className="shelf-tabs" role="navigation" aria-label="Папки закладок">
          <ShelfTabButton
            id="shelf-root"
            folderId={null}
            active={currentFolderId === null}
            label="Все"
            count={treeTotal}
            buttonRef={(el) => {
              tabRefs.current.all = el;
            }}
            onClick={() => onSelectFolder(null)}
          />
          {topFolders.map((node) => (
            <ShelfTabButton
              key={node.id}
              id={`shelf-f${node.id}`}
              folderId={node.id}
              active={activeRootId === node.id}
              label={node.name}
              count={subtreeCount(node)}
              buttonRef={(el) => {
                tabRefs.current[String(node.id)] = el;
              }}
              onClick={() => onSelectFolder(node.id)}
              onContextMenu={(e) => triggerMenu(e, byId.get(node.id), `shelf-f${node.id}`, onFolderMenu)}
            />
          ))}
          {extraFolders.length > 0 ? (
            <div ref={moreWrapRef} className="shelf-pop-wrap shelf-more-wrap">
              <button
                ref={(el) => {
                  moreBtnRef.current = el;
                  tabRefs.current.more = el;
                }}
                type="button"
                className={
                  "shelf-tab shelf-more" +
                  (extraActiveFolder ? " active" : "") +
                  (openPopover === "more" ? " open" : "")
                }
                aria-expanded={openPopover === "more"}
                aria-haspopup="menu"
                onClick={() => {
                  openedByDragRef.current = false;
                  setOpenPopover((cur) => (cur === "more" ? null : "more"));
                }}
              >
                <span className="shelf-tab-label">
                  {extraActiveFolder ? extraActiveFolder.name : `Ещё ${extraFolders.length}`}
                </span>
                {extraActiveFolder ? <span className="shelf-cnt">{subtreeCount(extraActiveFolder)}</span> : null}
                <Icon name="chevron-down" className="shelf-more-chev" />
              </button>
              {openPopover === "more" ? (
                <div className="pop-island pop-more" role="menu" aria-label="Остальные папки">
                  <div className="pop-more-list">
                    {extraFolders.map((node) => (
                      <PopMoreRow
                        key={node.id}
                        node={node}
                        folderNode={byId.get(node.id)}
                        active={activeRootId === node.id}
                        onSelect={() => {
                          openedByDragRef.current = false;
                          setOpenPopover(null);
                          onSelectFolder(node.id);
                        }}
                        onFolderMenu={onFolderMenu}
                      />
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}
          <span
            className={barAnimated ? "shelf-bar animated" : "shelf-bar"}
            aria-hidden="true"
            style={
              bar.ready
                ? { width: `${bar.width}px`, transform: `translateX(${bar.left}px)` }
                : { opacity: 0 }
            }
          />
        </div>

        <div className="shelf-right">
          {trimmedSearch !== "" ? (
            <div className="shelf-search-pill">
              <button
                type="button"
                className="shelf-search-open"
                title="Открыть поиск"
                onClick={onOpenSearch}
              >
                <Icon name="search" />
                <span className="shelf-search-text">{trimmedSearch}</span>
              </button>
              <button
                type="button"
                className="shelf-search-clear"
                aria-label="Сбросить поиск"
                title="Сбросить поиск"
                onClick={onClearSearch}
              >
                <Icon name="close" />
              </button>
            </div>
          ) : null}

          {showTagsButton ? (
            <div ref={tagsWrapRef} className="shelf-pop-wrap shelf-tags-wrap">
              <button
                type="button"
                className={
                  "shelf-tags-btn" +
                  (selectedTags.length > 0 ? " active" : "") +
                  (openPopover === "tags" ? " open" : "")
                }
                aria-expanded={openPopover === "tags"}
                aria-haspopup="dialog"
                onClick={() => setOpenPopover((cur) => (cur === "tags" ? null : "tags"))}
              >
                <Icon name="tag" />
                <span>Теги</span>
                {selectedTags.length > 0 ? <span className="shelf-tags-badge">{selectedTags.length}</span> : null}
              </button>
              {openPopover === "tags" ? (
                <div className="pop-island pop-tags" role="dialog" aria-label="Теги">
                  <div className="pop-island-head">
                    <span className="pop-island-title">Теги</span>
                    {selectedTags.length > 0 ? (
                      <button type="button" className="pop-island-reset" onClick={onClearTags}>
                        Сбросить
                      </button>
                    ) : null}
                  </div>
                  <div className="pop-tags-grid">
                    {visibleTags.map((tag) => {
                      const active = selectedTags.includes(tag.name);
                      return (
                        <button
                          key={tag.name}
                          type="button"
                          className={"shelf-tag-chip" + (active ? " active" : "")}
                          aria-pressed={active}
                          onClick={() => onToggleTag(tag.name)}
                        >
                          <TagMark name={tag.name} size="sm" pinned={active} />
                          {active ? (
                            <Icon name="close" className="shelf-tag-x" />
                          ) : (
                            <span className="shelf-tag-cnt">{tag.count}</span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}

          <div className="app-head-view">{modeSwitch}</div>
        </div>
      </div>

      {crumbs.length > 1 ? (
        <nav className="shelf-crumbs" aria-label="Навигация по папкам">
          <CrumbPill
            domId="shelf-crumb-root"
            folderId={null}
            label="Все"
            current={false}
            onClick={() => onSelectFolder(null)}
          />
          {crumbs.map((crumb, i) => (
            <span key={crumb.id} className="shelf-crumb-item">
              <span className="shelf-crumb-sep" aria-hidden="true">
                <Icon name="chevron-right" />
              </span>
              <CrumbPill
                domId={`shelf-crumb-f${crumb.id}`}
                folderId={crumb.id}
                label={crumb.name}
                current={i === crumbs.length - 1}
                onClick={() => onSelectFolder(crumb.id)}
                onContextMenu={(e) =>
                  triggerMenu(e, byId.get(crumb.id), `shelf-crumb-f${crumb.id}`, onFolderMenu)
                }
              />
            </span>
          ))}
        </nav>
      ) : null}
    </div>
  );
}
