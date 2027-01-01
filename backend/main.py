import os

# Doit être défini avant le premier import de torch : les opérations absentes
# du GPU des Mac (FFT de la STFT du RoFormer…) passent alors sur le CPU au lieu
# de faire échouer toute la séparation.
os.environ.setdefault("PYTORCH_ENABLE_MPS_FALLBACK", "1")

from fastapi import FastAPI, UploadFile, File, HTTPException, Form
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel
from typing import Dict, Literal, Optional, List, Tuple
import sys
import time
import uuid
import hashlib
import hmac
import os
import shutil
import json
import queue
import threading
import re
from pathlib import Path
import subprocess
import tempfile
import logging
from logging.handlers import RotatingFileHandler

import yt_dlp
import imageio_ffmpeg
from pydub import AudioSegment

# ── Setup logging first ──────────────────────────────────────────────────────────

STORAGE_DIR = Path(
    os.environ.get("STEMCUT_STORAGE", str((Path(__file__).parent.parent / "storage").resolve()))
)
STORAGE_DIR.mkdir(parents=True, exist_ok=True)

_handler = RotatingFileHandler(
    STORAGE_DIR / "stemcut.log", maxBytes=1_000_000, backupCount=2, encoding="utf-8"
)
_handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(message)s"))
logging.root.addHandler(_handler)
logging.root.setLevel(logging.WARNING)
log = logging.getLogger("stemcut")


def _setup_ffmpeg() -> str:
    """Setup FFmpeg symlinks in temp directory."""
    try:
        log.info("Initializing FFmpeg...")
        exe = imageio_ffmpeg.get_ffmpeg_exe()
        log.debug(f"   FFmpeg executable: {exe}")
        
        tmp_dir = os.path.join(tempfile.gettempdir(), 'stemcut_ffmpeg')
        os.makedirs(tmp_dir, exist_ok=True)

        _is_win = os.name == 'nt'
        for name in ('ffmpeg', 'ffprobe'):
            dest_name = (name + '.exe') if _is_win else name
            link = os.path.join(tmp_dir, dest_name)
            if os.path.islink(link) or os.path.exists(link):
                os.unlink(link)
            try:
                os.symlink(exe, link)
                log.debug(f"   Symlinked {dest_name}")
            except (OSError, NotImplementedError):
                import shutil as _shutil
                _shutil.copy2(exe, link)
                log.debug(f"   Copied {dest_name}")

        os.environ['PATH'] = tmp_dir + os.pathsep + os.environ.get('PATH', '')
        _ffmpeg_bin = os.path.join(tmp_dir, 'ffmpeg.exe' if _is_win else 'ffmpeg')
        _ffprobe_bin = os.path.join(tmp_dir, 'ffprobe.exe' if _is_win else 'ffprobe')
        AudioSegment.converter = _ffmpeg_bin
        AudioSegment.ffprobe = _ffprobe_bin
        log.info("FFmpeg initialized")
        return tmp_dir
    except Exception as e:
        log.error(f"FFmpeg setup failed: {e}")
        raise


_FFMPEG_DIR = _setup_ffmpeg()

from key_detection import detect_key, ALGORITHM_VERSION as KEY_ALGORITHM_VERSION
from transpose import stem_files as transposed_stem_files, MAX_SEMITONES
from separation import MODES, DEFAULT_MODE, DEFAULT_STEMS, get_mode, sort_stems
from export_mixer import create_mix
from daw_exporter import create_daw_export
from audio_io import load_audio

app = FastAPI(title="StemCut API")

# ── Authentification locale ───────────────────────────────────────────────────
# Electron génère un jeton aléatoire à chaque lancement et le transmet via
# STEMCUT_TOKEN : seule la fenêtre StemCut peut alors appeler l'API, pas un
# autre processus ou une page web locale. Sans STEMCUT_TOKEN (mode navigateur,
# launcher.sh), l'API reste ouverte comme avant.
# Le jeton est accepté en en-tête X-StemCut-Token, ou en paramètre ?token= pour
# les URL chargées directement par <audio>/wavesurfer (pas d'en-têtes possibles).
_API_TOKEN = os.environ.get("STEMCUT_TOKEN") or None


@app.middleware("http")
async def _require_token(request, call_next):
    if (
        _API_TOKEN
        and request.method != "OPTIONS"
        and request.url.path.startswith("/api/")
    ):
        supplied = request.headers.get("x-stemcut-token") or request.query_params.get("token") or ""
        if not hmac.compare_digest(supplied.encode(), _API_TOKEN.encode()):
            return JSONResponse({"detail": "Unauthorized"}, status_code=401)
    return await call_next(request)


# Ajouté après le middleware d'authentification → il l'enveloppe : les
# préflights CORS et les réponses 401 gardent leurs en-têtes CORS.
app.add_middleware(
    CORSMiddleware,
    # app://stemcut : frontend packagé dans Electron
    # 127.0.0.1/localhost:5173 : serveur Vite en dev
    allow_origins=[
        "app://stemcut",
        "http://127.0.0.1:5173",
        "http://localhost:5173",
    ],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


# ── Progress helpers ──────────────────────────────────────────────────────────

def _read_progress(job_dir: Path) -> dict:
    progress_file = job_dir / "progress.json"
    if not progress_file.exists():
        return {}
    try:
        with open(progress_file, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {}


def _resolve_job_dir(job_id: str) -> Optional[Path]:
    # Fast path: legacy behavior where folder name == job_id
    direct = STORAGE_DIR / job_id
    if direct.exists() and direct.is_dir():
        return direct

    # Robust path: find folder by stable job_id stored in metadata
    if not STORAGE_DIR.exists():
        return None
    for d in STORAGE_DIR.iterdir():
        if not d.is_dir():
            continue
        data = _read_progress(d)
        if data.get("job_id") == job_id:
            return d
    return None


def _require_job_dir(job_id: str) -> Path:
    job_dir = _resolve_job_dir(job_id)
    if not job_dir:
        raise HTTPException(status_code=404, detail="Job not found")
    return job_dir


# progress.json est lu et réécrit par plusieurs threads (job, heartbeat de
# progression, requêtes renommer/favori) : on sérialise les mises à jour et on
# écrit via un fichier temporaire, pour ne jamais lire un fichier à moitié écrit
# (qui ferait perdre mode, pistes, nom… à l'écriture suivante).
_progress_lock = threading.RLock()


def _save_progress(job_dir: Path, data: dict) -> None:
    progress_file = job_dir / "progress.json"
    tmp = progress_file.with_name(f"progress.{threading.get_ident()}.tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f)
    os.replace(tmp, progress_file)


def _update_progress(job_dir: Path, fields: dict) -> dict:
    with _progress_lock:
        data = _read_progress(job_dir)
        data.update(fields)
        _save_progress(job_dir, data)
        return data


def _write_progress(
    job_dir: Path,
    progress: int,
    step: str = "",
    params: Optional[dict] = None,
    status: str = "processing",
    job_id: Optional[str] = None,
    message: str = "",
):
    """Écrit progress.json. `step` est une clé traduite par le frontend
    (home.progress.<step>), `params` ses variables (percent, device, stem...).
    `message` ne sert qu'au détail des erreurs."""
    fields = {
        "status": status,
        "progress": progress,
        "step": step,
        "params": params or {},
        "message": message,
    }
    if job_id:
        fields["job_id"] = job_id
    _update_progress(job_dir, fields)


def _ensure_job_id_metadata(job_dir: Path, job_id: str) -> None:
    if _read_progress(job_dir).get("job_id") == job_id:
        return
    _update_progress(job_dir, {"job_id": job_id})


def _job_stems(job_dir: Path) -> List[str]:
    """Pistes du job : enregistrées dans progress.json depuis les modes de
    séparation, 4 pistes Demucs pour les jobs plus anciens."""
    stems = _read_progress(job_dir).get("stems")
    return list(stems) if stems else list(DEFAULT_STEMS)


def _stems_ready(job_dir: Path) -> bool:
    return all(
        (job_dir / f"{s}.mp3").exists() or (job_dir / f"{s}.wav").exists()
        for s in _job_stems(job_dir)
    )


def _set_job_metadata(job_dir: Path, **fields) -> None:
    _update_progress(job_dir, fields)


# ── Background job ────────────────────────────────────────────────────────────

class _YdlLogger:
    """Route yt-dlp output to Python logging instead of stdout/stderr.

    Prevents [Errno 32] Broken pipe in frozen PyInstaller binaries where
    writing to the stdout pipe can fail when the Electron reader isn't ready.
    """
    def debug(self, msg):
        if not msg.startswith('[debug] '):
            log.debug("yt-dlp: %s", msg)
    def info(self, msg): log.info("yt-dlp: %s", msg)
    def warning(self, msg): log.warning("yt-dlp: %s", msg)
    def error(self, msg): log.error("yt-dlp: %s", msg)


def _download_youtube(youtube_url: str, job_dir: Path, progress_cb=None) -> Tuple[Path, Optional[str]]:
    """Télécharge l'audio dans le dossier du job. Renvoie le fichier et le titre de la vidéo."""
    video_id_match = re.search(r'(?:v=|youtu\.be/)([a-zA-Z0-9_-]{11})', youtube_url)
    if video_id_match:
        video_id = video_id_match.group(1)
        youtube_url = f"https://www.youtube.com/watch?v={video_id}"

    def _ydl_hook(d):
        if d['status'] == 'downloading' and progress_cb:
            pct_str = d.get('_percent_str', '').strip().rstrip('%')
            try:
                pct = float(pct_str)
                mapped = int(3 + pct * 0.09)  # 3% → 12% range
                progress_cb(mapped, "youtubeDownload", {"percent": round(pct)})
            except (ValueError, TypeError):
                pass

    ydl_opts = {
        # Prend le meilleur audio disponible, quelle que soit l'extension
        "format": "bestaudio/best",
        "outtmpl": str(job_dir / "original.%(ext)s"),
        "quiet": True,
        "no_warnings": True,
        "noprogress": True,
        "noplaylist": True,
        "ffmpeg_location": _FFMPEG_DIR,
        "socket_timeout": 30,
        "retries": 3,
        "logger": _YdlLogger(),
        "progress_hooks": [_ydl_hook],
        # Pas de FFmpegExtractAudio : imageio_ffmpeg ne fournit pas ffprobe
        # La conversion MP3 est faite manuellement après téléchargement
    }

    # yt-dlp's MultilinePrinter writes directly to sys.stdout even with quiet=True,
    # because in a PyInstaller binary sys.stdout.isatty() returns True and bypasses
    # the QuietMultilinePrinter branch. Redirect both streams to devnull for the
    # duration of the download to prevent [Errno 32] Broken pipe.
    import io
    _old_stdout, _old_stderr = sys.stdout, sys.stderr
    try:
        sys.stdout = sys.stderr = io.StringIO()
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(youtube_url, download=True)
    finally:
        sys.stdout, sys.stderr = _old_stdout, _old_stderr

    candidates = list(job_dir.glob("original.*"))
    if not candidates:
        raise Exception("Aucun fichier audio produit depuis l'URL YouTube")
    downloaded = candidates[0]

    mp3_path = job_dir / "original.mp3"
    if downloaded.suffix.lower() != ".mp3":
        ffmpeg_exe = os.path.join(_FFMPEG_DIR, 'ffmpeg.exe' if os.name == 'nt' else 'ffmpeg')
        subprocess.run(
            [ffmpeg_exe, '-y', '-i', str(downloaded), '-vn', '-ab', '192k', '-ar', '44100', str(mp3_path)],
            check=True, capture_output=True,
        )
        downloaded.unlink(missing_ok=True)

    return mp3_path, (info or {}).get("title")


def _run_job(
    job_id: str,
    job_dir: Path,
    saved_file_path: Optional[Path],
    youtube_url: Optional[str],
    mode_id: str = DEFAULT_MODE,
):
    """Thread de traitement : téléchargement optionnel + séparation."""
    try:
        file_path = saved_file_path
        mode = get_mode(mode_id)
        log.info("Job %s started, file=%s youtube=%s mode=%s", job_id, saved_file_path, youtube_url, mode.id)

        def on_progress(p: int, step: str = "", params: Optional[dict] = None):
            _write_progress(job_dir, p, step, params, job_id=job_id)

        if youtube_url:
            _write_progress(job_dir, 3, "youtubeDownload", job_id=job_id)
            file_path, title = _download_youtube(youtube_url, job_dir, progress_cb=on_progress)
            # Un nom choisi entre-temps dans la bibliothèque est conservé.
            if title and not _read_progress(job_dir).get("name"):
                _set_job_metadata(job_dir, name=title)
            _write_progress(job_dir, 12, "separationStart", job_id=job_id)
        else:
            _write_progress(job_dir, 10, "separationStart", job_id=job_id)

        log.info("Job %s separating with mode %s", job_id, mode.id)
        stems = mode.engine.separate(str(file_path), str(job_dir), progress_callback=on_progress)
        _set_job_metadata(job_dir, stems=sort_stems(stems))
        log.info("Job %s completed (%s)", job_id, ", ".join(stems))
        _write_progress(job_dir, 100, "done", status="completed", job_id=job_id)

    except Exception as e:
        if not job_dir.exists():
            log.info("Job %s deleted while running", job_id)
            return
        log.exception("Job %s failed: %s", job_id, e)
        _write_progress(job_dir, 0, "error", status="error", job_id=job_id, message=str(e))


# ── File d'attente des imports ────────────────────────────────────────────────
# Une seule séparation à la fois : plusieurs en parallèle satureraient la
# mémoire. L'état de chaque morceau est dans son progress.json ; _import_ids
# garde l'ordre affiché (en attente, en cours, et terminés depuis le lancement).

_import_queue: "queue.Queue[str]" = queue.Queue()
_import_ids: List[str] = []
_import_lock = threading.Lock()


def _enqueue_import(job_id: str) -> None:
    with _import_lock:
        _import_ids.append(job_id)
    _import_queue.put(job_id)


def _import_worker() -> None:
    while True:
        job_id = _import_queue.get()
        try:
            # Sous verrou : un morceau retiré de la file ne peut pas démarrer.
            with _import_lock:
                job_dir = _resolve_job_dir(job_id)
                data = _read_progress(job_dir) if job_dir else {}
                if data.get("status") != "queued":
                    continue
                _write_progress(job_dir, 0, "init", job_id=job_id)
            original = job_dir / "original.mp3"
            youtube_url = data.get("youtube_url")
            _run_job(
                job_id,
                job_dir,
                None if youtube_url else original,
                youtube_url,
                data.get("mode") or DEFAULT_MODE,
            )
        except Exception:
            log.exception("Import queue: job %s", job_id)


def _resume_imports() -> None:
    """Reprend les morceaux encore en attente à la fermeture de l'app.

    Celui qui était en cours est marqué en erreur et non relancé : s'il a fait
    planter le backend, le reprendre le ferait planter à chaque lancement."""
    waiting = []
    for job_dir in STORAGE_DIR.iterdir():
        data = _read_progress(job_dir) if job_dir.is_dir() else {}
        job_id, queued_at = data.get("job_id"), data.get("queued_at")
        if not job_id or not queued_at:
            continue
        if data.get("status") == "queued":
            waiting.append((queued_at, job_id))
        elif data.get("status") == "processing":
            _write_progress(job_dir, 0, "interrupted", status="error")
            with _import_lock:
                _import_ids.append(job_id)
    for _, job_id in sorted(waiting):
        _enqueue_import(job_id)


@app.on_event("startup")
def _start_import_queue() -> None:
    try:
        _resume_imports()
    except Exception:
        log.exception("Import queue: resume failed")
    threading.Thread(target=_import_worker, name="imports", daemon=True).start()


# ── Models ────────────────────────────────────────────────────────────────────

# Volume max du Mixer (200 %) rapporté au niveau par défaut (70 %), avec marge.
MAX_EXPORT_GAIN = 4.0


class ExportRequest(BaseModel):
    job_id: str
    # Gain linéaire par piste (1 = niveau d'origine, 0 = exclue), mute et
    # solo déjà appliqués. Absent : ancien format, toutes les pistes à 1 sauf
    # celles de muted_stems.
    gains: Optional[Dict[str, float]] = None
    muted_stems: List[str] = []
    semitones: int = 0
    format: Literal["mp3", "wav"] = "mp3"


class TransposeRequest(BaseModel):
    job_id: str
    semitones: int


async def _job_stem_files(job_dir: Path, semitones: int) -> dict:
    """Fichier de chaque piste du job, transposée si besoin (rendu au premier
    appel, puis en cache dans le dossier du job)."""
    if not -MAX_SEMITONES <= semitones <= MAX_SEMITONES:
        raise HTTPException(status_code=400, detail=f"semitones must be within ±{MAX_SEMITONES}")
    import asyncio
    loop = asyncio.get_running_loop()
    try:
        return await loop.run_in_executor(
            None, transposed_stem_files, job_dir, _job_stems(job_dir), semitones
        )
    except FileNotFoundError as e:
        raise HTTPException(status_code=404, detail=str(e))


# ── Routes ────────────────────────────────────────────────────────────────────

@app.post("/api/input")
async def upload_audio(
    file: Optional[UploadFile] = File(None),
    youtube_url: Optional[str] = Form(None),
    mode: str = Form(DEFAULT_MODE),
):
    """Reçoit un fichier audio ou une URL YouTube et l'ajoute à la file d'attente."""
    if mode not in MODES:
        raise HTTPException(status_code=400, detail=f"Unknown mode: {mode}")
    job_id = str(uuid.uuid4())
    job_dir = STORAGE_DIR / job_id
    job_dir.mkdir(parents=True, exist_ok=True)

    _write_progress(job_dir, 0, "init", job_id=job_id)
    _set_job_metadata(job_dir, mode=mode, stems=list(MODES[mode].stems))

    if file:
        with open(job_dir / "original.mp3", "wb") as buffer:
            shutil.copyfileobj(file.file, buffer)
        _set_job_metadata(job_dir, name=Path(file.filename or "").stem or None)
    elif youtube_url:
        # Téléchargé à son tour, par la file d'attente.
        _set_job_metadata(job_dir, youtube_url=youtube_url)
    else:
        shutil.rmtree(job_dir, ignore_errors=True)
        raise HTTPException(status_code=400, detail="No file or youtube_url provided")

    _set_job_metadata(job_dir, queued_at=time.time())
    _write_progress(job_dir, 0, "queued", status="queued", job_id=job_id)
    _enqueue_import(job_id)

    return {"job_id": job_id, "status": "queued"}


@app.get("/api/queue")
async def get_queue():
    """Morceaux importés depuis le lancement, dans l'ordre de passage."""
    with _import_lock:
        ids = list(_import_ids)
    items = []
    for job_id in ids:
        job_dir = _resolve_job_dir(job_id)
        if not job_dir:
            continue  # supprimé depuis la bibliothèque
        data = _read_progress(job_dir)
        items.append({
            "job_id": job_id,
            "name": data.get("name") or data.get("youtube_url"),
            "mode": data.get("mode") or DEFAULT_MODE,
            "status": data.get("status", "processing"),
            "progress": data.get("progress", 0),
            "step": data.get("step", ""),
            "params": data.get("params") or {},
            "message": data.get("message", ""),
        })
    return {"items": items}


@app.delete("/api/queue/{job_id}")
async def remove_from_queue(job_id: str):
    """Retire un morceau de la liste. En attente ou en échec, son dossier est
    supprimé ; terminé, il reste dans la bibliothèque."""
    with _import_lock:
        if job_id not in _import_ids:
            raise HTTPException(status_code=404, detail="Not in the queue")
        job_dir = _resolve_job_dir(job_id)
        status = _read_progress(job_dir).get("status") if job_dir else None
        if status == "processing":
            raise HTTPException(status_code=409, detail="Already processing")
        if job_dir and status in ("queued", "error"):
            shutil.rmtree(job_dir)
        _import_ids.remove(job_id)
    return {"status": "removed", "job_id": job_id}


@app.post("/api/queue/{job_id}/retry")
async def retry_import(job_id: str):
    """Remet en fin de file un morceau en échec."""
    with _import_lock:
        job_dir = _resolve_job_dir(job_id)
        if job_id not in _import_ids or not job_dir:
            raise HTTPException(status_code=404, detail="Not in the queue")
        if _read_progress(job_dir).get("status") != "error":
            raise HTTPException(status_code=409, detail="Not in error")
        _set_job_metadata(job_dir, queued_at=time.time())
        _write_progress(job_dir, 0, "queued", status="queued", job_id=job_id)
        _import_ids.remove(job_id)
    _enqueue_import(job_id)
    return {"status": "queued", "job_id": job_id}


@app.get("/api/status/{job_id}")
async def get_status(job_id: str):
    """Retourne la progression du job."""
    job_dir = _require_job_dir(job_id)

    progress_file = job_dir / "progress.json"
    if progress_file.exists():
        with open(progress_file) as f:
            return json.load(f)

    # Fallback si pas encore de fichier progress
    if _stems_ready(job_dir):
        return {"status": "completed", "progress": 100, "step": "done", "params": {}, "message": ""}

    return {"status": "processing", "progress": 0, "step": "init", "params": {}, "message": ""}


@app.get("/api/tracks/{job_id}")
async def get_tracks(job_id: str):
    """Récupère les URLs des pistes du job, dans l'ordre d'affichage."""
    job_dir = _require_job_dir(job_id)

    stems = {}

    for stem in _job_stems(job_dir):
        mp3_path = job_dir / f"{stem}.mp3"
        wav_path = job_dir / f"{stem}.wav"

        if mp3_path.exists():
            stems[stem] = f"/api/stream/{job_id}/{stem}.mp3"
        elif wav_path.exists():
            stems[stem] = f"/api/stream/{job_id}/{stem}.wav"
        else:
            raise HTTPException(status_code=404, detail=f"Stem {stem} not found")

    mode = _read_progress(job_dir).get("mode") or DEFAULT_MODE
    return {"stems": stems, "mode": mode}


@app.get("/api/stream/{job_id}/{filename}")
async def stream_audio(job_id: str, filename: str):
    """Streame un fichier audio."""
    job_dir = _require_job_dir(job_id)
    file_path = job_dir / filename

    if not file_path.exists():
        raise HTTPException(status_code=404, detail="File not found")

    ext = file_path.suffix.lower()
    media_types = {
        ".wav": "audio/wav",
        ".mp3": "audio/mpeg",
        ".flac": "audio/flac",
        ".m4a": "audio/mp4",
    }
    return FileResponse(file_path, media_type=media_types.get(ext, "audio/mpeg"))


@app.post("/api/export")
async def export_mix(request: ExportRequest):
    """Génère le mix réglé dans le Mixer (volumes, mute, solo)."""
    job_dir = _require_job_dir(request.job_id)

    try:
        files = await _job_stem_files(job_dir, request.semitones)
        if request.gains is not None:
            gains = request.gains
        else:
            gains = {s: 0.0 if s in request.muted_stems else 1.0 for s in files}
        if any(not 0 <= g <= MAX_EXPORT_GAIN for g in gains.values()):
            raise HTTPException(
                status_code=400,
                detail=f"gains must be within 0..{MAX_EXPORT_GAIN}",
            )
        import asyncio
        output_path = await asyncio.get_running_loop().run_in_executor(
            None, create_mix, str(job_dir), files, gains, request.format
        )
        suffix = "" if request.semitones == 0 else f"_{request.semitones:+d}st"
        return FileResponse(
            output_path,
            media_type="audio/mpeg" if request.format == "mp3" else "audio/wav",
            filename=f"stemcut_mix_{request.job_id}{suffix}.{request.format}",
        )
    except HTTPException:
        raise
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Export failed: {str(e)}")


@app.get("/api/export/daw/{job_id}")
async def export_daw_pack(job_id: str, semitones: int = 0):
    """Génère un pack ZIP prêt à importer dans un DAW."""
    job_dir = _require_job_dir(job_id)

    try:
        files = await _job_stem_files(job_dir, semitones)
        output_path = create_daw_export(str(job_dir), job_id, files, semitones)
        return FileResponse(
            output_path,
            media_type="application/zip",
            filename=(
                f"stemcut_daw_{job_id[:8]}.zip" if semitones == 0
                else f"stemcut_daw_{job_id[:8]}_{semitones:+d}st.zip"
            ),
        )
    except HTTPException:
        raise
    except FileNotFoundError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"DAW export failed: {str(e)}")


@app.get("/api/bpm/{job_id}")
async def get_bpm(job_id: str):
    """Détecte le BPM d'un job (résultat mis en cache dans bpm.json)."""
    job_dir = _require_job_dir(job_id)

    bpm_file = job_dir / "bpm.json"
    if bpm_file.exists():
        with open(bpm_file) as f:
            return json.load(f)

    audio_path: Optional[Path] = None
    for name in ("original.mp3", "original.wav", "original.flac", "original.m4a"):
        p = job_dir / name
        if p.exists():
            audio_path = p
            break

    if audio_path is None:
        raise HTTPException(status_code=404, detail="Audio file not found")

    import asyncio
    import concurrent.futures

    def _detect_bpm(path: str):
        import librosa  # import local pour ne pas ralentir le démarrage
        y, sr = librosa.load(path, sr=None, duration=60, mono=True)
        tempo, beat_frames = librosa.beat.beat_track(y=y, sr=sr)
        beat_times = librosa.frames_to_time(beat_frames, sr=sr)
        bpm_val = round(float(tempo), 1)
        first_beat = round(float(beat_times[0]), 3) if len(beat_times) > 0 else 0.0
        return {"bpm": bpm_val, "first_beat": first_beat}

    loop = asyncio.get_running_loop()
    with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
        result = await loop.run_in_executor(pool, _detect_bpm, str(audio_path))

    with open(bpm_file, "w") as f:
        json.dump(result, f)

    return result


@app.get("/api/modes")
async def list_modes():
    """Modes de séparation disponibles, avec l'état du cache de leur modèle."""
    return {
        "default": DEFAULT_MODE,
        "modes": [
            {
                "id": m.id,
                "stems": list(m.stems),
                "cached": m.engine.is_ready(),
                "download_mb": m.engine.download_mb,
            }
            for m in MODES.values()
        ],
    }


@app.post("/api/transpose")
async def transpose(request: TransposeRequest):
    """URLs des pistes transposées de `semitones` demi-tons (batterie inchangée).
    Le premier rendu prend quelques secondes, les suivants sont en cache."""
    job_dir = _require_job_dir(request.job_id)
    try:
        files = await _job_stem_files(job_dir, request.semitones)
    except HTTPException:
        raise
    except Exception as e:
        log.exception("Transpose failed for %s", request.job_id)
        raise HTTPException(status_code=500, detail=f"Transpose failed: {e}")
    return {
        "semitones": request.semitones,
        "stems": {s: f"/api/stream/{request.job_id}/{p.name}" for s, p in files.items()},
    }


@app.get("/api/key/{job_id}")
async def get_key(job_id: str):
    """Détecte la tonalité d'un job (résultat mis en cache dans key.json)."""
    job_dir = _require_job_dir(job_id)

    key_file = job_dir / "key.json"
    if key_file.exists():
        try:
            with open(key_file) as f:
                cached = json.load(f)
            if cached.get("version") == KEY_ALGORITHM_VERSION:
                return cached
        except Exception:
            pass  # cache illisible ou ancien algorithme : on recalcule

    audio_path = next(
        (job_dir / n for n in ("original.mp3", "original.wav", "original.flac", "original.m4a")
         if (job_dir / n).exists()),
        None,
    )
    if audio_path is None:
        raise HTTPException(status_code=404, detail="Audio file not found")

    import asyncio
    import concurrent.futures

    loop = asyncio.get_running_loop()
    try:
        with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
            result = await loop.run_in_executor(pool, detect_key, str(audio_path))
    except Exception as e:
        log.exception("Key detection failed for %s", job_id)
        raise HTTPException(status_code=500, detail=f"Key detection failed: {e}")

    with open(key_file, "w") as f:
        json.dump(result, f)

    return result


@app.get("/api/jobs")
async def list_jobs():
    """Liste tous les jobs avec leurs métadonnées."""
    jobs = []

    if not STORAGE_DIR.exists():
        return {"jobs": []}

    _UUID_RE = re.compile(r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$', re.I)

    for job_dir in STORAGE_DIR.iterdir():
        if not job_dir.is_dir():
            continue

        data: dict = _read_progress(job_dir)

        # Skip directories that don't look like StemCut jobs — protects against
        # the user pointing the storage dir at a folder that contains other things.
        stored_job_id = data.get("job_id", "")
        has_valid_id = bool(_UUID_RE.match(stored_job_id) or _UUID_RE.match(job_dir.name))
        has_stem_files = any(
            (job_dir / f"{s}.mp3").exists() or (job_dir / f"{s}.wav").exists()
            for s in _job_stems(job_dir)
        )
        has_original = bool(list(job_dir.glob("original.*")))
        if not (has_valid_id or has_stem_files or has_original):
            continue

        job_id = data.get("job_id") or job_dir.name
        if data.get("job_id") != job_id:
            _ensure_job_id_metadata(job_dir, job_id)

        original_file = job_dir / "original.mp3"
        if not original_file.exists():
            candidates = list(job_dir.glob("original.*"))
            original_file = candidates[0] if candidates else None

        stems_ready = _stems_ready(job_dir)

        created_at = job_dir.stat().st_ctime
        try:
            total_size = sum(f.stat().st_size for f in job_dir.rglob("*") if f.is_file())
        except Exception:
            total_size = 0

        name = None
        favorite = False
        duration_s = None
        progress_file = job_dir / "progress.json"
        if progress_file.exists():
            name = data.get("name")
            favorite = data.get("favorite", False)
            duration_s = data.get("duration_s")

        if duration_s is None and original_file and original_file.exists():
            try:
                audio = load_audio(original_file)
                duration_s = round(len(audio) / 1000)
                _update_progress(job_dir, {
                    "duration_s": duration_s,
                    "job_id": data.get("job_id") or job_id,
                })
            except Exception:
                pass

        jobs.append({
            "job_id": job_id,
            "created_at": created_at,
            "has_original": original_file is not None and original_file.exists(),
            "stems_ready": stems_ready,
            "size_bytes": total_size,
            "size_mb": round(total_size / (1024 * 1024), 2),
            "name": name,
            "favorite": favorite,
            "duration_s": duration_s,
            "mode": data.get("mode") or DEFAULT_MODE,
        })

    jobs.sort(key=lambda x: x["created_at"], reverse=True)
    return {"jobs": jobs}


class RenameRequest(BaseModel):
    name: str


class FavoriteRequest(BaseModel):
    favorite: bool


@app.patch("/api/jobs/{job_id}/favorite")
async def set_job_favorite(job_id: str, body: FavoriteRequest):
    """Met à jour le statut favori d'un job."""
    job_dir = _require_job_dir(job_id)

    stored_id = _read_progress(job_dir).get("job_id") or job_id
    _update_progress(job_dir, {"favorite": body.favorite, "job_id": stored_id})

    return {"job_id": job_id, "favorite": body.favorite}


@app.patch("/api/jobs/{job_id}/name")
async def rename_job(job_id: str, body: RenameRequest):
    """Met à jour le nom personnalisé d'un job."""
    job_dir = _require_job_dir(job_id)

    stored_id = _read_progress(job_dir).get("job_id") or job_id
    data = _update_progress(job_dir, {"name": body.name.strip(), "job_id": stored_id})

    return {"job_id": job_id, "name": data["name"]}


# ── Tablature attachée au morceau ─────────────────────────────────────────────
# tab.<ext> : fichier d'origine, jamais modifié. tab.json : nom, piste affichée
# et repères de calage. Le contenu n'est lu que par le frontend (alphaTab).

_TAB_EXTENSIONS = {".gp", ".gp3", ".gp4", ".gp5", ".gpx", ".musicxml", ".mxl", ".xml"}
_TAB_MAX_BYTES = 20 * 1024 * 1024


class TabAnchor(BaseModel):
    bar: int
    occurrence: int = 0
    time: float


class TabMetaPatch(BaseModel):
    track: Optional[int] = None
    anchors: Optional[List[TabAnchor]] = None


def _read_tab_meta(job_dir: Path) -> dict:
    meta_file = job_dir / "tab.json"
    if not meta_file.exists():
        raise HTTPException(status_code=404, detail="No tab for this job")
    with open(meta_file, encoding="utf-8") as f:
        return json.load(f)


def _write_tab_meta(job_dir: Path, meta: dict) -> None:
    tmp = job_dir / "tab.json.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(meta, f)
    os.replace(tmp, job_dir / "tab.json")


async def _read_tab_upload(file: UploadFile) -> tuple:
    """(nom, extension, contenu) d'une tablature envoyée, après contrôle."""
    filename = Path(file.filename or "").name
    ext = Path(filename).suffix.lower()
    if ext not in _TAB_EXTENSIONS:
        raise HTTPException(status_code=400, detail=f"Unsupported tab format: {ext}")
    content = await file.read(_TAB_MAX_BYTES + 1)
    if len(content) > _TAB_MAX_BYTES:
        raise HTTPException(status_code=413, detail="Tab file too large")
    return filename, ext, content


@app.get("/api/jobs/{job_id}/tab")
async def get_tab_meta(job_id: str):
    return _read_tab_meta(_require_job_dir(job_id))


@app.get("/api/jobs/{job_id}/tab/file")
async def get_tab_file(job_id: str):
    job_dir = _require_job_dir(job_id)
    path = job_dir / f"tab{_read_tab_meta(job_dir)['ext']}"
    if not path.exists():
        raise HTTPException(status_code=404, detail="Tab file not found")
    return FileResponse(path, media_type="application/octet-stream")


@app.put("/api/jobs/{job_id}/tab")
async def put_tab(job_id: str, file: UploadFile = File(...)):
    """Attache une tablature au morceau (remplace la précédente et son calage)."""
    job_dir = _require_job_dir(job_id)
    filename, ext, content = await _read_tab_upload(file)
    (job_dir / f"tab{ext}").write_bytes(content)
    meta = {"filename": filename, "ext": ext, "track": None, "anchors": []}
    _write_tab_meta(job_dir, meta)
    return meta


class TabAlignRequest(BaseModel):
    # Secondes au tempo écrit : [début, fin, hauteur MIDI, batterie (0/1)]
    notes: List[Tuple[float, float, int, int]]
    # Début de chaque mesure jouée (reprises dépliées), puis la fin
    bars: List[float]


@app.post("/api/jobs/{job_id}/tab/align")
def align_tab(job_id: str, body: TabAlignRequest):
    """Cherche la tablature dans l'enregistrement : instant de chaque mesure."""
    from tab_align import align_job

    job_dir = _require_job_dir(job_id)
    if len(body.bars) < 3 or any(b <= a for a, b in zip(body.bars, body.bars[1:])):
        raise HTTPException(status_code=400, detail="Invalid bars")
    try:
        notes = [(a, b, p, bool(d)) for a, b, p, d in body.notes]
        return align_job(job_dir, _job_stems(job_dir), notes, body.bars)
    except ValueError as e:
        raise HTTPException(status_code=422, detail=str(e))


@app.patch("/api/jobs/{job_id}/tab")
async def patch_tab(job_id: str, body: TabMetaPatch):
    job_dir = _require_job_dir(job_id)
    meta = {**_read_tab_meta(job_dir), **body.model_dump(exclude_none=True)}
    _write_tab_meta(job_dir, meta)
    return meta


# ── « Mes tablatures » : tablatures seules, sans morceau ──────────────────────
# tabs/<id>/ contient les mêmes fichiers que ci-dessus. L'id vient du contenu :
# rouvrir le même fichier ne crée pas de doublon.

_TABS_DIR = STORAGE_DIR / "tabs"
_TAB_ID_RE = re.compile(r"[0-9a-f]{16}")


class SavedTabPatch(BaseModel):
    track: Optional[int] = None


def _require_tab_dir(tab_id: str) -> Path:
    tab_dir = _TABS_DIR / tab_id
    if not _TAB_ID_RE.fullmatch(tab_id) or not tab_dir.is_dir():
        raise HTTPException(status_code=404, detail="Tab not found")
    return tab_dir


@app.get("/api/tabs")
async def list_tabs():
    """Tablatures enregistrées, la dernière ouverte en premier."""
    tabs = []
    for tab_dir in _TABS_DIR.iterdir() if _TABS_DIR.is_dir() else []:
        if not _TAB_ID_RE.fullmatch(tab_dir.name):
            continue
        try:
            tabs.append({**_read_tab_meta(tab_dir), "id": tab_dir.name})
        except (HTTPException, ValueError, OSError) as e:
            logging.warning("Tablature illisible ignorée (%s) : %s", tab_dir.name, e)
    tabs.sort(key=lambda t: t.get("opened_at", 0), reverse=True)
    return {"tabs": tabs}


@app.post("/api/tabs")
async def add_tab(
    file: UploadFile = File(...), title: str = Form(""), artist: str = Form("")
):
    filename, ext, content = await _read_tab_upload(file)
    tab_id = hashlib.sha256(content).hexdigest()[:16]
    tab_dir = _TABS_DIR / tab_id
    tab_dir.mkdir(parents=True, exist_ok=True)
    try:
        track = _read_tab_meta(tab_dir).get("track")
    except (HTTPException, ValueError):
        track = None
    (tab_dir / f"tab{ext}").write_bytes(content)
    meta = {
        "filename": filename, "ext": ext, "title": title.strip(), "artist": artist.strip(),
        "track": track, "opened_at": time.time(),
    }
    _write_tab_meta(tab_dir, meta)
    return {**meta, "id": tab_id}


@app.get("/api/tabs/{tab_id}/file")
async def get_saved_tab_file(tab_id: str):
    """Fichier d'une tablature enregistrée ; la remonte en tête de liste."""
    tab_dir = _require_tab_dir(tab_id)
    meta = _read_tab_meta(tab_dir)
    path = tab_dir / f"tab{meta['ext']}"
    if not path.exists():
        raise HTTPException(status_code=404, detail="Tab file not found")
    _write_tab_meta(tab_dir, {**meta, "opened_at": time.time()})
    return FileResponse(path, media_type="application/octet-stream")


@app.patch("/api/tabs/{tab_id}")
async def patch_saved_tab(tab_id: str, body: SavedTabPatch):
    tab_dir = _require_tab_dir(tab_id)
    meta = {**_read_tab_meta(tab_dir), **body.model_dump(exclude_none=True)}
    _write_tab_meta(tab_dir, meta)
    return {**meta, "id": tab_id}


@app.delete("/api/tabs/{tab_id}")
async def delete_saved_tab(tab_id: str):
    shutil.rmtree(_require_tab_dir(tab_id))
    return {"status": "deleted", "id": tab_id}


@app.delete("/api/jobs/{job_id}")
async def delete_job(job_id: str):
    """Supprime un job et tous ses fichiers."""
    job_dir = _require_job_dir(job_id)

    try:
        shutil.rmtree(job_dir)
        return {"status": "deleted", "job_id": job_id}
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Delete failed: {str(e)}")


@app.get("/")
async def root():
    return {"message": "StemCut API is running"}
