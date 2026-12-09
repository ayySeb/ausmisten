'use strict';
/* Ausmisten — Liked Songs swipen.
   Rechts = behalten, links = in die Auffang-Playlist + aus Liked Songs entfernen, hoch = später.
   Reines Frontend: Spotify-Login per PKCE, alles läuft im Browser. */

const API = 'https://api.spotify.com/v1';
const REDIRECT = location.origin + location.pathname.replace(/index\.html$/, '');
const SCOPES = [
  'user-library-read', 'user-library-modify',
  'playlist-read-private', 'playlist-modify-private', 'playlist-modify-public',
  'user-read-playback-state', 'user-modify-playback-state',
  'streaming', 'user-read-email', 'user-read-private',
].join(' ');

const $ = (s) => document.querySelector(s);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fmt = (n) => n.toLocaleString('de-DE');

/* ---------- Speicher ---------- */
const LS = {
  get(k, d) { try { const v = localStorage.getItem('am_' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { localStorage.setItem('am_' + k, JSON.stringify(v)); },
  del(k) { localStorage.removeItem('am_' + k); },
};

function idb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('ausmisten', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function idbGet(k) {
  const db = await idb();
  return new Promise((res, rej) => {
    const q = db.transaction('kv').objectStore('kv').get(k);
    q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error);
  });
}
async function idbSet(k, v) {
  const db = await idb();
  return new Promise((res, rej) => {
    const tx = db.transaction('kv', 'readwrite');
    tx.objectStore('kv').put(v, k);
    tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error);
  });
}

/* ---------- Zustand ---------- */
const settings = Object.assign({ order: 'random', start: 'middle', playlist: 'Auffangbecken' }, LS.get('settings', {}));
let tracks = [];            // alle Liked Songs (schlank)
let byId = {};
let dec = LS.get('dec', {}); // id -> { d: 'keep'|'drop'|'later', t }
let hist = LS.get('hist', []); // Reihenfolge der Entscheidungen (für Rückgängig)
let ops = LS.get('ops', []);   // ausstehende Spotify-Änderungen
let queue = [];
let current = null;

const saveDec = () => { LS.set('dec', dec); LS.set('hist', hist.slice(-300)); };
const saveOps = () => LS.set('ops', ops);
const saveSettings = () => LS.set('settings', settings);

/* ---------- UI-Helfer ---------- */
function show(name) {
  document.querySelectorAll('.screen').forEach((s) => s.classList.toggle('active', s.id === 'screen-' + name));
}
let toastTimer;
function toast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/* ---------- Login (PKCE) ---------- */
// Client ID der Spotify-App „Swipify“ (öffentlich, kein Geheimnis; das Secret wird bei PKCE nicht gebraucht)
const DEFAULT_CLIENT = '9619fbba39dc42f182d8d0a3f5f8b6fc';
const clientId = () => LS.get('client', '') || DEFAULT_CLIENT;

function randHex(bytes) {
  const a = new Uint8Array(bytes); crypto.getRandomValues(a);
  return Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
}
async function pkceChallenge(v) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(v));
  return btoa(String.fromCharCode(...new Uint8Array(d))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function login() {
  const verifier = randHex(48), state = randHex(8);
  LS.set('pkce', { verifier, state });
  const p = new URLSearchParams({
    client_id: clientId(), response_type: 'code', redirect_uri: REDIRECT, scope: SCOPES, state,
    code_challenge_method: 'S256', code_challenge: await pkceChallenge(verifier),
  });
  location.href = 'https://accounts.spotify.com/authorize?' + p;
}
async function handleCallback() {
  const q = new URLSearchParams(location.search);
  if (!q.has('code') && !q.has('error')) return;
  history.replaceState(null, '', REDIRECT);
  if (q.get('error')) throw new Error('Spotify hat den Login abgelehnt: ' + q.get('error'));
  const pk = LS.get('pkce', null);
  if (!pk || pk.state !== q.get('state')) throw new Error('Login-Daten passen nicht zusammen, bitte nochmal verbinden.');
  const r = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code', code: q.get('code'), redirect_uri: REDIRECT,
      client_id: clientId(), code_verifier: pk.verifier,
    }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error('Token-Fehler: ' + (j.error_description || j.error));
  storeToken(j); LS.del('pkce');
}
function storeToken(j) {
  const old = LS.get('token', {});
  LS.set('token', { access: j.access_token, refresh: j.refresh_token || old.refresh, exp: Date.now() + (j.expires_in - 60) * 1000 });
}
let refreshing = null;
async function refreshToken() {
  const t = LS.get('token', null);
  if (!t?.refresh) throw Object.assign(new Error('Nicht angemeldet'), { auth: true });
  const r = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: t.refresh, client_id: clientId() }),
  });
  const j = await r.json();
  if (!r.ok) { LS.del('token'); throw Object.assign(new Error('Anmeldung abgelaufen'), { auth: true }); }
  storeToken(j);
  return j.access_token;
}
async function getToken(force = false) {
  const t = LS.get('token', null);
  if (!t) throw Object.assign(new Error('Nicht angemeldet'), { auth: true });
  if (!force && Date.now() < t.exp) return t.access;
  refreshing ||= refreshToken().finally(() => { refreshing = null; });
  return refreshing;
}
const loggedIn = () => !!LS.get('token', null);

/* ---------- API ---------- */
async function api(path, opts = {}, tries = 0) {
  const { method = 'GET', body, query } = opts;
  const url = (path.startsWith('http') ? path : API + path) + (query ? '?' + new URLSearchParams(query) : '');
  const tok = await getToken();
  const r = await fetch(url, {
    method,
    headers: { Authorization: 'Bearer ' + tok, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (r.status === 401 && !opts._401) { await getToken(true); return api(path, { ...opts, _401: true }, tries + 1); }
  if (r.status === 429 && tries < 6) {
    const wait = (+r.headers.get('Retry-After') || 2 + tries * 2) * 1000;
    await sleep(wait); return api(path, opts, tries + 1);
  }
  if (r.status >= 500 && tries < 3) { await sleep(1000 * (tries + 1)); return api(path, opts, tries + 1); }
  const text = await r.text();
  let data = null; try { data = text ? JSON.parse(text) : null; } catch { /* leer */ }
  if (!r.ok) {
    const e = new Error(data?.error?.message || data?.error || 'HTTP ' + r.status);
    e.status = r.status; e.reason = data?.error?.reason; throw e;
  }
  return data;
}

/* ---------- Bibliothek laden ---------- */
function slim(item, n) {
  const t = item.track;
  if (!t || !t.id || t.is_local || t.type !== 'track') return null;
  const imgs = t.album?.images || [];
  const img = (imgs.find((i) => i.width && i.width <= 640 && i.width >= 250) || imgs[0] || {}).url || '';
  return {
    id: t.id, uri: t.uri, name: t.name,
    artists: (t.artists || []).map((a) => a.name).join(', '),
    album: t.album?.name || '', year: (t.album?.release_date || '').slice(0, 4),
    img, dur: t.duration_ms || 0, added: item.added_at, n,
  };
}
async function loadLibrary() {
  show('loading');
  const bar = $('#loading-bar'), txt = $('#loading-text');
  const first = await api('/me/tracks', { query: { limit: 50, offset: 0 } });
  const total = first.total;
  const pages = [first.items];
  let done = first.items.length;
  const offsets = [];
  for (let o = 50; o < total; o += 50) offsets.push(o);
  const progress = () => {
    txt.textContent = `Lade Liked Songs … ${fmt(Math.min(done, total))} / ${fmt(total)}`;
    bar.style.width = (100 * done / Math.max(total, 1)) + '%';
  };
  progress();
  let next = 0;
  async function worker() {
    while (next < offsets.length) {
      const i = next++;
      const page = await api('/me/tracks', { query: { limit: 50, offset: offsets[i] } });
      pages[i + 1] = page.items; done += page.items.length; progress();
    }
  }
  await Promise.all([worker(), worker(), worker(), worker()]);
  const seen = new Set();
  tracks = [];
  pages.flat().forEach((it, n) => {
    const s = it && slim(it, n);
    if (s && !seen.has(s.id)) { seen.add(s.id); tracks.push(s); }
  });
  await idbSet('tracks', { at: Date.now(), tracks }).catch(() => {});
  indexTracks();
}
function indexTracks() { byId = Object.fromEntries(tracks.map((t) => [t.id, t])); }

/* ---------- Sicherung ---------- */
function download(name, text, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
function backup(kind) {
  const day = new Date().toISOString().slice(0, 10);
  if (kind === 'json') {
    download(`liked-songs-${day}.json`, JSON.stringify(tracks, null, 1), 'application/json');
  } else {
    const q = (v) => '"' + String(v ?? '').replace(/"/g, '""') + '"';
    const rows = [['Geliked am', 'Titel', 'Künstler', 'Album', 'Jahr', 'Spotify URI', 'Link']]
      .concat(tracks.map((t) => [t.added?.slice(0, 10), t.name, t.artists, t.album, t.year, t.uri, 'https://open.spotify.com/track/' + t.id]));
    download(`liked-songs-${day}.csv`, '﻿' + rows.map((r) => r.map(q).join(';')).join('\r\n'), 'text/csv');
  }
  LS.set('backup', Date.now());
  renderHome();
}

/* ---------- Auffang-Playlist ---------- */
let playlistPromise = null;
function ensurePlaylist() {
  const cached = LS.get('playlist', null);
  if (cached && cached.name === settings.playlist) return Promise.resolve(cached.id);
  playlistPromise ||= (async () => {
    const me = await api('/me').catch(() => null);
    let url = API + '/me/playlists?limit=50';
    while (url) {
      const page = await api(url);
      const hit = (page.items || []).find((p) => p && p.name === settings.playlist && (!me || p.owner?.id === me.id));
      if (hit) { LS.set('playlist', { id: hit.id, name: settings.playlist }); return hit.id; }
      url = page.next;
    }
    const p = await api('/me/playlists', {
      method: 'POST',
      body: { name: settings.playlist, public: false, description: 'Aussortiert beim Ausmisten der Liked Songs. Nichts verloren, nur geparkt.' },
    });
    LS.set('playlist', { id: p.id, name: settings.playlist });
    toast(`Playlist „${settings.playlist}“ angelegt`);
    return p.id;
  })().finally(() => { playlistPromise = null; });
  return playlistPromise;
}

/* ---------- Änderungen an Spotify (Warteschlange) ----------
   drop:   erst in die Auffang-Playlist, dann aus Liked Songs entfernen (so geht nie was verloren)
   undrop: wieder liken, dann aus der Auffang-Playlist nehmen */
let opsBusy = false, opsError = null;
const inFlight = new Set();

function enqueue(op) { ops.push(op); saveOps(); runOps(); }

async function runOps() {
  if (opsBusy) return;
  opsBusy = true; opsError = null; renderOps();
  try {
    while (ops.length) {
      const kind = ops[0].kind;
      const batch = [];
      for (const o of ops) { if (o.kind !== kind || batch.length >= 40) break; batch.push(o); }
      batch.forEach((o) => inFlight.add(o));
      renderOps();
      const pid = await ensurePlaylist();
      const uris = batch.map((o) => o.uri);
      if (kind === 'drop') {
        const toAdd = batch.filter((o) => !o.added);
        if (toAdd.length) {
          try {
            await api(`/playlists/${pid}/items`, { method: 'POST', body: { uris: toAdd.map((o) => o.uri) } });
          } catch (e) {
            if (e.status === 404) { LS.del('playlist'); }
            throw e;
          }
          toAdd.forEach((o) => { o.added = true; }); saveOps();
        }
        await api('/me/library', { method: 'DELETE', query: { uris: uris.join(',') } });
      } else {
        const toSave = batch.filter((o) => !o.saved);
        if (toSave.length) {
          await api('/me/library', { method: 'PUT', query: { uris: toSave.map((o) => o.uri).join(',') } });
          toSave.forEach((o) => { o.saved = true; }); saveOps();
        }
        await api(`/playlists/${pid}/items`, { method: 'DELETE', body: { items: uris.map((uri) => ({ uri })) } });
      }
      ops = ops.filter((o) => !batch.includes(o)); saveOps();
      batch.forEach((o) => inFlight.delete(o));
    }
  } catch (e) {
    inFlight.clear();
    opsError = e;
    if (e.auth) { show('login'); }
    console.error(e);
  } finally {
    opsBusy = false; renderOps();
  }
}
function renderOps() {
  const el = $('#ops-status');
  if (!el) return;
  el.classList.toggle('err', !!opsError);
  if (opsError) { el.textContent = '⚠ ' + ops.length; el.title = 'Fehler: ' + opsError.message + ' (tippen = nochmal)'; }
  else if (ops.length) { el.textContent = '⏳ ' + ops.length; el.title = ops.length + ' Änderungen werden an Spotify geschickt'; }
  else { el.textContent = '✓'; el.title = 'Alles mit Spotify abgeglichen'; }
}

/* ---------- Abspielen ---------- */
let sdkPlayer = null, sdkDeviceId = null, sdkLoading = null;
let deviceId = LS.get('device', null);
let playState = { playing: false, pos: 0, at: 0, dur: 0 };

function loadSdk() {
  if (sdkLoading) return sdkLoading;
  sdkLoading = new Promise((resolve) => {
    window.onSpotifyWebPlaybackSDKReady = () => {
      sdkPlayer = new Spotify.Player({ name: 'Ausmisten (Browser)', getOAuthToken: (cb) => getToken().then(cb), volume: 0.8 });
      sdkPlayer.addListener('ready', ({ device_id }) => { sdkDeviceId = device_id; refreshDevices(); resolve(); });
      sdkPlayer.addListener('not_ready', () => { sdkDeviceId = null; });
      ['initialization_error', 'authentication_error', 'account_error', 'playback_error'].forEach((ev) =>
        sdkPlayer.addListener(ev, ({ message }) => { console.warn(ev, message); resolve(); }));
      sdkPlayer.addListener('player_state_changed', (s) => {
        if (!s) return;
        playState = { playing: !s.paused, pos: s.position, at: Date.now(), dur: s.duration };
        renderPlay();
      });
      sdkPlayer.connect();
      setTimeout(resolve, 6000);
    };
    const s = document.createElement('script');
    s.src = 'https://sdk.scdn.co/spotify-player.js';
    s.onerror = () => resolve();
    document.head.appendChild(s);
  });
  return sdkLoading;
}

async function refreshDevices() {
  const sel = $('#device-select');
  let devices = [];
  try { devices = (await api('/me/player/devices'))?.devices || []; } catch (e) { console.warn(e); }
  const opts = [];
  if (sdkDeviceId) opts.push({ id: sdkDeviceId, label: '💻 Dieser Browser' });
  devices.filter((d) => d.id && d.id !== sdkDeviceId && !d.is_restricted)
    .forEach((d) => opts.push({ id: d.id, label: (d.type === 'Smartphone' ? '📱 ' : '🔊 ') + d.name + (d.is_active ? ' (aktiv)' : '') }));
  if (!opts.length) opts.push({ id: '', label: 'Kein Gerät gefunden – Spotify öffnen, dann ↻' });
  sel.innerHTML = opts.map((o) => `<option value="${esc(o.id)}">${esc(o.label)}</option>`).join('');
  const keep = opts.find((o) => o.id === deviceId) || opts.find((o) => devices.find((d) => d.id === o.id && d.is_active)) || opts[0];
  sel.value = keep.id; deviceId = keep.id || null; LS.set('device', deviceId);
}

function startPos(t) {
  if (settings.start === 'start' || t.dur < 60000) return 0;
  return Math.max(0, Math.min(Math.round(t.dur * 0.38), t.dur - 25000));
}
let playSeq = 0;
async function play(t) {
  const seq = ++playSeq;
  const pos = startPos(t);
  playState = { playing: true, pos, at: Date.now(), dur: t.dur }; renderPlay();
  try {
    await api('/me/player/play', { method: 'PUT', query: deviceId ? { device_id: deviceId } : undefined, body: { uris: [t.uri], position_ms: pos } });
  } catch (e) {
    if (seq !== playSeq) return;
    playState.playing = false; renderPlay();
    if (e.status === 404) toast('Kein Abspielgerät aktiv – im Menü ☰ ein Gerät wählen.', 4000);
    else if (e.status === 403) toast('Spotify lässt das Abspielen gerade nicht zu (' + e.message + ').', 4000);
    else toast('Abspielen ging nicht: ' + e.message, 4000);
  }
}
async function togglePause() {
  const q = deviceId ? { device_id: deviceId } : undefined;
  try {
    if (playState.playing) { await api('/me/player/pause', { method: 'PUT', query: q }); playState = { ...playState, pos: livePos(), at: Date.now(), playing: false }; }
    else { await api('/me/player/play', { method: 'PUT', query: q }); playState = { ...playState, at: Date.now(), playing: true }; }
    renderPlay();
  } catch (e) { toast(e.message); }
}
async function seekBy(ms) {
  const pos = Math.max(0, Math.min(livePos() + ms, playState.dur - 1000));
  playState = { ...playState, pos, at: Date.now() }; renderPlay();
  try { await api('/me/player/seek', { method: 'PUT', query: { position_ms: pos, ...(deviceId ? { device_id: deviceId } : {}) } }); }
  catch (e) { toast(e.message); }
}
function livePos() { return playState.playing ? playState.pos + (Date.now() - playState.at) : playState.pos; }
function renderPlay() {
  $('#playpause').textContent = playState.playing ? '⏸' : '▶';
  $('#seek-bar').style.width = playState.dur ? Math.min(100, 100 * livePos() / playState.dur) + '%' : '0';
}
setInterval(() => { if ($('#screen-swipe').classList.contains('active')) renderPlay(); }, 500);

/* ---------- Warteschlange & Karten ---------- */
function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}
function buildQueue() {
  const open = tracks.filter((t) => !dec[t.id]);
  if (settings.order === 'random') shuffle(open);
  else if (settings.order === 'oldest') open.sort((a, b) => b.n - a.n);
  else if (settings.order === 'newest') open.sort((a, b) => a.n - b.n);
  else if (settings.order === 'artist') open.sort((a, b) => a.artists.localeCompare(b.artists, 'de') || a.album.localeCompare(b.album, 'de'));
  const later = tracks.filter((t) => dec[t.id]?.d === 'later').sort((a, b) => dec[a.id].t - dec[b.id].t);
  queue = open.concat(later);
}
function counts() {
  const c = { keep: 0, drop: 0, later: 0 };
  for (const id in dec) c[dec[id].d] = (c[dec[id].d] || 0) + 1;
  c.open = tracks.filter((t) => !dec[t.id]).length;
  return c;
}
function statsHtml(c) {
  return `<div class="stat"><b>${fmt(c.open)}</b><span>offen</span></div>
    <div class="stat keep"><b>${fmt(c.keep)}</b><span>behalten</span></div>
    <div class="stat drop"><b>${fmt(c.drop)}</b><span>weg</span></div>
    <div class="stat later"><b>${fmt(c.later)}</b><span>später</span></div>`;
}
function renderSwipeStats() {
  const c = counts();
  $('#swipe-stats').innerHTML = `<b>${fmt(c.open)}</b> offen · <span style="color:var(--keep)">${fmt(c.keep)}</span> · <span style="color:var(--drop)">${fmt(c.drop)}</span>` + (c.later ? ` · <span style="color:var(--later)">${fmt(c.later)}</span>` : '');
}
function cardHtml(t, cls) {
  const added = t.added ? new Date(t.added).toLocaleDateString('de-DE', { month: 'short', year: 'numeric' }) : '';
  const again = dec[t.id]?.d === 'later' ? ' · nochmal' : '';
  return `<div class="card ${cls}" data-id="${t.id}">
    <div class="cover" style="background-image:url('${esc(t.img)}')">
      <div class="stamp keep">BEHALTEN</div><div class="stamp drop">WEG</div><div class="stamp later">SPÄTER</div>
    </div>
    <div class="meta">
      <div class="title">${esc(t.name)}</div>
      <div class="artist">${esc(t.artists)}</div>
      <div class="sub"><span>${esc(t.album)}${t.year ? ' · ' + t.year : ''}</span>
        <span>♥ ${added}${again} · <a href="https://open.spotify.com/track/${t.id}" target="_blank" rel="noopener">öffnen</a></span></div>
      <div class="chips">${chipsHtml(t)}</div>
    </div></div>`;
}
function chipsHtml(t) {
  return (plAdds[t.id] || []).map((p) =>
    `<button class="chip" data-pid="${esc(p.id)}" title="Wieder aus „${esc(p.name)}“ entfernen">＋ ${esc(p.name)}<b>✕</b></button>`).join('');
}
function renderChips() {
  const box = $('#deck .card.top .chips');
  if (box && current) box.innerHTML = chipsHtml(current);
}

/* ---------- Zu eigener Playlist hinzufügen ---------- */
let plAdds = LS.get('pladds', {});      // trackId -> [{ id, name }]
let recentPl = LS.get('recentpl', []);  // zuletzt benutzte Playlist-IDs
let myPlaylists = null, plLoading = null;

async function myId() {
  let id = LS.get('me', null);
  if (!id) { id = (await api('/me')).id; LS.set('me', id); }
  return id;
}
function loadPlaylists(force = false) {
  if (myPlaylists && !force) return Promise.resolve(myPlaylists);
  plLoading ||= (async () => {
    const me = await myId();
    const out = [];
    let url = API + '/me/playlists?limit=50';
    while (url) {
      const page = await api(url);
      (page.items || []).forEach((p) => {
        if (p && (p.owner?.id === me || p.collaborative)) {
          out.push({ id: p.id, name: p.name, img: (p.images || []).slice(-1)[0]?.url || '', total: (p.tracks || p.items)?.total ?? null });
        }
      });
      url = page.next;
    }
    myPlaylists = out;
    return out;
  })().finally(() => { plLoading = null; });
  return plLoading;
}
function plRow(p, done) {
  const thumb = p.img ? `style="background-image:url('${esc(p.img)}')"` : '';
  return `<button class="pl${done ? ' done' : ''}" data-pid="${esc(p.id)}">
    <span class="thumb" ${thumb}>${p.img ? '' : '♪'}</span>
    <span class="name">${esc(p.name)}</span>
    <span class="count">${done ? '✓ drin' : p.total != null ? fmt(p.total) : ''}</span></button>`;
}
function renderPlaylists() {
  const list = $('#pl-list');
  if (!myPlaylists) { list.innerHTML = '<div class="pl-empty">Lade deine Playlists …</div>'; return; }
  const q = $('#pl-search').value.trim().toLowerCase();
  const auff = LS.get('playlist', null)?.id;
  const inIt = new Set((plAdds[current?.id] || []).map((p) => p.id));
  const all = myPlaylists.filter((p) => p.id !== auff && p.name !== settings.playlist && (!q || p.name.toLowerCase().includes(q)));
  if (!all.length) { list.innerHTML = `<div class="pl-empty">${q ? 'Keine Playlist gefunden.' : 'Keine eigenen Playlists gefunden.'}</div>`; return; }
  let html = '';
  if (!q) {
    const recent = recentPl.map((id) => all.find((p) => p.id === id)).filter(Boolean).slice(0, 5);
    if (recent.length) html += '<div class="pl-section">Zuletzt benutzt</div>' + recent.map((p) => plRow(p, inIt.has(p.id))).join('');
    html += '<div class="pl-section">Alle Playlists</div>';
  }
  html += all.map((p) => plRow(p, inIt.has(p.id))).join('');
  list.innerHTML = html;
}
function sheetOpen() { return document.body.classList.contains('sheet-open'); }
async function openSheet() {
  if (!current) return;
  $('#sheet-title').textContent = '„' + current.name + '“ hinzufügen zu …';
  $('#pl-search').value = '';
  document.body.classList.add('sheet-open');
  renderPlaylists();
  if (matchMedia('(pointer: fine)').matches) setTimeout(() => $('#pl-search').focus(), 250);
  try { await loadPlaylists(); renderPlaylists(); }
  catch (e) { $('#pl-list').innerHTML = `<div class="pl-empty">Playlists laden ging nicht: ${esc(e.message)}</div>`; }
}
function closeSheet() { document.body.classList.remove('sheet-open'); $('#pl-search').blur(); }

async function addToPlaylist(pid) {
  const t = current, p = myPlaylists?.find((x) => x.id === pid);
  if (!t || !p) return;
  if ((plAdds[t.id] || []).some((x) => x.id === pid)) { toast('Ist schon in „' + p.name + '“'); return; }
  closeSheet();
  try {
    await api(`/playlists/${pid}/items`, { method: 'POST', body: { uris: [t.uri] } });
    (plAdds[t.id] ||= []).push({ id: p.id, name: p.name }); LS.set('pladds', plAdds);
    recentPl = [pid, ...recentPl.filter((x) => x !== pid)].slice(0, 10); LS.set('recentpl', recentPl);
    if (p.total != null) p.total++;
    if (current === t) renderChips();
    toast('＋ In „' + p.name + '“');
  } catch (e) { toast('Hinzufügen ging nicht: ' + e.message, 4000); }
}
async function removeFromPlaylist(pid) {
  const t = current;
  const entry = (plAdds[t?.id] || []).find((x) => x.id === pid);
  if (!entry) return;
  try {
    await api(`/playlists/${pid}/items`, { method: 'DELETE', body: { items: [{ uri: t.uri }] } });
    plAdds[t.id] = plAdds[t.id].filter((x) => x.id !== pid);
    if (!plAdds[t.id].length) delete plAdds[t.id];
    LS.set('pladds', plAdds);
    const p = myPlaylists?.find((x) => x.id === pid); if (p?.total) p.total--;
    renderChips();
    toast('Aus „' + entry.name + '“ entfernt');
  } catch (e) { toast('Entfernen ging nicht: ' + e.message, 4000); }
}
function renderDeck() {
  const deck = $('#deck');
  if (!current) {
    show('done'); $('#done-stats').innerHTML = statsHtml(counts());
    if (sdkPlayer) sdkPlayer.pause().catch(() => {});
    else if (playState.playing) togglePause();
    return;
  }
  deck.innerHTML = (queue[0] ? cardHtml(queue[0], 'under') : '') + cardHtml(current, 'top');
  bindDrag(deck.querySelector('.card.top'));
  renderSwipeStats();
}
function nextCard() {
  current = queue.shift() || null;
  renderDeck();
  if (current) play(current);
}

let animating = false;
function decide(kind, viaDrag = false) {
  if (!current || animating) return;
  const t = current;
  dec[t.id] = { d: kind, t: Date.now() };
  hist.push(t.id); saveDec();
  if (kind === 'drop') enqueue({ kind: 'drop', id: t.id, uri: t.uri });
  if (kind === 'later') queue.push(t);

  const card = $('#deck .card.top');
  animating = true;
  const out = { keep: 'translate(140%, -10%) rotate(22deg)', drop: 'translate(-140%, -10%) rotate(-22deg)', later: 'translate(0, -130%)' }[kind];
  if (card) {
    card.querySelector('.stamp.' + kind).style.opacity = 1;
    card.style.transition = viaDrag ? 'transform .22s ease-out, opacity .22s' : 'transform .3s ease-in, opacity .3s';
    card.style.transform = out; card.style.opacity = 0;
  }
  setTimeout(() => { animating = false; nextCard(); }, viaDrag ? 200 : 260);
}

function undo() {
  if (animating) return;
  const id = hist.pop();
  if (!id) { toast('Nichts zum Rückgängigmachen'); return; }
  const prev = dec[id]; delete dec[id]; saveDec();
  const t = byId[id];
  if (prev?.d === 'drop') {
    const i = ops.findIndex((o) => o.kind === 'drop' && o.id === id && !o.added && !inFlight.has(o));
    if (i >= 0) { ops.splice(i, 1); saveOps(); renderOps(); }
    else enqueue({ kind: 'undrop', id, uri: t?.uri || 'spotify:track:' + id });
  }
  if (prev?.d === 'later' && t) { const i = queue.lastIndexOf(t); if (i >= 0) queue.splice(i, 1); }
  if (!t) { toast('Song nicht mehr in der Liste, aber zurückgeholt'); return; }
  if (current) queue.unshift(current);
  current = t;
  show('swipe'); renderDeck(); play(t);
  toast('Rückgängig: ' + t.name);
}

function bindDrag(card) {
  if (!card) return;
  let sx = 0, sy = 0, dx = 0, dy = 0, dragging = false;
  const stamps = { keep: card.querySelector('.stamp.keep'), drop: card.querySelector('.stamp.drop'), later: card.querySelector('.stamp.later') };
  card.addEventListener('pointerdown', (e) => {
    if (e.target.closest('a,button') || animating) return;
    dragging = true; sx = e.clientX; sy = e.clientY; dx = dy = 0;
    card.setPointerCapture(e.pointerId); card.style.transition = 'none';
  });
  card.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    dx = e.clientX - sx; dy = e.clientY - sy;
    card.style.transform = `translate(${dx}px, ${dy}px) rotate(${dx / 16}deg)`;
    const w = card.offsetWidth * 0.3;
    stamps.keep.style.opacity = Math.max(0, Math.min(1, dx / w));
    stamps.drop.style.opacity = Math.max(0, Math.min(1, -dx / w));
    stamps.later.style.opacity = Math.abs(dy) > Math.abs(dx) ? Math.max(0, Math.min(1, -dy / 140)) : 0;
  });
  const end = () => {
    if (!dragging) return;
    dragging = false;
    const w = card.offsetWidth * 0.3;
    if (dx > w) decide('keep', true);
    else if (dx < -w) decide('drop', true);
    else if (dy < -140 && Math.abs(dy) > Math.abs(dx)) decide('later', true);
    else {
      card.style.transition = ''; card.style.transform = '';
      Object.values(stamps).forEach((s) => { s.style.opacity = 0; });
    }
  };
  card.addEventListener('pointerup', end);
  card.addEventListener('pointercancel', end);
}

/* ---------- Bildschirme ---------- */
function renderHome() {
  $('#home-stats').innerHTML = statsHtml(counts());
  const b = LS.get('backup', null);
  $('#backup-done').textContent = b ? '✓ Gespeichert am ' + new Date(b).toLocaleString('de-DE') : '';
  $('#set-order').value = settings.order;
  $('#set-start').value = settings.start;
  $('#set-playlist').value = settings.playlist;
  $('#go').textContent = counts().open < tracks.length ? 'Weiter swipen' : "Los geht's";
}
async function goHome() {
  show('home'); renderHome();
  loadSdk();
  refreshDevices();
}
async function startSwiping() {
  if (!LS.get('backup', null) && !confirm('Noch keine Sicherung gespeichert. Trotzdem loslegen?')) return;
  if (sdkPlayer && deviceId === sdkDeviceId) sdkPlayer.activateElement?.();
  buildQueue();
  show('swipe'); renderOps();
  nextCard();
}

async function boot() {
  $('#redirect-uri').textContent = REDIRECT;
  if (!clientId()) { show('setup'); return; }
  try { await handleCallback(); } catch (e) { show('login'); $('#login-error').textContent = e.message; return; }
  if (!loggedIn()) { show('login'); return; }
  try {
    const cached = await idbGet('tracks').catch(() => null);
    if (cached?.tracks?.length) { tracks = cached.tracks; indexTracks(); }
    else await loadLibrary();
    goHome();
    if (ops.length) runOps();
  } catch (e) {
    console.error(e);
    if (e.auth) { show('login'); return; }
    show('login'); $('#login-error').textContent = 'Fehler: ' + e.message;
  }
}

/* ---------- Ereignisse ---------- */
$('#copy-redirect').onclick = () => { navigator.clipboard?.writeText(REDIRECT); toast('Kopiert'); };
$('#save-client').onclick = () => {
  const v = $('#client-id').value.trim();
  if (!/^[0-9a-f]{32}$/i.test(v)) { toast('Die Client ID hat 32 Zeichen (0–9, a–f).'); return; }
  LS.set('client', v); show('login');
};
$('#login').onclick = login;
$('#reset-client').onclick = () => { LS.del('client'); LS.del('token'); $('#client-id').value = ''; show('setup'); };
$('#logout').onclick = () => { LS.del('token'); show('login'); };
$('#backup-csv').onclick = () => backup('csv');
$('#backup-json').onclick = () => backup('json');
$('#device-refresh').onclick = refreshDevices;
$('#device-select').onchange = (e) => { deviceId = e.target.value || null; LS.set('device', deviceId); };
$('#set-order').onchange = (e) => { settings.order = e.target.value; saveSettings(); };
$('#set-start').onchange = (e) => { settings.start = e.target.value; saveSettings(); };
$('#set-playlist').onchange = (e) => {
  const v = e.target.value.trim();
  if (!v) { e.target.value = settings.playlist; return; }
  settings.playlist = v; saveSettings();
};
$('#reload-lib').onclick = async () => {
  try { await loadLibrary(); goHome(); toast(fmt(tracks.length) + ' Songs geladen'); }
  catch (e) { goHome(); toast('Laden fehlgeschlagen: ' + e.message, 4000); }
};
$('#go').onclick = startSwiping;
$('#done-home').onclick = goHome;
$('#menu').onclick = () => {
  if (current) { queue.unshift(current); current = null; }
  if (playState.playing) togglePause();
  goHome();
};
$('#btn-keep').onclick = () => decide('keep');
$('#btn-drop').onclick = () => decide('drop');
$('#btn-later').onclick = () => decide('later');
$('#btn-undo').onclick = undo;
$('#btn-add').onclick = openSheet;
$('#sheet-close').onclick = closeSheet;
$('#sheet-backdrop').onclick = closeSheet;
$('#pl-search').oninput = renderPlaylists;
$('#pl-search').onkeydown = (e) => {
  if (e.key === 'Enter') { const first = $('#pl-list .pl'); if (first) addToPlaylist(first.dataset.pid); }
  if (e.key === 'Escape') closeSheet();
};
$('#pl-refresh').onclick = async () => {
  myPlaylists = null; renderPlaylists();
  try { await loadPlaylists(true); renderPlaylists(); } catch (e) { toast(e.message); }
};
$('#pl-list').onclick = (e) => { const b = e.target.closest('.pl'); if (b) addToPlaylist(b.dataset.pid); };
$('#deck').addEventListener('click', (e) => { const c = e.target.closest('.chip'); if (c) removeFromPlaylist(c.dataset.pid); });
$('#playpause').onclick = togglePause;
$('#back15').onclick = () => seekBy(-15000);
$('#fwd15').onclick = () => seekBy(15000);
$('#ops-status').onclick = () => { if (opsError) { toast('Nochmal: ' + opsError.message); runOps(); } };

document.addEventListener('keydown', (e) => {
  if (!$('#screen-swipe').classList.contains('active')) return;
  if (sheetOpen()) { if (e.key === 'Escape') closeSheet(); return; }
  if (e.target.matches('input,select')) return;
  const k = e.key;
  if (k === 'p' || k === 'P' || k === '+') { e.preventDefault(); openSheet(); return; }
  if (k === 'ArrowRight') decide('keep');
  else if (k === 'ArrowLeft') decide('drop');
  else if (k === 'ArrowUp') decide('later');
  else if (k === 'z' || k === 'Z' || k === 'Backspace') undo();
  else if (k === ' ') { e.preventDefault(); togglePause(); }
  else if (k === 'l') seekBy(15000);
  else if (k === 'j') seekBy(-15000);
  else return;
  e.preventDefault();
});
window.addEventListener('online', () => { if (ops.length) runOps(); });

boot();
