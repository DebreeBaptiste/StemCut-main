#!/usr/bin/env python
"""Pre-download Demucs models to include in PyInstaller bundle.

This script ensures the htdemucs model is cached before building the binary,
so users don't need to download ~450 Mo on first run (Windows issue fix).

Run this before PyInstaller build:
  python backend/preload_models.py
"""

import os
import sys
from pathlib import Path

def preload_demucs_model():
    """Download htdemucs model to cache directory."""
    print("Preloading Demucs htdemucs model...")
    
    try:
        # demucs >= 4.1 télécharge le modèle depuis le HuggingFace Hub
        # (cache ~/.cache/huggingface/hub), avec repli sur l'ancien dépôt AWS
        # (cache torch.hub). On vérifie via la même fonction que le backend.
        from demucs_processor import _model_is_cached, _hf_hub_cache_dir
        print(f"   HF cache directory: {_hf_hub_cache_dir()}")

        # Import and download model
        from demucs.pretrained import get_model
        import torch
        
        # This will download the model if not cached
        print("   Downloading model...")
        model = get_model('htdemucs')
        print(f"   Model cached successfully: {model}")
        
        # Verify cache
        if _model_is_cached():
            print("   Model found in cache.")
        else:
            print("   WARNING: No cached files found after download!")
            return False
            
        return True
        
    except Exception as e:
        print(f"   ERROR: {e}")
        import traceback
        traceback.print_exc()
        return False

if __name__ == "__main__":
    success = preload_demucs_model()
    sys.exit(0 if success else 1)
