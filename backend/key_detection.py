"""Détection de la tonalité (algorithme de Krumhansl-Schmuckler).

1. On garde la partie harmonique du signal (séparation harmonique/percussive) :
   la batterie n'a pas de hauteur et brouille le profil de notes.
2. On calcule un chromagramme (énergie de chacune des 12 classes de hauteur au
   fil du temps) et on l'additionne sur tout le morceau.
3. On corrèle ce profil avec les profils de référence de Krumhansl-Kessler
   (majeur et mineur), transposés sur les 12 toniques : la tonalité retenue est
   celle de meilleure corrélation.

C'est une estimation : les erreurs typiques sont la tonalité relative (do majeur
↔ la mineur) ou la quinte, surtout sur les morceaux modaux ou qui modulent.
"""

from __future__ import annotations

from typing import Dict, List

import numpy as np

# Profils de Krumhansl-Kessler (1982), indexés à partir de la tonique.
_MAJOR_PROFILE = np.array(
    [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88]
)
_MINOR_PROFILE = np.array(
    [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17]
)

# Noms anglais (pour les logs et l'export DAW) ; le frontend localise lui-même.
_MAJOR_NAMES = ["C", "Db", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"]
_MINOR_NAMES = ["C", "C#", "D", "Eb", "E", "F", "F#", "G", "G#", "A", "Bb", "B"]

# À incrémenter si l'algorithme change : invalide les résultats en cache.
ALGORITHM_VERSION = 1

# Au-delà, l'analyse n'apporte plus grand-chose et ralentit (HPSS + CQT).
_MAX_DURATION_S = 240


def _correlations(chroma_profile: np.ndarray) -> List[Dict]:
    results = []
    for mode, profile in (("major", _MAJOR_PROFILE), ("minor", _MINOR_PROFILE)):
        for tonic in range(12):
            # Profil de référence transposé : la tonique passe à l'indice `tonic`.
            ref = np.roll(profile, tonic)
            r = float(np.corrcoef(chroma_profile, ref)[0, 1])
            results.append({"tonic": tonic, "mode": mode, "r": r})
    results.sort(key=lambda x: x["r"], reverse=True)
    return results


def key_name(tonic: int, mode: str) -> str:
    names = _MAJOR_NAMES if mode == "major" else _MINOR_NAMES
    return f"{names[tonic]} {mode}"


def chroma_profile_from_audio(y: np.ndarray, sr: int) -> np.ndarray:
    import librosa  # import local : librosa est lent à charger

    y_harmonic = librosa.effects.harmonic(y)
    chroma = librosa.feature.chroma_cqt(y=y_harmonic, sr=sr)
    return chroma.sum(axis=1)


def detect_key_from_profile(chroma_profile: np.ndarray) -> Dict:
    ranked = _correlations(chroma_profile)
    best, second = ranked[0], ranked[1]
    return {
        "version": ALGORITHM_VERSION,
        "tonic": best["tonic"],  # classe de hauteur : 0 = do, 1 = do♯/ré♭…
        "mode": best["mode"],    # "major" | "minor"
        "name": key_name(best["tonic"], best["mode"]),
        "score": round(best["r"], 3),
        # Écart avec la 2e tonalité : faible → résultat incertain.
        "margin": round(best["r"] - second["r"], 3),
        "alternative": key_name(second["tonic"], second["mode"]),
        # Seuils calés sur des morceaux réels : en dessous, l'interface
        # signale le résultat comme incertain.
        "confident": best["r"] >= 0.6 and best["r"] - second["r"] >= 0.05,
    }


def detect_key(path: str) -> Dict:
    import librosa

    y, sr = librosa.load(path, sr=22050, mono=True, duration=_MAX_DURATION_S)
    if y.size == 0 or not np.any(y):
        raise ValueError("Audio vide : tonalité impossible à déterminer")
    return detect_key_from_profile(chroma_profile_from_audio(y, sr))
