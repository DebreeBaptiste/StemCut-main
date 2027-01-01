# StemCut 🎧✂️

[![Téléchargements](https://img.shields.io/github/downloads/DebreeBaptiste/StemCut-main/total?label=downloads&color=7c3aed)](https://github.com/DebreeBaptiste/StemCut-main/releases)

Application locale de séparation audio en stems. Drag & drop une chanson, mutez ce que vous voulez, exportez votre mix parfait.

## Distribution (utilisateurs finaux)

Téléchargez StemCut sur [stemcut.app](https://www.stemcut.app) ou dans les [releases](https://github.com/DebreeBaptiste/StemCut-main/releases/latest) :

| Système | Fichier |
| --- | --- |
| macOS 13 ou plus récent, Apple Silicon (M1/M2/M3…) | `StemCut-*-arm64.dmg` |
| Windows 10 / 11 (64 bits) | `StemCut.Setup.*.exe` |
| macOS 12 Monterey, Apple Silicon | `StemCut-1.5.1-arm64.dmg` ([v1.5.1](https://github.com/DebreeBaptiste/StemCut-main/releases/tag/v1.5.1)) |

Les Mac Intel ne sont pas pris en charge.

- **macOS** : ouvrez le DMG et glissez StemCut dans Applications. L'app est signée et notarisée par Apple.
- **Windows** : si SmartScreen affiche un avertissement, cliquez sur « Informations complémentaires » puis « Exécuter quand même ».

> **Première séparation** : chaque mode télécharge son modèle une seule fois (environ 84 Mo pour le mode rapide, 1 Go pour Voix studio). Ensuite, la séparation marche sans connexion.

Les morceaux et les tablatures sont stockés dans `~/Library/Application Support/StemCut/storage/` sur Mac et `%APPDATA%\StemCut\storage\` sur Windows. Le dossier se change dans les réglages.

---

## Développement (contributeurs)

### Prérequis

- Node.js ≥ 20.19 (Vite 8)
- Python ≥ 3.11

### 1. Backend (Python)

```bash
python3.11 -m venv .venv
source .venv/bin/activate
pip install -r backend/requirements.txt
```

### 2. Frontend (Node.js)

```bash
cd frontend
npm install
```

### Lancement dev

**Terminal 1 — Backend :**

```bash
cd backend
../.venv/bin/uvicorn main:app --reload
```

**Terminal 2 — Frontend :**

```bash
cd frontend
npm run dev   # http://127.0.0.1:5173 (/api proxifié vers :8000)
```

Ou dans Electron (lance backend + Vite) : `npm run electron:dev` à la racine.
Pour tester le build de prod dans Electron sans packager :
`cd frontend && npm run build && cd .. && STEMCUT_USE_DIST=1 npm run electron:dev`.

Ou via le launcher one-click :

```bash
./launcher.sh
```

### Build DMG (macOS)

#### macOS arm64 — Apple Silicon natif

```bash
# Doit être exécuté sur un Mac (bash requis).
# Construit le binaire PyInstaller puis package le DMG → dist/StemCut-*-arm64.dmg
npm run electron:build
```

#### macOS x64 — Intel (depuis Apple Silicon via Rosetta 2)

```bash
# Doit être exécuté sur un Mac Apple Silicon avec Rosetta 2 installé.
npm run electron:build:x64
```

#### Windows

```powershell
npm run electron:build:windows
```

> Les DMG macOS doivent être construits sur macOS. Le binaire PyInstaller (`dist-backend/stemcut-backend/`) est généré par `scripts/build-backend-mac.sh` et intégré dans `Resources/backend-bin/` — aucun Python n'est requis chez l'utilisateur final.

---

## Utilisation

1. **Upload** — Glissez un fichier MP3/WAV/FLAC ou collez une URL YouTube
2. **Wait** — Demucs traite l'audio (30 s – 2 min selon la machine)
3. **Play** — Contrôlez les 4 stems (vocals, drums, bass, other)
4. **Export** — Téléchargez votre mix personnalisé
5. **Tablatures** — Ouvrez un fichier Guitar Pro (GP3 à GP8) ou MusicXML, seul dans « Mes tablatures » ou calé sur un morceau dans le mixeur
6. **Dossier de tablatures** — Choisissez votre dossier dans « Mes tablatures » et cherchez dedans ; rien n'est copié. Un double-clic sur un fichier ouvre aussi StemCut

## Structure

```text
stemcut/
├── backend/
│   ├── main.py               # API endpoints FastAPI
│   ├── demucs_processor.py   # Séparation (subprocess dev / API prod)
│   ├── export_mixer.py       # Export mix personnalisé
│   ├── tab_align.py          # Calage automatique d'une tablature sur un morceau
│   ├── server_entry.py       # Point d'entrée PyInstaller
│   └── stemcut_backend.spec  # Spec PyInstaller
├── frontend/                 # React + Vite + Tailwind (SPA statique)
├── electron/                 # Electron shell
├── scripts/
│   ├── build-backend-mac.sh  # Binaire arm64
│   └── build-x64.sh          # Binaire + DMG x64 (Rosetta 2)
├── dist-backend/             # Binaire PyInstaller (gitignored)
└── storage/                  # Fichiers audio dev (gitignored)
```

## Stack technique

- **Backend** : FastAPI, Demucs, PyDub, yt-dlp, imageio-ffmpeg
- **Frontend** : React, Vite, React Router, use-intl, TypeScript, Tailwind CSS
- **Tablatures** : alphaTab (MPL-2.0, <https://github.com/CoderLine/alphaTab>), police Bravura (OFL 1.1), sons GeneralUser GS ; licences dans `frontend/public/licenses/`
- **ML** : Demucs (Meta Research) — séparation en 4 stems
- **Packaging** : Electron, PyInstaller (backend autonome)

## License

Personal project — Usage local uniquement
