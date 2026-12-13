"""Mixe les stems selon les préférences utilisateur."""
from pydub import AudioSegment
from pathlib import Path
from typing import Dict, List

from audio_io import load_audio


def create_mix(job_dir: str, stem_files: Dict[str, Path], muted_stems: List[str]) -> str:
    """Crée un mix MP3 en excluant les stems mutés.

    Args:
        job_dir: Dossier du job (où écrire l'export)
        stem_files: Fichier de chaque piste (éventuellement transposée)
        muted_stems: Liste des stems à exclure (ex: ["bass", "vocals"])

    Returns:
        Chemin du fichier MP3 généré
    """
    active_stems = [s for s in stem_files if s not in muted_stems]

    if not active_stems:
        raise ValueError("Cannot export with all stems muted")

    # Charger et mixer les stems actifs (MP3 ou WAV)
    mix = None
    job_path = Path(job_dir)

    for stem in active_stems:
        audio = load_audio(stem_files[stem])

        if mix is None:
            mix = audio
        else:
            mix = mix.overlay(audio)

    # Exporter en MP3
    output_path = job_path / "export.mp3"
    mix.export(str(output_path), format="mp3", bitrate="320k")
    return str(output_path)
