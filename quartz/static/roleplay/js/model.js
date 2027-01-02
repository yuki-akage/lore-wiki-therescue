/**
 * Pure data layer of The Rescue web client: DB row normalisation, tolerant
 * optional aliases, thread assembly, merge-by-id and local draft persistence.
 * No DOM and no network here, so everything can be unit-tested with Node.
 */
import { asText, singleLine, normalizeBody, isUuid } from './utils.js';

export const STORAGE_KEYS = Object.freeze({
  session: 'therescue.web.session.v1',
  draftPrefix: 'therescue.web.draft.v1.',
  zoneDraftPrefix: 'therescue.web.zoneDraft.v1.',
  zoneReplyDraftPrefix: 'therescue.web.zoneReplyDraft.v1.',
});

/**
 * Community role whitelist. The UI only uses this for convenience affordances
 * (showing admin controls); every privileged action is enforced by the server.
 * Unknown/missing values safely fall back to an ordinary member.
 */
export const PROFILE_ROLES = Object.freeze(['member', 'moderator', 'admin']);

export function normalizeRole(value) {
  const role = String(value ?? '').trim().toLowerCase();
  return PROFILE_ROLES.includes(role) ? role : 'member';
}

/** Profile photos are stored as optimized square WebP data URLs only. */
export const AVATAR_DATA_PREFIX = 'data:image/webp;base64,';
export const AVATAR_DATA_MAX_LENGTH = 300000;

/**
 * Accept only a strict, size-bounded, standard-base64 WebP data URL for an
 * avatar. Anything else (external URL, script-ish data URL, oversized value,
 * malformed base64) becomes null so the UI draws the monogram fallback.
 */
export function trustedAvatarData(value) {
  if (typeof value !== 'string' || value.length > AVATAR_DATA_MAX_LENGTH || !value.startsWith(AVATAR_DATA_PREFIX)) return null;
  const payload = value.slice(AVATAR_DATA_PREFIX.length);
  if (!payload || payload.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(payload)) return null;
  return value;
}

function readCount(row, keys) {
  for (const key of keys) {
    const value = row[key];
    if (value === null || value === undefined || value === '') continue;
    const n = Number(value);
    if (Number.isFinite(n) && n >= 0) return Math.floor(n);
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/* Locations                                                                  */
/* -------------------------------------------------------------------------- */

export function normalizeLocation(row) {
  if (!row || typeof row !== 'object') return null;
  const rawSource = singleLine(row.source ?? row.origin ?? '').toLowerCase();
  const legacyRaw = row.legacy_topic_id ?? row.legacyTopicId ?? null;
  const legacyTopicId = legacyRaw === null || legacyRaw === undefined || legacyRaw === '' ? null : legacyRaw;
  // Backend contract: locations.source in ('vk', 'app'); legacy VK topics also
  // carry legacy_topic_id. Tolerant fallback: any archive-looking source token.
  const legacy = legacyTopicId !== null || rawSource === 'vk' || /(^|[_\-\s])(vk|legacy|archive|import|migrat)/i.test(rawSource);
  const source = rawSource || (legacy ? 'vk' : 'app');
  const id = asText(row.id);
  // Cover art for migrated VK locations is bundled with the static shell and
  // addressed by the original discussion topic id. Explicit cover_url wins,
  // which leaves room for community-uploaded covers later.
  const explicitCover = singleLine(row.cover_url ?? row.coverUrl ?? '');
  const numericLegacyTopic = legacyTopicId !== null && /^\d+$/.test(asText(legacyTopicId)) ? asText(legacyTopicId) : '';
  const coverUrl = explicitCover || (numericLegacyTopic ? `assets/location-covers/${numericLegacyTopic}.webp` : null);
  return {
    id,
    title: singleLine(row.title ?? row.name) || 'Без названия',
    region: singleLine(row.region ?? row.region_title ?? ''),
    description: normalizeBody(row.description ?? row.details ?? '').trim(),
    source,
    sourceLabel: locationSourceLabel(source, legacy),
    legacy,
    legacyTopicId,
    coverUrl,
    slug: row.slug ?? null,
    createdBy: row.created_by ?? row.createdBy ?? null,
    isLocked: Boolean(row.is_locked ?? row.isLocked ?? false),
    createdAt: row.created_at ?? row.createdAt ?? null,
    updatedAt: row.updated_at ?? row.updatedAt ?? null,
    postsCount: readCount(row, ['posts_count', 'post_count', 'messages_count', 'message_count', 'feed_count', 'entries_count', 'posts_total']),
  };
}

export function locationSourceLabel(source, legacy) {
  const s = asText(source).toLowerCase();
  if (legacy || s === 'vk') return 'Архив VK';
  if (!s || s === 'app' || s === 'web' || s === 'manual' || s === 'community') return 'Сообщество';
  return s;
}

/** Catalog order: community-created first (newest on top), then VK archive A→Я. */
export function sortLocationsForCatalog(locations) {
  const collator = new Intl.Collator('ru', { sensitivity: 'base', numeric: true });
  return [...locations].sort((a, b) => {
    if (a.legacy !== b.legacy) return a.legacy ? 1 : -1;
    if (!a.legacy) {
      const ca = Date.parse(a.createdAt || '') || 0;
      const cb = Date.parse(b.createdAt || '') || 0;
      if (cb !== ca) return cb - ca;
    }
    return collator.compare(a.title, b.title) || String(a.id).localeCompare(String(b.id));
  });
}

export function filterLocations(locations, query) {
  const q = singleLine(query).toLocaleLowerCase('ru-RU');
  if (!q) return [...locations];
  const terms = q.split(' ').filter(Boolean);
  return locations.filter((loc) => {
    const haystack = [loc.title, loc.region, loc.description, loc.sourceLabel, loc.legacy ? 'vk vk архив legacy' : 'app сообщество community']
      .join(' ').toLocaleLowerCase('ru-RU');
    return terms.every((term) => haystack.includes(term));
  });
}

/* -------------------------------------------------------------------------- */
/* Posts                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * Map a post_feed row to the client model. Backend columns:
 * id, location_id, author_id, author_label, body, reply_to_post_id, source,
 * legacy_comment_id, client_guid, created_at, imported_at, edited_at,
 * author_display, avatar_url, reply_author, reply_body, reply_created_at.
 * Optional aliases are accepted so the UI tolerates schema additions.
 */
export function normalizePost(row) {
  if (!row || typeof row !== 'object' || row.id === null || row.id === undefined) return null;
  const id = asText(row.id);
  if (!id) return null;
  const rawSource = singleLine(row.source ?? '').toLowerCase();
  const legacyCommentRaw = row.legacy_comment_id ?? row.legacyCommentId ?? null;
  const legacyCommentId = legacyCommentRaw === null || legacyCommentRaw === undefined || legacyCommentRaw === '' ? null : legacyCommentRaw;
  const importedAt = row.imported_at ?? row.importedAt ?? null;
  const archive = rawSource === 'vk_import' || rawSource === 'vk' || legacyCommentId !== null || /(^|[_\-\s])(vk|archive|legacy|import)/i.test(rawSource);
  const replyToRaw = row.reply_to_post_id ?? row.replyToPostId ?? row.parent_id ?? null;
  const replyToId = replyToRaw === null || replyToRaw === undefined || replyToRaw === '' ? null : asText(replyToRaw);
  const authorLabel = singleLine(row.author_label ?? row.authorLabel ?? '');
  const authorDisplay = singleLine(row.author_display ?? row.authorDisplay ?? row.display_name ?? '') || authorLabel || (archive ? 'Участник VK' : 'Участник');
  // The view coalesces reply_author even for roots; only trust it for actual replies.
  const replyAuthor = replyToId ? singleLine(row.reply_author ?? row.replyAuthor ?? '') : '';
  const replyBody = replyToId ? normalizeBody(row.reply_body ?? row.replyBody ?? '') : '';
  // v1.4 multi-recipient replies: reply_target_ids lists every addressee post
  // (primary first). Old/offline rows without the column fall back to the parent.
  const rawTargets = Array.isArray(row.reply_target_ids ?? row.replyTargetIds) ? (row.reply_target_ids ?? row.replyTargetIds) : [];
  const replyTargetIds = [];
  for (const target of rawTargets) {
    const targetId = asText(target);
    if (targetId && !replyTargetIds.includes(targetId)) replyTargetIds.push(targetId);
  }
  if (replyToId && !replyTargetIds.includes(replyToId)) replyTargetIds.unshift(replyToId);
  const createdAt = row.created_at ?? row.createdAt ?? null;
  return {
    id,
    locationId: asText(row.location_id ?? row.locationId ?? ''),
    authorId: row.author_id ?? row.authorId ?? null,
    authorLabel,
    authorDisplay,
    avatarUrl: trustedAvatarData(row.avatar_url ?? row.avatarUrl ?? null),
    body: normalizeBody(row.body ?? row.content ?? ''),
    replyToId,
    replyTargetIds,
    replyAuthor: replyAuthor || null,
    replyBody: replyBody || null,
    replyCreatedAt: replyToId ? (row.reply_created_at ?? row.replyCreatedAt ?? null) : null,
    replyCount: readCount(row, ['reply_count', 'replies_count', 'children_count', 'replies_total']),
    createdAt,
    editedAt: row.edited_at ?? row.editedAt ?? null,
    importedAt,
    source: rawSource || null,
    archive,
    legacyCommentId,
    clientGuid: row.client_guid ?? null,
  };
}

export function normalizePosts(rows) {
  const out = [];
  const seen = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    const post = normalizePost(row);
    if (!post || seen.has(post.id)) continue;
    seen.add(post.id);
    out.push(post);
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* Game zones (migration 0011): legends and meetings outside the map          */
/* -------------------------------------------------------------------------- */

export const ZONE_CATEGORIES = Object.freeze(['flashback', 'flashforward', 'episode']);
export const ZONE_ARCHIVE_STATES = Object.freeze(['open', 'closed', 'frozen', 'completed']);
export const ZONE_CATEGORY_LABELS = Object.freeze({
  flashback: 'FlashBack',
  flashforward: 'FlashForward',
  episode: 'Episode',
});
export const ZONE_ARCHIVE_STATE_LABELS = Object.freeze({
  closed: 'Закрыт',
  frozen: 'Заморожен',
  completed: 'Завершён',
});

/** Whitelist category tokens. Unknown/missing values fall into the neutral Episode bucket. */
export function normalizeZoneCategory(value) {
  const raw = asText(value).trim().toLowerCase();
  return ZONE_CATEGORIES.includes(raw) ? raw : 'episode';
}

/** Whitelist archive states. Unknown/missing values never paint a misleading status badge. */
export function normalizeZoneArchiveState(value) {
  const raw = asText(value).trim().toLowerCase();
  return ZONE_ARCHIVE_STATES.includes(raw) ? raw : 'open';
}

export function zoneCategoryLabel(category) {
  return ZONE_CATEGORY_LABELS[normalizeZoneCategory(category)];
}

/** Human badge only for non-open states; open and unknown render nothing. */
export function zoneArchiveStateLabel(state) {
  const raw = asText(state).trim().toLowerCase();
  return ZONE_ARCHIVE_STATE_LABELS[raw] || '';
}

function safeHttpsUrl(value) {
  const raw = asText(value).trim();
  if (!raw || raw.length > 2048) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    return url.href;
  } catch {
    return null;
  }
}

function nonNegativeInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.min(Math.floor(n), 9007199254740991) : 0;
}

/**
 * Sanitize the compact VK attachment projection stored on zone posts:
 * photo {id,url,width,height}, audio {title,artist,duration,url},
 * doc {title,ext,size,url}. Only passive, strict-https entries survive;
 * unknown types and anything script-ish are dropped. Always returns a new array.
 */
export function normalizeZoneAttachments(value) {
  let raw = value;
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { raw = []; }
  }
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const type = asText(item.type).trim().toLowerCase();
    const url = safeHttpsUrl(item.url);
    if (!url) continue;
    if (type === 'photo') {
      out.push({
        type: 'photo',
        id: nonNegativeInt(item.id),
        url,
        width: nonNegativeInt(item.width),
        height: nonNegativeInt(item.height),
      });
    } else if (type === 'audio') {
      out.push({
        type: 'audio',
        title: singleLine(item.title) || 'Аудиозапись',
        artist: singleLine(item.artist),
        duration: nonNegativeInt(item.duration),
        url,
      });
    } else if (type === 'doc') {
      const ext = asText(item.ext).trim().toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12);
      out.push({
        type: 'doc',
        title: singleLine(item.title) || 'Документ',
        ext,
        size: nonNegativeInt(item.size),
        url,
      });
    }
  }
  return out;
}

/**
 * Normalize a game_zone_directory row. Plain text is kept verbatim (line
 * breaks included) and only ever rendered through text nodes. No location
 * fields are produced here: zones stay outside state.locations and the atlas.
 */
export function normalizeGameZone(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  const id = asText(row.id).trim();
  if (!id) return null;
  const legacyRaw = row.legacy_topic_id ?? row.legacyTopicId ?? null;
  const legacyTopicId = legacyRaw === null || legacyRaw === undefined || legacyRaw === '' ? null : legacyRaw;
  const comments = readCount(row, ['comments_count', 'commentsCount', 'reply_count', 'replies_count']);
  return {
    id,
    legacyTopicId,
    category: normalizeZoneCategory(row.category ?? row.kind ?? row.zone_kind),
    title: singleLine(row.title ?? row.topic_title ?? '') || 'Без названия',
    archiveState: normalizeZoneArchiveState(row.archive_state ?? row.archiveState ?? row.state),
    description: normalizeBody(row.description ?? '').trim(),
    originalText: normalizeBody(row.original_text ?? row.originalText ?? '').trim(),
    originalAuthorLabel: singleLine(row.original_author_label ?? row.originalAuthorLabel ?? ''),
    attachments: normalizeZoneAttachments(row.attachments),
    sourceCreatedAt: row.source_created_at ?? row.sourceCreatedAt ?? null,
    sourceUpdatedAt: row.source_updated_at ?? row.sourceUpdatedAt ?? null,
    commentsCount: comments ?? 0,
    // Migration 0012 (appended columns). VK archive rows keep NULL here.
    source: asText(row.source).trim().toLowerCase() === 'app' ? 'app' : 'vk',
    createdBy: asText(row.created_by ?? row.createdBy ?? '').trim() || null,
    stateChangedAt: row.state_changed_at ?? row.stateChangedAt ?? null,
    stateChangedBy: asText(row.state_changed_by ?? row.stateChangedBy ?? '').trim() || null,
    clientGuid: isUuid(row.client_guid ?? row.clientGuid) ? asText(row.client_guid ?? row.clientGuid).trim() : null,
  };
}

export function normalizeGameZones(rows) {
  const out = [];
  const seen = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    const zone = normalizeGameZone(row);
    if (!zone || seen.has(zone.id)) continue;
    seen.add(zone.id);
    out.push(zone);
  }
  return out;
}

/** Local category filtering; never mutates the array, navigation or other state. */
export function filterGameZones(items, filter) {
  const list = Array.isArray(items) ? items : [];
  const category = asText(filter).trim().toLowerCase();
  if (!ZONE_CATEGORIES.includes(category)) return [...list];
  return list.filter((zone) => zone && zone.category === category);
}

export function zoneCategoryCounts(items) {
  const list = Array.isArray(items) ? items : [];
  const counts = { all: list.length, flashback: 0, flashforward: 0, episode: 0 };
  for (const zone of list) {
    if (!zone) continue;
    const category = normalizeZoneCategory(zone.category);
    counts[category] += 1;
  }
  return counts;
}

/**
 * Normalize a game_zone_feed row for the archive renderer. Output keeps both
 * the zone vocabulary (zoneId/authorName/authorAvatarUrl/replyToPostId) and
 * aliases understood by the classic post renderer (locationId/authorDisplay/
 * avatarUrl/replyToId). Imported VK authors are plain labels, never accounts.
 */
export function normalizeGameZonePost(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  const id = asText(row.id).trim();
  if (!id) return null;
  const zoneId = asText(row.zone_id ?? row.zoneId ?? row.location_id ?? row.locationId ?? '').trim();
  const authorRaw = row.author_id ?? row.authorId ?? null;
  const authorId = authorRaw === null || authorRaw === undefined || authorRaw === '' ? null : asText(authorRaw);
  const legacyCommentRaw = row.legacy_comment_id ?? row.legacyCommentId ?? null;
  const legacyCommentId = legacyCommentRaw === null || legacyCommentRaw === undefined || legacyCommentRaw === '' ? null : legacyCommentRaw;
  const legacyAuthorRaw = row.legacy_author_id ?? row.legacyAuthorId ?? null;
  const legacyAuthorId = legacyAuthorRaw === null || legacyAuthorRaw === undefined || legacyAuthorRaw === '' ? null : legacyAuthorRaw;
  const rawSource = singleLine(row.source ?? '').toLowerCase();
  const source = rawSource === 'app' ? 'app' : (rawSource === 'vk_import' || rawSource === 'vk' ? 'vk_import' : (legacyCommentId !== null || authorId === null ? 'vk_import' : 'app'));
  const archive = source === 'vk_import';
  const replyRaw = row.reply_to_post_id ?? row.replyToPostId ?? row.reply_to_id ?? row.replyToId ?? null;
  const replyToPostId = replyRaw === null || replyRaw === undefined || replyRaw === '' ? null : asText(replyRaw);
  const authorLabel = singleLine(row.author_label ?? row.authorLabel ?? '');
  const authorName = singleLine(row.author_name ?? row.authorName ?? row.author_display ?? row.authorDisplay ?? '') || authorLabel || 'Участник';
  const avatarUrl = trustedAvatarData(row.author_avatar_url ?? row.authorAvatarUrl ?? row.avatar_url ?? row.avatarUrl ?? null);
  const usernameRaw = singleLine(row.author_username ?? row.authorUsername ?? row.username ?? '');
  return {
    id,
    zoneId,
    locationId: zoneId,
    authorId,
    authorName,
    authorUsername: usernameRaw || null,
    authorRole: normalizeRole(row.author_role ?? row.authorRole ?? row.role ?? 'member'),
    authorLabel,
    authorDisplay: authorName,
    authorAvatarUrl: avatarUrl,
    avatarUrl,
    body: normalizeBody(row.body ?? row.content ?? ''),
    replyToPostId,
    replyToId: replyToPostId,
    replyTargetIds: replyToPostId ? [replyToPostId] : [],
    attachments: normalizeZoneAttachments(row.attachments),
    createdAt: row.created_at ?? row.createdAt ?? null,
    editedAt: row.edited_at ?? row.editedAt ?? null,
    source,
    archive,
    legacyCommentId,
    legacyAuthorId,
    clientGuid: row.client_guid ?? row.clientGuid ?? null,
  };
}

export function normalizeGameZonePosts(rows) {
  const out = [];
  const seen = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    const post = normalizeGameZonePost(row);
    if (!post || seen.has(post.id)) continue;
    seen.add(post.id);
    out.push(post);
  }
  return out;
}

function stripVkMentions(value) {
  return asText(value)
    .replace(/\[(?:id|club|public|event|market|photo|video|audio|doc)[^\]]*?\|([^\]]+)\]/gi, '$1')
    .replace(/\[(?:https?:\/\/|https?:\/\/m\.vk\.com\/)[^\]]*?\|([^\]]+)\]/gi, '$1')
    .replace(/\[(?:id|club|public|event)[0-9]+\|([^\]]+)\]/gi, '$1');
}

/**
 * Meaningful card excerpt: drop the service markers (participants / time /
 * place / rules) and keep the first narrative paragraph after them. Full
 * line breaks and text are never modified in the stored description itself.
 */
export function zoneExcerpt(description, maxLength = 200) {
  const max = Number.isFinite(Number(maxLength)) && Number(maxLength) > 20 ? Math.floor(Number(maxLength)) : 200;
  const text = stripVkMentions(normalizeBody(description ?? ''));
  const narrative = [];
  for (const line of text.split('\n')) {
    const marker = line.match(/^\s*[►▸▹▶]+\s*(.*)$/);
    if (marker) {
      const rest = marker[1];
      const inline = rest.match(/^([^:]{1,100}):\s*(\S.*)$/);
      if (inline && /(описан|сюжет|завяз|истори|легенд)/i.test(inline[1])) narrative.push(inline[2]);
      continue;
    }
    // Rule enumerations from the old VK header are never narrative copy.
    if (/^\s*[➀-➉❶-❿]/.test(line)) continue;
    narrative.push(line);
  }
  let clean = narrative.join(' ').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const chars = Array.from(clean);
  if (chars.length <= max) return clean;
  let cut = chars.slice(0, max).join('');
  const lastSpace = cut.lastIndexOf(' ');
  if (lastSpace > Math.floor(max * 0.55)) cut = cut.slice(0, lastSpace);
  cut = cut.replace(/[\s,.;:—–-]+$/u, '');
  return `${cut}…`;
}

export function normalizeLocations(rows) {
  const out = [];
  const seen = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    const loc = normalizeLocation(row);
    if (!loc || !loc.id || seen.has(loc.id)) continue;
    seen.add(loc.id);
    out.push(loc);
  }
  return out;
}

export function createdAsc(a, b) {
  const ta = Date.parse(a?.createdAt || '');
  const tb = Date.parse(b?.createdAt || '');
  const va = Number.isNaN(ta) ? 0 : ta;
  const vb = Number.isNaN(tb) ? 0 : tb;
  if (va !== vb) return va - vb;
  return asText(a?.id).localeCompare(asText(b?.id));
}

/**
 * Merge one RPC-returned game-zone post into the locally rendered timeline.
 * The reply is placed in the same ascending chronological order as the feed;
 * an idempotent retry that returns an already present row never duplicates it.
 * The input array is never mutated; `added` tells the caller whether the
 * zone's comments counter should grow by one.
 */
export function mergeZonePost(posts, incoming) {
  const list = Array.isArray(posts) ? posts : [];
  if (!incoming || typeof incoming !== 'object' || !asText(incoming.id)) return { posts: [...list], added: false };
  const next = [...list];
  const index = next.findIndex((post) => post && post.id === incoming.id);
  if (index >= 0) next[index] = incoming;
  else next.push(incoming);
  next.sort(createdAsc);
  return { posts: next, added: index < 0 };
}

/**
 * Validate a new game-zone root/reply before the RPC. The trimmed text is the
 * payload (1..20000 characters, matching publish_game_zone_post); the stored
 * draft keeps the user's original line breaks/whitespace until success.
 */
export function validateZonePostBody(value, maxLength = 20000) {
  const text = asText(value);
  const body = text.trim();
  const max = Number.isFinite(Number(maxLength)) && Number(maxLength) > 0 ? Math.floor(Number(maxLength)) : 20000;
  if (!body) return { ok: false, body: '', error: 'Введите текст поста — пустое сообщение отправить нельзя.' };
  if (body.length > max) return { ok: false, body: '', error: `Текст слишком длинный: максимум ${formatPostLimit(max)} символов.` };
  return { ok: true, body, error: null };
}

/* -------------------------------------------------------------------------- */
/* Admin management of game zones (migration 0012)                            */
/* -------------------------------------------------------------------------- */

const ASCII_TRIM_RE = /^[ \t\n\r\f\v]+|[ \t\n\r\f\v]+$/g;
const ASCII_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * Normalize/validate a new zone title like create_game_zone: trim ASCII
 * whitespace at the edges, reject any remaining C0/C1 control character
 * (including internal tabs/newlines), collapse runs of ordinary spaces, count
 * Unicode code points (1..120). The RPC remains the authority.
 */
export function validateZoneAdminTitle(value, maxLength = 120) {
  const max = Number.isFinite(Number(maxLength)) && Number(maxLength) > 0 ? Math.floor(Number(maxLength)) : 120;
  const trimmed = asText(value).replace(ASCII_TRIM_RE, '');
  if (!trimmed) return { ok: false, value: '', error: 'Укажите название игровой зоны.' };
  if (ASCII_CONTROL_RE.test(trimmed)) return { ok: false, value: '', error: 'В названии не должно быть управляющих символов, табуляции и переносов строк.' };
  const title = trimmed.replace(/ {2,}/g, ' ');
  if (Array.from(title).length > max) return { ok: false, value: '', error: `Название игровой зоны должно быть не длиннее ${max} символов.` };
  return { ok: true, value: title, error: null };
}

/** Normalize/validate the multiline plain-text description: trimmed 1..5000, inner line breaks kept. */
export function validateZoneAdminDescription(value, maxLength = 5000) {
  const max = Number.isFinite(Number(maxLength)) && Number(maxLength) > 0 ? Math.floor(Number(maxLength)) : 5000;
  const trimmed = asText(value).replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '');
  if (!trimmed) return { ok: false, value: '', error: 'Напишите описание игровой зоны — оно станет оригинальным описанием истории.' };
  if (Array.from(trimmed).length > max) return { ok: false, value: '', error: `Описание игровой зоны должно быть не длиннее ${formatPostLimit(max)} символов.` };
  return { ok: true, value: trimmed, error: null };
}

/** Only the three existing zone categories can be created; no arbitrary kind. */
export function validateZoneAdminCategory(value) {
  const category = asText(value).trim().toLowerCase();
  if (!ZONE_CATEGORIES.includes(category)) return { ok: false, value: '', error: 'Выберите одну из категорий: FlashBack, FlashForward или Episode.' };
  return { ok: true, value: category, error: null };
}

/** Insert/replace a zone returned by admin RPC, preserving the newest-first directory order. */
export function mergeGameZone(items, incoming) {
  const list = Array.isArray(items) ? items : [];
  if (!incoming || typeof incoming !== 'object' || !asText(incoming.id)) return [...list];
  const exists = list.some((item) => item && item.id === incoming.id);
  const next = exists ? list.map((item) => (item && item.id === incoming.id ? incoming : item)) : [incoming, ...list];
  return next.slice().sort((a, b) => {
    const ta = Date.parse(a?.sourceCreatedAt || '');
    const tb = Date.parse(b?.sourceCreatedAt || '');
    const va = Number.isNaN(ta) ? 0 : ta;
    const vb = Number.isNaN(tb) ? 0 : tb;
    if (va !== vb) return vb - va;
    return asText(a?.id).localeCompare(asText(b?.id));
  });
}

function formatPostLimit(max) {
  return String(max).replace(/\B(?=(\d{3})+(?!\d))/g, '\u00a0');
}

function fingerprint(post) {
  return [
    post.authorDisplay, post.body, post.replyToId, (post.replyTargetIds || []).join(','), post.replyAuthor, post.replyBody,
    post.createdAt, post.replyCount ?? '', post.source ?? '', post.archive ? '1' : '0',
    post.editedAt ?? '', post.locationId ?? '',
  ].join('\u0001');
}

/**
 * Merge freshly fetched/RPC rows into the existing feed by id. Existing rows
 * are kept when nothing changed (stable references); locally known rows are
 * never dropped by a stale in-flight poll. Returns a new array + diff info.
 */
export function mergePosts(existingPosts, incomingPosts) {
  const map = new Map();
  for (const post of existingPosts || []) {
    if (post && post.id !== null && post.id !== undefined) map.set(String(post.id), post);
  }
  const addedIds = [];
  let changed = false;
  for (const incoming of incomingPosts || []) {
    if (!incoming || incoming.id === null || incoming.id === undefined) continue;
    const id = String(incoming.id);
    const prev = map.get(id);
    if (!prev) {
      map.set(id, incoming);
      addedIds.push(id);
      changed = true;
    } else if (fingerprint(prev) !== fingerprint(incoming)) {
      map.set(id, { ...prev, ...incoming });
      changed = true;
    }
  }
  return { posts: Array.from(map.values()), addedIds, changed };
}

/* -------------------------------------------------------------------------- */
/* Threads                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Assemble readable threads: roots sorted created_at ASC, descendants grouped
 * under their root in depth-first chronological order. Visual indentation is
 * capped at `maxNest` extra steps (depth 1 → 0, depth 2 → 1, depth ≥ 3 → 2 on
 * the model side); logical depth is always preserved. Missing parents and
 * cycles degrade gracefully without dropping posts.
 */
export function buildThreads(posts, { maxNest = 2 } = {}) {
  const map = new Map();
  for (const raw of posts || []) {
    if (!raw || raw.id === null || raw.id === undefined) continue;
    const id = String(raw.id);
    if (!id || map.has(id)) continue;
    map.set(id, raw);
  }
  const parentOf = new Map();
  const children = new Map();
  for (const [id, post] of map) {
    const parent = post.replyToId !== null && post.replyToId !== undefined ? String(post.replyToId) : null;
    if (parent && parent !== id && map.has(parent)) {
      parentOf.set(id, parent);
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(id);
    }
  }
  const byCreated = (a, b) => createdAsc(map.get(a), map.get(b)) || a.localeCompare(b);
  for (const [parent, kids] of children) children.set(parent, kids.sort(byCreated));

  const roots = [];
  for (const id of map.keys()) if (!parentOf.has(id)) roots.push(id);
  roots.sort(byCreated);

  const visited = new Set();
  const threads = [];
  const walk = (rootId) => {
    if (visited.has(rootId)) return;
    visited.add(rootId);
    const replies = [];
    const visitChildren = (parentId, depth) => {
      const kids = children.get(parentId) || [];
      for (const kid of kids) {
        if (visited.has(kid)) continue;
        visited.add(kid);
        replies.push({ post: map.get(kid), depth, nest: Math.min(Math.max(depth - 1, 0), maxNest), parentId, directReplies: 0 });
        visitChildren(kid, depth + 1);
      }
    };
    visitChildren(rootId, 1);
    threads.push({ root: map.get(rootId), replies, replyCount: replies.length });
  };
  for (const id of roots) walk(id);
  // Anything left is part of a parent cycle: promote the oldest node to root.
  const leftover = [...map.keys()].filter((x) => !visited.has(x)).sort(byCreated);
  for (const id of leftover) walk(id);

  for (const thread of threads) {
    // directReplies on a node must exclude the node itself in degenerate cycles.
    for (const reply of thread.replies) {
      const kids = children.get(reply.post.id) || [];
      reply.directReplies = kids.filter((kid) => kid !== reply.post.id).length;
      if (reply.parentId === reply.post.id) reply.parentId = null;
    }
  }
  threads.sort((a, b) => createdAsc(a.root, b.root) || String(a.root.id).localeCompare(String(b.root.id)));
  return { threads, byId: map };
}

/* -------------------------------------------------------------------------- */
/* Routing                                                                    */
/* -------------------------------------------------------------------------- */

export function parseHashRoute(hash) {
  const raw = asText(hash).replace(/^#/, '');
  if (!raw) return { view: 'home', locationId: null };
  const match = raw.match(/^\/?location\/([^/?#]+)\/?$/);
  if (match) {
    let id = match[1];
    try { id = decodeURIComponent(id); } catch { /* keep raw */ }
    const legacyTopicId = /^\d+$/.test(id) ? id : null;
    return { view: 'location', locationId: id, legacyTopicId };
  }
  // Deep-link alias used by the Android shell: #/vk/<legacy_topic_id>.
  const vkMatch = raw.match(/^\/?vk\/(\d+)\/?$/);
  if (vkMatch) return { view: 'location', locationId: vkMatch[1], legacyTopicId: vkMatch[1] };
  // Brand greeting page (#/welcome or #/welcome/).
  if (/^\/?welcome\/?$/.test(raw)) return { view: 'welcome' };
  // Explicit "open the world" route used by the welcome CTA and home buttons.
  if (/^\/?locations\/?$/.test(raw)) return { view: 'locations' };
  // Public member directory (#/members or #/members/).
  if (/^\/?members\/?$/.test(raw)) return { view: 'members' };
  // Game zones live outside the map: directory (#/zones) and a story (#/zone/<uuid|legacy numeric>).
  if (/^\/?zones\/?$/.test(raw)) return { view: 'zones' };
  const zoneMatch = raw.match(/^\/?zone\/([^/?#]+)\/?$/);
  if (zoneMatch) {
    let zoneId = zoneMatch[1];
    try { zoneId = decodeURIComponent(zoneId); } catch { /* keep raw */ }
    const legacyTopicId = /^\d+$/.test(zoneId) ? zoneId : null;
    return { view: 'zone', zoneId, legacyTopicId };
  }
  const profileMatch = raw.match(/^\/?profile\/([^/?#]+)\/?$/);
  if (profileMatch) {
    let handle = profileMatch[1];
    try { handle = decodeURIComponent(handle); } catch { /* keep raw */ }
    return { view: 'profile', handle };
  }
  return { view: 'home', locationId: null };
}

export function buildLocationHash(locationId) {
  return `#/location/${encodeURIComponent(String(locationId))}`;
}

export function buildZoneHash(zoneId) {
  return `#/zone/${encodeURIComponent(String(zoneId))}`;
}

/**
 * Resolve #/zone/<uuid> or #/zone/<legacy numeric> against the separate game
 * zone directory. Never consults state.locations or any map/location id.
 */
export function resolveZoneTarget(route, zones) {
  if (!route || route.view !== 'zone') return null;
  const items = Array.isArray(zones) ? zones : [];
  const ref = asText(route.zoneId).trim();
  if (!ref) return null;
  const direct = items.find((zone) => zone && String(zone.id).toLowerCase() === ref.toLowerCase());
  if (direct) return direct;
  const legacy = route.legacyTopicId ?? (/^\d+$/.test(ref) ? ref : null);
  if (!legacy) return null;
  return items.find((zone) => zone && zone.legacyTopicId !== null && zone.legacyTopicId !== undefined && String(zone.legacyTopicId) === String(legacy)) || null;
}

/**
 * Resolve a hash route to a catalog location. Accepts the canonical database
 * UUID and, for Android deep links, the migrated VK legacy_topic_id number
 * via either #/location/<number> or #/vk/<number>.
 */
export function resolveLocationTarget(route, locations) {
  if (!route || route.view !== 'location') return null;
  const items = Array.isArray(locations) ? locations : [];
  const direct = items.find((loc) => loc.id === route.locationId);
  if (direct) return direct;
  const legacy = route.legacyTopicId ?? (/^\d+$/.test(asText(route.locationId)) ? asText(route.locationId) : null);
  if (!legacy) return null;
  return items.find((loc) => loc.legacyTopicId !== null && loc.legacyTopicId !== undefined && String(loc.legacyTopicId) === String(legacy)) || null;
}

/* -------------------------------------------------------------------------- */
/* Local drafts (per location, never contains tokens)                         */
/* -------------------------------------------------------------------------- */

export function createDraftStore(storage, prefix = STORAGE_KEYS.draftPrefix) {
  const get = () => storage ?? globalThis.localStorage;
  const keyFor = (locationId) => `${prefix}${locationId}`;
  return {
    load(locationId) {
      try {
        const raw = get().getItem(keyFor(locationId));
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed.text !== 'string') return null;
        return { text: parsed.text, guid: isUuid(parsed.guid) ? parsed.guid : null };
      } catch {
        return null;
      }
    },
    /** Same validation as load(), plus the timestamp used to pick the newest reply draft. */
    loadEntry(locationId) {
      try {
        const raw = get().getItem(keyFor(locationId));
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed.text !== 'string') return null;
        return { text: parsed.text, guid: isUuid(parsed.guid) ? parsed.guid : null, savedAt: Number.isFinite(Number(parsed.savedAt)) ? Number(parsed.savedAt) : 0 };
      } catch {
        return null;
      }
    },
    save(locationId, { text, guid }) {
      try {
        const store = get();
        if (typeof text !== 'string' || text.length === 0) {
          store.removeItem(keyFor(locationId));
          return;
        }
        store.setItem(keyFor(locationId), JSON.stringify({ text, guid: isUuid(guid) ? guid : null, savedAt: Date.now() }));
      } catch { /* quota / private mode: drafts are best-effort */ }
    },
    remove(locationId) {
      try { get().removeItem(keyFor(locationId)); } catch { /* ignore */ }
    },
    keys() {
      const out = [];
      try {
        const store = get();
        const total = typeof store.length === 'number' ? store.length : 0;
        for (let i = 0; i < total; i++) {
          const k = store.key(i);
          if (typeof k === 'string' && k.startsWith(prefix)) out.push(k);
        }
      } catch { /* ignore */ }
      return out;
    },
    clearAll() {
      try {
        const store = get();
        for (const key of this.keys()) store.removeItem(key);
      } catch { /* ignore */ }
    },
  };
}

/**
 * Game-zone drafts live under their own localStorage prefixes, completely
 * separate from the location draft store. Root drafts are keyed by zone UUID;
 * reply drafts are keyed by zone UUID + parent post UUID, so switching between
 * a root and one or more replies never overwrites another draft. Orphan reply
 * drafts whose parent is no longer present in the loaded feed are removed on
 * hydration. Values are plain {text,guid}; no tokens or author data are stored.
 */
export function createZoneDraftStore(storage) {
  const root = createDraftStore(storage, STORAGE_KEYS.zoneDraftPrefix);
  const replies = createDraftStore(storage, STORAGE_KEYS.zoneReplyDraftPrefix);
  const replyKey = (zoneId, parentId) => `${asText(zoneId)}.${asText(parentId)}`;
  const clean = (entry) => entry && typeof entry.text === 'string' && entry.text.length > 0
    ? { text: entry.text, guid: isUuid(entry.guid) ? entry.guid : null }
    : null;
  return {
    loadRoot(zoneId) {
      return clean(root.load(zoneId));
    },
    saveRoot(zoneId, draft) {
      if (draft && typeof draft.text === 'string' && draft.text.length > 0) root.save(zoneId, { text: draft.text, guid: draft.guid });
      else root.remove(zoneId);
    },
    removeRoot(zoneId) {
      root.remove(zoneId);
    },
    loadReply(zoneId, parentId) {
      return clean(replies.load(replyKey(zoneId, parentId)));
    },
    saveReply(zoneId, parentId, draft) {
      const key = replyKey(zoneId, parentId);
      if (draft && typeof draft.text === 'string' && draft.text.length > 0) replies.save(key, { text: draft.text, guid: draft.guid });
      else replies.remove(key);
    },
    removeReply(zoneId, parentId) {
      replies.remove(replyKey(zoneId, parentId));
    },
    replyKeys(zoneId) {
      const prefix = `${STORAGE_KEYS.zoneReplyDraftPrefix}${asText(zoneId)}.`;
      return replies.keys().filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length));
    },
    /**
     * Most recently saved reply draft whose parent still exists in the feed.
     * Reply drafts pointing to a missing parent are deleted from storage.
     */
    latestReply(zoneId, existingParentIds) {
      const existing = existingParentIds instanceof Set ? existingParentIds : new Set(Array.isArray(existingParentIds) ? existingParentIds : []);
      let best = null;
      for (const parentId of this.replyKeys(zoneId)) {
        if (!existing.has(parentId)) { replies.remove(replyKey(zoneId, parentId)); continue; }
        const entry = clean(replies.loadEntry(replyKey(zoneId, parentId)));
        if (!entry) continue;
        const savedAt = Number(replies.loadEntry(replyKey(zoneId, parentId))?.savedAt) || 0;
        if (!best || savedAt >= best.savedAt) best = { parentId, text: entry.text, guid: entry.guid, savedAt };
      }
      return best;
    },
    zoneKeys() {
      const prefix = STORAGE_KEYS.zoneDraftPrefix;
      return root.keys().map((key) => key.slice(prefix.length));
    },
    keys() {
      return [...root.keys(), ...replies.keys()];
    },
    clearAll() {
      root.clearAll();
      replies.clearAll();
    },
  };
}
