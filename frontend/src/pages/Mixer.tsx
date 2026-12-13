import { useEffect, useRef, useState, useCallback } from "react";
import { useParams, useNavigate } from "react-router";
import { useTranslations } from "use-intl";
import {
  ArrowLeft,
  Play,
  Pause,
  Download,
  Repeat,
  Timer,
  FolderArchive,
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
  MAX_SEMITONES,
  type ExportFormat,
  type MusicKey,
  type Stems,
} from "@/lib/api";
import { formatKey } from "@/lib/musicKey";
import { useLocaleContext } from "@/lib/locale";
import { useMetronome } from "@/hooks/useMetronome";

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

  const handleTimeUpdate = useCallback((t: number) => {
    setCurrentTime(t);
    currentTimeRef.current = t;
    const { enabled, start, end } = loopRef.current;
    const dur = durationRef.current;
    if (enabled && end - start > 0.3 && t >= end && dur > 0) {
      stemKeysRef.current.forEach((key) => waveRefs.current[key]?.seekTo(start / dur));
      setCurrentTime(start);
      currentTimeRef.current = start;
    }
  }, []);

  const handleFinish = useCallback(() => {
    const { enabled, start } = loopRef.current;
    const dur = durationRef.current;
    if (enabled && dur > 0) {
      stemKeysRef.current.forEach((key) => waveRefs.current[key]?.seekTo(start / dur));
      setCurrentTime(start);
    } else {
      setIsPlaying(false);
      setCurrentTime(0);
    }
  }, []);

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
      all.forEach((ws) => ws.play());
      setIsPlaying(true);
    }
  }, [isPlaying]);

  const setSpeedAll = useCallback((r: number) => {
    setSpeed(r);
    stemKeysRef.current.forEach((key) => waveRefs.current[key]?.setPlaybackRate(r));
  }, []);

  // Seek all tracks to a given time in seconds
  const seekAllToTime = useCallback((t: number) => {
    const dur = durationRef.current;
    if (!dur) return;
    stemKeysRef.current.forEach((key) => waveRefs.current[key]?.seekTo(t / dur));
    setCurrentTime(t);
  }, []);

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

  const toggleLoopMode = useCallback(() => {
    setLoopMode((prev) => {
      if (prev) {
        setLoopStart(null);
        setLoopEnd(null);
      }
      return !prev;
    });
  }, []);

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
        style={{ background: "#0a0a12" }}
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
        style={{ background: "#0a0a12" }}
      >
        <p className="text-gray-500 text-sm">{t("loadingStems")}</p>
      </div>
    );
  }

  const fraction = duration ? currentTime / duration : 0;
  const hasLoop =
    loopMode &&
    loopStart !== null &&
    loopEnd !== null &&
    loopEnd - loopStart > 0.3 &&
    duration > 0;

  return (
    <div
      // h-screen (pas min-h-screen) : avec 6 pistes, seule la liste défile et
      // la barre de lecture reste visible en bas de la fenêtre.
      className="h-screen flex flex-col"
      style={{ background: "#0a0a12" }}
    >
      {/* Header */}
      <header
        className="flex items-center gap-4 px-6 py-4 flex-shrink-0"
        style={{ borderBottom: "1px solid #1e1e2e", paddingTop: "48px" }}
      >
        <button
          onClick={() => navigate("/bibliotheque")}
          className="no-drag p-2 rounded-lg text-gray-400 hover:text-white hover:bg-[#1e1e2e] transition-colors"
        >
          <ArrowLeft size={18} />
        </button>

        <div className="flex-1">
          <p className="text-gray-600 text-xs font-medium tracking-widest uppercase">
            {t("headerProject")}
          </p>
          <p className="text-white font-semibold text-sm">{t("headerTitle")}</p>
        </div>

        <div className="flex items-center gap-3">
          <p className="text-gray-500 text-xs">
            {allReady ? t("exportHint") : t("loadingWaveforms")}
          </p>
          <button
            onClick={handleDawExport}
            disabled={exportingDaw || !allReady}
            className="no-drag flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-semibold text-white disabled:opacity-40 transition-opacity"
            style={{ background: "#1f2937", border: "1px solid #374151" }}
          >
            <FolderArchive size={14} />
            {exportingDaw ? t("exportDawLoading") : t("exportDaw")}
          </button>
          <div
            className="no-drag flex rounded-xl overflow-hidden"
            style={{ border: "1px solid #374151" }}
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
                  background: exportFormat === f ? "#374151" : "#111118",
                  color: exportFormat === f ? "white" : "#6b7280",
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
        className="flex items-center gap-2 px-6 py-3 flex-shrink-0 flex-wrap"
        style={{ borderBottom: "1px solid #1e1e2e" }}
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
                  background: active ? "#7c3aed" : "#111118",
                  color: active ? "white" : "#9ca3af",
                  border: `1px solid ${active ? "#7c3aed" : "#1e1e2e"}`,
                }}
              >
                {t(`preset_${p.id}`)}
              </button>
            );
          },
        )}
      </div>

      {/* Tracks */}
      <div className="flex-1 min-h-0 overflow-y-auto py-4 px-6 flex flex-col gap-3">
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
              style={{ background: "#111118", border: "1px solid #1e1e2e" }}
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
                <span className="text-white text-sm font-medium">{label}</span>
                <div className="flex gap-1">
                  <button
                    onClick={() => toggleMute(key)}
                    className="px-1.5 py-0.5 rounded text-xs font-bold transition-colors"
                    style={{
                      background: isMuted ? "#ef4444" : "#1e1e2e",
                      color: isMuted ? "white" : "#9ca3af",
                    }}
                  >
                    M
                  </button>
                  <button
                    onClick={() => toggleSolo(key)}
                    className="px-1.5 py-0.5 rounded text-xs font-bold transition-colors"
                    style={{
                      background: isSolo ? "#f59e0b" : "#1e1e2e",
                      color: isSolo ? "white" : "#9ca3af",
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
                    style={{ color: vol > 1 ? color : "#6b7280" }}
                  >
                    {Math.round(vol * 100)}%
                  </span>
                </div>
              </div>

              {/* Separator */}
              <div
                className="flex-shrink-0 self-stretch w-px"
                style={{ background: "#1e1e2e" }}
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
        style={{ borderTop: "1px solid #1e1e2e", background: "#0d0d18" }}
      >
        {/* Loop hint */}
        {loopMode && (
          <p className="text-amber-400 text-xs mb-2 text-center">
            {hasLoop
              ? t("loopActive", { start: formatTime(loopStart!), end: formatTime(loopEnd!) })
              : t("loopHint")}
          </p>
        )}

        {/* Custom seek bar */}
        <div
          ref={seekBarRef}
          className="relative w-full h-2 rounded-full mb-3 select-none"
          style={{
            background: "#2e2e4e",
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
                borderLeft: "2px solid #fbbf24",
                borderRight: "2px solid #fbbf24",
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
              style={{ background: "#1e1e2e" }}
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
            style={{ background: "#1e1e2e" }}
            title={t("transposeTitle")}
          >
            <button
              onClick={() => setTargetSemitones((s) => Math.max(-MAX_SEMITONES, s - 1))}
              disabled={!allReady || targetSemitones <= -MAX_SEMITONES}
              aria-label={t("transposeDown")}
              className="px-2 py-1.5 text-gray-400 hover:text-white transition-colors text-sm leading-none disabled:opacity-40"
            >
              −
            </button>
            <button
              onClick={() => setTargetSemitones(0)}
              disabled={!allReady || targetSemitones === 0}
              title={t("transposeReset")}
              className="text-xs select-none px-1 min-w-[3.5rem] text-center"
              style={{ color: targetSemitones !== 0 ? "#c4b5fd" : "#d1d5db" }}
            >
              {transposing
                ? t("transposing")
                : `♯♭ ${targetSemitones > 0 ? "+" : ""}${targetSemitones}`}
            </button>
            <button
              onClick={() => setTargetSemitones((s) => Math.min(MAX_SEMITONES, s + 1))}
              disabled={!allReady || targetSemitones >= MAX_SEMITONES}
              aria-label={t("transposeUp")}
              className="px-2 py-1.5 text-gray-400 hover:text-white transition-colors text-sm leading-none disabled:opacity-40"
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
                  style={{ background: "#1e1e2e" }}
                >
                  <button
                    onClick={() => setBpm((b) => Math.max(40, (b ?? 120) - 1))}
                    className="px-2 py-1.5 text-gray-400 hover:text-white transition-colors text-sm leading-none"
                  >
                    −
                  </button>
                  <span className="text-xs text-gray-300 select-none px-1">
                    ♩ {bpm}
                  </span>
                  <button
                    onClick={() => setBpm((b) => Math.min(300, (b ?? 120) + 1))}
                    className="px-2 py-1.5 text-gray-400 hover:text-white transition-colors text-sm leading-none"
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
                      color: metroEnabled ? "#818cf8" : "#6b7280",
                      border: `1px solid ${metroEnabled ? "#818cf8" : "#2e2e4e"}`,
                    }}
                  >
                    <Timer size={15} />
                  </button>
                  <div
                    className="absolute bottom-full mb-2 right-0 px-2.5 py-1.5 rounded-lg text-xs text-white whitespace-nowrap opacity-0 group-hover:opacity-100 transition-opacity pointer-events-none"
                    style={{
                      background: "#1e1e2e",
                      border: "1px solid #2e2e4e",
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
                  style={{ accentColor: "#818cf8" }}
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
                color: loopMode ? "#fbbf24" : "#6b7280",
                border: `1px solid ${loopMode ? "#fbbf24" : "#2e2e4e"}`,
              }}
            >
              <Repeat size={15} />
            </button>
            <div
              className="absolute bottom-full mb-2 right-0 px-2.5 py-1.5 rounded-lg text-xs text-white whitespace-nowrap opacity-0 group-hover:opacity-100 transition-opacity pointer-events-none"
              style={{ background: "#1e1e2e", border: "1px solid #2e2e4e" }}
            >
              {loopMode ? t("loopDisable") : t("loopEnable")}
            </div>
          </div>

          {/* Speed */}
          <div
            className="flex items-center gap-1 rounded-xl overflow-hidden"
            style={{ background: "#1e1e2e" }}
          >
            {[0.75, 1, 1.25].map((r) => (
              <button
                key={r}
                onClick={() => setSpeedAll(r)}
                className="px-3 py-1.5 text-xs font-medium transition-colors"
                style={{
                  background:
                    speed === r
                      ? "linear-gradient(135deg, #7c3aed, #d946ef)"
                      : "transparent",
                  color: speed === r ? "white" : "#9ca3af",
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
              background: toast.type === "success" ? "#1a2e1a" : "#2e1a1a",
              border: `1px solid ${toast.type === "success" ? "#22c55e" : "#ef4444"}`,
              color: toast.type === "success" ? "#86efac" : "#fca5a5",
              borderRadius: "12px",
              padding: "12px 16px",
              fontSize: "13px",
              maxWidth: "360px",
              boxShadow: "0 4px 24px rgba(0,0,0,0.5)",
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
