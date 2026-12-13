"""Moteur de séparation Demucs (htdemucs, htdemucs_ft, htdemucs_6s…).

En mode développement (non-gelé) : exécute Demucs en subprocess pour avoir
la sortie tqdm en temps réel.
En mode production (binaire PyInstaller) : utilise l'API Python de Demucs
directement, car sys.executable est le binaire lui-même et `python -m demucs`
ne fonctionne pas dans ce contexte.
"""

import os
import re
import subprocess
import shutil
import sys
import tempfile
import threading
import time
from pathlib import Path
from typing import Callable, List, Optional

# progress_callback(pourcentage, clé d'étape, paramètres) : la clé est traduite
# côté frontend (messages/*.json → home.progress.<clé>), voir main._write_progress.
ProgressCallback = Callable[..., None]

from pydub import AudioSegment


def _is_frozen() -> bool:
    return getattr(sys, 'frozen', False)


def _compress_stem_to_mp3(stem_path: Path, progress_callback: Optional[Callable] = None, label: str = "") -> None:
    if not stem_path.exists() or stem_path.suffix.lower() != ".wav":
        return
    mp3_path = stem_path.with_suffix(".mp3")
    if mp3_path.exists():
        return
    audio = AudioSegment.from_wav(str(stem_path))
    audio.export(str(mp3_path), format="mp3", bitrate="192k")
    if mp3_path.exists():
        stem_path.unlink(missing_ok=True)


def _get_best_device() -> str:
    if os.environ.get("STEMCUT_FORCE_CPU") == "1":
        return "cpu"
    try:
        import torch
        if torch.cuda.is_available():
            return "cuda"
        if hasattr(torch.backends, "mps") and torch.backends.mps.is_available():
            return "mps"
    except ImportError:
        pass
    return "cpu"


def _hf_hub_cache_dir() -> Path:
    if os.environ.get("HF_HUB_CACHE"):
        return Path(os.environ["HF_HUB_CACHE"])
    hf_home = os.environ.get("HF_HOME") or str(Path.home() / ".cache" / "huggingface")
    return Path(hf_home) / "hub"


def _hf_repo_id(model_name: str) -> str:
    # Même correspondance que demucs.hf.hf_repo_name (htdemucs_ft → HTDemucs-ft),
    # recopiée pour ne pas importer demucs (et torch) juste pour un test de cache.
    if model_name == "htdemucs":
        repo = "HTDemucs"
    elif model_name.startswith("htdemucs_"):
        repo = "HTDemucs-" + model_name[len("htdemucs_"):]
    else:
        repo = "Demucs-" + model_name
    return f"adefossez/{repo}"


def _model_is_cached(model_name: str = "htdemucs") -> bool:
    # demucs >= 4.1 charge les modèles depuis le HuggingFace Hub (un dépôt par
    # modèle : <nom>.yaml + un .safetensors par sous-modèle du bag) et ne se
    # replie sur l'ancien cache torch.hub (*.th) qu'en cas d'échec du Hub : un
    # ancien fichier .th n'évite donc pas le téléchargement.
    repo_dir = "models--" + _hf_repo_id(model_name).replace("/", "--")
    snapshots = _hf_hub_cache_dir() / repo_dir / "snapshots"
    if not snapshots.exists():
        return False
    for snap in snapshots.iterdir():
        bag_file = snap / f"{model_name}.yaml"
        if not bag_file.exists():
            continue
        try:
            import yaml
            with open(bag_file) as f:
                sigs = yaml.safe_load(f).get("models", [])
        except Exception:
            continue
        if sigs and all((snap / f"{sig}.safetensors").exists() for sig in sigs):
            return True
    return False


def _ensure_model(
    model_name: str,
    download_mb: int,
    progress_callback: Optional[ProgressCallback],
) -> None:
    """Télécharge le modèle dans le cache HF s'il n'y est pas, avec une
    progression dédiée : la séparation qui suit n'affiche plus que ses propres
    barres (sinon les barres de téléchargement se mélangent à celles de Demucs)."""
    if _model_is_cached(model_name):
        return
    params = {"size": download_mb}
    if progress_callback:
        progress_callback(13, "modelDownload", params)
    stop_dl = threading.Event()
    if progress_callback:
        threading.Thread(
            target=_heartbeat,
            args=(stop_dl, progress_callback, 13, 24, "modelDownload", params),
            daemon=True,
        ).start()
    try:
        from huggingface_hub import snapshot_download
        snapshot_download(_hf_repo_id(model_name))
    except Exception as e:
        if progress_callback:
            progress_callback(13, "modelDownloadError", {"error": str(e)[:80]})
        raise
    finally:
        stop_dl.set()


def _load_audio_no_ffprobe(input_path: str, samplerate: int, channels: int) -> 'torch.Tensor':
    """Load audio using ffmpeg→WAV→soundfile, without needing ffprobe.

    Demucs's AudioFile calls ffprobe internally; imageio_ffmpeg only ships
    ffmpeg (not ffprobe), so we bypass AudioFile entirely.
    """
    import torch
    import soundfile as sf
    from pydub import AudioSegment

    ffmpeg_exe = getattr(AudioSegment, 'converter', 'ffmpeg')

    with tempfile.NamedTemporaryFile(suffix='.wav', delete=False) as tmp:
        tmp_path = tmp.name

    try:
        subprocess.run(
            [ffmpeg_exe, '-y', '-i', input_path,
             '-ar', str(samplerate), '-ac', str(channels),
             '-f', 'wav', tmp_path],
            check=True, capture_output=True,
        )
        data, _ = sf.read(tmp_path, dtype='float32', always_2d=True)
        # data: (samples, channels) → (channels, samples)
        return torch.from_numpy(data.T.copy())
    finally:
        Path(tmp_path).unlink(missing_ok=True)


def _heartbeat(
    stop_event: threading.Event,
    progress_callback: Callable,
    start_pct: int,
    max_pct: int,
    step: str,
    params: Optional[dict] = None,
):
    """Updates progress with a slowly increasing percentage while a step is running."""
    pct = start_pct
    while not stop_event.wait(10):
        pct = min(pct + 1, max_pct)
        progress_callback(pct, step, {**(params or {}), "percent": pct})


def _process_via_api(
    input_path: str,
    output_dir: str,
    model_name: str,
    download_mb: int,
    relative_cost: float,
    progress_callback: Optional[ProgressCallback] = None,
) -> List[str]:
    """Production path: Demucs Python API (no subprocess). Used when frozen."""
    if progress_callback:
        progress_callback(11, "aiInit")

    # Heartbeat during torch import (can take 30-60s in frozen binary)
    stop_init = threading.Event()
    if progress_callback:
        t = threading.Thread(
            target=_heartbeat,
            args=(stop_init, progress_callback, 11, 19, "aiInit"),
            daemon=True,
        )
        t.start()

    import time as _time
    _t_start = _time.time()
    try:
        import torch

        _t2 = _time.time()
        from demucs.pretrained import get_model

        _t3 = _time.time()
        from demucs.apply import apply_model

        _t4 = _time.time()
        from demucs.audio import save_audio
    finally:
        stop_init.set()

    # Restore multi-threaded inference now that init is done
    # (OMP_NUM_THREADS=1 was set only to prevent init deadlocks)
    torch.set_num_threads(max(1, (os.cpu_count() or 2) - 1))

    device = _get_best_device()

    _ensure_model(model_name, download_mb, progress_callback)
    if progress_callback:
        progress_callback(15, "modelLoad", {"device": device})
    model = get_model(model_name)
    model.eval()
    if device != 'cpu':
        model.to(device)

    if progress_callback:
        progress_callback(20, "audioLoad")

    wav = _load_audio_no_ffprobe(input_path, model.samplerate, model.audio_channels)
    wav = wav.unsqueeze(0)  # add batch dimension: (1, channels, samples)
    if device != 'cpu':
        wav = wav.to(device)

    if progress_callback:
        progress_callback(25, "separating")

    if device == 'mps':
        os.environ['PYTORCH_ENABLE_MPS_FALLBACK'] = '1'

    stop_infer = threading.Event()
    if progress_callback:
        _t0 = time.time()

        def _infer_heartbeat():
            while not stop_infer.wait(8):
                elapsed = int(time.time() - _t0)
                # Pas de progression réelle via l'API : estimation au temps
                # écoulé, plus lente pour les modèles plus coûteux.
                pct = min(26 + int(elapsed / (6 * relative_cost)), 79)
                progress_callback(pct, "separating", {"percent": pct})

        threading.Thread(target=_infer_heartbeat, daemon=True).start()

    try:
        with torch.no_grad():
            sources = apply_model(model, wav, progress=False)
    except Exception as e:
        if device != 'cpu':
            if progress_callback:
                progress_callback(25, "cpuFallback")
            model.to('cpu')
            wav = wav.to('cpu')
            with torch.no_grad():
                sources = apply_model(model, wav, progress=False)
        else:
            raise
    finally:
        stop_infer.set()

    sources = sources[0]  # remove batch dim: (n_sources, channels, samples)

    if progress_callback:
        progress_callback(82, "savingStems")

    out = Path(output_dir)
    for stem, source in zip(model.sources, sources):
        stem_path = out / f"{stem}.wav"
        save_audio(source.cpu(), str(stem_path), samplerate=model.samplerate)

    if progress_callback:
        progress_callback(85, "compressing")

    step = max(1, 12 // len(model.sources))
    for i, stem in enumerate(model.sources):
        if progress_callback:
            progress_callback(85 + i * step, "compressingStem", {"stem": stem})
        _compress_stem_to_mp3(out / f"{stem}.wav")

    shutil.rmtree(out / model_name, ignore_errors=True)

    if progress_callback:
        progress_callback(98, "finalizing")

    return list(model.sources)


def _process_via_subprocess(
    input_path: str,
    output_dir: str,
    model_name: str,
    download_mb: int,
    n_models: int,
    progress_callback: Optional[ProgressCallback] = None,
) -> List[str]:
    """Dev path: spawns `python -m demucs` subprocess for live tqdm output."""
    python_executable = sys.executable
    device = _get_best_device()

    _ensure_model(model_name, download_mb, progress_callback)

    if progress_callback:
        progress_callback(15, "demucsStart", {"device": device})

    def run_demucs(dev: str) -> tuple:
        cmd = [
            python_executable, "-m", "demucs",
            "-n", model_name,
            "-d", dev,
            input_path,
            "-o", output_dir,
        ]
        env = None
        if dev == "mps":
            import os
            env = __import__("os").environ.copy()
            env["PYTORCH_ENABLE_MPS_FALLBACK"] = "1"

        process = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            env=env,
        )

        all_lines = []
        # Un bag de N modèles (htdemucs_ft) affiche N barres tqdm successives :
        # on détecte le passage à la barre suivante quand le pourcentage repart
        # en arrière, pour une progression globale continue.
        bar_index = 0
        last_pct = 0
        for line in process.stdout:
            line = line.strip()
            if line:
                all_lines.append(line)
            match = re.search(r"(\d+)%", line)
            if match and progress_callback:
                pct = int(match.group(1))
                if pct < last_pct and bar_index < n_models - 1:
                    bar_index += 1
                last_pct = pct
                overall = (bar_index * 100 + pct) // n_models
                mapped = 15 + int(overall * 0.65)
                progress_callback(mapped, "separating", {"percent": overall})

        process.wait()
        return process.returncode, "\n".join(all_lines[-30:])

    returncode, demucs_log = run_demucs(device)

    if returncode != 0 and device == "mps":
        if progress_callback:
            progress_callback(15, "mpsFallback")
        returncode, demucs_log = run_demucs("cpu")

    if returncode != 0:
        raise Exception(f"Demucs a échoué (code {returncode}): {demucs_log}")

    if progress_callback:
        progress_callback(82, "movingFiles")

    input_name = Path(input_path).stem
    demucs_output = Path(output_dir) / model_name / input_name

    if not demucs_output.exists():
        raise Exception("Dossier de sortie Demucs introuvable")

    stems = sorted(p.stem for p in demucs_output.glob("*.wav"))
    if not stems:
        raise Exception("Aucune piste dans la sortie Demucs")
    step = max(1, 12 // len(stems))
    for i, stem in enumerate(stems):
        src = demucs_output / f"{stem}.wav"
        dst = Path(output_dir) / f"{stem}.wav"
        shutil.move(str(src), str(dst))

        if progress_callback:
            progress_callback(85 + i * step, "compressingStem", {"stem": stem})
        _compress_stem_to_mp3(dst)

    shutil.rmtree(Path(output_dir) / model_name, ignore_errors=True)

    if progress_callback:
        progress_callback(98, "finalizing")

    return stems


class DemucsEngine:
    """Moteur de séparation Demucs pour un modèle donné (voir separation.MODES).

    n_models : nombre de sous-modèles du bag (barres de progression successives).
    relative_cost : durée relative à htdemucs, pour estimer la progression.
    """

    def __init__(
        self,
        model_name: str,
        n_models: int = 1,
        relative_cost: float = 1.0,
        download_mb: int = 0,
    ):
        self.model_name = model_name
        self.n_models = n_models
        self.relative_cost = relative_cost
        self.download_mb = download_mb

    def is_ready(self) -> bool:
        return _model_is_cached(self.model_name)

    def separate(
        self,
        input_path: str,
        output_dir: str,
        progress_callback: Optional[ProgressCallback] = None,
    ) -> List[str]:
        """Sépare le fichier, compresse les pistes en MP3, retourne leurs noms."""
        if _is_frozen():
            return _process_via_api(
                input_path, output_dir, self.model_name, self.download_mb,
                self.relative_cost, progress_callback,
            )
        return _process_via_subprocess(
            input_path, output_dir, self.model_name, self.download_mb,
            self.n_models, progress_callback,
        )
