import { useState } from "react";

import { visibleTagRows } from "../lib/gameTags";
import type { TagRow } from "../lib/gameTags";
import { pluralizeRu } from "../lib/pluralizeRu";
import { Icon } from "./Icon";

interface GameTagFilterProps {
  rows: TagRow[];
  selected: string[];
  onToggle: (name: string) => void;
  onDictionary: () => void;
}

export function GameTagFilter({ rows, selected, onToggle, onDictionary }: GameTagFilterProps) {
  const [expanded, setExpanded] = useState(false);
  const [query, setQuery] = useState("");
  if (rows.length === 0) return null;

  const needle = query.trim().toLowerCase();
  const matched = needle ? rows.filter((row) => row.name.toLowerCase().includes(needle)) : rows;
  const { shown, hidden } = needle ? { shown: matched, hidden: 0 } : visibleTagRows(rows, selected, expanded);

  return (
    <section className="gtag-filter" aria-labelledby="gtag-filter-label">
      <div className="gtag-filter-head">
        <h3 id="gtag-filter-label" className="gtag-filter-label">
          Теги
        </h3>
        <button type="button" className="gtag-quiet" onClick={onDictionary}>
          <Icon name="tag" />
          <span>Словарь</span>
        </button>
      </div>
      <div className="gtag-filter-find">
        <Icon name="search" />
        <input
          type="search"
          aria-label="Найти тег"
          placeholder="Найти тег"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        {query ? (
          <button
            type="button"
            className="gtag-filter-clear"
            aria-label="Очистить поиск тегов"
            onClick={() => setQuery("")}
          >
            <Icon name="close" />
          </button>
        ) : null}
      </div>
      {shown.length === 0 ? (
        <p className="gtag-empty">Ничего не нашлось</p>
      ) : (
        <div className="gtag-filter-chips">
          {shown.map((row) => {
            const on = selected.includes(row.name);
            return (
              <button
                key={row.name}
                type="button"
                className={
                  "gtag-filter-chip" +
                  (on ? " on" : "") +
                  (row.forum ? " forum" : "") +
                  (row.count === 0 && !on ? " zero" : "")
                }
                aria-pressed={on}
                aria-label={`${row.name}, ${row.count} ${pluralizeRu(row.count, ["игра", "игры", "игр"])}`}
                onClick={() => onToggle(row.name)}
              >
                {row.forum ? <Icon name="globe" className="gtag-globe" /> : null}
                <span className="gtag-filter-chip-name">{row.name}</span>
                {on ? (
                  <Icon name="close" className="gtag-filter-chip-x" />
                ) : (
                  <span className="gtag-filter-chip-count">{row.count}</span>
                )}
              </button>
            );
          })}
          {!needle && (hidden > 0 || expanded) ? (
            <button type="button" className="gtag-filter-chip more" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
              {expanded ? "Свернуть" : `Ещё ${hidden}`}
            </button>
          ) : null}
        </div>
      )}
    </section>
  );
}
