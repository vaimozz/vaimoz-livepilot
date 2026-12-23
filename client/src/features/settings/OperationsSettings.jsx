import { useEffect, useState } from 'react';
import { Send, ShieldCheck } from 'lucide-react';
import { Button } from '@/components/ui/button.jsx';
import { Card, CardContent } from '@/components/ui/card.jsx';
import { cx } from '@/lib/cn.js';
import { api } from '@/lib/api.js';

const TIMEZONES = [
  ['Asia/Jakarta', 'WIB'],
  ['Asia/Makassar', 'WITA'],
  ['Asia/Jayapura', 'WIT'],
];

const FIELD = 'rounded-xl border border-slate-700 bg-slate-800 px-3 py-2 text-sm text-slate-200 focus:border-emerald-500 focus:outline-none';

function ToggleRow({ title, description, checked, disabled, onChange, children }) {
  return (
    <div className="rounded-2xl border border-slate-700 bg-slate-800/50 p-4">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <p className="text-sm font-semibold text-white">{title}</p>
          <p className="mt-1 text-xs text-slate-400">{description}</p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={checked}
          aria-label={title}
          disabled={disabled}
          onClick={() => onChange(!checked)}
          className={cx(
            'relative h-7 w-12 shrink-0 rounded-full transition disabled:cursor-not-allowed disabled:opacity-50',
            checked ? 'bg-emerald-500' : 'bg-slate-600'
          )}
        >
          <span className={cx('absolute left-1 top-1 h-5 w-5 rounded-full bg-white transition-transform', checked && 'translate-x-5')} />
        </button>
      </div>
      {children}
    </div>
  );
}

/** Pengaturan operasional 24/7. Setiap perubahan langsung disimpan. */
export function OperationsSettings({ telegramSaved, onMessage }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  const [isSending, setIsSending] = useState(false);

  const load = () => api.settings.getOperations().then(setData).catch((e) => setError(e.message));

  // Status bot berubah setelah token disimpan atau dihapus
  useEffect(() => { load(); }, [telegramSaved]);

  const controlOn = data?.operations.telegramControl;
  useEffect(() => {
    if (!controlOn) return undefined;
    const timer = setInterval(load, 10_000);
    return () => clearInterval(timer);
  }, [controlOn]);

  const save = async (changes) => {
    setIsSaving(true);
    setError('');
    try {
      setData(await api.settings.saveOperations(changes));
    } catch (e) {
      setError(e.message);
    } finally {
      setIsSaving(false);
    }
  };

  const sendReport = async () => {
    setIsSending(true);
    try {
      await api.settings.sendReport();
      onMessage?.('✅ Laporan dikirim ke Telegram.');
    } catch (e) {
      setError(e.message);
    } finally {
      setIsSending(false);
    }
  };

  const ops = data?.operations;
  const telegram = data?.telegram;

  return (
    <Card className="rounded-3xl border-slate-800 bg-slate-900/70 shadow-xl">
      <CardContent className="p-6">
        <div className="mb-6 flex items-center gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl bg-emerald-500/10 ring-1 ring-emerald-500/20">
            <ShieldCheck className="h-5 w-5 text-emerald-400" />
          </div>
          <div>
            <h3 className="text-lg font-bold text-white">Operasional 24/7</h3>
            <p className="text-sm text-slate-400">Jaga live tetap jalan dan pantau dari HP</p>
          </div>
        </div>

        {error && <p role="alert" className="mb-4 rounded-xl border border-red-500/20 bg-red-500/10 p-3 text-sm text-red-400">{error}</p>}
        {!ops && !error && <p className="text-sm text-slate-400">Memuat...</p>}

        {ops && (
          <div className="space-y-3">
            <ToggleRow
              title="Lanjutkan live otomatis"
              description="Setelah server restart atau update, live yang terputus dimulai lagi dengan sisa durasinya."
              checked={ops.autoResume}
              disabled={isSaving}
              onChange={(autoResume) => save({ autoResume })}
            />

            <ToggleRow
              title="Penjaga live"
              description="Menyambungkan ulang live yang macet, dan memberi peringatan bila live tersendat atau server hampir penuh."
              checked={ops.watchdog}
              disabled={isSaving}
              onChange={(watchdog) => save({ watchdog })}
            >
              {ops.watchdog && (
                <label className="mt-3 flex flex-wrap items-center gap-2 text-xs text-slate-300">
                  Peringatkan saat disk terpakai
                  <select className={FIELD} value={ops.diskAlertPercent} disabled={isSaving} onChange={(e) => save({ diskAlertPercent: Number(e.target.value) })}>
                    {[...new Set([70, 80, 85, 90, 95, ops.diskAlertPercent])].sort((a, b) => a - b).map((n) => <option key={n} value={n}>{n}%</option>)}
                  </select>
                </label>
              )}
            </ToggleRow>

            <ToggleRow
              title="Kontrol lewat Telegram"
              description="Mulai, hentikan, dan cek live dengan mengirim /bantuan ke bot. Bila Chat ID berupa grup, semua anggota grup bisa mengontrol live."
              checked={ops.telegramControl}
              disabled={isSaving || (!telegram.configured && !ops.telegramControl)}
              onChange={(telegramControl) => save({ telegramControl })}
            >
              {!telegram.configured && <p className="mt-3 text-xs text-amber-400">Isi Bot Token dan Chat ID Telegram di atas dulu.</p>}
              {telegram.configured && ops.telegramControl && (
                <p className={cx('mt-3 text-xs', telegram.error ? 'text-red-400' : 'text-emerald-400')}>
                  {telegram.error || 'Bot siap menerima perintah.'}
                </p>
              )}
            </ToggleRow>

            <ToggleRow
              title="Laporan harian"
              description="Ringkasan 24 jam terakhir ke Telegram: lama tayang, error, puncak penonton, dan jadwal berikutnya."
              checked={ops.dailyReport}
              disabled={isSaving || (!telegram.configured && !ops.dailyReport)}
              onChange={(dailyReport) => save({ dailyReport })}
            >
              {telegram.configured && (
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <input
                    type="time"
                    aria-label="Jam laporan"
                    className={FIELD}
                    defaultValue={ops.reportTime}
                    onBlur={(e) => e.target.value && e.target.value !== ops.reportTime && save({ reportTime: e.target.value })}
                  />
                  <select aria-label="Zona waktu" className={FIELD} value={ops.timezone} disabled={isSaving} onChange={(e) => save({ timezone: e.target.value })}>
                    {!TIMEZONES.some(([id]) => id === ops.timezone) && <option value={ops.timezone}>{ops.timezone}</option>}
                    {TIMEZONES.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
                  </select>
                  <Button onClick={sendReport} disabled={isSending} className="gap-2 bg-slate-800 text-white hover:bg-slate-700" variant="outline">
                    <Send className="h-4 w-4" />
                    {isSending ? 'Mengirim...' : 'Kirim sekarang'}
                  </Button>
                </div>
              )}
            </ToggleRow>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
