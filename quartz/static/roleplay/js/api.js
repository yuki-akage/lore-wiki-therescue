/**
 * Lightweight Supabase REST (PostgREST) client built on fetch.
 *
 * Every request carries the public `apikey` header. Authenticated requests add
 * `Authorization: Bearer <access_token>` from the auth adapter and transparently
 * refresh once on HTTP 401. Nothing here logs headers, bodies or tokens.
 */
import { ApiError, AuthError } from './errors.js';
import {
  normalizeLocations, normalizePost, normalizePosts, normalizeRole, trustedAvatarData,
  normalizeGameZone, normalizeGameZones, normalizeGameZonePosts, normalizeGameZonePost,
} from './model.js';

const MAX_ROWS = 1000;
const MAX_ZONE_FEED_ROWS = 2000;
const COVER_DATA_PREFIX = 'data:image/webp;base64,';
const MAX_COVER_DATA_LENGTH = 500000;
const NOTIFICATION_COLUMNS = 'id,recipient_id,actor_id,kind,read_at,created_at,post_id,target_post_id,actor_name,actor_username,location_id,location_title,location_region,reply_body,reply_created_at,target_body,actor_avatar_url';
const PROFILE_STATUSES = Object.freeze(['active', 'pending', 'left', 'blocked']);
const MEMBER_STATUSES = Object.freeze(['left', 'blocked']);

/**
 * Own profile status is additive for existing callers: unknown/missing values
 * fall back to the pre-moderation "active" default. The value is only a UI
 * hint; RLS remains the authority for every read and write.
 */
export function normalizeProfileStatus(value) {
  const status = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return PROFILE_STATUSES.includes(status) ? status : 'active';
}

/**
 * Normalize the eight-key membership jsonb returned by the moderation RPCs.
 * Never forwards an e-mail or any unexpected column. Unknown states fail safe
 * to the neutral "unknown" screen; they are never treated as active.
 */
export function normalizeMembership(data) {
  const raw = Array.isArray(data) ? data[0] : data;
  const row = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const text = (value) => {
    if (value === null || value === undefined) return null;
    const out = String(value).trim();
    return out || null;
  };
  const statusRaw = typeof row.status === 'string' ? row.status.trim().toLowerCase() : '';
  const roleRaw = typeof row.role === 'string' ? row.role.trim().toLowerCase() : '';
  return {
    userId: String(row.user_id ?? '').trim(),
    displayName: text(row.display_name) || 'Участник',
    username: text(row.username),
    role: ['member', 'moderator', 'admin'].includes(roleRaw) ? roleRaw : 'member',
    status: ['active', 'pending', 'left', 'blocked'].includes(statusRaw) ? statusRaw : 'unknown',
    reason: text(row.reason),
    changedAt: text(row.changed_at),
    canReturn: row.can_return === true || row.can_return === 1 || row.can_return === 'true',
  };
}

/** Normalize one admin_list_moderated_members row; only left/blocked are real states. */
export function normalizeModeratedMember(row) {
  const source = row && typeof row === 'object' && !Array.isArray(row) ? row : {};
  const text = (value) => {
    if (value === null || value === undefined) return null;
    const out = String(value).trim();
    return out || null;
  };
  const statusRaw = typeof source.status === 'string' ? source.status.trim().toLowerCase() : '';
  const roleRaw = typeof source.role === 'string' ? source.role.trim().toLowerCase() : '';
  const rawUsername = text(source.username);
  return {
    id: String(source.id ?? ''),
    displayName: text(source.display_name) || 'Участник',
    username: rawUsername ? rawUsername.replace(/^@+/, '') || null : null,
    role: ['member', 'moderator', 'admin'].includes(roleRaw) ? roleRaw : 'member',
    status: MEMBER_STATUSES.includes(statusRaw) ? statusRaw : 'unknown',
    reason: text(source.reason),
    changedAt: text(source.changed_at),
    actorName: text(source.actor_name),
    characterCount: Math.max(0, Math.floor(Number(source.character_count) || 0)),
  };
}

/**
 * Tolerate either a JSON array (the real jsonb RPC result) or a single object,
 * including one-level wrappers some PostgREST setups may produce.
 */
export function normalizeModeratedMembers(data) {
  let rows = data;
  if (rows && !Array.isArray(rows) && typeof rows === 'object') {
    if (Array.isArray(rows.members)) rows = rows.members;
    else if (Array.isArray(rows.rows)) rows = rows.rows;
    else if (Array.isArray(rows.items)) rows = rows.items;
    else rows = [rows];
  }
  if (!Array.isArray(rows)) return [];
  const out = [];
  const seen = new Set();
  for (const item of rows) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const member = normalizeModeratedMember(item);
    if (!member.id || seen.has(member.id)) continue;
    seen.add(member.id);
    out.push(member);
  }
  return out;
}

/** Normalize the {id, avatar_url} jsonb returned by the own-avatar RPCs. */
export function normalizeMyAvatar(data) {
  const raw = Array.isArray(data) ? data[0] : data;
  const row = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    id: String(row.id ?? '').trim(),
    avatarUrl: trustedAvatarData(row.avatar_url),
  };
}

function moderationReasonPayload(reason) {
  if (reason === null || reason === undefined) return null;
  const trimmed = String(reason).trim();
  return trimmed ? trimmed : null;
}

/**
 * Only render/attach cover images that already are strict WebP data URLs
 * within the backend's octet limit. Anything else is ignored rather than
 * being passed to an <img> or treated as a cover.
 */
function trustedCoverData(value) {
  if (typeof value !== 'string' || value.length > MAX_COVER_DATA_LENGTH || !value.startsWith(COVER_DATA_PREFIX)) return null;
  const payload = value.slice(COVER_DATA_PREFIX.length);
  if (!payload || !/^[A-Za-z0-9+/]+={0,2}$/.test(payload)) return null;
  return value;
}

function normalizeNotificationRow(row = {}) {
  const optionalId = (value) => (value === null || value === undefined || value === '' ? null : String(value));
  const text = (value, fallback = '') => String(value ?? fallback).replace(/\s+/g, ' ').trim();
  return {
    id: String(row.id ?? ''),
    recipientId: String(row.recipient_id ?? ''),
    actorId: String(row.actor_id ?? ''),
    actorName: text(row.actor_name) || 'Участник',
    actorUsername: String(row.actor_username || ''),
    actorAvatarUrl: trustedAvatarData(row.actor_avatar_url),
    kind: String(row.kind || 'reply'),
    readAt: row.read_at || null,
    createdAt: row.created_at || null,
    postId: optionalId(row.post_id),
    targetPostId: optionalId(row.target_post_id),
    locationId: optionalId(row.location_id),
    locationTitle: text(row.location_title) || 'Локация',
    locationRegion: text(row.location_region),
    replyBody: text(row.reply_body),
    replyCreatedAt: row.reply_created_at || null,
    targetBody: row.target_body === null || row.target_body === undefined ? null : text(row.target_body),
  };
}

function normalizeNotificationCount(value) {
  const scalar = Array.isArray(value) ? value[0] : value;
  if (scalar === null || scalar === undefined || scalar === '') return 0;
  const n = Number(scalar);
  return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0;
}

function isAbort(error) {
  return error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

export class RescueApi {
  constructor({ config, auth, fetchImpl = globalThis.fetch, now = () => Date.now() } = {}) {
    this.config = config;
    this.auth = auth;
    // Bind native fetch to the global scope (calling it as this.fetchImpl(url)
    // would otherwise throw "Illegal invocation" in browsers).
    this.fetchImpl = typeof fetchImpl === 'function' ? fetchImpl.bind(globalThis) : null;
    this.now = now;
    this.baseUrl = String(config?.supabaseUrl || '').replace(/\/+$/, '');
    this.apiKey = config?.supabaseKey || '';
    this.timeoutMs = config?.requestTimeoutMs || 20000;
    this.lastCall = null;
  }

  async _fetch(url, init) {
    if (typeof this.fetchImpl !== 'function') throw new ApiError('fetch unavailable', { status: 0, code: 'network_error', kind: 'network' });
    try {
      const options = { ...init };
      if (AbortSignal && typeof AbortSignal.timeout === 'function') options.signal = AbortSignal.timeout(this.timeoutMs);
      return await this.fetchImpl(url, options);
    } catch (error) {
      if (isAbort(error)) throw new ApiError('timeout', { status: 0, code: 'timeout', kind: 'timeout' });
      throw new ApiError('network_error', { status: 0, code: 'network_error', kind: 'network' });
    }
  }

  async _request(path, { method = 'GET', body, auth = true, retry = true, headers: extra = {} } = {}) {
    let token = null;
    if (auth) {
      token = await this.auth.getAccessToken();
      if (!token) throw new AuthError('not authenticated', { status: 401, code: 'session_expired', kind: 'auth' });
    }
    const url = `${this.baseUrl}${path}`;
    const buildInit = () => {
      const headers = { apikey: this.apiKey, Accept: 'application/json', ...extra };
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      if (token) headers.Authorization = `Bearer ${token}`;
      const init = { method, headers };
      if (body !== undefined) init.body = JSON.stringify(body);
      return init;
    };
    this.lastCall = { method, path: path.split('?')[0] };
    let res = await this._fetch(url, buildInit());
    if (res.status === 401 && auth && retry) {
      let fresh = null;
      try {
        fresh = await this.auth.getAccessToken({ forceRefresh: true });
      } catch (error) {
        if (error && error.kind === 'auth') throw new AuthError('session expired', { status: 401, code: 'session_expired', kind: 'auth', sentinel: 'session_expired' });
        throw error;
      }
      if (!fresh) throw new AuthError('session expired', { status: 401, code: 'session_expired', kind: 'auth', sentinel: 'session_expired' });
      token = fresh;
      res = await this._fetch(url, buildInit());
    }
    const text = await res.text();
    let data = null;
    if (text) { try { data = JSON.parse(text); } catch { data = null; } }
    if (!res.ok) {
      if (res.status === 401 && auth) {
        throw new AuthError('session expired', { status: 401, code: 'session_expired', kind: 'auth', sentinel: 'session_expired' });
      }
      const code = data?.error_code || data?.code || null;
      const rawMessage = typeof data?.message === 'string' ? data.message : (typeof data?.msg === 'string' ? data.msg : (text || `HTTP ${res.status}`));
      const sentinel = /^[a-z0-9_]{3,64}$/.test(rawMessage) ? rawMessage : null;
      let kind = 'api';
      if (res.status === 429) kind = 'rate_limit';
      else if (res.status >= 500) kind = 'server';
      throw new ApiError(rawMessage.slice(0, 300), { status: res.status, code, kind, sentinel });
    }
    return data;
  }

  async listLocations() {
    const query = `select=*&limit=${MAX_ROWS}`;
    // Location rows stay lean: community cover art lives in its own table and
    // is attached in memory by location id before model normalization. A cover
    // read failure rejects the catalog load explicitly instead of silently
    // showing a half-loaded world.
    const [data, covers] = await Promise.all([
      this._request(`/rest/v1/locations?${query}`),
      this.listLocationCovers(),
    ]);
    if (!Array.isArray(data)) throw new ApiError('unexpected locations payload', { status: 502, code: 'bad_payload', kind: 'server' });
    const coverByLocation = new Map(covers.map((cover) => [cover.locationId, cover.imageData]));
    const rows = data.map((row) => {
      const id = row && row.id !== null && row.id !== undefined ? String(row.id) : '';
      const imageData = id ? coverByLocation.get(id) : null;
      return imageData && !row.cover_url ? { ...row, cover_url: imageData } : row;
    });
    return normalizeLocations(rows);
  }

  /** Community-uploaded location covers, scoped to active authenticated members. */
  async listLocationCovers() {
    const data = await this._request('/rest/v1/location_covers?select=location_id,image_data&order=created_at.asc,location_id.asc&limit=1000');
    if (!Array.isArray(data)) throw new ApiError('unexpected location covers payload', { status: 502, code: 'bad_payload', kind: 'server' });
    const covers = [];
    for (const row of data) {
      if (!row || typeof row !== 'object') continue;
      const locationId = row.location_id === null || row.location_id === undefined ? '' : String(row.location_id);
      const imageData = trustedCoverData(row.image_data);
      if (locationId && imageData) covers.push({ locationId, imageData });
    }
    return covers;
  }

  /**
   * Game zones (migration 0011) are a separate read-only archive, never rows
   * of public.locations. The directory projection is ordered newest-first and
   * normalized into the dedicated zone model for active authenticated members.
   */
  async listGameZones() {
    const data = await this._request('/rest/v1/game_zone_directory?select=*&order=source_created_at.desc,id.asc&limit=200');
    if (!Array.isArray(data)) throw new ApiError('unexpected game zones payload', { status: 502, code: 'bad_payload', kind: 'server' });
    return normalizeGameZones(data);
  }

  /**
   * One zone's complete feed in ascending chronological order. The root topic
   * is not part of this projection: it lives in game_zone_directory.description.
   * Every returned row (archived VK comments and any new app posts) is kept.
   */
  async listGameZonePosts(zoneId) {
    const id = encodeURIComponent(String(zoneId ?? '').trim());
    if (!id) throw new ApiError('invalid game zone id', { status: 0, code: 'invalid_argument', kind: 'api' });
    const query = `select=*&zone_id=eq.${id}&order=created_at.asc,id.asc&limit=${MAX_ZONE_FEED_ROWS}`;
    const data = await this._request(`/rest/v1/game_zone_feed?${query}`);
    if (!Array.isArray(data)) throw new ApiError('unexpected game zone feed payload', { status: 502, code: 'bad_payload', kind: 'server' });
    return normalizeGameZonePosts(data);
  }

  /**
   * Optional live posting inside a zone. RLS/RPC remains the authority: only
   * active members succeed and p_client_guid makes retries idempotent.
   */
  async publishGameZonePost({ zoneId, body, replyToPostId = null, clientGuid = null } = {}) {
    const payload = {
      p_zone_id: zoneId,
      p_body: body,
      p_reply_to_post_id: replyToPostId ?? null,
      p_client_guid: clientGuid ?? null,
    };
    const data = await this._request('/rest/v1/rpc/publish_game_zone_post', { method: 'POST', body: payload });
    const row = Array.isArray(data) ? data[0] : data;
    const post = normalizeGameZonePost(row);
    if (!post) throw new ApiError('unexpected publish_game_zone_post payload', { status: 502, code: 'bad_payload', kind: 'server' });
    return post;
  }

  /**
   * Admin-only creation of a new app game zone. The RPC returns setof the
   * 19-column directory row; normalization adds source/createdBy/clientGuid.
   * p_client_guid makes retries idempotent for the same admin.
   */
  async createGameZone({ category, title, description, clientGuid = null } = {}) {
    const payload = {
      p_category: category,
      p_title: title,
      p_description: description,
      p_client_guid: clientGuid ?? null,
    };
    const data = await this._request('/rest/v1/rpc/create_game_zone', { method: 'POST', body: payload });
    const row = Array.isArray(data) ? data[0] : data;
    const zone = normalizeGameZone(row);
    if (!zone) throw new ApiError('unexpected create_game_zone payload', { status: 502, code: 'bad_payload', kind: 'server' });
    return zone;
  }

  /** Admin-only open/closed transition; returns the full updated directory row. */
  async adminSetGameZoneState({ zoneId, archiveState } = {}) {
    const payload = {
      p_zone_id: zoneId,
      p_archive_state: archiveState,
    };
    const data = await this._request('/rest/v1/rpc/admin_set_game_zone_state', { method: 'POST', body: payload });
    const row = Array.isArray(data) ? data[0] : data;
    const zone = normalizeGameZone(row);
    if (!zone) throw new ApiError('unexpected admin_set_game_zone_state payload', { status: 502, code: 'bad_payload', kind: 'server' });
    return zone;
  }

  /** Safe public member card by nickname or UUID (authenticated members only via RLS). */
  async getProfile(handle) {
    const h = String(handle || '').trim();
    if (!h || h.length > 80) return null;
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(h);
    const filter = uuid ? `id=eq.${encodeURIComponent(h)}` : `username=eq.${encodeURIComponent(h.toLowerCase())}`;
    const data = await this._request(`/rest/v1/profiles?select=id,display_name,username,created_at,role,status,avatar_url&${filter}&limit=1`);
    if (!Array.isArray(data)) throw new ApiError('unexpected profile payload', { status: 502, code: 'bad_payload', kind: 'server' });
    const row = data[0];
    return row ? { id: String(row.id), displayName: String(row.display_name || 'Участник'), username: row.username || null, createdAt: row.created_at || null, role: normalizeRole(row.role), status: normalizeProfileStatus(row.status), avatarUrl: trustedAvatarData(row.avatar_url) } : null;
  }

  /** Safe participant directory: active listed members with their published card count. */
  async listMembers() {
    const data = await this._request('/rest/v1/member_directory?select=id,display_name,username,created_at,character_count,role,avatar_url&order=created_at.asc,id.asc&limit=1000');
    if (!Array.isArray(data)) throw new ApiError('unexpected members payload', { status: 502, code: 'bad_payload', kind: 'server' });
    return data.map((row) => ({
      id: String(row.id),
      displayName: String(row.display_name || 'Участник'),
      username: row.username || null,
      createdAt: row.created_at || null,
      characterCount: Math.max(0, Number(row.character_count) || 0),
      role: normalizeRole(row.role),
      avatarUrl: trustedAvatarData(row.avatar_url),
    }));
  }

  /** Own membership (any status). The only authorized read for an excluded member. */
  async getMyMembership() {
    const data = await this._request('/rest/v1/rpc/get_my_membership', { method: 'POST', body: {} });
    return normalizeMembership(data);
  }

  /**
   * @deprecated Retained only for backwards compatibility with cached clients.
   * Migration 0013 removed self-service return: the UI never calls this method,
   * and the server rejects a left → active attempt with admin_restore_required.
   */
  async returnFromLeft() {
    const data = await this._request('/rest/v1/rpc/return_from_left', { method: 'POST', body: {} });
    return normalizeMembership(data);
  }

  async _adminMemberAction(rpc, userId, reason = '') {
    const data = await this._request(`/rest/v1/rpc/${rpc}`, {
      method: 'POST',
      body: { p_user_id: String(userId ?? ''), p_reason: moderationReasonPayload(reason) },
    });
    return normalizeMembership(data);
  }

  /** Admin-only: active → left (reversible). Returns target membership jsonb. */
  async adminRemoveMember(userId, reason = '') {
    return this._adminMemberAction('admin_remove_member', userId, reason);
  }

  /** Admin-only: active|left → blocked (permanent through the API). */
  async adminBlacklistMember(userId, reason = '') {
    return this._adminMemberAction('admin_blacklist_member', userId, reason);
  }

  /** Admin-only: left → active; blocked is never restorable through the API. */
  async adminRestoreMember(userId, reason = '') {
    return this._adminMemberAction('admin_restore_member', userId, reason);
  }

  /** Admin-only: JSON array of non-admin left/blocked members (empty array when none). */
  async listModeratedMembers() {
    const data = await this._request('/rest/v1/rpc/admin_list_moderated_members', { method: 'POST', body: {} });
    return normalizeModeratedMembers(data);
  }

  /** Active own-profile only: store an optimized square WebP avatar data URL. */
  async updateMyAvatar(data) {
    const result = await this._request('/rest/v1/rpc/update_my_avatar', { method: 'POST', body: { p_avatar_data: String(data) } });
    return normalizeMyAvatar(result);
  }

  /** Active own-profile only: remove own avatar, returning avatar_url null. */
  async removeMyAvatar() {
    const result = await this._request('/rest/v1/rpc/remove_my_avatar', { method: 'POST', body: {} });
    return normalizeMyAvatar(result);
  }

  /** RLS-scoped reply notifications for the signed-in member only. */
  async listMyNotifications() {
    const data = await this._request(`/rest/v1/my_notifications?select=${NOTIFICATION_COLUMNS}&order=created_at.desc,id.desc&limit=200`);
    if (!Array.isArray(data)) throw new ApiError('unexpected notifications payload', { status: 502, code: 'bad_payload', kind: 'server' });
    return data.map(normalizeNotificationRow);
  }

  /** Marks one owned notification as read; returns the integer updated-row count. */
  async markNotificationRead(id) {
    const data = await this._request('/rest/v1/rpc/mark_notification_read', {
      method: 'POST',
      body: { p_notification_id: String(id ?? '') },
    });
    return normalizeNotificationCount(data);
  }

  /** Marks every unread notification of the signed-in member as read. */
  async markAllNotificationsRead() {
    const data = await this._request('/rest/v1/rpc/mark_all_notifications_read', {
      method: 'POST',
      body: {},
    });
    return normalizeNotificationCount(data);
  }

  /** Published character cards, already ordered for a member's gallery. */
  async listCharacters(ownerId) {
    const id = encodeURIComponent(String(ownerId || ''));
    if (!id) return [];
    const data = await this._request(`/rest/v1/characters?select=id,name,race,age_label,avatar_data,sort_order&owner_id=eq.${id}&status=eq.published&order=sort_order.asc,id.asc&limit=200`);
    if (!Array.isArray(data)) throw new ApiError('unexpected characters payload', { status: 502, code: 'bad_payload', kind: 'server' });
    return data.map((row) => ({ id: String(row.id), name: String(row.name || ''), race: String(row.race || ''), age: String(row.age_label || ''), avatar: String(row.avatar_data || ''), order: Number(row.sort_order) || 0 }));
  }

  /** Update only the current member's public name and nickname (RLS + column grants enforce ownership). */
  async updateOwnProfile(userId, { displayName, username }) {
    const id = encodeURIComponent(String(userId));
    const data = await this._request(`/rest/v1/profiles?id=eq.${id}`, { method: 'PATCH', body: { display_name: displayName, username: username || null }, headers: { Prefer: 'return=representation' } });
    return Array.isArray(data) ? data[0] : data;
  }

  async createCharacter({ ownerId, name, race, age, avatar, order = 0 }) {
    const data = await this._request('/rest/v1/characters', { method: 'POST', body: { owner_id: ownerId, name, race, age_label: age, avatar_data: avatar, sort_order: order, status: 'published' }, headers: { Prefer: 'return=representation' } });
    return Array.isArray(data) ? data[0] : data;
  }

  async updateCharacter(id, fields) {
    const key = encodeURIComponent(String(id));
    const data = await this._request(`/rest/v1/characters?id=eq.${key}`, { method: 'PATCH', body: fields, headers: { Prefer: 'return=representation' } });
    return Array.isArray(data) ? data[0] : data;
  }

  async deleteCharacter(id) {
    const key = encodeURIComponent(String(id));
    await this._request(`/rest/v1/characters?id=eq.${key}`, { method: 'DELETE' });
    return true;
  }

  /**
   * Fetch complete feed history. Reads pages of MAX_ROWS so locations with
   * more than 1000 posts stay fully accessible. One page is enough for all
   * current VK-imported locations (the largest has 32 recent posts).
   */
  async listPosts(locationId) {
    const id = encodeURIComponent(String(locationId));
    const rows = [];
    for (let offset = 0; ; offset += MAX_ROWS) {
      const query = `select=*&location_id=eq.${id}&order=created_at.asc,id.asc&limit=${MAX_ROWS}&offset=${offset}`;
      const data = await this._request(`/rest/v1/post_feed?${query}`);
      if (!Array.isArray(data)) throw new ApiError('unexpected feed payload', { status: 502, code: 'bad_payload', kind: 'server' });
      rows.push(...data);
      if (data.length < MAX_ROWS) break;
    }
    return normalizePosts(rows);
  }

  /**
   * Cheap background update: only rows at/after the newest timestamp already
   * known to this client. `gte` (not `gt`) deliberately includes the cursor
   * row(s), so equal timestamps are never missed; mergePosts deduplicates by id.
   * A rare burst larger than MAX_ROWS is read page by page without truncation.
   */
  async listPostsSince(locationId, sinceIso) {
    const id = encodeURIComponent(String(locationId));
    const since = String(sinceIso || '');
    if (!since || Number.isNaN(Date.parse(since))) throw new ApiError('invalid feed cursor', { status: 0, code: 'bad_cursor', kind: 'api' });
    const rows = [];
    for (let offset = 0; ; offset += MAX_ROWS) {
      const query = `select=*&location_id=eq.${id}&created_at=gte.${encodeURIComponent(since)}&order=created_at.asc,id.asc&limit=${MAX_ROWS}&offset=${offset}`;
      const data = await this._request(`/rest/v1/post_feed?${query}`);
      if (!Array.isArray(data)) throw new ApiError('unexpected feed payload', { status: 502, code: 'bad_payload', kind: 'server' });
      rows.push(...data);
      if (data.length < MAX_ROWS) break;
    }
    return normalizePosts(rows);
  }

  /** Calls public.publish_post; returns the returned post_feed row or null. */
  async publishPost({ locationId, body, replyToPostId = null, additionalTargetIds = [], clientGuid }) {
    const payload = {
      p_location_id: locationId,
      p_body: body,
      p_reply_to_post_id: replyToPostId ?? null,
      p_client_guid: clientGuid ?? null,
    };
    // Omit for ordinary root/single replies so their wire payload stays exactly
    // backwards compatible; the SQL parameter defaults to null.
    if (Array.isArray(additionalTargetIds) && additionalTargetIds.length) payload.p_additional_target_ids = additionalTargetIds;
    const data = await this._request('/rest/v1/rpc/publish_post', { method: 'POST', body: payload });
    const row = Array.isArray(data) ? data[0] : data;
    return normalizePost(row);
  }

  /**
   * Author-only edit of an app root/reply. Calls public.edit_post and returns
   * the normalized post_feed row (the view keeps author fields and edited_at).
   */
  async updatePost(id, body) {
    const data = await this._request('/rest/v1/rpc/edit_post', {
      method: 'POST',
      body: { p_post_id: String(id ?? ''), p_body: String(body ?? '') },
    });
    const row = Array.isArray(data) ? data[0] : data;
    const post = normalizePost(row);
    if (!post) throw new ApiError('unexpected edit_post payload', { status: 502, code: 'bad_payload', kind: 'server' });
    return post;
  }

  /**
   * Delete an app post (own post, or any app post for an active moderator/admin).
   * public.delete_post returns one JSON object; tolerate a one-element array.
   * The server is authoritative about promotion of direct children.
   */
  async deletePost(id) {
    const data = await this._request('/rest/v1/rpc/delete_post', {
      method: 'POST',
      body: { p_post_id: String(id ?? '') },
    });
    const scalar = Array.isArray(data) ? data[0] : data;
    if (!scalar || typeof scalar !== 'object') {
      throw new ApiError('unexpected delete_post payload', { status: 502, code: 'bad_payload', kind: 'server' });
    }
    const rawDeleted = scalar.deleted_id ?? scalar.deletedId ?? id;
    const rawPromoted = scalar.promoted_reply_count ?? scalar.promotedReplyCount ?? 0;
    return {
      deletedId: String(rawDeleted ?? id ?? ''),
      promotedReplyCount: Number(rawPromoted) || 0,
      moderated: Boolean(scalar.moderated),
    };
  }

  /** Calls public.create_location; returns the normalized locations row or null. */
  async createLocation({ title, region = '', description = '', coverData = null }) {
    const payload = {
      p_title: String(title ?? '').trim(),
      p_region: String(region ?? '').trim(),
      p_description: String(description ?? '').trim(),
      p_cover_data: coverData || null,
    };
    const data = await this._request('/rest/v1/rpc/create_location', { method: 'POST', body: payload });
    const row = Array.isArray(data) ? data[0] : data;
    if (!row) return null;
    // The RPC returns only the locations row; the separate cover row is not
    // embedded. Attach the locally validated WebP so the new place shows its
    // cover immediately, without an extra round-trip.
    const safeCover = trustedCoverData(coverData);
    const withCover = safeCover ? { ...row, cover_url: row.cover_url || safeCover } : row;
    return normalizeLocations([withCover])[0] || null;
  }
}

export default RescueApi;
