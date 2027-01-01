import { Check, Clock, Loader2, Plus, RotateCcw, TriangleAlert, X } from 'lucide-react';
import { useTranslations } from 'use-intl';
import type { JobStatus, QueueItem } from '@/lib/api';

interface Props {
  items: QueueItem[];
  formatStep: (data: JobStatus) => string;
  isDragging: boolean;
  onDragOver: (e: React.DragEvent) => void;
  onDragLeave: () => void;
  onDrop: (e: React.DragEvent) => void;
  onOpen: (jobId: string) => void;
  onRemove: (jobId: string) => void;
  onRetry: (jobId: string) => void;
  onClearDone: () => void;
  onAdd: () => void;
}

const STATUS_ICONS = {
  queued: <Clock size={16} className='text-gray-500' />,
  processing: <Loader2 size={16} className='text-violet-400 animate-spin' />,
  completed: <Check size={16} className='text-green-400' />,
  error: <TriangleAlert size={16} className='text-red-400' />,
};

/** Morceaux en cours d'import : ils passent un par un, ceux qui sont prêts s'ouvrent déjà. */
export default function ImportQueue({
  items, formatStep, isDragging, onDragOver, onDragLeave, onDrop,
  onOpen, onRemove, onRetry, onClearDone, onAdd,
}: Props) {
  const t = useTranslations('home');
  const done = items.filter((i) => i.status === 'completed').length;
  const running = items.find((i) => i.status === 'processing');

  return (
    <div
      className='w-full max-w-lg rounded-2xl p-5 flex flex-col min-h-0'
      style={{
        background: 'var(--surface)',
        border: `1px solid ${isDragging ? '#7c3aed' : 'var(--line)'}`,
      }}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <div className='flex items-center justify-between gap-3 mb-3'>
        <p className='text-ink font-medium'>
          {t('queue.title', { done, total: items.length })}
        </p>
        {done > 0 && (
          <button onClick={onClearDone} className='text-gray-500 hover:text-ink text-xs'>
            {t('queue.clearDone')}
          </button>
        )}
      </div>

      <ul className='overflow-y-auto min-h-0 max-h-[45vh] flex flex-col gap-1.5'>
        {items.map((item) => (
          <li
            key={item.job_id}
            data-status={item.status}
            className='flex items-center gap-3 rounded-xl px-3 py-2 flex-shrink-0'
            style={{ background: 'var(--panel)' }}
          >
            <span className='flex-shrink-0'>{STATUS_ICONS[item.status]}</span>
            <div className='flex-1 min-w-0'>
              <p className='text-ink text-sm truncate' title={item.name ?? undefined}>
                {item.name ?? item.job_id.slice(0, 8)}
              </p>
              <p
                className={`text-xs truncate ${item.status === 'error' ? 'text-red-400' : 'text-gray-500'}`}
                title={item.message || undefined}
              >
                {formatStep(item)}
                {item.status === 'error' && item.message && ` : ${item.message}`}
              </p>
              {item.status === 'processing' && (
                <div className='h-1 rounded-full mt-1.5' style={{ background: 'var(--track)' }}>
                  <div
                    className='h-1 rounded-full transition-all duration-500'
                    style={{
                      width: `${item.progress}%`,
                      background: 'linear-gradient(to right, #7c3aed, #d946ef)',
                    }}
                  />
                </div>
              )}
            </div>
            {item.status === 'completed' && (
              <button
                onClick={() => onOpen(item.job_id)}
                className='px-3 py-1 rounded-lg text-xs font-semibold text-white flex-shrink-0'
                style={{ background: '#7c3aed' }}
              >
                {t('queue.open')}
              </button>
            )}
            {item.status === 'error' && (
              <button
                onClick={() => onRetry(item.job_id)}
                title={t('queue.retry')}
                aria-label={t('queue.retry')}
                className='p-1 text-gray-500 hover:text-ink flex-shrink-0'
              >
                <RotateCcw size={14} />
              </button>
            )}
            {(item.status === 'queued' || item.status === 'error') && (
              <button
                onClick={() => onRemove(item.job_id)}
                title={t('queue.remove')}
                aria-label={t('queue.remove')}
                className='p-1 text-gray-500 hover:text-red-400 flex-shrink-0'
              >
                <X size={14} />
              </button>
            )}
          </li>
        ))}
      </ul>

      {running && (
        <p className='text-center text-gray-500 text-xs mt-3'>
          {t(
            running.mode === 'hq'
              ? 'processingHintHq'
              : running.mode === 'studio'
                ? 'processingHintStudio'
                : 'processingHint',
          )}
        </p>
      )}

      <button
        onClick={onAdd}
        className='mt-3 flex items-center justify-center gap-2 px-4 py-2 rounded-xl text-sm font-semibold text-ink'
        style={{ background: 'var(--button)', border: '1px solid var(--line-3)' }}
      >
        <Plus size={14} /> {t('queue.add')}
      </button>
    </div>
  );
}
