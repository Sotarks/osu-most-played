// ==UserScript==
// @name         osu! Most Played / Top Mappers
// @namespace    osu-most-played
// @version      1.3.0
// @description  Adds a Popular / Most played / Mappers toggle to the osu! home page, with daily playcounts from stats.osuck.net
// @match        https://osu.ppy.sh/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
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
  const SHOW = 5;                         // number of rows shown
  const CACHE_MS = 60 * 60 * 1000;        // cache each request for 1 hour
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
    { id: 'popular', label: 'Popular' },
    { id: 'plays', label: 'Most played' },
    { id: 'mappers', label: 'Mappers' },
  ];

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ---------- Fetch + parse osuck ----------
  function gmGet(url) {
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
  function parseOsuck(html) {
    const m = html.match(/var ddd = `([\s\S]*?)`/);
    if (!m) throw new Error('unexpected osuck format');
    const sections = m[1].split('|;|').map((s) => s.split('|:|').map((r) => r.split('|.|')));
    const i = sections.findIndex((rows) => rows[0].length === 6 && rows[0][1].includes(' - '));
    if (i < 0) throw new Error('beatmap list not found');
    const maps = sections[i].map((r) => ({ id: +r[0], title: r[1], creator: r[2], plays: +r[3] }));
    const next = sections[i + 1] || [];
    const mappers = next[0] && next[0].length === 4
      ? next.map((r) => ({ id: +r[0], name: r[1], maps: +r[2], plays: +r[3] }))
      : [];
    return { maps, mappers };
  }

  // in-flight requests, so the same page is never fetched twice at the same time
  const inflight = new Map();

  function isFresh(key) {
    const cached = GM_getValue(key, null);
    return !!cached && Date.now() - cached.t < CACHE_MS;
  }

  function fetchOne(mode, status) {
    const key = `osuck:${mode}:${status}`;
    const cached = GM_getValue(key, null);
    if (cached && Date.now() - cached.t < CACHE_MS) return Promise.resolve(cached.d);
    if (inflight.has(key)) return inflight.get(key);

    const params = new URLSearchParams();
    if (mode !== 'osu') params.set('m', mode);
    if (status !== 'ranked') params.set('s', status);
    const qs = params.toString();
    const url = BASE + (qs ? '?' + qs : '');

    const p = (async () => {
      let d;
      try {
        d = parseOsuck(await gmGet(url));
      } catch (e) {
        // osuck answers 429 when requests come too fast: wait and retry once
        await sleep(/429/.test(e.message) ? 8000 : 1500);
        try {
          d = parseOsuck(await gmGet(url));
        } catch (e2) {
          if (cached) return cached.d; // stale cache is better than nothing
          throw e2;
        }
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

  async function getData(ruleset) {
    // sequential, to stay under osuck's rate limit
    const results = [];
    let lastErr = null;
    for (const mode of RULESET_MODES[ruleset] || ['osu'])
      for (const status of STATUSES) {
        const fresh = isFresh(`osuck:${mode}:${status}`);
        try { results.push(await fetchOne(mode, status)); } catch (e) { lastErr = e; }
        if (!fresh) await sleep(300);
      }
    if (!results.length) throw lastErr || new Error('no data');
    return {
      maps: mergeBy(results.map((r) => r.maps), (x) => x.id, (a, b) => ({ ...a, plays: a.plays + b.plays })),
      mappers: mergeBy(results.map((r) => r.mappers), (x) => x.id,
        (a, b) => ({ ...a, plays: a.plays + b.plays, maps: a.maps + b.maps })),
    };
  }

  // ---------- Rendering ----------
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (n) => n.toLocaleString('en-US');

  function splitTitle(full) {
    const i = full.indexOf(' - ');
    return i < 0 ? { artist: '', title: full } : { artist: full.slice(0, i), title: full.slice(i + 3) };
  }

  function card({ href, cover, cover2x, coverClass = '', title, sub, by, count, coverId = 0 }) {
    const bg = `--bg-default: var(--bg-default-${coverId % 6}); --bg: url('${cover}'); --bg-2x: url('${cover2x || cover}');`;
    return `
      <a class="user-home-beatmapset" href="${href}">
        <div class="beatmapset-cover beatmapset-cover--home ${coverClass}" style="${bg}"></div>
        <div class="user-home-beatmapset__meta">
          <div class="user-home-beatmapset__title-container">
            <div class="user-home-beatmapset__title u-ellipsis-overflow">${esc(title)}</div>
          </div>
          <div class="user-home-beatmapset__artist u-ellipsis-overflow">${esc(sub)}</div>
          <div class="user-home-beatmapset__creator u-ellipsis-overflow">
            ${by}
            <span class="user-home-beatmapset__playcount"><span class="fas fa-play"></span> ${fmt(count)}</span>
          </div>
        </div>
        <div class="user-home-beatmapset__chevron"><i class="fas fa-chevron-right"></i></div>
      </a>`;
  }

  function renderMaps(maps) {
    return maps.slice(0, SHOW).map((m) => {
      const { artist, title } = splitTitle(m.title);
      const c = `https://assets.ppy.sh/beatmaps/${m.id}/covers/list`;
      return card({
        href: `/beatmapsets/${m.id}`,
        cover: `${c}.jpg`, cover2x: `${c}@2x.jpg`, coverId: m.id,
        title, sub: artist,
        by: `by <span>${esc(m.creator)}</span>`,
        count: m.plays,
      });
    }).join('');
  }

  function renderMappers(mappers) {
    return mappers.slice(0, SHOW).map((u, i) => card({
      href: `/users/${u.id}`,
      cover: `https://a.ppy.sh/${u.id}`, coverClass: 'osm-avatar', coverId: u.id,
      title: u.name,
      sub: `#${i + 1}`,
      by: `<span>${fmt(u.maps)} maps</span>`,
      count: u.plays,
    })).join('');
  }

  // ---------- Home page integration ----------
  let view = GM_getValue('view', 'plays');
  if (!VIEWS.some((v) => v.id === view)) view = 'plays';

  function injectStyle() {
    if (document.getElementById('osm-style')) return;
    const st = document.createElement('style');
    st.id = 'osm-style';
    st.textContent = `
      .osm-toggle { display:flex; gap:4px; margin:0 0 8px; font-size:12px; font-weight:600; }
      .osm-toggle button { flex:1; white-space:nowrap; border:0; border-radius:10px; padding:3px 8px; cursor:pointer;
        background:hsl(var(--hsl-b4, 333 18% 20%)); color:hsl(var(--hsl-c2, 333 40% 80%)); }
      .osm-toggle button.osm-active { background:hsl(var(--hsl-h1, 333 100% 70%)); color:hsl(var(--hsl-b6, 333 18% 10%)); }
      .osm-hide-native .js-popular-beatmapsets-panel, .osm-panel[hidden] { display:none !important; }
      .osm-panel .beatmapset-cover.osm-avatar { background-size:cover; background-position:center; }
      .osm-panel .osm-msg { padding:10px 0; opacity:.7; }
      .osm-panel .osm-footer { display:flex; justify-content:space-between; }
      .osm-panel .osm-footer span { opacity:.5; font-size:11px; }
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
    const modes = RULESET_MODES[ruleset] || ['osu'];
    const moreUrl = BASE + (view === 'mappers' ? '?t=mappers' : '') +
      (modes[0] !== 'osu' ? (view === 'mappers' ? '&' : '?') + 'm=' + modes[0] : '');
    panel.innerHTML = '<div class="osm-msg">Loading…</div>';
    try {
      const data = await getData(ruleset);
      if (token !== renderToken) return;
      const html = view === 'mappers' ? renderMappers(data.mappers) : renderMaps(data.maps);
      panel.innerHTML = (html || '<div class="osm-msg">No data.</div>') +
        `<div class="osm-footer"><a href="${moreUrl}" target="_blank" rel="noopener">see more</a>` +
        `<span>daily (UTC) · stats.osuck.net</span></div>`;
    } catch (e) {
      if (token !== renderToken) return;
      panel.innerHTML = `<div class="osm-msg">stats.osuck.net unavailable (${esc(e.message)})</div>`;
    }
  }

  function setup() {
    const root = document.querySelector('.js-popular-beatmapsets');
    if (!root || root.dataset.osm) return;
    root.dataset.osm = '1';
    injectStyle();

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
      GM_setValue('view', view);
      render(root);
    });

    const panel = document.createElement('div');
    panel.className = 'user-home__beatmapsets osm-panel';
    toggle.after(panel);

    // re-render when the native ruleset icons are clicked (after their own handler)
    root.addEventListener('click', (e) => {
      if (e.target.closest('.js-popular-beatmapsets-ruleset') && view !== 'popular') setTimeout(() => render(root), 0);
    });

    render(root);
  }

  // osu-web navigates with Turbolinks (no full reload), so the script stays loaded on every page.
  // Only do work on /home, and at most once per frame.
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
