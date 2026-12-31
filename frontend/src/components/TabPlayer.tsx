import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import * as alphaTab from "@coderline/alphatab";
import {
  Anchor,
  Guitar,
  ListMusic,
  Pause,
  Play,
  Repeat,
  Square,
  Timer,
  Volume2,
  VolumeX,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import bravuraUrl from "@coderline/alphatab/font/Bravura.woff2?url";
import soundFontUrl from "@coderline/alphatab/soundfont/default.sf3?url";
import Fretboard from "@/components/Fretboard";
import TrackTimeline, { type TrackState } from "@/components/TrackTimeline";
import { useSpacebar } from "@/hooks/useSpacebar";
import { useTheme } from "@/lib/theme";
import {
  nearestBar, playedBars, toSyncPoints, withAnchor, writtenTab, type TabAnchor, type WrittenTab,
} from "@/lib/tabSync";

/** Le mixer pilote : la tablature suit son temps, et lui demande les déplacements. */
export interface TabMedia {
  getTime: () => number;
  duration: number;
  isPlaying: boolean;
  speed: number;
  semitones: number;
  hasLoop: boolean;
  onSeek: (seconds: number) => void;
  onLoop: (start: number, end: number) => void;
}

interface Props {
  data: Uint8Array;
  filename: string;
  /** Absent = lecteur autonome (le synthé joue seul la tablature). */
  media?: TabMedia;
  anchors?: TabAnchor[];
  onAnchorsChange?: (anchors: TabAnchor[]) => void;
  /** Cherche la tablature dans le morceau : instant de chaque mesure, null si introuvable. */
  autoAlign?: (tab: WrittenTab) => Promise<number[] | null>;
  /** null = choisir la guitare. */
  initialTrack?: number | null;
  onTrackChange?: (index: number) => void;
  /** Pistes audio du morceau, à couper ou remettre sans quitter la tablature. */
  stems?: { key: string; label: string; color: string; muted: boolean; toggle: () => void }[];
  onClose?: () => void;
}

const PROFILES = [
  { id: alphaTab.StaveProfile.Tab, label: "profileTab" },
  { id: alphaTab.StaveProfile.ScoreTab, label: "profileBoth" },
  { id: alphaTab.StaveProfile.Score, label: "profileScore" },
] as const;

const fmt = (s: number) =>
  `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

/** Couleurs de la partition : alphaTab ne lit pas les variables CSS. */
const SCORE_COLORS = {
  dark: {
    staffLineColor: "#4b4b66", barSeparatorColor: "#6b6b8a", barNumberColor: "#a78bfa",
    mainGlyphColor: "#f3f4f6", secondaryGlyphColor: "#9ca3af", scoreInfoColor: "#e5e7eb",
  },
  light: {
    staffLineColor: "#b4b4c6", barSeparatorColor: "#8a8aa0", barNumberColor: "#7c3aed",
    mainGlyphColor: "#1a1a26", secondaryGlyphColor: "#5c5c74", scoreInfoColor: "#1a1a26",
  },
};
const paintScore = (settings: alphaTab.Settings, theme: keyof typeof SCORE_COLORS) => {
  for (const [name, hex] of Object.entries(SCORE_COLORS[theme])) {
    settings.display.resources[name as keyof typeof SCORE_COLORS.dark] =
      alphaTab.model.Color.fromJson(hex)!;
  }
};

const FRETBOARD_KEY = "stemcut.fretboard";
const TRACKS_KEY = "stemcut.tabtracks";
const CLICK_KEY = "stemcut.clickvolume";
// À 1, le clic du synthé est ~22 dB sous la tablature : à peine audible.
const CLICK_MAX = 12;
const CLICK_DEFAULT = 6;

const hasTab = (track: alphaTab.model.Track) =>
  track.staves.some((s) => s.isStringed && s.showTablature && !s.isPercussion);

/** Une piste sans cordes (chant, batterie…) est vide en vue « Tab » : portée à la place. */
const profileFor = (track: alphaTab.model.Track, wanted: alphaTab.StaveProfile) =>
  hasTab(track) ? wanted : alphaTab.StaveProfile.Score;

/** Piste ouverte par défaut : une guitare (programmes MIDI 24-31), sinon une piste à cordes. */
const defaultTrack = (score: alphaTab.model.Score) =>
  (
    score.tracks.find(
      (t) => hasTab(t) && t.playbackInfo.program >= 24 && t.playbackInfo.program <= 31,
    ) ??
    score.tracks.find(hasTab) ??
    score.tracks[0]
  ).index;

export default function TabPlayer({
  data,
  filename,
  media,
  anchors = [],
  onAnchorsChange,
  autoAlign,
  initialTrack = null,
  onTrackChange,
  stems = [],
  onClose,
}: Props) {
  const t = useTranslations("tabs");
  const hostRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const apiRef = useRef<alphaTab.AlphaTabApi | null>(null);
  const hasMedia = !!media;
  const { theme } = useTheme();

  const [score, setScore] = useState<alphaTab.model.Score | null>(null);
  const [error, setError] = useState("");
  const [ready, setReady] = useState(false);
  const [midiVersion, setMidiVersion] = useState(0);
  const [trackIndex, setTrackIndex] = useState(initialTrack ?? 0);
  const [mix, setMix] = useState<Record<number, TrackState>>({});
  const [profile, setProfile] = useState(alphaTab.StaveProfile.Tab);
  const [zoom, setZoom] = useState(1);
  const [synthOn, setSynthOn] = useState(!hasMedia);
  const [synthVolume, setSynthVolume] = useState(0.7);
  const [metronome, setMetronome] = useState(false);
  const [clickVolume, setClickVolume] = useState(() => {
    const stored = parseFloat(localStorage.getItem(CLICK_KEY) ?? "");
    return stored > 0 && stored <= CLICK_MAX ? stored : CLICK_DEFAULT;
  });
  const changeClickVolume = (volume: number) => {
    localStorage.setItem(CLICK_KEY, String(volume));
    setClickVolume(volume);
  };
  const [calibrating, setCalibrating] = useState(hasMedia && anchors.length === 0);
  const [fretboard, setFretboard] = useState(
    () => localStorage.getItem(FRETBOARD_KEY) === "1",
  );
  const toggleFretboard = () => {
    localStorage.setItem(FRETBOARD_KEY, fretboard ? "0" : "1");
    setFretboard(!fretboard);
  };
  const [tracksOpen, setTracksOpen] = useState(
    () => localStorage.getItem(TRACKS_KEY) !== "0",
  );
  const toggleTracks = () => {
    localStorage.setItem(TRACKS_KEY, tracksOpen ? "0" : "1");
    setTracksOpen(!tracksOpen);
  };
  // Lecteur autonome uniquement
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [looping, setLooping] = useState(false);
  const [countIn, setCountIn] = useState(false);
  const [position, setPosition] = useState({ time: 0, end: 0 });

  // Valeurs courantes pour les gestionnaires enregistrés une seule fois.
  const live = useRef({ media, anchors });
  live.current = { media, anchors };

  /** Instants (s, dans l'audio) où ce temps est joué, un par reprise. */
  const audioTimes = useCallback((beat: alphaTab.model.Beat, atEnd = false) => {
    const lookup = apiRef.current?.tickCache;
    if (!lookup) return [];
    const bar = beat.voice.bar.masterBar;
    const offset =
      lookup.getBeatStart(beat) -
      lookup.getMasterBarStart(bar) +
      (atEnd ? beat.playbackDuration : 0);
    return playedBars(lookup)
      .filter((b) => b.bar === bar.index)
      .map((b) => ({
        occurrence: b.occurrence,
        time: lookup.tickToTime(b.tick + offset, true) / 1000,
      }));
  }, []);

  // ── Création du moteur ─────────────────────────────────────────────────────
  useEffect(() => {
    const host = hostRef.current;
    const scroll = scrollRef.current;
    if (!host || !scroll) return;
    setScore(null);
    setReady(false);
    setError("");

    const settings = new alphaTab.Settings();
    settings.core.smuflFontSources = new Map([
      [alphaTab.FontFileFormat.Woff2, bravuraUrl],
    ]);
    settings.display.staveProfile = profile;
    settings.display.scale = zoom;
    settings.notation.rhythmMode = alphaTab.TabRhythmMode.ShowWithBars;
    paintScore(settings, theme);
    settings.player.playerMode = hasMedia
      ? alphaTab.PlayerMode.EnabledExternalMediaWithSynthesizer
      : alphaTab.PlayerMode.EnabledSynthesizer;
    settings.player.soundFont = soundFontUrl;
    settings.player.scrollElement = scroll;
    settings.player.scrollOffsetY = -20;
    // Avec le mixer, clic et sélection sont convertis ici en temps audio.
    settings.player.enableSeekToClick = !hasMedia;
    settings.player.enablePlaybackRangeSelection = !hasMedia;

    const api = new alphaTab.AlphaTabApi(host, settings);
    apiRef.current = api;
    if (import.meta.env.DEV) {
      (window as unknown as Record<string, unknown>).__tab = api;
    }

    api.scoreLoaded.on((s) => {
      setScore(s);
      setMix({});
    });
    api.error.on((e) => setError(e.message || String(e)));
    api.midiLoaded.on(() => setMidiVersion((v) => v + 1));
    api.playerReady.on(() => setReady(true));

    if (hasMedia) {
      const output = api.player!
        .output as alphaTab.synth.IExternalMediaSynthOutput;
      // Le mixer reste maître : alphaTab ne déplace ni n'arrête jamais l'audio.
      output.handler = {
        get backingTrackDuration() {
          return (live.current.media?.duration ?? 0) * 1000;
        },
        get playbackRate() {
          return live.current.media?.speed ?? 1;
        },
        set playbackRate(_v) {},
        masterVolume: 1,
        seekTo() {},
        play() {},
        pause() {},
      };

      let from: alphaTab.model.Beat | null = null;
      let to: alphaTab.model.Beat | null = null;
      const nearest = (beat: alphaTab.model.Beat) => {
        const now = live.current.media?.getTime() ?? 0;
        return audioTimes(beat).sort(
          (a, b) => Math.abs(a.time - now) - Math.abs(b.time - now),
        )[0];
      };
      api.beatMouseDown.on((beat) => {
        from = to = beat;
      });
      api.beatMouseMove.on((beat) => {
        if (!from) return;
        to = beat;
        if (to !== from) api.highlightPlaybackRange(from, to);
      });
      api.beatMouseUp.on(() => {
        const a = from;
        const b = to;
        from = to = null;
        if (!a || !b) return;
        const hit = nearest(a);
        if (!hit) return;
        if (a === b) {
          api.clearPlaybackRangeHighlight();
          live.current.media?.onSeek(Math.max(0, hit.time));
        } else {
          const other = nearest(b);
          const [s, e] = hit.time <= other.time ? [a, b] : [b, a];
          const start = nearest(s).time;
          const end = audioTimes(e, true).find((x) => x.time > start)?.time;
          if (end) live.current.media?.onLoop(Math.max(0, start), end);
        }
      });
    } else {
      api.playerStateChanged.on((e) =>
        setPlaying(e.state === alphaTab.synth.PlayerState.Playing),
      );
      api.playerPositionChanged.on((e) =>
        setPosition({ time: e.currentTime / 1000, end: e.endTime / 1000 }),
      );
    }

    try {
      const loaded = alphaTab.importer.ScoreLoader.loadScoreFromBytes(data.slice(), settings);
      const index =
        initialTrack !== null && loaded.tracks[initialTrack]
          ? initialTrack
          : defaultTrack(loaded);
      setTrackIndex(index);
      api.settings.display.staveProfile = profileFor(loaded.tracks[index], profile);
      api.updateSettings();
      api.renderScore(loaded, [index]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }

    return () => {
      apiRef.current = null;
      api.destroy();
    };
    // Le moteur n'est recréé que pour un autre fichier ; le reste est appliqué
    // par les effets ci-dessous.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, hasMedia]);

  // ── Calage ─────────────────────────────────────────────────────────────────
  useEffect(() => {
    const api = apiRef.current;
    if (!hasMedia || !api?.score || !api.tickCache || !midiVersion) return;
    api.score.applyFlatSyncPoints(toSyncPoints(playedBars(api.tickCache), anchors));
    api.updateSyncPoints();
  }, [anchors, midiVersion, hasMedia]);

  const [aligning, setAligning] = useState<"idle" | "running" | "failed">("idle");
  // Le calage automatique pose un repère par mesure, la main quelques-uns.
  const autoAligned =
    !!score && anchors.length > 0 && anchors.length >= score.masterBars.length;

  const alignAutomatically = useCallback(async () => {
    const api = apiRef.current;
    if (!api?.score || !api.tickCache || !autoAlign) return;
    setAligning("running");
    try {
      const bars = playedBars(api.tickCache);
      const times = await autoAlign(writtenTab(api.score, api.settings));
      // Autre fichier ouvert entre-temps : ce calage n'est plus le sien.
      if (apiRef.current && apiRef.current !== api) return;
      if (times) {
        onAnchorsChange?.(
          bars.map(({ bar, occurrence }, i) => ({ bar, occurrence, time: times[i] })),
        );
      }
      setAligning(times ? "idle" : "failed");
    } catch (e) {
      console.error("Calage automatique", e);
      setAligning("failed");
    }
  }, [autoAlign, onAnchorsChange]);

  // Tablature jamais calée : l'app s'en charge dès l'ouverture.
  const tried = useRef<Uint8Array | null>(null);
  useEffect(() => {
    if (!midiVersion || tried.current === data) return;
    tried.current = data;
    if (!live.current.anchors.length) void alignAutomatically();
  }, [midiVersion, data, alignAutomatically]);

  const hasLoop = media?.hasLoop ?? false;
  useEffect(() => {
    if (hasMedia && !hasLoop) apiRef.current?.clearPlaybackRangeHighlight();
  }, [hasMedia, hasLoop]);

  // ── La tablature suit le temps du mixer ────────────────────────────────────
  useEffect(() => {
    if (!hasMedia || !ready || !midiVersion) return;
    let raf = 0;
    const frame = () => {
      raf = requestAnimationFrame(frame);
      const api = apiRef.current;
      const m = live.current.media;
      if (!api?.player || !m) return;
      const ms = m.getTime() * 1000;
      const isRunning =
        api.playerState === alphaTab.synth.PlayerState.Playing;
      const cache = api.tickCache;
      const lastBar = cache?.masterBars[cache.masterBars.length - 1];
      const end = lastBar ? cache!.tickToTime(lastBar.end, true) : 0;
      if (m.isPlaying && !isRunning && ms < end - 50) api.play();
      else if (!m.isPlaying && isRunning) api.pause();
      (api.player.output as alphaTab.synth.IExternalMediaSynthOutput).updatePosition(ms);
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [hasMedia, ready, midiVersion]);

  // ── Réglages appliqués au moteur ───────────────────────────────────────────
  const effectiveSpeed = media?.speed ?? speed;
  useEffect(() => {
    const api = apiRef.current;
    if (!api) return;
    api.playbackSpeed = effectiveSpeed;
    api.synthesizerVolume = 1;
    api.masterVolume = 1;
    api.metronomeVolume = metronome ? clickVolume : 0;
    api.countInVolume = countIn ? clickVolume : 0;
    api.isLooping = looping;
  }, [ready, effectiveSpeed, metronome, countIn, clickVolume, looping]);

  const semitones = media?.semitones ?? 0;
  useEffect(() => {
    const api = apiRef.current;
    if (!api || !score || !ready || !midiVersion) return;
    const anySolo = score.tracks.some((t) => mix[t.index]?.solo);
    for (const track of score.tracks) {
      const s = mix[track.index];
      const audible = synthOn && !s?.mute && (!anySolo || !!s?.solo);
      // Le volume passe par les pistes : le métronome reste ainsi indépendant.
      api.changeTrackMute([track], !audible);
      api.changeTrackVolume([track], (s?.volume ?? 1) * synthVolume);
      const drums = track.staves.some((st) => st.isPercussion);
      api.changeTrackTranspositionPitch([track], drums ? 0 : semitones);
    }
  }, [score, ready, midiVersion, mix, synthOn, synthVolume, semitones]);

  const showTrack = (index: number) => {
    const api = apiRef.current;
    if (!api || !score) return;
    setTrackIndex(index);
    onTrackChange?.(index);
    api.settings.display.staveProfile = profileFor(score.tracks[index], profile);
    api.updateSettings();
    api.renderTracks([score.tracks[index]]);
  };

  /** Début de la mesure ; si elle est jouée plusieurs fois, le passage le plus proche. */
  const seekBar = (bar: number) => {
    const api = apiRef.current;
    const lookup = api?.tickCache;
    if (!api || !lookup) return;
    const now = api.tickPosition;
    const target = playedBars(lookup)
      .filter((b) => b.bar === bar)
      .sort((a, b) => Math.abs(a.tick - now) - Math.abs(b.tick - now))[0];
    if (!target) return;
    api.clearPlaybackRangeHighlight();
    if (media) {
      media.onSeek(Math.max(0, lookup.tickToTime(target.tick, true) / 1000));
    } else {
      api.playbackRange = null;
      api.tickPosition = target.tick;
    }
  };

  const updateDisplay = (nextProfile: alphaTab.StaveProfile, nextZoom: number) => {
    const api = apiRef.current;
    if (!api || !score) return;
    setProfile(nextProfile);
    setZoom(nextZoom);
    api.settings.display.staveProfile = profileFor(score.tracks[trackIndex], nextProfile);
    api.settings.display.scale = nextZoom;
    api.updateSettings();
    api.render();
  };

  const painted = useRef(theme);
  useEffect(() => {
    const api = apiRef.current;
    if (!api || painted.current === theme) return;
    painted.current = theme;
    paintScore(api.settings, theme);
    api.updateSettings();
    if (api.score) api.render();
  }, [theme]);

  // Avec un morceau, c'est le mixer qui gère la barre d'espace.
  useSpacebar(() => apiRef.current?.playPause(), !hasMedia && ready);

  const patchTrack = (index: number, patch: Partial<TrackState>) =>
    setMix((prev) => ({
      ...prev,
      [index]: { ...(prev[index] ?? { mute: false, solo: false, volume: 1 }), ...patch },
    }));

  const anchorHere = useCallback(() => {
    const m = live.current.media;
    const lookup = apiRef.current?.tickCache;
    if (!m || !lookup) return;
    onAnchorsChange?.(
      withAnchor(playedBars(lookup), live.current.anchors, {
        // Premier appui = début de la tablature ; ensuite, la mesure la plus proche.
        ...(live.current.anchors.length
          ? nearestBar(lookup, m.getTime())
          : { bar: 0, occurrence: 0 }),
        time: m.getTime(),
      }),
    );
  }, [onAnchorsChange]);

  // C = « la mesure choisie commence maintenant »
  useEffect(() => {
    if (!calibrating || autoAligned || aligning === "running") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() !== "c" || e.metaKey || e.ctrlKey || e.repeat) return;
      e.preventDefault();
      anchorHere();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [calibrating, autoAligned, aligning, anchorHere]);

  const toggleStyle = (on: boolean, tint = "#7c3aed") => ({
    background: on ? tint : "var(--control)",
    color: on ? "white" : "rgb(var(--gray-400))",
  });
  const btn = "no-drag px-2.5 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 disabled:opacity-40";

  return (
    <section
      className="h-full min-h-0 flex flex-col"
      style={{ background: "var(--panel)" }}
      aria-label={t("modeTab")}
    >
      {/* Barre d'outils */}
      <div
        className="flex items-center gap-2 px-6 py-2 flex-wrap flex-shrink-0"
        style={{ borderBottom: "1px solid var(--line)" }}
      >
        <div className="min-w-0 mr-2 max-w-[16rem]">
          <p className="text-ink text-xs font-semibold truncate">
            {score?.title || filename}
          </p>
          <p className="text-gray-500 text-xs truncate">
            {score ? [score.artist, `♩ ${score.tempo}`].filter(Boolean).join(" · ") : t("loading")}
          </p>
        </div>

        <div className="flex rounded-lg overflow-hidden">
          {PROFILES.map((p) => (
            <button
              key={p.id}
              onClick={() => updateDisplay(p.id, zoom)}
              className="no-drag px-2.5 py-1.5 text-xs font-semibold"
              style={toggleStyle(profile === p.id, "#374151")}
            >
              {t(p.label)}
            </button>
          ))}
        </div>
        <button className={btn} style={toggleStyle(false)} title={t("zoomOut")}
          onClick={() => updateDisplay(profile, Math.max(0.6, +(zoom - 0.1).toFixed(1)))}>
          <ZoomOut size={14} />
        </button>
        <button className={btn} style={toggleStyle(false)} title={t("zoomIn")}
          onClick={() => updateDisplay(profile, Math.min(1.8, +(zoom + 0.1).toFixed(1)))}>
          <ZoomIn size={14} />
        </button>

        <button className={btn} style={toggleStyle(fretboard)} aria-pressed={fretboard}
          onClick={toggleFretboard} title={t("fretboardTitle")}>
          <Guitar size={14} /> {t("fretboard")}
        </button>
        <button className={btn} style={toggleStyle(tracksOpen)} aria-pressed={tracksOpen}
          onClick={toggleTracks} title={t("tracksTitle")}>
          <ListMusic size={14} /> {t("tracks")}
        </button>
        <button className={btn} style={toggleStyle(synthOn)} disabled={!ready}
          aria-pressed={synthOn} onClick={() => setSynthOn((v) => !v)}
          title={t("synthTitle")}>
          {synthOn ? <Volume2 size={14} /> : <VolumeX size={14} />} {t("synth")}
        </button>
        {synthOn && (
          <input type="range" min={0} max={1.5} step={0.05} value={synthVolume}
            aria-label={t("synthVolume")} className="no-drag w-20"
            style={{ accentColor: "#7c3aed" }}
            onChange={(e) => setSynthVolume(+e.target.value)} />
        )}
        <button className={btn} style={toggleStyle(metronome, "#4f46e5")} disabled={!ready}
          aria-pressed={metronome} onClick={() => setMetronome((v) => !v)}
          title={t("clickTitle")}>
          <Timer size={14} /> {t("click")}
        </button>
        {(metronome || countIn) && (
          <input type="range" min={1} max={CLICK_MAX} step={0.5} value={clickVolume}
            aria-label={t("clickVolume")} title={t("clickVolume")} className="no-drag w-20"
            style={{ accentColor: "#4f46e5" }}
            onChange={(e) => changeClickVolume(+e.target.value)} />
        )}
        {hasMedia && (
          <button className={btn} style={toggleStyle(calibrating, "#d97706")}
            aria-pressed={calibrating} onClick={() => setCalibrating((v) => !v)}>
            <Anchor size={14} /> {t("align")}
          </button>
        )}
        {semitones !== 0 && (
          <span className="text-amber-400 text-xs">
            {t("transposed")}
          </span>
        )}
        <div className="flex-1" />
        {onClose && (
          <button className={btn} style={toggleStyle(false)} onClick={onClose} aria-label={t("close")} title={t("close")}>
            <X size={14} />
          </button>
        )}
      </div>

      {/* Calage */}
      {hasMedia && calibrating && (
        <div
          className="flex items-center gap-2 px-6 py-2 flex-wrap text-xs flex-shrink-0"
          style={{ background: "rgba(217,119,6,0.08)", borderBottom: "1px solid var(--line)" }}
        >
          <span className="text-gray-300" role="status">
            {aligning === "running"
              ? t("alignRunning")
              : autoAligned
                ? t("alignAuto")
                : anchors.length
                  ? t("alignDone")
                  : aligning === "failed"
                    ? t("alignFailed")
                    : t("alignStart")}
          </span>
          {aligning !== "running" && !autoAligned && (
            <button className={btn} style={toggleStyle(true, "#d97706")} disabled={!score} onClick={anchorHere}>
              {anchors.length ? t("againHere") : t("startHere")}
            </button>
          )}
          {aligning !== "running" && anchors.length > 0 && (
            <button className={btn} style={toggleStyle(false)} onClick={() => onAnchorsChange?.([])}>
              {autoAligned ? t("alignManual") : t("alignReset")}
            </button>
          )}
          {aligning === "idle" && !autoAligned && autoAlign && (
            <button className={btn} style={toggleStyle(false)} disabled={!score} onClick={() => void alignAutomatically()}>
              {t("alignAutoButton")}
            </button>
          )}
        </div>
      )}

      {error && <p className="px-6 py-2 text-red-400 text-xs">{t("readError", { error })}</p>}

      <Fretboard api={score ? apiRef.current : null} track={score?.tracks[trackIndex]} visible={fretboard} />

      {/* Partition */}
      <div ref={scrollRef} className="tab-scroll flex-1 min-h-0 overflow-y-auto relative"
        style={{ cursor: "pointer" }}>
        <div ref={hostRef} />
      </div>

      {/* Pistes */}
      {tracksOpen && (
        <div className="flex-shrink-0 py-1.5" style={{ borderTop: "1px solid var(--line)" }}>
          {stems.length > 0 && (
            <div className="px-6 pb-1.5 flex flex-wrap items-center gap-1.5">
              <span className="text-gray-500 text-xs mr-1">{t("song")}</span>
              {stems.map((s) => (
                <button key={s.key} onClick={s.toggle} aria-pressed={!s.muted} data-stem={s.key}
                  title={s.muted ? t("unmuteStem") : t("muteStem")}
                  className="no-drag px-2 py-0.5 rounded-lg text-xs font-semibold"
                  style={{
                    background: s.muted ? "transparent" : s.color,
                    color: s.muted ? "rgb(var(--gray-500))" : "white",
                    border: `1px solid ${s.muted ? "var(--line-3)" : s.color}`,
                    textDecoration: s.muted ? "line-through" : undefined,
                  }}>
                  {s.label}
                </button>
              ))}
            </div>
          )}
          {score && (
            <TrackTimeline api={apiRef.current} score={score} trackIndex={trackIndex} mix={mix}
              showVolume={synthOn} onSelect={showTrack} onPatch={patchTrack} onSeekBar={seekBar} />
          )}
        </div>
      )}

      {/* Transport du lecteur autonome */}
      {!hasMedia && (
        <div className="flex items-center gap-3 px-6 py-4 flex-shrink-0" style={{ borderTop: "1px solid var(--line)" }}>
          <button disabled={!ready} onClick={() => apiRef.current?.playPause()} aria-label={playing ? t("pause") : t("play")} title={t("spacebar")}
            className="w-10 h-10 rounded-full flex items-center justify-center text-white disabled:opacity-40"
            style={{ background: "linear-gradient(135deg, #7c3aed, #d946ef)" }}>
            {playing ? <Pause size={16} /> : <Play size={16} className="ml-0.5" />}
          </button>
          <button className={btn} style={toggleStyle(false)} disabled={!ready} onClick={() => apiRef.current?.stop()} aria-label={t("toStart")} title={t("toStart")}>
            <Square size={14} />
          </button>
          <span className="text-gray-500 text-xs tabular-nums">
            {fmt(position.time)} / {fmt(position.end)}
          </span>
          <div className="flex-1" />
          <button className={btn} style={toggleStyle(countIn, "#4f46e5")} aria-pressed={countIn} onClick={() => setCountIn((v) => !v)}>
            {t("countIn")}
          </button>
          <button className={btn} style={toggleStyle(looping, "#d97706")} aria-pressed={looping} onClick={() => setLooping((v) => !v)}
            title={t("loopTitle")}>
            <Repeat size={14} /> {t("loop")}
          </button>
          <label className="flex items-center gap-2 text-xs text-gray-300">
            {Math.round(speed * 100)} %
            <input type="range" min={0.25} max={1.5} step={0.05} value={speed} aria-label={t("speed")}
              style={{ accentColor: "#7c3aed" }} onChange={(e) => setSpeed(+e.target.value)} />
          </label>
        </div>
      )}
    </section>
  );
}
