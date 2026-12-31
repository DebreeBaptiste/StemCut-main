import { useEffect, useRef, forwardRef, useImperativeHandle } from 'react';

import { useTheme } from '@/lib/theme';

// La transparence s'applique aussi à la partie jouée : opaque en clair, sinon
// celle-ci serait plus pâle que le reste.
const WAVE_COLORS = { dark: 'rgba(96,165,250,0.5)', light: '#9babcd' };

export interface WaveTrackHandle {
  play: () => void;
  pause: () => void;
  seekTo: (fraction: number) => void;
  setVolume: (v: number) => void;
  setPlaybackRate: (r: number) => void;
  getCurrentTime: () => number;
  getDuration: () => number;
}

interface WaveTrackProps {
  url: string;
  color: string;
  onReady?: () => void;
  onTimeUpdate?: (t: number) => void;
  onFinish?: () => void;
}

const WaveTrack = forwardRef<WaveTrackHandle, WaveTrackProps>(
  ({ url, color, onReady, onTimeUpdate, onFinish }, ref) => {
    const { theme } = useTheme();
    const themeRef = useRef(theme);
    themeRef.current = theme;
    const containerRef = useRef<HTMLDivElement>(null);
    const wsRef = useRef<import('wavesurfer.js').default | null>(null);
    const gainRef = useRef<GainNode | null>(null);
    const audioCtxRef = useRef<AudioContext | null>(null);

    useImperativeHandle(ref, () => ({
      play: () => {
        audioCtxRef.current?.resume();
        wsRef.current?.play();
      },
      pause: () => wsRef.current?.pause(),
      seekTo: (f) => wsRef.current?.seekTo(Math.max(0, Math.min(1, f))),
      setVolume: (v) => {
        if (gainRef.current) gainRef.current.gain.value = v;
      },
      setPlaybackRate: (r) => wsRef.current?.setPlaybackRate(r),
      getCurrentTime: () => wsRef.current?.getCurrentTime() ?? 0,
      getDuration: () => wsRef.current?.getDuration() ?? 0,
    }));

    useEffect(() => {
      if (!containerRef.current) return;
      let ws: import('wavesurfer.js').default | null = null;
      let cancelled = false;

      const init = async () => {
        const WaveSurfer = (await import('wavesurfer.js')).default;
        if (cancelled) return;
        ws = WaveSurfer.create({
          container: containerRef.current!,
          url,
          waveColor: WAVE_COLORS[themeRef.current],
          progressColor: color,
          height: 64,
          normalize: true,
          interact: false,
          cursorWidth: 0,
          barWidth: 2,
          barGap: 1,
          barRadius: 1,
        });

        wsRef.current = ws;

        ws.on('ready', () => {
          if (cancelled) return;
          // wavesurfer 8 : null uniquement avec le backend WebAudio (non utilisé ici)
          const media = ws!.getMediaElement();
          if (!media) {
            onReady?.();
            return;
          }
          const audioCtx = new AudioContext();
          const gainNode = audioCtx.createGain();
          const source = audioCtx.createMediaElementSource(media);
          source.connect(gainNode);
          gainNode.connect(audioCtx.destination);
          gainNode.gain.value = 0.7;
          gainRef.current = gainNode;
          audioCtxRef.current = audioCtx;
          onReady?.();
        });
        ws.on('timeupdate', (t: number) => onTimeUpdate?.(t));
        ws.on('finish', () => onFinish?.());
      };

      init();

      return () => {
        cancelled = true;
        audioCtxRef.current?.close();
        audioCtxRef.current = null;
        gainRef.current = null;
        ws?.destroy();
        wsRef.current = null;
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [url]);

    useEffect(() => {
      wsRef.current?.setOptions({ waveColor: WAVE_COLORS[theme] });
    }, [theme]);

    return <div ref={containerRef} className="w-full" />
  },
);

WaveTrack.displayName = 'WaveTrack';
export default WaveTrack;
