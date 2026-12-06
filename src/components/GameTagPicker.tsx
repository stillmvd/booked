import { useEffect, useId, useMemo, useRef, useState } from "react";

import { findTagName, pickerRows } from "../lib/gameTags";
import type { TagRow } from "../lib/gameTags";
import { Icon } from "./Icon";

interface GameTagPickerProps {
  catalog: TagRow[];
  mine: string[];
  forum: string[];
  onChange: (mine: string[]) => void;
  onFilter?: (name: string) => void;
}

const CREATE = "\u0000create";
const POP_LIMIT = 12;

export function GameTagPicker({ catalog, mine, forum, onChange, onFilter }: GameTagPickerProps) {
  const baseId = useId();
  const wrapRef = useRef<HTMLDivElement>(null);
  const addBtnRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState<string | null>(null);

  const ownTags = useMemo(() => mine.filter((name) => !forum.includes(name)), [mine, forum]);
  const allRows = useMemo(() => pickerRows(catalog, mine, forum), [catalog, mine, forum]);
  const available = useMemo(
    () => allRows.filter((row) => !mine.includes(row.name) && !forum.includes(row.name) && !row.forum),
    [allRows, mine, forum],
  );

  const trimmed = query.trim();
  const needle = trimmed.toLowerCase();
  const suggestions = useMemo(() => {
    if (needle === "") return available.slice(0, POP_LIMIT);
    return available.filter((row) => row.name.toLowerCase().includes(needle));
  }, [available, needle]);

  const exact = findTagName(allRows, query);
  const canCreate = needle !== "" && exact === null;
  const keys = [...suggestions.map((row) => row.name), ...(canCreate ? [CREATE] : [])];
  const current = active !== null && keys.includes(active) ? active : null;

  function closePop(restoreFocus: boolean) {
    setOpen(false);
    setQuery("");
    setActive(null);
    if (restoreFocus) requestAnimationFrame(() => addBtnRef.current?.focus());
  }

  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(() => inputRef.current?.focus());

    function handlePointerDown(e: PointerEvent) {
      if (wrapRef.current?.contains(e.target as Node)) return;
      closePop(false);
    }

    function handleKeyDown(e: KeyboardEvent) {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      closePop(true);
    }

    document.addEventListener("pointerdown", handlePointerDown, true);
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("pointerdown", handlePointerDown, true);
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [open]);

  function add(name: string) {
    if (!mine.includes(name) && !forum.includes(name)) {
      onChange([...mine, name]);
    }
    closePop(true);
  }

  function remove(name: string) {
    onChange(mine.filter((item) => item !== name));
  }

  function create() {
    if (!canCreate) return;
    add(trimmed);
  }

  function optionId(key: string) {
    return `${baseId}-${key === CREATE ? "create" : keys.indexOf(key)}`;
  }

  function move(step: number) {
    if (keys.length === 0) return;
    const index = current === null ? (step > 0 ? 0 : keys.length - 1) : (keys.indexOf(current) + step + keys.length) % keys.length;
    const key = keys[index];
    setActive(key);
    requestAnimationFrame(() => document.getElementById(optionId(key))?.scrollIntoView({ block: "nearest" }));
  }

  function onInputKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      move(1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      move(-1);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (current === CREATE) create();
      else if (current !== null) add(current);
      else if (exact !== null && available.some((row) => row.name === exact)) add(exact);
      else if (canCreate) create();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closePop(true);
    }
  }

  return (
    <div className="gtag-picker">
      <div className="gtag-chips" role="group" aria-label="Теги игры">
        {forum.map((name) => (
          <button
            key={name}
            type="button"
            className="gtag-chip forum"
            title={onFilter ? `Показать игры с тегом «${name}»` : undefined}
            onClick={() => onFilter?.(name)}
          >
            <span className="gtag-chip-icon">
              <Icon name="globe" />
            </span>
            <span className="gtag-chip-name">{name}</span>
          </button>
        ))}

        {ownTags.map((name) => (
          <span key={name} className="gtag-chip own">
            <button
              type="button"
              className="gtag-chip-label"
              title={onFilter ? `Показать игры с тегом «${name}»` : undefined}
              onClick={() => onFilter?.(name)}
            >
              {name}
            </button>
            <button
              type="button"
              className="gtag-chip-x"
              aria-label={`Убрать тег «${name}»`}
              title="Убрать тег"
              onClick={() => remove(name)}
            >
              <Icon name="close" />
            </button>
          </span>
        ))}

        <div ref={wrapRef} className="gtag-add-wrap">
          <button
            ref={addBtnRef}
            type="button"
            className="gtag-add-btn"
            aria-expanded={open}
            aria-haspopup="dialog"
            onClick={() => {
              if (open) closePop(false);
              else setOpen(true);
            }}
          >
            <Icon name="plus" />
            <span>Тег</span>
          </button>

          {open ? (
            <div className="pop-island gtag-add-pop" role="dialog" aria-label="Добавить тег">
              <input
                ref={inputRef}
                type="text"
                className="gtag-pop-input"
                aria-label="Найти или создать тег"
                aria-activedescendant={current !== null ? optionId(current) : undefined}
                placeholder="Найти или создать тег"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setActive(null);
                }}
                onKeyDown={onInputKeyDown}
              />
              {suggestions.length > 0 || canCreate ? (
                <div className="gtag-pop-list" role="listbox" aria-label="Подходящие теги">
                  {canCreate ? (
                    <button
                      type="button"
                      id={optionId(CREATE)}
                      role="option"
                      aria-selected={current === CREATE}
                      className={"pop-row" + (current === CREATE ? " active" : "")}
                      onClick={create}
                    >
                      <Icon name="plus" />
                      <span>Создать «{trimmed}»</span>
                    </button>
                  ) : null}
                  {suggestions.map((row) => (
                    <button
                      key={row.name}
                      type="button"
                      id={optionId(row.name)}
                      role="option"
                      aria-selected={current === row.name}
                      className={"pop-row" + (current === row.name ? " active" : "")}
                      onClick={() => add(row.name)}
                    >
                      <span>{row.name}</span>
                      {row.count > 0 ? <span className="pop-row-end">{row.count}</span> : null}
                    </button>
                  ))}
                </div>
              ) : (
                <p className="gtag-pop-empty">{needle ? "Такой тег уже добавлен" : "Напиши название нового тега"}</p>
              )}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
