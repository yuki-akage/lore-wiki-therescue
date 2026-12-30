/** Small dependency-free helpers shared by the browser app and Node tests. */

/** RFC 4122 version 4 UUID. Uses crypto.randomUUID when available. */
export function uuidv4() {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  if (!c || typeof c.getRandomValues !== 'function') throw new Error('crypto_unavailable');
  const bytes = new Uint8Array(16);
  c.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0'));
  return `${hex.slice(0, 4).join('')}-${hex.slice(4, 6).join('')}-${hex.slice(6, 8).join('')}-${hex.slice(8, 10).join('')}-${hex.slice(10, 16).join('')}`;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export function isUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value);
}

/** Coerce any REST value to a string without ever throwing on null. */
export function asText(value) {
  if (value === null || value === undefined) return '';
  return typeof value === 'string' ? value : String(value);
}

/** Collapse all whitespace runs into single spaces (display names, search). */
export function singleLine(value) {
  return asText(value).replace(/\s+/g, ' ').trim();
}

/** Body text: normalize line endings, keep meaningful internal whitespace. */
export function normalizeBody(value) {
  return asText(value).replace(/\r\n?/g, '\n');
}

export function charLength(value) {
  return asText(value).length;
}

/** Russian plural forms: pluralRu(3, ['ответ', 'ответа', 'ответов']) -> 'ответа'. */
export function pluralRu(n, forms) {
  const abs = Math.abs(Number(n) || 0) % 100;
  const last = abs % 10;
  if (abs > 10 && abs < 20) return forms[2];
  if (last === 1) return forms[0];
  if (last >= 2 && last <= 4) return forms[1];
  return forms[2];
}

export function countLabel(n) {
  return `${n} ${pluralRu(n, ['ответ', 'ответа', 'ответов'])}`;
}

const MONTHS_SHORT = ['янв.', 'февр.', 'мар.', 'апр.', 'мая', 'июн.', 'июл.', 'авг.', 'сент.', 'окт.', 'нояб.', 'дек.'];

/** Human Russian timestamp in the viewer's local time, e.g. "28 дек. 2026 г., 14:05". */
export function formatTimestamp(value, { timeZone } = {}) {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  try {
    const parts = new Intl.DateTimeFormat('ru-RU', {
      day: 'numeric', month: 'numeric', year: 'numeric',
      hour: '2-digit', minute: '2-digit', timeZone,
    }).formatToParts(date).reduce((acc, p) => { acc[p.type] = p.value; return acc; }, {});
    const month = MONTHS_SHORT[Number(parts.month) - 1] || `${parts.month}`;
    return `${parts.day} ${month} ${parts.year} г., ${parts.hour}:${parts.minute}`;
  } catch {
    return '';
  }
}

/** Short local clock for the "Обновлено в …" status. */
export function formatClock(value, { timeZone } = {}) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  try {
    return new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit', timeZone }).format(date);
  } catch {
    return '';
  }
}

/** First visible character of a display name, for the optional avatar initial. */
export function initialOf(name) {
  const clean = singleLine(name);
  if (!clean) return '•';
  try {
    const first = Array.from(clean)[0] || '•';
    return first.toLocaleUpperCase('ru-RU');
  } catch {
    return clean[0].toUpperCase();
  }
}

/** Deterministic warm palette tone 0..4 for an avatar. */
export function toneFor(key) {
  const text = asText(key) || 'guest';
  let hash = 0;
  for (let i = 0; i < text.length; i++) hash = ((hash << 5) - hash + text.charCodeAt(i)) | 0;
  return Math.abs(hash) % 5;
}

/** Format integer with non-breaking thousands separators for the counter. */
export function formatInt(n) {
  return String(Math.max(0, Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, '\u00a0');
}

/** Browser/Node crypto-backed opaque state for OAuth adapters. */
export function randomToken(bytes = 32) {
  const c = globalThis.crypto;
  if (!c || typeof c.getRandomValues !== 'function') throw new Error('crypto_unavailable');
  const buf = new Uint8Array(bytes);
  c.getRandomValues(buf);
  return base64Url(buf);
}

export function base64Url(bytes) {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  const base64 = typeof btoa === 'function' ? btoa(binary) : Buffer.from(bytes).toString('base64');
  return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

/** RFC 3986 safe links only (defence in depth; the app currently renders no user URLs). */
export function isSafeExternalUrl(value) {
  try {
    const u = new URL(String(value));
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

/**
 * Android WebView embedding (assets/www/platform/index.html?embedded=app).
 * Any non-empty `embedded` query parameter turns on the host-app mode:
 * no service worker / install prompt, plus a "← К приложению" link.
 */
export function isEmbeddedMode(search) {
  try {
    const params = new URLSearchParams(asText(search));
    return params.has('embedded') && params.get('embedded') !== '0' && params.get('embedded') !== 'false';
  } catch {
    return false;
  }
}
