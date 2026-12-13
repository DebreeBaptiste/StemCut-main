"""Mixe les stems selon les réglages du Mixer (volumes, mute, solo)."""
from pathlib import Path
from typing import Dict

import numpy as np
from pydub import AudioSegment

from audio_io import load_audio

EXPORT_FORMATS = ("mp3", "wav")

# Plafond du mix : juste sous 0 dBFS, pour ne jamais écrêter à l'export.
_PEAK_CEILING = 10 ** (-0.3 / 20)
_SAMPLE_RATE = 44100
_CHANNELS = 2


def _to_float(audio: AudioSegment) -> np.ndarray:
    """Stéréo 44,1 kHz en float32 [-1, 1], forme (échantillons, canaux)."""
    audio = (
        audio.set_frame_rate(_SAMPLE_RATE)
        .set_channels(_CHANNELS)
        .set_sample_width(2)
    )
    samples = np.array(audio.get_array_of_samples(), dtype=np.float32)
    return samples.reshape(-1, _CHANNELS) / 32768.0


def create_mix(
    job_dir: str,
    stem_files: Dict[str, Path],
    gains: Dict[str, float],
    fmt: str = "mp3",
) -> str:
    """Crée le mix des stems, chacun multiplié par son gain.

    Args:
        job_dir: Dossier du job (où écrire l'export)
        stem_files: Fichier de chaque piste (éventuellement transposée)
        gains: Gain linéaire de chaque piste (1 = niveau d'origine). Une piste
            absente ou à 0 est exclue du mix.
        fmt: "mp3" (320 kbit/s) ou "wav" (PCM 16 bits)

    Returns:
        Chemin du fichier généré
    """
    if fmt not in EXPORT_FORMATS:
        raise ValueError(f"Unknown export format: {fmt}")

    active = {
        stem: float(gains[stem])
        for stem in stem_files
        if gains.get(stem, 0) > 0
    }
    if not active:
        raise ValueError("Cannot export with all stems muted")

    # Mixage en flottant : additionner en 16 bits (pydub overlay) écrête dès
    # que la somme dépasse 0 dBFS, surtout avec des volumes > 100 %.
    mix = None
    for stem, gain in active.items():
        track = _to_float(load_audio(stem_files[stem])) * gain
        if mix is None:
            mix = track
        else:
            if len(track) > len(mix):
                mix, track = track, mix
            mix[: len(track)] += track

    # Si le mix dépasse 0 dBFS, on baisse le tout (pas de limiteur : le
    # rapport entre les pistes reste celui réglé dans le Mixer).
    peak = float(np.max(np.abs(mix))) if mix.size else 0.0
    if peak > _PEAK_CEILING:
        mix *= _PEAK_CEILING / peak

    pcm = np.clip(np.round(mix * 32767.0), -32768, 32767).astype(np.int16)
    segment = AudioSegment(
        pcm.tobytes(),
        frame_rate=_SAMPLE_RATE,
        sample_width=2,
        channels=_CHANNELS,
    )

    output_path = Path(job_dir) / f"export.{fmt}"
    if fmt == "mp3":
        segment.export(str(output_path), format="mp3", bitrate="320k")
    else:
        segment.export(str(output_path), format="wav")
    return str(output_path)
