"""
Calage automatique d'une tablature sur un morceau.

La tablature donne toutes les notes : on ne devine rien, on cherche seulement où
elles tombent dans l'enregistrement, en trois passes :
  1. départ, tempo et tonalité d'ensemble (harmonie basse / autres pistes) ;
  2. suivi mesure par mesure des variations de tempo (même critère) ;
  3. ajustement fin : attaques (batterie comprise) et changements d'harmonie.
     Les attaques seules peuvent se caler une double-croche à côté.
"""

from pathlib import Path
from typing import Callable, List, Optional, Sequence, Tuple

import numpy as np

SR = 22050
HOP = 2048  # ~93 ms : recherche d'ensemble
MID_HOP = 512  # ~23 ms : changements d'harmonie
FINE_HOP = 256  # ~12 ms : attaques
HARMONY_WEIGHT = 2.0
BASS_MAX_PITCH = 52  # au-dessous de mi3 : comparé à la piste de basse
TEMPO_RANGE = (0.66, 1.5)  # durée réelle / durée écrite
ATTACK_DELAY = 0.02  # le pic d'attaque détecté suit le vrai début de la note
# Ressemblance moyenne : 0,32 et plus pour la bonne tablature, 0,25 au mieux sinon.
MIN_QUALITY = 0.28

# (début, fin, hauteur MIDI, batterie) en secondes au tempo écrit
Note = Tuple[float, float, int, bool]


def _unit(x: np.ndarray) -> np.ndarray:
    x = x - x.mean(axis=0)
    return x / (np.linalg.norm(x, axis=0) + 1e-6)


def _chroma(y: np.ndarray) -> np.ndarray:
    import librosa

    c = _unit(librosa.feature.chroma_cqt(y=y, sr=SR, hop_length=MID_HOP, bins_per_octave=36))
    level = librosa.feature.rms(y=y, hop_length=MID_HOP)[0][: c.shape[1]]
    c[:, level < 0.004] = 0
    return c


def _coarser(c: np.ndarray) -> np.ndarray:
    k = HOP // MID_HOP
    n = c.shape[1] // k
    return c[:, : n * k].reshape(12, n, k).mean(axis=2)


def _score_chroma(notes: Sequence[Note], n: int, step: float) -> np.ndarray:
    """Harmonie attendue, une colonne tous les `step` s (temps de la tablature)."""
    c = np.zeros((12, n))
    for start, end, pitch, _ in notes:
        i = int(start / step)
        c[pitch % 12, i : max(int(end / step), i + 1)] += 1
    return _unit(c)


def _global_fit(parts, dur: float):
    """(score, tempo, départ, tonalité) de la meilleure correspondance d'ensemble."""
    step = HOP / SR
    n = parts[0][1].shape[1]
    best = (-1.0, 1.0, 0.0, 0)
    for ratio in np.exp(np.arange(np.log(TEMPO_RANGE[0]), np.log(TEMPO_RANGE[1]), 0.003)):
        m = int(dur * ratio / step) + 1
        size = 1 << int(np.ceil(np.log2(n + m)))
        total = np.zeros((12, size))
        for notes, audio in parts:
            fa = np.fft.rfft(audio, size)
            fs = np.conj(np.fft.rfft(_score_chroma(notes, m, step / ratio), size))
            # total[k] : tablature transposée de k demi-tons
            for k in range(12):
                total[k] += np.fft.irfft((fa * np.roll(fs, k, axis=0)).sum(axis=0), size)
        lags = np.arange(size)
        lags[lags >= n] -= size
        # Part de la tablature réellement couverte par l'audio, au moins la moitié.
        cover = np.minimum(lags + m, n) - np.maximum(lags, 0)
        total = np.where(cover >= 0.5 * min(m, n), total / np.sqrt(np.maximum(cover, 1) * m), -1)
        k, i = np.unravel_index(int(total.argmax()), total.shape)
        if total[k, i] > best[0]:
            best = (float(total[k, i]), float(ratio), float(lags[i] * step), int(k))
    return best


def _track(score_fn: Callable, base: np.ndarray, bars: np.ndarray, ratio: float,
           offsets: np.ndarray, stiffness: float) -> np.ndarray:
    """Décalage de chaque début de mesure autour de `base` (programmation dynamique)."""
    total = np.zeros(len(offsets))
    back = []
    for i in range(len(bars) - 1):
        start = base[i] + offsets
        length = (base[i + 1] + offsets)[None, :] - start[:, None]
        change = np.log(np.maximum(length, 1e-3) / ((bars[i + 1] - bars[i]) * ratio))
        value = total[:, None] + score_fn(i, start, length) - (change / stiffness) ** 2
        back.append(value.argmax(axis=0))
        total = value.max(axis=0)
    k = int(total.argmax())
    path = [k]
    for b in reversed(back):
        k = int(b[k])
        path.append(k)
    return base + offsets[path[::-1]]


def align(notes: List[Note], bars: Sequence[float], bass: np.ndarray,
          other: np.ndarray, drums: Optional[np.ndarray]) -> dict:
    """
    `bars` : début de chaque mesure jouée, plus la fin (s, tempo écrit).
    Renvoie l'instant de chaque mesure dans l'audio, ou None si la tablature ne
    ressemble pas assez au morceau, et la qualité (0 à 1).
    """
    import librosa

    bars = np.asarray(bars, dtype=float)
    pitched = [x for x in notes if not x[3]]
    low = [x for x in pitched if x[2] < BASS_MAX_PITCH]
    high = [x for x in pitched if x[2] >= BASS_MAX_PITCH]
    fine_parts = [(p, _chroma(y)) for p, y in ((low, bass), (high, other)) if len(p) >= 8]
    parts = [(p, _coarser(c)) for p, c in fine_parts]
    if not parts:
        raise ValueError("Not enough pitched notes")
    quality, ratio, offset, key = _global_fit(parts, bars[-1])
    quality /= len(parts)
    if quality < MIN_QUALITY:
        return {"times": None, "quality": quality}

    def harmony(sources, hop, every):
        """Ressemblance entre l'harmonie écrite et celle de l'audio, mesure par mesure."""
        grid = hop / SR / ratio
        cells = int(bars[-1] / grid) + 2
        expected = [(np.roll(_score_chroma(p, cells, grid), key, axis=0), a) for p, a in sources]

        def score(i, start, length):
            pos = np.arange(bars[i], bars[i + 1], grid * every)
            col = np.minimum((pos / grid).astype(int), cells - 1)
            rel = (pos - bars[i]) / (bars[i + 1] - bars[i])
            frame = ((start[:, None, None] + rel * length[..., None]) * SR / hop).round().astype(int)
            out = np.zeros(length.shape)
            for e, a in expected:
                sim = e[:, col].T @ a  # (positions, images)
                ok = (frame >= 0) & (frame < a.shape[1])
                out += (sim[np.arange(len(pos)), np.clip(frame, 0, a.shape[1] - 1)] * ok).mean(axis=-1)
            return out

        return score

    # 2. Suivi large : le tempo d'un groupe dérive de plusieurs secondes.
    line = offset + bars * ratio
    wide = _track(harmony(parts, HOP, 2), line, bars, ratio, np.arange(-2.4, 2.41, 0.08), 0.04)

    # 3. Attaques.
    sources = [y for y in (drums, bass, other) if y is not None]
    env = None
    for y in sources:
        e = librosa.onset.onset_strength(y=y, sr=SR, hop_length=FINE_HOP)
        e = np.minimum(e / (np.percentile(e, 98) + 1e-6), 1.5)
        env = e if env is None else env + e
    times = np.arange(len(env)) * FINE_HOP / SR
    env = env - env.mean()
    starts = np.array([x[0] for x in notes])
    hits = []
    for a, b in zip(bars[:-1], bars[1:]):
        inside = starts[(starts >= a - 1e-3) & (starts < b - 1e-3)]
        u, w = np.unique(np.round((inside - a) / (b - a), 4), return_counts=True)
        hits.append((u, np.sqrt(w)))

    def attacks(i, start, length):
        u, w = hits[i]
        if not len(u):
            return np.zeros(length.shape)
        pos = start[:, None, None] + u * length[..., None]
        return (np.interp(pos, times, env, left=0, right=0) * w).sum(axis=-1) / w.sum()

    closely = harmony(fine_parts, MID_HOP, 4)

    def both(i, start, length):
        return attacks(i, start, length) + HARMONY_WEIGHT * closely(i, start, length)

    # Passe 2 lissée : au dixième de seconde près, elle tremble d'une mesure à l'autre.
    n = len(bars)
    smooth = np.array([
        np.polyval(np.polyfit(bars[s], wide[s], 1), bars[i])
        for i in range(n) for s in [slice(max(0, i - 2), min(n, i + 3))]
    ])
    fine = _track(both, smooth, bars, ratio, np.arange(-0.36, 0.361, 0.012), 0.04)
    fine = np.maximum.accumulate(fine + np.arange(n) * 1e-6)
    return {"times": (fine - ATTACK_DELAY).round(3).tolist(), "quality": quality}


def align_job(job_dir: Path, stems: Sequence[str], notes: List[Note],
              bars: Sequence[float]) -> dict:
    """`align` sur les pistes séparées d'un morceau (4 ou 6 pistes)."""
    import librosa

    audio = {}
    for name in stems:
        path = next((p for p in (job_dir / f"{name}.wav", job_dir / f"{name}.mp3") if p.exists()), None)
        if path and name != "vocals":
            audio[name] = librosa.load(str(path), sr=SR, mono=True)[0]
    if "bass" not in audio or len(audio) < 2:
        raise ValueError("Stems not found")
    n = min(len(y) for y in audio.values())
    other = [y[:n] for name, y in audio.items() if name not in ("bass", "drums")]
    drums = audio.get("drums")
    return align(notes, bars, audio["bass"][:n], sum(other) if other else audio["bass"][:n],
                 drums[:n] if drums is not None else None)
