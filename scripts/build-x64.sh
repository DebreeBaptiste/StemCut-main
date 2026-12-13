#!/usr/bin/env bash
# Build StemCut DMG pour Mac Intel (x86_64) depuis un Mac Apple Silicon.
# Utilise Rosetta 2 pour créer un venv x64 et builder l'app Electron x64.
set -e

REPO="$(cd "$(dirname "$0")/.." && pwd)"
VENV_X64="$REPO/.venv_x64"

echo "=== StemCut — Build Intel (x64) ==="
echo "Dossier : $REPO"

# ── 1. Vérifier que Rosetta est disponible ─────────────────────────────────
if ! arch -x86_64 true 2>/dev/null; then
  echo "❌ Rosetta 2 introuvable. Installe-le avec : softwareupdate --install-rosetta"
  exit 1
fi

# ── 2. Python x86_64 >= 3.11 ──────────────────────────────────────────────
# fastapi / python-multipart / demucs 4.1 exigent Python >= 3.11 : le
# /usr/bin/python3 d'Apple (3.9) ne convient plus. Il faut un Python
# "universal2" (installeur python.org) exécutable en x86_64 via Rosetta.
# Surchargeable : PYTHON_X64=/chemin/vers/python3.11 ./scripts/build-x64.sh
PYTHON_X64="${PYTHON_X64:-/Library/Frameworks/Python.framework/Versions/3.11/bin/python3.11}"
py_ok() {
  arch -x86_64 "$1" -c 'import sys, platform; sys.exit(0 if sys.version_info >= (3, 11) and platform.machine() == "x86_64" else 1)' 2>/dev/null
}
if ! py_ok "$PYTHON_X64"; then
  echo "❌ Python x86_64 >= 3.11 introuvable : $PYTHON_X64"
  echo "   Installe Python 3.11+ depuis python.org (installeur universal2),"
  echo "   ou indique-le avec PYTHON_X64=/chemin/vers/python3"
  exit 1
fi

# Un venv x64 créé avec l'ancien Python 3.9 doit être recréé
if [ -d "$VENV_X64" ] && ! py_ok "$VENV_X64/bin/python"; then
  echo "♻️  venv x64 existant trop ancien (Python < 3.11) → recréation"
  rm -rf "$VENV_X64"
fi

# ── 3. Créer le venv x64 si absent ────────────────────────────────────────
if [ ! -d "$VENV_X64" ]; then
  echo ""
  echo "📦 Création du venv x64 (via Rosetta 2)..."
  echo "   ⚠️  Première fois : ~15-30 min pour télécharger PyTorch + Demucs (~3-4 Go)"
  echo ""
  arch -x86_64 "$PYTHON_X64" -m venv "$VENV_X64"
  arch -x86_64 "$VENV_X64/bin/pip" install --upgrade pip
  arch -x86_64 "$VENV_X64/bin/pip" install -r "$REPO/backend/requirements.txt"
  arch -x86_64 "$VENV_X64/bin/pip" install pyinstaller
  echo "✅ venv x64 prêt"
else
  echo "✅ venv x64 déjà présent (supprimer .venv_x64 pour forcer la mise à jour)"
fi

# ── 4. Builder le binaire backend x64 ─────────────────────────────────────
echo ""
echo "🔨 Build binaire backend x64..."
cd "$REPO/backend"
arch -x86_64 "$VENV_X64/bin/pyinstaller" stemcut_backend.spec \
  --distpath "$REPO/dist-backend" \
  --workpath "$REPO/build-backend" \
  --noconfirm

# ── 5. Builder le frontend (si pas encore fait) ────────────────────────────
echo ""
echo "🔨 Build frontend (Vite)..."
cd "$REPO/frontend" && npm ci && npm run build

# ── 6. Builder Electron x64 ────────────────────────────────────────────────
echo ""
echo "📦 Packaging Electron x64..."
cd "$REPO"
npx electron-builder --mac dmg --arch x64

echo ""
echo "✅ DMG Intel prêt : dist/StemCut-*-x64.dmg"
