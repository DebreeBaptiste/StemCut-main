import { memo, useEffect, useMemo, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import type { AlphaTabApi, model } from "@coderline/alphatab";

const COLORS = ["#8b5cf6", "#ec4899", "#22c55e", "#f59e0b", "#38bdf8", "#f87171", "#2dd4bf", "#a3e635"];
const LABEL_WIDTH = 264;
const CELL_MIN = 12;
const CELL_MAX = 24;
const ROW_HEIGHT = 26;

export interface TrackState {
  mute: boolean;
  solo: boolean;
  volume: number;
}

interface Props {
  api: AlphaTabApi | null;
  score: model.Score;
  trackIndex: number;
  mix: Record<number, TrackState>;
  showVolume: boolean;
  onSelect: (track: number) => void;
  onPatch: (track: number, patch: Partial<TrackState>) => void;
  onSeekBar: (bar: number) => void;
}

/** Une case par mesure écrite, pleine si la piste y joue. */
const Cells = memo(function Cells({ filled, color }: { filled: boolean[]; color: string }) {
  return (
    <>
      {filled.map((on, i) => (
        <span key={i} data-on={on || undefined} className="rounded-sm my-1"
          style={{ background: on ? color : "var(--cell)", marginRight: 1, marginLeft: 1 }} />
      ))}
    </>
  );
});

/** Pistes de la tablature et mesures qu'elles jouent ; un clic y déplace la lecture. */
export default function TrackTimeline({
  api, score, trackIndex, mix, showVolume, onSelect, onPatch, onSeekBar,
}: Props) {
  const t = useTranslations("tabs");
  const scrollRef = useRef<HTMLDivElement>(null);
  const [current, setCurrent] = useState(0);
  const count = score.masterBars.length;

  useEffect(() => {
    if (!api) return;
    const update = () => {
      const tick = api.tickPosition;
      const hit = api.tickCache?.masterBars.find((b) => tick >= b.start && tick < b.end);
      if (hit) setCurrent(hit.masterBar.index);
    };
    update();
    return api.playerPositionChanged.on(update);
  }, [api, score]);

  const filled = useMemo(
    () =>
      score.tracks.map((track) =>
        score.masterBars.map((_, i) =>
          track.staves.some((staff) =>
            staff.bars[i]?.voices.some((v) => v.beats.some((b) => b.notes.length > 0)),
          ),
        ),
      ),
    [score],
  );

  // Longs morceaux : la frise défile pour garder la mesure en cours visible.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const cell = Math.min(CELL_MAX, (el.scrollWidth - LABEL_WIDTH) / count);
    const view = el.clientWidth - LABEL_WIDTH;
    const x = current * cell;
    if (x < el.scrollLeft || x + cell > el.scrollLeft + view) {
      el.scrollLeft = Math.max(0, x - view * 0.1);
    }
  }, [current, count]);

  const gridWidth = `min(${count * CELL_MAX}px, calc(100% - ${LABEL_WIDTH}px))`;
  const grid = { width: gridWidth, gridTemplateColumns: `repeat(${count}, minmax(0, 1fr))` };
  const seek = (e: React.MouseEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    onSeekBar(Math.min(count - 1, Math.max(0, Math.floor(((e.clientX - r.left) / r.width) * count))));
  };
  const small = "no-drag w-5 h-5 flex-shrink-0 rounded text-xs font-bold";
  const anySolo = score.tracks.some((t) => mix[t.index]?.solo);

  return (
    <div ref={scrollRef} className="overflow-auto" style={{ maxHeight: ROW_HEIGHT * 6 + 18 }}
      data-timeline aria-label={t("timeline")}>
      <div className="relative" style={{ minWidth: LABEL_WIDTH + count * CELL_MIN }}>
        {/* Numéros de mesure */}
        <div className="flex sticky top-0" style={{ height: 18, zIndex: 4, background: "var(--panel)" }}>
          <div className="sticky left-0 flex-shrink-0" style={{ width: LABEL_WIDTH, background: "var(--panel)", zIndex: 1 }} />
          <div className="relative cursor-pointer select-none text-gray-500" style={{ width: gridWidth, fontSize: 10 }} onClick={seek}>
            {score.masterBars.map((_, i) =>
              i === 0 || (i + 1) % 5 === 0 ? (
                <span key={i} className="absolute -translate-x-1/2" style={{ left: `${((i + 0.5) / count) * 100}%`, top: 2 }}>
                  {i + 1}
                </span>
              ) : null,
            )}
          </div>
        </div>

        {score.tracks.map((track, row) => {
          const s = mix[track.index];
          const active = track.index === trackIndex;
          const audible = !s?.mute && (!anySolo || !!s?.solo);
          const name = track.name || t("trackN", { number: track.index + 1 });
          return (
            <div key={track.index} className="flex" data-row={track.index} style={{ height: ROW_HEIGHT }}>
              <div className="sticky left-0 flex-shrink-0 flex items-center gap-1 pl-6 pr-3"
                style={{ width: LABEL_WIDTH, zIndex: 3, background: active ? "var(--row-active)" : "var(--panel)" }}>
                <button className="no-drag flex-1 min-w-0 text-left text-xs truncate" title={name}
                  style={{ color: active ? "var(--ink)" : "rgb(var(--gray-400))" }}
                  aria-pressed={active} onClick={() => onSelect(track.index)}>
                  {name}
                </button>
                <button className={small} aria-label={t("mute", { name })} aria-pressed={!!s?.mute}
                  style={{ background: s?.mute ? "#ef4444" : "var(--control)", color: s?.mute ? "white" : "rgb(var(--gray-400))" }}
                  onClick={() => onPatch(track.index, { mute: !s?.mute })}>M</button>
                <button className={small} aria-label={t("solo", { name })} aria-pressed={!!s?.solo}
                  style={{ background: s?.solo ? "#f59e0b" : "var(--control)", color: s?.solo ? "white" : "rgb(var(--gray-400))" }}
                  onClick={() => onPatch(track.index, { solo: !s?.solo })}>S</button>
                {showVolume && (
                  <input type="range" min={0} max={2} step={0.05} value={s?.volume ?? 1}
                    aria-label={t("volume", { name })} className="no-drag w-16 flex-shrink-0"
                    style={{ accentColor: "#7c3aed" }}
                    onChange={(e) => onPatch(track.index, { volume: +e.target.value })} />
                )}
              </div>
              <div className="grid cursor-pointer" data-cells
                style={{ ...grid, opacity: audible ? 1 : 0.35, background: active ? "rgba(124,58,237,0.18)" : undefined }}
                onClick={(e) => {
                  if (!active) onSelect(track.index);
                  seek(e);
                }}>
                <Cells filled={filled[row]} color={COLORS[row % COLORS.length]} />
              </div>
            </div>
          );
        })}

        {/* Mesure en cours */}
        <div className="absolute pointer-events-none" style={{ left: LABEL_WIDTH, width: gridWidth, top: 18, bottom: 0, zIndex: 2 }}>
          <div data-current={current} className="absolute inset-y-0 rounded-sm"
            style={{ left: `${(current / count) * 100}%`, width: `${100 / count}%`, border: "2px solid var(--ink)", background: "var(--marker)" }} />
        </div>
      </div>
    </div>
  );
}
