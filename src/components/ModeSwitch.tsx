import { useEffect, useLayoutEffect, useRef, useState } from "react";

import type { ViewMode } from "../lib/types";
import { Icon } from "./Icon";
import type { IconName } from "./Icon";

interface ModeSwitchProps {
  mode: ViewMode;
  overridesExist: boolean;
  onChangeMode: (mode: ViewMode) => void;
  onReset: () => void;
}

const MODES: Array<{ value: ViewMode; label: string; icon: IconName }> = [
  { value: "tiles", label: "Плитка", icon: "view-tiles" },
  { value: "list", label: "Список", icon: "view-list" },
  { value: "compact", label: "Компактный", icon: "view-compact" },
];

export function ModeSwitch({ mode, overridesExist, onChangeMode, onReset }: ModeSwitchProps) {
  const trackRef = useRef<HTMLDivElement>(null);
  const btnRefs = useRef<Partial<Record<ViewMode, HTMLButtonElement | null>>>({});
  const [pill, setPill] = useState({ left: 0, width: 0, height: 0, ready: false });
  const [pillAnimated, setPillAnimated] = useState(false);

  useLayoutEffect(() => {
    const track = trackRef.current;
    const activeBtn = btnRefs.current[mode];
    if (!track || !activeBtn) return;

    const measure = () => {
      const left = activeBtn.offsetLeft;
      const width = activeBtn.offsetWidth;
      const height = activeBtn.offsetHeight;
      setPill((prev) =>
        prev.ready && prev.left === left && prev.width === width && prev.height === height
          ? prev
          : { left, width, height, ready: true },
      );
    };

    measure();
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
    observer?.observe(track);
    for (const m of MODES) {
      const btn = btnRefs.current[m.value];
      if (btn) observer?.observe(btn);
    }

    let cancelled = false;
    void document.fonts?.ready.then(() => {
      if (!cancelled) measure();
    });

    return () => {
      cancelled = true;
      observer?.disconnect();
    };
  }, [mode]);

  useEffect(() => {
    if (!pill.ready || pillAnimated) return;
    const frame = requestAnimationFrame(() => setPillAnimated(true));
    return () => cancelAnimationFrame(frame);
  }, [pill.ready, pillAnimated]);

  return (
    <>
      <div ref={trackRef} className="mode-switch" role="group" aria-label="Вид">
        <span
          className={pillAnimated ? "mode-switch-pill animated" : "mode-switch-pill"}
          aria-hidden="true"
          style={
            pill.ready
              ? {
                  width: `${pill.width}px`,
                  height: `${pill.height}px`,
                  transform: `translateX(${pill.left}px)`,
                }
              : { opacity: 0 }
          }
        />
        {MODES.map((m) => (
          <button
            key={m.value}
            ref={(el) => {
              btnRefs.current[m.value] = el;
            }}
            type="button"
            aria-pressed={mode === m.value}
            aria-label={m.label}
            title={m.label}
            onClick={() => onChangeMode(m.value)}
          >
            <Icon name={m.icon} />
          </button>
        ))}
      </div>
      {overridesExist && (
        <button
          type="button"
          className="icon-btn mode-switch-reset"
          aria-label="Сбросить вид во всех папках"
          title="Сбросить вид во всех папках"
          onClick={onReset}
        >
          <Icon name="reset" />
        </button>
      )}
    </>
  );
}
