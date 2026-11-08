/**
 * Facebook Live Service
 * 
 * Mengelola lifecycle Facebook Live Video via Meta Graph API:
 * - Validasi Page Access Token & Informasi Page
 * - Otomatis buat siaran langsung (create live_video)
 * - Dapatkan RTMPS secure_stream_url dinamis
 * - Otomatis akhiri siaran (end_live_video)
 */

import { db, logEvent } from '../db/database.js';

const FB_GRAPH_VERSION = 'v19.0';
const FB_GRAPH_BASE = `https://graph.facebook.com/${FB_GRAPH_VERSION}`;

/**
 * Validasi token Page dan ambil detail Page Facebook
 */
export async function validateFacebookPageToken(pageId, pageAccessToken) {
  const url = `${FB_GRAPH_BASE}/${encodeURIComponent(pageId)}?fields=id,name,picture.type(large)&access_token=${encodeURIComponent(pageAccessToken)}`;
  
  const response = await fetch(url);
  const data = await response.json();

  if (!response.ok || data.error) {
    const errorMsg = data.error?.message || `Facebook API error HTTP ${response.status}`;
    logEvent('ERROR', 'Facebook Live', `Gagal validasi Page #${pageId}: ${errorMsg}`);
    throw new Error(errorMsg);
  }

  return {
    id: data.id,
    name: data.name,
    avatar: data.picture?.data?.url || null,
  };
}

/**
 * Buat Live Video baru di Facebook Page
 * @returns {Promise<{ liveVideoId: string, secureStreamUrl: string, streamUrl: string, permalinkUrl: string }>}
 */
export async function createFacebookLiveVideo({ pageId, pageAccessToken, title = '', description = '' }) {
  const url = `${FB_GRAPH_BASE}/${encodeURIComponent(pageId)}/live_videos`;

  const payload = {
    title: String(title).slice(0, 255),
    description: String(description).slice(0, 5000),
    status: 'LIVE_NOW',
    access_token: pageAccessToken,
  };

  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  const data = await response.json();

  if (!response.ok || data.error) {
    const errorMsg = data.error?.message || `Gagal membuat live video di Facebook (HTTP ${response.status})`;
    logEvent('ERROR', 'Facebook Live', `Gagal create live video: ${errorMsg}`);
    throw new Error(errorMsg);
  }

  logEvent('INFO', 'Facebook Live', `Siaran live Facebook dibuat (ID: ${data.id}) untuk Page #${pageId}`);

  return {
    liveVideoId: data.id,
    secureStreamUrl: data.secure_stream_url, // Mengandung rtmps://... + stream_key
    streamUrl: data.stream_url,
    permalinkUrl: data.permalink_url ? `https://www.facebook.com${data.permalink_url}` : null,
  };
}

/**
 * Akhiri siaran Live Video di Facebook
 */
export async function endFacebookLiveVideo(liveVideoId, pageAccessToken) {
  if (!liveVideoId) return false;

  const url = `${FB_GRAPH_BASE}/${encodeURIComponent(liveVideoId)}`;

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        end_live_video: true,
        access_token: pageAccessToken,
      }),
    });

    const data = await response.json();
    if (!response.ok || data.error) {
      logEvent('WARN', 'Facebook Live', `Gagal mengakhiri live video #${liveVideoId}: ${data.error?.message}`);
      return false;
    }

    logEvent('INFO', 'Facebook Live', `Siaran live Facebook #${liveVideoId} berhasil diakhiri.`);
    return true;
  } catch (err) {
    logEvent('ERROR', 'Facebook Live', `Error koneksi saat mengakhiri live Facebook: ${err.message}`);
    return false;
  }
}

/**
 * Ambil statistik live Facebook (viewers & status)
 */
export async function getFacebookLiveStats(liveVideoId, pageAccessToken) {
  if (!liveVideoId || !pageAccessToken) return null;

  const url = `${FB_GRAPH_BASE}/${encodeURIComponent(liveVideoId)}?fields=live_views,status&access_token=${encodeURIComponent(pageAccessToken)}`;

  try {
    const response = await fetch(url);
    const data = await response.json();
    if (!response.ok || data.error) return null;

    return {
      liveViews: data.live_views || 0,
      status: data.status || 'UNKNOWN',
    };
  } catch {
    return null;
  }
}
