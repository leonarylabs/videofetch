const MAX_HTML_BYTES = 2 * 1024 * 1024;
const VIDEO_TYPES = new Set(['video/mp4','video/webm','video/ogg','video/quicktime','video/x-m4v']);
const VIDEO_EXT = /\.(mp4|webm|mov|m4v|ogv|ogg)(?:$|[?#])/i;

function isPrivateIPv4(host) {
  const parts = host.split('.');
  if (parts.length !== 4 || parts.some(p => !/^\d+$/.test(p) || Number(p) > 255)) return false;
  const [a,b] = parts.map(Number);
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224;
}
function validateUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('URL tidak valid.'); }
  if (!['http:','https:'].includes(url.protocol)) throw new Error('Hanya URL HTTP/HTTPS yang didukung.');
  if (url.username || url.password) throw new Error('URL dengan username atau password tidak didukung.');
  if (url.port && !['80','443'].includes(url.port)) throw new Error('Port URL tersebut tidak didukung.');
  const host = url.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') ||
      host === '::1' || host.startsWith('[') || isPrivateIPv4(host)) {
    throw new Error('Alamat lokal atau jaringan privat tidak diizinkan.');
  }
  return url;
}
function decodeEntities(s) {
  return s.replace(/&amp;/gi,'&').replace(/&quot;/gi,'"').replace(/&#39;|&apos;/gi,"'").replace(/&lt;/gi,'<').replace(/&gt;/gi,'>');
}
function attrs(tag) {
  const out = {};
  const re = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;
  let m;
  while ((m = re.exec(tag))) out[m[1].toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
  return out;
}
export function extractCandidates(html, pageUrl) {
  const found = new Map();
  const add = (raw, label) => {
    if (!raw || /^(blob:|data:|javascript:)/i.test(raw)) return;
    try {
      const u = new URL(decodeEntities(raw.trim()), pageUrl);
      if (!['http:','https:'].includes(u.protocol)) return;
      if (!VIDEO_EXT.test(u.href)) return;
      found.set(u.href, { url: u.href, label: label || u.pathname.split('/').pop() || 'Video', type: 'File video' });
    } catch {}
  };
  const tags = html.match(/<(?:video|source|meta|og:video|iframe)\b[^>]*>/gi) || [];
  for (const tag of tags) {
    const a = attrs(tag);
    const name = (a.property || a.name || '').toLowerCase();
    if (a.src) add(a.src, a.title || a.alt);
    if (a.href) add(a.href, a.title);
    if (a.content && (name.startsWith('og:video') || name.startsWith('twitter:player:stream'))) add(a.content, 'Video dari metadata halaman');
    if (a.srcset) for (const entry of a.srcset.split(',')) add(entry.trim().split(/\s+/)[0], 'Video');
  }
  // Beberapa situs menyertakan URL file langsung di metadata atau JSON halaman.
  const matches = html.match(/https?:\\?\/\\?\/[^\s"'<>\\]+?\.(?:mp4|webm|mov|m4v|ogv|ogg)(?:\?[^\s"'<>\\]*)?/gi) || [];
  for (const m of matches) add(m.replace(/\\\//g,'/'), 'Video tersemat');
  return [...found.values()].slice(0, 12);
}
async function readLimited(response) {
  const length = Number(response.headers.get('content-length') || 0);
  if (length > MAX_HTML_BYTES) throw new Error('Halaman terlalu besar untuk diperiksa (maksimum 2 MB).');
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks = []; let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_HTML_BYTES) { await reader.cancel(); throw new Error('Halaman terlalu besar untuk diperiksa (maksimum 2 MB).'); }
    chunks.push(value);
  }
  const all = new Uint8Array(total); let offset = 0;
  for (const chunk of chunks) { all.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(all);
}
export async function onRequestGet({ request }) {
  const requestUrl = new URL(request.url);
  const raw = requestUrl.searchParams.get('url');
  if (!raw) return Response.json({ error: 'Parameter URL belum diisi.' }, { status: 400 });
  let target;
  try { target = validateUrl(raw); } catch (e) { return Response.json({ error: e.message }, { status: 400 }); }
  try {
    const upstream = await fetch(target.href, {
      redirect: 'manual',
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; VideoFetch/1.0)', 'Accept': 'text/html,application/xhtml+xml' }
    });
    if ([301,302,303,307,308].includes(upstream.status)) {
      const location = upstream.headers.get('location');
      if (!location) return Response.json({ error: 'Situs mengalihkan halaman tanpa alamat tujuan.' }, { status: 502 });
      const redirected = validateUrl(new URL(location, target).href);
      const second = await fetch(redirected.href, { redirect: 'manual', headers: { 'User-Agent': 'Mozilla/5.0 (compatible; VideoFetch/1.0)', 'Accept': 'text/html,application/xhtml+xml' } });
      if (!second.ok) return Response.json({ error: `Situs sumber merespons ${second.status}.` }, { status: 502 });
      const type = (second.headers.get('content-type') || '').toLowerCase();
      if (!type.includes('text/html') && !type.includes('application/xhtml')) return Response.json({ error: 'URL tujuan bukan halaman HTML yang bisa diperiksa.' }, { status: 415 });
      const html = await readLimited(second);
      const videos = extractCandidates(html, redirected.href);
      return Response.json({ videos, message: videos.length ? '' : 'Halaman terbuka, tetapi tidak ditemukan URL file video biasa. Video yang dimuat lewat JavaScript atau dilindungi situs mungkin tidak terdeteksi.' }, { headers: { 'Cache-Control': 'no-store' } });
    }
    if (!upstream.ok) return Response.json({ error: `Situs sumber merespons ${upstream.status}.` }, { status: 502 });
    const type = (upstream.headers.get('content-type') || '').toLowerCase();
    if (!type.includes('text/html') && !type.includes('application/xhtml')) return Response.json({ error: 'URL tersebut bukan halaman HTML. Jika itu tautan file video langsung, tempelkan URL file-nya.' }, { status: 415 });
    const html = await readLimited(upstream);
    const videos = extractCandidates(html, target.href);
    return Response.json({ videos, message: videos.length ? '' : 'Tidak ditemukan URL file video biasa pada HTML halaman. Video yang dimuat lewat JavaScript atau dilindungi situs mungkin tidak terdeteksi.' }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (e) {
    return Response.json({ error: e.message || 'Tidak bisa memeriksa situs tersebut.' }, { status: 502 });
  }
}
