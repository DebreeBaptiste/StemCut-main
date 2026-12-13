"""Moteur « Voix studio » : voix par Mel-Band RoFormer, batterie et basse par
htdemucs, et « other » = morceau − voix − batterie − basse.

Le RoFormer de KimberleyJSN isole la voix nettement mieux que Demucs. Le
reste vient de htdemucs, lancé sur le morceau complet. « other » est calculé
par différence : la somme des quatre pistes redonne exactement le morceau, et
le karaoké (tout sauf la voix) est le morceau moins la voix RoFormer.

Le même chemin (API Python, pas de subprocess) sert en dev et dans le binaire
PyInstaller.
"""

from __future__ import annotations

import gc
import os
import threading
import time
from pathlib import Path
from typing import List, Optional

import numpy as np

# Avant tout import de torch (voir aussi main.py) : la STFT du modèle n'existe
# pas sur le GPU des Mac et doit pouvoir se replier sur le CPU.
os.environ.setdefault("PYTORCH_ENABLE_MPS_FALLBACK", "1")

from demucs_processor import (
    ProgressCallback,
    _compress_stem_to_mp3,
    _ensure_model,
    _get_best_device,
    _heartbeat,
    _hf_hub_cache_dir,
    _load_audio_no_ffprobe,
    _model_is_cached,
)

CKPT_REPO = "KimberleyJSN/melbandroformer"
CKPT_FILE = "MelBandRoformer.ckpt"
CKPT_MB = 913
DEMUCS_MODEL = "htdemucs"
DEMUCS_MB = 84
SAMPLE_RATE = 44100

# Configuration du checkpoint KimberleyJSN (voir ZFTurbo/Music-Source-Separation-Training).
MODEL_PARAMS = dict(
    dim=384,
    depth=6,
    stereo=True,
    num_stems=1,
    time_transformer_depth=1,
    freq_transformer_depth=1,
    num_bands=60,
    dim_head=64,
    heads=8,
    attn_dropout=0,
    ff_dropout=0,
    flash_attn=True,
    dim_freqs_in=1025,
    sample_rate=SAMPLE_RATE,
    stft_n_fft=2048,
    stft_hop_length=441,
    stft_win_length=2048,
    stft_normalized=False,
    mask_estimator_depth=2,
    multi_stft_resolution_loss_weight=1.0,
    multi_stft_resolutions_window_sizes=(4096, 2048, 1024, 512, 256),
    multi_stft_hop_size=147,
    multi_stft_normalized=False,
)
CHUNK_SIZE = 352800  # 8 s à 44,1 kHz
NUM_OVERLAP = 2

# Répartition de la barre de progression (0-10 : réception du fichier, dans main).
PCT_INIT, PCT_DOWNLOAD, PCT_DOWNLOAD_END = 11, 13, 24
PCT_VOCALS, PCT_VOCALS_END = 26, 55
PCT_INSTR, PCT_INSTR_END = 56, 80


def _ckpt_repo_dir() -> Path:
    return _hf_hub_cache_dir() / ("models--" + CKPT_REPO.replace("/", "--"))


def _ckpt_cached_path() -> Optional[Path]:
    snapshots = _ckpt_repo_dir() / "snapshots"
    if not snapshots.exists():
        return None
    for snap in snapshots.iterdir():
        path = snap / CKPT_FILE
        if path.exists():
            return path
    return None


def _ensure_checkpoint(progress_callback: Optional[ProgressCallback]) -> Path:
    """Télécharge le checkpoint (913 Mo) dans le cache Hugging Face, avec une
    progression réelle lue sur la taille du fichier en cours d'écriture.
    Un téléchargement interrompu reprend là où il s'était arrêté."""
    cached = _ckpt_cached_path()
    if cached is not None:
        return cached

    params = {"size": CKPT_MB}
    if progress_callback:
        progress_callback(PCT_DOWNLOAD, "modelDownload", params)

    stop = threading.Event()

    def _watch():
        blobs = _ckpt_repo_dir() / "blobs"
        total = CKPT_MB * 1024 * 1024
        while not stop.wait(2):
            parts = list(blobs.glob("*.incomplete")) if blobs.exists() else []
            if not parts or not progress_callback:
                continue
            done = max(p.stat().st_size for p in parts)
            frac = min(done / total, 1.0)
            pct = PCT_DOWNLOAD + int(frac * (PCT_DOWNLOAD_END - PCT_DOWNLOAD))
            progress_callback(pct, "modelDownload", {**params, "percent": int(frac * 100)})

    threading.Thread(target=_watch, daemon=True).start()
    try:
        from huggingface_hub import hf_hub_download
        return Path(hf_hub_download(CKPT_REPO, CKPT_FILE))
    except Exception as e:
        if progress_callback:
            progress_callback(PCT_DOWNLOAD, "modelDownloadError", {"error": str(e)[:80]})
        raise
    finally:
        stop.set()


def _release(device: str) -> None:
    gc.collect()
    try:
        import torch
        if device == "cuda":
            torch.cuda.empty_cache()
        elif device == "mps":
            torch.mps.empty_cache()
    except Exception:
        pass


def _roformer_device(best: str) -> str:
    """Appareil pour le RoFormer. Mesures du 2026-12-13 (M1 8 Go) : avec
    torch 2.2, le GPU des Mac produit des NaN, en fp16 comme en fp32. Avec
    torch 2.5, il est juste en fp32, environ 2× plus rapide que le CPU."""
    if best != "mps":
        return best
    import torch
    major, minor = (int(x) for x in torch.__version__.split(".")[:2])
    return "mps" if (major, minor) >= (2, 5) else "cpu"


def _load_roformer(ckpt_path: Path, device: str):
    import torch
    from roformer_vendor.mel_band_roformer import MelBandRoformer

    model = MelBandRoformer(**MODEL_PARAMS)
    state = torch.load(str(ckpt_path), map_location="cpu", weights_only=True)
    if isinstance(state, dict) and "state_dict" in state:
        state = state["state_dict"]
    model.load_state_dict(state, strict=True)
    del state
    gc.collect()
    model.to(device)
    # fp16 seulement sur les GPU NVIDIA : sur le GPU des Mac il s'écarte
    # nettement du fp32 (5 à 67 % d'erreur relative selon la taille des morceaux).
    half = device == "cuda"
    if half:
        # Attention en fp16 pour la vitesse ; le band-split accumule de grandes
        # magnitudes STFT et déborde en fp16 : il reste en fp32.
        model.half()
        model.band_split.to(torch.float32)
    model.eval()
    return model, half


def _run_roformer(model, mix, device: str, half: bool, on_progress) -> "torch.Tensor":
    """Inférence par morceaux de 8 s avec recouvrement et fondus ; mix : (2, n)."""
    import torch
    import torch.nn.functional as F

    step = CHUNK_SIZE // NUM_OVERLAP
    border = CHUNK_SIZE - step
    fade = CHUNK_SIZE // 10
    length = mix.shape[-1]
    padded = length > 2 * border
    if padded:
        mix = F.pad(mix, (border, border), mode="reflect")

    window = torch.ones(CHUNK_SIZE, device=device)
    window[:fade] = torch.linspace(0, 1, fade, device=device)
    window[-fade:] = torch.linspace(1, 0, fade, device=device)

    result = torch.zeros(mix.shape, device=device)
    counter = torch.zeros(mix.shape, device=device)
    total = mix.shape[-1]

    with torch.inference_mode():
        i = 0
        while i < total:
            part = mix[:, i : i + CHUNK_SIZE]
            n = part.shape[-1]
            pad_mode = "reflect" if n > CHUNK_SIZE // 2 else "constant"
            part = F.pad(part, (0, CHUNK_SIZE - n), mode=pad_mode, value=0)
            if half:
                part = part.half()
            out = model(part.unsqueeze(0))[0]
            win = window[:n].clone()
            if i == 0:
                win[:fade] = 1
            elif i + step >= total:
                win[-fade:] = 1
            result[..., i : i + n] += out[..., :n].float() * win
            counter[..., i : i + n] += win
            i += step
            on_progress(min(i / total, 1.0))

    est = result / counter.clamp(min=1e-8)
    if padded:
        est = est[..., border:-border]
    return est


def _separate_vocals(ckpt_path: Path, mix, device: str, progress_callback) -> np.ndarray:
    def on_progress(frac: float) -> None:
        if progress_callback:
            pct = PCT_VOCALS + int(frac * (PCT_VOCALS_END - PCT_VOCALS))
            progress_callback(pct, "separatingVocals", {"percent": int(frac * 100)})

    if progress_callback:
        progress_callback(PCT_VOCALS, "separatingVocals", {"percent": 0})
    try:
        model, half = _load_roformer(ckpt_path, device)
        vocals = _run_roformer(model, mix.to(device), device, half, on_progress)
    except Exception:
        if device == "cpu":
            raise
        # GPU en échec (mémoire, opération non prise en charge) : on libère
        # tout avant de recharger le modèle sur le CPU.
        model = vocals = None
        _release(device)
        if progress_callback:
            progress_callback(PCT_VOCALS, "cpuFallback")
        model, half = _load_roformer(ckpt_path, "cpu")
        vocals = _run_roformer(model, mix.to("cpu"), "cpu", half, on_progress)
        device = "cpu"
    out = vocals.cpu().numpy()
    model = vocals = None
    _release(device)
    if not np.isfinite(out).all():
        raise RuntimeError("La séparation de la voix a produit un signal invalide")
    return out


def _separate_drums_bass(mix, device: str, progress_callback) -> dict:
    """htdemucs sur le morceau complet ; seules batterie et basse sont gardées."""
    import torch
    from demucs.apply import apply_model
    from demucs.pretrained import get_model

    _ensure_model(DEMUCS_MODEL, DEMUCS_MB, progress_callback)
    if progress_callback:
        progress_callback(PCT_INSTR, "separatingInstruments", {"percent": 0})

    model = get_model(DEMUCS_MODEL)
    model.eval()

    # Normalisation comme la commande demucs (moyenne / écart-type du mono).
    ref = mix.mean(0)
    mean, std = ref.mean(), ref.std() + 1e-8
    wav = ((mix - mean) / std).unsqueeze(0)

    stop = threading.Event()
    if progress_callback:
        t0 = time.time()

        def _beat():
            while not stop.wait(5):
                pct = min(PCT_INSTR + int((time.time() - t0) / 4), PCT_INSTR_END - 1)
                progress_callback(pct, "separatingInstruments")

        threading.Thread(target=_beat, daemon=True).start()

    if device == "mps":
        os.environ["PYTORCH_ENABLE_MPS_FALLBACK"] = "1"
    try:
        with torch.no_grad():
            try:
                sources = apply_model(model.to(device), wav.to(device), progress=False)
            except Exception:
                if device == "cpu":
                    raise
                _release(device)
                if progress_callback:
                    progress_callback(PCT_INSTR, "cpuFallback")
                sources = apply_model(model.to("cpu"), wav.to("cpu"), progress=False)
    finally:
        stop.set()

    sources = (sources[0].cpu() * std + mean).numpy()
    stems = {name: sources[i] for i, name in enumerate(model.sources)}
    model = None
    _release(device)
    return {"drums": stems["drums"], "bass": stems["bass"]}


def _write_stem(out_dir: Path, name: str, audio: np.ndarray) -> Path:
    import soundfile as sf

    path = out_dir / f"{name}.wav"
    sf.write(str(path), np.clip(audio.T, -1.0, 1.0), SAMPLE_RATE, subtype="PCM_16")
    return path


class RoformerVocalsEngine:
    """Voix RoFormer + batterie / basse htdemucs + other par différence."""

    download_mb = CKPT_MB + DEMUCS_MB
    stems = ("vocals", "drums", "bass", "other")

    def is_ready(self) -> bool:
        return _ckpt_cached_path() is not None and _model_is_cached(DEMUCS_MODEL)

    def separate(
        self,
        input_path: str,
        output_dir: str,
        progress_callback: Optional[ProgressCallback] = None,
    ) -> List[str]:
        if progress_callback:
            progress_callback(PCT_INIT, "aiInit")
        stop_init = threading.Event()
        if progress_callback:
            threading.Thread(
                target=_heartbeat,
                args=(stop_init, progress_callback, PCT_INIT, PCT_DOWNLOAD - 1, "aiInit"),
                daemon=True,
            ).start()
        try:
            import torch
        finally:
            stop_init.set()
        torch.set_num_threads(max(1, (os.cpu_count() or 2) - 1))

        ckpt_path = _ensure_checkpoint(progress_callback)
        device = _get_best_device()

        if progress_callback:
            progress_callback(25, "audioLoad")
        mix = _load_audio_no_ffprobe(input_path, SAMPLE_RATE, 2)

        vocals = _separate_vocals(ckpt_path, mix, _roformer_device(device), progress_callback)
        drums_bass = _separate_drums_bass(mix, device, progress_callback)

        if progress_callback:
            progress_callback(82, "savingStems")
        mix_np = mix.numpy()
        n = min(mix_np.shape[-1], vocals.shape[-1], *(s.shape[-1] for s in drums_bass.values()))
        stems = {
            "vocals": vocals[:, :n],
            "drums": drums_bass["drums"][:, :n],
            "bass": drums_bass["bass"][:, :n],
        }
        stems["other"] = mix_np[:, :n] - stems["vocals"] - stems["drums"] - stems["bass"]

        out = Path(output_dir)
        names = list(self.stems)
        step = max(1, 12 // len(names))
        for i, name in enumerate(names):
            path = _write_stem(out, name, stems[name])
            if progress_callback:
                progress_callback(85 + i * step, "compressingStem", {"stem": name})
            _compress_stem_to_mp3(path)

        if progress_callback:
            progress_callback(98, "finalizing")
        return names
