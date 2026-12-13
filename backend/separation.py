"""Modes de séparation (Strategy pattern).

Chaque mode associe un identifiant exposé au frontend à un moteur de séparation
(`SeparationEngine`) et à la liste des pistes qu'il produit. Le reste du backend
ne connaît que cette interface : ajouter un moteur (RoFormer, MDX…) revient à
écrire une classe qui la respecte et à l'enregistrer dans MODES.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Callable, Dict, Iterable, List, Optional, Protocol, Tuple

from demucs_processor import DemucsEngine
from roformer_engine import RoformerVocalsEngine

ProgressCallback = Callable[..., None]

# Ordre d'affichage des pistes, quel que soit l'ordre de sortie du moteur.
STEM_ORDER = ["vocals", "drums", "bass", "guitar", "piano", "other"]
# Pistes des jobs créés avant les modes (toujours Demucs 4 pistes).
DEFAULT_STEMS = ["vocals", "drums", "bass", "other"]


class SeparationEngine(Protocol):
    download_mb: int  # taille du modèle à télécharger au premier usage

    def is_ready(self) -> bool:
        """True si le modèle est déjà en cache (pas de téléchargement à prévoir)."""
        ...

    def separate(
        self,
        input_path: str,
        output_dir: str,
        progress_callback: Optional[ProgressCallback] = None,
    ) -> List[str]:
        """Sépare input_path en fichiers <piste>.mp3 dans output_dir et
        retourne la liste des pistes produites."""
        ...


@dataclass(frozen=True)
class SeparationMode:
    id: str
    engine: SeparationEngine
    stems: Tuple[str, ...]


MODES: Dict[str, SeparationMode] = {
    "fast": SeparationMode(
        id="fast",
        engine=DemucsEngine("htdemucs", download_mb=84),
        stems=("vocals", "drums", "bass", "other"),
    ),
    # Bag de 4 modèles affinés, un par piste : ~4× plus lent, meilleur rendu.
    "hq": SeparationMode(
        id="hq",
        engine=DemucsEngine("htdemucs_ft", n_models=4, relative_cost=4.0, download_mb=336),
        stems=("vocals", "drums", "bass", "other"),
    ),
    # Guitare et piano en plus : le piano reste approximatif (limite du modèle).
    "six": SeparationMode(
        id="six",
        engine=DemucsEngine("htdemucs_6s", relative_cost=1.3, download_mb=55),
        stems=("vocals", "drums", "bass", "guitar", "piano", "other"),
    ),
    # Voix par Mel-Band RoFormer (bien plus propre que Demucs), batterie et
    # basse par htdemucs, « other » par différence avec le morceau.
    "studio": SeparationMode(
        id="studio",
        engine=RoformerVocalsEngine(),
        stems=RoformerVocalsEngine.stems,
    ),
}

DEFAULT_MODE = "fast"


def get_mode(mode_id: Optional[str]) -> SeparationMode:
    mode = MODES.get(mode_id or DEFAULT_MODE)
    if mode is None:
        raise ValueError(f"Mode de séparation inconnu : {mode_id}")
    return mode


def sort_stems(stems: Iterable[str]) -> List[str]:
    """Trie les pistes dans l'ordre d'affichage (pistes inconnues à la fin)."""
    rank = {s: i for i, s in enumerate(STEM_ORDER)}
    return sorted(stems, key=lambda s: (rank.get(s, len(STEM_ORDER)), s))
