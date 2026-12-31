import { midi, type model, type Settings } from "@coderline/alphatab";

/**
 * Repère de calage : « le début de cette mesure tombe à cet instant du morceau ».
 * `occurrence` distingue les passages d'une mesure jouée plusieurs fois (reprises).
 */
export interface TabAnchor {
  bar: number;
  occurrence: number;
  time: number; // secondes dans l'audio
}

interface PlayedBar {
  bar: number;
  occurrence: number;
  tick: number;
  /** Début / fin au tempo écrit dans la tablature (ms) */
  start: number;
  end: number;
}

/** Mesures dans l'ordre où elles sont jouées (reprises dépliées). */
export function playedBars(lookup: midi.MidiTickLookup): PlayedBar[] {
  const seen = new Map<number, number>();
  return lookup.masterBars.map((m) => {
    const bar = m.masterBar.index;
    const occurrence = seen.get(bar) ?? 0;
    seen.set(bar, occurrence + 1);
    return { bar, occurrence, tick: m.start, start: m.startTime, end: m.endTime };
  });
}

/**
 * Convertit les repères en points de synchro alphaTab. Entre deux repères,
 * alphaTab interpole ; avant le premier et après le dernier, on prolonge au
 * tempo du segment voisin (ou au tempo écrit s'il n'y a qu'un repère).
 */
export function toSyncPoints(
  bars: PlayedBar[],
  anchors: TabAnchor[],
): model.FlatSyncPoint[] {
  if (!bars.length) return [];
  const known = anchors
    .map((a) => ({
      played: bars.find((b) => b.bar === a.bar && b.occurrence === a.occurrence),
      ms: a.time * 1000,
    }))
    .filter((k): k is { played: PlayedBar; ms: number } => !!k.played)
    .sort((a, b) => a.played.start - b.played.start)
    // Un repère qui remonterait le temps est contradictoire : on l'ignore.
    .filter((k, i, all) => i === 0 || k.ms > all[i - 1].ms);
  if (!known.length) return [];

  // Tempo prolongé hors des repères : mesuré sur ~20 s, pas sur les deux
  // derniers repères, sinon l'imprécision d'une frappe s'amplifie avec la durée.
  const SPAN_MS = 20_000;
  const slope = (a: (typeof known)[number], b: (typeof known)[number]) =>
    a === b ? 1 : (b.ms - a.ms) / (b.played.start - a.played.start);

  const point = (b: PlayedBar, ms: number, barPosition = 0) => ({
    barIndex: b.bar,
    barOccurence: b.occurrence,
    barPosition,
    millisecondOffset: ms,
  });

  const points = known.map((k) => point(k.played, k.ms));
  const first = known[0];
  const last = known[known.length - 1];
  const headRef = known.find((k) => k.ms - first.ms >= SPAN_MS) ?? last;
  const tailRef =
    [...known].reverse().find((k) => last.ms - k.ms >= SPAN_MS) ?? first;
  if (first.played !== bars[0]) {
    points.unshift(
      point(bars[0], first.ms - (first.played.start - bars[0].start) * slope(first, headRef)),
    );
  }
  const end = bars[bars.length - 1];
  points.push(
    point(end, last.ms + (end.end - last.played.start) * slope(tailRef, last), 1),
  );
  return points;
}

/** Ajoute un repère, en remplaçant celui de la même mesure et ceux qu'il contredit. */
export function withAnchor(
  bars: PlayedBar[],
  anchors: TabAnchor[],
  next: TabAnchor,
): TabAnchor[] {
  const order = (a: TabAnchor) =>
    bars.findIndex((b) => b.bar === a.bar && b.occurrence === a.occurrence);
  const at = order(next);
  return [
    ...anchors.filter((a) => {
      const o = order(a);
      return o < at ? a.time < next.time : o > at && a.time > next.time;
    }),
    next,
  ].sort((a, b) => order(a) - order(b));
}

/** Mesure dont le début prévu est le plus proche de `time` (s) avec le calage actuel. */
export function nearestBar(
  lookup: midi.MidiTickLookup,
  time: number,
): { bar: number; occurrence: number } {
  const bars = playedBars(lookup);
  const gap = (b: PlayedBar) =>
    Math.abs(lookup.tickToTime(b.tick, true) - time * 1000);
  const best = bars.reduce((a, b) => (gap(b) < gap(a) ? b : a));
  return { bar: best.bar, occurrence: best.occurrence };
}

/** Ce que le calage automatique cherche dans l'audio (secondes au tempo écrit). */
export interface WrittenTab {
  notes: [start: number, end: number, pitch: number, drums: 0 | 1][];
  bars: number[]; // début de chaque mesure jouée, puis la fin
}

export function writtenTab(score: model.Score, settings: Settings): WrittenTab {
  const file = new midi.MidiFile();
  const generator = new midi.MidiFileGenerator(
    score, settings, new midi.AlphaSynthMidiFileHandler(file),
  );
  generator.applyTranspositionPitches = false;
  generator.generate();
  const lookup = generator.tickLookup;
  const seconds = (tick: number) => lookup.tickToTime(tick, false) / 1000;

  const drums = new Set(
    score.tracks
      .filter((t) => t.staves.some((s) => s.isPercussion))
      .flatMap((t) => [t.playbackInfo.primaryChannel, t.playbackInfo.secondaryChannel]),
  );
  const notes: WrittenTab["notes"] = [];
  const sounding = new Map<string, number>();
  for (const event of file.events) {
    if (!(event instanceof midi.NoteOnEvent) && !(event instanceof midi.NoteOffEvent)) continue;
    const id = `${event.channel}:${event.noteKey}`;
    const start = sounding.get(id);
    if (event instanceof midi.NoteOnEvent) {
      sounding.set(id, event.tick);
    } else if (start !== undefined) {
      sounding.delete(id);
      notes.push([
        seconds(start), seconds(event.tick), event.noteKey, drums.has(event.channel) ? 1 : 0,
      ]);
    }
  }
  const bars = lookup.masterBars;
  return { notes, bars: [...bars.map((b) => seconds(b.start)), seconds(bars[bars.length - 1].end)] };
}
