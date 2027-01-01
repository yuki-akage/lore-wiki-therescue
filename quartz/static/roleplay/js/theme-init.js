/*
 * The Rescue · colour theme bootstrap (classic synchronous script, no modules).
 *
 * Loaded in <head> BEFORE the stylesheets and the app module so the resolved
 * theme is on <html> for the very first paint (no light flash in dark mode).
 * The stored preference is untrusted input: only the exact strings 'light'
 * and 'dark' are accepted; everything else falls back to the system scheme.
 *
 * Public API: window.RescueTheme
 *   getPreference() -> 'light' | 'dark' | 'system'
 *   getTheme()      -> 'light' | 'dark' (what is actually painted now)
 *   setPreference('light' | 'dark' | 'system' | null) -> resolved theme
 *   setTheme(...)   -> alias of setPreference
 *   toggle()        -> explicitly flips the currently painted theme
 * Event: window 'rescue:themechange' (detail: { theme, preference })
 *
 * Written in conservative ES5 so older Android WebViews can parse it.
 */
(function (window, document) {
  'use strict';

  if (window.RescueTheme) return;

  var STORAGE_KEY = 'the-rescue-theme';
  var EVENT_NAME = 'rescue:themechange';
  var LABEL_TO_DARK = 'Включить тёмную тему';
  var LABEL_TO_LIGHT = 'Включить светлую тему';
  var META_COLORS = { light: '#561220', dark: '#120b16' };
  var root = document.documentElement;
  var media = null;

  try {
    if (typeof window.matchMedia === 'function') {
      media = window.matchMedia('(prefers-color-scheme: dark)');
    }
  } catch (e) { media = null; }

  // 'system' means "no manual override": the OS scheme decides.
  var preference = 'system';
  var theme = 'light';
  var calibrated = false;
  var controlsBound = false;

  function normalize(value) {
    return value === 'light' || value === 'dark' ? value : null;
  }

  // Some privacy modes throw on merely reading window.localStorage.
  function storage() {
    try { return window.localStorage || null; } catch (e) { return null; }
  }

  function readStored() {
    try {
      var store = storage();
      return store ? normalize(store.getItem(STORAGE_KEY)) : null;
    } catch (e) { return null; }
  }

  function writeStored(value) {
    try {
      var store = storage();
      if (!store) return false;
      if (value === 'light' || value === 'dark') store.setItem(STORAGE_KEY, value);
      else store.removeItem(STORAGE_KEY);
      return true;
    } catch (e) { return false; }
  }

  function systemTheme() {
    try { return media && media.matches ? 'dark' : 'light'; } catch (e) { return 'light'; }
  }

  function resolve(pref) {
    return pref === 'light' || pref === 'dark' ? pref : systemTheme();
  }

  function themeColorMeta() {
    return document.querySelector('meta[name="theme-color"]');
  }

  function syncControls() {
    var label = theme === 'dark' ? LABEL_TO_LIGHT : LABEL_TO_DARK;
    var next = theme === 'dark' ? 'light' : 'dark';
    var nodes = document.querySelectorAll('[data-theme-toggle]');
    for (var i = 0; i < nodes.length; i += 1) {
      var node = nodes[i];
      if (node.getAttribute('aria-label') !== label) node.setAttribute('aria-label', label);
      if (node.getAttribute('title') !== label) node.setAttribute('title', label);
      node.setAttribute('data-theme-next', next);
      node.setAttribute('data-current-theme', theme);
    }
  }

  function emit() {
    try {
      var detail = { theme: theme, preference: preference };
      var event;
      if (typeof window.CustomEvent === 'function') {
        event = new window.CustomEvent(EVENT_NAME, { detail: detail });
      } else if (document.createEvent) {
        event = document.createEvent('CustomEvent');
        event.initCustomEvent(EVENT_NAME, false, false, detail);
      } else {
        return;
      }
      window.dispatchEvent(event);
    } catch (e) { /* observers are optional */ }
  }

  function apply(announce) {
    var next = resolve(preference);
    var previous = theme;
    theme = next;
    calibrated = true;

    // Static, validated values only — never interpolate stored strings.
    root.setAttribute('data-theme', theme);
    root.setAttribute('data-theme-preference', preference);
    try { root.style.colorScheme = theme; } catch (e) { /* CSS rules still cover it */ }
    try {
      var meta = themeColorMeta();
      if (meta) meta.setAttribute('content', theme === 'dark' ? META_COLORS.dark : META_COLORS.light);
    } catch (e) { /* optional meta */ }

    syncControls();
    if (announce || previous !== theme) emit();
  }

  function preferenceFrom(value) {
    if (value === null || value === undefined) return 'system';
    if (value === 'system' || value === 'auto' || value === 'default') return 'system';
    return normalize(value);
  }

  function setPreference(value) {
    var next = preferenceFrom(value);
    if (next === null) return theme; // invalid input changes nothing
    preference = next;
    // Persist first when possible; a blocked/full storage must not break the toggle.
    writeStored(preference === 'system' ? null : preference);
    apply(true);
    return theme;
  }

  function toggle() {
    return setPreference(theme === 'dark' ? 'light' : 'dark');
  }

  function onSystemChange() {
    // OS changes only matter while the user has not chosen explicitly.
    if (preference === 'system') apply(true);
  }

  function onStorage(event) {
    if (!event || (event.key !== null && event.key !== STORAGE_KEY)) return;
    var stored = readStored();
    if (stored === null) stored = normalize(event.newValue);
    preference = stored || 'system';
    apply(true);
  }

  function onToggleClick(event) {
    var node = event.target;
    while (node && node !== document && node.nodeType === 1) {
      if (node.hasAttribute && node.hasAttribute('data-theme-toggle')) {
        if (node.disabled) return;
        if (event.preventDefault) event.preventDefault();
        toggle();
        return;
      }
      node = node.parentNode;
    }
  }

  function bindControls() {
    if (controlsBound) return;
    controlsBound = true;
    // Delegation also covers controls rendered later and clicks on the SVG <use>.
    document.addEventListener('click', onToggleClick, false);
    syncControls();
  }

  // Initial decision happens immediately, before first paint.
  preference = readStored() || 'system';
  apply(false);

  if (media) {
    try {
      if (typeof media.addEventListener === 'function') media.addEventListener('change', onSystemChange);
      else if (typeof media.addListener === 'function') media.addListener(onSystemChange);
    } catch (e) { /* ancient WebView: theme still follows the initial OS value */ }
  }
  try { window.addEventListener('storage', onStorage); } catch (e) { /* optional */ }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bindControls, false);
  } else {
    bindControls();
  }

  window.RescueTheme = {
    storageKey: STORAGE_KEY,
    getPreference: function () { return preference; },
    getTheme: function () { return theme; },
    setPreference: setPreference,
    setTheme: setPreference,
    toggle: toggle,
    // Read-only-ish helpers for diagnostics/tests; no DOM or storage access.
    isCalibrated: function () { return calibrated; },
  };
}(window, document));
