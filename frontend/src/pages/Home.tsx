import { useRef, useState, useCallback, useEffect } from 'react';
import { useNavigate } from 'react-router';
import { useTranslations } from 'use-intl';
import {
  Mic,
  Drum,
  Music,
  Piano,
  CloudUpload,
  SquarePlay,
  Scissors,
  Repeat,
  SlidersHorizontal,
  Download,
  Zap,
  Sparkles,
  Guitar,
  type LucideIcon,
} from 'lucide-react';
import Navbar from '@/components/Navbar';
import {
  uploadFile,
  importYoutube,
  getStatus,
  getModes,
  type JobStatus,
  type SeparationMode,
  type SeparationModeId,
} from '@/lib/api';

type State = 'idle' | 'processing';

const MODE_ICONS: Record<SeparationModeId, LucideIcon> = {
  fast: Zap,
  hq: Sparkles,
  six: Guitar,
  studio: Mic,
};
const MODE_ORDER: SeparationModeId[] = ['fast', 'hq', 'studio', 'six'];
const MODE_STORAGE_KEY = 'stemcut.separationMode';

function loadSavedMode(): SeparationModeId {
  const saved = localStorage.getItem(MODE_STORAGE_KEY);
  return MODE_ORDER.includes(saved as SeparationModeId)
    ? (saved as SeparationModeId)
    : 'fast';
}

export default function HomePage() {
  const navigate = useNavigate();
  const t = useTranslations('home');
  const tMixer = useTranslations('mixer');

  // Le backend envoie une clé d'étape + paramètres, traduits ici.
  const formatStep = useCallback(
    (data: JobStatus): string => {
      const key = `progress.${data.step}`;
      if (!data.step || !t.has(key)) return data.message ?? '';
      const { percent, device, stem, error, size } = data.params ?? {};
      const stemKey = stem ? `stem${stem[0].toUpperCase()}${stem.slice(1)}` : '';
      const text = t(key, {
        device: device?.toUpperCase() ?? '',
        stem: stemKey && tMixer.has(stemKey) ? tMixer(stemKey) : (stem ?? ''),
        error: error ?? '',
        size: size ?? '',
      });
      return percent != null ? `${text} ${percent}%` : text;
    },
    [t, tMixer],
  );
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [state, setState] = useState<State>('idle');
  const [progress, setProgress] = useState(0);
  const [progressMsg, setProgressMsg] = useState('');
  const [ytUrl, setYtUrl] = useState('');
  const [isDragging, setIsDragging] = useState(false);
  const [error, setError] = useState('');
  const [mode, setMode] = useState<SeparationModeId>(loadSavedMode);
  // null tant que /api/modes n'a pas répondu : on n'affiche pas encore les
  // tailles de téléchargement, mais le sélecteur reste utilisable.
  const [modes, setModes] = useState<SeparationMode[] | null>(null);

  useEffect(() => {
    getModes()
      .then(({ modes }) => setModes(modes))
      .catch(() => setModes(null));
  }, []);

  const chooseMode = useCallback((id: SeparationModeId) => {
    setMode(id);
    localStorage.setItem(MODE_STORAGE_KEY, id);
  }, []);

  const startProcessing = useCallback(
    async (fn: () => Promise<{ job_id: string }>) => {
      setState('processing');
      setProgress(0);
      setProgressMsg(t('processingInit'));
      setError('');

      try {
        const { job_id } = await fn();

        const pollStatus = async () => {
          try {
            const data = await getStatus(job_id);

            setProgress(data.progress ?? 0);
            setProgressMsg(formatStep(data));

            if (data.status === 'completed') {
              navigate(`/mixer/${job_id}`);
            } else if (data.status === 'error') {
              setState('idle');
              setProgress(0);
              setError(
                data.message
                  ? `${t('progress.error')}: ${data.message}`
                  : t('errorGeneric'),
              );
            } else {
              setTimeout(pollStatus, 1000);
            }
          } catch {
            setTimeout(pollStatus, 2000);
          }
        };

        setTimeout(pollStatus, 500);
      } catch (err: unknown) {
        setState('idle');
        setProgress(0);
        setError(
          err instanceof Error ? err.message : t('errorGeneric'),
        );
      }
    },
    [navigate, t, formatStep],
  );

  const handleFile = useCallback(
    (file: File) => {
      if (!file.type.startsWith('audio')) {
        setError(t('errorFormat'));
        return;
      }
      startProcessing(() => uploadFile(file, mode));
    },
    [startProcessing, t, mode],
  );

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      setIsDragging(false);
      const file = e.dataTransfer.files[0];
      if (file) handleFile(file);
    },
    [handleFile],
  );

  const handleYoutubeImport = useCallback(() => {
    if (!ytUrl.trim()) return;
    startProcessing(() => importYoutube(ytUrl.trim(), mode));
  }, [ytUrl, startProcessing, mode]);

  return (
    <div
      className='h-screen'
      style={{
        background:
          'radial-gradient(ellipse at 50% 60%, var(--glow) 0%, var(--bg) 60%)',
      }}
    >
      <Navbar />

      {/* Tout tient dans la fenêtre ; le défilement n'est qu'un filet de sécurité. */}
      <main className='h-full overflow-y-auto flex flex-col items-center [justify-content:safe_center] pt-[104px] pb-5 short:pb-4 tiny:pb-2 px-4'>
        {/* Hero */}
        <div className='text-center mb-5 short:mb-4 tiny:mb-2 max-w-3xl short:max-w-none flex-shrink-0'>
          <h1 className='text-5xl short:text-3xl font-extrabold leading-tight short:leading-tight'>
            {t('heroPrefix')}{' '}
            <span className='bg-gradient-to-r from-violet-400 to-fuchsia-400 bg-clip-text text-transparent'>
              {t('heroHighlight')}
            </span>
            <br className='short:hidden' />{' '}
            {t('heroSuffix')}
          </h1>
        </div>

        {/* Processing state */}
        {state === 'processing' ? (
          <div
            className='w-full max-w-lg rounded-2xl p-8'
            style={{ background: 'var(--surface)', border: '1px solid var(--line)' }}
          >
            <p className='text-center text-gray-300 mb-5 font-medium'>
              {progressMsg || t('processingDefault')}
            </p>
            <div
              className='w-full h-2 rounded-full mb-3'
              style={{ background: 'var(--track)' }}
            >
              <div
                className='h-2 rounded-full transition-all duration-500'
                style={{
                  width: `${progress}%`,
                  background: 'linear-gradient(to right, #7c3aed, #d946ef)',
                }}
              />
            </div>
            <p className='text-center text-gray-500 text-sm'>{progress}%</p>
            <p className='text-center text-gray-600 text-xs mt-3'>
              {t(
                mode === 'hq'
                  ? 'processingHintHq'
                  : mode === 'studio'
                    ? 'processingHintStudio'
                    : 'processingHint',
              )}
            </p>
          </div>
        ) : (
          <>
            {/* Mode de séparation */}
            <div
              className='w-full max-w-lg mb-4 short:mb-3 tiny:mb-2 flex-shrink-0'
              role='radiogroup'
              aria-label={t('modes.title')}
            >
              <p className='text-gray-500 text-xs mb-2'>{t('modes.title')}</p>
              <div className='grid grid-cols-2 gap-2'>
                {MODE_ORDER.map((id) => {
                  const Icon = MODE_ICONS[id];
                  const selected = mode === id;
                  const info = modes?.find((m) => m.id === id);
                  return (
                    <button
                      key={id}
                      type='button'
                      role='radio'
                      aria-checked={selected}
                      onClick={() => chooseMode(id)}
                      className='rounded-xl p-3 tiny:py-2 text-left transition-colors'
                      style={{
                        background: selected ? 'rgba(124,58,237,0.12)' : 'var(--surface)',
                        border: `1px solid ${selected ? '#7c3aed' : 'var(--line)'}`,
                      }}
                    >
                      <div className='flex items-center gap-2 mb-1 tiny:mb-0.5'>
                        <Icon
                          size={14}
                          className={selected ? 'text-violet-400' : 'text-gray-500'}
                        />
                        <span className='text-ink text-sm font-medium'>
                          {t(`modes.${id}.name`)}
                        </span>
                      </div>
                      <p className='text-gray-500 text-xs leading-snug'>
                        {t(`modes.${id}.desc`)}
                      </p>
                      {info && !info.cached && (
                        <p className='text-gray-600 text-[11px] mt-1'>
                          {t('modes.download', { size: info.download_mb })}
                        </p>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Drop zone */}
            <div
              className='w-full max-w-lg rounded-2xl p-3 tiny:p-2 flex flex-col tiny:flex-row items-center justify-center gap-3 grow shrink-0 basis-auto max-h-56 cursor-pointer transition-colors duration-200 mb-4 short:mb-3 tiny:mb-2'
              style={{
                border: `2px dashed ${isDragging ? '#7c3aed' : 'var(--line-2)'}`,
                background: isDragging
                  ? 'rgba(124,58,237,0.05)'
                  : 'transparent',
              }}
              onDragOver={(e) => {
                e.preventDefault();
                setIsDragging(true);
              }}
              onDragLeave={() => setIsDragging(false)}
              onDrop={handleDrop}
              onClick={() => fileInputRef.current?.click()}
            >
              <div
                className='w-14 h-14 tiny:w-10 tiny:h-10 tiny:rounded-xl rounded-2xl flex items-center justify-center flex-shrink-0'
                style={{
                  background: 'linear-gradient(135deg, #7c3aed, #d946ef)',
                }}
              >
                <CloudUpload size={24} className='text-white' />
              </div>
              <div className='text-center tiny:text-left'>
                <p className='text-ink font-medium'>
                  {t('dropzoneLabel')}
                </p>
                <p className='text-gray-500 text-sm mt-3 tiny:mt-0'>
                  {t('dropzoneHint')}
                </p>
              </div>
              <input
                ref={fileInputRef}
                type='file'
                accept='audio/*'
                className='hidden'
                onChange={(e) =>
                  e.target.files?.[0] && handleFile(e.target.files[0])
                }
              />
            </div>

            {/* YouTube import */}
            <div
              className='w-full max-w-lg rounded-2xl p-5 short:p-4 tiny:p-3 flex-shrink-0'
              style={{ background: 'var(--surface)', border: '1px solid var(--line)' }}
            >
              <p className='text-gray-500 text-xs mb-3 tiny:mb-2 flex items-center gap-2'>
                {/* lucide 1.x n'a plus d'icônes de marques (Youtube) */}
                <SquarePlay size={14} className='text-red-500' />
                {t('youtubeLabel')}
              </p>
              <div className='flex gap-2'>
                <input
                  type='text'
                  placeholder='https://www.youtube.com/watch?v=...'
                  value={ytUrl}
                  onChange={(e) => setYtUrl(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && handleYoutubeImport()}
                  className='flex-1 rounded-lg px-3 py-2 text-sm text-ink outline-none'
                  style={{ background: 'var(--panel)', border: '1px solid var(--line-2)' }}
                />
                <button
                  onClick={handleYoutubeImport}
                  disabled={!ytUrl.trim()}
                  className='px-4 py-2 rounded-lg text-sm font-semibold text-white disabled:opacity-40 transition-opacity'
                  style={{
                    background: 'linear-gradient(135deg, #7c3aed, #d946ef)',
                  }}
                >
                  {t('youtubeButton')}
                </button>
              </div>
            </div>

            {error && (
              <p className='mt-4 short:mt-2 text-red-400 text-sm text-center'>{error}</p>
            )}
          </>
        )}
      </main>
    </div>
  );
}
