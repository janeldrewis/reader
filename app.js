/* Reader — a small Google Reader–style feed reader.
   Data lives in a private GitHub repo (reader-data); this page reads and writes it
   through the GitHub API with a token kept in this browser. */
{
'use strict';

const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const safeUrl = (u) => (/^https?:\/\//i.test(u || '') ? u : '');
const host = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
const favicon = (u) => { const h = host(u); return h ? `https://www.google.com/s2/favicons?domain=${encodeURIComponent(h)}&sz=64` : ''; };
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
  del(k) { try { localStorage.removeItem(k); } catch {} },
};

const ICON = {
  star: '<svg viewBox="0 0 24 24"><path d="M12 3.5l2.6 5.3 5.9.9-4.25 4.1 1 5.85L12 16.9l-5.25 2.75 1-5.85L3.5 9.7l5.9-.9z"/></svg>',
  ext: '<svg viewBox="0 0 24 24"><path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg>',
  dot: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/></svg>',
  chev: '<svg viewBox="0 0 24 24"><path d="M9 6l6 6-6 6"/></svg>',
  x: '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  more: '<svg viewBox="0 0 24 24"><circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/></svg>',
};

/* ---------------- GitHub API ---------------- */
const cfg = store.get('reader.cfg', null);
const API = 'https://api.github.com';

function b64encode(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
function b64decode(b64) {
  const bin = atob(b64.replace(/\s/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

async function gh(path, { method = 'GET', body, raw = false, token = cfg?.token, repo = cfg?.repo } = {}) {
  // GitHub's API can hand back a cached copy for up to a minute; a unique
  // query string on reads always gets the newest data.
  const url = `${API}/repos/${repo}${path}` + (method === 'GET' ? `${path.includes('?') ? '&' : '?'}t=${Date.now()}` : '');
  let res;
  for (let attempt = 0; ; attempt++) {
    try {
      res = await fetch(url, {
    method,
    cache: 'no-store',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
      });
    } catch (e) {
      // Network dropped: try reads once more before giving up.
      if (method === 'GET' && attempt === 0) { await new Promise((r) => setTimeout(r, 1500)); continue; }
      const err = new Error('network'); err.network = true; throw err;
    }
    if (method === 'GET' && attempt === 0 && (res.status >= 500 || res.status === 429)) { await new Promise((r) => setTimeout(r, 1500)); continue; }
    break;
  }
  if (!res.ok) {
    const err = new Error(`GitHub ${res.status}`);
    err.status = res.status;
    err.limited = res.headers.get('x-ratelimit-remaining') === '0';
    try { err.detail = (await res.json()).message; } catch {}
    throw err;
  }
  if (res.status === 204) return null;
  return raw ? res.text() : res.json();
}
async function getRaw(path, fallback) {
  try { return JSON.parse(await gh(`/contents/${path}`, { raw: true })); }
  catch (e) { if (e.status === 404) return fallback; throw e; }
}
async function getWithSha(path, fallback) {
  try {
    const r = await gh(`/contents/${path}`);
    return { data: JSON.parse(b64decode(r.content)), sha: r.sha };
  } catch (e) { if (e.status === 404) return { data: fallback, sha: null }; throw e; }
}
async function put(path, data, sha, message) {
  const r = await gh(`/contents/${path}`, {
    method: 'PUT',
    body: { message, content: b64encode(JSON.stringify(data, null, 1)), ...(sha ? { sha } : {}) },
  });
  return r.content.sha;
}

/* ---------------- State ---------------- */
const S = {
  items: [], byId: new Map(), feeds: {}, sources: { folders: [] }, sourcesSha: null,
  read: [], readSet: new Set(), starred: new Set(), stateSha: null,
  adds: { read: new Set(), star: new Set() }, removes: { read: new Set(), star: new Set() },
  sessionRead: new Set(), view: 'all', open: null, sel: null, limit: 120,
  meta: new Map(), openFolders: new Set(store.get('reader.openFolders', [])),
  newestSeen: 0, pending: null,
  layout: store.get('reader.layout', 'magazine'),
  articles: new Map(), articleMiss: new Set(), articleIndex: null,
  text: new Map(), textBusy: new Set(), textDone: new Set(), // feed text, loaded from data/text/<c>.json when needed
};

function buildMeta() {
  S.meta.clear();
  for (const f of S.sources.folders || []) {
    for (const s of f.feeds || []) {
      const id = feedIdOf(s.url);
      const st = S.feeds[id] || {};
      S.meta.set(id, { id, url: s.url, folder: f.name, title: s.title || st.title || host(s.url), site: st.site || s.url, error: st.error || '' });
    }
  }
}

// Mirrors feedId() in reader-data/scripts/fetch.mjs: sha1('feed:' + url).slice(0,16)
const idCache = new Map();
function feedIdOf(url) { return idCache.get(url.trim()) || ''; }
async function hashFeedIds() {
  for (const f of S.sources.folders || []) for (const s of f.feeds || []) {
    const u = s.url.trim();
    if (idCache.has(u)) continue;
    const buf = await crypto.subtle.digest('SHA-1', new TextEncoder().encode('feed:' + u));
    idCache.set(u, [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 16));
  }
}

const isRead = (id) => S.readSet.has(id);
// GitHub can hand back a copy of state.json from a few seconds before our last
// save (or a load can race a save in flight). So remember every read/star change
// made here for a while and lay it over whatever copy comes back.
const RECENT_MS = 30 * 60e3;
const recent = new Map((store.get('reader.recent', []) || []).map(([k, on, t]) => [k, { on, t }]));
function noteRecent(key, on) { recent.set(key, { on, t: Date.now() }); }
function overlayRecent() {
  const cut = Date.now() - RECENT_MS;
  for (const [k, { on, t }] of recent) {
    if (t < cut) { recent.delete(k); continue; }
    const id = k.slice(2);
    if (k[0] === 'r') {
      if (on && !S.readSet.has(id)) { S.readSet.add(id); S.read.push(id); }
      else if (!on && S.readSet.has(id)) { S.readSet.delete(id); S.read = S.read.filter((x) => x !== id); }
    } else if (on) S.starred.add(id); else S.starred.delete(id);
  }
}
function persistPending() {
  store.set('reader.pending', { ar: [...S.adds.read], rr: [...S.removes.read], as: [...S.adds.star], rs: [...S.removes.star] });
  const cut = Date.now() - RECENT_MS;
  store.set('reader.recent', [...recent].filter(([, v]) => v.t >= cut).map(([k, v]) => [k, v.on, v.t]));
}
function restorePending() {
  const p = store.get('reader.pending', null);
  if (!p) return;
  (p.ar || []).forEach((x) => S.adds.read.add(x)); (p.rr || []).forEach((x) => S.removes.read.add(x));
  (p.as || []).forEach((x) => S.adds.star.add(x)); (p.rs || []).forEach((x) => S.removes.star.add(x));
}
function setRead(id, on) {
  if (on === isRead(id)) return;
  noteRecent('r:' + id, on);
  if (on) { S.readSet.add(id); S.read.push(id); S.adds.read.add(id); S.removes.read.delete(id); }
  else { S.readSet.delete(id); S.read = S.read.filter((x) => x !== id); S.removes.read.add(id); S.adds.read.delete(id); }
  queueSave();
}
function setStar(id, on) {
  if (on === S.starred.has(id)) return;
  noteRecent('s:' + id, on);
  if (on) { S.starred.add(id); S.adds.star.add(id); S.removes.star.delete(id); }
  else { S.starred.delete(id); S.removes.star.add(id); S.adds.star.delete(id); }
  queueSave(400);
  renderNav();
}

let saveTimer = null, saving = null;
function queueSave(ms = 2500) { persistPending(); clearTimeout(saveTimer); saveTimer = setTimeout(saveState, ms); }
async function saveState() {
  clearTimeout(saveTimer);
  if (saving) { await saving; }
  if (!S.adds.read.size && !S.removes.read.size && !S.adds.star.size && !S.removes.star.size) return;
  const adds = { read: new Set(S.adds.read), star: new Set(S.adds.star) };
  const removes = { read: new Set(S.removes.read), star: new Set(S.removes.star) };
  saving = (async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const { data, sha } = await getWithSha('data/state.json', { read: [], starred: [] });
        const live = S.byId;
        const read = [...(data.read || []), ...adds.read].filter((id, i, a) => !removes.read.has(id) && a.indexOf(id) === i && (!live.size || live.has(id)));
        const starred = [...new Set([...(data.starred || []), ...adds.star])].filter((id) => !removes.star.has(id));
        S.stateSha = await put('data/state.json', { read, starred }, sha, 'Update read state');
        adds.read.forEach((x) => S.adds.read.delete(x)); removes.read.forEach((x) => S.removes.read.delete(x));
        adds.star.forEach((x) => S.adds.star.delete(x)); removes.star.forEach((x) => S.removes.star.delete(x));
        persistPending();
        return;
      } catch (e) {
        if (e.status === 409 || e.status === 422) { if (attempt === 2) queueSave(5000); continue; }
        console.warn('save failed', e);
        queueSave(15000);
        return;
      }
    }
  })();
  await saving;
  saving = null;
}

/* ---------------- Loading ---------------- */
async function loadAll({ quiet = false } = {}) {
  const [itemsDoc, feeds, src, st] = await Promise.all([
    getRaw('data/items.json', { items: [] }),
    getRaw('data/feeds.json', {}),
    getWithSha('sources.json', { folders: [] }),
    getWithSha('data/state.json', { read: [], starred: [] }),
  ]);
  S.feeds = feeds;
  S.sources = src.data; S.sourcesSha = src.sha;
  await hashFeedIds();
  buildMeta();

  const read = (st.data.read || []).filter((id) => !S.removes.read.has(id)).concat([...S.adds.read]);
  S.read = [...new Set(read)];
  S.readSet = new Set(S.read);
  S.starred = new Set([...(st.data.starred || []), ...S.adds.star].filter((id) => !S.removes.star.has(id)));
  overlayRecent();

  const items = itemsDoc.items || [];
  const newest = items.reduce((m, it) => Math.max(m, it.firstSeen || 0), 0);
  if (quiet && S.items.length) {
    const fresh = items.filter((it) => (it.firstSeen || 0) > S.newestSeen && !S.readSet.has(it.id));
    S.pending = items;
    if (fresh.length && !document.querySelector('#list .row') && !reloading) {
      // Nothing on screen to disturb ("All caught up"): show them right away.
      applyPending(); window.scrollTo(0, 0);
      toast(`${fresh.length} new ${fresh.length === 1 ? 'story' : 'stories'}`);
    } else if (fresh.length) showNewBar(fresh.length);
    else { S.pending = null; setItems(mergeKeep(items)); renderNav(); } // swap data quietly; never redraw under the reader
    return;
  }
  setItems(items);
  S.newestSeen = newest;
}
// Keep stories that are on screen even if the new data dropped them.
function mergeKeep(items) {
  const have = new Set(items.map((it) => it.id));
  const extra = [...document.querySelectorAll('#list .row')].map((r) => S.byId.get(r.dataset.id)).filter((it) => it && !have.has(it.id));
  return extra.length ? items.concat(extra) : items;
}
function setItems(items) {
  S.items = items;
  S.byId = new Map(items.map((it) => [it.id, it]));
}
function applyPending() {
  if (!S.pending) return;
  setItems(S.pending);
  S.newestSeen = S.items.reduce((m, it) => Math.max(m, it.firstSeen || 0), 0);
  S.pending = null;
  $('#newbar').hidden = true;
  S.sessionRead.clear();
  render();
}
function showNewBar(n) {
  const b = $('#newbar');
  b.textContent = `${n} new ${n === 1 ? 'story' : 'stories'}`;
  b.hidden = false;
  renderNav();
}

/* ---------------- Views ---------------- */
function parseView(hash) {
  const h = decodeURIComponent((hash || '').replace(/^#/, ''));
  if (h === 'starred' || h === 'recent' || h === 'all') return h;
  if (h.startsWith('folder/') || h.startsWith('feed/')) return h;
  return 'all';
}
// Unread lists where scrolling past a story marks it read.
const isUnreadView = () => S.view !== 'starred' && S.view !== 'recent';
const canSwipe = () => S.view !== 'starred' && S.view !== 'recent';
const DAY = 864e5;

function inView(it) {
  const v = S.view;
  if (v.startsWith('feed/')) return it.feed === v.slice(5);
  if (v.startsWith('folder/')) return S.meta.get(it.feed)?.folder === v.slice(7);
  return S.meta.has(it.feed);
}
function viewItems() {
  if (S.view === 'starred') return S.items.filter((it) => S.starred.has(it.id));
  if (S.view === 'recent') {
    const out = [];
    for (let i = S.read.length - 1; i >= 0 && out.length < 150; i--) { const it = S.byId.get(S.read[i]); if (it) out.push(it); }
    return out;
  }
  return S.items.filter((it) => inView(it) && (!isRead(it.id) || S.sessionRead.has(it.id)));
}
function viewTitle() {
  const v = S.view;
  if (v === 'starred') return 'Starred';
  if (v === 'recent') return 'Recently read';
  if (v.startsWith('feed/')) return S.meta.get(v.slice(5))?.title || 'Feed';
  if (v.startsWith('folder/')) return v.slice(7);
  return 'All items';
}
function unreadCounts() {
  const feed = new Map(), folder = new Map();
  let all = 0;
  for (const it of S.items) {
    if (isRead(it.id)) continue;
    const m = S.meta.get(it.feed);
    if (!m) continue;
    all++;
    feed.set(it.feed, (feed.get(it.feed) || 0) + 1);
    folder.set(m.folder, (folder.get(m.folder) || 0) + 1);
  }
  return { all, feed, folder };
}

/* ---------------- Rendering ---------------- */
function timeAgo(ts) {
  const d = Date.now() - ts;
  if (d < 6e4) return 'now';
  if (d < 36e5) return `${Math.floor(d / 6e4)}m`;
  if (d < 864e5) return `${Math.floor(d / 36e5)}h`;
  const dt = new Date(ts);
  return dt.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
function dayLabel(ts) {
  const d = new Date(ts); d.setHours(0, 0, 0, 0);
  const t = new Date(); t.setHours(0, 0, 0, 0);
  const diff = Math.round((t - d) / 864e5);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  return d.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' });
}

function renderNav() {
  const c = unreadCounts();
  const n = (x) => (x ? `<span class="n">${x > 999 ? '999+' : x}</span>` : '');
  const item = (hash, label, count, extra = '') =>
    `<a class="nav-item${S.view === hash ? ' on' : ''}${count === 0 ? ' zero' : ''}" href="#${esc(hash)}">${extra}<span class="t">${esc(label)}</span>${n(count)}</a>`;
  let html = item('all', 'All items', c.all) + item('starred', 'Starred', S.items.reduce((k, it) => k + (S.starred.has(it.id) ? 1 : 0), 0)) + item('recent', 'Recently read', null);
  html += '<div class="nav-label">Folders</div>';
  for (const f of S.sources.folders || []) {
    const open = S.openFolders.has(f.name);
    html += `<div class="folder${open ? ' open' : ''}"><button class="tw" data-fold="${esc(f.name)}" aria-label="${open ? 'Collapse' : 'Expand'} ${esc(f.name)}">${ICON.chev}</button>${item('folder/' + f.name, f.name, c.folder.get(f.name) || 0)}</div>`;
    if (open) {
      html += '<div class="feeds">';
      for (const s of f.feeds || []) {
        const m = S.meta.get(feedIdOf(s.url));
        if (!m) continue;
        const fav = favicon(m.site) ? `<img src="${esc(favicon(m.site))}" alt="" loading="lazy">` : '';
        html += item('feed/' + m.id, m.title, c.feed.get(m.id) || 0, fav + (m.error ? '<span class="bad" title="' + esc(m.error) + '"></span>' : ''));
      }
      html += '</div>';
    }
  }
  $('#nav').innerHTML = html;
  const count = canSwipe() ? viewItems().filter((it) => !isRead(it.id)).length : null;
  $('#count').textContent = count ? String(count) : '';
  document.title = c.all ? `(${c.all}) Reader` : 'Reader';
}

function rowHtml(it) {
  const m = S.meta.get(it.feed) || { title: '', site: it.link };
  const read = isRead(it.id);
  const open = S.open === it.id;
  const fav = favicon(m.site || it.link);
  const img = safeUrl(it.image);
  let h = `<article class="row${read ? ' read' : ''}${open ? ' open' : ''}${S.sel === it.id ? ' sel' : ''}" data-id="${esc(it.id)}">`;
  if (S.layout === 'titles') {
    h += `<button class="hit line" data-act="toggle">${fav ? `<img class="fav" src="${esc(fav)}" alt="" loading="lazy">` : '<span></span>'}<span class="src">${esc(m.title)}</span><span class="ttl">${S.starred.has(it.id) ? `<span class="st">${ICON.star}</span>` : ''}${esc(it.title)}</span><span class="tm">${esc(timeAgo(it.published))}</span></button>`;
    if (open) h += readingHtml(it, img, m);
    return h + '</article>';
  }
  h += `<button class="hit" data-act="toggle"><div><div class="meta">${fav ? `<img class="fav" src="${esc(fav)}" alt="" loading="lazy">` : ''}<span class="src">${esc(m.title)}</span><span>·</span><span>${esc(timeAgo(it.published))}</span>${S.starred.has(it.id) ? `<span class="st">${ICON.star}</span>` : ''}</div>`;
  h += `<h3>${esc(it.title)}</h3>${it.snippet ? `<p class="snip">${esc(it.snippet)}</p>` : ''}</div>`;
  h += img ? `<img class="thumb" src="${esc(img)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : '<span></span>';
  h += '</button>';
  if (open) h += readingHtml(it, img, m);
  return h + '</article>';
}
// The open story. Inline under its headline normally; on a sideways iPhone Duo
// (or any landscape screen 760–1099 px wide) it fills the reading pane on the
// right, with its own header (.rhead, hidden otherwise).
function readingHtml(it, img, m) {
  return `<div class="reading"><div class="rhead"><div class="meta"><span class="src">${esc(m.title)}</span><span>·</span><span>${esc(timeAgo(it.published))}</span></div>`
    + `<button class="icon rclose" data-act="toggle" aria-label="Close story">${ICON.x}</button><h2>${esc(it.title)}</h2></div>${bodyHtml(it, img)}</div>`;
}
const PAYWALL = /(^|\.)(nytimes\.com|theathletic\.com|wsj\.com|news\.google\.com|bloomberg\.com|ft\.com|washingtonpost\.com|economist\.com)$/i;
const canHaveArticle = (it) => /^https?:/.test(it.link || '') && !PAYWALL.test(host(it.link)) && (!S.articleIndex || S.articleIndex.has(it.id));
// Feed text for a story lives in data/text/<first character of id>.json
// (16 files, ~450 KB each), fetched only when needed.
const shardLoads = new Map();
function loadShard(c) {
  if (shardLoads.has(c)) return shardLoads.get(c);
  const p = getRaw(`data/text/${c}.json`, {})
    .then((map) => { for (const [id, html] of Object.entries(map)) S.text.set(id, html); })
    .catch(() => {})
    .finally(() => shardLoads.delete(c));
  shardLoads.set(c, p);
  return p;
}
async function loadText(id) {
  if (S.textBusy.has(id) || S.textDone.has(id)) return;
  S.textBusy.add(id);
  await loadShard(id[0]);
  S.textBusy.delete(id); S.textDone.add(id); // even if it failed: show the summary, don't loop
  if (S.open === id) pinRow(id, () => rerenderRow(id));
}
async function loadArticle(id) {
  if (S.articles.has(id) || S.articleMiss.has(id)) return;
  S.articleMiss.add(id); // also marks "in flight"
  try {
    const a = JSON.parse(await gh(`/contents/${encodeURIComponent(id)}.json?ref=articles`, { raw: true }));
    S.articles.set(id, a);
    S.articleMiss.delete(id);
  } catch {}
  if (S.open === id) pinRow(id, () => rerenderRow(id));
}
// Run fn, then scroll so the story's top edge stays where it was on screen
// (the browser would otherwise keep the story *below* in place and push this one up).
function pinRow(id, fn) {
  const sel = `.row[data-id="${CSS.escape(id)}"]`;
  const before = document.querySelector(sel)?.getBoundingClientRect().top;
  fn();
  const row = document.querySelector(sel);
  if (!row || before == null) return;
  const top = barHeight();
  const target = Math.max(before, top); // never leave the headline hidden under the bar
  window.scrollBy(0, row.getBoundingClientRect().top - target);
}
function bodyHtml(it, img) {
  const full = S.articles.get(it.id);
  const pending = !full && canHaveArticle(it) && !S.articleMiss.has(it.id);
  if (pending) setTimeout(() => loadArticle(it.id));
  const text = it.content || S.text.get(it.id);
  const textPending = !full && !text && it.t && !S.textDone.has(it.id);
  if (textPending) setTimeout(() => loadText(it.id));
  let content = full ? full.html : (text || it.snippet || '');
  if (window.DOMPurify) {
    content = DOMPurify.sanitize(content, { FORBID_TAGS: ['style', 'form', 'input', 'button'], FORBID_ATTR: ['style', 'class', 'id', 'width', 'height'] });
  } else content = esc(it.snippet || '');
  const hasImg = /<img\b/i.test(content);
  const link = safeUrl(it.link);
  const starred = S.starred.has(it.id);
  const info = full ? `<div class="byline">${[full.byline, full.words ? `${Math.max(1, Math.round(full.words / 230))} min read` : ''].filter(Boolean).map(esc).join(' · ')}</div>` : '';
  return `<div class="actions">${link ? `<a class="pill" href="${esc(link)}" target="_blank" rel="noopener" data-act="orig">${ICON.ext}Open article</a>` : ''}
  <button class="pill${starred ? ' on' : ''}" data-act="star">${ICON.star}${starred ? 'Starred' : 'Star'}</button>
  <button class="pill" data-act="unread">${ICON.dot}${isRead(it.id) ? 'Keep unread' : 'Mark read'}</button>
  <button class="pill more" data-act="more" aria-label="More" aria-haspopup="menu">${ICON.more}</button></div>
  <div class="body${full ? ' full' : ''}">${info}${img && !hasImg ? `<img class="hero" src="${esc(img)}" alt="" referrerpolicy="no-referrer">` : ''}${content}${pending || textPending ? '<p class="loading">Loading full article…</p>' : ''}</div>`;
}
function fixBodyLinks(el) {
  el.querySelectorAll('.body a').forEach((a) => { a.target = '_blank'; a.rel = 'noopener'; });
  el.querySelectorAll('.body img').forEach((i) => { i.loading = 'lazy'; i.referrerPolicy = 'no-referrer'; });
}

let io = null, moreIo = null;
function render({ keepScroll = false } = {}) {
  const list = $('#list');
  list.setAttribute('aria-busy', 'false');
  $('#title').textContent = viewTitle();
  list.className = 'L-' + S.layout;
  renderNav();
  if (isSectioned()) return renderSections(list, keepScroll);
  const items = viewItems();
  if (!S.items.length && !S.sources.folders?.length) {
    list.innerHTML = '<div class="empty">No sources yet. Add one from <b>Sources</b>.</div>';
    return;
  }
  if (!items.length) {
    const msg = S.view === 'starred' ? 'Nothing starred yet.' : S.view === 'recent' ? 'Nothing read yet.' : '<b>All caught up</b><span>New stories arrive every hour.</span>';
    list.innerHTML = `<div class="end">${msg}</div>`;
    return;
  }
  const shown = items.slice(0, S.limit);
  let html = '', lastDay = '';
  const byDay = S.view !== 'recent' && S.layout !== 'cards';
  for (const it of shown) {
    if (byDay) { const d = dayLabel(it.published); if (d !== lastDay) { html += `<div class="day">${esc(d)}</div>`; lastDay = d; } }
    html += rowHtml(it);
  }
  if (items.length > shown.length) html += '<div id="more" class="empty small">Loading more…</div>';
  else if (isUnreadView()) html += END_HTML;
  else html += '<div style="height:40vh"></div>';
  const y = window.scrollY;
  list.innerHTML = html;
  fixBodyLinks(list);
  if (keepScroll) window.scrollTo(0, y);
  observe();
}
// End of an unread list: a full screen of room so the last story can be
// scrolled off the top (and marked read), plus a button that clears out read
// stories and refreshes.
const END_HTML = '<div class="end"><b>You’ve reached the end</b><button class="btn primary endbtn" data-act="reload">Clear read &amp; refresh</button></div>';
// All items: grouped by folder, the newest few stories from each.
const PER_SECTION = 10;
const isSectioned = () => S.view === 'all';
function renderSections(list, keepScroll) {
  const items = viewItems();
  if (!items.length) {
    list.innerHTML = '<div class="end"><b>All caught up</b><span>New stories arrive every hour.</span><button class="btn primary endbtn" data-act="reload">Refresh</button></div>';
    return;
  }
  let html = '';
  for (const f of S.sources.folders || []) {
    const its = items.filter((it) => S.meta.get(it.feed)?.folder === f.name);
    if (!its.length) continue;
    const unread = its.filter((it) => !isRead(it.id)).length;
    html += `<div class="sect"><a href="#${esc('folder/' + f.name)}">${esc(f.name)}</a><span class="n" data-folder="${esc(f.name)}">${unread || ''}</span><a class="more" href="#${esc('folder/' + f.name)}">See all</a></div>`;
    html += its.slice(0, PER_SECTION).map(rowHtml).join('');
  }
  html += END_HTML;
  const y = window.scrollY;
  list.innerHTML = html;
  fixBodyLinks(list);
  if (keepScroll) window.scrollTo(0, y);
  observe();
}
// Keep each section's unread number in step as stories get read.
function updateSectionCounts() {
  const items = viewItems();
  document.querySelectorAll('#list .sect .n[data-folder]').forEach((n) => {
    const k = items.filter((it) => S.meta.get(it.feed)?.folder === n.dataset.folder && !isRead(it.id)).length;
    n.textContent = k || '';
  });
}
function rerenderRow(id) {
  const el = document.querySelector(`.row[data-id="${CSS.escape(id)}"]`);
  const it = S.byId.get(id);
  if (!el || !it) return;
  const tmp = document.createElement('div');
  tmp.innerHTML = rowHtml(it);
  const fresh = tmp.firstElementChild;
  el.replaceWith(fresh);
  fixBodyLinks(fresh);
  if (io && isUnreadView()) io.observe(fresh);
}

function barHeight() { return $('#bar').getBoundingClientRect().height; }
// Rows already above the top edge when the list is drawn (after a refresh, an
// undo, or a scroll restore) were never scrolled past by you, so never mark them.
let aboveAtRender = new Set();
function observe() {
  io?.disconnect(); moreIo?.disconnect();
  const top = barHeight();
  aboveAtRender = new Set([...document.querySelectorAll('#list .row')].filter((r) => r.getBoundingClientRect().bottom <= top + 1).map((r) => r.dataset.id));
  if (isUnreadView()) {
    io = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (e.isIntersecting) { aboveAtRender.delete(e.target.dataset.id); continue; }
        if (aboveAtRender.has(e.target.dataset.id)) continue;
        const top = e.rootBounds ? e.rootBounds.top : barHeight();
        if (e.boundingClientRect.bottom <= top + 1) {
          const id = e.target.dataset.id;
          if (!isRead(id)) { S.sessionRead.add(id); setRead(id, true); e.target.classList.add('read'); }
          io.unobserve(e.target);
        }
      }
      renderNav();
      if (isSectioned()) updateSectionCounts();
    }, { rootMargin: `-${Math.round(barHeight())}px 0px 0px 0px`, threshold: 0 });
    document.querySelectorAll('.row:not(.read)').forEach((r) => io.observe(r));
  }
  const more = $('#more');
  if (more) {
    moreIo = new IntersectionObserver((es) => {
      if (es.some((e) => e.isIntersecting)) { S.limit += 120; render({ keepScroll: true }); }
    }, { rootMargin: '800px' });
    moreIo.observe(more);
  }
}

/* ---------------- Actions ---------------- */
function toggleOpen(id, { scroll = false } = {}) {
  const prev = S.open;
  S.open = S.open === id ? null : id;
  S.sel = id;
  if (S.open && !isRead(id)) { S.sessionRead.add(id); setRead(id, true); }
  pinRow(id, () => {
    if (prev && prev !== id) rerenderRow(prev);
    rerenderRow(id);
  });
  document.querySelectorAll('.row.sel').forEach((r) => { if (r.dataset.id !== id) r.classList.remove('sel'); });
  if (scroll) document.querySelector(`.row[data-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'start' });
  renderNav();
  updateCloseUi();
}
/* ---------------- Closing a long article from anywhere ---------------- */
// While you're scrolled into an open story, a floating Close button and a
// sticky headline appear. Either one closes the story and brings the next
// story to the top so you can keep scrolling.
function closeOpenStory() {
  const id = S.open;
  if (!id) return;
  const sel = `.row[data-id="${CSS.escape(id)}"]`;
  const headlineVisible = (document.querySelector(sel)?.getBoundingClientRect().top ?? -1) >= barHeight() - 1;
  // Headline still on screen: just collapse in place, like tapping the headline.
  if (headlineVisible) return toggleOpen(id);
  S.open = null;
  rerenderRow(id);
  const row = document.querySelector(sel);
  updateCloseUi();
  if (!row) return;
  const next = row.nextElementSibling;
  const target = next && !next.classList.contains('end') ? next : row;
  window.scrollBy(0, target.getBoundingClientRect().top - barHeight());
}
let closeUiFrame = 0;
function updateCloseUi() {
  closeUiFrame = 0;
  const fab = $('#fclose'), head = $('#stickyhead');
  const row = S.open && document.querySelector(`.row[data-id="${CSS.escape(S.open)}"]`);
  let show = false, inStory = false;
  if (row) {
    const top = barHeight();
    const hit = row.querySelector('.hit').getBoundingClientRect();
    const r = row.getBoundingClientRect();
    inStory = r.bottom > top + 120 && r.top < innerHeight - 80; // the open story is on screen
    show = inStory && hit.bottom < top; // ...and its headline has scrolled away
  }
  fab.hidden = !inStory; // Close button: whenever an open story is on screen
  head.hidden = !show;   // sticky headline: once the real headline is gone
  // On wide screens, keep both next to the story column instead of the window edges.
  if (row && innerWidth >= 1100) {
    const lr = $('#list').getBoundingClientRect();
    fab.style.right = `${Math.max(16, innerWidth - lr.right + 24)}px`;
    head.style.left = `${lr.left}px`;
    head.style.right = `${Math.max(0, innerWidth - lr.right)}px`;
  } else {
    fab.style.right = head.style.left = head.style.right = '';
  }
  if (show && head.dataset.id !== S.open) {
    const it = S.byId.get(S.open);
    const m = S.meta.get(it?.feed);
    head.dataset.id = S.open;
    head.querySelector('.hs').textContent = m?.title || '';
    head.querySelector('.ht').textContent = it?.title || '';
  }
}
window.addEventListener('scroll', () => { if (!closeUiFrame) closeUiFrame = requestAnimationFrame(updateCloseUi); }, { passive: true });

function move(dir, openIt) {
  const rows = [...document.querySelectorAll('.row')];
  if (!rows.length) return;
  let i = rows.findIndex((r) => r.dataset.id === (S.sel || S.open));
  i = i < 0 ? 0 : Math.max(0, Math.min(rows.length - 1, i + dir));
  const id = rows[i].dataset.id;
  if (openIt) {
    if (S.open !== id) toggleOpen(id, { scroll: true });
    else document.querySelector(`.row[data-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'start' });
  } else {
    S.sel = id;
    rows.forEach((r) => r.classList.toggle('sel', r.dataset.id === id));
    rows[i].scrollIntoView({ block: 'nearest' });
  }
}
function markAll(olderThan = 0) {
  const cutoff = Date.now() - olderThan;
  const ids = viewItems().filter((it) => !isRead(it.id) && (!olderThan || it.published < cutoff)).map((it) => it.id);
  if (!ids.length) return toast(olderThan ? 'Nothing that old here' : 'Nothing to mark');
  ids.forEach((id) => setRead(id, true));
  S.sessionRead.clear(); S.open = null;
  render();
  window.scrollTo(0, 0);
  toast(`Marked ${ids.length} read`, 'Undo', () => { ids.forEach((id) => setRead(id, false)); render(); });
}

/* ---------------- Menus ---------------- */
const MENUS = {
  markall: () => [
    ['Mark all as read', () => markAll()],
    ['Older than 1 day', () => markAll(DAY)],
    ['Older than 1 week', () => markAll(7 * DAY)],
  ],
  more: () => {
    const m = S.meta.get(S.byId.get(S.menuItem)?.feed);
    return m ? [[`Unsubscribe from ${m.title}…`, () => askUnsub(m)]] : [['Source not found', () => {}]];
  },
  layout: () => [['titles', 'Title only'], ['magazine', 'Magazine'], ['cards', 'Cards']].map(([k, label]) => [
    label, () => { S.layout = k; store.set('reader.layout', k); S.limit = 120; render({ keepScroll: true }); }, S.layout === k,
  ]),
};
function openMenu(name, btn) {
  const m = $('#menu');
  if (!m.hidden && m.dataset.name === name) return closeMenu();
  const entries = MENUS[name]();
  m.dataset.name = name;
  m.innerHTML = entries.map(([label, , on], i) => `<button data-mi="${i}" role="menuitem"${on ? ' class="on"' : ''}>${esc(label)}${on ? '<span>✓</span>' : ''}</button>`).join('');
  m.onclick = (e) => { const b = e.target.closest('[data-mi]'); if (!b) return; closeMenu(); entries[+b.dataset.mi][1](); };
  m.hidden = false;
  const r = btn.getBoundingClientRect();
  m.style.top = `${r.bottom + 6}px`;
  m.style.right = `${Math.max(8, innerWidth - r.right)}px`;
  m.querySelector('button')?.focus();
}
function closeMenu() { $('#menu').hidden = true; }
document.addEventListener('click', (e) => { if (!e.target.closest('#menu, [data-act="markall"], [data-act="layout"], [data-act="more"]')) closeMenu(); }, true);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMenu(); });

let toastTimer;
function toast(msg, label, fn) {
  const t = $('#toast');
  t.innerHTML = `<span>${esc(msg)}</span>${label ? `<button>${esc(label)}</button>` : ''}`;
  t.hidden = false;
  if (fn) t.querySelector('button').onclick = () => { fn(); t.hidden = true; };
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, fn ? 6000 : 3500);
}

let reloading = false;
async function reload() {
  if (reloading) return; // ignore extra taps while one is running
  reloading = true;
  const btn = document.querySelector('[data-act="reload"]');
  btn.classList.add('spin');
  // Visible "working" state: progress bar under the top bar, list faded,
  // end-of-list button shows Refreshing…  Kept on screen at least 600 ms.
  document.body.classList.add('refreshing');
  document.querySelectorAll('.endbtn').forEach((b) => { b.disabled = true; b.innerHTML = '<span class="spinner"></span>Refreshing…'; });
  const minShow = new Promise((r) => setTimeout(r, 600));
  const before = new Set(S.items.map((it) => it.id));
  try {
    await saveState();
    // Check the sources first (unless that happened in the last 15 minutes),
    // and wait for it, so the result below includes what it found.
    let run = await latestRun();
    const busy = run && run.status !== 'completed';
    if (navigator.onLine && (busy || !run || Date.now() - Date.parse(run.created_at) > REFRESH_GAP)) {
      document.querySelectorAll('.endbtn').forEach((b) => { b.innerHTML = '<span class="spinner"></span>Checking sources…'; });
      toast('Checking sources…');
      run = busy ? await waitForRun(run.id) : await fetchNow();
    }
    S.pending = null; $('#newbar').hidden = true;
    await loadAll();
    await minShow;
    S.sessionRead.clear(); S.limit = 120; S.open = null;
    render();
    window.scrollTo({ top: 0 });
    const fresh = S.items.filter((it) => !before.has(it.id) && !isRead(it.id)).length;
    toast(fresh ? `${fresh} new ${fresh === 1 ? 'story' : 'stories'}` : `You’re up to date${run ? ' · checked ' + ago(run.updated_at || run.created_at) : ''}`);
    loadArticleIndex();
  } catch (e) { handleErr(e); }
  finally { btn.classList.remove('spin'); document.body.classList.remove('refreshing'); reloading = false; }
}
function ago(ts) {
  const m = Math.max(0, Math.round((Date.now() - Date.parse(ts)) / 60e3));
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`;
}
function handleErr(e) {
  console.error(e);
  if (e.status === 401) { toast('Your access key was rejected'); return showSetup('That key didn’t work. It may have expired.'); }
  if (e.status === 404) { toast('Can’t see the data repo with this key'); return; }
  if (e.network || !navigator.onLine) return toast('No connection: couldn’t reach GitHub');
  if (e.status === 429 || e.limited) return toast('GitHub’s limit reached. Try again in a few minutes');
  if (e.status === 403) return toast('Your key doesn’t have permission for that');
  if (e.status === 409 || e.status === 422) return toast('Clashed with a change from another device. Try again');
  if (e.status >= 500) return toast(`GitHub is having trouble (${e.status}). Try again soon`);
  toast(e.status ? `Couldn’t load from GitHub (${e.status})` : 'Something went wrong loading your stories');
}

/* ---------------- Sources ---------------- */
let draft = null;
function openSources() {
  draft = structuredClone(S.sources);
  draft.folders ||= [];
  renderSources();
  $('#src-status').textContent = '';
  $('#sources').showModal();
}
function renderSources() {
  const fsel = $('#add-folder');
  const names = draft.folders.map((f) => f.name);
  fsel.innerHTML = names.map((n) => `<option>${esc(n)}</option>`).join('') + '<option value="__new">New folder…</option>';
  let html = '';
  draft.folders.forEach((f, fi) => {
    html += `<div class="src-folder"><input value="${esc(f.name)}" data-rename="${fi}" aria-label="Folder name"></div>`;
    if (!f.feeds.length) html += '<div class="srow"><span></span><span class="u">Empty</span></div>';
    f.feeds.forEach((s, si) => {
      const m = S.meta.get(feedIdOf(s.url));
      const fav = favicon(m?.site || s.url);
      html += `<div class="srow">${fav ? `<img class="fav" src="${esc(fav)}" alt="">` : '<span></span>'}<div><div class="t">${esc(s.title || m?.title || host(s.url))}</div>${m?.error ? `<div class="e">${esc(m.error)}</div>` : `<div class="u">${esc(host(s.url))}</div>`}</div>
        <select data-move="${fi}:${si}" aria-label="Folder">${names.map((n) => `<option${n === f.name ? ' selected' : ''}>${esc(n)}</option>`).join('')}</select>
        <button class="icon" data-del="${fi}:${si}" aria-label="Remove">${ICON.x}</button></div>`;
    });
  });
  $('#src-list').innerHTML = html;
}
function folderNamed(name) {
  let f = draft.folders.find((x) => x.name === name);
  if (!f) { f = { name, feeds: [] }; draft.folders.push(f); }
  return f;
}
async function saveSources(note) {
  draft.folders = draft.folders.filter((f) => f.feeds.length || draft.folders.length === 1);
  $('#src-status').textContent = 'Saving…';
  try {
    const latest = await getWithSha('sources.json', { folders: [] });
    S.sourcesSha = await put('sources.json', draft, latest.sha, note || 'Update sources');
    S.sources = structuredClone(draft);
    await hashFeedIds();
    buildMeta();
    renderSources();
    render({ keepScroll: true });
    $('#src-status').textContent = 'Saved. New feeds appear in a minute or two.';
    setTimeout(() => loadAll({ quiet: true }).catch(() => {}), 90000);
    return true;
  } catch (e) {
    $('#src-status').textContent = 'Couldn’t save.';
    handleErr(e);
    return false;
  }
}

// Unsubscribe from an open story's "…" menu, always behind a confirm step.
let unsubTarget = null;
function askUnsub(m) {
  unsubTarget = m;
  $('#unsub-name').textContent = m.title;
  $('#unsub').showModal();
  $('#unsub-cancel').focus();
}
$('#unsub-cancel').addEventListener('click', () => $('#unsub').close());
$('#unsub-go').addEventListener('click', async () => {
  const m = unsubTarget;
  if (!m) return;
  const go = $('#unsub-go');
  go.disabled = true; go.textContent = 'Unsubscribing…';
  draft = structuredClone(S.sources);
  for (const f of draft.folders || []) f.feeds = f.feeds.filter((s) => feedIdOf(s.url) !== m.id);
  const ok = await saveSources(`Remove ${host(m.url)}`);
  go.disabled = false; go.textContent = 'Unsubscribe';
  $('#unsub').close();
  if (ok) { if (S.open && S.byId.get(S.open)?.feed === m.id) S.open = null; render({ keepScroll: true }); toast(`Unsubscribed from ${m.title}`); }
});
function exportOpml() {
  const x = (s) => esc(s);
  let body = '';
  for (const f of S.sources.folders || []) {
    body += `  <outline text="${x(f.name)}" title="${x(f.name)}">\n`;
    for (const s of f.feeds) { const m = S.meta.get(feedIdOf(s.url)); body += `    <outline type="rss" text="${x(m?.title || s.title || '')}" title="${x(m?.title || s.title || '')}" xmlUrl="${x(s.url)}" htmlUrl="${x(m?.site || '')}"/>\n`; }
    body += '  </outline>\n';
  }
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<opml version="2.0">\n <head><title>Reader subscriptions</title></head>\n <body>\n${body} </body>\n</opml>\n`;
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([xml], { type: 'text/x-opml' }));
  a.download = 'reader.opml';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
function importOpml(text) {
  const doc = new DOMParser().parseFromString(text, 'text/xml');
  const body = doc.querySelector('body');
  if (!body) throw new Error('Not an OPML file');
  const have = new Set(draft.folders.flatMap((f) => f.feeds.map((s) => s.url.trim())));
  let added = 0;
  const walk = (el, folder) => {
    for (const o of el.children) {
      if (o.tagName !== 'outline') continue;
      const url = o.getAttribute('xmlUrl');
      if (url) {
        if (!have.has(url.trim())) { folderNamed(folder).feeds.push({ title: o.getAttribute('title') || o.getAttribute('text') || '', url: url.trim() }); have.add(url.trim()); added++; }
      } else walk(o, o.getAttribute('title') || o.getAttribute('text') || folder);
    }
  };
  walk(body, 'Imported');
  return added;
}

/* ---------------- Swipes: left = mark read, right = star ---------------- */
{
  const list = $('#list');
  let sw = null, suppressClick = false;
  const threshold = (row) => Math.min(110, row.offsetWidth * 0.3);
  const cleanup = (s, animate = true) => {
    s.row.style.transition = animate ? 'transform .2s ease' : 'none';
    s.row.style.transform = '';
    s.row.classList.remove('swiping');
    const bg = s.bg;
    setTimeout(() => bg?.remove(), animate ? 220 : 0);
  };
  list.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1 || S.view === 'recent') return;
    const row = e.target.closest('.row');
    // No swiping inside the reading pane (sideways iPhone Duo).
    if (!row || e.target.closest('a, .actions') || (e.target.closest('.reading') && getComputedStyle(e.target.closest('.reading')).position === 'fixed')) return;
    const t = e.touches[0];
    sw = { row, x0: t.clientX, y0: t.clientY, dx: 0, dir: 0, bg: null };
  }, { passive: true });
  list.addEventListener('touchmove', (e) => {
    if (!sw) return;
    const t = e.touches[0];
    const dx = t.clientX - sw.x0, dy = t.clientY - sw.y0;
    if (!sw.dir) {
      if (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy) * 1.3) {
        const dir = dx < 0 ? -1 : 1;
        if (dir < 0 && !canSwipe()) { sw = null; return; }
        sw.dir = dir;
        const starred = S.starred.has(sw.row.dataset.id);
        const bg = document.createElement('div');
        bg.className = 'swipe-bg ' + (dir < 0 ? 'left' : 'right');
        bg.innerHTML = dir < 0 ? '<span>Read</span>' : `<span>${starred ? 'Unstar' : 'Star'}</span>`;
        bg.style.top = sw.row.offsetTop + 'px';
        bg.style.height = sw.row.offsetHeight + 'px';
        if (S.layout === 'cards') { bg.style.left = sw.row.offsetLeft + 'px'; bg.style.width = sw.row.offsetWidth + 'px'; bg.style.right = 'auto'; bg.style.borderRadius = '12px'; }
        list.appendChild(bg);
        sw.bg = bg;
        sw.row.classList.add('swiping');
        sw.row.style.transition = 'none';
      } else if (Math.abs(dy) > 10) { sw = null; return; }
      else return;
    }
    e.preventDefault();
    sw.dx = sw.dir < 0 ? Math.min(0, dx) : Math.max(0, dx);
    sw.row.style.transform = `translateX(${sw.dx}px)`;
    sw.bg.classList.toggle('go', Math.abs(sw.dx) > threshold(sw.row));
  }, { passive: false });
  list.addEventListener('touchend', () => {
    if (!sw) return;
    const s = sw; sw = null;
    if (!s.dir) return;
    suppressClick = true;
    setTimeout(() => { suppressClick = false; }, 350);
    const id = s.row.dataset.id;
    if (Math.abs(s.dx) < threshold(s.row)) return cleanup(s);
    if (s.dir > 0) {
      // Star / unstar, then spring back.
      const on = !S.starred.has(id);
      setStar(id, on);
      cleanup(s);
      setTimeout(() => rerenderRow(id), 220);
      if (S.view === 'starred' && !on) setTimeout(() => render({ keepScroll: true }), 240);
      return toast(on ? 'Starred' : 'Removed from Starred', 'Undo', () => { setStar(id, !on); rerenderRow(id); if (S.view === 'starred') render({ keepScroll: true }); });
    }
    const { row, bg } = s;
    row.style.transition = 'transform .18s ease';
    row.style.transform = 'translateX(-105%)';
    setTimeout(() => {
      const h = row.offsetHeight;
      for (const el of [row, bg]) { el.style.height = h + 'px'; el.style.overflow = 'hidden'; }
      requestAnimationFrame(() => {
        for (const el of [row, bg]) { el.style.transition = 'height .2s ease, opacity .2s'; el.style.height = '0px'; el.style.opacity = '0'; }
        row.style.borderBottomWidth = '0';
      });
      setTimeout(() => {
        io?.unobserve(row);
        row.remove(); bg.remove();
        if (S.open === id) S.open = null;
        document.querySelectorAll('#list .day').forEach((d) => { const n = d.nextElementSibling; if (!n || !n.classList.contains('row')) d.remove(); });
        if (!document.querySelector('#list .row')) render();
      }, 230);
    }, 180);
    setRead(id, true);
    S.sessionRead.delete(id);
    renderNav();
    toast('Marked read', 'Undo', () => { setRead(id, false); render({ keepScroll: true }); });
  });
  list.addEventListener('touchcancel', () => { if (sw?.dir) cleanup(sw); sw = null; });
  list.addEventListener('click', (e) => { if (suppressClick) { e.stopPropagation(); e.preventDefault(); } }, true);
}

/* ---------------- Fetch when the app opens ---------------- */
// GitHub fetches hourly from 6 AM to 11 PM Pacific on its own.
let autoFetchWarned = false;
// Fetch on open or refresh, unless a fetch (scheduled, or from any device)
// started within the last hour.
const FETCH_GAP = 60 * 60e3;
// Tapping Refresh checks the sources if they haven't been checked in 15 min.
// (GitHub bills each check as a minute; this keeps well inside the free 2,000.)
const REFRESH_GAP = 15 * 60e3;
async function latestRun() {
  try { return (await gh('/actions/workflows/fetch.yml/runs?per_page=1')).workflow_runs?.[0] || null; }
  catch { return null; }
}
async function lastFetchAt() {
  const run = await latestRun();
  return Math.max(store.get('reader.lastDispatch', 0), run ? Date.parse(run.created_at) || 0 : 0);
}
// Wait for a fetch run to finish (a run takes about 30 s; give up after 2 min).
async function waitForRun(id) {
  const until = Date.now() + 120e3;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 4000));
    try { const run = await gh(`/actions/runs/${id}`); if (run.status === 'completed') return run; } catch {}
  }
  return null;
}
// Start a fetch now and wait for it. Returns the finished run, or null.
async function fetchNow() {
  const asked = Date.now() - 5000;
  store.set('reader.lastDispatch', Date.now());
  try { await gh('/actions/workflows/fetch.yml/dispatches', { method: 'POST', body: { ref: 'main' } }); }
  catch (e) {
    if (e.status === 403 && !autoFetchWarned) { autoFetchWarned = true; toast('To check sources, your key needs Actions: Read and write'); }
    return null;
  }
  // The new run takes a few seconds to show up in the list.
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, 2500));
    const run = await latestRun();
    if (run && Date.parse(run.created_at) >= asked) return run.status === 'completed' ? run : waitForRun(run.id);
  }
  return null;
}
async function autoFetch() {
  if (!navigator.onLine) return;
  if (Date.now() - store.get('reader.lastDispatch', 0) < FETCH_GAP) return;
  if (Date.now() - (await lastFetchAt()) < FETCH_GAP) return;
  const btn = document.querySelector('[data-act="reload"]');
  btn.classList.add('spin');
  const run = await fetchNow();
  btn.classList.remove('spin');
  if (run && !reloading) { try { await loadAll({ quiet: true }); loadArticleIndex(); } catch {} }
}

/* ---------------- Offline reading ---------------- */
// The service worker keeps the last copy of everything the app loads.
// Here we also pull full articles for unread stories so they're on hand offline.
async function loadArticleIndex() {
  try {
    const ids = JSON.parse(await gh('/contents/_index.json?ref=articles', { raw: true }));
    S.articleIndex = new Set(ids);
    if (S.open && !S.articles.has(S.open)) rerenderRow(S.open);
    prefetchArticles();
  } catch {}
}
let prefetching = false;
async function prefetchArticles() {
  if (prefetching || !S.articleIndex || !navigator.onLine) return;
  prefetching = true;
  const todo = S.items.filter((it) => !isRead(it.id) && S.articleIndex.has(it.id) && !S.articles.has(it.id)).slice(0, 120);
  let i = 0;
  await Promise.all([0, 1, 2].map(async () => {
    while (i < todo.length) {
      const it = todo[i++];
      try { S.articles.set(it.id, JSON.parse(await gh(`/contents/${encodeURIComponent(it.id)}.json?ref=articles`, { raw: true }))); } catch {}
    }
  }));
  // Feed text for unread stories without a full article, so they read offline too.
  const need = new Set(S.items.filter((it) => it.t && !isRead(it.id) && !S.articles.has(it.id) && !S.text.has(it.id)).map((it) => it.id[0]));
  for (const c of need) await loadShard(c);
  prefetching = false;
}
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});

/* ---------------- Setup ---------------- */
function showSetup(msg) {
  $('#app').hidden = true;
  $('#setup').hidden = false;
  if (cfg?.repo) $('#f-repo').value = cfg.repo;
  const err = $('#setup-err');
  err.hidden = !msg; err.textContent = msg || '';
}
$('#setup-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const token = $('#f-token').value.trim(), repo = $('#f-repo').value.trim().replace(/^https:\/\/github\.com\//, '').replace(/\/$/, '');
  const btn = e.target.querySelector('button');
  btn.disabled = true;
  try {
    await gh('', { token, repo });
    store.set('reader.cfg', { token, repo });
    location.reload();
  } catch (err) {
    showSetup(err.status === 401 ? 'That key didn’t work.' : err.status === 404 ? 'This key can’t see that repo.' : 'Couldn’t reach GitHub.');
  } finally { btn.disabled = false; }
});

/* ---------------- Events ---------------- */
function route() {
  const v = parseView(location.hash);
  if (v !== S.view) {
    S.view = v; S.open = null; S.sel = null; S.limit = 120; S.sessionRead.clear();
    render(); window.scrollTo(0, 0);
  }
  document.body.classList.remove('drawer'); $('#scrim').hidden = true;
}
window.addEventListener('hashchange', route);

document.addEventListener('click', (e) => {
  const t = e.target.closest('[data-act],[data-fold]');
  if (!t) return;
  if (t.dataset.fold != null) {
    const n = t.dataset.fold;
    S.openFolders.has(n) ? S.openFolders.delete(n) : S.openFolders.add(n);
    store.set('reader.openFolders', [...S.openFolders]);
    return renderNav();
  }
  const row = t.closest('.row');
  const id = row?.dataset.id;
  switch (t.dataset.act) {
    case 'toggle': toggleOpen(id); break;
    case 'star': setStar(id, !S.starred.has(id)); rerenderRow(id); break;
    case 'unread': {
      const r = !isRead(id);
      setRead(id, r);
      if (!r) S.sessionRead.add(id);
      rerenderRow(id); renderNav();
      break;
    }
    case 'orig': if (!isRead(id)) { S.sessionRead.add(id); setRead(id, true); renderNav(); } break;
    case 'menu': document.body.classList.add('drawer'); $('#scrim').hidden = false; break;
    case 'reload': reload(); break;
    case 'closestory': closeOpenStory(); break;
    case 'markall': openMenu('markall', t); break;
    case 'layout': openMenu('layout', t); break;
    case 'more': S.menuItem = id; openMenu('more', t); break;
    case 'sources': openSources(); break;
    case 'settings':
      $('#set-repo').textContent = cfg.repo;
      $('#set-last').textContent = S.newestSeen ? new Date(S.newestSeen).toLocaleString() : '—';
      $('#set-theme').value = store.get('reader.theme', '') || '';
      $('#settings').showModal();
      break;
  }
});
// Theme: '' follows the system (Paper / Night); otherwise pinned.
function applyTheme(t) {
  if (t) document.documentElement.dataset.theme = t; else delete document.documentElement.dataset.theme;
  const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
  document.querySelectorAll('meta[name="theme-color"]').forEach((m) => { if (t) m.setAttribute('content', bg); else m.setAttribute('content', m.media.includes('dark') ? '#121212' : '#fbfaf7'); });
}
applyTheme(store.get('reader.theme', '') || '');
$('#set-theme').addEventListener('change', (e) => { store.set('reader.theme', e.target.value); applyTheme(e.target.value); });
$('#scrim').addEventListener('click', () => { document.body.classList.remove('drawer'); $('#scrim').hidden = true; });
$('#newbar').addEventListener('click', () => { applyPending(); window.scrollTo(0, 0); });
$('#signout').addEventListener('click', () => { store.del('reader.cfg'); location.reload(); });

$('#add-form').addEventListener('change', (e) => {
  if (e.target.id !== 'add-folder' || e.target.value !== '__new') return;
  const input = document.createElement('input');
  input.placeholder = 'Folder name'; input.id = 'add-folder-new'; input.required = true;
  e.target.replaceWith(input); input.focus();
});
$('#add-form').addEventListener('submit', (e) => {
  e.preventDefault();
  let url = $('#add-url').value.trim();
  if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
  const nf = $('#add-folder-new');
  const folder = (nf ? nf.value.trim() : $('#add-folder').value) || 'Unsorted';
  if (nf) { const sel = document.createElement('select'); sel.id = 'add-folder'; sel.setAttribute('aria-label', 'Folder'); nf.replaceWith(sel); }
  if (draft.folders.some((f) => f.feeds.some((s) => s.url === url))) { $('#src-status').textContent = 'Already added.'; return; }
  folderNamed(folder).feeds.push({ title: '', url });
  $('#add-url').value = '';
  saveSources(`Add ${host(url)}`);
});
$('#src-list').addEventListener('click', (e) => {
  const b = e.target.closest('[data-del]');
  if (!b) return;
  const [fi, si] = b.dataset.del.split(':').map(Number);
  const [gone] = draft.folders[fi].feeds.splice(si, 1);
  saveSources(`Remove ${host(gone.url)}`);
});
$('#src-list').addEventListener('change', (e) => {
  const mv = e.target.closest('[data-move]');
  if (mv) {
    const [fi, si] = mv.dataset.move.split(':').map(Number);
    const [feed] = draft.folders[fi].feeds.splice(si, 1);
    folderNamed(mv.value).feeds.push(feed);
    return saveSources('Move feed');
  }
  const rn = e.target.closest('[data-rename]');
  if (rn) {
    const name = rn.value.trim();
    const f = draft.folders[+rn.dataset.rename];
    if (!name || name === f.name) { rn.value = f.name; return; }
    if (draft.folders.some((x) => x.name === name)) { const into = folderNamed(name); into.feeds.push(...f.feeds); draft.folders.splice(+rn.dataset.rename, 1); }
    else f.name = name;
    saveSources('Rename folder');
  }
});
$('#opml-in').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    const n = importOpml(await file.text());
    if (!n) { $('#src-status').textContent = 'No new feeds in that file.'; return; }
    renderSources();
    await saveSources(`Import ${n} feeds from OPML`);
  } catch { $('#src-status').textContent = 'Couldn’t read that file.'; }
});
$('#opml-out').addEventListener('click', exportOpml);

document.addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.target.closest('input, select, textarea') || document.querySelector('dialog[open]')) return;
  const id = S.open || S.sel;
  const k = e.key;
  if (k === 'j') move(1, true);
  else if (k === 'k') move(-1, true);
  else if (k === 'n') move(1, false);
  else if (k === 'p') move(-1, false);
  else if ((k === 'o' || k === 'Enter') && S.sel) toggleOpen(S.sel, { scroll: true });
  else if (k === 'v' && id) { const it = S.byId.get(id); if (safeUrl(it?.link)) { window.open(it.link, '_blank', 'noopener'); if (!isRead(id)) { setRead(id, true); S.sessionRead.add(id); rerenderRow(id); renderNav(); } } }
  else if (k === 's' && id) { setStar(id, !S.starred.has(id)); rerenderRow(id); }
  else if (k === 'm' && id) { const r = !isRead(id); setRead(id, r); S.sessionRead.add(id); rerenderRow(id); renderNav(); }
  else if (k === 'A' && e.shiftKey) markAll();
  else if (k === 'r') reload();
  else return;
  e.preventDefault();
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') saveState();
  else if (cfg) { loadAll({ quiet: true }).catch(() => {}); autoFetch(); }
});
window.addEventListener('pagehide', () => saveState());
window.addEventListener('online', () => { saveState(); autoFetch(); });
setInterval(() => { if (document.visibilityState === 'visible') loadAll({ quiet: true }).catch(() => {}); }, 5 * 60e3);

/* ---------------- Self-update ---------------- */
// Home-screen apps hold onto old files. On open, compare against version.json
// (never cached) and reload with a fresh URL when a newer build is out.
const APP_VERSION = '30';
async function checkUpdate() {
  try {
    const r = await fetch(`version.json?t=${Date.now()}`, { cache: 'no-store' });
    const { version } = await r.json();
    if (version && version !== APP_VERSION && store.get('reader.triedVersion') !== version) {
      store.set('reader.triedVersion', version); // never loop if a reload doesn't help
      await saveState();
      location.replace(`${location.pathname}?v=${encodeURIComponent(version)}${location.hash}`);
    }
  } catch {}
}
checkUpdate();
let hiddenAt = 0;
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') hiddenAt = Date.now();
  else if (hiddenAt && Date.now() - hiddenAt > 30 * 60e3) checkUpdate();
});

/* ---------------- Start ---------------- */
try { history.scrollRestoration = 'manual'; } catch {}
(async () => {
  if (!cfg?.token) return showSetup();
  $('#app').hidden = false;
  $('#list').innerHTML = Array.from({ length: 8 }, () => '<div class="skel"><i style="width:30%"></i><i style="width:80%"></i><i style="width:60%"></i></div>').join('');
  S.view = parseView(location.hash);
  restorePending();
  try {
    await loadAll(); render(); loadArticleIndex(); autoFetch();
    if (S.adds.read.size || S.removes.read.size || S.adds.star.size || S.removes.star.size) queueSave(1000);
  }
  catch (e) { handleErr(e); $('#list').innerHTML = '<div class="empty">Couldn’t load your feed. Try refresh.</div>'; }
})();
}
