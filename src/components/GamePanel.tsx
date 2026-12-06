import { useEffect, useMemo, useRef, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";

import {
  gameRefreshCover,
  gameSetCoverPos,
  gameSetImage,
  gameSetNote,
  gameSetTags,
  gameSetTitle,
  gameSetVersion,
  gameUpdates,
  imageImport,
  imageImportBytes,
  imageImportUrl,
  mediaPath,
  setGameStoppedAt,
} from "../lib/api";
import { extractCoverAccent } from "../lib/coverAccent";
import type { Rgb } from "../lib/coverAccent";
import { coverStyle } from "../lib/coverFrame";
import { finishedLabel, playTimeFull } from "../lib/gameFields";
import {
  formatSize,
  isVersionNumber,
  MANUAL_STATUS_GROUPS,
  runLabel,
  showsUpdateMark,
  STATUS_LABELS,
  updateDay,
  updateLabel,
  withV,
} from "../lib/gameFormat";
import { NOTE_LIMIT, withoutGame } from "../lib/gameTags";
import type { TagRow } from "../lib/gameTags";
import type { ImagePick } from "../lib/imageSource";
import type { Game, GameStatus, GameUpdate } from "../lib/types";
import { usePendingImage } from "../lib/usePendingImage";
import { CoverFrame } from "./CoverFrame";
import { SubmitMark } from "./DialogHead";
import { GameTagPicker } from "./GameTagPicker";
import { Icon } from "./Icon";

interface GamePanelProps {
  game: Game;
  catalog: TagRow[];
  busy: boolean;
  running?: boolean;
  runStartedAt?: number;
  pendingImage?: ImagePick;
  onStatus: (status: GameStatus) => void;
  onSave: (url: string | null) => void;
  onOpen: () => void;
  onSkip: () => void;
  onClose: () => void;
  onDownload: () => void;
  onUnpack?: () => void;
  onLaunch?: () => void;
  onOpenFolder?: () => void;
  onPickExe?: () => void;
  onNewVersion?: () => void;
  onDeleteFolder?: () => void;
  onForget?: () => void;
  onWishRemove?: () => void;
  onWishDislike?: () => void;
  onFilterTag?: (name: string) => void;
  onChanged: () => void;
  onError: (err: unknown) => void;
}

const STATUS_DOT: Record<GameStatus, string> = {
  wish: "var(--accent)",
  new: "var(--dim)",
  playing: "#f59e0b",
  finished: "#5fc98a",
  disliked: "#71717a",
};

const RUN_TICK_MS = 15_000;

export function GamePanel({
  game,
  catalog,
  busy,
  running = false,
  runStartedAt,
  pendingImage,
  onStatus,
  onSave,
  onOpen,
  onSkip,
  onClose,
  onDownload,
  onUnpack,
  onLaunch,
  onOpenFolder,
  onPickExe,
  onNewVersion,
  onDeleteFolder,
  onForget,
  onWishRemove,
  onWishDislike,
  onFilterTag,
  onChanged,
  onError,
}: GamePanelProps) {
  const wish = game.status === "wish";
  const [history, setHistory] = useState<GameUpdate[]>([]);
  const [title, setTitle] = useState(game.title);
  const [version, setVersion] = useState(game.versionInstalled ?? "");
  const [stoppedDraft, setStoppedDraft] = useState(game.stoppedAt ?? "");
  const [noteDraft, setNoteDraft] = useState(game.note);
  const savedMine = useMemo(() => game.tags.filter((tag) => !game.forumTags.includes(tag)), [game.tags, game.forumTags]);
  const [tags, setTags] = useState(savedMine);
  const ownCatalog = useMemo(() => withoutGame(catalog, game.tags), [catalog, game.tags]);
  const [working, setWorking] = useState(false);
  const [framing, setFraming] = useState(false);
  const [imageSrc, setImageSrc] = useState<string | null>(null);
  const [accentRgb, setAccentRgb] = useState<Rgb | null>(null);
  const [pos, setPos] = useState({ x: game.imageX, y: game.imageY, zoom: game.imageZoom });
  const [openPop, setOpenPop] = useState<"status" | "more" | null>(null);
  const [urlEditing, setUrlEditing] = useState(false);
  const [urlDraft, setUrlDraft] = useState(game.pageUrl ?? "");
  const [now, setNow] = useState(() => Date.now());

  const skipStopped = useRef(false);
  const skipNote = useRef(false);
  const statusWrapRef = useRef<HTMLDivElement>(null);
  const statusBtnRef = useRef<HTMLButtonElement>(null);
  const moreWrapRef = useRef<HTMLDivElement>(null);
  const moreBtnRef = useRef<HTMLButtonElement>(null);
  const urlInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setTitle(game.title);
  }, [game.id, game.title]);

  useEffect(() => {
    setVersion(game.versionInstalled ?? "");
  }, [game.id, game.versionInstalled]);

  useEffect(() => {
    setStoppedDraft(game.stoppedAt ?? "");
  }, [game.id, game.stoppedAt]);

  useEffect(() => {
    setNoteDraft(game.note);
  }, [game.id, game.note]);

  useEffect(() => {
    setTags(savedMine);
  }, [game.id, savedMine]);

  useEffect(() => {
    setFraming(false);
  }, [game.id, game.image]);

  useEffect(() => {
    setPos({ x: game.imageX, y: game.imageY, zoom: game.imageZoom });
  }, [game.id, game.imageX, game.imageY, game.imageZoom]);

  useEffect(() => {
    setOpenPop(null);
    setUrlEditing(false);
    setUrlDraft(game.pageUrl ?? "");
  }, [game.id, game.pageUrl]);

  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), RUN_TICK_MS);
    return () => window.clearInterval(timer);
  }, [running]);

  useEffect(() => {
    if (!framing) return;
    function leave(e: KeyboardEvent) {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setFraming(false);
      setPos({ x: game.imageX, y: game.imageY, zoom: game.imageZoom });
    }
    window.addEventListener("keydown", leave, true);
    return () => window.removeEventListener("keydown", leave, true);
  }, [framing, game.imageX, game.imageY, game.imageZoom]);

  useEffect(() => {
    if (openPop === null) return;
    const pop = openPop;

    function handlePointerDown(e: PointerEvent) {
      const target = e.target as Node;
      if (pop === "status" && statusWrapRef.current?.contains(target)) return;
      if (pop === "more" && moreWrapRef.current?.contains(target)) return;
      setOpenPop(null);
      setUrlEditing(false);
    }

    function handleKeyDown(e: KeyboardEvent) {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setOpenPop(null);
      setUrlEditing(false);
      requestAnimationFrame(() => (pop === "status" ? statusBtnRef.current : moreBtnRef.current)?.focus());
    }

    document.addEventListener("pointerdown", handlePointerDown, true);
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [openPop]);

  useEffect(() => {
    if (openPop === "more" && urlEditing) {
      requestAnimationFrame(() => urlInputRef.current?.focus());
    }
  }, [openPop, urlEditing]);

  useEffect(() => {
    let alive = true;
    gameUpdates(game.id)
      .then((list) => alive && setHistory(list))
      .catch(() => alive && setHistory([]));
    return () => {
      alive = false;
    };
  }, [game.id, game.versionInstalled]);

  useEffect(() => {
    if (!game.image) {
      setImageSrc(null);
      return;
    }
    let alive = true;
    mediaPath(["images", game.image]).then((full) => {
      if (alive) setImageSrc(convertFileSrc(full));
    });
    return () => {
      alive = false;
    };
  }, [game.image]);

  useEffect(() => {
    if (!imageSrc) {
      setAccentRgb(null);
      return;
    }
    let alive = true;
    extractCoverAccent(imageSrc)
      .then((rgb) => {
        if (alive) setAccentRgb(rgb);
      })
      .catch(() => {
        if (alive) setAccentRgb(null);
      });
    return () => {
      alive = false;
    };
  }, [imageSrc]);

  async function apply(job: () => Promise<unknown>, rollback?: () => void) {
    try {
      await job();
    } catch (err) {
      rollback?.();
      onError(err);
    }
    onChanged();
  }

  async function setCover(file: string | null) {
    if (file === game.image) return;
    await gameSetImage(game.id, file);
    await gameSetCoverPos(game.id, 50, 50, 1);
  }

  async function cover(job: () => Promise<string | null>) {
    setWorking(true);
    await apply(async () => setCover(await job()));
    setWorking(false);
  }

  async function pickCover() {
    const picked = await open({
      multiple: false,
      filters: [{ name: "Изображение", extensions: ["png", "jpg", "jpeg", "gif", "webp", "avif"] }],
    });
    if (!picked || Array.isArray(picked)) return;
    void cover(() => imageImport(picked));
  }

  async function coverFile(file: File) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    void cover(() => imageImportBytes(bytes));
  }

  async function coverUrl(url: string) {
    void cover(() => imageImportUrl(url));
  }

  usePendingImage(pendingImage, coverFile, coverUrl);

  function saveTitle() {
    const next = title.trim();
    if (next === "" || next === game.title) {
      setTitle(game.title);
      return;
    }
    void apply(() => gameSetTitle(game.id, next), () => setTitle(game.title));
  }

  function saveVersion() {
    const next = version.trim() === "" ? null : version.trim();
    if (next === game.versionInstalled) {
      setVersion(game.versionInstalled ?? "");
      return;
    }
    void apply(() => gameSetVersion(game.id, next), () => setVersion(game.versionInstalled ?? ""));
  }

  function saveStopped() {
    if (skipStopped.current) {
      skipStopped.current = false;
      return;
    }
    const next = stoppedDraft.trim();
    const prev = (game.stoppedAt ?? "").trim();
    if (next === prev) {
      setStoppedDraft(game.stoppedAt ?? "");
      return;
    }
    void apply(() => setGameStoppedAt(game.id, next), () => setStoppedDraft(game.stoppedAt ?? ""));
  }

  function saveNote() {
    if (skipNote.current) {
      skipNote.current = false;
      return;
    }
    const next = noteDraft.trim();
    if (next === game.note.trim()) {
      setNoteDraft(game.note);
      return;
    }
    void apply(() => gameSetNote(game.id, next), () => setNoteDraft(game.note));
  }

  function saveTags(next: string[]) {
    setTags(next);
    void apply(() => gameSetTags(game.id, next), () => setTags(savedMine));
  }

  function saveUrl() {
    const next = urlDraft.trim();
    onSave(next === "" ? null : next);
    setUrlEditing(false);
    setOpenPop(null);
  }

  function headKey(e: React.KeyboardEvent<HTMLInputElement>, reset: () => void) {
    if (e.key === "Enter") {
      e.preventDefault();
      e.currentTarget.blur();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      reset();
      const input = e.currentTarget;
      requestAnimationFrame(() => input.blur());
    }
  }

  function runMenuAction(action?: () => void) {
    setOpenPop(null);
    setUrlEditing(false);
    action?.();
  }

  function renderUrlMenu() {
    return (
      <>
        <button
          type="button"
          role="menuitem"
          className="pop-row"
          aria-expanded={urlEditing}
          onClick={() => {
            setUrlDraft(game.pageUrl ?? "");
            setUrlEditing((cur) => !cur);
          }}
        >
          <Icon name="link" />
          <span>Ссылка на страницу…</span>
        </button>
        {urlEditing ? (
          <div className="gscreen-url-box">
            <div className="gscreen-url-row">
              <input
                ref={urlInputRef}
                type="url"
                aria-label="Ссылка на страницу"
                placeholder="https://…"
                disabled={busy}
                value={urlDraft}
                onChange={(e) => setUrlDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    saveUrl();
                  }
                }}
              />
              <button type="button" className="pill-btn primary" disabled={busy} onClick={saveUrl}>
                Сохранить
              </button>
            </div>
            {untracked ? <p className="gscreen-url-note">Отслеживание работает только для F95zone и itch.io</p> : null}
          </div>
        ) : null}
      </>
    );
  }

  const badge = showsUpdateMark(game) ? updateLabel(game.source, game.siteVersion, game.versionInstalled) : "";
  const untracked = game.pageUrl !== null && game.source === null;
  const openable = /^https?:\/\/\S/i.test(game.pageUrl ?? "");
  const canDownload = (game.downloadLinks.length > 0 || openable) && (wish || game.hasUpdate);
  const canUnpack = wish && game.folderPath === null && onUnpack !== undefined;
  const hasUpdateVer = Boolean(game.siteVersion && isVersionNumber(game.siteVersion));
  const hasReleases = Boolean(badge) || history.length > 0;
  const ownedTagsCount = tags.length + game.forumTags.filter((name) => !tags.includes(name)).length;
  const auraStyle = accentRgb
    ? ({ "--game-aura-rgb": `${accentRgb[0]} ${accentRgb[1]} ${accentRgb[2]}` } as React.CSSProperties)
    : undefined;
  const hasMetrics =
    (!wish && game.playSecs > 0) ||
    (!wish && game.status === "finished" && game.finishedAt !== null) ||
    game.sizeBytes !== null;

  return (
    <section
      className="game-panel gscreen"
      data-aura={accentRgb ? "true" : undefined}
      style={auraStyle}
      aria-label={game.title}
    >
      <div className="gscreen-ambient" aria-hidden="true" />
      <div className="gscreen-wrap">
        <div className="gscreen-hero-shell" data-game-id={game.id}>
          <div className="gscreen-stage">
            <div className={"gscreen-stage-bg" + (imageSrc ? "" : " letter")} data-engine={game.engine ?? undefined}>
              {imageSrc ? (
                <img src={imageSrc} alt="" draggable={false} style={coverStyle(pos.x, pos.y, pos.zoom)} />
              ) : (
                <span className="game-cover-letter" aria-hidden="true">
                  {game.title.trim().charAt(0).toUpperCase() || "?"}
                </span>
              )}
            </div>

            {framing && imageSrc ? (
              <div className="gscreen-frame-wrap">
                <CoverFrame
                  src={imageSrc}
                  x={pos.x}
                  y={pos.y}
                  zoom={pos.zoom}
                  onChange={(x, y, zoom) => setPos({ x, y, zoom })}
                  actions={
                    <div className="gscreen-frame-btns">
                      <button
                        type="button"
                        className="gscreen-scrim-btn"
                        onClick={() => {
                          setFraming(false);
                          setPos({ x: game.imageX, y: game.imageY, zoom: game.imageZoom });
                        }}
                      >
                        Отмена
                      </button>
                      <button
                        type="button"
                        className="cover-frame-done"
                        onClick={() => {
                          setFraming(false);
                          if (pos.x !== game.imageX || pos.y !== game.imageY || pos.zoom !== game.imageZoom) {
                            void apply(() => gameSetCoverPos(game.id, pos.x, pos.y, pos.zoom));
                          }
                        }}
                      >
                        Сохранить
                        <SubmitMark />
                      </button>
                    </div>
                  }
                />
              </div>
            ) : (
              <>
                <div className="gscreen-top">
                  <button type="button" className="gscreen-scrim-btn" onClick={onClose}>
                    <Icon name="chevron-left" />
                    <span>К играм</span>
                  </button>
                  <div className="gscreen-meta-badges">
                    {game.engine ? (
                      <span className="gscreen-eng" data-engine={game.engine}>
                        {game.engine}
                      </span>
                    ) : null}
                    <input
                      className="gscreen-ver-input"
                      aria-label="Версия"
                      placeholder="Версия"
                      value={version}
                      onChange={(e) => setVersion(e.target.value)}
                      onBlur={saveVersion}
                      onKeyDown={(e) => headKey(e, () => setVersion(game.versionInstalled ?? ""))}
                    />
                  </div>
                </div>

                <div className="gscreen-bot">
                  <div className="gscreen-title-block">
                    <div className="gscreen-pills-row">
                      {wish ? (
                        <span className="gscreen-status-pill static">
                          <span className="st-dot" style={{ "--st-col": STATUS_DOT.wish } as React.CSSProperties} />
                          <span>{STATUS_LABELS.wish}</span>
                        </span>
                      ) : (
                        <div ref={statusWrapRef} className="gscreen-status-wrap">
                          <button
                            ref={statusBtnRef}
                            type="button"
                            className="gscreen-status-pill"
                            aria-haspopup="menu"
                            aria-expanded={openPop === "status"}
                            onClick={() => setOpenPop((cur) => (cur === "status" ? null : "status"))}
                          >
                            <span
                              className="st-dot"
                              style={{ "--st-col": STATUS_DOT[game.status] } as React.CSSProperties}
                            />
                            <span>{STATUS_LABELS[game.status]}</span>
                            <Icon name="chevron-down" />
                          </button>

                          {openPop === "status" ? (
                            <div className="pop-island gscreen-status-pop" role="menu" aria-label="Статус прохождения">
                              <div className="pop-head">Статус прохождения</div>
                              {MANUAL_STATUS_GROUPS.map((group, gi) => (
                                <div key={group[0]} className="gscreen-status-group" role="none">
                                  {gi > 0 ? <div className="pop-sep" /> : null}
                                  {group.map((status) => {
                                    const active = game.status === status;
                                    return (
                                      <button
                                        key={status}
                                        type="button"
                                        role="menuitemradio"
                                        aria-checked={active}
                                        className="pop-row"
                                        onClick={() => {
                                          setOpenPop(null);
                                          onStatus(status);
                                        }}
                                      >
                                        <span
                                          className="st-dot"
                                          style={{ "--st-col": STATUS_DOT[status] } as React.CSSProperties}
                                        />
                                        <span>{STATUS_LABELS[status]}</span>
                                        {active ? (
                                          <span className="pop-row-end">
                                            <Icon name="check" />
                                          </span>
                                        ) : null}
                                      </button>
                                    );
                                  })}
                                </div>
                              ))}
                            </div>
                          ) : null}
                        </div>
                      )}

                      {!wish ? (
                        <label className="gscreen-stop-pill">
                          <Icon name="bookmark" />
                          <input
                            type="text"
                            aria-label="Где остановился"
                            placeholder="Где остановился"
                            maxLength={200}
                            value={stoppedDraft}
                            onChange={(e) => setStoppedDraft(e.target.value)}
                            onBlur={saveStopped}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                e.preventDefault();
                                e.currentTarget.blur();
                              } else if (e.key === "Escape") {
                                e.preventDefault();
                                e.stopPropagation();
                                skipStopped.current = true;
                                setStoppedDraft(game.stoppedAt ?? "");
                                const input = e.currentTarget;
                                requestAnimationFrame(() => input.blur());
                              }
                            }}
                          />
                        </label>
                      ) : null}
                    </div>

                    <input
                      className="gscreen-title-input"
                      aria-label="Название"
                      value={title}
                      onChange={(e) => setTitle(e.target.value)}
                      onBlur={saveTitle}
                      onKeyDown={(e) => headKey(e, () => setTitle(game.title))}
                    />
                  </div>

                  {hasMetrics ? (
                    <div className="gscreen-metrics">
                      {!wish && game.playSecs > 0 ? (
                        <div className="gscreen-metric">
                          <span>Наиграно</span>
                          <b>{playTimeFull(game.playSecs)}</b>
                        </div>
                      ) : null}
                      {!wish && game.status === "finished" && game.finishedAt !== null ? (
                        <div className="gscreen-metric">
                          <span>Пройдена</span>
                          <b>{finishedLabel(game.finishedAt)}</b>
                        </div>
                      ) : null}
                      {game.sizeBytes !== null ? (
                        <div className="gscreen-metric">
                          <span>На диске</span>
                          <b>{formatSize(game.sizeBytes)}</b>
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              </>
            )}
          </div>

          {framing && imageSrc ? null : (
            <div className="gscreen-cover-dock" role="group" aria-label="Обложка">
              <button
                type="button"
                className="gscreen-cover-tool"
                aria-label="Выбрать обложку"
                title="Выбрать обложку"
                disabled={working}
                onClick={() => void pickCover()}
              >
                <Icon name="image-plus" />
              </button>
              {game.pageUrl ? (
                <button
                  type="button"
                  className="gscreen-cover-tool"
                  aria-label="Обновить обложку с сайта"
                  title="Обновить обложку с сайта"
                  disabled={working}
                  onClick={() => void cover(() => gameRefreshCover(game.id).then((file) => file ?? game.image))}
                >
                  <Icon name="reset" />
                </button>
              ) : null}
              {game.image ? (
                <>
                  <button
                    type="button"
                    className="gscreen-cover-tool"
                    aria-label="Кадрировать обложку"
                    title="Кадрировать обложку"
                    disabled={working}
                    onClick={() => setFraming(true)}
                  >
                    <Icon name="crop" />
                  </button>
                  <button
                    type="button"
                    className="gscreen-cover-tool danger"
                    aria-label="Убрать обложку"
                    title="Убрать обложку"
                    disabled={working}
                    onClick={() => void cover(async () => null)}
                  >
                    <Icon name="trash" />
                  </button>
                </>
              ) : null}
            </div>
          )}
        </div>

        <div ref={moreWrapRef} className="gscreen-dock-wrap">
          <div className="gscreen-dock" role="toolbar" aria-label="Действия с игрой">
            {!wish && game.folderPath !== null ? (
              <>
                <button
                  type="button"
                  className="gscreen-play"
                  disabled={busy || running}
                  onClick={onLaunch}
                >
                  {running ? null : <Icon name="play" />}
                  <span>{running ? runLabel(runStartedAt ?? now, now) : "Запустить"}</span>
                </button>
                {showsUpdateMark(game) && canDownload ? (
                  <button type="button" className="dock-ghost upd" disabled={busy} onClick={onDownload}>
                    <Icon name="spark" />
                    <span>Обновить{hasUpdateVer ? ` ${withV(game.siteVersion!)}` : ""}</span>
                  </button>
                ) : null}
                {onOpenFolder ? (
                  <button type="button" className="dock-ghost" onClick={onOpenFolder}>
                    <Icon name="folder" />
                    <span>Папка</span>
                  </button>
                ) : null}
                {openable ? (
                  <button type="button" className="dock-ghost" onClick={onOpen}>
                    <Icon name="arrow-up-right" />
                    <span>{game.source === "f95" ? "Форум" : "Страница"}</span>
                  </button>
                ) : null}
              </>
            ) : !wish ? (
              <>
                {openable ? (
                  <button type="button" className="dock-ghost" onClick={onOpen}>
                    <Icon name="arrow-up-right" />
                    <span>{game.source === "f95" ? "Форум" : "Страница"}</span>
                  </button>
                ) : null}
              </>
            ) : (
              <>
                {canDownload ? (
                  <button type="button" className="gscreen-play" disabled={busy} onClick={onDownload}>
                    <Icon name="download" />
                    <span>Скачать{hasUpdateVer ? ` ${withV(game.siteVersion!)}` : ""}</span>
                  </button>
                ) : null}
                {canUnpack ? (
                  <button type="button" className="dock-ghost" disabled={busy} onClick={onUnpack}>
                    <Icon name="folder-plus" />
                    <span>Распаковать архив…</span>
                  </button>
                ) : null}
                {openable ? (
                  <button type="button" className="dock-ghost" onClick={onOpen}>
                    <Icon name="arrow-up-right" />
                    <span>{game.source === "f95" ? "Форум" : "Страница"}</span>
                  </button>
                ) : null}
              </>
            )}

            <button
              ref={moreBtnRef}
              type="button"
              className="dock-ghost round"
              aria-label="Ещё действия"
              aria-haspopup="menu"
              aria-expanded={openPop === "more"}
              onClick={() => {
                setUrlEditing(false);
                setUrlDraft(game.pageUrl ?? "");
                setOpenPop((cur) => (cur === "more" ? null : "more"));
              }}
            >
              <Icon name="more" />
            </button>
          </div>

          {openPop === "more" ? (
            <div className="pop-island gscreen-more-pop" role="menu" aria-label="Действия с игрой">
              <div className="pop-head">Действия с игрой</div>
              {wish ? (
                <>
                  <button type="button" role="menuitem" className="pop-row" onClick={() => runMenuAction(onWishRemove)}>
                    <Icon name="close" />
                    <span>Убрать из «Хочу»</span>
                  </button>
                  <button type="button" role="menuitem" className="pop-row danger" onClick={() => runMenuAction(onWishDislike)}>
                    <Icon name="dislike" />
                    <span>Не понравилась</span>
                  </button>
                </>
              ) : game.folderPath !== null ? (
                <>
                  {onPickExe ? (
                    <button type="button" role="menuitem" className="pop-row" onClick={() => runMenuAction(onPickExe)}>
                      <Icon name="file" />
                      <span>Чем запускать…</span>
                    </button>
                  ) : null}
                  {onNewVersion ? (
                    <button type="button" role="menuitem" className="pop-row" onClick={() => runMenuAction(onNewVersion)}>
                      <Icon name="versions" />
                      <span>Это новая версия…</span>
                    </button>
                  ) : null}
                  {game.hasUpdate ? (
                    <button type="button" role="menuitem" className="pop-row" disabled={busy} onClick={() => runMenuAction(onSkip)}>
                      <Icon name="close" />
                      <span>Пропустить версию</span>
                    </button>
                  ) : null}
                  {renderUrlMenu()}
                  <div className="pop-sep" />
                  {onDeleteFolder ? (
                    <button type="button" role="menuitem" className="pop-row danger" onClick={() => runMenuAction(onDeleteFolder)}>
                      <Icon name="trash" />
                      <span>Удалить с диска</span>
                    </button>
                  ) : null}
                  {onForget ? (
                    <button type="button" role="menuitem" className="pop-row danger" onClick={() => runMenuAction(onForget)}>
                      <Icon name="minus-circle" />
                      <span>Убрать из списка</span>
                    </button>
                  ) : null}
                </>
              ) : (
                <>
                  {renderUrlMenu()}
                  {onNewVersion ? (
                    <button type="button" role="menuitem" className="pop-row" onClick={() => runMenuAction(onNewVersion)}>
                      <Icon name="versions" />
                      <span>Это новая версия…</span>
                    </button>
                  ) : null}
                  <div className="pop-sep" />
                  {onForget ? (
                    <button type="button" role="menuitem" className="pop-row danger" onClick={() => runMenuAction(onForget)}>
                      <Icon name="minus-circle" />
                      <span>Убрать из списка</span>
                    </button>
                  ) : null}
                </>
              )}
            </div>
          ) : null}
        </div>

        <div className={"gscreen-grid" + (hasReleases ? "" : " single")}>
          <div className="gscreen-col">
            <div className="gscreen-card">
              <div className="gscreen-card-head">
                <span className="gscreen-card-title">Теги</span>
                {ownedTagsCount > 0 ? <span className="gscreen-card-sub">{ownedTagsCount}</span> : null}
              </div>
              <GameTagPicker catalog={ownCatalog} mine={tags} forum={game.forumTags} onChange={saveTags} onFilter={onFilterTag} />
            </div>

            <div className="gscreen-card">
              <div className="gscreen-card-head">
                <span className="gscreen-card-title">Заметка</span>
                {noteDraft.length > 0 ? (
                  <span className="gscreen-card-sub">
                    {noteDraft.length}/{NOTE_LIMIT}
                  </span>
                ) : null}
              </div>
              <textarea
                className="gscreen-note"
                aria-label="Заметка"
                placeholder="Например: рут, концовка, впечатления"
                maxLength={NOTE_LIMIT}
                value={noteDraft}
                onChange={(e) => setNoteDraft(e.target.value)}
                onBlur={saveNote}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.preventDefault();
                    e.stopPropagation();
                    skipNote.current = true;
                    setNoteDraft(game.note);
                    const ta = e.currentTarget;
                    requestAnimationFrame(() => ta.blur());
                  } else if (e.key === "Enter" && e.ctrlKey) {
                    e.preventDefault();
                    e.currentTarget.blur();
                  }
                }}
              />
            </div>
          </div>

          {hasReleases ? (
            <aside className="gscreen-card" aria-label="Обновления">
              <div className="gscreen-card-head">
                <span className="gscreen-card-title">Обновления</span>
                {game.engine ? <span className="gscreen-card-sub">{game.engine}</span> : null}
              </div>

              {badge ? (
                <div className="gscreen-upd-banner">
                  <div className="gscreen-upd-top">
                    <span className="gscreen-upd-icon" aria-hidden="true">
                      <Icon name="spark" />
                    </span>
                    <div className="gscreen-upd-text">
                      <b>{badge}</b>
                    </div>
                  </div>
                  <div className="gscreen-upd-acts">
                    {canDownload ? (
                      <button type="button" className="pill-btn primary" disabled={busy} onClick={onDownload}>
                        <Icon name="download" />
                        <span>Скачать</span>
                      </button>
                    ) : null}
                    <button type="button" className="pill-btn ghost" disabled={busy} onClick={onSkip}>
                      Пропустить
                    </button>
                  </div>
                </div>
              ) : null}

              {history.length > 0 ? (
                <div className="gscreen-hist-wrap">
                  <span className="gscreen-card-title">История обновлений</span>
                  <ol className="gscreen-hist-list">
                    {history.map((update) => (
                      <li key={update.id} className="gscreen-hist-item">
                        <span className="gscreen-hist-step">
                          <span className="dim">{update.fromVersion}</span>
                          <Icon name="arrow-right" />
                          <b>{update.toVersion}</b>
                        </span>
                        <span className="gscreen-hist-date">{updateDay(update.at)}</span>
                      </li>
                    ))}
                  </ol>
                </div>
              ) : null}
            </aside>
          ) : null}
        </div>
      </div>
    </section>
  );
}
