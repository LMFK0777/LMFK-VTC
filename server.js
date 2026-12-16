// VTC LMFK : serveur web (Node.js 22+, aucune dépendance).
import { createServer } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join, extname, basename } from 'node:path';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { db, all, one, run, tx, settings, setSetting, DATA_DIR } from './src/db.js';
import * as pub from './src/views/public.js';
import * as staff from './src/views/staff.js';
import { quote } from './src/pricing.js';
import { autocomplete, resolveTrip, mapsConfigured } from './src/maps.js';
import * as bk from './src/bookings.js';
import * as auth from './src/auth.js';
import { subscribe, push, flushEmails, queueEmail } from './src/notify.js';
import { backup, purge } from './src/maintenance.js';

const PUBLIC = fileURLToPath(new URL('./public/', import.meta.url));
const TYPES = { '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff': 'font/woff', '.jpg': 'image/jpeg', '.webp': 'image/webp' };
const PROD = () => (process.env.BASE_URL || '').startsWith('https://');

const CSP = "default-src 'self'; script-src 'self' https://maps.googleapis.com https://www.googletagmanager.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; img-src 'self' data: https://*.googleapis.com https://*.gstatic.com https://*.google.com https://*.google-analytics.com; font-src 'self' https://fonts.gstatic.com; connect-src 'self' https://*.googleapis.com https://*.google-analytics.com https://*.analytics.google.com; worker-src blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";

function send(req, res, status, body, type = 'text/html; charset=utf-8', headers = {}) {
  const h = { 'Content-Type': type, 'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin', 'X-Frame-Options': 'DENY', 'Permissions-Policy': 'geolocation=(self), camera=(), microphone=()', 'Cache-Control': 'no-store', ...(PROD() && { 'Strict-Transport-Security': 'max-age=31536000' }), ...headers };
  if (/text|javascript|json|xml|svg/.test(type) && body.length > 1000 && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) { body = gzipSync(body); h['Content-Encoding'] = 'gzip'; h.Vary = 'Accept-Encoding'; }
  res.writeHead(status, h);
  res.end(req.method === 'HEAD' ? undefined : body);
}
const json = (req, res, status, data) => send(req, res, status, JSON.stringify(data), 'application/json; charset=utf-8');
const redirect = (res, to, headers = {}) => { res.writeHead(303, { Location: to, 'Cache-Control': 'no-store', ...headers }); res.end(); };
const back = (res, path, key, msg) => redirect(res, `${path}${path.includes('?') ? '&' : '?'}${key}=${encodeURIComponent(msg)}`);

async function readBody(req, max = 32e3) {
  const chunks = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > max) throw new bk.UserError('Envoi trop volumineux.', 413); chunks.push(c); }
  return Buffer.concat(chunks);
}
async function body(req) {
  const text = (await readBody(req)).toString('utf8');
  if ((req.headers['content-type'] || '').includes('application/json')) {
    try { const d = JSON.parse(text); if (d && typeof d === 'object') return d; } catch {}
    throw new bk.UserError('Requête illisible.');
  }
  return Object.fromEntries(new URLSearchParams(text));
}
const ip = (req) => (process.env.TRUST_PROXY === '1' && req.headers['x-forwarded-for']?.split(',').at(-1).trim()) || req.socket.remoteAddress;
const throttle = (req, name, max, ms) => { if (auth.limited(`${name}:${ip(req)}`, max, ms)) throw new bk.UserError('Trop de demandes. Réessayez dans quelques minutes.', 429); };
const sameOrigin = (req) => { const o = req.headers.origin; if (!o || o === 'null') return req.headers['sec-fetch-site'] !== 'cross-site'; try { return new URL(o).host === req.headers.host; } catch { return false; } };
const cookie = (req) => /(?:^|;\s*)lmfk=([\w-]+)/.exec(req.headers.cookie || '')?.[1];
const euroToCents = (v) => { const n = Math.round(Number(String(v ?? '').replace(',', '.')) * 100); if (!Number.isFinite(n) || n < 0 || String(v).trim() === '') throw new bk.UserError('Montant invalide.'); return n; };

function sitemap() {
  const base = (process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
  const paths = ['/', '/vehicules', '/tarifs', '/reserver', '/contact', ...pub.seoSlugs().map((s) => '/' + s), '/mentions-legales', '/confidentialite', '/cookies', '/conditions'];
  return `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${paths.map((p) => `<url><loc>${base}${p}</loc></url>`).join('')}</urlset>`;
}

async function publicRoutes(req, res, url) {
  const p = url.pathname, q = Object.fromEntries(url.searchParams);
  if (req.method === 'GET' || req.method === 'HEAD') {
    const pages = { '/': pub.home, '/reserver': pub.reserve, '/vehicules': pub.vehicles, '/tarifs': pub.tariffs };
    if (pages[p]) return send(req, res, 200, pages[p]());
    if (p === '/contact') return send(req, res, 200, pub.contact({ sent: q.ok }));
    if (p === '/sitemap.xml') return send(req, res, 200, sitemap(), 'application/xml');
    if (p === '/robots.txt') return send(req, res, 200, `User-agent: *\nAllow: /\nDisallow: /pro\nDisallow: /admin\nDisallow: /api\nDisallow: /suivi\nSitemap: ${(process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, '')}/sitemap.xml\n`, 'text/plain; charset=utf-8');
    if (p === '/healthz') return send(req, res, 200, 'ok', 'text/plain');
    const seo = pub.seoPage(p.slice(1)) || pub.legal(p);
    if (seo) return send(req, res, 200, seo);
    const file = /^\/(fonts\/[\w-]+\.woff|[\w-]+\.(css|js|svg|png))$/.exec(p)?.[1];
    if (file && existsSync(join(PUBLIC, file))) return send(req, res, 200, await readFile(join(PUBLIC, file)), TYPES[extname(file)], { 'Cache-Control': file.startsWith('fonts/') ? 'public, max-age=31536000, immutable' : 'public, max-age=3600' });
    const up = /^\/uploads\/([\w-]+\.(jpg|webp))$/.exec(p)?.[1];
    if (up && existsSync(join(DATA_DIR, 'uploads', up))) return send(req, res, 200, await readFile(join(DATA_DIR, 'uploads', up)), TYPES[extname(up)], { 'Cache-Control': 'public, max-age=31536000, immutable' });
  }
  const track = /^\/suivi\/([\w-]{32})(\/message|\/annuler)?$/.exec(p);
  if (track) {
    const b = one('SELECT * FROM bookings WHERE token=?', track[1]);
    if (!b) return send(req, res, 404, pub.notFound());
    if (req.method === 'POST' && track[2]) {
      if (!sameOrigin(req)) throw new bk.UserError('Origine refusée.', 403);
      throttle(req, 'track', 10, 600e3);
      if (track[2] === '/annuler') bk.cancel(b.id, 'client'); else bk.clientMessage(b, (await body(req)).body);
      return redirect(res, `/suivi/${b.token}`);
    }
    if (!track[2]) return send(req, res, 200, pub.tracking(b, {
      sent: q.envoye, messages: all('SELECT * FROM messages WHERE channel=? ORDER BY id', `booking:${b.id}`),
      driver: ['acceptee', 'en_cours'].includes(b.status) && one('SELECT name,phone FROM users WHERE id=?', b.driver_id),
    }), undefined, { 'Referrer-Policy': 'no-referrer' });
  }
  if (req.method === 'POST' && (p.startsWith('/api/') || p === '/contact')) {
    if (!sameOrigin(req)) throw new bk.UserError('Origine refusée.', 403);
    if (p === '/api/autocomplete') {
      throttle(req, 'auto', 60, 60e3);
      const d = await body(req), input = String(d.input || '').trim().slice(0, 120);
      if (input.length < 3 || !mapsConfigured()) return json(req, res, 200, { suggestions: [] });
      try { return json(req, res, 200, { suggestions: await autocomplete(input, d.session) }); }
      catch (e) { console.error('[maps]', e.message); return json(req, res, 503, { error: 'Suggestions indisponibles.' }); }
    }
    if (p === '/api/quote') {
      throttle(req, 'quote', 30, 60e3);
      const d = await body(req), trip = await resolveTrip(d.origin, d.destination, d.session);
      if (trip.origin.text.length < 3 || trip.destination.text.length < 3) throw new bk.UserError('Indiquez le départ et l’arrivée.');
      return json(req, res, 200, { ...quote({ origin: trip.origin, destination: trip.destination, preset: d.preset, distanceM: trip.route?.distanceM }), distanceM: trip.route?.distanceM ?? null, durationS: trip.route?.durationS ?? null, polyline: trip.route?.polyline || '' });
    }
    if (p === '/api/bookings') {
      throttle(req, 'book', 8, 3600e3);
      const d = await body(req);
      if (d.website) throw new bk.UserError('Demande refusée.');
      const b = await bk.createBooking(d);
      flushEmails().catch(console.error);
      return json(req, res, 201, { ref: b.ref, url: `/suivi/${b.token}?envoye=1` });
    }
    if (p === '/contact') {
      try {
        throttle(req, 'contact', 5, 3600e3);
        const d = await body(req);
        if (d.website) return redirect(res, '/contact?ok=1');
        if (!d.consent || !d.name?.trim() || !/^\S+@\S+\.\S+$/.test(d.email || '') || !d.message?.trim()) throw new bk.UserError('Remplissez le nom, l’e-mail, le message et cochez la case.');
        run('INSERT INTO contacts(name,email,phone,message,at) VALUES(?,?,?,?,?)', d.name.slice(0, 100), d.email.slice(0, 150), String(d.phone || '').slice(0, 30), d.message.slice(0, 2000), Date.now());
        queueEmail(settings().email, 'Nouveau message depuis le site', `${d.name} <${d.email}> ${d.phone || ''}\n\n${d.message.slice(0, 2000)}`);
        flushEmails().catch(console.error);
        return redirect(res, '/contact?ok=1');
      } catch (e) { if (!e.status) throw e; return send(req, res, e.status, pub.contact({ error: e.message })); }
    }
  }
  return send(req, res, 404, pub.notFound());
}

async function staffRoutes(req, res, url) {
  const p = url.pathname, q = Object.fromEntries(url.searchParams), user = auth.sessionUser(cookie(req));
  const session = (value, age) => ({ 'Set-Cookie': `lmfk=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${age}${PROD() ? '; Secure' : ''}` });
  if (p === '/pro/connexion') {
    if (req.method !== 'POST') return send(req, res, 200, staff.loginPage());
    if (!sameOrigin(req)) throw new bk.UserError('Origine refusée.', 403);
    const d = await body(req);
    if (auth.limited(`login:${ip(req)}`, 20, 900e3) || auth.limited(`login-id:${String(d.login).toLowerCase()}`, 8, 900e3)) return send(req, res, 429, staff.loginPage('Trop d’essais. Réessayez dans 15 minutes.'));
    const r = auth.login(d.login, d.password);
    if (!r) return send(req, res, 401, staff.loginPage('Identifiant ou mot de passe incorrect.'));
    return redirect(res, r.user.role === 'admin' ? '/admin' : '/pro', session(r.token, 12 * 3600));
  }
  if (!user) return redirect(res, '/pro/connexion');
  const admin = user.role === 'admin';
  if (p.startsWith('/admin') && !admin) return send(req, res, 403, staff.loginPage('Cette page est réservée à l’administrateur.'));

  if (req.method === 'GET') {
    if (p === '/pro/flux') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
      res.write(': ok\n\n'); subscribe(user.id, res);
      const beat = setInterval(() => { if (!auth.sessionUser(cookie(req))) res.end(); else res.write(': .\n\n'); }, 25000);
      return res.on('close', () => clearInterval(beat));
    }
    if (p === '/pro/positions') return json(req, res, 200, { drivers: all(`SELECT id,name,lat,lng,located_at FROM users WHERE role='driver' AND active=1 AND deleted=0 AND sharing=1 AND located_at>?`, Date.now() - 15 * 60e3) });
    if (p === '/pro/compte') return send(req, res, 200, staff.account(user, q));
    const detail = /^\/pro\/course\/(\d+)$/.exec(p);
    if (detail) { const b = bk.getBooking(Number(detail[1])); return b ? send(req, res, 200, staff.bookingDetail(user, b, q)) : send(req, res, 404, pub.notFound()); }
    const ref = /^\/pro\/ref\/([\w-]+)$/.exec(p);
    if (ref) { const b = one('SELECT id FROM bookings WHERE ref=?', ref[1]); return redirect(res, b ? `/pro/course/${b.id}` : '/pro'); }
    if (admin) {
      const views = { '/admin': staff.adminBookings, '/admin/chauffeurs': staff.adminDrivers, '/admin/tarifs': staff.adminTariffs, '/admin/statistiques': staff.adminStats, '/admin/contenu': staff.adminContent, '/admin/notifications': staff.adminNotifications };
      if (views[p]) return send(req, res, 200, views[p](user, q));
      if (p.startsWith('/pro')) return redirect(res, '/admin');
    } else {
      if (p === '/pro') return send(req, res, 200, staff.dashboard(user, q));
      if (p === '/pro/calendrier') return send(req, res, 200, staff.calendar(user, q));
      if (p === '/pro/carte') return send(req, res, 200, staff.mapPage(user));
      if (p === '/pro/messages') {
        const view = staff.messages(user, q);
        run('INSERT INTO reads VALUES(?,?,?) ON CONFLICT(user_id,channel) DO UPDATE SET last_id=excluded.last_id', user.id, view.current.id, view.last);
        run(`UPDATE notifications SET status='lu' WHERE user_id=? AND status='non_lu'`, user.id);
        return send(req, res, 200, view.html());
      }
    }
    return send(req, res, 404, pub.notFound());
  }
  if (req.method !== 'POST' || !sameOrigin(req)) throw new bk.UserError('Requête refusée.', 403);

  // Envoi de photo : corps binaire, jeton dans un en-tête.
  const photo = /^\/admin\/photo\/(hero|vehicle-(\d+))$/.exec(p);
  if (photo) {
    if (req.headers['x-csrf'] !== user.csrf) throw new bk.UserError('Session expirée.', 403);
    const data = await readBody(req, 3 * 1024 * 1024);
    const ext = data[0] === 0xff && data[1] === 0xd8 ? 'jpg' : data.subarray(8, 12).toString() === 'WEBP' ? 'webp' : null;
    if (!ext) return json(req, res, 415, { error: 'Format accepté : JPEG ou WebP.' });
    const name = `${randomBytes(12).toString('hex')}.${ext}`;
    await writeFile(join(DATA_DIR, 'uploads', name), data);
    if (photo[1] === 'hero') setSetting('hero_photo', name); else run('UPDATE vehicles SET photo=? WHERE id=?', name, Number(photo[2]));
    return json(req, res, 200, { ok: true });
  }
  const d = await body(req);
  if ((d._csrf || req.headers['x-csrf']) !== user.csrf) throw new bk.UserError('Session expirée : rechargez la page.', 403);
  if (p === '/pro/deconnexion') { auth.logout(user); return redirect(res, '/pro/connexion', session('', 0)); }

  let target = admin ? '/admin' : '/pro', message = 'Enregistré.', m;
  try {
    if (p === '/pro/compte') {
      target = p;
      if (auth.limited(`pw:${user.id}`, 6, 900e3)) throw new bk.UserError('Trop d’essais.', 429);
      if (!auth.verifyPassword(String(d.current || ''), user.password)) throw new bk.UserError('Mot de passe actuel incorrect.');
      const hash = auth.hashPassword(d.next);
      run('UPDATE users SET password=? WHERE id=?', hash, user.id);
      run('DELETE FROM sessions WHERE user_id=? AND token<>?', user.id, user.sid);
      message = 'Mot de passe changé.';
    } else if (p === '/pro/position' && !admin) {
      const lat = Number(d.lat), lng = Number(d.lng);
      if (d.sharing === true && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) run('UPDATE users SET sharing=1,lat=?,lng=?,located_at=? WHERE id=?', lat, lng, Date.now(), user.id);
      else run('UPDATE users SET sharing=0,lat=NULL,lng=NULL,located_at=NULL WHERE id=?', user.id);
      return json(req, res, 200, { ok: true });
    } else if (p === '/pro/disponibilite' && !admin) {
      run('UPDATE users SET available=?, availability_note=? WHERE id=?', d.available === '1' ? 1 : 0, String(d.note || '').slice(0, 120), user.id);
    } else if (p === '/pro/messages' && !admin) {
      const channel = staff.channelsFor(user).find((c) => c.id === d.c), text = String(d.body || '').trim().slice(0, 1000);
      if (!channel || !text) throw new bk.UserError('Message ou conversation invalide.', 403);
      const ref = d.ref && one('SELECT ref FROM bookings WHERE ref=?', d.ref)?.ref;
      run('INSERT INTO messages(channel,sender_id,body,booking_ref,at) VALUES(?,?,?,?,?)', channel.id, user.id, text, ref || null, Date.now());
      const to = channel.id === 'group' ? all(`SELECT id FROM users WHERE role='driver' AND active=1`).map((u) => u.id) : channel.id.slice(3).split('-').map(Number);
      push(to.filter((id) => id !== user.id), { type: 'message', channel: channel.id, from: user.name });
      return redirect(res, `/pro/messages?c=${channel.id}`);
    } else if ((m = /^\/pro\/course\/(\d+)\/(accepter|refuser|demarrer|terminer|liberer|tarif|repondre)$/.exec(p))) {
      const id = Number(m[1]), act = m[2], b = bk.getBooking(id);
      if (!b) throw new bk.UserError('Réservation introuvable.', 404);
      target = `/pro/course/${id}`;
      // Un chauffeur n'agit que sur les courses en attente ou les siennes.
      if (!admin && b.status !== 'en_attente' && b.driver_id !== user.id) throw new bk.UserError('Cette course n’est plus disponible.', 409);
      if (admin && !['tarif', 'repondre'].includes(act)) throw new bk.UserError('Action réservée aux chauffeurs.', 403);
      if (act === 'accepter') { bk.accept(id, user, Number(d.vehicle) || undefined); message = 'Course acceptée. Le client est prévenu.'; }
      else if (act === 'refuser') { bk.refuse(id, user); target = '/pro'; message = 'Course refusée.'; }
      else if (act === 'demarrer') bk.start(id, user);
      else if (act === 'terminer') bk.finish(id, user);
      else if (act === 'liberer') { bk.release(id, user); target = '/pro'; message = 'Course remise à disposition.'; }
      else if (act === 'tarif') { bk.setPrice(id, euroToCents(d.price), user.name); message = 'Tarif envoyé au client.'; }
      else { bk.staffReply(b, user, d.body); message = 'Message envoyé.'; }
    } else if (admin && (m = /^\/admin\/course\/(\d+)\/(attribuer|modifier|annuler)$/.exec(p))) {
      const id = Number(m[1]); target = `/pro/course/${id}`;
      if (m[2] === 'attribuer') bk.adminAssign(id, Number(d.driver), Number(d.vehicle) || undefined, user);
      else if (m[2] === 'modifier') bk.adminUpdate(id, d, user);
      else bk.cancel(id, user.name);
    } else if (admin && p === '/admin/chauffeurs') {
      target = p; auth.createUser({ ...d, role: 'driver' }); message = 'Chauffeur ajouté.';
    } else if (admin && (m = /^\/admin\/chauffeurs\/(\d+)(\/supprimer)?$/.exec(p))) {
      target = '/admin/chauffeurs';
      const id = Number(m[1]), driver = one(`SELECT * FROM users WHERE id=? AND role='driver' AND deleted=0`, id);
      if (!driver) throw new bk.UserError('Chauffeur introuvable.', 404);
      const releaseAll = () => { for (const b of all(`SELECT id FROM bookings WHERE driver_id=? AND status='acceptee'`, id)) bk.release(b.id, driver); };
      if (m[2]) {
        releaseAll();
        run(`UPDATE users SET deleted=1, active=0, sharing=0, email='', phone='', login=? WHERE id=?`, `supprime-${id}`, id);
        auth.dropSessions(id); message = 'Chauffeur supprimé.';
      } else {
        const login = String(d.login || '').trim().toLowerCase();
        if (!/^[a-z0-9._@-]{3,60}$/.test(login) || !d.name?.trim() || one('SELECT 1 FROM users WHERE login=? AND id<>?', login, id)) throw new bk.UserError('Identifiant invalide ou déjà utilisé.');
        const hash = d.password ? auth.hashPassword(d.password) : driver.password;
        if (d.active !== '1') releaseAll();
        run('UPDATE users SET name=?,login=?,email=?,phone=?,password=?,active=? WHERE id=?', d.name.trim(), login, d.email || '', d.phone || '', hash, d.active === '1' ? 1 : 0, id);
        if (d.password || d.active !== '1') auth.dropSessions(id);
      }
    } else if (admin && p === '/admin/tarifs') {
      target = p;
      const rate = euroToCents(d.km_rate), min = euroToCents(d.min), int = (k, lo, hi) => { const n = Number(d[k]); if (!Number.isInteger(n) || n < lo || n > hi) throw new bk.UserError(`Valeur invalide : ${k}.`); return n; };
      const values = { km_rate_cents: rate, min_cents: min, premium_percent: int('premium_percent', 0, 200), max_passengers: int('max_passengers', 1, 8), max_bags: int('max_bags', 0, 20), overlap_buffer_min: int('overlap_buffer_min', 0, 480), reverse_forfaits: d.reverse_forfaits === '1' ? 1 : 0, origin_localities: String(d.origin_localities || 'Annemasse').slice(0, 300) };
      if (!rate) throw new bk.UserError('Le prix au kilomètre doit être positif.');
      tx(() => Object.entries(values).forEach(([k, v]) => setSetting(k, v)));
    } else if (admin && p === '/admin/forfaits') {
      target = '/admin/tarifs';
      const slug = String(d.label).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40);
      if (!slug || one('SELECT 1 FROM tariffs WHERE slug=?', slug)) throw new bk.UserError('Ce forfait existe déjà.');
      run(`INSERT INTO tariffs(slug,label,price_cents,localities,position) VALUES(?,?,?,?,99)`, slug, d.label, euroToCents(d.price), d.localities);
    } else if (admin && (m = /^\/admin\/forfaits\/(\d+)$/.exec(p))) {
      target = '/admin/tarifs';
      const t = one('SELECT * FROM tariffs WHERE id=?', Number(m[1]));
      if (!t || !d.label?.trim()) throw new bk.UserError('Forfait invalide.');
      run('UPDATE tariffs SET label=?,price_cents=?,localities=?,lat=?,lng=?,radius_m=?,active=? WHERE id=?', d.label.trim(), euroToCents(d.price), d.localities ?? t.localities, d.lat ? Number(d.lat) : t.lat, d.lng ? Number(d.lng) : t.lng, d.radius_m ? Number(d.radius_m) : t.radius_m, d.active === '1' ? 1 : 0, t.id);
    } else if (admin && p === '/admin/contenu') {
      target = p;
      for (const [k] of staff.CONTENT_FIELDS) {
        const v = String(d[k] ?? '').trim().slice(0, 500);
        if (k.startsWith('retention') && !(Number.isInteger(Number(v)) && Number(v) >= 1)) throw new bk.UserError('Durée de conservation invalide.');
        setSetting(k, v);
      }
    } else if (admin && (m = /^\/admin\/vehicules\/(\d+)$/.exec(p))) {
      target = '/admin/contenu';
      run('UPDATE vehicles SET name=?,features=?,active=? WHERE id=?', String(d.name).slice(0, 80), String(d.features || '').replace(/\r/g, '').slice(0, 600), d.active === '1' ? 1 : 0, Number(m[1]));
    } else if (admin && p === '/admin/avis') {
      target = '/admin/contenu'; run('INSERT INTO reviews(author,body,source,at) VALUES(?,?,?,?)', d.author.slice(0, 80), d.body.slice(0, 600), d.source.slice(0, 80), Date.now());
    } else if (admin && (m = /^\/admin\/avis\/(\d+)\/supprimer$/.exec(p))) {
      target = '/admin/contenu'; run('DELETE FROM reviews WHERE id=?', Number(m[1]));
    } else if (admin && p === '/admin/rgpd') {
      target = '/admin/contenu';
      const email = String(d.email || '').trim().toLowerCase();
      if (d.do === 'export') {
        const data = { client: one('SELECT name,email,phone FROM clients WHERE email=?', email), reservations: all('SELECT ref,name,phone,email,origin,destination,pickup,passengers,bags,flight,comments,price_cents,status FROM bookings WHERE email=?', email), messages: all(`SELECT m.body,m.at FROM messages m JOIN bookings b ON m.channel='booking:'||b.id WHERE b.email=?`, email), contacts: all('SELECT * FROM contacts WHERE lower(email)=?', email) };
        return send(req, res, 200, JSON.stringify(data, null, 2), 'application/json', { 'Content-Disposition': 'attachment; filename="donnees-client.json"' });
      }
      message = purge.client(email);
    } else if (admin && p === '/admin/notifications/relancer') {
      target = '/admin/notifications';
      run(`UPDATE notifications SET status='en_attente', attempts=0 WHERE channel='email' AND status IN ('echec','non_configure')`);
      message = 'Relance programmée.';
    } else throw new bk.UserError('Action inconnue.', 404);
  } catch (e) {
    if (!e.status) throw e;
    return back(res, target, 'err', e.message);
  }
  flushEmails().catch(console.error);
  return back(res, target, 'ok', message);
}

export const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    if (/^\/(pro|admin)(\/|$)/.test(url.pathname)) await staffRoutes(req, res, url);
    else await publicRoutes(req, res, url);
  } catch (e) {
    if (!e.status) console.error(e);
    if (res.headersSent) return res.end();
    json(req, res, e.status || 500, { error: e.status ? e.message : 'Une erreur est survenue. Réessayez.', fields: e.fields });
  }
});
server.requestTimeout = 30000;

export function bootstrapAdmin() {
  if (one(`SELECT 1 FROM users WHERE role='admin'`) || !process.env.ADMIN_LOGIN || !process.env.ADMIN_PASSWORD) return;
  auth.createUser({ login: process.env.ADMIN_LOGIN, password: process.env.ADMIN_PASSWORD, name: 'Administrateur', role: 'admin' });
  console.log('Compte administrateur créé.');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  bootstrapAdmin();
  const port = Number(process.env.PORT || 3000);
  server.listen(port, () => console.log(`VTC LMFK : http://localhost:${port}`));
  setInterval(() => flushEmails().catch(console.error), 30e3).unref();
  const daily = () => { try { backup(); purge.expired(); } catch (e) { console.error('[maintenance]', e); } };
  daily(); setInterval(daily, 24 * 3600e3).unref();
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { server.close(); db.close(); process.exit(0); });
}
