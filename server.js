// Adres Bulucu sunucusu. Bağımlılık yok: yalnızca Node (18+).
// Görevi: public/ klasörünü sunmak ve API anahtarlarını tarayıcıdan gizleyerek
// apiturkiye.com, Yandex Geocoder ve (isteğe bağlı) Google Places isteklerini iletmek.
// Site herkese açık olduğu için IP başına hız sınırı ve servis başına günlük tavan uygular.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');

// --- .env (yerelde); yayında ortam değişkenleri kullanılır ---
const envFile = path.join(__dirname, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*)$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].trim();
  }
}
const PORT = +process.env.PORT || 3900;
// Panelden yapıştırırken karışabilen boşluk ve tırnakları temizle
const key = name => (process.env[name] || '').trim().replace(/^["']|["']$/g, '').trim();
const KEYS = { apt: key('APITURKIYE_KEY'), yandex: key('YANDEX_GEOCODER_KEY'), google: key('GOOGLE_PLACES_KEY') };
// Günlük tavanlar sağlayıcı limitinin biraz altında tutulur (Yandex limiti aşılırsa erişimi kalıcı kapatıyor).
const DAILY = { apt: +process.env.APT_DAILY_MAX || 950, yandex: +process.env.YANDEX_DAILY_MAX || 900, google: +process.env.GOOGLE_DAILY_MAX || 160, // ayda 5.000 ücretsiz Text Search Pro
  gsuggest: +process.env.GOOGLE_SUGGEST_DAILY_MAX || 320, gdetails: +process.env.GOOGLE_DETAILS_DAILY_MAX || 320 }; // ayda 10.000'er ücretsiz (öneri / adres ayrıntısı)
const PER_IP_PER_MIN = +process.env.RATE_PER_MIN || 80;
const ROOT = path.join(__dirname, 'public');

// --- günlük sayaçlar (yeniden başlatmada korunması için dosyaya yazılır) ---
const usageFile = path.join(process.env.DATA_DIR || path.join(__dirname, 'data'), 'usage.json');
let usage = { day: '', n: {} };
try { usage = JSON.parse(fs.readFileSync(usageFile, 'utf8')); } catch { }
function spend(svc) {
  const day = new Date().toISOString().slice(0, 10); // UTC günü
  if (usage.day !== day) usage = { day, n: {} };
  if ((usage.n[svc] || 0) >= DAILY[svc]) return false;
  usage.n[svc] = (usage.n[svc] || 0) + 1;
  try { fs.mkdirSync(path.dirname(usageFile), { recursive: true }); fs.writeFileSync(usageFile, JSON.stringify(usage)); } catch { }
  return true;
}

// --- IP başına hız sınırı ---
const hits = new Map();
function allowed(ip) {
  const now = Date.now(), h = hits.get(ip);
  if (!h || now - h.t > 60000) { hits.set(ip, { t: now, n: 1 }); return true; }
  return ++h.n <= PER_IP_PER_MIN;
}
setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (now - v.t > 60000) hits.delete(k); }, 60000).unref();

// --- önbellek ---
const cache = new Map();
function cacheGet(k) { const c = cache.get(k); if (c && c.exp > Date.now()) return c.body; cache.delete(k); return null; }
function cachePut(k, body, minutes) { if (cache.size > 5000) cache.clear(); cache.set(k, { exp: Date.now() + minutes * 60000, body }); }

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin' });
  res.end(body);
}
const err = (res, status, code, message) => send(res, status, JSON.stringify({ error: { code, message } }));

// Önbellek → günlük tavan → üst servis. Yalnızca 200 yanıtlar önbelleğe alınır.
async function upstream(res, svc, cacheKey, ttlMin, url, init) {
  const hit = cacheGet(cacheKey);
  if (hit) return send(res, 200, hit);
  if (!spend(svc)) return err(res, 429, 'daily_cap', 'Bu servis için günlük kullanım sınırına ulaşıldı. Yarın tekrar deneyin.');
  let r, body;
  try { r = await fetch(url, { ...init, signal: AbortSignal.timeout(15000) }); body = await r.text(); }
  catch { return err(res, 502, 'upstream_unreachable', 'Servise ulaşılamadı.'); }
  if (r.status === 200 && ttlMin > 0) cachePut(cacheKey, body, ttlMin); // ttl 0: saklanmaz (Google şartları)
  send(res, r.status, body);
}

// --- il/ilçe dizini: dosyada saklanır, yeniden başlatmada ve yayında kota harcanmaz ---
const indexFile = path.join(path.dirname(usageFile), 'district-index.json');
const INDEX_MAX_AGE = 7 * 864e5;
let distIndex = null, distBuilding = null, distRetryAfter = 0;
try { const j = JSON.parse(fs.readFileSync(indexFile, 'utf8')); if (Array.isArray(j.data) && j.data.length) distIndex = j; } catch { } // eski de olsa kullanılır
async function aptList(p) {
  for (let attempt = 0; attempt < 4; attempt++) {
    if (!spend('apt')) throw new Error('cap');
    const r = await fetch('https://api.apiturkiye.com/v1/' + p, { headers: { 'X-API-Key': KEYS.apt }, signal: AbortSignal.timeout(15000) });
    if (r.status === 429) { // hız sınırı: bildirilen süre kadar bekle (en çok 65 sn), sonra tekrar dene
      const wait = Math.min(65, +r.headers.get('retry-after') || 20);
      console.log(`apiturkiye 429 (${p}); ${wait} sn beklenip tekrar denenecek`);
      await new Promise(ok => setTimeout(ok, wait * 1000));
      continue;
    }
    if (!r.ok) throw new Error('apt ' + r.status + ' ' + p);
    return (await r.json()).data || [];
  }
  throw new Error('apt 429 (tekrar denemeler tükendi)');
}
async function buildDistrictIndex() {
  const provs = await aptList('provinces'), data = [];
  for (const pr of provs) { // sırayla: hız sınırına takılmamak için
    data.push({ p: pr.code, pn: pr.name, d: (await aptList(`provinces/${pr.code}/districts`)).map(d => ({ c: d.code, n: d.name })) });
  }
  const j = { t: Date.now(), data };
  try { fs.mkdirSync(path.dirname(indexFile), { recursive: true }); fs.writeFileSync(indexFile, JSON.stringify(j)); } catch { }
  console.log('İlçe dizini hazır:', data.length, 'il');
  return j;
}
// Dizin yoksa ya da eskiyse arka planda yenilenir; istekler beklemez ve yenisi gelene dek eskisi sunulur.
// Yalnızca hiç dizin yokken (ilk kurulum) null döner. Başarısız denemeden sonra 1 saat beklenir (kota korunur).
function getDistrictIndex() {
  const stale = !distIndex || !(Date.now() - distIndex.t < INDEX_MAX_AGE);
  if (stale && !distBuilding && KEYS.apt && Date.now() >= distRetryAfter) {
    distBuilding = buildDistrictIndex()
      .then(j => { distIndex = j; }, e => { distRetryAfter = Date.now() + 3600e3; console.error('İlçe dizini kurulamadı:', e.message); })
      .finally(() => { distBuilding = null; });
  }
  return distIndex;
}
setTimeout(getDistrictIndex, 3000).unref();
setInterval(getDistrictIndex, 6 * 3600e3).unref(); // sunucu uzun süre açık kalsa da yenilensin

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };

http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    if (req.method !== 'GET') return err(res, 405, 'method_not_allowed', 'Yalnızca GET.');

    if (p.startsWith('/api/')) {
      if (p === '/api/config') return send(res, 200, JSON.stringify({ apt: !!KEYS.apt, yandex: !!KEYS.yandex, google: !!KEYS.google }));
      const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress;
      if (!allowed(ip)) return err(res, 429, 'rate_limit_exceeded', 'Çok hızlı istek gönderildi, biraz bekleyin.');

      // İl + ilçe dizini (sorguda yalnızca ilçe geçince ilini bulmak için); haftada bir ~82 istek harcar
      if (p === '/api/apt-index') {
        if (!KEYS.apt) return err(res, 503, 'no_key', 'APITURKIYE_KEY tanımlı değil.');
        const idx = getDistrictIndex();
        return idx ? send(res, 200, JSON.stringify(idx)) : send(res, 202, JSON.stringify({ building: true }));
      }

      // apiturkiye.com: /api/apt/<yol>?<sorgu> -> https://api.apiturkiye.com/v1/<yol>?<sorgu>
      if (p.startsWith('/api/apt/')) {
        if (!KEYS.apt) return err(res, 503, 'no_key', 'APITURKIYE_KEY tanımlı değil.');
        const rest = p.slice(9);
        if (!/^[A-Za-z0-9_\-/]+$/.test(rest)) return err(res, 400, 'invalid_request', 'Geçersiz yol.');
        const url = 'https://api.apiturkiye.com/v1/' + rest + u.search;
        // Liste uçları nadiren değişir: 24 saat; aramalar: 10 dakika
        return upstream(res, 'apt', url, u.search ? 10 : 1440, url, { headers: { 'X-API-Key': KEYS.apt } });
      }

      const q = (u.searchParams.get('q') || '').trim();
      if (p === '/api/yandex/search' || p === '/api/google/search') {
        if (q.length < 3 || q.length > 200) return err(res, 400, 'invalid_query', 'Sorgu 3-200 karakter olmalı.');
      }
      if (p === '/api/yandex/search') {
        if (!KEYS.yandex) return err(res, 503, 'no_key', 'YANDEX_GEOCODER_KEY tanımlı değil.');
        const url = 'https://geocode-maps.yandex.ru/v1/?' + new URLSearchParams({ apikey: KEYS.yandex, geocode: q, lang: 'tr_TR', format: 'json', results: '10', bbox: '25.6,35.8~44.9,42.2', rspn: '1' });
        return upstream(res, 'yandex', 'y:' + q.toLowerCase(), 60, url, {});
      }
      if (p === '/api/google/search') {
        if (!KEYS.google) return err(res, 503, 'no_key', 'GOOGLE_PLACES_KEY tanımlı değil.');
        return upstream(res, 'google', 'g:', 0, 'https://places.googleapis.com/v1/places:searchText', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': KEYS.google, 'X-Goog-FieldMask': 'places.id,places.displayName,places.formattedAddress' },
          body: JSON.stringify({ textQuery: q, languageCode: 'tr', regionCode: 'TR', pageSize: 8 }),
        });
      }
      // Yazarken öneri (Places Autocomplete). lat/lon verilirse o bölgeye öncelik verilir.
      const token = u.searchParams.get('token') || '';
      const tokenOk = /^[A-Za-z0-9_-]{8,36}$/.test(token);
      if (p === '/api/google/suggest') {
        if (!KEYS.google) return err(res, 503, 'no_key', 'GOOGLE_PLACES_KEY tanımlı değil.');
        if (q.length < 3 || q.length > 200 || !tokenOk) return err(res, 400, 'invalid_query', 'Geçersiz sorgu.');
        const body = { input: q, includedRegionCodes: ['tr'], languageCode: 'tr', regionCode: 'TR', sessionToken: token };
        const lat = parseFloat(u.searchParams.get('lat')), lon = parseFloat(u.searchParams.get('lon'));
        if (lat >= 35 && lat <= 43 && lon >= 25 && lon <= 46) body.locationBias = { circle: { center: { latitude: lat, longitude: lon }, radius: 15000 } };
        return upstream(res, 'gsuggest', 'gs:', 0, 'https://places.googleapis.com/v1/places:autocomplete', {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': KEYS.google }, body: JSON.stringify(body),
        });
      }
      // Seçilen yerin adres parçaları. Yalnızca temel (Essentials) alanlar istenir; displayName daha pahalı sınıftadır.
      if (p === '/api/google/place') {
        if (!KEYS.google) return err(res, 503, 'no_key', 'GOOGLE_PLACES_KEY tanımlı değil.');
        const id = u.searchParams.get('id') || '';
        if (!/^[A-Za-z0-9_-]{10,400}$/.test(id) || (token && !tokenOk)) return err(res, 400, 'invalid_request', 'Geçersiz istek.');
        const qs = new URLSearchParams({ languageCode: 'tr', regionCode: 'TR', ...(token ? { sessionToken: token } : {}) });
        return upstream(res, 'gdetails', 'gd:', 0, `https://places.googleapis.com/v1/places/${id}?${qs}`, {
          headers: { 'X-Goog-Api-Key': KEYS.google, 'X-Goog-FieldMask': 'id,formattedAddress,addressComponents' },
        });
      }
      return err(res, 404, 'not_found', 'Bulunamadı.');
    }

    // statik dosyalar
    let rel; try { rel = decodeURIComponent(p === '/' ? '/index.html' : p); } catch { rel = ''; }
    const full = path.join(ROOT, rel);
    if (!rel || !full.startsWith(ROOT + path.sep) || !fs.existsSync(full) || !fs.statSync(full).isFile()) return send(res, 404, 'Bulunamadı', 'text/plain; charset=utf-8');
    send(res, 200, fs.readFileSync(full), MIME[path.extname(full).toLowerCase()] || 'application/octet-stream');
  } catch (e) {
    console.error(e);
    if (!res.headersSent) err(res, 500, 'server_error', 'Sunucu hatası.');
  }
}).listen(PORT, () => {
  console.log(`Adres Bulucu: http://localhost:${PORT}/`);
  for (const [k, v] of Object.entries(KEYS)) if (!v) console.log(`  not: ${k} anahtarı tanımlı değil, bu kaynak kapalı.`);
});
