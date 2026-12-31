/**
 * Lightweight Supabase REST (PostgREST) client built on fetch.
 *
 * Every request carries the public `apikey` header. Authenticated requests add
 * `Authorization: Bearer <access_token>` from the auth adapter and transparently
 * refresh once on HTTP 401. Nothing here logs headers, bodies or tokens.
 */
import { ApiError, AuthError } from './errors.js';
import { normalizeLocations, normalizePost, normalizePosts } from './model.js';

const MAX_ROWS = 1000;
const NOTIFICATION_COLUMNS = 'id,recipient_id,actor_id,kind,read_at,created_at,post_id,target_post_id,actor_name,actor_username,location_id,location_title,location_region,reply_body,reply_created_at,target_body';

function normalizeNotificationRow(row = {}) {
  const optionalId = (value) => (value === null || value === undefined || value === '' ? null : String(value));
  const text = (value, fallback = '') => String(value ?? fallback).replace(/\s+/g, ' ').trim();
  return {
    id: String(row.id ?? ''),
    recipientId: String(row.recipient_id ?? ''),
    actorId: String(row.actor_id ?? ''),
    actorName: text(row.actor_name) || 'Участник',
    actorUsername: String(row.actor_username || ''),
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
    const data = await this._request(`/rest/v1/locations?${query}`);
    if (!Array.isArray(data)) throw new ApiError('unexpected locations payload', { status: 502, code: 'bad_payload', kind: 'server' });
    return normalizeLocations(data);
  }

  /** Safe public member card by nickname or UUID (authenticated members only via RLS). */
  async getProfile(handle) {
    const h = String(handle || '').trim();
    if (!h || h.length > 80) return null;
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(h);
    const filter = uuid ? `id=eq.${encodeURIComponent(h)}` : `username=eq.${encodeURIComponent(h.toLowerCase())}`;
    const data = await this._request(`/rest/v1/profiles?select=id,display_name,username,created_at&${filter}&limit=1`);
    if (!Array.isArray(data)) throw new ApiError('unexpected profile payload', { status: 502, code: 'bad_payload', kind: 'server' });
    const row = data[0];
    return row ? { id: String(row.id), displayName: String(row.display_name || 'Участник'), username: row.username || null, createdAt: row.created_at || null } : null;
  }

  /** Safe participant directory: active listed members with their published card count. */
  async listMembers() {
    const data = await this._request('/rest/v1/member_directory?select=id,display_name,username,created_at,character_count&order=created_at.asc,id.asc&limit=1000');
    if (!Array.isArray(data)) throw new ApiError('unexpected members payload', { status: 502, code: 'bad_payload', kind: 'server' });
    return data.map((row) => ({
      id: String(row.id),
      displayName: String(row.display_name || 'Участник'),
      username: row.username || null,
      createdAt: row.created_at || null,
      characterCount: Math.max(0, Number(row.character_count) || 0),
    }));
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

  /** Calls public.create_location; returns the normalized locations row or null. */
  async createLocation({ title, region = '', description = '' }) {
    const payload = {
      p_title: String(title ?? '').trim(),
      p_region: String(region ?? '').trim(),
      p_description: String(description ?? '').trim(),
    };
    const data = await this._request('/rest/v1/rpc/create_location', { method: 'POST', body: payload });
    const row = Array.isArray(data) ? data[0] : data;
    if (!row) return null;
    return normalizeLocations([row])[0] || null;
  }
}

export default RescueApi;
