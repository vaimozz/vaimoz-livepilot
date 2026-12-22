import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Loader2, Wand2 } from 'lucide-react';
import { api } from '@/lib/api.js';
import { cx } from '@/lib/cn.js';
import { videoPlayModes } from '@/lib/campaignUtils.js';

const POLL_MS = 3000;

function statusText(item) {
  switch (item.status) {
    case 'needs': return 'Format berbeda';
    case 'queued': return 'Menunggu giliran';
    case 'processing': return `Menyamakan format ${item.progress}%`;
    case 'failed': return `Gagal disamakan: ${item.error}`;
    case 'broken': return item.error;
    default: return 'Siap';
  }
}

/** Pilihan cara putar video dan status keseragaman format playlist. */
export function VideoPlaylistSettings({ mode, onModeChange, videos }) {
  const [check, setCheck] = useState(null);
  const [error, setError] = useState('');
  const [isPreparing, setIsPreparing] = useState(false);
  const requestRef = useRef(0);

  const ids = videos.map((v) => v.id);
  const idsKey = ids.join(',');
  const isPlaylist = mode !== 'single' && ids.length > 1;

  // Hanya jawaban dari permintaan terakhir yang dipakai: pilihan video bisa berubah saat menunggu
  const load = async (request) => {
    const requestId = ++requestRef.current;
    try {
      const result = await request();
      if (requestId !== requestRef.current) return;
      setCheck(result);
      setError('');
    } catch (err) {
      if (requestId !== requestRef.current) return;
      setCheck(null);
      setError(err.message);
    }
  };

  useEffect(() => {
    if (!isPlaylist) {
      requestRef.current += 1;
      setCheck(null);
      setError('');
      return undefined;
    }
    const timer = setTimeout(() => load(() => api.assets.checkPlaylist(ids)), 400);
    return () => clearTimeout(timer);
  }, [isPlaylist, idsKey]);

  const isBusy = Boolean(check?.items.some((i) => i.status === 'queued' || i.status === 'processing'));
  useEffect(() => {
    if (!isPlaylist || !isBusy) return undefined;
    const timer = setTimeout(() => load(() => api.assets.checkPlaylist(ids)), POLL_MS);
    return () => clearTimeout(timer);
  }, [check, isBusy, isPlaylist, idsKey]);

  const prepare = async () => {
    setIsPreparing(true);
    await load(() => api.assets.preparePlaylist(ids));
    setIsPreparing(false);
  };

  const problems = check?.items.filter((i) => i.status !== 'ready') || [];
  const fixable = problems.filter((i) => i.status === 'needs' || i.status === 'failed');

  return (
    <div className="mb-4 space-y-3">
      <div>
        <p className="mb-2 text-xs font-semibold text-slate-400">Cara Putar</p>
        <div role="radiogroup" aria-label="Cara putar video" className="grid grid-cols-3 gap-2">
          {videoPlayModes.map((option) => (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={mode === option.value}
              onClick={() => onModeChange(option.value)}
              className={cx(
                'rounded-xl border px-2 py-2.5 text-[11px] font-bold transition',
                mode === option.value
                  ? 'border-cyan-400 bg-cyan-500/10 text-cyan-200'
                  : 'border-slate-700 bg-slate-900 text-slate-300 hover:border-slate-500'
              )}
            >
              {option.label}
            </button>
          ))}
        </div>
        <p className="mt-2 text-[11px] text-slate-400">
          {videoPlayModes.find((option) => option.value === mode)?.hint}
          {mode !== 'single' && ids.length < 2 ? ' Pilih minimal 2 video.' : ''}
        </p>
      </div>

      {isPlaylist && error && (
        <p className="rounded-xl border border-red-500/30 bg-red-500/10 px-3 py-2 text-[11px] text-red-300">
          Gagal memeriksa format video: {error}
        </p>
      )}

      {isPlaylist && !error && !check && (
        <p className="flex items-center gap-2 rounded-xl bg-slate-900 px-3 py-2 text-[11px] text-slate-400">
          <Loader2 className="h-3.5 w-3.5 animate-spin" /> Memeriksa format video...
        </p>
      )}

      {isPlaylist && check && problems.length === 0 && (
        <p className="flex items-center gap-2 rounded-xl border border-emerald-500/20 bg-emerald-500/10 px-3 py-2 text-[11px] text-emerald-300">
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0" /> Semua video siap diputar bergantian ({check.target}).
        </p>
      )}

      {isPlaylist && problems.length > 0 && (
        <div className="space-y-2 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3">
          <p className="flex items-start gap-2 text-[11px] font-semibold text-amber-200">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>{problems.length} dari {check.items.length} video belum siap dan akan dilewati saat live. Format playlist: {check.target}.</span>
          </p>
          <ul className="space-y-1.5">
            {problems.map((item) => (
              <li key={item.id} className="rounded-lg bg-slate-950/60 px-3 py-2 text-[11px]">
                <p className="truncate font-bold text-slate-200">{item.name}</p>
                <p className="mt-0.5 break-words text-slate-400">{statusText(item)}{item.format ? ` (${item.format})` : ''}</p>
              </li>
            ))}
          </ul>
          {fixable.length > 0 && (
            <button
              type="button"
              onClick={prepare}
              disabled={isPreparing}
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-amber-400 px-3 py-2.5 text-xs font-bold text-slate-950 transition hover:bg-amber-300 disabled:opacity-60"
            >
              {isPreparing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Wand2 className="h-4 w-4" />}
              Samakan format {fixable.length} video
            </button>
          )}
          <p className="text-[10px] leading-relaxed text-slate-400">
            Video asli tidak diubah. Salinannya memakai ruang disk server dan dibuat di latar belakang, jadi halaman ini boleh ditutup.
          </p>
        </div>
      )}
    </div>
  );
}
