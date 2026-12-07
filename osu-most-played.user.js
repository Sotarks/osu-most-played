// ==UserScript==
// @name         osu! Most Played / Top Mappers
// @namespace    osu-most-played
// @version      1.5.3
// @description  Adds a Popular / Most played / Mappers toggle to the osu! home page, with yesterday's playcounts (full UTC day) from stats.osuck.net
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
  const STATUSES = ['ranked'];            // add 'loved' to merge loved maps (doubles the number of requests)
  const SHOW = 5;                         // rows shown by default
  const SHOW_EXPANDED = 20;               // rows shown after "show more"
  const CACHE_MS = 60 * 60 * 1000;        // the shown day is re-checked every hour
  const MIN_GAP_MS = 1000;                // at least 1s between two requests to osuck (it answers 429 to bursts)
  const MAX_STREAK = 30;                  // "same rank for N days": look back at most this many days (loaded on hover only)
  const KEEP_DAYS = MAX_STREAK + 2;       // cached days older than this are deleted
  const BASE = 'https://stats.osuck.net/beatmaps';
  const TITLE = 'Beatmaps & Mappers';     // replaces "Popular Beatmaps"

  // osu-web ruleset -> osuck modes (osuck splits mania into 3 lists)
  const RULESET_MODES = {
    osu: ['osu'],
    taiko: ['taiko'],
    fruits: ['catch'],
    mania: ['mania', 'mania4k', 'mania7k'],
  };

  const VIEWS = [
    { id: 'popular', label: 'popular' },
    { id: 'plays', label: 'most played' },
    { id: 'mappers', label: 'mappers' },
  ];

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ---------- Days ----------
  // osuck's current day switches at 08:20 UTC (same rule as its own site).
  // We show the last complete day: back(0) = shown day, back(1) = the day before, etc.
  function osuckToday() {
    const n = new Date();
    if (n.getUTCHours() < 8 || (n.getUTCHours() === 8 && n.getUTCMinutes() <= 20)) n.setUTCDate(n.getUTCDate() - 1);
    return n;
  }
  function back(k) {
    const n = osuckToday();
    n.setUTCDate(n.getUTCDate() - 1 - k);
    return n.toISOString().slice(0, 10);
  }
  const shownDay = () => back(0);
  const prettyDay = (day) => new Date(day + 'T00:00:00Z')
    .toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

  // ---------- Fetch + parse osuck ----------
  let nextSlot = 0;
  async function gmGet(url) {
    const wait = nextSlot - Date.now();
    nextSlot = Math.max(Date.now(), nextSlot) + MIN_GAP_MS;
    if (wait > 0) await sleep(wait);
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'GET',
        url,
        timeout: 20000,
        onload: (r) => (r.status === 200 ? resolve(r.responseText) : reject(new Error('HTTP ' + r.status))),
        onerror: () => reject(new Error('network error')),
        ontimeout: () => reject(new Error('timeout')),
      });
    });
  }

  // The page embeds `var ddd = \`...\``: sections split by |;|, rows by |:|, fields by |.|
  // maps:    [beatmapset id, "artist - title", creator, plays, ?, featured artist (1/0)]
  // mappers: [user id, name, diffs, plays]
  function parseOsuck(html) {
    const m = html.match(/var ddd = `([\s\S]*?)`/);
    if (!m) throw new Error('unexpected osuck format');
    const sections = m[1].split('|;|').map((s) => s.split('|:|').map((r) => r.split('|.|')));
    const i = sections.findIndex((rows) => rows[0].length === 6 && rows[0][1].includes(' - '));
    if (i < 0) throw new Error('beatmap list not found');
    const maps = sections[i].map((r) => ({ id: +r[0], title: r[1], creator: r[2], plays: +r[3], fa: r[5] === '1' }));
    const next = sections[i + 1] || [];
    const mappers = next[0] && next[0].length === 4
      ? next.map((r) => ({ id: +r[0], name: r[1], diffs: +r[2], plays: +r[3] }))
      : [];
    return { maps, mappers };
  }

  // ---------- Cache (one entry per osuck list and per day) ----------
  // A "source" is one osuck list (mode + status). Key format: osuck3:<mode>:<status>:<YYYY-MM-DD>
  const PREFIX = 'osuck3:';
  function sources(ruleset) {
    const out = [];
    for (const mode of RULESET_MODES[ruleset] || ['osu'])
      for (const status of STATUSES) out.push({ mode, status });
    return out;
  }
  const keyOf = (src, day) => `${PREFIX}${src.mode}:${src.status}:${day}`;

  // older days never change; the shown day is re-checked every CACHE_MS
  function isFresh(src, day) {
    const c = GM_getValue(keyOf(src, day), null);
    return !!c && (day !== shownDay() || Date.now() - c.t < CACHE_MS);
  }

  // delete cache from older script versions and days we don't need anymore
  function pruneCache() {
    const oldest = back(KEEP_DAYS);
    for (const k of GM_listValues()) {
      if (!k.startsWith('osuck')) continue;
      const day = k.split(':').pop();
      if (!k.startsWith(PREFIX) || !/^\d{4}-\d{2}-\d{2}$/.test(day) || day < oldest) GM_deleteValue(k);
    }
  }

  // in-flight requests, so the same page is never fetched twice at the same time
  const inflight = new Map();

  function fetchOne(src, day) {
    const key = keyOf(src, day);
    if (isFresh(src, day)) return Promise.resolve(GM_getValue(key).d);
    if (inflight.has(key)) return inflight.get(key);

    const params = new URLSearchParams();
    if (src.mode !== 'osu') params.set('m', src.mode);
    if (src.status !== 'ranked') params.set('s', src.status);
    params.set('d', day);
    const url = BASE + '?' + params.toString();

    const p = (async () => {
      let d;
      try {
        d = parseOsuck(await gmGet(url));
      } catch (e) {
        // osuck answers 429 when requests come too fast: wait and retry once
        await sleep(/429/.test(e.message) ? 8000 : 1500);
        d = parseOsuck(await gmGet(url));
      }
      GM_setValue(key, { t: Date.now(), d });
      return d;
    })().finally(() => inflight.delete(key));

    inflight.set(key, p);
    return p;
  }

  function mergeBy(lists, keyFn, combine) {
    const map = new Map();
    for (const item of lists.flat()) {
      const k = keyFn(item);
      map.set(k, map.has(k) ? combine(map.get(k), item) : { ...item });
    }
    return [...map.values()].sort((a, b) => b.plays - a.plays);
  }

  function merge(results) {
    return {
      maps: mergeBy(results.map((r) => r.maps), (x) => x.id,
        (a, b) => ({ ...a, plays: a.plays + b.plays, fa: a.fa || b.fa })),
      mappers: mergeBy(results.map((r) => r.mappers), (x) => x.id,
        (a, b) => ({ ...a, plays: a.plays + b.plays, diffs: a.diffs + b.diffs })),
    };
  }

  async function getDay(ruleset, day) {
    // sequential (gmGet also spaces requests), to stay under osuck's rate limit
    const results = [];
    let lastErr = null;
    for (const src of sources(ruleset)) {
      try { results.push(await fetchOne(src, day)); } catch (e) { lastErr = e; }
    }
    if (!results.length) throw lastErr || new Error('no data');
    return merge(results);
  }

  const dayFresh = (ruleset, day) => sources(ruleset).every((s) => isFresh(s, day));

  // cached data of a day, available right now without any request (null if something is missing)
  function peekDay(ruleset, day) {
    const results = [];
    for (const src of sources(ruleset)) {
      const c = GM_getValue(keyOf(src, day), null);
      if (!c) return null;
      results.push(c.d);
    }
    return merge(results);
  }

  // ---------- Rendering ----------
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (n) => (+n || 0).toLocaleString('en-US');

  function splitTitle(full) {
    const i = full.indexOf(' - ');
    return i < 0 ? { artist: '', title: full } : { artist: full.slice(0, i), title: full.slice(i + 3) };
  }

  // Rank history of the current list, from cached days. rankOn(k) = Map(id -> rank) on back(k), or null if not cached.
  function makeHistory(ruleset, kind) {
    const memo = new Map();
    return (k) => {
      if (!memo.has(k)) {
        const data = peekDay(ruleset, back(k));
        memo.set(k, data ? new Map(data[kind].map((x, i) => [x.id, i])) : null);
      }
      return memo.get(k);
    };
  }

  // ▲3 / ▼2 / NEW / – (same rank; hovering the dash tells for how many days)
  function deltaHtml(id, rank, rankOn) {
    const prev = rankOn(1);
    if (!prev) return '';
    const p = prev.get(id);
    if (p === undefined) return '<span class="osm-delta osm-new" title="Not in the previous day\'s top">NEW</span>';
    const d = p - rank;
    if (d > 0) return `<span class="osm-delta osm-up" title="Day before: #${p + 1}">▲${d}</span>`;
    if (d < 0) return `<span class="osm-delta osm-down" title="Day before: #${p + 1}">▼${-d}</span>`;

    return `<span class="osm-delta osm-same" data-id="${id}" data-rank="${rank}">–</span>`;
  }

  // How many days an entry has kept the same rank, from cached days only.
  // needK = offset of the first missing day if more history is needed, else null.
  function streak(ruleset, kind, id, rank) {
    const rankOn = makeHistory(ruleset, kind);
    let days = 1;
    for (let k = 1; days < MAX_STREAK; k++) {
      const r = rankOn(k);
      if (!r) return { days, needK: k };
      if (r.get(id) !== rank) break;
      days++;
    }
    return { days, needK: null };
  }

  // Tooltip of the dash. Loads older days silently, one by one, only while the dash is hovered.
  let tip = null;
  let hovered = null;
  function tipText(s, rank, loading) {
    const n = s.days >= MAX_STREAK ? `${MAX_STREAK}+` : s.days;
    const unit = s.days === 1 ? 'day' : 'days';
    return `Same rank (#${rank + 1}) for ${s.needK !== null ? 'at least ' : ''}${n} ${unit}${loading ? '…' : ''}`;
  }
  function placeTip(el) {
    const r = el.getBoundingClientRect();
    tip.style.left = `${r.left + r.width / 2}px`;
    tip.style.top = `${r.top - 6}px`;
  }
  async function onDashHover(el, panel) {
    if (!tip) {
      tip = document.createElement('div');
      tip.className = 'osm-tip';
      document.body.appendChild(tip);
    }
    hovered = el;
    const { ruleset, kind } = panel.dataset;
    const id = +el.dataset.id;
    const rank = +el.dataset.rank;
    let s = streak(ruleset, kind, id, rank);
    tip.textContent = tipText(s, rank, s.needK !== null);
    tip.hidden = false;
    placeTip(el);
    while (s.needK !== null && hovered === el) {
      try { await getDay(ruleset, back(s.needK)); } catch (e) { break; } // stays "at least N days"
      s = streak(ruleset, kind, id, rank);
      if (hovered === el) tip.textContent = tipText(s, rank, s.needK !== null);
    }
    if (hovered === el) tip.textContent = tipText(s, rank, false);
  }
  function onDashLeave() {
    hovered = null;
    if (tip) tip.hidden = true;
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

  function renderMaps(maps, n, rankOn) {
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
        delta: deltaHtml(m.id, i, rankOn),
      });
    }).join('');
  }

  function renderMappers(mappers, n, rankOn) {
    return mappers.slice(0, n).map((u, i) => card({
      href: `/users/${u.id}`,
      cover: `https://a.ppy.sh/${u.id}`, coverClass: 'osm-avatar', coverId: u.id,
      title: esc(u.name),
      sub: `#${i + 1}`,
      by: `<span>${fmt(u.diffs)} diffs</span>`,
      count: u.plays,
      delta: deltaHtml(u.id, i, rankOn),
    })).join('');
  }

  // ---------- Home page integration ----------
  // always opens on "most played" (the last choice is not remembered)
  let view = 'plays';
  let expanded = false;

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
      .osm-fa { display:inline-block; margin-right:4px; padding:0 4px; border-radius:4px; font-size:10px; line-height:14px;
        vertical-align:middle; background:#7ad0f5; color:#10232b; font-weight:700; }
      .osm-delta { margin-left:6px; font-size:10px; font-weight:700; }
      .osm-up { color:#8fe86b; } .osm-down { color:#ff7a7a; } .osm-new { color:#ffd966; } .osm-same { opacity:.45; }
      .osm-footer { display:flex; justify-content:space-between; align-items:center; gap:8px; }
      .osm-more { border:0; background:none; padding:0; cursor:pointer; color:hsl(var(--hsl-l1, 200 100% 70%)); font:inherit; }
      .osm-more:hover { text-decoration:underline; }
      .osm-credit { font-size:11px; opacity:.6; white-space:nowrap; }
      .osm-credit:hover { opacity:1; }
      .osm-credit .fas { font-size:9px; margin-left:3px; }
      .osm-same { cursor:default; }
      .osm-tip { position:fixed; z-index:10000; transform:translate(-50%,-100%); pointer-events:none; white-space:nowrap;
        padding:4px 8px; border-radius:6px; font-size:11px; background:hsl(var(--hsl-b6, 333 18% 10%)); color:#fff;
        box-shadow:0 2px 8px rgba(0,0,0,.4); }
    `;
    document.head.appendChild(st);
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
    const day = shownDay();
    const mode = (RULESET_MODES[ruleset] || ['osu'])[0];
    const creditUrl = BASE + '?' + new URLSearchParams({
      ...(view === 'mappers' ? { t: 'mappers' } : {}),
      ...(mode !== 'osu' ? { m: mode } : {}),
      d: day,
    }).toString();

    // draw from cache; returns false if the shown day isn't cached yet
    const show = () => {
      const data = peekDay(ruleset, day);
      if (!data) return false;
      const kind = view === 'mappers' ? 'mappers' : 'maps';
      const rankOn = makeHistory(ruleset, kind);
      panel.dataset.ruleset = ruleset;
      panel.dataset.kind = kind;
      onDashLeave(); // the hovered dash is about to be replaced
      const n = expanded ? SHOW_EXPANDED : SHOW;
      const html = kind === 'mappers'
        ? renderMappers(data.mappers, n, rankOn)
        : renderMaps(data.maps, n, rankOn);
      const more = data[kind].length > SHOW
        ? `<button type="button" class="osm-more">${expanded ? 'show less' : 'show more'}</button>`
        : '<span></span>';
      panel.innerHTML = (html || '<div class="osm-msg">No data.</div>') +
        `<div class="osm-footer">${more}` +
        `<a class="osm-credit" href="${creditUrl}" target="_blank" rel="noopener" ` +
        `title="Playcounts of ${prettyDay(day)} (full UTC day), from stats.osuck.net by ck">` +
        `${prettyDay(day)} · data by osuck<span class="fas fa-external-link-alt"></span></a></div>`;
      return true;
    };

    // stale-while-revalidate: show whatever is cached immediately, refresh in the background if expired
    const hadCache = show();
    if (!hadCache) panel.innerHTML = '<div class="osm-msg">Loading…</div>';

    try {
      if (!dayFresh(ruleset, day)) {
        await getDay(ruleset, day);
        if (token !== renderToken) return;
        show();
      }
    } catch (e) {
      if (token === renderToken && !hadCache)
        panel.innerHTML = `<div class="osm-msg">stats.osuck.net unavailable (${esc(e.message)})</div>`;
      return;
    }

    // day before, for ▲▼. Older days (for "same rank for N days") are only loaded when a dash is hovered.
    // Finished days never change, so each one is downloaded once and kept for KEEP_DAYS.
    try {
      if (!dayFresh(ruleset, back(1))) {
        await getDay(ruleset, back(1));
        if (token === renderToken) show();
      }
    } catch (e) { /* rank changes are optional */ }
  }

  // warm the cache of a ruleset when its icon is hovered, so the click is instant
  function prefetch(ruleset) {
    if (view === 'popular' || dayFresh(ruleset, shownDay())) return;
    getDay(ruleset, shownDay()).catch(() => {});
  }

  function setup() {
    const root = document.querySelector('.js-popular-beatmapsets');
    if (!root || root.dataset.osm) return;
    root.dataset.osm = '1';
    injectStyle();
    pruneCache();

    const header = root.querySelector('.user-home__beatmap-list-header');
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
    panel.addEventListener('mouseover', (e) => {
      const dash = e.target.closest('.osm-same');
      if (dash && dash !== hovered) onDashHover(dash, panel);
    });
    panel.addEventListener('mouseout', (e) => {
      const dash = e.target.closest('.osm-same');
      if (dash && !dash.contains(e.relatedTarget)) onDashLeave();
    });
    panel.addEventListener('click', (e) => {
      if (!e.target.closest('.osm-more')) return;
      e.preventDefault();
      expanded = !expanded;
      render(root);
    });

    root.addEventListener('mouseover', (e) => {
      const b = e.target.closest('.js-popular-beatmapsets-ruleset');
      if (b) prefetch(b.dataset.popularRuleset);
    });

    // re-render when the native ruleset icons are clicked (after their own handler)
    root.addEventListener('click', (e) => {
      if (e.target.closest('.js-popular-beatmapsets-ruleset') && view !== 'popular') setTimeout(() => render(root), 0);
    });

    render(root);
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
  new MutationObserver(check).observe(document.body, { childList: true, subtree: true });
})();
