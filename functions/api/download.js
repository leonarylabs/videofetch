function isPrivateIPv4(host) {
  const p = host.split('.');
  if (p.length !== 4 || p.some(x => !/^\d+$/.test(x) || Number(x) > 255)) return false;
  const [a,b] = p.map(Number);
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224;
}
function checkedUrl(value) {
  const u = new URL(value);
  if (!['http:','https:'].includes(u.protocol) || u.username || u.password) throw new Error('URL tidak diizinkan.');
  if (u.port && !['80','443'].includes(u.port)) throw new Error('Port tidak didukung.');
  const h = u.hostname.toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.startsWith('[') || isPrivateIPv4(h)) throw new Error('Alamat lokal/private tidak diizinkan.');
  return u;
}
function safeFilename(pathname) {
  let name = pathname.split('/').pop() || 'video';
  try { name = decodeURIComponent(name); } catch {}
  name = name.replace(/[\\"\r\n]/g, '_').replace(/[^\p{L}\p{N}._ -]/gu, '_').slice(0,100);
  return name || 'video';
}
export async function onRequestGet({ request }) {
  const reqUrl = new URL(request.url);
  const raw = reqUrl.searchParams.get('url');
  if (!raw) return new Response('URL belum diisi.', { status: 400 });
  let target;
  try { target = checkedUrl(raw); } catch (e) { return new Response(e.message, { status: 400 }); }
  try {
    let upstream;
    for (let i = 0; i < 4; i++) {
      const headers = { 'User-Agent': 'Mozilla/5.0 (compatible; VideoFetch/1.0)', 'Accept': 'video/*,application/octet-stream;q=0.8,*/*;q=0.1' };
      const range = request.headers.get('range');
      if (range) headers.Range = range;
      upstream = await fetch(target.href, { redirect: 'manual', headers });
      if (![301,302,303,307,308].includes(upstream.status)) break;
      const location = upstream.headers.get('location');
      if (!location || i === 3) return new Response('Pengalihan sumber terlalu banyak atau tidak valid.', { status: 502 });
      target = checkedUrl(new URL(location, target).href);
    }
    if (!upstream || (!upstream.ok && upstream.status !== 206)) return new Response(`Situs sumber merespons ${upstream?.status || 'error'}.`, { status: 502 });
    const contentType = (upstream.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!(contentType.startsWith('video/') || contentType === 'application/octet-stream')) return new Response('Sumber tidak mengirim file video biasa. Streaming playlist dan halaman web tidak didukung.', { status: 415 });
    const headers = new Headers({
      'Content-Type': contentType || 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${safeFilename(target.pathname)}"; filename*=UTF-8''${encodeURIComponent(safeFilename(target.pathname))}`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    });
    for (const key of ['content-length','content-range','accept-ranges']) {
      const value = upstream.headers.get(key);
      if (value) headers.set(key, value);
    }
    return new Response(upstream.body, { status: upstream.status, headers });
  } catch {
    return new Response('Gagal mengambil file dari situs sumber. Situs mungkin menolak akses langsung.', { status: 502 });
  }
}
