"""Chargement audio pydub sans ffprobe.

`AudioSegment.from_file()` appelle `ffprobe` (via `mediainfo_json`) pour tout
fichier non-WAV. imageio_ffmpeg ne fournit que ffmpeg : `main._setup_ffmpeg()`
place donc un faux `ffprobe` (qui est en réalité ffmpeg) en tête du PATH, et
pydub plante avec `JSONDecodeError` sur sa sortie.

Ici, ffmpeg décode directement vers du WAV PCM 16 bits, en détectant lui-même
le format d'entrée : l'extension n'est pas fiable, un upload est toujours
enregistré sous `original.mp3` quel que soit son format réel.
"""
import subprocess
from pathlib import Path
from typing import Union

from pydub.audio_segment import AudioSegment, fix_wav_headers
from pydub.exceptions import CouldntDecodeError


def load_audio(path: Union[str, Path]) -> AudioSegment:
    path = str(path)
    command = [
        AudioSegment.converter,
        "-v", "error",
        "-i", path,
        "-vn",
        "-acodec", "pcm_s16le",
        "-f", "wav",
        "-",
    ]
    proc = subprocess.run(command, capture_output=True)
    if proc.returncode != 0 or not proc.stdout:
        raise CouldntDecodeError(
            f"Impossible de décoder {Path(path).name} (ffmpeg code {proc.returncode}) : "
            f"{proc.stderr.decode(errors='ignore').strip()[:500]}"
        )
    data = bytearray(proc.stdout)
    # Sortie WAV sur un pipe : ffmpeg ne peut pas écrire les tailles dans l'en-tête
    fix_wav_headers(data)
    return AudioSegment(bytes(data))
