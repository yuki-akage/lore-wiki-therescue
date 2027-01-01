/**
 * Pure data layer of The Rescue web client: DB row normalisation, tolerant
 * optional aliases, thread assembly, merge-by-id and local draft persistence.
 * No DOM and no network here, so everything can be unit-tested with Node.
 */
import { asText, singleLine, normalizeBody, isUuid } from './utils.js';

export const STORAGE_KEYS = Object.freeze({
  session: 'therescue.web.session.v1',
  draftPrefix: 'therescue.web.draft.v1.',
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
