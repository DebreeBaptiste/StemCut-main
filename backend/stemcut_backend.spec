# -*- mode: python ; coding: utf-8 -*-
# PyInstaller spec for the StemCut backend binary.
# Build with: pyinstaller stemcut_backend.spec --distpath ../dist-backend --workpath ../build-backend --noconfirm
from PyInstaller.utils.hooks import collect_all, collect_data_files

block_cipher = None

torch_datas, torch_binaries, torch_hiddenimports = collect_all('torch')
demucs_datas, demucs_binaries, demucs_hiddenimports = collect_all('demucs')
# demucs >= 4.1 : modèles via HuggingFace Hub (safetensors), lecture audio via sphn
hf_datas, hf_binaries, hf_hiddenimports = collect_all('huggingface_hub')
sphn_datas, sphn_binaries, sphn_hiddenimports = collect_all('sphn')
safetensors_datas, safetensors_binaries, safetensors_hiddenimports = collect_all('safetensors')
ytdlp_datas, ytdlp_binaries, ytdlp_hiddenimports = collect_all('yt_dlp')
librosa_datas, librosa_binaries, librosa_hiddenimports = collect_all('librosa')
# Mode « Voix studio » : dépendances du Mel-Band RoFormer (imports paresseux)
einops_datas, einops_binaries, einops_hiddenimports = collect_all('einops')
beartype_datas, beartype_binaries, beartype_hiddenimports = collect_all('beartype')
rotary_datas, rotary_binaries, rotary_hiddenimports = collect_all('rotary_embedding_torch')

imageio_ffmpeg_datas = collect_data_files('imageio_ffmpeg')
soundfile_datas = collect_data_files('soundfile')
certifi_datas = collect_data_files('certifi')

a = Analysis(
    ['server_entry.py'],
    pathex=['.'],
    binaries=(
        torch_binaries + demucs_binaries + ytdlp_binaries + librosa_binaries
        + hf_binaries + sphn_binaries + safetensors_binaries
        + einops_binaries + beartype_binaries + rotary_binaries
    ),
    datas=(
        torch_datas + demucs_datas + ytdlp_datas
        + librosa_datas + hf_datas + sphn_datas + safetensors_datas
        + imageio_ffmpeg_datas + soundfile_datas + certifi_datas
        + einops_datas + beartype_datas + rotary_datas
        # Banc de filtres mel précalculé, lu par roformer_vendor/mel_band_roformer.py
        + [('roformer_vendor/mel_bank_44100_2048_60.npy', 'roformer_vendor')]
    ),
    hiddenimports=(
        torch_hiddenimports
        + demucs_hiddenimports + ytdlp_hiddenimports
        + librosa_hiddenimports
        + hf_hiddenimports + sphn_hiddenimports + safetensors_hiddenimports
        + einops_hiddenimports + beartype_hiddenimports + rotary_hiddenimports
        + [
            'roformer_engine', 'roformer_vendor', 'roformer_vendor.attend',
            'roformer_vendor.mel_band_roformer',
            'certifi',
            'uvicorn', 'uvicorn.logging', 'uvicorn.loops', 'uvicorn.loops.auto',
            'uvicorn.protocols', 'uvicorn.protocols.http', 'uvicorn.protocols.http.auto',
            'uvicorn.protocols.http.h11_impl', 'uvicorn.protocols.http.httptools_impl',
            'uvicorn.protocols.websockets', 'uvicorn.protocols.websockets.auto',
            'uvicorn.protocols.websockets.websockets_impl',
            'uvicorn.protocols.websockets.wsproto_impl',
            'uvicorn.lifespan', 'uvicorn.lifespan.on', 'uvicorn.lifespan.off',
            'fastapi', 'fastapi.middleware', 'fastapi.middleware.cors',
            'pydantic', 'pydantic.v1',
            'pydub', 'soundfile', 'imageio_ffmpeg',
            'demucs.pretrained', 'demucs.apply', 'demucs.audio',
            'demucs.htdemucs', 'demucs.hdemucs', 'demucs.states', 'demucs.hf',
            'safetensors.torch', 'yaml', 'einops',
            'tqdm', 'julius', 'lameenc', 'openunmix',
            'main', 'demucs_processor', 'export_mixer', 'daw_exporter', 'audio_io',
        ]
    ),
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=['tkinter', 'matplotlib', 'IPython', 'jupyter'],
    win_no_prefer_redirects=False,
    win_private_assemblies=False,
    cipher=block_cipher,
    noarchive=False,
)

pyz = PYZ(a.pure, a.zipped_data, cipher=block_cipher)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name='stemcut-backend',
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    console=True,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)

coll = COLLECT(
    exe,
    a.binaries,
    a.zipfiles,
    a.datas,
    strip=False,
    upx=False,
    upx_exclude=[],
    name='stemcut-backend',
)
