#!/usr/bin/env bash
# Build the StemCut backend as a self-contained arm64 binary via PyInstaller.
# Prerequisites: .venv must exist with all backend/requirements.txt installed + pyinstaller.
set -e

REPO="$(cd "$(dirname "$0")/.." && pwd)"
VENV="$REPO/.venv"

echo "=== StemCut — Build backend binary (arm64) ==="
echo "Repo: $REPO"

if [ ! -d "$VENV" ]; then
  echo "❌ .venv not found."
  echo "   Run (Python >= 3.11): python3.11 -m venv .venv && .venv/bin/pip install -r backend/requirements.txt pyinstaller"
  exit 1
fi

if ! "$VENV/bin/python" -c "import PyInstaller" 2>/dev/null; then
  echo "📦 Installing PyInstaller into .venv..."
  "$VENV/bin/pip" install pyinstaller
fi

# Ensure requirements are up to date (librosa may have been added after venv creation)
echo "📦 Syncing requirements..."
"$VENV/bin/pip" install -q -r "$REPO/backend/requirements.txt"

# Sur macOS 14+, pip choisit le wheel scipy macosx_14_0_arm64 (Accelerate récent),
# qui ne s'importe pas avant macOS 13.3 → détection BPM cassée sur Monterey.
# On force le wheel macosx_12_0_arm64.
echo "📦 Forcing macOS 12-compatible scipy wheel..."
SCIPY_VERSION=$("$VENV/bin/pip" show scipy | awk '/^Version/{print $2}')
SCIPY_WHL_DIR="$(mktemp -d)"
"$VENV/bin/pip" download -q "scipy==${SCIPY_VERSION}" --no-deps \
  --only-binary=:all: --platform macosx_12_0_arm64 \
  --python-version 3.11 -d "$SCIPY_WHL_DIR"
"$VENV/bin/pip" install -q --force-reinstall --no-deps "$SCIPY_WHL_DIR"/scipy-*.whl
rm -rf "$SCIPY_WHL_DIR"
"$VENV/bin/python" -c "import scipy, scipy.linalg; print('   scipy', scipy.__version__, 'OK')"

echo ""
echo "� Preloading Demucs models (~450 Mo)..."
cd "$REPO/backend"
"$VENV/bin/python" preload_models.py
if [ $? -ne 0 ]; then
  echo "⚠️  Model preload failed, build may be slow on first run"
fi

echo ""
echo "�🔨 Running PyInstaller..."
cd "$REPO/backend"
"$VENV/bin/pyinstaller" stemcut_backend.spec \
  --distpath "$REPO/dist-backend" \
  --workpath "$REPO/build-backend" \
  --noconfirm

echo ""
echo "✅ Binary ready: dist-backend/stemcut-backend/"
