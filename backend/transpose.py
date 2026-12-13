"""Transposition des pistes (changement de tonalité sans changer le tempo).

Chaîne ffmpeg, sans dépendance supplémentaire (le ffmpeg embarqué n'a pas
Rubber Band) :
  asetrate  : relit l'audio plus vite/lentement → hauteur ET tempo changent ;
  aresample : revient à la fréquence d'échantillonnage d'origine ;
  atempo    : corrige le tempo (WSOLA) → seule la hauteur a changé.
La qualité est bonne sur ±quelques demi-tons, elle se dégrade au-delà : d'où la
limite à ±MAX_SEMITONES. Chaque piste transposée est recalée sur l'originale
(voir _render) pour rester synchronisée avec la batterie.

La batterie n'est pas transposée : elle n'a pas de hauteur définie, et la
laisser intacte évite des artefacts inutiles sur les attaques.

Les fichiers transposés sont mis en cache dans le dossier du job :
<piste>.pitch+2.mp3, <piste>.pitch-3.mp3…
"""

from __future__ import annotations

import concurrent.futures
import os
import subprocess
import threading
from pathlib import Path
from typing import Dict, List, Optional

MAX_SEMITONES = 6
UNPITCHED_STEMS = {"drums"}
_SAMPLE_RATE = 44100
# Mesure du décalage : enveloppe d'attaques à ~1,5 ms de résolution.
_ENV_SR = 22050
_ENV_HOP = 32
_MAX_LAG_MS = 80

# Une seule génération à la fois par (job, demi-tons) : deux clics rapides ne
# lancent pas deux fois le même rendu.
_locks: Dict[str, threading.Lock] = {}
_locks_guard = threading.Lock()


def _lock_for(job_dir: Path, semitones: int) -> threading.Lock:
    key = f"{job_dir}:{semitones}"
    with _locks_guard:
        return _locks.setdefault(key, threading.Lock())


def transposed_name(stem: str, semitones: int) -> str:
    return f"{stem}.pitch{semitones:+d}.mp3"


def _source_file(job_dir: Path, stem: str) -> Path:
    for ext in ("mp3", "wav"):
        p = job_dir / f"{stem}.{ext}"
        if p.exists():
            return p
    raise FileNotFoundError(f"Stem {stem} not found")


def _model_latency_ms(semitones: int) -> float:
    """Avance typique de la chaîne asetrate/atempo (mesurée sur impulsions :
    ~10 ms à -6, ~28 ms à +6). Sert seulement de repli quand la mesure sur le
    fichier échoue (piste quasi silencieuse)."""
    return 14.0 + 1.5 * semitones


# Enveloppes des pistes d'origine gardées en mémoire : essayer plusieurs
# transpositions d'un même morceau ne les recalcule pas (~1-2 s par piste).
_source_envelopes: Dict[tuple, object] = {}


def _onset_envelope(path: Path, cache: bool = False):
    key = (str(path), path.stat().st_mtime)
    if cache and key in _source_envelopes:
        return _source_envelopes[key]
    import librosa
    y, sr = librosa.load(str(path), sr=_ENV_SR, mono=True)
    env = librosa.onset.onset_strength(y=y, sr=sr, hop_length=_ENV_HOP)
    if cache:
        if len(_source_envelopes) > 32:
            _source_envelopes.clear()
        _source_envelopes[key] = env
    return env


def _measure_lag_ms(src: Path, rendered: Path) -> Optional[float]:
    """Décalage de `rendered` par rapport à `src` (positif = en retard), par
    corrélation des enveloppes d'attaques sur tout le morceau. None si la
    piste n'a pas assez d'attaques pour une mesure fiable."""
    import numpy as np
    from scipy.signal import correlate

    a, b = _onset_envelope(src, cache=True), _onset_envelope(rendered)
    n = min(len(a), len(b))
    a, b = a[:n] - a[:n].mean(), b[:n] - b[:n].mean()
    norm = float(np.sqrt((a * a).sum() * (b * b).sum()))
    if norm == 0:
        return None
    corr = correlate(b, a, mode="full", method="fft") / norm
    lags = np.arange(-n + 1, n)
    frame_ms = 1000 * _ENV_HOP / _ENV_SR
    window = np.abs(lags) * frame_ms <= _MAX_LAG_MS
    best = int(np.argmax(corr[window]))
    if corr[window][best] < 0.3:  # corrélation trop faible : mesure douteuse
        return None
    return float(lags[window][best] * frame_ms)


def _pitch_filters(semitones: int) -> str:
    ratio = 2 ** (semitones / 12)
    return (
        f"aresample={_SAMPLE_RATE},"
        f"asetrate={_SAMPLE_RATE * ratio:.4f},"
        f"aresample={_SAMPLE_RATE},"
        f"atempo={1 / ratio:.6f}"
    )


def _run_ffmpeg(ffmpeg: str, src: Path, dst: Path, filters: str, *extra: str) -> None:
    subprocess.run(
        [ffmpeg, "-y", "-loglevel", "error", "-i", str(src), "-af", filters, *extra, str(dst)],
        check=True, capture_output=True,
    )


def _correction_filter(lag_ms: float) -> str:
    if lag_ms < 0:   # en avance : on retarde
        return f"adelay={-lag_ms:.1f}:all=1"
    return f"atrim=start={lag_ms / 1000:.4f},asetpts=PTS-STARTPTS"  # en retard


def _render_all(ffmpeg: str, job_dir: Path, todo: Dict[str, Path], semitones: int) -> None:
    """Transpose les pistes de `todo` en restant calé sur les originales.

    La chaîne asetrate/atempo décale légèrement l'audio (quelques ms à ~30 ms,
    selon l'intervalle ET le contenu) : on rend d'abord en WAV, on mesure le
    décalage réel, puis on encode le MP3 final en le corrigeant (un seul
    encodage avec perte).

    Les rendus et encodages ffmpeg tournent en parallèle ; les mesures (librosa)
    se font l'une après l'autre dans ce thread : charger librosa depuis
    plusieurs threads à la fois peut les bloquer mutuellement."""
    wavs = {s: dst.with_name(dst.name + ".tmp.wav") for s, dst in todo.items()}
    mp3s = {s: dst.with_name(dst.name + ".tmp.mp3") for s, dst in todo.items()}
    try:
        with concurrent.futures.ThreadPoolExecutor(max_workers=len(todo)) as pool:
            for f in [
                pool.submit(_run_ffmpeg, ffmpeg, _source_file(job_dir, s), wavs[s], _pitch_filters(semitones))
                for s in todo
            ]:
                f.result()  # propage la première erreur

            fixes = {}
            for s in todo:
                lag = _measure_lag_ms(_source_file(job_dir, s), wavs[s])
                fixes[s] = _correction_filter(lag if lag is not None else -_model_latency_ms(semitones))

            for f in [
                pool.submit(_run_ffmpeg, ffmpeg, wavs[s], mp3s[s], fixes[s], "-b:a", "192k")
                for s in todo
            ]:
                f.result()

        for s, dst in todo.items():
            os.replace(mp3s[s], dst)  # jamais de fichier à moitié écrit servi au lecteur
    finally:
        for p in (*wavs.values(), *mp3s.values()):
            p.unlink(missing_ok=True)


def stem_files(
    job_dir: Path,
    stems: List[str],
    semitones: int,
    ffmpeg: Optional[str] = None,
) -> Dict[str, Path]:
    """Fichier à utiliser pour chaque piste, transposée de `semitones`.
    Génère (en parallèle) les fichiers manquants."""
    if not -MAX_SEMITONES <= semitones <= MAX_SEMITONES:
        raise ValueError(f"Transposition limitée à ±{MAX_SEMITONES} demi-tons")

    files = {s: _source_file(job_dir, s) for s in stems}
    if semitones == 0:
        return files

    with _lock_for(job_dir, semitones):
        # Restes d'un rendu interrompu (app fermée en cours de route).
        for stale in job_dir.glob(f"*.pitch{semitones:+d}.mp3.tmp.*"):
            stale.unlink(missing_ok=True)
        todo = {}
        for stem in stems:
            if stem in UNPITCHED_STEMS:
                continue
            dst = job_dir / transposed_name(stem, semitones)
            if not dst.exists():
                todo[stem] = dst
            files[stem] = dst

        if todo:
            if ffmpeg is None:
                import imageio_ffmpeg
                ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()
            _render_all(ffmpeg, job_dir, todo, semitones)

    return files
