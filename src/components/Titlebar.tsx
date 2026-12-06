import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { invoke } from "@tauri-apps/api/core";
import { UpdateBadge } from "@stillmvd/tauri-ship";

import { maximizeLabel } from "../lib/titlebar";
import { Icon } from "./Icon";

export interface TitlebarProps {
  section: "bookmarks" | "games";
  onSelectSection: (next: "bookmarks" | "games") => void;
  bookmarksCount: number;
  gamesCount: number;
  gamesWaiting: number;
  searchActive: boolean;
  onOpenSearch: () => void;
  privateImages: boolean;
  onTogglePrivate: () => void;
  onOpenSettings: () => void;
}

export function Titlebar({
  section,
  onSelectSection,
  bookmarksCount,
  gamesCount,
  gamesWaiting,
  searchActive,
  onOpenSearch,
  privateImages,
  onTogglePrivate,
  onOpenSettings,
}: TitlebarProps) {
  const [maximized, setMaximized] = useState(false);
  const trackRef = useRef<HTMLDivElement>(null);
  const bookmarksTabRef = useRef<HTMLButtonElement>(null);
  const gamesTabRef = useRef<HTMLButtonElement>(null);
  const [pill, setPill] = useState({ left: 0, width: 0, ready: false });
  const [pillAnimated, setPillAnimated] = useState(false);
  const prevSectionRef = useRef(section);
  const [switchSeq, setSwitchSeq] = useState(0);

  useEffect(() => {
    if (prevSectionRef.current !== section) {
      prevSectionRef.current = section;
      setSwitchSeq((n) => n + 1);
    }
  }, [section]);

  useEffect(() => {
    const win = getCurrentWindow();
    let unlisten: (() => void) | undefined;

    win.isMaximized().then(setMaximized);
    win.onResized(() => {
      void win.isMaximized().then(setMaximized);
    }).then((fn) => {
      unlisten = fn;
    });

    return () => {
      unlisten?.();
    };
  }, []);

  useLayoutEffect(() => {
    const track = trackRef.current;
    const activeTab = section === "games" ? gamesTabRef.current : bookmarksTabRef.current;
    if (!track || !activeTab) return;

    const measure = () => {
      const left = activeTab.offsetLeft;
      const width = activeTab.offsetWidth;
      setPill((prev) =>
        prev.ready && prev.left === left && prev.width === width ? prev : { left, width, ready: true },
      );
    };

    measure();
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
    observer?.observe(track);
    if (bookmarksTabRef.current) observer?.observe(bookmarksTabRef.current);
    if (gamesTabRef.current) observer?.observe(gamesTabRef.current);

    let cancelled = false;
    void document.fonts?.ready.then(() => {
      if (!cancelled) measure();
    });

    return () => {
      cancelled = true;
      observer?.disconnect();
    };
  }, [section, bookmarksCount, gamesCount, gamesWaiting]);

  useEffect(() => {
    if (!pill.ready || pillAnimated) return;
    const frame = requestAnimationFrame(() => setPillAnimated(true));
    return () => cancelAnimationFrame(frame);
  }, [pill.ready, pillAnimated]);

  const privateLabel = privateImages ? "Показать картинки" : "Размыть картинки";

  return (
    <div className="titlebar" data-tauri-drag-region>
      <div className="titlebar-left" data-tauri-drag-region>
        <span className="titlebar-brand" data-tauri-drag-region>
          <svg className="titlebar-mark" viewBox="0 0 256 256" width="16" height="16" aria-hidden="true">
            <path d="M44 24h168v212l-84-50-84 50z" fill="currentColor" />
          </svg>
          <span className="titlebar-title">Booked</span>
        </span>
      </div>

      <div ref={trackRef} className="titlebar-track" role="navigation" aria-label="Разделы">
        <span
          className={
            "titlebar-pill" +
            (pillAnimated ? " animated" : "") +
            (switchSeq > 0 ? " pulsed" : "")
          }
          aria-hidden="true"
          style={
            pill.ready
              ? { width: `${pill.width}px`, transform: `translateX(${pill.left}px)` }
              : { opacity: 0 }
          }
        >
          {switchSeq > 0 ? <span key={switchSeq} className="titlebar-pill-glow" /> : null}
        </span>
        <button
          ref={bookmarksTabRef}
          type="button"
          className={"titlebar-tab" + (section === "bookmarks" ? " active" : "")}
          aria-current={section === "bookmarks" ? "page" : undefined}
          onClick={() => onSelectSection("bookmarks")}
        >
          <span
            key={section === "bookmarks" && switchSeq > 0 ? `bm-${switchSeq}` : "bm"}
            className={
              "titlebar-tab-icon" +
              (section === "bookmarks" && switchSeq > 0 ? " anim-bookmark" : "")
            }
          >
            <Icon name="bookmark" />
          </span>
          <span>Закладки</span>
          {bookmarksCount > 0 ? <span className="titlebar-cnt">{bookmarksCount}</span> : null}
        </button>
        <button
          ref={gamesTabRef}
          type="button"
          className={"titlebar-tab" + (section === "games" ? " active" : "")}
          aria-current={section === "games" ? "page" : undefined}
          onClick={() => onSelectSection("games")}
        >
          <span
            key={section === "games" && switchSeq > 0 ? `gp-${switchSeq}` : "gp"}
            className={
              "titlebar-tab-icon" +
              (section === "games" && switchSeq > 0 ? " anim-gamepad" : "")
            }
          >
            <Icon name="gamepad" />
          </span>
          <span>Игры</span>
          {gamesCount > 0 ? <span className="titlebar-cnt">{gamesCount}</span> : null}
          {gamesWaiting > 0 ? <span className="titlebar-wait-dot" aria-hidden="true" /> : null}
        </button>
      </div>

      <div className="titlebar-right" data-tauri-drag-region>
        <span className="titlebar-ship">
          <UpdateBadge lang="ru" />
        </span>

        <div className="titlebar-utils">
          <button
            type="button"
            className="titlebar-util"
            aria-label="Поиск (Ctrl+F)"
            title="Поиск (Ctrl+F)"
            aria-pressed={searchActive}
            onClick={onOpenSearch}
          >
            <Icon name="search" />
          </button>
          <button
            type="button"
            className="titlebar-util"
            aria-label={privateLabel}
            title={privateLabel}
            aria-pressed={privateImages}
            onClick={onTogglePrivate}
          >
            <Icon name={privateImages ? "eye-off" : "eye"} />
          </button>
          <button
            type="button"
            className="titlebar-util titlebar-settings"
            aria-label="Настройки"
            title="Настройки"
            onClick={onOpenSettings}
          >
            <Icon name="settings" />
          </button>
        </div>

        <div className="titlebar-window-controls">
          <button
            type="button"
            className="titlebar-button"
            aria-label="Свернуть"
            onClick={() => {
              void getCurrentWindow().minimize();
            }}
          >
            <svg viewBox="0 0 16 16" width="16" height="16" stroke="currentColor" fill="none" strokeWidth="1.2" strokeLinecap="round">
              <path d="M3.5 8h9" />
            </svg>
          </button>
          <button
            type="button"
            className="titlebar-button"
            aria-label={maximizeLabel(maximized)}
            onClick={() => {
              void getCurrentWindow().toggleMaximize();
            }}
          >
            {maximized ? (
              <svg viewBox="0 0 16 16" width="16" height="16" stroke="currentColor" fill="none" strokeWidth="1.2" strokeLinecap="round">
                <rect x="3.5" y="5.5" width="7" height="7" rx="1.5" />
                <path d="M5.5 5.5v-2a1 1 0 0 1 1-1h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-2" />
              </svg>
            ) : (
              <svg viewBox="0 0 16 16" width="16" height="16" stroke="currentColor" fill="none" strokeWidth="1.2" strokeLinecap="round">
                <rect x="3.5" y="3.5" width="9" height="9" rx="1.5" />
              </svg>
            )}
          </button>
          <button
            type="button"
            className="titlebar-button titlebar-button-close"
            aria-label="Закрыть"
            onClick={() => {
              void invoke("hide_to_tray");
            }}
          >
            <svg viewBox="0 0 16 16" width="16" height="16" stroke="currentColor" fill="none" strokeWidth="1.2" strokeLinecap="round">
              <path d="M4.25 4.25l7.5 7.5M11.75 4.25l-7.5 7.5" />
            </svg>
          </button>
        </div>
      </div>
    </div>
  );
}
