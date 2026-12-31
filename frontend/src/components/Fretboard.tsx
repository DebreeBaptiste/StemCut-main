import { useEffect, useMemo, useState } from "react";
import { useTranslations } from "use-intl";
import { synth, type AlphaTabApi, type model } from "@coderline/alphatab";

const NOTE_NAMES = ["C", "C♯", "D", "D♯", "E", "F", "F♯", "G", "G♯", "A", "A♯", "B"];
const MIN_FRETS = 24;
const INLAYS = [3, 5, 7, 9, 15, 17, 19, 21];
const DOUBLE_INLAYS = [12, 24];
const NUT_WIDTH = 34;

interface Props {
  api: AlphaTabApi | null;
  track: model.Track | undefined;
  visible: boolean;
}

/** Manche de la piste affichée, avec les notes jouées à l'instant. */
export default function Fretboard({ api, track, visible }: Props) {
  const t = useTranslations("tabs");
  // Reste abonné même masqué : à l'ouverture, les notes en cours sont déjà là.
  const [beats, setBeats] = useState<model.Beat[]>([]);
  useEffect(() => {
    if (!api) return;
    const offBeats = api.activeBeatsChanged.on((e) => setBeats(e.activeBeats));
    // À l'arrêt, alphaTab n'émet pas ces événements : on cherche les notes à la
    // position du curseur (clic en pause, changement de piste).
    const atCursor = () => {
      if (!track || api.playerState === synth.PlayerState.Playing) return;
      const hit = api.tickCache?.findBeat(new Set([track.index]), api.tickPosition);
      setBeats(hit?.beatLookup.highlightedBeats.map((h) => h.beat) ?? []);
    };
    atCursor();
    const offPosition = api.playerPositionChanged.on(atCursor);
    return () => {
      offBeats();
      offPosition();
    };
  }, [api, track]);

  const staff = track?.staves.find((s) => s.isStringed && !s.isPercussion);
  const frets = useMemo(() => {
    let max = MIN_FRETS;
    for (const bar of staff?.bars ?? [])
      for (const voice of bar.voices)
        for (const beat of voice.beats)
          for (const note of beat.notes) max = Math.max(max, note.fret + staff!.capo);
    return max;
  }, [staff]);

  if (!visible) return null;
  if (!staff) {
    return (
      <p className="px-6 py-3 text-xs text-gray-500 flex-shrink-0" style={{ borderBottom: "1px solid var(--line)" }}>
        {t("noFretboard")}
      </p>
    );
  }

  // Accordage de la corde la plus aiguë (en haut) à la plus grave (en bas).
  const strings = staff.tuning;
  const rowHeight = strings.length <= 5 ? 26 : 21;
  const height = strings.length * rowHeight;
  const stringY = (row: number) => (row + 0.5) * rowHeight;

  // Écart réel entre les frettes : il se resserre vers les aigus.
  const fretX = (f: number) => ((1 - 2 ** (-f / 12)) / (1 - 2 ** (-frets / 12))) * 100;
  const between = (f: number) => (fretX(f - 1) + fretX(f)) / 2;

  const notes = beats
    .filter((b) => b.voice.bar.staff === staff)
    .flatMap((b) => b.notes);

  const dot = (n: model.Note) => {
    const row = strings.length - n.string; // alphaTab : corde 1 = la plus grave
    const fret = n.fret + staff.capo;
    const open = fret === staff.capo;
    return (
      <span
        key={n.id}
        data-note={`${n.string}:${fret}`}
        className="absolute flex items-center justify-center rounded-full font-bold select-none"
        style={{
          width: 20,
          height: 20,
          fontSize: 10,
          top: stringY(row) - 10,
          // Corde à vide : sur le sillet (ou sur le capo)
          left: fret === 0 ? -NUT_WIDTH / 2 - 10 : `calc(${between(fret)}% - 10px)`,
          background: n.isDead ? "var(--neck-dead)" : open ? "#c4b5fd" : "#fbbf24",
          color: "#111118",
          zIndex: 2,
        }}
      >
        {n.isDead ? "✕" : NOTE_NAMES[((n.realValue % 12) + 12) % 12]}
      </span>
    );
  };

  const inlay = (f: number, top: number) => (
    <span key={`${f}-${top}`} className="absolute rounded-full"
      style={{ width: 9, height: 9, left: `calc(${between(f)}% - 4.5px)`, top: top - 4.5, background: "var(--neck-inlay)" }} />
  );

  return (
    <div className="flex-shrink-0 px-6 pt-3 pb-1" style={{ borderBottom: "1px solid var(--line)" }}
      role="img" aria-label={t("fretboardLabel", { count: strings.length })}>
      <div className="relative" style={{ height, marginLeft: NUT_WIDTH, background: "var(--neck)" }}>
        <div className="absolute inset-y-0" style={{ left: -NUT_WIDTH, width: NUT_WIDTH, background: "var(--neck-head)", borderRight: "4px solid var(--neck-nut)" }} />
        {INLAYS.filter((f) => f <= frets).map((f) => inlay(f, height / 2))}
        {DOUBLE_INLAYS.filter((f) => f <= frets).flatMap((f) => [inlay(f, height * 0.25), inlay(f, height * 0.75)])}
        {Array.from({ length: frets }, (_, i) => (
          <div key={i} className="absolute inset-y-0" style={{ left: `calc(${fretX(i + 1)}% - 1px)`, width: 2, background: "var(--neck-fret)" }} />
        ))}
        {strings.map((_, row) => (
          <div key={row} className="absolute" style={{
            left: -NUT_WIDTH, right: 0, height: 1 + (row / strings.length) * 2,
            top: stringY(row) - (1 + (row / strings.length) * 2) / 2, background: "var(--neck-string)",
          }} />
        ))}
        {staff.capo > 0 && (
          <div className="absolute rounded" title={`Capo ${staff.capo}`}
            style={{ left: `calc(${between(staff.capo)}% - 5px)`, width: 10, top: -3, bottom: -3, background: "#7c3aed", zIndex: 1 }} />
        )}
        {notes.map(dot)}
      </div>
      <div className="relative h-4 text-gray-600 select-none" style={{ marginLeft: NUT_WIDTH, fontSize: 10 }}>
        {[...INLAYS, ...DOUBLE_INLAYS].filter((f) => f <= frets).map((f) => (
          <span key={f} className="absolute -translate-x-1/2" style={{ left: `${between(f)}%` }}>{f}</span>
        ))}
      </div>
    </div>
  );
}
