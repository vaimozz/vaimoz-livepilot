import { useEffect, useState } from 'react';
import { Share2, Plus, Trash2, CheckCircle2, ShieldCheck, Loader2, Star, ExternalLink } from 'lucide-react';
import { Button } from '@/components/ui/button.jsx';
import { Card, CardContent } from '@/components/ui/card.jsx';
import { cx } from '@/lib/cn.js';
import { api } from '@/lib/api.js';

export function FacebookSettings({ onMessage }) {
  const [pages, setPages] = useState([]);
  const [loading, setLoading] = useState(true);
  const [showAddForm, setShowAddForm] = useState(false);

  // Form states
  const [pageId, setPageId] = useState('');
  const [pageAccessToken, setPageAccessToken] = useState('');
  const [isTesting, setIsTesting] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [testResult, setTestResult] = useState(null);
  const [formError, setFormError] = useState('');

  const loadPages = async () => {
    setLoading(true);
    try {
      const res = await api.facebook.pages();
      setPages(res.pages || []);
    } catch (e) {
      onMessage?.(`❌ Gagal memuat Halaman Facebook: ${e.message}`);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadPages();
  }, []);

  const handleTestToken = async () => {
    if (!pageId.trim() || !pageAccessToken.trim()) {
      setFormError('Page ID dan Page Access Token wajib diisi.');
      return;
    }
    setFormError('');
    setIsTesting(true);
    setTestResult(null);

    try {
      const res = await api.facebook.testToken(pageId.trim(), pageAccessToken.trim());
      setTestResult(res.page);
      onMessage?.(`✅ Token valid! Terhubung ke "${res.page.name}".`);
    } catch (e) {
      setFormError(e.message || 'Token tidak valid atau tidak memiliki izin Live Video.');
      onMessage?.(`❌ ${e.message}`);
    } finally {
      setIsTesting(false);
    }
  };

  const handleSavePage = async () => {
    if (!pageId.trim() || !pageAccessToken.trim()) {
      setFormError('Page ID dan Page Access Token wajib diisi.');
      return;
    }
    setFormError('');
    setIsSaving(true);

    try {
      const res = await api.facebook.addPage(pageId.trim(), pageAccessToken.trim());
      onMessage?.(`✅ ${res.message}`);
      setPageId('');
      setPageAccessToken('');
      setTestResult(null);
      setShowAddForm(false);
      loadPages();
    } catch (e) {
      setFormError(e.message || 'Gagal menyimpan Halaman Facebook.');
      onMessage?.(`❌ ${e.message}`);
    } finally {
      setIsSaving(false);
    }
  };

  const handleDeletePage = async (id, name) => {
    if (!window.confirm(`Hapus koneksi Halaman Facebook "${name}"?`)) return;
    try {
      await api.facebook.deletePage(id);
      onMessage?.(`✅ Halaman "${name}" berhasil dihapus.`);
      loadPages();
    } catch (e) {
      onMessage?.(`❌ Gagal menghapus: ${e.message}`);
    }
  };

  const handleSetDefault = async (id, name) => {
    try {
      await api.facebook.setDefaultPage(id);
      onMessage?.(`⭐ Halaman "${name}" dijadikan default.`);
      loadPages();
    } catch (e) {
      onMessage?.(`❌ Gagal: ${e.message}`);
    }
  };

  return (
    <Card className="rounded-3xl border-slate-800 bg-slate-900/70 shadow-xl">
      <CardContent className="p-6">
        {/* Header */}
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 mb-6">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-2xl bg-blue-600/10 ring-1 ring-blue-500/30">
              <Share2 className="h-5 w-5 text-blue-400" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h3 className="text-lg font-bold text-white">Facebook Live (Graph API)</h3>
                <span className="rounded-full bg-blue-500/20 px-2.5 py-0.5 text-[10px] font-semibold text-blue-400 border border-blue-500/30">
                  Resmi Meta
                </span>
              </div>
              <p className="text-sm text-slate-400">Kelola Halaman Facebook untuk siaran langsung otomatis</p>
            </div>
          </div>
          <Button
            onClick={() => setShowAddForm(!showAddForm)}
            className="gap-2 bg-blue-600 hover:bg-blue-700 text-white shadow-lg shadow-blue-600/20"
          >
            <Plus className="h-4 w-4" />
            {showAddForm ? 'Tutup Form' : 'Sambungkan Halaman'}
          </Button>
        </div>

        {/* Add Form */}
        {showAddForm && (
          <div className="mb-6 rounded-2xl border border-blue-500/20 bg-slate-950/80 p-5 space-y-4">
            <h4 className="text-sm font-semibold text-blue-300 flex items-center gap-2">
              <ShieldCheck className="h-4 w-4" /> Sambungkan Halaman Facebook
            </h4>

            {formError && (
              <div className="rounded-xl bg-red-500/10 border border-red-500/20 p-3 text-xs text-red-400">
                {formError}
              </div>
            )}

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-semibold text-slate-400 mb-1.5">
                  Facebook Page ID
                </label>
                <input
                  type="text"
                  placeholder="Contoh: 104928374619283"
                  value={pageId}
                  onChange={(e) => setPageId(e.target.value)}
                  className="w-full px-4 py-2.5 border border-slate-800 rounded-xl bg-slate-900 text-slate-200 text-sm focus:border-blue-500 focus:outline-none placeholder:text-slate-600"
                />
                <p className="mt-1 text-[11px] text-slate-500">
                  Dapat dilihat di tab "About" pada Halaman Facebook Anda.
                </p>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-400 mb-1.5">
                  Page Access Token (Permanen)
                </label>
                <input
                  type="password"
                  placeholder="EAA..."
                  value={pageAccessToken}
                  onChange={(e) => setPageAccessToken(e.target.value)}
                  className="w-full px-4 py-2.5 border border-slate-800 rounded-xl bg-slate-900 text-slate-200 text-sm focus:border-blue-500 focus:outline-none placeholder:text-slate-600"
                />
                <p className="mt-1 text-[11px] text-slate-500">
                  Token dengan izin: <code>pages_manage_posts</code> &amp; <code>live_video</code>.
                </p>
              </div>
            </div>

            {testResult && (
              <div className="flex items-center gap-3 rounded-xl bg-emerald-500/10 border border-emerald-500/30 p-3 text-emerald-300 text-xs">
                {testResult.avatar ? (
                  <img src={testResult.avatar} alt={testResult.name} className="h-8 w-8 rounded-full object-cover" />
                ) : (
                  <div className="h-8 w-8 rounded-full bg-blue-600 flex items-center justify-center font-bold text-white">FB</div>
                )}
                <div>
                  <p className="font-bold">{testResult.name}</p>
                  <p className="text-[11px] text-emerald-400/80">Page ID: {testResult.id} • Siap untuk siaran langsung</p>
                </div>
              </div>
            )}

            <div className="flex justify-end gap-2 pt-2 border-t border-slate-850">
              <Button
                onClick={handleTestToken}
                disabled={isTesting || !pageId || !pageAccessToken}
                className="gap-2 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700"
              >
                {isTesting ? <Loader2 className="h-4 w-4 animate-spin" /> : <ShieldCheck className="h-4 w-4" />}
                Uji Token
              </Button>
              <Button
                onClick={handleSavePage}
                disabled={isSaving || !pageId || !pageAccessToken}
                className="gap-2 bg-blue-600 hover:bg-blue-700 text-white"
              >
                {isSaving ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
                Simpan &amp; Hubungkan
              </Button>
            </div>
          </div>
        )}

        {/* List of Connected Pages */}
        {loading ? (
          <div className="py-8 text-center text-slate-500 text-sm flex items-center justify-center gap-2">
            <Loader2 className="h-4 w-4 animate-spin" /> Memuat Halaman Facebook...
          </div>
        ) : pages.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-slate-800 p-8 text-center">
            <Share2 className="mx-auto h-8 w-8 text-slate-600 mb-2" />
            <p className="text-sm font-semibold text-slate-300">Belum ada Halaman Facebook yang tersambung</p>
            <p className="mt-1 text-xs text-slate-500 max-w-md mx-auto">
              Sambungkan Halaman Facebook Anda untuk memulai siaran langsung otomatis tanpa perlu copy-paste stream key secara manual.
            </p>
          </div>
        ) : (
          <div className="divide-y divide-slate-800/60 rounded-2xl border border-slate-800 bg-slate-950/40 overflow-hidden">
            {pages.map((p) => (
              <div key={p.id} className="flex flex-col sm:flex-row sm:items-center justify-between p-4 gap-3 hover:bg-slate-900/50 transition">
                <div className="flex items-center gap-3">
                  {p.avatar ? (
                    <img src={p.avatar} alt={p.name} className="h-10 w-10 rounded-full object-cover ring-2 ring-blue-500/30" />
                  ) : (
                    <div className="h-10 w-10 rounded-full bg-blue-600 flex items-center justify-center font-bold text-white shadow">
                      FB
                    </div>
                  )}
                  <div>
                    <div className="flex items-center gap-2">
                      <h4 className="text-sm font-bold text-white">{p.name}</h4>
                      {p.is_default && (
                        <span className="rounded-full bg-amber-500/20 px-2 py-0.5 text-[10px] font-semibold text-amber-400 border border-amber-500/30 flex items-center gap-1">
                          <Star className="h-2.5 w-2.5 fill-amber-400" /> Default
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-slate-500 font-mono">Page ID: {p.page_id}</p>
                  </div>
                </div>

                <div className="flex items-center gap-2 self-end sm:self-auto">
                  {!p.is_default && (
                    <Button
                      onClick={() => handleSetDefault(p.id, p.name)}
                      className="text-xs bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 px-3 py-1.5 h-auto"
                    >
                      Jadikan Default
                    </Button>
                  )}
                  <Button
                    onClick={() => handleDeletePage(p.id, p.name)}
                    className="bg-red-500/10 hover:bg-red-500/20 text-red-400 border border-red-500/20 p-2 h-auto"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}

        <div className="mt-4 flex items-center justify-between text-xs text-slate-500 border-t border-slate-800/80 pt-3">
          <span>💡 Anda juga bisa streaming ke Facebook manual via menu <strong>Kampanye &rarr; Manual RTMP</strong> atau <strong>Simulcast</strong>.</span>
          <a
            href="https://developers.facebook.com/tools/explorer/"
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center gap-1 text-blue-400 hover:text-blue-300 hover:underline"
          >
            Graph API Explorer <ExternalLink className="h-3 w-3" />
          </a>
        </div>
      </CardContent>
    </Card>
  );
}
