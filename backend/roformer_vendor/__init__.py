"""Code du modèle Mel-Band RoFormer (séparation de la voix), repris tel quel
sauf les imports et le chemin du banc de filtres mel.

Provenance (toutes sous licence MIT, voir LICENSE.md) :
- lucidrains/BS-RoFormer : architecture d'origine
- ZFTurbo/Music-Source-Separation-Training : version utilisée pour entraîner
  le checkpoint KimberleyJSN/melbandroformer
- danielravina/stemkit : correctifs pour l'inférence sur Apple Silicon (MPS) :
  masque complexe calculé en parties réelle / imaginaire, iSTFT par
  overlap-add manuel, STFT et band-split en fp32, banc de filtres mel
  précalculé (mel_bank_44100_2048_60.npy) pour se passer de librosa.
"""
