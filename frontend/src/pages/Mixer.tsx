import { lazy, Suspense, useEffect, useRef, useState, useCallback } from "react";
import { useParams, useNavigate } from "react-router";
import { useTranslations } from "use-intl";
import {
  ArrowLeft,
  Play,
  Pause,
  Download,
  Repeat,
  Timer,
  TrendingUp,
  FolderArchive,
  FileMusic,
  Music,
} from "lucide-react";
import WaveTrack, { type WaveTrackHandle } from "@/components/WaveTrack";
import {
  getStems,
  exportMix,
  exportDawPack,
  getBpm,
  getKey,
  transposeStems,
  getTab,
  uploadTab,
  saveTabMeta,
  alignTab,
  TAB_EXTENSIONS,
  type TabMeta,
  MAX_SEMITONES,
  type ExportFormat,
  type MusicKey,
  type Stems,
} from "@/lib/api";
import { formatKey } from "@/lib/musicKey";
import { useLocaleContext } from "@/lib/locale";
import { useMetronome } from "@/hooks/useMetronome";
import { useSpacebar } from "@/hooks/useSpacebar";
import { TRAINER_OPTIONS, useSpeedTrainer } from "@/hooks/useSpeedTrainer";
import type { WrittenTab } from "@/lib/tabSync";

// Chargé à la demande : alphaTab pèse plus que tout le reste de l'interface.
const TabPlayer = lazy(() => import("@/components/TabPlayer"));

// Les pistes dépendent du mode de séparation du job (4 ou 6) : la liste vient
// du backend (getStems), dans l'ordre d'affichage.
const STEM_COLORS: Record<string, string> = {
  vocals: "#f97316",
  drums: "#3b82f6",
  bass: "#22c55e",
  guitar: "#eab308",
  piano: "#ec4899",
  other: "#8b5cf6",
};
const FALLBACK_COLOR = "#6b7280";
const DEFAULT_VOLUME = 0.7;

type StemKey = string;

// Préréglages : pistes gardées audibles (les autres sont mutées, le solo est
// remis à zéro). Un préréglage n'apparaît que si ses pistes existent.
type PresetId = "all" | "karaoke" | "acapella" | "noDrums" | "noBass" | "rhythm";
const PRESETS: {
  id: PresetId;
  requires: StemKey[];
  keep: (key: StemKey) => boolean;
}[] = [
  { id: "all", requires: [], keep: () => true },
  { id: "karaoke", requires: ["vocals"], keep: (k) => k !== "vocals" },
  { id: "acapella", requires: ["vocals"], keep: (k) => k === "vocals" },
  { id: "noDrums", requires: ["drums"], keep: (k) => k !== "drums" },
  { id: "noBass", requires: ["bass"], keep: (k) => k !== "bass" },
  { id: "rhythm", requires: ["drums", "bass"], keep: (k) => k === "drums" || k === "bass" },
];

const EXPORT_FORMATS: ExportFormat[] = ["mp3", "wav"];
const EXPORT_FORMAT_STORAGE_KEY = "stemcut.exportFormat";

function loadExportFormat(): ExportFormat {
  try {
    const v = localStorage.getItem(EXPORT_FORMAT_STORAGE_KEY);
    return v === "wav" ? "wav" : "mp3";
  } catch {
    return "mp3";
  }
}

function formatTime(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}

export default function MixerPage() {
  const { jobId = "" } = useParams<{ jobId: string }>();
  const navigate = useNavigate();
  const t = useTranslations("mixer");
  const tTabs = useTranslations("tabs");

  const stemLabel = (key: StemKey): string => {
    const msgKey = `stem${key[0].toUpperCase()}${key.slice(1)}`;
    return t.has(msgKey) ? t(msgKey) : key;
  };

  const [stems, setStems] = useState<Stems | null>(null);
  const stemKeys: StemKey[] = stems ? Object.keys(stems) : [];
  // Pour les callbacks mémorisés (deps vides) qui parcourent les pistes.
  const stemKeysRef = useRef<StemKey[]>([]);
  stemKeysRef.current = stemKeys;
  const [loadError, setLoadError] = useState("");

  const waveRefs = useRef<Partial<Record<StemKey, WaveTrackHandle>>>({});
  const readyCount = useRef(0);

  const [allReady, setAllReady] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [speed, setSpeed] = useState(1);
  // Valeurs absentes = non muté / pas solo / volume par défaut.
  const [muted, setMuted] = useState<Record<StemKey, boolean>>({});
  const [solo, setSolo] = useState<Record<StemKey, boolean>>({});
  const [volumes, setVolumes] = useState<Record<StemKey, number>>({});
  const [exporting, setExporting] = useState(false);
  const [exportFormat, setExportFormatState] =
    useState<ExportFormat>(loadExportFormat);
  const setExportFormat = (f: ExportFormat) => {
    setExportFormatState(f);
    try {
      localStorage.setItem(EXPORT_FORMAT_STORAGE_KEY, f);
    } catch {
      /* stockage indisponible : le choix vaut pour la session */
    }
  };
  const [exportingDaw, setExportingDaw] = useState(false);
  const [toasts, setToasts] = useState<
    { id: number; type: "success" | "error"; message: string }[]
  >([]);
  const toastIdRef = useRef(0);

  const addToast = useCallback((type: "success" | "error", message: string) => {
    const id = ++toastIdRef.current;
    setToasts((prev) => [...prev, { id, type, message }]);
    setTimeout(
      () => setToasts((prev) => prev.filter((t) => t.id !== id)),
      5000,
    );
  }, []);

  // BPM state
  const [bpm, setBpm] = useState<number | null>(null);
  const [firstBeat, setFirstBeat] = useState(0);
  const [bpmLoading, setBpmLoading] = useState(false);
  const [musicKey, setMusicKey] = useState<MusicKey | null>(null);
  const [keyLoading, setKeyLoading] = useState(false);

  // Transposition : `semitones` = intervalle des pistes chargées,
  // `targetSemitones` = valeur choisie (appliquée après un court délai, pour
  // qu'une série de clics ne lance qu'un seul rendu).
  const [semitones, setSemitones] = useState(0);
  const [targetSemitones, setTargetSemitones] = useState(0);
  const [transposing, setTransposing] = useState(false);
  // Incrémenté à chaque changement de pistes : remonte les WaveTrack.
  const [trackGeneration, setTrackGeneration] = useState(0);
  // Position / lecture à restaurer une fois les pistes transposées chargées.
  const resumeRef = useRef<{ time: number; playing: boolean } | null>(null);
  const { locale } = useLocaleContext();
  const currentTimeRef = useRef(0);

  // Tablature attachée au morceau
  const [tab, setTab] = useState<{ data: Uint8Array; meta: TabMeta } | null>(null);
  const [tabMode, setTabMode] = useState(false);
  const tabInputRef = useRef<HTMLInputElement>(null);

  // Loop state
  const [loopMode, setLoopMode] = useState(false);
  const [loopStart, setLoopStart] = useState<number | null>(null);
  const [loopEnd, setLoopEnd] = useState<number | null>(null);
  const [isSelecting, setIsSelecting] = useState(false);

  // Refs to avoid stale closures in event handlers
  const durationRef = useRef(0);
  const loopRef = useRef({ enabled: false, start: 0, end: 0 });
  // Live refs updated directly during drag (not waiting for React state)
  const liveLoopStartRef = useRef<number | null>(null);
  const liveLoopEndRef = useRef<number | null>(null);
  const seekBarRef = useRef<HTMLDivElement>(null);
  const selectingRef = useRef(false);
  const selectAnchorRef = useRef(0);

  useEffect(() => {
    durationRef.current = duration;
  }, [duration]);

  useEffect(() => {
    loopRef.current = {
      enabled: loopMode,
      start: loopStart ?? 0,
      end: loopEnd ?? 0,
    };
  }, [loopMode, loopStart, loopEnd]);

  // Fetch stems
  useEffect(() => {
    getStems(jobId)
      .then(({ stems }) => setStems(stems))
      .catch(() => setLoadError(t("loadError")));
  }, [jobId, t]);

  useEffect(() => {
    getTab(jobId)
      .then((loaded) => {
        setTab(loaded);
      })
      .catch(() => setTab(null));
  }, [jobId]);

  // Fetch BPM once stems are loaded
  useEffect(() => {
    if (!stems) return;
    setBpmLoading(true);
    getBpm(jobId)
      .then(({ bpm: b, first_beat }) => {
        setBpm(Math.round(b));
        setFirstBeat(first_beat);
      })
      .catch(() => {})
      .finally(() => setBpmLoading(false));
  }, [jobId, stems]);

  // Tonalité, en parallèle du BPM (~5-10 s au premier calcul, puis en cache)
  useEffect(() => {
    if (!stems) return;
    setKeyLoading(true);
    getKey(jobId)
      .then(setMusicKey)
      .catch(() => setMusicKey(null))
      .finally(() => setKeyLoading(false));
  }, [jobId, stems]);

  // Metronome (Web Audio API, synchronisé avec la lecture)
  const { metroEnabled, setMetroEnabled, metroVolume, setMetroVolume } =
    useMetronome(isPlaying, currentTimeRef, bpm ?? 0, speed, firstBeat);

  // Compute effective volume for a stem considering mute/solo
  const getEffectiveVolume = useCallback(
    (
      key: StemKey,
      muteS: Record<StemKey, boolean>,
      soloS: Record<StemKey, boolean>,
      vols: Record<StemKey, number>,
    ) => {
      if (muteS[key]) return 0;
      const anySolo = stemKeysRef.current.some((k) => soloS[k]);
      if (anySolo && !soloS[key]) return 0;
      return vols[key] ?? DEFAULT_VOLUME;
    },
    [],
  );

  // Apply volumes to all wavesurfer instances
  const applyVolumes = useCallback(
    (
      muteS: Record<StemKey, boolean>,
      soloS: Record<StemKey, boolean>,
      vols: Record<StemKey, number>,
    ) => {
      stemKeysRef.current.forEach((key) => {
        waveRefs.current[key]?.setVolume(
          getEffectiveVolume(key, muteS, soloS, vols),
        );
      });
    },
    [getEffectiveVolume],
  );

  // Valeurs courantes lues par handleReady (callback mémorisé sans deps)
  // pour restaurer le mixage après le rechargement des pistes transposées.
  const speedRef = useRef(speed);
  speedRef.current = speed;
  const applyVolumesRef = useRef(() => {});
  applyVolumesRef.current = () => applyVolumes(muted, solo, volumes);

  // Applique la transposition choisie (après 500 ms sans nouveau clic).
  useEffect(() => {
    if (!stems || targetSemitones === semitones) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      setTransposing(true);
      try {
        const next = await transposeStems(jobId, targetSemitones);
        if (cancelled) return;
        resumeRef.current = {
          time: currentTimeRef.current,
          playing: isPlayingRef.current,
        };
        stemKeysRef.current.forEach((k) => waveRefs.current[k]?.pause());
        setIsPlaying(false);
        readyCount.current = 0;
        setAllReady(false);
        setSemitones(targetSemitones);
        setStems(next);
        setTrackGeneration((g) => g + 1);
      } catch (err) {
        if (cancelled) return;
        setTargetSemitones(semitones);
        addToast(
          "error",
          t("transposeError", {
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      } finally {
        if (!cancelled) setTransposing(false);
      }
    }, 500);
    return () => {
      // Nouvelle valeur choisie pendant le rendu : on ignore la réponse en
      // cours (le fichier reste en cache côté backend) et on libère l'indicateur.
      cancelled = true;
      clearTimeout(timer);
      setTransposing(false);
    };
  }, [targetSemitones, semitones, stems, jobId, addToast, t]);

  const handleReady = useCallback((key: StemKey) => {
    waveRefs.current[key] = waveRefs.current[key];
    readyCount.current++;
    if (readyCount.current === stemKeysRef.current.length) {
      const dur = waveRefs.current[stemKeysRef.current[0]]?.getDuration() ?? 0;
      setDuration(dur);
      setAllReady(true);
      // Après une transposition : mêmes volumes, vitesse et position qu'avant.
      const resume = resumeRef.current;
      if (resume) {
        resumeRef.current = null;
        applyVolumesRef.current();
        stemKeysRef.current.forEach((k) => {
          const ws = waveRefs.current[k];
          ws?.setPlaybackRate(speedRef.current);
          if (dur > 0) ws?.seekTo(resume.time / dur);
        });
        setCurrentTime(resume.time);
        currentTimeRef.current = resume.time;
        if (resume.playing) {
          stemKeysRef.current.forEach((k) => waveRefs.current[k]?.play());
          setIsPlaying(true);
        }
      }
    }
  }, []);

  // Un passage ne compte que s'il a été joué presque en entier depuis le dernier
  // départ ou déplacement : cliquer près de la fin ne fait pas accélérer.
  const passStartRef = useRef(0);
  const passDoneRef = useRef(() => {});
  const restartLoop = useCallback(() => {
    const { start, end } = loopRef.current;
    const all = stemKeysRef.current.map((key) => waveRefs.current[key]);
    all.forEach((ws) => ws?.seekTo(start / durationRef.current));
    // Une piste arrivée au bout du fichier s'est mise en pause toute seule.
    if (isPlayingRef.current) all.forEach((ws) => ws?.play());
    setCurrentTime(start);
    currentTimeRef.current = start;
    const played = ((performance.now() - passStartRef.current) / 1000) * speedRef.current;
    passStartRef.current = performance.now();
    if (played >= (end - start) * 0.8) passDoneRef.current();
  }, []);

  const handleTimeUpdate = useCallback((t: number) => {
    setCurrentTime(t);
    currentTimeRef.current = t;
    const { enabled, start, end } = loopRef.current;
    if (enabled && end - start > 0.3 && t >= end && durationRef.current > 0) restartLoop();
  }, [restartLoop]);

  const handleFinish = useCallback(() => {
    if (loopRef.current.enabled && durationRef.current > 0) {
      restartLoop();
    } else {
      setIsPlaying(false);
      setCurrentTime(0);
    }
  }, [restartLoop]);

  const togglePlay = useCallback(() => {
    const all = stemKeysRef.current.map((k) => waveRefs.current[k]).filter(
      Boolean,
    ) as WaveTrackHandle[];
    if (isPlaying) {
      all.forEach((ws) => ws.pause());
      setIsPlaying(false);
    } else {
      const { enabled, start } = loopRef.current;
      const dur = durationRef.current;
      if (enabled && dur > 0) {
        all.forEach((ws) => ws.seekTo(start / dur));
        setCurrentTime(start);
      }
      passStartRef.current = performance.now();
      all.forEach((ws) => ws.play());
      setIsPlaying(true);
    }
  }, [isPlaying]);

  useSpacebar(togglePlay, allReady);

  const setSpeedAll = useCallback((r: number) => {
    setSpeed(r);
    stemKeysRef.current.forEach((key) => waveRefs.current[key]?.setPlaybackRate(r));
  }, []);

  const hasLoop =
    loopMode &&
    loopStart !== null &&
    loopEnd !== null &&
    loopEnd - loopStart > 0.3 &&
    duration > 0;

  const trainer = useSpeedTrainer(
    hasLoop && !isSelecting ? `${loopStart}-${loopEnd}` : null,
    speed,
    setSpeedAll,
  );
  passDoneRef.current = trainer.passDone;

  // Seek all tracks to a given time in seconds
  const seekAllToTime = useCallback((t: number) => {
    const dur = durationRef.current;
    if (!dur) return;
    passStartRef.current = performance.now();
    stemKeysRef.current.forEach((key) => waveRefs.current[key]?.seekTo(t / dur));
    setCurrentTime(t);
  }, []);

  const importTab = useCallback(
    async (file?: File) => {
      if (!file) return;
      try {
        const meta = await uploadTab(jobId, file);
        setTab({ data: new Uint8Array(await file.arrayBuffer()), meta });
        setTabMode(true);
      } catch (err) {
        addToast("error", tTabs("importError", { error: err instanceof Error ? err.message : String(err) }));
      }
    },
    [jobId, addToast, tTabs],
  );

  const patchTab = useCallback(
    (patch: Partial<Pick<TabMeta, "track" | "anchors">>) => {
      setTab((prev) => prev && { ...prev, meta: { ...prev.meta, ...patch } });
      saveTabMeta(jobId, patch).catch((err) =>
        addToast("error", tTabs("alignSaveError", { error: err instanceof Error ? err.message : String(err) })),
      );
    },
    [jobId, addToast, tTabs],
  );

  const saveAnchors = useCallback(
    (anchors: TabMeta["anchors"]) => patchTab({ anchors }),
    [patchTab],
  );
  const autoAlign = useCallback((written: WrittenTab) => alignTab(jobId, written), [jobId]);

  // Passage sélectionné dans la tablature → boucle A/B du mixer
  const loopFromTab = useCallback(
    (start: number, end: number) => {
      setLoopMode(true);
      setLoopStart(start);
      setLoopEnd(Math.min(end, durationRef.current));
      seekAllToTime(start);
    },
    [seekAllToTime],
  );

  // Get audio time from mouse X relative to a DOM rect
  const getTimeFromRect = useCallback(
    (clientX: number, rect: DOMRect): number => {
      const f = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      return f * durationRef.current;
    },
    [],
  );

  // Get audio time from mouse X on the seek bar
  const getTimeFromX = useCallback(
    (clientX: number): number => {
      if (!seekBarRef.current) return 0;
      return getTimeFromRect(
        clientX,
        seekBarRef.current.getBoundingClientRect(),
      );
    },
    [getTimeFromRect],
  );

  // Ref that stores the bounding rect of the element currently being dragged (seekbar or waveform)
  const activeDragRectRef = useRef<DOMRect | null>(null);

  // Shared logic: start a loop selection or a seek from any element
  const startInteraction = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (!allReady) return;
      const rect = e.currentTarget.getBoundingClientRect();
      const t = getTimeFromRect(e.clientX, rect);
      if (loopMode) {
        activeDragRectRef.current = rect;
        selectingRef.current = true;
        selectAnchorRef.current = t;
        liveLoopStartRef.current = t;
        liveLoopEndRef.current = t;
        setLoopStart(t);
        setLoopEnd(t);
        setIsSelecting(true);
      } else {
        seekAllToTime(t);
      }
    },
    [allReady, loopMode, getTimeFromRect, seekAllToTime],
  );

  const loopModeRef = useRef(false);
  useEffect(() => {
    loopModeRef.current = loopMode;
  }, [loopMode]);

  const isPlayingRef = useRef(false);
  useEffect(() => {
    isPlayingRef.current = isPlaying;
  }, [isPlaying]);

  // Window events for loop selection drag
  useEffect(() => {
    const onMouseMove = (e: MouseEvent) => {
      if (!selectingRef.current || !activeDragRectRef.current) return;
      const t = getTimeFromRect(e.clientX, activeDragRectRef.current);
      const anchor = selectAnchorRef.current;
      const start = Math.min(anchor, t);
      const end = Math.max(anchor, t);
      liveLoopStartRef.current = start;
      liveLoopEndRef.current = end;
      setLoopStart(start);
      setLoopEnd(end);
    };
    const onMouseUp = () => {
      if (selectingRef.current) {
        const start = liveLoopStartRef.current;
        const end = liveLoopEndRef.current;
        const dur = durationRef.current;
        if (start !== null && end !== null && end - start > 0.3 && dur > 0) {
          stemKeysRef.current.forEach((key) =>
            waveRefs.current[key]?.seekTo(start / dur),
          );
          setCurrentTime(start);
          passStartRef.current = performance.now();
        }
      }
      selectingRef.current = false;
      activeDragRectRef.current = null;
      setIsSelecting(false);
    };
    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
    return () => {
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
    };
  }, [getTimeFromRect]);

  const handleSeekBarMouseDown = startInteraction;
  const handleWaveformMouseDown = startInteraction;

  const toggleLoopMode = () => {
    if (loopMode) trainer.stop();
    setLoopMode((prev) => {
      if (prev) {
        setLoopStart(null);
        setLoopEnd(null);
      }
      return !prev;
    });
  };

  const toggleMute = useCallback(
    (key: StemKey) => {
      setMuted((prev) => {
        const next = { ...prev, [key]: !prev[key] };
        applyVolumes(next, solo, volumes);
        return next;
      });
    },
    [solo, volumes, applyVolumes],
  );

  const toggleSolo = useCallback(
    (key: StemKey) => {
      setSolo((prev) => {
        const next = { ...prev, [key]: !prev[key] };
        applyVolumes(muted, next, volumes);
        return next;
      });
    },
    [muted, volumes, applyVolumes],
  );

  const handleVolumeChange = useCallback(
    (key: StemKey, v: number) => {
      setVolumes((prev) => {
        const next = { ...prev, [key]: v };
        applyVolumes(muted, solo, next);
        return next;
      });
    },
    [muted, solo, applyVolumes],
  );

  const applyPreset = useCallback(
    (id: PresetId) => {
      const preset = PRESETS.find((p) => p.id === id);
      if (!preset) return;
      const nextMuted: Record<StemKey, boolean> = {};
      stemKeysRef.current.forEach((k) => {
        if (!preset.keep(k)) nextMuted[k] = true;
      });
      setMuted(nextMuted);
      setSolo({});
      applyVolumes(nextMuted, {}, volumes);
    },
    [volumes, applyVolumes],
  );

  // Préréglage correspondant exactement à l'état mute/solo actuel, s'il y en a un.
  const activePreset: PresetId | null = (() => {
    if (stemKeys.some((k) => solo[k])) return null;
    const match = PRESETS.find(
      (p) =>
        p.requires.every((r) => stemKeys.includes(r)) &&
        stemKeys.every((k) => !!muted[k] === !p.keep(k)),
    );
    return match?.id ?? null;
  })();

  const handleExport = useCallback(async () => {
    setExporting(true);
    try {
      // Le niveau par défaut du Mixer (70 %) correspond au niveau d'origine
      // de la piste : à volumes inchangés, l'export sonne comme avant.
      const gains: Record<StemKey, number> = {};
      stemKeysRef.current.forEach((k) => {
        gains[k] = getEffectiveVolume(k, muted, solo, volumes) / DEFAULT_VOLUME;
      });
      if (!Object.values(gains).some((g) => g > 0)) {
        addToast("error", t("exportNothing"));
        return;
      }
      const { blob, filename } = await exportMix(
        jobId,
        gains,
        semitones,
        exportFormat,
      );

      if (window.electronAPI?.saveDownload) {
        const base64 = await blobToBase64(blob);
        const savedPath = await window.electronAPI.saveDownload(
          base64,
          filename,
        );
        addToast("success", t("toastSaved", { filename: savedPath.split(/[\\/]/).pop() ?? filename }));
      } else {
        triggerBrowserDownload(blob, filename);
        addToast("success", t("toastDownload", { filename }));
      }
    } catch (err) {
      addToast("error", t("toastExportError", { error: err instanceof Error ? err.message : String(err) }));
    } finally {
      setExporting(false);
    }
  }, [
    jobId,
    muted,
    solo,
    volumes,
    semitones,
    exportFormat,
    getEffectiveVolume,
    addToast,
    t,
  ]);

  const handleDawExport = useCallback(async () => {
    setExportingDaw(true);
    try {
      const { blob, filename } = await exportDawPack(jobId, semitones);

      if (window.electronAPI?.saveDownload) {
        const base64 = await blobToBase64(blob);
        const savedPath = await window.electronAPI.saveDownload(
          base64,
          filename,
        );
        addToast("success", t("toastDawSaved", { filename: savedPath.split(/[\\/]/).pop() ?? filename }));
      } else {
        triggerBrowserDownload(blob, filename);
        addToast("success", t("toastDownload", { filename }));
      }
    } catch (err) {
      addToast("error", t("toastDawError", { error: err instanceof Error ? err.message : String(err) }));
    } finally {
      setExportingDaw(false);
    }
  }, [jobId, semitones, addToast, t]);

  const triggerBrowserDownload = (blob: Blob, filename: string) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const blobToBase64 = (blob: Blob): Promise<string> =>
    new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => {
        const dataUrl = String(reader.result || "");
        const base64 = dataUrl.includes(",") ? dataUrl.split(",")[1] : "";
        resolve(base64);
      };
      reader.onerror = () => reject(new Error(t("readFileError")));
      reader.readAsDataURL(blob);
    });

  if (loadError) {
    return (
      <div
        className="min-h-screen flex items-center justify-center"
        style={{ background: "var(--bg)" }}
      >
        <div className="text-center">
          <p className="text-red-400 mb-4">{loadError}</p>
          <button
            onClick={() => navigate("/")}
            className="text-violet-400 hover:underline text-sm"
          >
            {t("backHome")}
          </button>
        </div>
      </div>
    );
  }

  if (!stems) {
    return (
      <div
        className="min-h-screen flex items-center justify-center"
        style={{ background: "var(--bg)" }}
      >
        <p className="text-gray-500 text-sm">{t("loadingStems")}</p>
      </div>
    );
  }

  const fraction = duration ? currentTime / duration : 0;

  return (
    <div
      // h-screen (pas min-h-screen) : avec 6 pistes, seule la liste défile et
      // la barre de lecture reste visible en bas de la fenêtre.
      className="h-screen flex flex-col"
      style={{ background: "var(--bg)" }}
    >
      {/* Header */}
      <header
        className="flex items-center gap-4 px-6 py-4 flex-shrink-0"
        style={{ borderBottom: "1px solid var(--line)", paddingTop: "48px" }}
      >
        <button
          onClick={() => navigate("/bibliotheque")}
          className="no-drag p-2 rounded-lg text-gray-400 hover:text-ink hover:bg-control transition-colors"
        >
          <ArrowLeft size={18} />
        </button>

        {/* Largeur fixe : le sélecteur de mode reste au même endroit sur les deux écrans */}
        <div className="w-40 flex-shrink-0">
          <p className="text-gray-600 text-xs font-medium tracking-widest uppercase">
            {t("headerProject")}
          </p>
          <p className="text-ink font-semibold text-sm">
            {tabMode ? tTabs("modeTab") : t("headerTitle")}
          </p>
        </div>

        {/* Mode : mixer ou tablature */}
        <div className="no-drag flex flex-shrink-0 rounded-xl overflow-hidden" style={{ border: "1px solid var(--line-3)" }}
          role="radiogroup" aria-label="Mode">
          {([[false, tTabs("modeMixer")], [true, tTabs("modeTab")]] as const).map(([on, label]) => (
            <button key={String(on)} role="radio" aria-checked={tabMode === on} disabled={!allReady}
              onClick={() => setTabMode(on)}
              className="px-4 py-2 text-sm font-semibold disabled:opacity-40"
              style={{ background: tabMode === on ? "#7c3aed" : "var(--surface)", color: tabMode === on ? "white" : "rgb(var(--gray-400))" }}>
              {label}
            </button>
          ))}
        </div>
        <input
            ref={tabInputRef}
            type="file"
            accept={TAB_EXTENSIONS.join(",")}
            className="hidden"
            onChange={(e) => {
              void importTab(e.target.files?.[0]);
              e.target.value = "";
            }}
          />

        <div className="flex-1" />
        {tabMode && tab && (
          <button onClick={() => tabInputRef.current?.click()}
            className="no-drag px-3 py-2 rounded-xl text-xs text-gray-400 hover:text-ink">
            {tTabs("changeFile")}
          </button>
        )}

        <div className={tabMode ? "hidden" : "flex items-center gap-3"}>
          <p className="text-gray-500 text-xs">
            {allReady ? t("exportHint") : t("loadingWaveforms")}
          </p>
          <button
            onClick={handleDawExport}
            disabled={exportingDaw || !allReady}
            className="no-drag flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-semibold text-ink disabled:opacity-40 transition-opacity"
            style={{ background: "var(--button)", border: "1px solid var(--line-3)" }}
          >
            <FolderArchive size={14} />
            {exportingDaw ? t("exportDawLoading") : t("exportDaw")}
          </button>
          <div
            className="no-drag flex rounded-xl overflow-hidden"
            style={{ border: "1px solid var(--line-3)" }}
            role="radiogroup"
            aria-label={t("exportFormatLabel")}
            title={t("exportFormatLabel")}
          >
            {EXPORT_FORMATS.map((f) => (
              <button
                key={f}
                role="radio"
                aria-checked={exportFormat === f}
                onClick={() => setExportFormat(f)}
                className="px-2.5 py-2 text-xs font-semibold transition-colors"
                style={{
                  background: exportFormat === f ? "#374151" : "var(--surface)",
                  color: exportFormat === f ? "white" : "rgb(var(--gray-500))",
                }}
              >
                {f.toUpperCase()}
              </button>
            ))}
          </div>
          <button
            onClick={handleExport}
            disabled={exporting || !allReady}
            className="no-drag flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-semibold text-white disabled:opacity-40 transition-opacity"
            style={{ background: "linear-gradient(135deg, #7c3aed, #d946ef)" }}
          >
            <Download size={14} />
            {exporting ? t("exportLoading") : t("exportMix")}
          </button>
        </div>
      </header>

      {/* Préréglages */}
      <div
        className={`${tabMode ? "hidden" : "flex"} items-center gap-2 px-6 py-3 flex-shrink-0 flex-wrap`}
        style={{ borderBottom: "1px solid var(--line)" }}
      >
        <span className="text-gray-600 text-xs font-medium tracking-widest uppercase mr-1">
          {t("presetsLabel")}
        </span>
        {PRESETS.filter((p) => p.requires.every((r) => stemKeys.includes(r))).map(
          (p) => {
            const active = activePreset === p.id;
            return (
              <button
                key={p.id}
                onClick={() => applyPreset(p.id)}
                aria-pressed={active}
                className="no-drag px-3 py-1 rounded-full text-xs font-semibold transition-colors"
                style={{
                  background: active ? "#7c3aed" : "var(--surface)",
                  color: active ? "white" : "rgb(var(--gray-400))",
                  border: `1px solid ${active ? "#7c3aed" : "var(--line)"}`,
                }}
              >
                {t(`preset_${p.id}`)}
              </button>
            );
          },
        )}
      </div>

      {/* Tablature */}
      {tabMode && !tab && (
        <div className="flex-1 flex flex-col items-center justify-center gap-4 text-sm text-gray-400"
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => { e.preventDefault(); void importTab(e.dataTransfer.files[0]); }}>
          <p>{tTabs("dropHere")}</p>
          <button onClick={() => tabInputRef.current?.click()}
            className="no-drag flex items-center gap-2 px-4 py-2 rounded-xl font-semibold text-white"
            style={{ background: "linear-gradient(135deg, #7c3aed, #d946ef)" }}>
            <FileMusic size={14} /> {tTabs("chooseFile")}
          </button>
        </div>
      )}
      {tab && tabMode && (
        <div className="min-h-0 flex-1">
          <Suspense fallback={null}>
            <TabPlayer
              data={tab.data}
              filename={tab.meta.filename}
              initialTrack={tab.meta.track}
              onTrackChange={(track) => patchTab({ track })}
              anchors={tab.meta.anchors}
              onAnchorsChange={saveAnchors}
              autoAlign={autoAlign}
              stems={stemKeys.map((key) => ({
                key,
                label: stemLabel(key),
                color: STEM_COLORS[key] ?? FALLBACK_COLOR,
                muted: !!muted[key],
                toggle: () => toggleMute(key),
              }))}
              media={{
                getTime: () =>
                  waveRefs.current[stemKeysRef.current[0]]?.getCurrentTime() ?? 0,
                duration,
                isPlaying: isPlaying && allReady,
                speed,
                semitones,
                hasLoop,
                onSeek: seekAllToTime,
                onLoop: loopFromTab,
              }}
            />
          </Suspense>
        </div>
      )}

      {/* Tracks */}
      {/* En mode tablature, les pistes restent montées (ce sont elles qui jouent)
          et gardent leur largeur, pour ne pas redessiner les waveforms. */}
      <div
        className={
          tabMode
            ? "h-0 overflow-hidden px-6 flex flex-col gap-3 flex-shrink-0"
            : "flex-1 min-h-0 overflow-y-auto py-4 px-6 flex flex-col gap-3"
        }
        aria-hidden={tabMode}
        inert={tabMode}
      >
        {stemKeys.map((key, index) => {
          const color = STEM_COLORS[key] ?? FALLBACK_COLOR;
          const isMuted = !!muted[key];
          const isSolo = !!solo[key];
          const vol = volumes[key] ?? DEFAULT_VOLUME;
          const label = stemLabel(key);

          return (
            <div
              key={key}
              className="flex items-center gap-4 rounded-2xl px-4 py-3"
              style={{ background: "var(--surface)", border: "1px solid var(--line)" }}
            >
              {/* Icon */}
              <div
                className="w-9 h-9 rounded-xl flex items-center justify-center flex-shrink-0 text-white font-bold text-xs"
                style={{ background: color }}
              >
                {label[0].toUpperCase()}
              </div>

              {/* Label + controls */}
              <div className="flex flex-col gap-1 w-24 flex-shrink-0">
                <span className="text-ink text-sm font-medium">{label}</span>
                <div className="flex gap-1">
                  <button
                    onClick={() => toggleMute(key)}
                    className="px-1.5 py-0.5 rounded text-xs font-bold transition-colors"
                    style={{
                      background: isMuted ? "#ef4444" : "var(--control)",
                      color: isMuted ? "white" : "rgb(var(--gray-400))",
                    }}
                  >
                    M
                  </button>
                  <button
                    onClick={() => toggleSolo(key)}
                    className="px-1.5 py-0.5 rounded text-xs font-bold transition-colors"
                    style={{
                      background: isSolo ? "#f59e0b" : "var(--control)",
                      color: isSolo ? "white" : "rgb(var(--gray-400))",
                    }}
                  >
                    S
                  </button>
                </div>
                <div className="flex items-center gap-1">
                  <input
                    type="range"
                    min={0}
                    max={2}
                    step={0.01}
                    value={vol}
                    onChange={(e) =>
                      handleVolumeChange(key, parseFloat(e.target.value))
                    }
                    className="w-20"
                    style={{ accentColor: color }}
                  />
                  <span
                    className="text-xs w-8 text-right"
                    style={{ color: vol > 1 ? color : "rgb(var(--gray-500))" }}
                  >
                    {Math.round(vol * 100)}%
                  </span>
                </div>
              </div>

              {/* Separator */}
              <div
                className="flex-shrink-0 self-stretch w-px"
                style={{ background: "var(--line)" }}
              />

              {/* Waveform */}
              <div
                className="flex-1 min-w-0"
                style={{
                  position: "relative",
                  height: 64,
                  cursor: allReady
                    ? loopMode
                      ? isSelecting
                        ? "ew-resize"
                        : "crosshair"
                      : "pointer"
                    : "default",
                }}
                onMouseDown={handleWaveformMouseDown}
              >
                <WaveTrack
                  key={`${key}-${trackGeneration}`}
                  ref={(el) => {
                    if (el) waveRefs.current[key] = el;
                  }}
                  url={stems[key]}
                  color={color}
                  onReady={() => handleReady(key)}
                  // Une seule piste (la première) pilote le temps et la fin.
                  onTimeUpdate={index === 0 ? handleTimeUpdate : undefined}
                  onFinish={index === 0 ? handleFinish : undefined}
                />
                {/* Overlay: bloque les events du shadow DOM WaveSurfer */}
                <div style={{ position: "absolute", inset: 0, zIndex: 10 }} />
                {/* Loop selection overlay */}
                {loopMode &&
                  loopStart !== null &&
                  loopEnd !== null &&
                  loopEnd > loopStart &&
                  duration > 0 && (
                    <div
                      style={{
                        position: "absolute",
                        top: 0,
                        bottom: 0,
                        left: `${(loopStart / duration) * 100}%`,
                        width: `${((loopEnd - loopStart) / duration) * 100}%`,
                        background: "rgba(251, 191, 36, 0.12)",
                        borderLeft: "2px solid rgba(251, 191, 36, 0.7)",
                        borderRight: "2px solid rgba(251, 191, 36, 0.7)",
                        zIndex: 11,
                        pointerEvents: "none",
                      }}
                    />
                  )}
              </div>
            </div>
          );
        })}
      </div>

      {/* Player bar */}
      <div
        className="flex-shrink-0 px-6 py-4"
        style={{ borderTop: "1px solid var(--line)", background: "var(--panel)" }}
      >
        {/* Loop hint */}
        {loopMode && (
          <p className="text-amber-400 text-xs mb-2 text-center">
            {hasLoop
              ? t("loopActive", { start: formatTime(loopStart!), end: formatTime(loopEnd!) })
              : t("loopHint")}
          </p>
        )}

        {/* Vitesse progressive */}
        {loopMode && (
          <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-2 mb-3 text-xs text-gray-400">
            <button
              onClick={() => (trainer.enabled ? trainer.stop() : trainer.start())}
              disabled={!allReady}
              aria-pressed={trainer.enabled}
              title={t("trainerTitle")}
              className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg font-semibold transition-colors disabled:opacity-40"
              style={{
                background: trainer.enabled ? "rgba(251, 191, 36, 0.12)" : "transparent",
                color: trainer.enabled ? "var(--loop)" : "rgb(var(--gray-400))",
                border: `1px solid ${trainer.enabled ? "var(--loop)" : "var(--line-2)"}`,
              }}
            >
              <TrendingUp size={13} /> {t("trainer")}
            </button>
            {trainer.enabled && (
              <>
                {(["from", "to", "step", "every"] as const).map((key) => (
                  <label key={key} className="flex items-center gap-1.5">
                    {t(`trainer_${key}`)}
                    <select
                      value={trainer.settings[key]}
                      onChange={(e) => {
                        trainer.change(key, +e.target.value);
                        // Sans le focus, la barre d'espace reste lecture / pause.
                        e.target.blur();
                      }}
                      className="rounded-lg px-1.5 py-1 text-ink"
                      style={{ background: "var(--control)", border: "1px solid var(--line-2)" }}
                    >
                      {TRAINER_OPTIONS[key]
                        .filter((v) => key !== "to" || v > trainer.settings.from)
                        .map((v) => (
                          <option key={v} value={v}>
                            {key === "every" ? v : `${key === "step" ? "+" : ""}${v} %`}
                          </option>
                        ))}
                    </select>
                  </label>
                ))}
                <span className="text-amber-400 font-semibold tabular-nums" role="status">
                  {trainer.reached
                    ? t("trainerReached", { speed: trainer.speed })
                    : t("trainerStatus", {
                        speed: trainer.speed,
                        pass: trainer.pass,
                        every: trainer.settings.every,
                      })}
                </span>
              </>
            )}
          </div>
        )}

        {/* Custom seek bar */}
        <div
          ref={seekBarRef}
          className="relative w-full h-2 rounded-full mb-3 select-none"
          style={{
            background: "var(--track)",
            cursor: allReady
              ? loopMode
                ? isSelecting
                  ? "ew-resize"
                  : "crosshair"
                : "pointer"
              : "default",
            opacity: allReady ? 1 : 0.4,
            pointerEvents: allReady ? "auto" : "none",
          }}
          onMouseDown={handleSeekBarMouseDown}
        >
          {/* Playback progress fill */}
          <div
            className="absolute inset-y-0 left-0 rounded-full pointer-events-none"
            style={{
              width: `${fraction * 100}%`,
              background: "linear-gradient(to right, #7c3aed, #d946ef)",
            }}
          />
          {/* Loop selection highlight */}
          {hasLoop && (
            <div
              className="absolute inset-y-0 pointer-events-none"
              style={{
                left: `${(loopStart! / duration) * 100}%`,
                width: `${((loopEnd! - loopStart!) / duration) * 100}%`,
                background: "rgba(251, 191, 36, 0.35)",
                borderLeft: "2px solid var(--loop)",
                borderRight: "2px solid var(--loop)",
                borderRadius: "2px",
              }}
            />
          )}
        </div>

        <div className="flex items-center gap-4">
          {/* Time */}
          <span className="text-gray-500 text-xs w-10 text-right">
            {formatTime(currentTime)}
          </span>

          {/* Play/Pause */}
          <button
            onClick={togglePlay}
            disabled={!allReady}
            className="w-10 h-10 rounded-full flex items-center justify-center disabled:opacity-40 transition-opacity"
            style={{ background: "linear-gradient(135deg, #7c3aed, #d946ef)" }}
          >
            {isPlaying ? (
              <Pause size={16} className="text-white" />
            ) : (
              <Play size={16} className="text-white ml-0.5" />
            )}
          </button>

          {/* Duration */}
          <span className="text-gray-500 text-xs">{formatTime(duration)}</span>

          {/* Spacer */}
          <div className="flex-1" />

          {/* BPM + Métronome */}
          {/* Tonalité détectée */}
          {(keyLoading || musicKey) && (
            <span
              className="flex items-center gap-1.5 text-xs text-gray-300 select-none px-2.5 py-1.5 rounded-xl"
              style={{ background: "var(--control)" }}
              title={
                musicKey && !musicKey.confident
                  ? `${t("keyTitle")} · ${t("keyUncertain")}`
                  : t("keyTitle")
              }
            >
              <Music size={12} className="text-gray-500" />
              {keyLoading || !musicKey ? (
                <span className="text-gray-600">…</span>
              ) : (
                <>
                  {formatKey(musicKey.tonic, musicKey.mode, locale)}
                  {!musicKey.confident && (
                    <span className="text-gray-500"> ?</span>
                  )}
                  {targetSemitones !== 0 && (
                    <span className="text-violet-300">
                      {" → "}
                      {formatKey(musicKey.tonic + targetSemitones, musicKey.mode, locale)}
                    </span>
                  )}
                </>
              )}
            </span>
          )}

          {/* Transposition (demi-tons, batterie inchangée) */}
          <div
            className="flex items-center rounded-xl overflow-hidden"
            style={{ background: "var(--control)" }}
            title={t("transposeTitle")}
          >
            <button
              onClick={() => setTargetSemitones((s) => Math.max(-MAX_SEMITONES, s - 1))}
              disabled={!allReady || targetSemitones <= -MAX_SEMITONES}
              aria-label={t("transposeDown")}
              className="px-2 py-1.5 text-gray-400 hover:text-ink transition-colors text-sm leading-none disabled:opacity-40"
            >
              −
            </button>
            <button
              onClick={() => setTargetSemitones(0)}
              disabled={!allReady || targetSemitones === 0}
              title={t("transposeReset")}
              className="text-xs select-none px-1 min-w-[3.5rem] text-center"
              style={{ color: targetSemitones !== 0 ? "rgb(var(--violet-300))" : "rgb(var(--gray-300))" }}
            >
              {transposing
                ? t("transposing")
                : `♯♭ ${targetSemitones > 0 ? "+" : ""}${targetSemitones}`}
            </button>
            <button
              onClick={() => setTargetSemitones((s) => Math.min(MAX_SEMITONES, s + 1))}
              disabled={!allReady || targetSemitones >= MAX_SEMITONES}
              aria-label={t("transposeUp")}
              className="px-2 py-1.5 text-gray-400 hover:text-ink transition-colors text-sm leading-none disabled:opacity-40"
            >
              +
            </button>
          </div>

          {(bpmLoading || bpm !== null) && (
            <div className="flex items-center gap-2">
              {/* Affichage et ajustement du BPM */}
              {bpmLoading ? (
                <span className="text-gray-600 text-xs">♩ …</span>
              ) : bpm !== null ? (
                <div
                  className="flex items-center rounded-xl overflow-hidden"
                  style={{ background: "var(--control)" }}
                >
                  <button
                    onClick={() => setBpm((b) => Math.max(40, (b ?? 120) - 1))}
                    className="px-2 py-1.5 text-gray-400 hover:text-ink transition-colors text-sm leading-none"
                  >
                    −
                  </button>
                  <span className="text-xs text-gray-300 select-none px-1">
                    ♩ {bpm}
                  </span>
                  <button
                    onClick={() => setBpm((b) => Math.min(300, (b ?? 120) + 1))}
                    className="px-2 py-1.5 text-gray-400 hover:text-ink transition-colors text-sm leading-none"
                  >
                    +
                  </button>
                </div>
              ) : null}

              {/* Toggle métronome */}
              {bpm !== null && (
                <div className="relative group">
                  <button
                    onClick={() => setMetroEnabled((prev) => !prev)}
                    disabled={!allReady}
                    className="p-2 rounded-lg transition-colors disabled:opacity-40"
                    style={{
                      background: metroEnabled
                        ? "rgba(99, 102, 241, 0.15)"
                        : "transparent",
                      color: metroEnabled ? "var(--metro)" : "rgb(var(--gray-500))",
                      border: `1px solid ${metroEnabled ? "var(--metro)" : "var(--line-2)"}`,
                    }}
                  >
                    <Timer size={15} />
                  </button>
                  <div
                    className="absolute bottom-full mb-2 right-0 px-2.5 py-1.5 rounded-lg text-xs text-ink whitespace-nowrap opacity-0 group-hover:opacity-100 transition-opacity pointer-events-none"
                    style={{
                      background: "var(--control)",
                      border: "1px solid var(--line-2)",
                    }}
                  >
                    {metroEnabled ? t("metroDisable") : t("metroEnable")}
                  </div>
                </div>
              )}

              {/* Volume du métronome */}
              {metroEnabled && bpm !== null && (
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={metroVolume}
                  onChange={(e) => setMetroVolume(parseFloat(e.target.value))}
                  className="w-16"
                  style={{ accentColor: "var(--metro)" }}
                  title={t("metroVolume")}
                />
              )}
            </div>
          )}

          {/* Loop button */}
          <div className="relative group">
            <button
              onClick={toggleLoopMode}
              disabled={!allReady}
              className="p-2 rounded-lg transition-colors disabled:opacity-40"
              style={{
                background: loopMode
                  ? "rgba(251, 191, 36, 0.12)"
                  : "transparent",
                color: loopMode ? "var(--loop)" : "rgb(var(--gray-500))",
                border: `1px solid ${loopMode ? "var(--loop)" : "var(--line-2)"}`,
              }}
            >
              <Repeat size={15} />
            </button>
            <div
              className="absolute bottom-full mb-2 right-0 px-2.5 py-1.5 rounded-lg text-xs text-ink whitespace-nowrap opacity-0 group-hover:opacity-100 transition-opacity pointer-events-none"
              style={{ background: "var(--control)", border: "1px solid var(--line-2)" }}
            >
              {loopMode ? t("loopDisable") : t("loopEnable")}
            </div>
          </div>

          {/* Speed */}
          <div
            className="flex items-center gap-1 rounded-xl overflow-hidden"
            style={{ background: "var(--control)" }}
          >
            {[0.5, 0.75, 1, 1.25].map((r) => (
              <button
                key={r}
                onClick={() => (trainer.enabled ? trainer.stop(r) : setSpeedAll(r))}
                className="px-3 py-1.5 text-xs font-medium transition-colors"
                style={{
                  background:
                    speed === r
                      ? "linear-gradient(135deg, #7c3aed, #d946ef)"
                      : "transparent",
                  color: speed === r ? "white" : "rgb(var(--gray-400))",
                }}
              >
                {r}x
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Toast notifications */}
      <div
        style={{
          position: "fixed",
          bottom: "24px",
          right: "24px",
          display: "flex",
          flexDirection: "column",
          gap: "10px",
          zIndex: 9999,
          pointerEvents: "none",
        }}
      >
        {toasts.map((toast) => (
          <div
            key={toast.id}
            style={{
              background: toast.type === "success" ? "var(--ok-bg)" : "var(--bad-bg)",
              border: `1px solid ${toast.type === "success" ? "#22c55e" : "#ef4444"}`,
              color: toast.type === "success" ? "var(--ok-ink)" : "var(--bad-ink)",
              borderRadius: "12px",
              padding: "12px 16px",
              fontSize: "13px",
              maxWidth: "360px",
              boxShadow: "0 4px 24px var(--shadow)",
              pointerEvents: "auto",
              lineHeight: 1.4,
            }}
          >
            {toast.type === "success" ? "✓ " : "✗ "}
            {toast.message}
          </div>
        ))}
      </div>
    </div>
  );
}
