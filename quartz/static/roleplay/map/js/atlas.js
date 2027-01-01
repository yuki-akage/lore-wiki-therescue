/* The Rescue · Интерактивный атлас мира.
 * Листы — обычные SVG с data-loc-id на названиях, маркерах, номерах и строках указателя.
 * Клик по любому из них ведёт в канонический маршрут ролевой:
 * ../index.html?embedded=app#/location/<uuid> внутри Android-приложения или
 * ../index.html#/location/<uuid> на сайте. Явный index.html обязателен:
 * в APK локальные файлы отдаёт WebView-перехватчик, а не веб-сервер, поэтому
 * адрес каталога ../ без индексного файла давал бы 404 Not found.
 */
(() => {
  'use strict';

  const catalog = Array.isArray(window.RESCUE_ATLAS_CATALOG) ? window.RESCUE_ATLAS_CATALOG : [];
  const byId = new Map(catalog.map((item) => [item.id, item]));
  const REGION_COLORS = {
    Illior: '#c34d68', North: '#49a8ca', South: '#2bb8aa', East: '#d0a144', West: '#62b78e',
    Wasteland: '#a58bc7', Soaring: '#e2b564', outside: '#ad9ade',
  };
  const SHEETS = {
    world: { title: 'Карта мира', meta: '76 наземных локаций · 5 во вставках', width: 3840, height: 2560, asset: 'assets/world.svg' },
    city: { title: 'Иллиор · план столицы', meta: '115 адресов · 8 групп', width: 3600, height: 2400, asset: 'assets/illior.svg' },
  };
  const MAX_ZOOM = 11;

  const $ = (id) => document.getElementById(id);
  const stage = $('atlas-stage');
  const tip = $('atlas-tip');
  const tabs = Array.from(document.querySelectorAll('.atlas-tab'));
  const searchWrap = $('atlas-search');
  const searchInput = $('atlas-search-input');
  const searchResults = $('atlas-search-results');
  const searchClear = $('atlas-search-clear');

  let activeName = 'world';
  let hotId = null;
  let suppressClick = false;
  const pointers = new Map();
  let drag = null;
  let pinch = null;

  const clamp = (value, lo, hi) => Math.min(hi, Math.max(lo, value));

  // Встроенный режим Android передаётся ссылкой из SPA в query карты. Он должен
  // пережить и возврат «В ролевую», и переход к локации/поиску по атласу.
  const EMBEDDED_APP = new URLSearchParams(window.location.search).get('embedded') === 'app';

  function appHref() {
    // Явный ../index.html работает и на GitHub Pages, и в appassets WebView.
    const url = new URL('../index.html', window.location.href);
    // new URL() отбрасывает query карты; для приложения возвращаем режим сами.
    if (EMBEDDED_APP) url.searchParams.set('embedded', 'app');
    return url;
  }

  function locationHref(id) {
    const url = appHref();
    url.hash = '#/location/' + encodeURIComponent(id);
    return url.href;
  }

  function goToLocation(id) {
    if (!byId.has(id)) return;
    window.location.assign(locationHref(id));
  }

  /* ── Загрузка двух листов ─────────────────────────────────────────────── */
  async function boot() {
    try {
      const entries = Object.entries(SHEETS);
      const texts = await Promise.all(entries.map(async ([name, info]) => {
        const res = await fetch(new URL(info.asset, window.location.href), { cache: 'no-cache' });
        if (!res.ok) throw new Error('HTTP ' + res.status + ' для ' + info.asset);
        return res.text();
      }));
      entries.forEach(([name, info], i) => {
        const section = $('sheet-' + name);
        section.innerHTML = texts[i];
        const svg = section.querySelector('svg');
        if (!svg) throw new Error('Не удалось прочитать SVG листа ' + name);
        svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
        svg.setAttribute('aria-label', info.title);
        info.el = section;
        info.svg = svg;
        info.fit = null;
        info.view = null;
        info.zoom = 1;
        info.rendered = false;
        bindSheet(name);
      });
      $('atlas-loading').classList.add('is-done');
      const initial = window.location.hash === '#city' ? 'city' : 'world';
      activate(initial, { updateHash: false });
      window.addEventListener('resize', onResize, { passive: true });
    } catch (error) {
      const box = $('atlas-loading');
      box.innerHTML = '<div class="atlas-error">Не получилось открыть листы атласа. Обновите страницу или вернитесь в ролевую.<br><br><a href="' + appHref().href + '" style="color:#ffe2a3">← Вернуться в ролевую</a></div>';
      console.error(error);
    }
  }

  /* ── Вкладки ──────────────────────────────────────────────────────────── */
  function activate(name, { updateHash = true, focusTab = false } = {}) {
    if (!SHEETS[name] || !SHEETS[name].svg) return;
    activeName = name;
    hideTip();
    for (const tab of tabs) {
      const on = tab.dataset.sheet === name;
      tab.setAttribute('aria-selected', on ? 'true' : 'false');
      tab.tabIndex = on ? 0 : -1;
      if (on && focusTab) tab.focus({ preventScroll: true });
    }
    for (const [key, info] of Object.entries(SHEETS)) {
      const on = key === name;
      info.el.hidden = !on;
      info.el.classList.toggle('is-active', on);
    }
    const info = SHEETS[name];
    if (!info.fit) {
      fitSheet(name);
      // На телефонах не показываем весь лист крошечной открыткой: стартуем
      // крупнее на самом острове / плане города, сохраняя полный обзор по кнопке «Показать весь лист».
      const { w } = stageSize();
      if (w < 640) {
        const z = 1.45;
        const ww = info.fit.w / z, hh = info.fit.h / z;
        const cx = name === 'world' ? 1660 : 1250;
        const cy = name === 'world' ? 1265 : 1230;
        info.zoom = z;
        info.view = clampView(name, { x: cx - ww / 2, y: cy - hh / 2, w: ww, h: hh });
      }
    }
    renderView(name);
    $('atlas-chip-title').textContent = info.title;
    $('atlas-chip-meta').textContent = info.meta;
    updateZoomButtons();
    if (updateHash) {
      try { history.replaceState(null, '', name === 'city' ? '#city' : window.location.pathname + window.location.search); } catch (_) { /* не критично */ }
    }
  }

  tabs.forEach((tab) => {
    tab.addEventListener('click', () => activate(tab.dataset.sheet));
    tab.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      const next = tabs[(tabs.indexOf(tab) + (event.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
      activate(next.dataset.sheet, { focusTab: true });
    });
  });
  window.addEventListener('hashchange', () => {
    const name = window.location.hash === '#city' ? 'city' : 'world';
    if (name !== activeName) activate(name, { updateHash: false });
  });

  /* ── Масштаб и панорама через viewBox ─────────────────────────────────── */
  function stageSize() {
    const r = stage.getBoundingClientRect();
    return { w: Math.max(1, r.width), h: Math.max(1, r.height) };
  }

  function fitSheet(name) {
    const info = SHEETS[name];
    const { w, h } = stageSize();
    const aspect = w / h;
    let bw = info.width, bh = info.height, bx = 0, by = 0;
    if (bw / bh > aspect) { bh = bw / aspect; by = (info.height - bh) / 2; }
    else { bw = bh * aspect; bx = (info.width - bw) / 2; }
    info.fit = { x: bx, y: by, w: bw, h: bh };
    info.view = { ...info.fit };
    info.zoom = 1;
  }

  function clampView(name, view) {
    const info = SHEETS[name];
    const fit = info.fit;
    if (!fit) return view;
    // At fit scale keep the letterboxed fit exactly (it is already centred).
    if (info.zoom <= 1.0001) return { ...fit };
    if (view.w >= info.width) view.x = (info.width - view.w) / 2;
    else view.x = clamp(view.x, 0, info.width - view.w);
    if (view.h >= info.height) view.y = (info.height - view.h) / 2;
    else view.y = clamp(view.y, 0, info.height - view.h);
    return view;
  }

  function renderView(name) {
    const info = SHEETS[name];
    if (!info || !info.svg || !info.view) return;
    const v = info.view;
    info.svg.setAttribute('viewBox', `${v.x.toFixed(3)} ${v.y.toFixed(3)} ${v.w.toFixed(3)} ${v.h.toFixed(3)}`);
    updateZoomButtons();
  }

  function updateZoomButtons() {
    const info = SHEETS[activeName];
    if (!info || !info.fit) return;
    $('atlas-zoom-in').disabled = info.zoom >= MAX_ZOOM - 0.01;
    $('atlas-zoom-out').disabled = info.zoom <= 1.001;
    $('atlas-zoom-fit').disabled = info.zoom <= 1.001;
  }

  function zoomAt(name, clientX, clientY, factor) {
    const info = SHEETS[name];
    if (!info || !info.fit || !info.svg) return;
    const rect = info.svg.getBoundingClientRect();
    const fx = clamp((clientX - rect.left) / rect.width, 0, 1);
    const fy = clamp((clientY - rect.top) / rect.height, 0, 1);
    const old = info.view;
    const px = old.x + fx * old.w;
    const py = old.y + fy * old.h;
    const nextZoom = clamp(info.zoom * factor, 1, MAX_ZOOM);
    if (Math.abs(nextZoom - info.zoom) < 0.0001) return;
    info.zoom = nextZoom;
    const w = info.fit.w / nextZoom;
    const h = info.fit.h / nextZoom;
    info.view = clampView(name, { x: px - fx * w, y: py - fy * h, w, h });
    renderView(name);
  }

  function zoomCentre(factor) {
    const r = stage.getBoundingClientRect();
    zoomAt(activeName, r.left + r.width / 2, r.top + r.height / 2, factor);
  }

  $('atlas-zoom-in').addEventListener('click', () => zoomCentre(1.4));
  $('atlas-zoom-out').addEventListener('click', () => zoomCentre(1 / 1.4));
  $('atlas-zoom-fit').addEventListener('click', () => { const info = SHEETS[activeName]; if (info.fit) { info.view = { ...info.fit }; info.zoom = 1; renderView(activeName); } });

  function bindSheet(name) {
    const info = SHEETS[name];
    const svg = info.svg;

    svg.addEventListener('wheel', (event) => {
      event.preventDefault();
      hideTip();
      const unit = event.deltaMode === 1 ? 18 : event.deltaMode === 2 ? 240 : 1;
      const delta = clamp(event.deltaY * unit, -420, 420);
      zoomAt(name, event.clientX, event.clientY, Math.exp(-delta * 0.00165));
    }, { passive: false });

    svg.addEventListener('pointerdown', (event) => {
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (pointers.size === 1) {
        drag = { id: event.pointerId, sx: event.clientX, sy: event.clientY, view: { ...info.view }, moved: false };
        pinch = null;
      } else if (pointers.size === 2) {
        for (const pid of pointers.keys()) { try { svg.setPointerCapture(pid); } catch (_) { /* не критично */ } }
        const pts = Array.from(pointers.values());
        const dx = pts[0].x - pts[1].x, dy = pts[0].y - pts[1].y;
        const rect = svg.getBoundingClientRect();
        pinch = { dist: Math.max(1, Math.hypot(dx, dy)), zoom: info.zoom, view: { ...info.view }, rect };
        drag = null;
        suppressClick = true;
        hideTip();
      }
    });

    svg.addEventListener('pointermove', (event) => {
      if (!pointers.has(event.pointerId)) return;
      pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (pinch && pointers.size >= 2) {
        const pts = Array.from(pointers.values()).slice(0, 2);
        const dx = pts[0].x - pts[1].x, dy = pts[0].y - pts[1].y;
        const dist = Math.max(1, Math.hypot(dx, dy));
        const nextZoom = clamp(pinch.zoom * dist / pinch.dist, 1, MAX_ZOOM);
        const r = pinch.rect;
        const startFx = clamp(((pts[0].x + pts[1].x) / 2 - r.left) / r.width, 0, 1);
        const startFy = clamp(((pts[0].y + pts[1].y) / 2 - r.top) / r.height, 0, 1);
        // anchor the same map point to the moving midpoint: use the initial midpoint reconstructed from start distance is unnecessary for small pinch drifts
        const w = info.fit.w / nextZoom, h = info.fit.h / nextZoom;
        info.zoom = nextZoom;
        info.view = clampView(name, { x: pinch.view.x + startFx * pinch.view.w - startFx * w, y: pinch.view.y + startFy * pinch.view.h - startFy * h, w, h });
        renderView(name);
        event.preventDefault();
        return;
      }
      if (!drag || drag.id !== event.pointerId) return;
      const dx = event.clientX - drag.sx, dy = event.clientY - drag.sy;
      if (!drag.moved && Math.hypot(dx, dy) > 4) {
        drag.moved = true; suppressClick = true; hideTip(); info.el.classList.add('is-dragging');
        // Capture only once a real drag starts: a plain click must keep its original target
        // (the title/marker) so it can open the location.
        try { svg.setPointerCapture(event.pointerId); } catch (_) { /* не критично */ }
      }
      if (!drag.moved) return;
      const rect = svg.getBoundingClientRect();
      const v = { ...drag.view };
      v.x = drag.view.x - dx * v.w / rect.width;
      v.y = drag.view.y - dy * v.h / rect.height;
      info.view = clampView(name, v);
      renderView(name);
      event.preventDefault();
    });

    function releasePointer(event) {
      if (!pointers.has(event.pointerId)) return;
      pointers.delete(event.pointerId);
      try { svg.releasePointerCapture(event.pointerId); } catch (_) { /* уже отпущен */ }
      if (pointers.size < 2) pinch = null;
      if (pointers.size === 0) {
        info.el.classList.remove('is-dragging');
        drag = null;
        if (suppressClick) window.setTimeout(() => { suppressClick = false; }, 0);
      }
    }
    svg.addEventListener('pointerup', releasePointer);
    svg.addEventListener('pointercancel', releasePointer);
    svg.addEventListener('dragstart', (event) => event.preventDefault());
  }

  let resizeTimer = 0;
  function onResize() {
    window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => {
      for (const name of Object.keys(SHEETS)) {
        if (!SHEETS[name].svg) continue;
        fitSheet(name);
        if (name === activeName) renderView(name);
      }
    }, 120);
  }

  /* ── Клик по локации и подсветка связанных элементов ─────────────────── */
  stage.addEventListener('click', (event) => {
    if (suppressClick) { event.preventDefault(); event.stopPropagation(); suppressClick = false; return; }
    const target = event.target instanceof Element ? event.target.closest('[data-loc-id]') : null;
    if (!target || !stage.contains(target)) return;
    const id = target.getAttribute('data-loc-id');
    if (!byId.has(id)) return;
    event.preventDefault();
    goToLocation(id);
  }, true);

  function setHot(id) {
    if (hotId === id) return;
    if (hotId) {
      for (const el of stage.querySelectorAll('.is-hot')) el.classList.remove('is-hot');
    }
    hotId = id;
    if (!id) return;
    for (const el of stage.querySelectorAll(`[data-loc-id="${id}"]`)) el.classList.add('is-hot');
  }

  /* ── Подсказка с описанием ────────────────────────────────────────────── */
  function fillTip(item) {
    const color = REGION_COLORS[item.region] || '#d9b56e';
    $('tip-dot').style.background = color;
    let eyebrow = item.regionLabel;
    if (item.region === 'Illior' && item.n) eyebrow += ' · № ' + item.n;
    if (item.group && item.region === 'Illior') eyebrow += ' · ' + item.group;
    if (item.region !== 'Illior') eyebrow += ' · карта мира';
    $('tip-region').textContent = eyebrow;
    $('tip-title').textContent = item.title;
    $('tip-text').textContent = item.excerpt || 'Локация ролевой платформы The Rescue.';
    let note = item.note || '';
    if (!note && item.region === 'Illior' && (item.kind === 'generic' || item.kind === 'inferred')) {
      note = 'Положение на плане условное: точный район внутри города в описании не указан.';
    }
    const noteBox = $('tip-note');
    if (note) { $('tip-note-text').textContent = note; noteBox.hidden = false; } else { noteBox.hidden = true; $('tip-note-text').textContent = ''; }
  }

  function positionTip(clientX, clientY) {
    const pad = 14;
    const w = tip.offsetWidth || 330, h = tip.offsetHeight || 190;
    let x = clientX + 20, y = clientY + 20;
    if (x + w > window.innerWidth - pad) x = clientX - w - 18;
    if (y + h > window.innerHeight - pad) y = clientY - h - 18;
    x = clamp(x, 8, Math.max(8, window.innerWidth - w - 8));
    y = clamp(y, 8, Math.max(8, window.innerHeight - h - 8));
    tip.style.setProperty('--x', x + 'px');
    tip.style.setProperty('--y', y + 'px');
  }

  function showTipFor(el, clientX, clientY) {
    const id = el.getAttribute('data-loc-id');
    const item = byId.get(id);
    if (!item) return;
    if (hotId !== id) { setHot(id); fillTip(item); }
    positionTip(clientX, clientY);
    tip.classList.add('is-visible');
    tip.setAttribute('aria-hidden', 'false');
  }

  function hideTip() {
    tip.classList.remove('is-visible');
    tip.setAttribute('aria-hidden', 'true');
    if (!drag || !drag.moved) setHot(null);
  }

  stage.addEventListener('pointermove', (event) => {
    if (event.pointerType !== 'mouse' || event.buttons !== 0) return;
    if (drag && drag.moved) { hideTip(); return; }
    const target = event.target instanceof Element ? event.target.closest('[data-loc-id]') : null;
    if (target && stage.contains(target)) showTipFor(target, event.clientX, event.clientY);
    else hideTip();
  });
  stage.addEventListener('pointerleave', () => { if (!drag) hideTip(); });
  stage.addEventListener('pointerdown', hideTip, { capture: true });
  window.addEventListener('blur', hideTip);

  /* ── Поиск по 196 локациям ────────────────────────────────────────────── */
  let matches = [];
  let highlighted = -1;

  function renderSearch() {
    const query = searchInput.value.trim().toLocaleLowerCase('ru-RU');
    searchWrap.classList.toggle('has-query', query.length > 0);
    searchResults.innerHTML = '';
    highlighted = -1;
    if (!query) { matches = []; searchWrap.classList.remove('is-open'); return; }
    const compact = query.replace(/ё/g, 'е');
    matches = catalog.filter((item) => item.title.toLocaleLowerCase('ru-RU').replace(/ё/g, 'е').includes(compact));
    matches.sort((a, b) => {
      const aa = a.title.toLocaleLowerCase('ru-RU'), bb = b.title.toLocaleLowerCase('ru-RU');
      const as = aa.startsWith(query) ? 0 : 1, bs = bb.startsWith(query) ? 0 : 1;
      return as - bs || aa.localeCompare(bb, 'ru');
    });
    if (!matches.length) {
      const empty = document.createElement('div');
      empty.className = 'atlas-results__empty';
      empty.textContent = 'Ничего не нашлось. Попробуйте часть названия — например, «таверна», «озеро» или «академия».';
      searchResults.appendChild(empty);
      searchWrap.classList.add('is-open');
      return;
    }
    const shown = matches.slice(0, 24);
    shown.forEach((item) => {
      const a = document.createElement('a');
      a.className = 'atlas-result';
      a.setAttribute('role', 'option');
      a.href = locationHref(item.id);
      a.dataset.locId = item.id;
      const dot = document.createElement('span'); dot.className = 'atlas-result__dot'; dot.style.background = REGION_COLORS[item.region] || '#d9b56e';
      const main = document.createElement('span'); main.className = 'atlas-result__main';
      const title = document.createElement('span'); title.className = 'atlas-result__title'; title.textContent = item.title;
      const meta = document.createElement('span'); meta.className = 'atlas-result__meta';
      meta.textContent = item.region === 'Illior' ? `Иллиор · № ${item.n} · ${item.group}` : `${item.regionLabel} · карта мира`;
      main.append(title, meta);
      const arrow = document.createElement('span'); arrow.className = 'atlas-result__arrow'; arrow.setAttribute('aria-hidden', 'true'); arrow.textContent = '→';
      a.append(dot, main, arrow);
      searchResults.appendChild(a);
    });
    if (matches.length > shown.length) {
      const more = document.createElement('div'); more.className = 'atlas-results__empty';
      more.textContent = `Показаны первые ${shown.length} из ${matches.length}. Уточните запрос.`;
      searchResults.appendChild(more);
    }
    searchWrap.classList.add('is-open');
  }

  function closeSearch() { searchWrap.classList.remove('is-open'); highlighted = -1; }
  function moveHighlight(direction) {
    const items = Array.from(searchResults.querySelectorAll('.atlas-result'));
    if (!items.length) return;
    highlighted = (highlighted + direction + items.length) % items.length;
    items.forEach((el, i) => el.classList.toggle('is-keyactive', i === highlighted));
    items[highlighted].scrollIntoView({ block: 'nearest' });
  }

  searchInput.addEventListener('input', renderSearch);
  searchInput.addEventListener('focus', () => { if (searchInput.value.trim()) renderSearch(); });
  searchInput.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown') { event.preventDefault(); moveHighlight(1); }
    else if (event.key === 'ArrowUp') { event.preventDefault(); moveHighlight(-1); }
    else if (event.key === 'Enter') {
      const items = Array.from(searchResults.querySelectorAll('.atlas-result'));
      const pick = items[highlighted >= 0 ? highlighted : 0];
      if (pick) { event.preventDefault(); window.location.assign(pick.href); }
    } else if (event.key === 'Escape') {
      event.preventDefault();
      if (searchInput.value) { searchInput.value = ''; renderSearch(); } else { searchInput.blur(); closeSearch(); }
    }
  });
  searchClear.addEventListener('click', () => { searchInput.value = ''; renderSearch(); searchInput.focus(); });
  searchResults.addEventListener('mousedown', (event) => event.preventDefault());
  document.addEventListener('pointerdown', (event) => {
    if (!searchWrap.contains(event.target)) closeSearch();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey && document.activeElement !== searchInput && !/^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName)) {
      event.preventDefault(); searchInput.focus();
    }
  });
  searchResults.addEventListener('click', (event) => {
    const pick = event.target instanceof Element ? event.target.closest('.atlas-result') : null;
    if (!pick) return;
    event.preventDefault();
    window.location.assign(pick.href);
  });

  // Даже до загрузки листов возврат из атласа ведёт на реальный index.html,
  // а в Android сохраняет нативную верхнюю панель «← К приложению».
  document.querySelectorAll('.atlas-brand, .atlas-back').forEach((link) => { link.href = appHref().href; });
  boot();
})();
