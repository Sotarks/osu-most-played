// ==UserScript==
// @name         osu!web - BetterMapsData
// @namespace    osu-most-played
// @author       Sotarks
// @icon         https://osu.ppy.sh/favicon.ico
// @version      1.7.0
// @description  Replaces the osu! home "Popular Beatmaps" with the most played maps and top mappers (data by stats.osuck.net), and adds a game mode filter to "New Ranked Beatmaps".
// @match        https://osu.ppy.sh/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_listValues
// @grant        GM_deleteValue
// @connect      stats.osuck.net
// @run-at       document-idle
// @noframes
// @homepageURL  https://github.com/Sotarks/osu-most-played
// @supportURL   https://github.com/Sotarks/osu-most-played/issues
// @updateURL    https://raw.githubusercontent.com/Sotarks/osu-most-played/main/osu-most-played.user.js
// @downloadURL  https://raw.githubusercontent.com/Sotarks/osu-most-played/main/osu-most-played.user.js
// ==/UserScript==

(function () {
  'use strict';

  // ---------- Config ----------
  const SHOW = 5;                         // rows shown by default
  const SHOW_MORE = 20;                   // rows shown after the 1st "see more" click
  const CACHE_MS = 60 * 60 * 1000;        // the shown day is re-checked every hour
  const MIN_GAP_MS = 1000;                // at least 1s between two requests to the API (it answers 429 to bursts)
  const BASE = 'https://stats.osuck.net/3280cd38-d1e1-4a9a-9037-a25cf48be852';
  const OSUCK_URL = 'https://stats.osuck.net/beatmaps'; // "see more ↗" opens the full list here
  const TITLE = 'Beatmaps & Mappers';     // replaces "Popular Beatmaps"

  // osu-web ruleset -> API mode (API modes: 'osu' | 'catch' | 'mania' | 'taiko')
  const RULESET_MODES = {
    osu: 'osu',
    taiko: 'taiko',
    fruits: 'catch',
    mania: 'mania',
  };

  const VIEWS = [
    { id: 'popular', label: 'favourites' },
    { id: 'plays', label: 'playcount' },
    { id: 'mappers', label: 'mappers' },
  ];

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ---------- Fetch + parse the API ----------
  let nextSlot = 0;
  async function apiPost(url) {
    const wait = nextSlot - Date.now();
    nextSlot = Math.max(Date.now(), nextSlot) + MIN_GAP_MS;
    if (wait > 0) await sleep(wait);
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'POST',
        url,
        headers: {
          'Content-Type': 'application/json',
          'Referer': location.href,
        },
        timeout: 20000,
        onload: (r) => (r.status === 200 ? resolve(r.responseText) : reject(new Error('HTTP ' + r.status))),
        onerror: () => reject(new Error('network error')),
        ontimeout: () => reject(new Error('timeout')),
      });
    });
  }

  // The API answers JSON: an array of rows.
  function parseData(type, rows) {
    if (!Array.isArray(rows)) throw new Error('unexpected API format');
    if (type === 'mappers')
      return rows.map((r) => ({ id: +r[0], name: r[1], diffs: +r[2], plays: +r[3] }));
    // shortcut: the JSON API has no featured artist column yet; r[5] is where osuck's HTML page puts it (1/0).
    // Update the index once ck adds it to the API.
    return rows.map((r) => ({ id: +r[0], title: r[1], creator: r[2], plays: +r[3], fa: +r[5] === 1 }));
  }

  // ---------- Cache (one entry per API mode and per day) ----------
  // Key format: osuck4:<mode>:<type>:<today|yesterday>. Each entry also stores the real date it was
  // fetched for, so a list cached before the day switch is never shown under the new day's name.
  const PREFIX = 'osuck4:';

  // real date behind "today"/"yesterday". osuck's day switches at 08:20 UTC (same rule as its site).
  function dayStamp(day) {
    const n = new Date();
    if (n.getUTCHours() < 8 || (n.getUTCHours() === 8 && n.getUTCMinutes() <= 20)) n.setUTCDate(n.getUTCDate() - 1);
    if (day === 'yesterday') n.setUTCDate(n.getUTCDate() - 1);
    return n.toISOString().slice(0, 10);
  }
  function modeOf(ruleset) {
    return RULESET_MODES[ruleset] || 'osu';
  }
  // the tab of the open view; only that tab is ever requested
  const typeOf = (view) => (view === 'mappers' ? 'mappers' : 'plays');
  const keyOf = (mode, type, day) => `${PREFIX}${mode}:${type}:${day}`;

  function isFresh(mode, type, day) {
    const c = GM_getValue(keyOf(mode, type, day), null);
    return !!c && c.stamp === dayStamp(day) && Date.now() - c.t < CACHE_MS;
  }

  // ---------- Rank history (for ▲ / ▼ / NEW / –) ----------
  // shortcut: the API only serves today/yesterday, so the day before comes from the user's own past visits
  // (complete days only). No arrows until the home page was opened two days in a row.
  // Replace with an API request once ck adds a date parameter.
  const RANK_DAYS = 7;
  const rankKey = (mode, type, date) => `${PREFIX}rank:${mode}:${type}:${date}`;
  const prevDate = (date) => new Date(Date.parse(date) - 864e5).toISOString().slice(0, 10);

  // Map(id -> rank) of the day before the shown one, or null if that day was never cached
  function prevRanks(mode, type, day) {
    const ids = GM_getValue(rankKey(mode, type, prevDate(dayStamp(day))), null);
    return ids ? new Map(ids.map((id, i) => [id, i])) : null;
  }

  // delete the legacy osuck cache, old date-based cache keys and rank history older than RANK_DAYS
  function pruneCache() {
    const oldest = new Date(Date.now() - RANK_DAYS * 864e5).toISOString().slice(0, 10);
    for (const k of GM_listValues()) {
      const rank = k.startsWith(PREFIX + 'rank:');
      if (k.startsWith(PREFIX) && !(rank && k.slice(-10) < oldest)) continue;
      GM_deleteValue(k);
    }
  }

  // in-flight requests, so the same list is never fetched twice at the same time
  const inflight = new Map();

  function fetchOne(mode, type, day) {
    const key = keyOf(mode, type, day);
    if (isFresh(mode, type, day)) return Promise.resolve(GM_getValue(key).d);
    if (inflight.has(key)) return inflight.get(key);

    const params = new URLSearchParams({ t: type, m: mode });
    if (day === 'yesterday') params.set('d', 'yesterday');
    const url = BASE + '?' + params.toString();
    const stamp = dayStamp(day);

    const p = (async () => {
      let d;
      try {
        d = parseData(type, JSON.parse(await apiPost(url)));
      } catch (e) {
        // the API answers 429 when requests come too fast: wait and retry once
        await sleep(/429/.test(e.message) ? 8000 : 1500);
        d = parseData(type, JSON.parse(await apiPost(url)));
      }
      GM_setValue(key, { t: Date.now(), stamp, d });
      if (day === 'yesterday') GM_setValue(rankKey(mode, type, stamp), sortRows(d).map((r) => r.id));
      return d;
    })().finally(() => inflight.delete(key));

    inflight.set(key, p);
    return p;
  }

  const typeFresh = (ruleset, day, type) => isFresh(modeOf(ruleset), type, day);

  // cached data of a day/tab, available right now without any request
  // (null if missing, or if it belongs to another date than the one shown now)
  function peek(ruleset, day, type) {
    const c = GM_getValue(keyOf(modeOf(ruleset), type, day), null);
    return c && c.stamp === dayStamp(day) ? c.d : null;
  }

  // ---------- Rendering ----------
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (n) => (+n || 0).toLocaleString('en-US');

  // skeleton rows shown while a day is being loaded (nothing cached yet)
  const skel = (n) => Array.from({ length: n }, () => '<div class="osm-skel"></div>').join('');
  const sortRows = (rows) => [...rows].sort((a, b) => b.plays - a.plays);

  function splitTitle(full) {
    const i = full.indexOf(' - ');
    return i < 0 ? { artist: '', title: full } : { artist: full.slice(0, i), title: full.slice(i + 3) };
  }

  // ▲3 / ▼2 / NEW / – compared with the day before (nothing if that day isn't known)
  function deltaHtml(id, rank, prev) {
    if (!prev) return '';
    const p = prev.get(id);
    if (p === undefined) return '<span class="osm-delta osm-new" title="Not in the previous day\'s list">NEW</span>';
    const d = p - rank;
    if (d > 0) return `<span class="osm-delta osm-up" title="Day before: #${p + 1}">▲${d}</span>`;
    if (d < 0) return `<span class="osm-delta osm-down" title="Day before: #${p + 1}">▼${-d}</span>`;
    return '<span class="osm-delta osm-same" title="Same rank as the day before">–</span>';
  }

  function card({ href, cover, cover2x, coverClass = '', title, sub, by, count, coverId = 0, delta = '' }) {
    const bg = `--bg-default: var(--bg-default-${coverId % 6}); --bg: url('${cover}'); --bg-2x: url('${cover2x || cover}');`;
    return `
      <a class="user-home-beatmapset" href="${href}">
        <div class="beatmapset-cover beatmapset-cover--home ${coverClass}" style="${bg}"></div>
        <div class="user-home-beatmapset__meta">
          <div class="user-home-beatmapset__title-container">
            <div class="user-home-beatmapset__title u-ellipsis-overflow">${title}</div>
          </div>
          <div class="user-home-beatmapset__artist u-ellipsis-overflow">${esc(sub)}</div>
          <div class="user-home-beatmapset__creator u-ellipsis-overflow">
            ${by}
            <span class="user-home-beatmapset__playcount"><span class="fas fa-play"></span> ${fmt(count)}</span>
            ${delta}
          </div>
        </div>
        <div class="user-home-beatmapset__chevron"><i class="fas fa-chevron-right"></i></div>
      </a>`;
  }

  function renderMaps(maps, n, prev) {
    return maps.slice(0, n).map((m, i) => {
      const { artist, title } = splitTitle(m.title);
      const c = `https://assets.ppy.sh/beatmaps/${m.id}/covers/list`;
      return card({
        href: `/beatmapsets/${m.id}`,
        cover: `${c}.jpg`, cover2x: `${c}@2x.jpg`, coverId: m.id,
        title: (m.fa ? '<span class="osm-fa" title="Featured Artist">FA</span>' : '') + esc(title),
        sub: artist,
        by: `by <span>${esc(m.creator)}</span>`,
        count: m.plays,
        delta: deltaHtml(m.id, i, prev),
      });
    }).join('');
  }

  function renderMappers(mappers, n, prev) {
    return mappers.slice(0, n).map((u, i) => card({
      href: `/users/${u.id}`,
      cover: `https://a.ppy.sh/${u.id}`, coverClass: 'osm-avatar', coverId: u.id,
      title: esc(u.name),
      sub: `#${i + 1}`,
      by: `<span>${fmt(u.diffs)} diffs</span>`,
      count: u.plays,
      delta: deltaHtml(u.id, i, prev),
    })).join('');
  }

  // ---------- Home page integration ----------
  // always opens on "playcount" (the last choice is not remembered)
  let view = 'plays';
  // footer date state: true = yesterday (default, full UTC day), false = today; click the date to switch
  let dayFlip = true;
  // "see more" stage per view: 1st click shows 20 rows, 2nd opens the full list
  const expanded = {};

  function injectStyle() {
    if (document.getElementById('osm-style')) return;
    const st = document.createElement('style');
    st.id = 'osm-style';
    st.textContent = `
      .osm-toggle { display:flex; gap:4px; margin:0 0 8px; font-size:12px; font-weight:600; }
      .osm-toggle button { flex:1; white-space:nowrap; border:0; border-radius:10px; padding:3px 8px; cursor:pointer;
        background:hsl(var(--hsl-b4, 333 18% 20%)); color:hsl(var(--hsl-c2, 333 40% 80%)); }
      .osm-toggle button.osm-active { background:hsl(var(--hsl-h1, 333 100% 70%)); /* osu! theme accent */ color:hsl(var(--hsl-b6, 333 18% 10%)); }
      .osm-hide-native .js-popular-beatmapsets-panel, .osm-panel[hidden] { display:none !important; }
      .osm-panel .beatmapset-cover.osm-avatar { background-size:cover; background-position:center; }
      .osm-panel .osm-msg { padding:10px 0; opacity:.7; }
      .osm-skel { height:60px; margin:6px 0; border-radius:8px;
        background:hsl(var(--hsl-b4, 333 18% 20%)); animation:osm-pulse 1.2s ease-in-out infinite; }
      @keyframes osm-pulse { 50% { opacity:.4; } }
      .osm-footer { display:flex; justify-content:space-between; align-items:center; gap:8px; }
      .osm-more { border:0; background:none; padding:0; cursor:pointer; color:hsl(var(--hsl-l1, 200 100% 70%)); font:inherit; }
      .osm-more .fas { font-size:9px; margin-left:3px; }
      .osm-more:hover { text-decoration:underline; }
      .osm-sep { margin:0 6px; opacity:.5; }
      .osm-credit { font-size:11px; opacity:.6; white-space:nowrap; cursor:pointer; }
      .osm-credit:hover { opacity:1; }
      .osm-fa { display:inline-block; margin-right:4px; padding:0 4px; border-radius:4px; font-size:10px; line-height:14px;
        vertical-align:middle; background:#7ad0f5; color:#10232b; font-weight:700; }
      .osm-delta { margin-left:6px; font-size:10px; font-weight:700; }
      .osm-up { color:#8fe86b; } .osm-down { color:#ff7a7a; } .osm-new { color:#ffd966; } .osm-same { opacity:.45; }
      .osm-new-on > .user-home-beatmapset { display:none !important; }
      .osm-new-list > .osm-skel { margin:0 0 6px; }
    `;
    document.head.appendChild(st);
  }

  // full list on osuck, on the open tab (playcount / mappers) and mode
  function osuckUrl(ruleset) {
    const params = new URLSearchParams();
    if (view === 'mappers') params.set('t', 'mappers');
    const mode = modeOf(ruleset);
    if (mode !== 'osu') params.set('m', mode);
    const qs = params.toString();
    return OSUCK_URL + (qs ? '?' + qs : '') + '#table';
  }

  function activeRuleset(root) {
    const btn = root.querySelector('.js-popular-beatmapsets-ruleset.js-is-active');
    return (btn && btn.dataset.popularRuleset) || 'osu';
  }

  let renderToken = 0;
  async function render(root) {
    const panel = root.querySelector('.osm-panel');
    root.querySelectorAll('.osm-toggle button').forEach((b) => b.classList.toggle('osm-active', b.dataset.view === view));
    if (view === 'popular') {
      root.classList.remove('osm-hide-native');
      panel.hidden = true;
      return;
    }
    root.classList.add('osm-hide-native');
    panel.hidden = false;

    const token = ++renderToken;
    const ruleset = activeRuleset(root);
    const day = dayFlip ? 'yesterday' : 'today';
    const type = typeOf(view);
    const n = expanded[view] ? SHOW_MORE : SHOW;   // amount of visible items

    // draw from cache; returns false if the shown tab isn't cached yet
    const show = () => {
      const rows = peek(ruleset, day, type);
      if (!rows) return false;
      const data = sortRows(rows);
      const prev = prevRanks(modeOf(ruleset), type, day);
      const html = type === 'mappers'
        ? renderMappers(data, n, prev)
        : renderMaps(data, n, prev);

      // see more: expand to 20 rows if there are more rows than shown, else open the full list on osuck.
      // Once expanded: "see less" collapses back, "see more ↗" opens the full list.
      const btn = (action, label, title) =>
        `<button type="button" class="osm-more" data-action="${action}" title="${title}">${label}</button>`;
      const openBtn = btn('open', 'see more <span class="fas fa-external-link-alt"></span>', 'Open the full list on stats.osuck.net');
      let more;
      if (expanded[view]) more = btn('collapse', 'see less', `Back to ${SHOW} rows`) + '<span class="osm-sep">·</span>' + openBtn;
      else if (data.length > SHOW) more = btn('expand', 'see more', `Show ${SHOW_MORE} rows`);
      else more = openBtn;
      panel.innerHTML = (html || '<div class="osm-msg">No data.</div>') +
        `<div class="osm-footer"><span>${more}</span>` +
        `<span class="osm-credit" ` +
        `title="Playcounts of ${day} - click to switch">` +
        `stats.osuck.net - ${day}</span></div>`;
      return true;
    };

    // stale-while-revalidate: show whatever is cached immediately, refresh in the background if expired
    const hadCache = show();
    if (!hadCache) panel.innerHTML = '<div class="osm-msg">Loading…</div>' + skel(n);

    try {
      if (!typeFresh(ruleset, day, type)) {
        await fetchOne(modeOf(ruleset), type, day);
        if (token !== renderToken) return;
        show();
      }
    } catch (e) {
      if (token === renderToken && !hadCache)
        panel.innerHTML = `<div class="osm-msg">stats.osuck.net unavailable (${esc(e.message)})</div>`;
    }
  }

  // warm the cache of a ruleset when its icon is hovered, so the click is instant
  function prefetch(ruleset) {
    const day = dayFlip ? 'yesterday' : 'today';
    const type = typeOf(view);
    if (view === 'popular' || typeFresh(ruleset, day, type)) return;
    fetchOne(modeOf(ruleset), type, day).catch(() => { });
  }

  // ---------- New Ranked Beatmaps: game mode filter ----------
  // Data from osu-web's own beatmap search (same origin, the user's session): latest ranked sets
  // that have at least one difficulty of the chosen mode.
  const NEW_SHOW = 5;
  const NEW_CACHE_MS = 5 * 60 * 1000;
  const RULESET_IDS = { osu: 0, taiko: 1, fruits: 2, mania: 3 };
  const RULESET_NAMES = { osu: 'osu!', taiko: 'osu!taiko', fruits: 'osu!catch', mania: 'osu!mania' };
  let newRuleset = null;  // chosen mode; starts on the account's default mode

  const newKey = (ruleset) => `${PREFIX}new:${ruleset}`;
  const newPeek = (ruleset) => (GM_getValue(newKey(ruleset), null) || {}).d || null;
  const newFresh = (ruleset) => { const c = GM_getValue(newKey(ruleset), null); return !!c && Date.now() - c.t < NEW_CACHE_MS; };

  function fetchNew(ruleset) {
    const key = newKey(ruleset);
    if (newFresh(ruleset)) return Promise.resolve(newPeek(ruleset));
    if (inflight.has(key)) return inflight.get(key);
    const p = (async () => {
      const r = await fetch(`/beatmapsets/search?m=${RULESET_IDS[ruleset]}&s=ranked`, {
        credentials: 'same-origin',
        headers: { Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
      });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const json = await r.json();
      const d = (json.beatmapsets || [])
        .filter((b) => (b.beatmaps || []).some((m) => m.mode === ruleset))
        .slice(0, NEW_SHOW)
        .map((b) => ({
          id: b.id, title: b.title, artist: b.artist, creator: b.creator, userId: b.user_id,
          ranked: b.ranked_date, nsfw: !!b.nsfw,
          modes: Object.keys(RULESET_IDS).filter((k) => (b.beatmaps || []).some((m) => m.mode === k)),
          cover: b.covers && b.covers.list, cover2x: b.covers && b.covers['list@2x'],
        }));
      GM_setValue(key, { t: Date.now(), d });
      return d;
    })().finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
  }

  function timeAgo(iso) {
    const min = Math.max(0, Math.round((Date.now() - new Date(iso)) / 60000));
    if (min < 1) return 'just now';
    if (min < 90) return `${min} minute${min === 1 ? '' : 's'} ago`;
    const h = Math.round(min / 60);
    if (h < 36) return `${h} hours ago`;
    const d = Math.round(h / 24);
    return `${d} day${d === 1 ? '' : 's'} ago`;
  }

  function newCard(b) {
    let bg = `--bg-default: var(--bg-default-${b.id % 6});`;
    if (b.cover && !b.nsfw) bg += ` --bg: url('${b.cover}'); --bg-2x: url('${b.cover2x || b.cover}');`;
    const icons = b.modes.map((m) =>
      `<div class="user-home-beatmapset__playmode-icon" title="${RULESET_NAMES[m]}"><span class="fal fa-extra-mode-${m}"></span></div>`).join('');
    return `
      <a class="user-home-beatmapset" href="/beatmapsets/${b.id}">
        <div class="beatmapset-cover beatmapset-cover--home" style="${bg}"></div>
        <div class="user-home-beatmapset__meta">
          <div class="user-home-beatmapset__title-container">${icons}
            <div class="user-home-beatmapset__title u-ellipsis-overflow">${esc(b.title)}</div>
          </div>
          <div class="user-home-beatmapset__artist u-ellipsis-overflow">${esc(b.artist)}</div>
          <div class="user-home-beatmapset__creator u-ellipsis-overflow">
            by <span class="js-usercard" data-user-id="${+b.userId}">${esc(b.creator)}</span>
            <span class="user-home-beatmapset__playcount"><time datetime="${esc(b.ranked)}" title="${esc(new Date(b.ranked).toLocaleString())}">${timeAgo(b.ranked)}</time></span>
          </div>
        </div>
        <div class="user-home-beatmapset__chevron"><i class="fas fa-chevron-right"></i></div>
      </a>`;
  }

  let newToken = 0;
  async function renderNew(box) {
    const ruleset = newRuleset;
    const token = ++newToken;
    const header = box.previousElementSibling;
    header.querySelectorAll('.osm-new-ruleset').forEach((b) => b.classList.toggle('game-mode-link--active', b.dataset.ruleset === ruleset));
    const seeMore = box.querySelector(':scope > a:not(.user-home-beatmapset)');
    if (seeMore) seeMore.href = `/beatmapsets?m=${RULESET_IDS[ruleset]}&s=ranked`;
    const list = box.querySelector('.osm-new-list');

    const show = () => {
      const d = newPeek(ruleset);
      if (!d) return false;
      list.innerHTML = d.length ? d.map(newCard).join('') : '<div class="osm-msg">No recent ranked maps.</div>';
      box.classList.add('osm-new-on');
      return true;
    };
    const hadCache = show();
    if (!hadCache) { list.innerHTML = skel(NEW_SHOW); box.classList.add('osm-new-on'); }
    try {
      if (!newFresh(ruleset)) {
        await fetchNew(ruleset);
        if (token === newToken) show();
      }
    } catch (e) {
      // search unavailable: fall back to the native (all modes) list
      if (token === newToken && !hadCache) { list.innerHTML = ''; box.classList.remove('osm-new-on'); }
    }
  }

  // popularRoot: the "Popular Beatmaps" block. "New Ranked Beatmaps" is the list right before it.
  function setupNew(popularRoot) {
    const box = popularRoot.previousElementSibling;
    const header = box && box.previousElementSibling;
    if (!box || !header || !box.classList.contains('user-home__beatmapsets') || !header.classList.contains('user-home__beatmap-list-header')) return;
    // remove our elements left in a Turbolinks cached copy of the page
    header.querySelectorAll('.osm-new-modes').forEach((el) => el.remove());
    box.querySelectorAll('.osm-new-list').forEach((el) => el.remove());
    box.classList.remove('osm-new-on');

    if (!newRuleset) newRuleset = activeRuleset(popularRoot); // account default mode
    const ul = document.createElement('ul');
    ul.className = 'game-mode game-mode--inline osm-new-modes';
    ul.innerHTML = Object.keys(RULESET_IDS).map((r) =>
      `<li><button type="button" class="game-mode-link game-mode-link--inherit-size game-mode-link--button osm-new-ruleset" data-ruleset="${r}" title="${RULESET_NAMES[r]}"><span class="fal fa-extra-mode-${r}"></span></button></li>`).join('');
    header.appendChild(ul);
    ul.addEventListener('click', (e) => {
      const b = e.target.closest('.osm-new-ruleset');
      if (!b) return;
      e.preventDefault();
      newRuleset = b.dataset.ruleset;
      renderNew(box);
    });
    ul.addEventListener('mouseover', (e) => {
      const b = e.target.closest('.osm-new-ruleset');
      if (b && !newFresh(b.dataset.ruleset)) fetchNew(b.dataset.ruleset).catch(() => { });
    });

    const list = document.createElement('div');
    list.className = 'osm-new-list';
    box.prepend(list);
    renderNew(box);
  }

  // roots we attached listeners to. Turbolinks restores cached copies of the page (back button),
  // which still contain our elements but not our listeners, so a DOM marker is not enough.
  // Track our live panel, not the root: if the root is kept but our elements were dropped
  // (or copied without listeners), the panel isn't ours anymore and everything is set up again.
  const done = new WeakSet();    // roots with our listeners
  const panels = new WeakSet();  // panels created by this script instance
  function setup() {
    const root = document.querySelector('.js-popular-beatmapsets');
    if (!root) return;
    const current = root.querySelector('.osm-panel');
    if (current && panels.has(current)) return;
    const header = root.querySelector('.user-home__beatmap-list-header');
    if (!header) return;
    root.querySelectorAll('.osm-toggle, .osm-panel').forEach((el) => el.remove());
    injectStyle();
    pruneCache();

    // rename the title (the only non-empty text node of the h3)
    const titleNode = [...header.childNodes].find((n) => n.nodeType === 3 && n.textContent.trim());
    if (titleNode) titleNode.textContent = ' ' + TITLE + ' ';

    // toggle buttons on their own line, under the title
    const toggle = document.createElement('div');
    toggle.className = 'osm-toggle';
    toggle.innerHTML = VIEWS.map((v) => `<button type="button" data-view="${v.id}">${v.label}</button>`).join('');
    header.after(toggle);
    toggle.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-view]');
      if (!b) return;
      e.preventDefault();
      view = b.dataset.view;
      render(root);
    });

    const panel = document.createElement('div');
    panel.className = 'user-home__beatmapsets osm-panel';
    toggle.after(panel);
    panel.addEventListener('click', (e) => {
      const more = e.target.closest('.osm-more');
      if (more) {
        e.preventDefault();
        const action = more.dataset.action;
        if (action === 'expand' || action === 'collapse') {
          expanded[view] = action === 'expand';
          render(root);
        } else {
          window.open(osuckUrl(activeRuleset(root)), '_blank', 'noopener');
        }
        return;
      }
      if (!e.target.closest('.osm-credit')) return;
      // click the date: switch the shown day between current and yesterday (?d=yesterday)
      dayFlip = !dayFlip;
      render(root);
    });

    panels.add(panel);

    if (!done.has(root)) {
      done.add(root);
      root.addEventListener('mouseover', (e) => {
        const b = e.target.closest('.js-popular-beatmapsets-ruleset');
        if (b) prefetch(b.dataset.popularRuleset);
      });

      // re-render when the native ruleset icons are clicked (after their own handler)
      root.addEventListener('click', (e) => {
        if (e.target.closest('.js-popular-beatmapsets-ruleset') && view !== 'popular') setTimeout(() => render(root), 0);
      });
    }

    render(root);
    setupNew(root);
  }

  // osu-web navigates with Turbolinks (no full reload), so the script stays loaded on every page.
  // Only do work on the home page, and at most once per frame.
  const isHome = () => /^\/(home\/?)?$/.test(location.pathname);
  let scheduled = false;
  function check() {
    if (scheduled || !isHome()) return;
    scheduled = true;
    requestAnimationFrame(() => { scheduled = false; setup(); });
  }

  check();
  document.addEventListener('turbolinks:load', check);
  // observe <html>, not <body>: Turbolinks swaps the whole body on navigation
  new MutationObserver(check).observe(document.documentElement, { childList: true, subtree: true });
})();