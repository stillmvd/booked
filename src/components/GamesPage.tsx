import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from "react";
import { createPortal } from "react-dom";
import { listen } from "@tauri-apps/api/event";
import { downloadDir } from "@tauri-apps/api/path";
import { open } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";

import {
  gameDeleteFolder,
  gameExeList,
  gameForget,
  gameWishDislike,
  gameWishRemove,
  gameJoinWish,
  gameLaunch,
  gameOpenDownload,
  gameMarkDistinct,
  gameMergeApply,
  gameOpenPage,
  gameSetExe,
  gameSetPage,
  gameSetRating,
  setGameFavorite,
  gameSetStatus,
  gameSkipVersion,
  gamesCheck,
  gamesMeasure,
  gamesRescan,
  gamesRootSet,
} from "../lib/api";
import { downloadPostIndex, formatSize, isVersionNumber, STATUS_LABELS } from "../lib/gameFormat";
import { ARCHIVE_EXTENSIONS } from "../lib/gameImport";
import { newestIds, openGroups, toastText } from "../lib/gameVersions";
import { useGameRuns } from "../lib/gameRuns";
import { gamesLoadedAt, gamesSnapshot, loadGames, publishGames, rememberGames, subscribeGames } from "../lib/gamesStore";
import { importState, startImport as beginImport, subscribeImport, takeImportResult } from "../lib/importJob";
import type { ImportResult, ImportTarget } from "../lib/importJob";
import { canDownload, downloadButtonLabel, progressByGame, selectedWeight } from "../lib/downloads";
import { addDownloads, useDownloads } from "../lib/downloadsStore";
import { dateGroups } from "../lib/launchGroups";
import { asImagePick, carriesImage, classifyDrop, onlyImageFiles } from "../lib/imageSource";
import type { ImagePick } from "../lib/imageSource";
import { cancel, pendingKeys, schedule } from "../lib/pendingDeletions";
import { buildGameMenu, buildWishMenu } from "../lib/menuItems";
import {
  engineCounts,
  LIBRARY_ORDERS,
  matchesRate,
  nextOrder,
  sortGames,
  storedOrder,
  WISH_ORDERS,
  type RateFilter,
} from "../lib/gameFilters";
import type { Rect } from "../lib/menuPosition";
import { hostOf } from "../lib/plate";
import { pluralizeRu } from "../lib/pluralizeRu";
import { readStored, writeStored } from "../lib/storage";
import { hasAllTags, keepPresentTags, matchesNeedle, ownTagCounts, tagRows, tagsSummary, toggleTag } from "../lib/gameTags";
import type { Bookmark, Game, GameStatus, GameVersionGroup } from "../lib/types";
import { userMessage } from "../lib/userMessage";
import { useDropHighlight } from "../lib/useDropHighlight";
import { ContextMenu } from "./ContextMenu";
import { GameCard } from "./GameCard";
import { GameDeleteDialog } from "./GameDeleteDialog";
import type { GameDeleteMode } from "./GameDeleteDialog";
import { GameExeDialog } from "./GameExeDialog";
import { GameDownloads } from "./GameDownloads";
import { GameMergeDialog } from "./GameMergeDialog";
import type { GameMergeChoice } from "./GameMergeDialog";
import { GameMergePermanentDialog } from "./GameMergePermanentDialog";
import { GameOfferToast } from "./GameOfferToast";
import { GameMergeToast } from "./GameMergeToast";
import { GamePanel } from "./GamePanel";
import { GamesEmpty } from "./GamesEmpty";
import { GamesFilterPopover } from "./GamesFilterPopover";
import { Icon } from "./Icon";
import { ImportPocket } from "./ImportPocket";
import { RateOfferBar } from "./RateOfferBar";
import { Modal } from "./Modal";
import { ShowcaseNote } from "./ShowcaseNote";
import { GameTagDictionary } from "./GameTagDictionary";
import { GameVersionPick } from "./GameVersionPick";
import { GameVersionsNote } from "./GameVersionsNote";
import { VirtualGamesGrid } from "./VirtualGamesGrid";

import type { GameStatusFilter } from "../lib/history";

const GAMES_CHECK_PROGRESS_EVENT = "games:check-progress";
const GAMES_DROPPED_EVENT = "games:dropped";
const MERGE_DELAY_MS = 8000;
const GROUP_BY_LAUNCH_KEY = "booked.games.groupByLaunch";
const WISH_BY_DATE_KEY = "booked.games.wishByDate";
const ORDER_KEY = "booked.games.order";
const WISH_ORDER_KEY = "booked.games.wishOrder";
const MERGE_HOLD_MS = 2_147_483_647;
const GAMES_FRESH_MS = 10_000;

type GameFilter = GameStatusFilter;

const STATUS_TILES: GameStatus[] = ["wish", "new", "playing", "finished", "disliked"];

const STATUS_COLOR: Record<GameFilter, string> = {
  all: "var(--accent)",
  wish: "var(--accent)",
  new: "var(--dim)",
  playing: "#f59e0b",
  finished: "#5fc98a",
  disliked: "#71717a",
  gone: "var(--warn)",
};

function pocketOf(game: Game): "wish" | "gone" | null {
  if (game.folderPath !== null || game.status === "disliked") return null;
  return game.status === "wish" ? "wish" : "gone";
}

function inPool(game: Game, status: GameFilter): boolean {
  const pocket = pocketOf(game);
  if (status === "gone" || status === "wish") return pocket === status;
  if (status === "all" && game.status === "disliked" && game.folderPath === null) return false;
  return pocket === null;
}

interface CheckProgress {
  current: number;
  total: number;
}

type GamesLibraryState = { root: string | null; rootAvailable: boolean; games: Game[]; versions: GameVersionGroup[] };

type DropTarget = ImportTarget;

type WebviewBridge = { postMessageWithAdditionalObjects?: (message: unknown, objects: unknown[]) => void };

interface PendingMerge {
  key: string;
  ids: number[];
  keptId: number;
  text: string;
  startedAt: number;
  running?: boolean;
}

interface PermanentAsk extends PendingMerge {
  folder: string;
  path: string;
  bytes: number;
}

interface MergeQueue {
  entries: PendingMerge[];
  permanent: PermanentAsk | null;
  error: string | null;
}

let mergeQueue: MergeQueue = { entries: [], permanent: null, error: null };
const mergeListeners = new Set<() => void>();
let reloadGames: (() => Promise<void>) | null = null;
const measuring = new Set<number>();

function updateMerges(change: (queue: MergeQueue) => Partial<MergeQueue>) {
  mergeQueue = { ...mergeQueue, ...change(mergeQueue) };
  mergeListeners.forEach((listener) => listener());
}

function subscribeMerges(listener: () => void) {
  mergeListeners.add(listener);
  return () => {
    mergeListeners.delete(listener);
  };
}

async function runMerge(entry: PendingMerge, permanentPath: string | null) {
  const { key, ids, keptId, text, startedAt } = entry;
  const running: PendingMerge = { key, ids, keptId, text, startedAt, running: true };
  updateMerges(({ entries }) => ({ entries: [...entries.filter((item) => item.key !== key), running] }));
  try {
    const outcome = await gameMergeApply(ids, keptId, permanentPath);
    if (outcome.kind === "needsPermanent") {
      updateMerges(() => ({
        permanent: { ...running, running: false, folder: outcome.folder, path: outcome.path, bytes: outcome.bytes },
      }));
    }
  } catch (err) {
    updateMerges(() => ({ error: userMessage(err) }));
  }
  await reloadGames?.();
  updateMerges(({ entries }) => ({ entries: entries.filter((item) => item.key !== key) }));
}

function scheduleMerge(entry: PendingMerge, delayMs: number) {
  schedule(entry.key, () => runMerge(entry, null), delayMs);
}

interface GamesPageProps {
  query: string;
  bookmarkHits: Bookmark[];
  highlightId: number | null;
  onHighlightConsumed: () => void;
  status: GameFilter;
  onStatusChange: (next: GameFilter | ((current: GameFilter) => GameFilter)) => void;
  openId: number | null;
  onOpenIdChange: (next: number | null | ((current: number | null) => number | null)) => void;
  onCloseGame: () => void;
  onOpenBookmark: (bookmark: Bookmark) => void;
  onGoToBookmarks: () => void;
  onOpenSearch: () => void;
  onClearSearch: () => void;
}

export function GamesPage({
  query,
  bookmarkHits,
  highlightId,
  onHighlightConsumed,
  status,
  onStatusChange: setStatus,
  openId,
  onOpenIdChange: setOpenId,
  onCloseGame,
  onOpenBookmark,
  onGoToBookmarks,
  onOpenSearch,
  onClearSearch,
}: GamesPageProps) {
  const [games, setGames] = useState<Game[]>(() => gamesSnapshot()?.games ?? []);
  const [versions, setVersions] = useState<GameVersionGroup[]>(() => gamesSnapshot()?.versions ?? []);
  const [mergeIds, setMergeIds] = useState<number[] | null>(null);
  const [pickFor, setPickFor] = useState<number | null>(null);
  const [folderOffer, setFolderOffer] = useState<{ key: string; id: number; text: string } | null>(null);
  const [joinOffer, setJoinOffer] = useState<{ key: string; id: number; wish: number; text: string } | null>(null);
  const merges = useSyncExternalStore(subscribeMerges, () => mergeQueue);
  const pendingMerges = merges.entries;
  const permanent = merges.permanent;
  const [mergeBusy, setMergeBusy] = useState(false);
  const [root, setRoot] = useState<string | null>(() => gamesSnapshot()?.root ?? null);
  const [rootAvailable, setRootAvailable] = useState(() => gamesSnapshot()?.rootAvailable ?? true);
  const [loaded, setLoaded] = useState(() => gamesSnapshot() !== null);
  const [error, setError] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);
  const [checking, setChecking] = useState<CheckProgress | null>(null);
  const [checkStarting, setCheckStarting] = useState(false);
  const [tags, setTags] = useState<string[]>([]);
  const [dictOpen, setDictOpen] = useState(false);
  const [rateFilter, setRateFilter] = useState<RateFilter>(null);
  const [favoriteOnly, setFavoriteOnly] = useState(false);
  const [engine, setEngine] = useState<string | null>(null);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [selected, setSelected] = useState<number | null>(null);
  const screenRef = useRef<HTMLDivElement>(null);
  const pendingScrollRef = useRef<number | null>(null);
  const prevOpenIdRef = useRef<number | null>(openId);
  const [prevOpenId, setPrevOpenId] = useState<number | null>(openId);
  const [returningId, setReturningId] = useState<number | null>(null);
  if (prevOpenId !== openId) {
    setPrevOpenId(openId);
    setReturningId(openId === null ? prevOpenId : null);
  }
  const [libraryOrder, setLibraryOrder] = useState(() =>
    storedOrder(readStored(ORDER_KEY, null), readStored(GROUP_BY_LAUNCH_KEY, false), "launch", LIBRARY_ORDERS),
  );
  const [wishOrder, setWishOrder] = useState(() =>
    storedOrder(readStored(WISH_ORDER_KEY, null), readStored(WISH_BY_DATE_KEY, false), "added", WISH_ORDERS),
  );
  const runs = useGameRuns();
  const launchedFrom = useRef(new Map<number, { at: number | null; seen: boolean }>());
  const [today, setToday] = useState(() => new Date().toDateString());
  const [busy, setBusy] = useState(false);
  const [menu, setMenu] = useState<{ id: number; anchor: Rect } | null>(null);
  const [picked, setPicked] = useState<ReadonlySet<number>>(() => new Set());
  const downloads = useDownloads();
  const queued = useMemo(() => progressByGame(downloads.rows), [downloads.rows]);
  const pickedGames = useMemo(
    () => games.filter((game) => picked.has(game.id) && canDownload(game) && !queued.has(game.id)),
    [games, picked, queued],
  );
  useEffect(() => {
    if (pickedGames.length !== picked.size) setPicked(new Set(pickedGames.map((game) => game.id)));
  }, [pickedGames, picked]);
  const onCardPick = useCallback((id: number) => {
    setPicked((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }, []);
  const [dialog, setDialog] = useState<{ id: number; kind: GameDeleteMode | "exe" } | null>(null);
  const [coverDrop, setCoverDrop] = useState<{ id: number; image: ImagePick } | null>(null);
  const markImageOver = useDropHighlight();
  const markArchiveOver = useDropHighlight("data-archive-over");
  const dropTargetRef = useRef<DropTarget | null>(null);
  const imports = useSyncExternalStore(subscribeImport, importState);
  const importing = imports.job?.phase === "running";
  const [dropping, setDropping] = useState(false);
  const busyRef = useRef(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const shelfTabsRef = useRef<HTMLDivElement>(null);
  const shelfTabRefs = useRef<Partial<Record<GameFilter, HTMLButtonElement | null>>>({});
  const [shelfBar, setShelfBar] = useState({ left: 0, width: 0, ready: false });
  const [shelfBarAnimated, setShelfBarAnimated] = useState(false);
  function apply(library: GamesLibraryState) {
    setRoot(library.root);
    setRootAvailable(library.rootAvailable);
    setGames(library.games);
    setVersions(library.versions ?? []);
    setLoaded(true);
    measureMissing(library.games);
  }

  useEffect(() => {
    if (loaded) rememberGames({ root, rootAvailable, games, versions });
  }, [loaded, root, rootAvailable, games, versions]);

  async function measureMissing(list: Game[]) {
    const pending = list.filter((g) => g.folderPath !== null && g.sizeBytes === null && !measuring.has(g.id));
    pending.forEach((game) => measuring.add(game.id));
    try {
      for (const game of pending) {
        const size = await gamesMeasure(game.id);
        if (size !== null) patch(game.id, { sizeBytes: size });
      }
    } catch {
      return;
    } finally {
      pending.forEach((game) => measuring.delete(game.id));
    }
  }

  useEffect(() => {
    let alive = true;
    const unsubscribe = subscribeGames(apply);
    if (gamesSnapshot() === null || Date.now() - gamesLoadedAt() > GAMES_FRESH_MS) {
      loadGames().catch((err) => {
        if (!alive) return;
        setError(userMessage(err));
        setLoaded(true);
      });
    }
    const unlistenCheck = listen<CheckProgress>(GAMES_CHECK_PROGRESS_EVENT, (e) =>
      setChecking(e.payload.total > 0 ? e.payload : null),
    );
    return () => {
      alive = false;
      unsubscribe();
      unlistenCheck.then((off) => off());
    };
  }, []);

  async function pickRoot() {
    const picked = await open({ directory: true, multiple: false });
    if (!picked || Array.isArray(picked)) return;
    await guarded(async () => void publishGames(await gamesRootSet(picked)));
  }

  async function pickArchive(target: DropTarget | null = null) {
    const picked = await open({
      multiple: false,
      directory: false,
      defaultPath: await downloadDir().catch(() => undefined),
      filters: [{ name: "Архив или файл игры", extensions: ARCHIVE_EXTENSIONS }],
    });
    if (typeof picked === "string") startImport(picked, target);
  }

  function startImport(path: string, target: DropTarget | null = null) {
    const refused = beginImport(path, target);
    setError(refused);
    if (!refused) setJoinOffer(null);
  }

  function settleImport({ id, target, similar }: ImportResult) {
    if (target?.update && id !== target.id) {
      setMergeIds([target.id, id]);
      return;
    }
    const group = gamesSnapshot()?.versions?.find((item) => item.ids.includes(id));
    if (group) {
      setMergeIds(group.ids);
      return;
    }
    if (similar) setJoinOffer({ key: `${id}-${Date.now()}`, id, wish: similar.id, text: `Это ${similar.title} из «Хочу»?` });
  }

  useEffect(() => {
    if (!imports.result) return;
    const result = takeImportResult();
    if (result) settleImport(result);
  }, [imports.result]);

  function joinWish(offer: { id: number; wish: number }) {
    setJoinOffer(null);
    const reopen = openId === offer.id;
    gameJoinWish(offer.id, offer.wish)
      .then(async (joined) => {
        await loadGames();
        setSelected((current) => (current === offer.id ? joined : current));
        if (reopen) setOpenId(joined);
      })
      .catch((err) => setError(userMessage(err)));
  }

  useEffect(() => {
    const unlisten = listen<string[]>(GAMES_DROPPED_EVENT, (e) => {
      const [first] = e.payload;
      const target = dropTargetRef.current;
      dropTargetRef.current = null;
      if (first) startImport(first, target);
    });
    return () => {
      unlisten.then((off) => off());
    };
  }, []);

  function carriesFiles(e: React.DragEvent) {
    return Boolean(root) && !importing && Array.from(e.dataTransfer.types).includes("Files");
  }


  function imageCard(e: React.DragEvent): HTMLElement | null {
    if (!carriesImage(Array.from(e.dataTransfer.types), e.dataTransfer.items)) return null;
    return (e.target as Element).closest<HTMLElement>("[data-game-id]");
  }

  function handleDragOver(e: React.DragEvent) {
    if (document.querySelector(".modal-backdrop")) return;
    const card = imageCard(e);
    markImageOver(card);
    if (card || onlyImageFiles(e.dataTransfer.items)) {
      e.preventDefault();
      e.dataTransfer.dropEffect = card ? "copy" : "none";
      markArchiveOver(null);
      setDropping(false);
      return;
    }
    if (!carriesFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    const target = archiveCard(e);
    markArchiveOver(target);
    setDropping(target === null);
  }

  function archiveCard(e: React.DragEvent) {
    return (e.target as Element).closest<HTMLElement>(".game-card:not(.gone)");
  }

  function handleDragLeave(e: React.DragEvent) {
    if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return;
    markImageOver(null);
    markArchiveOver(null);
    setDropping(false);
  }

  function handleDrop(e: React.DragEvent) {
    if (document.querySelector(".modal-backdrop")) return;
    const card = (e.target as Element).closest<HTMLElement>("[data-game-id]");
    const pick = card
      ? asImagePick(
          classifyDrop({
            files: e.dataTransfer.files,
            items: e.dataTransfer.items,
            uriList: e.dataTransfer.getData("text/uri-list"),
            text: e.dataTransfer.getData("text/plain"),
            html: e.dataTransfer.getData("text/html"),
          }),
        )
      : null;
    if (card && pick) {
      e.preventDefault();
      setDropping(false);
      const id = Number(card.dataset.gameId);
      if (openId === null) pendingScrollRef.current = bodyRef.current?.scrollTop ?? 0;
      setCoverDrop({ id, image: pick });
      setSelected(id);
      setOpenId(id);
      return;
    }
    if (onlyImageFiles(e.dataTransfer.items)) {
      e.preventDefault();
      setDropping(false);
      return;
    }
    if (!carriesFiles(e)) return;
    e.preventDefault();
    setDropping(false);
    const files = Array.from(e.dataTransfer.files);
    if (files.length === 0) return;
    if (files.length > 1) setError("Добавляю по одной игре — взял первую.");
    const bridge = (window as unknown as { chrome?: { webview?: WebviewBridge } }).chrome?.webview;
    if (!bridge?.postMessageWithAdditionalObjects) {
      setError("Перетаскивание здесь не работает — нажми «Добавить игру»");
      return;
    }
    const target = archiveCard(e);
    dropTargetRef.current = target
      ? { id: Number(target.dataset.gameId), update: !target.classList.contains("wish") }
      : null;
    bridge.postMessageWithAdditionalObjects("booked-drop", files);
  }

  function refresh() {
    if (busyRef.current) return Promise.resolve();
    setScanning(true);
    return guarded(async () => {
      const library = await gamesRescan();
      publishGames({ ...library, games: library.games.map((game) => ({ ...game, sizeBytes: null })) });
    }).finally(() => setScanning(false));
  }

  function patch(id: number, change: Partial<Game>) {
    setGames((list) => list.map((game) => (game.id === id ? { ...game, ...change } : game)));
  }

  function handleRate(id: number, rating: number) {
    patch(id, { rating });
    gameSetRating(id, rating).catch((err) => setError(userMessage(err)));
  }

  function handleFavorite(id: number, favorite: boolean) {
    const before = games.find((g) => g.id === id)?.favorite;
    patch(id, { favorite });
    setGameFavorite(id, favorite).catch((err) => {
      if (before !== undefined) patch(id, { favorite: before });
      setError(userMessage(err));
    });
  }

  function handleStatus(id: number, next: GameStatus) {
    const game = games.find((g) => g.id === id);
    if (next === "disliked" && game && game.folderPath !== null && game.status !== "disliked") {
      const size = formatSize(game.sizeBytes);
      setFolderOffer({ key: `${id}-${Date.now()}`, id, text: size ? `Удалить папку (${size})?` : "Удалить папку?" });
    } else if (next !== "disliked") {
      setFolderOffer((offer) => (offer?.id === id ? null : offer));
    }
    patch(id, {
      status: next,
      passedVersion: next === "finished" ? (game?.versionInstalled ?? null) : null,
      newSincePassed: false,
    });
    gameSetStatus(id, next).catch((err) => {
      if (game) {
        patch(id, {
          status: game.status,
          passedVersion: game.passedVersion,
          newSincePassed: game.newSincePassed,
        });
      }
      setFolderOffer((offer) => (offer?.id === id ? null : offer));
      setError(userMessage(err));
    });
  }

  async function guarded(run: () => Promise<void>) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      await run();
    } catch (err) {
      setError(userMessage(err));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  function handleLaunch(id: number) {
    const game = games.find((g) => g.id === id) ?? null;
    if (!launchedFrom.current.has(id)) launchedFrom.current.set(id, { at: game?.lastLaunchedAt ?? null, seen: false });
    return guarded(async () => {
      try {
        await gameLaunch(id);
      } catch (err) {
        launchedFrom.current.delete(id);
        setError(userMessage(err));
        const list = await gameExeList(id).catch(() => [] as string[]);
        const known = game?.exePath ? list.includes(game.exePath) : false;
        if (list.length > 0 && !known) setDialog({ id, kind: "exe" });
        return;
      }
      await loadGames();
    });
  }

  function handlePickExe(id: number, path: string) {
    setDialog(null);
    return guarded(async () => {
      await gameSetExe(id, path);
      await loadGames();
    });
  }

  function confirmDeleteFolder(id: number) {
    setDialog(null);
    return guarded(() => gameDeleteFolder(id));
  }

  function confirmForget(id: number) {
    setDialog(null);
    return guarded(async () => {
      await gameForget(id);
      setGames((list) => list.filter((game) => game.id !== id));
      setSelected((current) => (current === id ? null : current));
      setOpenId((current) => (current === id ? null : current));
    });
  }

  function leaveWish(id: number, dislike: boolean) {
    return guarded(async () => {
      await (dislike ? gameWishDislike(id) : gameWishRemove(id));
      setGames((list) => list.filter((game) => game.id !== id));
      setSelected((current) => (current === id ? null : current));
      setOpenId((current) => (current === id ? null : current));
    });
  }

  function handleSetPage(id: number, url: string | null) {
    return guarded(async () => {
      try {
        await gameSetPage(id, url);
      } finally {
        await loadGames();
      }
    });
  }

  function handleSkipVersion(id: number) {
    return guarded(async () => {
      await gameSkipVersion(id);
      await loadGames();
    });
  }

  function checkNow() {
    setCheckStarting(true);
    return guarded(async () => {
      try {
        publishGames(await gamesCheck(true));
      } finally {
        setCheckStarting(false);
      }
    });
  }

  function handleOpenPage(id: number) {
    gameOpenPage(id).catch((err) => setError(userMessage(err)));
  }

  function reloadLibrary() {
    return loadGames()
      .then(() => undefined)
      .catch((err) => setError(userMessage(err)));
  }

  useEffect(() => {
    reloadGames = reloadLibrary;
  });

  useEffect(
    () => () => {
      reloadGames = null;
    },
    [],
  );

  useEffect(() => {
    if (merges.error === null) return;
    setError(merges.error);
    updateMerges(() => ({ error: null }));
  }, [merges.error]);

  function startMerge({ ids, keptId }: GameMergeChoice) {
    setMergeIds(null);
    const key = `game-merge:${ids.join(",")}`;
    if (mergeQueue.entries.some((item) => item.key === key)) return;
    if (mergeQueue.entries.some((item) => item.ids.some((id) => ids.includes(id)))) {
      setError("Одна из этих карточек уже объединяется — дождись конца или нажми «Отменить»");
      return;
    }
    const survivor = games.find((game) => game.id === ids[0]);
    const kept = games.find((game) => game.id === keptId);
    const entry: PendingMerge = { key, ids, keptId, text: toastText(survivor, kept), startedAt: Date.now() };
    setError(null);
    updateMerges(({ entries }) => ({ entries: [...entries, entry] }));
    scheduleMerge(entry, MERGE_DELAY_MS);
  }

  function holdMerge(entry: PendingMerge, held: boolean) {
    if (!pendingKeys().has(entry.key)) return;
    if (held) {
      scheduleMerge(entry, MERGE_HOLD_MS);
      return;
    }
    const next = { ...entry, startedAt: Date.now() };
    updateMerges(({ entries }) => ({ entries: entries.map((item) => (item.key === entry.key ? next : item)) }));
    scheduleMerge(next, MERGE_DELAY_MS);
  }

  function undoMerge(entry: PendingMerge) {
    cancel(entry.key);
    updateMerges(({ entries }) => ({ entries: entries.filter((item) => item.key !== entry.key) }));
  }

  function markDistinct(ids: number[]) {
    setMergeIds(null);
    gameMarkDistinct(ids)
      .then(reloadLibrary)
      .catch((err) => setError(userMessage(err)));
  }

  async function confirmPermanent(ask: PermanentAsk) {
    setMergeBusy(true);
    updateMerges(() => ({ permanent: null }));
    try {
      await runMerge(ask, ask.path);
    } finally {
      setMergeBusy(false);
    }
  }

  function openVersions(id: number) {
    const group = badgeGroups.current.get(id);
    if (group) setMergeIds(group.ids);
  }

  function openMenu(id: number, anchor: Rect) {
    setSelected(id);
    setMenu({ id, anchor });
  }

  function toggleOpen(id: number) {
    if (openId === id) {
      closePanel();
      return;
    }
    if (openId === null) pendingScrollRef.current = bodyRef.current?.scrollTop ?? 0;
    setSelected(id);
    setOpenId(id);
  }

  function closePanel() {
    if (openId === null) return;
    setCoverDrop(null);
    onCloseGame();
  }

  function filterByTag(name: string) {
    setTags([name]);
    setStatus("all");
    resetFilters();
    closePanel();
  }

  const badgeGroups = useRef(new Map<number, GameVersionGroup>());
  const cardActions = useRef({ toggleOpen, handleRate, handleFavorite, openMenu, handleLaunch, handleOpenPage, openVersions });
  cardActions.current = { toggleOpen, handleRate, handleFavorite, openMenu, handleLaunch, handleOpenPage, openVersions };
  const onCardSelect = useCallback((id: number) => cardActions.current.toggleOpen(id), []);
  const onCardRate = useCallback((id: number, rating: number) => cardActions.current.handleRate(id, rating), []);
  const onCardFavorite = useCallback((id: number, favorite: boolean) => cardActions.current.handleFavorite(id, favorite), []);
  const onCardMenu = useCallback((id: number, anchor: Rect) => cardActions.current.openMenu(id, anchor), []);
  const onCardLaunch = useCallback((id: number) => cardActions.current.handleLaunch(id), []);
  const onCardOpenPage = useCallback((id: number) => cardActions.current.handleOpenPage(id), []);
  const onCardVersions = useCallback((id: number) => cardActions.current.openVersions(id), []);

  useEffect(() => {
    if (highlightId === null) return;
    const target = games.find((game) => game.id === highlightId);
    if (!target) return;
    if (openId === null) pendingScrollRef.current = bodyRef.current?.scrollTop ?? 0;
    const pocket = pocketOf(target);
    setStatus((current) => pocket ?? (current === "gone" || current === "wish" ? "all" : current));
    setSelected(highlightId);
    setOpenId(highlightId);
    onHighlightConsumed();
  }, [highlightId, games, openId, setStatus, setOpenId, onHighlightConsumed]);

  useEffect(() => {
    if (dialog && !games.some((game) => game.id === dialog.id)) setDialog(null);
    if (menu && !games.some((game) => game.id === menu.id)) setMenu(null);
    if (mergeIds && !mergeIds.every((id) => games.some((game) => game.id === id))) setMergeIds(null);
    if (pickFor !== null && !games.some((game) => game.id === pickFor)) setPickFor(null);
  }, [games, dialog, menu, mergeIds, pickFor]);

  const pendingIds = useMemo(() => new Set(pendingMerges.flatMap((item) => item.ids)), [pendingMerges]);

  const visibleGames = useMemo(() => {
    if (pendingMerges.length === 0) return games;
    const byId = new Map(games.map((game) => [game.id, game]));
    const hidden = new Set<number>();
    const patches = new Map<number, Partial<Game>>();
    for (const item of pendingMerges) {
      item.ids.slice(1).forEach((id) => hidden.add(id));
      const kept = byId.get(item.keptId);
      const survivor = byId.get(item.ids[0]);
      if (kept && survivor && item.keptId !== item.ids[0]) {
        patches.set(item.ids[0], {
          folderPath: kept.folderPath,
          folderName: kept.folderName,
          versionInstalled: kept.versionInstalled,
          sizeBytes: kept.sizeBytes,
          exePath: kept.exePath,
          hasUpdate: survivor.hasUpdate && (survivor.source !== "f95" || (isVersionNumber(survivor.siteVersion ?? "") && survivor.siteVersion !== kept.versionInstalled)),
        });
      }
    }
    return games
      .filter((game) => !hidden.has(game.id))
      .map((game) => (patches.has(game.id) ? { ...game, ...patches.get(game.id) } : game));
  }, [games, pendingMerges]);

  const gamesById = useMemo(() => new Map(games.map((game) => [game.id, game])), [games]);
  const groups = useMemo(
    () => openGroups(versions, pendingIds, new Set(games.map((game) => game.id))),
    [versions, pendingIds, games],
  );
  const badges = useMemo(() => newestIds(groups), [groups]);
  badgeGroups.current = badges;

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (document.querySelector(".modal-backdrop")) return;
      const active = document.activeElement;
      const typing = active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement;

      if (e.key === "Escape") {
        if (menu) {
          setMenu(null);
          return;
        }
        if (typing) return;
        if (openId !== null) {
          closePanel();
          return;
        }
        if (picked.size > 0) {
          setPicked(new Set());
          return;
        }
        if (selected === null) return;
        setSelected(null);
        const card = document.querySelector<HTMLElement>(".game-card-open:focus");
        card?.blur();
        return;
      }

      if (e.key === "F5") {
        e.preventDefault();
        if (root) refresh();
        return;
      }

      if (e.key !== "F2" || selected === null || typing) return;
      e.preventDefault();
      if (openId !== selected) toggleOpen(selected);
    }
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [selected, openId, menu, root, picked]);

  useEffect(() => {
    if (status !== "wish") setPicked((current) => (current.size === 0 ? current : new Set()));
  }, [status]);

  const goneCount = useMemo(() => visibleGames.filter((game) => pocketOf(game) === "gone").length, [visibleGames]);
  const allCount = useMemo(() => visibleGames.filter((game) => inPool(game, "all")).length, [visibleGames]);
  const pool = useMemo(() => visibleGames.filter((game) => inPool(game, status)), [visibleGames, status]);

  useEffect(() => {
    if (status === "gone" && goneCount === 0) setStatus("all");
  }, [status, goneCount]);

  const catalog = useMemo(() => tagRows(games, games), [games]);
  const ownCounts = useMemo(() => ownTagCounts(games), [games]);

  useEffect(() => {
    if (tags.length === 0) return;
    const kept = keepPresentTags(
      tags,
      games.filter((game) => inPool(game, status)),
    );
    if (kept !== tags) setTags(kept);
  }, [games, status, tags]);

  const statusCounts = useMemo(() => {
    const counts = new Map<GameStatus, number>();
    visibleGames.forEach((game) => {
      const pocket = pocketOf(game);
      if (pocket !== "gone") counts.set(game.status, (counts.get(game.status) ?? 0) + 1);
    });
    return counts;
  }, [visibleGames]);

  const inWish = status === "wish";
  const order = inWish ? wishOrder : libraryOrder;
  const rateOn = inWish ? null : rateFilter;
  const favoriteOn = !inWish && favoriteOnly;

  const { matched, engines, engineTotal, unratedCount, ratedCount } = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const base = pool.filter((game) => {
      if (status !== "all" && status !== "gone" && status !== "wish" && game.status !== status) return false;
      if (!hasAllTags(game, tags)) return false;
      if (favoriteOn && !game.favorite) return false;
      if (needle && !matchesNeedle(game, needle)) return false;
      return true;
    });
    const byEngine = base.filter((game) => engine === null || game.engine === engine);
    const byRate = base.filter((game) => matchesRate(game.rating, rateOn));
    return {
      matched: byEngine.filter((game) => matchesRate(game.rating, rateOn)),
      engines: engineCounts(byRate, engine),
      engineTotal: byRate.length,
      unratedCount: byEngine.filter((game) => game.rating === 0).length,
      ratedCount: typeof rateOn === "number" ? byEngine.filter((game) => game.rating >= rateOn).length : 0,
    };
  }, [pool, status, tags, query, rateOn, engine, favoriteOn]);

  const poolTagRows = useMemo(() => tagRows(pool, matched), [pool, matched]);

  const byDate = order.key === "launch" || order.key === "added";

  useEffect(() => {
    if (!byDate) return;
    const now = new Date();
    const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime() - now.getTime();
    const refresh = () => setToday(new Date().toDateString());
    const timer = window.setTimeout(refresh, next + 1000);
    window.addEventListener("focus", refresh);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [byDate, today]);

  const blocks = useMemo(() => {
    if (order.key === "added") {
      return dateGroups(matched, new Date(), (game) => (inWish ? game.wishedAt : game.addedAt), "Без даты", order.flip);
    }
    if (order.key === "launch") {
      return dateGroups(
        matched,
        new Date(),
        (game) => {
          const from = launchedFrom.current.get(game.id);
          return from && (runs.has(game.id) || !from.seen) ? from.at : game.lastLaunchedAt;
        },
        "Не запускал",
        order.flip,
      );
    }
    return [{ key: "all", label: "", items: sortGames(matched, order) }];
  }, [order, inWish, matched, today, runs]);

  const shown = useMemo(() => blocks.flatMap((block) => block.items), [blocks]);

  useEffect(() => {
    for (const [id, from] of launchedFrom.current) {
      if (runs.has(id)) from.seen = true;
      else if (from.seen) launchedFrom.current.delete(id);
    }
  }, [runs]);

  useEffect(() => writeStored(ORDER_KEY, libraryOrder), [libraryOrder]);
  useEffect(() => writeStored(WISH_ORDER_KEY, wishOrder), [wishOrder]);

  const activeFilters = (rateOn !== null ? 1 : 0) + (engine !== null ? 1 : 0) + (favoriteOn ? 1 : 0);
  const filterBadge = activeFilters + tags.length;

  useLayoutEffect(() => {
    const container = shelfTabsRef.current;
    const activeEl = shelfTabRefs.current[status];
    if (!container || !activeEl) {
      setShelfBar((prev) => (prev.ready ? { ...prev, ready: false } : prev));
      return;
    }

    const measure = () => {
      const left = activeEl.offsetLeft;
      const width = activeEl.offsetWidth;
      setShelfBar((prev) =>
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
  }, [status, root, games.length, allCount, statusCounts, goneCount]);

  useEffect(() => {
    if (!shelfBar.ready || shelfBarAnimated) return;
    const frame = requestAnimationFrame(() => setShelfBarAnimated(true));
    return () => cancelAnimationFrame(frame);
  }, [shelfBar.ready, shelfBarAnimated]);

  function resetFilters() {
    setRateFilter(null);
    setFavoriteOnly(false);
    setEngine(null);
  }

  const openGame = openId === null ? null : (games.find((game) => game.id === openId) ?? null);

  useEffect(() => {
    if (loaded && openId !== null && openGame === null) setOpenId(null);
  }, [loaded, openId, openGame, setOpenId]);

  useLayoutEffect(() => {
    const prev = prevOpenIdRef.current;
    prevOpenIdRef.current = openId;
    if (openId !== null) {
      screenRef.current?.focus({ preventScroll: true });
      return;
    }
    if (prev !== null) {
      setCoverDrop(null);
      if (shown.length === 0) {
        pendingScrollRef.current = null;
        setReturningId(null);
        return;
      }
      let raf = 0;
      let tries = 0;
      const focusReturned = () => {
        if (pendingScrollRef.current !== null && tries < 4) {
          tries += 1;
          raf = requestAnimationFrame(focusReturned);
          return;
        }
        document.querySelector<HTMLElement>(`.games-grid .game-card[data-game-id="${prev}"] .game-card-open`)?.focus({ preventScroll: true });
        setReturningId((cur) => (cur === prev ? null : cur));
      };
      raf = requestAnimationFrame(focusReturned);
      return () => cancelAnimationFrame(raf);
    }
  }, [openId]);

  const searching = query.trim() !== "";
  const statusLabel = status === "all" || status === "gone" ? "" : STATUS_LABELS[status];
  const menuGame = menu === null ? null : (games.find((g) => g.id === menu.id) ?? null);
  const dialogGame = dialog === null ? null : (games.find((g) => g.id === dialog.id) ?? null);
  const waitingMerges = pendingMerges.filter((entry) => !entry.running);
  const toastStack =
    waitingMerges.length > 0 || folderOffer !== null || joinOffer !== null
      ? document.querySelector(".delete-toast-stack")
      : null;

  function nothingText() {
    const needle = query.trim();
    const filters = [
      status === "gone" ? "без папки" : status === "wish" ? "в «Хочу»" : status !== "all" ? `со статусом «${statusLabel}»` : "",
      tags.length > 0 ? tagsSummary(tags) : "",
      engine ? `на движке ${engine}` : "",
      rateOn === null ? "" : rateOn === "none" ? "без оценки" : `с оценкой от ${rateOn}`,
    ]
      .filter(Boolean)
      .join(" и ");
    if (needle) return filters ? `Среди игр ${filters} нет «${needle}».` : `Среди игр нет «${needle}».`;
    return `Нет игр ${filters}.`;
  }

  const filtered = status !== "all" || tags.length > 0 || activeFilters > 0;

  const emptyNode =
    pool.length === 0 && status === "all" ? (
      <GamesEmpty
        icon="gamepad"
        title="Здесь пока пусто"
        text={`Перетащи сюда архив, файл игры .exe или папку с игрой — или положи папку в ${root}, карточка появится сама`}
      />
    ) : (
      <GamesEmpty
        icon="search"
        title="Ничего не нашлось"
        text={nothingText()}
        action={
          filtered
            ? {
                label: "Сбросить фильтры",
                onClick: () => {
                  setStatus("all");
                  setTags([]);
                  resetFilters();
                },
              }
            : undefined
        }
      />
    );

  const picking = pickedGames.length > 0;
  const renderGameCard = useCallback(
    (game: Game) => (
      <GameCard
        key={game.id}
        game={game}
        selected={selected === game.id}
        open={game.id === openId}
        onSelect={onCardSelect}
        onRate={onCardRate}
        onFavorite={onCardFavorite}
        onMenu={onCardMenu}
        onLaunch={onCardLaunch}
        onOpenPage={onCardOpenPage}
        newVersion={badges.has(game.id)}
        onVersions={onCardVersions}
        run={runs.get(game.id)?.phase}
        runStartedAt={runs.get(game.id)?.startedAt}
        pickable={inWish && canDownload(game)}
        picked={picked.has(game.id)}
        picking={picking}
        onPick={onCardPick}
        progress={queued.get(game.id)}
      />
    ),
    [
      selected,
      openId,
      onCardSelect,
      onCardRate,
      onCardFavorite,
      onCardMenu,
      onCardLaunch,
      onCardOpenPage,
      badges,
      onCardVersions,
      runs,
      inWish,
      picked,
      picking,
      onCardPick,
      queued,
    ],
  );

  const gridNode = (
    <VirtualGamesGrid
      blocks={blocks}
      totalCount={shown.length}
      scrollRef={bodyRef}
      isWish={inWish}
      active={openGame === null}
      pinnedId={selected ?? returningId}
      pendingScrollTop={pendingScrollRef}
      renderCard={renderGameCard}
    />
  );

  const gamesNode = shown.length === 0 ? emptyNode : gridNode;

  return (
    <>
      <div
        className={dropping ? "main games-main drop-target" : "main games-main"}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        <div className="games-body" ref={bodyRef} hidden={openGame !== null}>
          {root && games.length > 0 ? (
            <div className="app-head app-head-games">
              <div className="games-shelf">
                <div className="shelf-bar-row">
                  <div ref={shelfTabsRef} className="shelf-tabs" role="navigation" aria-label="Статусы игр">
                    <button
                      ref={(el) => {
                        shelfTabRefs.current.all = el;
                      }}
                      type="button"
                      className={"shelf-tab" + (status === "all" ? " active" : "")}
                      aria-current={status === "all" ? "page" : undefined}
                      onClick={() => setStatus("all")}
                    >
                      <span className="shelf-tab-label">Все</span>
                      <span className="shelf-cnt">{allCount}</span>
                    </button>
                    {STATUS_TILES.map((value) => {
                      const active = status === value;
                      const count = statusCounts.get(value) ?? 0;
                      return (
                        <button
                          key={value}
                          ref={(el) => {
                            shelfTabRefs.current[value] = el;
                          }}
                          type="button"
                          className={"shelf-tab" + (active ? " active" : "")}
                          aria-current={active ? "page" : undefined}
                          onClick={() => setStatus(value)}
                        >
                          <span
                            className="games-shelf-dot"
                            style={{ "--dot-col": STATUS_COLOR[value] } as React.CSSProperties}
                            aria-hidden="true"
                          />
                          <span className="shelf-tab-label">{STATUS_LABELS[value]}</span>
                          <span className="shelf-cnt">{count}</span>
                        </button>
                      );
                    })}
                    {goneCount > 0 ? (
                      <button
                        ref={(el) => {
                          shelfTabRefs.current.gone = el;
                        }}
                        type="button"
                        className={"shelf-tab" + (status === "gone" ? " active" : "")}
                        aria-current={status === "gone" ? "page" : undefined}
                        onClick={() => setStatus("gone")}
                      >
                        <span
                          className="games-shelf-dot"
                          style={{ "--dot-col": STATUS_COLOR.gone } as React.CSSProperties}
                          aria-hidden="true"
                        />
                        <span className="shelf-tab-label">Без папки</span>
                        <span className="shelf-cnt">{goneCount}</span>
                      </button>
                    ) : null}
                    <span
                      className={shelfBarAnimated ? "shelf-bar animated" : "shelf-bar"}
                      aria-hidden="true"
                      style={
                        shelfBar.ready
                          ? ({
                              width: `${shelfBar.width}px`,
                              transform: `translateX(${shelfBar.left}px)`,
                              "--shelf-bar-col": STATUS_COLOR[status],
                            } as React.CSSProperties)
                          : { opacity: 0 }
                      }
                    />
                  </div>

                  <div className="shelf-right">
                    {searching ? (
                      <div className="shelf-search-pill">
                        <button type="button" className="shelf-search-open" title="Открыть поиск" onClick={onOpenSearch}>
                          <Icon name="search" />
                          <span className="shelf-search-text">{query.trim()}</span>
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

                    <button
                      type="button"
                      id="games-filter-btn"
                      className={"games-filter-btn" + (filtersOpen ? " open" : "") + (filterBadge > 0 ? " active" : "")}
                      aria-haspopup="dialog"
                      aria-expanded={filtersOpen}
                      aria-label={
                        filterBadge > 0
                          ? `Фильтры, ${filterBadge} ${pluralizeRu(filterBadge, ["включён", "включены", "включено"])}`
                          : "Фильтры"
                      }
                      onClick={() => setFiltersOpen((current) => !current)}
                    >
                      <Icon name="sliders" />
                      <span>Фильтры</span>
                      {filterBadge > 0 ? <span className="games-filter-badge">{filterBadge}</span> : null}
                    </button>
                  </div>
                </div>

                {tags.length > 0 ? (
                  <div className="games-active-tags" role="group" aria-label="Выбранные теги">
                    {tags.map((name) => {
                      const row = poolTagRows.find((r) => r.name === name);
                      return (
                        <button
                          key={name}
                          type="button"
                          className={"games-active-tag" + (row?.forum ? " forum" : "")}
                          aria-label={`Убрать тег «${name}»`}
                          onClick={() => setTags((current) => toggleTag(current, name))}
                        >
                          {row?.forum ? <Icon name="globe" className="gtag-globe" /> : null}
                          <span>{name}</span>
                          <Icon name="close" className="games-active-tag-x" />
                        </button>
                      );
                    })}
                  </div>
                ) : null}

                <RateOfferBar games={games} onNotMine={(id) => handleStatus(id, "disliked")} />
              </div>
            </div>
          ) : null}

          {(root && !rootAvailable) || error || groups.length > 0 ? (
            <div className="games-notes">
              {groups.length > 0 ? (
                <GameVersionsNote
                  group={groups[0]}
                  others={groups.length - 1}
                  games={gamesById}
                  onCompare={() => setMergeIds(groups[0].ids)}
                />
              ) : null}
              {root && !rootAvailable ? (
                <ShowcaseNote
                  icon="alert"
                  className="games-note-warn"
                  action={{ label: "Выбрать папку", icon: "folder", onClick: pickRoot }}
                >
                  Папка {root} сейчас недоступна — карточки сохранены.
                </ShowcaseNote>
              ) : null}
              {error ? (
                <ShowcaseNote icon="alert" className="games-note-danger">
                  {error}
                </ShowcaseNote>
              ) : null}
            </div>
          ) : null}

          {!loaded ? null : !root ? (
            <GamesEmpty
              icon="folder"
              title="Выбери папку с играми"
              text="Каждая игра из неё станет карточкой, новые папки Booked заметит сам."
              action={{ label: "Выбрать папку", icon: "folder", disabled: busy, onClick: pickRoot }}
            />
          ) : searching ? (
            <div className={"games-search" + (bookmarkHits.length > 0 ? " with-hits" : "")}>
              <div className="games-search-col">
                <div className="games-search-head">
                  <span className="band-head">
                    Игры <span className="band-head-count">{shown.length}</span>
                  </span>
                  {scanning ? <span className="games-scan-note">Ищу игры в папке…</span> : null}
                </div>
                <div key={status} className="games-grid-enter">
                  {gamesNode}
                </div>
              </div>
              {bookmarkHits.length > 0 ? (
                <section className="games-search-col" aria-label="Найденные закладки">
                  <div className="games-search-head">
                    <span className="band-head">
                      Закладки <span className="band-head-count">{bookmarkHits.length}</span>
                    </span>
                    <button type="button" className="link-button" onClick={onGoToBookmarks}>
                      Показать все
                      <Icon name="arrow-right" className="link-button-chevron" />
                    </button>
                  </div>
                  <div className="games-hits">
                    {bookmarkHits.slice(0, 8).map((bookmark) => {
                      const host = hostOf(bookmark.url);
                      return (
                        <button
                          key={bookmark.id}
                          type="button"
                          className="games-hit"
                          onClick={() => onOpenBookmark(bookmark)}
                        >
                          <span className="games-hit-mark" aria-hidden="true">
                            {host.charAt(0).toUpperCase() || "?"}
                          </span>
                          <span className="games-hit-text">
                            <span className="games-hit-title">{bookmark.title}</span>
                            <span className="games-hit-host">{host}</span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </section>
              ) : null}
            </div>
          ) : (
            <div key={status} className="games-grid-enter">
              {gamesNode}
            </div>
          )}
        </div>
        {openGame ? null : pickedGames.length > 0 ? (
          <div className="gdl-cap">
            <button
              type="button"
              className="gdl-cap-go"
              onClick={() => {
                const ids = pickedGames.map((game) => game.id);
                setPicked(new Set());
                addDownloads(ids).catch((err) => setError(userMessage(err)));
              }}
            >
              <Icon name="download" />
              {downloadButtonLabel(pickedGames.length, selectedWeight(pickedGames, picked))}
            </button>
            <button type="button" className="gdl-cap-x" aria-label="Снять выбор" onClick={() => setPicked(new Set())}>
              <Icon name="close" />
            </button>
          </div>
        ) : root ? (
          <div className="floating-dock" role="toolbar" aria-label="Действия с играми">
            <button
              type="button"
              className="dock-primary"
              onClick={() => pickArchive()}
              disabled={importing}
            >
              <Icon name="plus" />
              <span>Добавить</span>
            </button>
            {status === "wish" ? null : (
              <button
                type="button"
                className="dock-ghost dock-check"
                title="Проверить обновления"
                onClick={checkNow}
                disabled={busy || checking !== null}
                aria-busy={checking !== null || checkStarting}
                data-checking={checking !== null || checkStarting ? "true" : undefined}
                style={
                  checking !== null && checking.total > 0
                    ? ({ "--check-pct": Math.min(1, Math.max(0, checking.current / checking.total)) } as CSSProperties)
                    : undefined
                }
              >
                <span className="dock-check-fill" aria-hidden="true" />
                <span className="dock-check-inner">
                  <Icon name="spark" />
                  <span>{checking ? `Проверяю ${checking.current} из ${checking.total}` : "Проверить"}</span>
                </span>
              </button>
            )}
          </div>
        ) : null}
        <div className="gdl-stack">
          <ImportPocket />
          <GameDownloads snapshot={downloads} games={games} />
        </div>
        {openGame ? (
          <div ref={screenRef} className="game-screen" tabIndex={-1}>
            <GamePanel
              key={openGame.id}
              game={openGame}
              catalog={catalog}
              pendingImage={coverDrop?.id === openGame.id ? coverDrop.image : undefined}
              onChanged={reloadLibrary}
              onError={(err) => setError(userMessage(err))}
              busy={busy}
              running={runs.has(openGame.id)}
              runStartedAt={runs.get(openGame.id)?.startedAt}
              onStatus={(next) => handleStatus(openGame.id, next)}
              onSave={(url) => handleSetPage(openGame.id, url)}
              onOpen={() => handleOpenPage(openGame.id)}
              onSkip={() => handleSkipVersion(openGame.id)}
              onClose={closePanel}
              onDownload={() => {
                if (canDownload(openGame)) {
                  addDownloads([openGame.id]).catch((err) => setError(userMessage(err)));
                  return;
                }
                const post = downloadPostIndex(openGame.downloadLinks);
                (post >= 0 ? gameOpenDownload(openGame.id, post) : gameOpenPage(openGame.id)).catch((err) =>
                  setError(userMessage(err)),
                );
              }}
              onUnpack={root ? () => pickArchive({ id: openGame.id, update: false }) : undefined}
              onLaunch={() => void handleLaunch(openGame.id)}
              onOpenFolder={
                openGame.folderPath
                  ? () => {
                      revealItemInDir(openGame.folderPath!).catch((err) => setError(userMessage(err)));
                    }
                  : undefined
              }
              onPickExe={openGame.folderPath !== null ? () => setDialog({ id: openGame.id, kind: "exe" }) : undefined}
              onNewVersion={() => setPickFor(openGame.id)}
              onDeleteFolder={openGame.folderPath !== null ? () => setDialog({ id: openGame.id, kind: "folder" }) : undefined}
              onForget={() => setDialog({ id: openGame.id, kind: "forget" })}
              onWishRemove={() => void leaveWish(openGame.id, false)}
              onWishDislike={() => void leaveWish(openGame.id, true)}
              onFilterTag={filterByTag}
            />
          </div>
        ) : null}
      </div>

      {menu && menuGame ? (
        <ContextMenu
          groups={pocketOf(menuGame) === "wish" ? buildWishMenu({
            onOpenThread: () => handleOpenPage(menuGame.id),
            onRemove: () => leaveWish(menuGame.id, false),
            onDislike: () => leaveWish(menuGame.id, true),
          }) : buildGameMenu({
            installed: menuGame.folderPath !== null,
            running: runs.has(menuGame.id),
            onLaunch: () => handleLaunch(menuGame.id),
            onPickExe: () => setDialog({ id: menuGame.id, kind: "exe" }),
            onNewVersion: () => setPickFor(menuGame.id),
            onDeleteFolder: () => setDialog({ id: menuGame.id, kind: "folder" }),
            onForget: () => setDialog({ id: menuGame.id, kind: "forget" }),
          })}
          anchor={menu.anchor}
          ariaLabel={`Меню игры ${menuGame.title}`}
          onClose={() => setMenu(null)}
        />
      ) : null}

      {filtersOpen && root ? (
        <GamesFilterPopover
          anchorId="games-filter-btn"
          orders={inWish ? WISH_ORDERS : LIBRARY_ORDERS}
          order={order}
          onOrder={(key) => (inWish ? setWishOrder : setLibraryOrder)((current) => nextOrder(current, key))}
          rate={inWish ? undefined : rateFilter}
          rated={ratedCount}
          unrated={unratedCount}
          onRate={setRateFilter}
          favorite={favoriteOnly}
          onFavorite={setFavoriteOnly}
          engines={engines}
          engineTotal={engineTotal}
          engine={engine}
          onEngine={setEngine}
          tagRows={poolTagRows}
          selectedTags={tags}
          onToggleTag={(name) => setTags((current) => toggleTag(current, name))}
          onDictionary={() => {
            setFiltersOpen(false);
            setDictOpen(true);
          }}
          onReset={() => {
            resetFilters();
            setTags([]);
          }}
          onClose={(restoreFocus) => {
            setFiltersOpen(false);
            if (restoreFocus) document.getElementById("games-filter-btn")?.focus();
          }}
        />
      ) : null}

      {mergeIds ? (
        <Modal onClose={() => setMergeIds(null)} titleId="game-merge-title">
          <GameMergeDialog
            ids={mergeIds}
            games={gamesById}
            titleId="game-merge-title"
            busy={mergeBusy}
            onClose={() => setMergeIds(null)}
            onDistinct={markDistinct}
            onMerge={startMerge}
          />
        </Modal>
      ) : pickFor !== null && gamesById.has(pickFor) ? (
        <Modal onClose={() => setPickFor(null)} titleId="game-pick-title">
          <GameVersionPick
            game={gamesById.get(pickFor) as Game}
            games={visibleGames.filter((game) => !pendingIds.has(game.id) && pocketOf(game) !== "wish")}
            titleId="game-pick-title"
            onClose={() => setPickFor(null)}
            onPick={(oldId) => {
              const current = pickFor;
              setPickFor(null);
              setMergeIds([oldId, current]);
            }}
          />
        </Modal>
      ) : permanent ? (
        <Modal onClose={() => !mergeBusy && updateMerges(() => ({ permanent: null }))} titleId="game-permanent-title">
          <GameMergePermanentDialog
            folder={permanent.folder}
            bytes={permanent.bytes}
            titleId="game-permanent-title"
            busy={mergeBusy}
            onClose={() => !mergeBusy && updateMerges(() => ({ permanent: null }))}
            onConfirm={() => confirmPermanent(permanent)}
          />
        </Modal>
      ) : null}

      {toastStack
        ? createPortal(
            <>
              {waitingMerges.map((entry) => (
                <GameMergeToast
                  key={entry.key}
                  text={entry.text}
                  delayMs={MERGE_DELAY_MS}
                  startedAt={entry.startedAt}
                  onHold={(held) => holdMerge(entry, held)}
                  onUndo={() => undoMerge(entry)}
                />
              ))}
              {folderOffer ? (
                <GameOfferToast
                  key={folderOffer.key}
                  text={folderOffer.text}
                  action={{ label: "Удалить", icon: "trash" }}
                  onAction={() => {
                    setFolderOffer(null);
                    void confirmDeleteFolder(folderOffer.id);
                  }}
                  onDone={() => setFolderOffer(null)}
                />
              ) : null}
              {joinOffer ? (
                <GameOfferToast
                  key={joinOffer.key}
                  text={joinOffer.text}
                  action={{ label: "Склеить", icon: "link" }}
                  onAction={() => joinWish(joinOffer)}
                  onDone={() => setJoinOffer(null)}
                />
              ) : null}
            </>,
            toastStack,
          )
        : null}

      {dictOpen ? (
        <Modal onClose={() => setDictOpen(false)} titleId="game-tag-dict-title">
          <GameTagDictionary titleId="game-tag-dict-title" rows={catalog} own={ownCounts} onClose={() => setDictOpen(false)} />
        </Modal>
      ) : null}

      {dialog && dialogGame ? (
        <Modal onClose={() => setDialog(null)} titleId="game-dialog-title">
          {dialog.kind === "exe" ? (
            <GameExeDialog
              game={dialogGame}
              titleId="game-dialog-title"
              onClose={() => setDialog(null)}
              onPick={(path) => handlePickExe(dialogGame.id, path)}
            />
          ) : (
            <GameDeleteDialog
              game={dialogGame}
              mode={dialog.kind}
              titleId="game-dialog-title"
              onClose={() => setDialog(null)}
              onConfirm={() =>
                dialog.kind === "folder" ? confirmDeleteFolder(dialogGame.id) : confirmForget(dialogGame.id)
              }
            />
          )}
        </Modal>
      ) : null}
    </>
  );
}
