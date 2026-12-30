/**
 * Authentication layer.
 *
 * `GoTrueAuthAdapter` talks to Supabase Auth (GoTrue) with plain fetch:
 *   POST /auth/v1/signup
 *   POST /auth/v1/token?grant_type=password
 *   POST /auth/v1/token?grant_type=refresh_token
 *   POST /auth/v1/logout
 *   GET  /auth/v1/settings
 *
 * The adapter owns the persisted session. Access/refresh tokens never reach
 * the DOM, console or telemetry; only the REST client asks for an access token.
 * `VkIdAuthAdapter` is a real PKCE redirect hook, inactive until public VK ID
 * settings are configured — it never fakes a successful VK login.
 */
import { STORAGE_KEYS } from './model.js';
import { AuthError } from './errors.js';
import { singleLine, randomToken, base64Url } from './utils.js';

const VK_PKCE_KEY = 'therescue.web.vk_pkce.v1';

function sanitizeUser(user) {
  if (!user || typeof user !== 'object') return null;
  const meta = user.user_metadata && typeof user.user_metadata === 'object' ? user.user_metadata : {};
  return {
    id: user.id || null,
    email: typeof user.email === 'string' ? user.email : '',
    user_metadata: {
      display_name: singleLine(meta.display_name ?? meta.full_name ?? meta.name ?? ''),
    },
    created_at: user.created_at || null,
  };
}

function parseResponse(res, text) {
  if (!text) return null;
  try { return JSON.parse(text); } catch { return null; }
}

async function readBody(res) {
  try { return await res.text(); } catch { return ''; }
}

function isAbort(error) {
  return error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

export class GoTrueAuthAdapter {
  constructor({ config, storage = globalThis.localStorage, fetchImpl = globalThis.fetch, now = () => Date.now(), storageKey = STORAGE_KEYS.session, timeoutMs = 15000 } = {}) {
    this.config = config;
    const base = String(config?.supabaseUrl || '').replace(/\/+$/, '');
    this.baseUrl = base;
    this.apiKey = config?.supabaseKey || '';
    this.storage = storage;
    // Native window.fetch throws "Illegal invocation" if called as a method of
    // another object, so keep it bound to the global scope.
    this.fetchImpl = typeof fetchImpl === 'function' ? fetchImpl.bind(globalThis) : null;
    this.now = now;
    this.storageKey = storageKey;
    this.timeoutMs = timeoutMs;
    this._session = null;
    this._loaded = false;
    this._refreshPromise = null;
    this._listeners = new Set();
    this._settings = null;
  }

  _storageGet(key) {
    try { return this.storage.getItem(key); } catch { return null; }
  }

  _storageSet(key, value) {
    try { this.storage.setItem(key, value); } catch { /* storage unavailable */ }
  }

  _storageRemove(key) {
    try { this.storage.removeItem(key); } catch { /* ignore */ }
  }

  _load() {
    if (this._loaded) return;
    this._loaded = true;
    const raw = this._storageGet(this.storageKey);
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.access_token === 'string' && typeof parsed.refresh_token === 'string') {
        this._session = {
          access_token: parsed.access_token,
          refresh_token: parsed.refresh_token,
          expires_at: Number(parsed.expires_at) || 0,
          user: sanitizeUser(parsed.user),
        };
      } else {
        this._storageRemove(this.storageKey);
      }
    } catch {
      this._storageRemove(this.storageKey);
    }
  }

  _persist() {
    if (!this._session) return;
    try {
      this._storageSet(this.storageKey, JSON.stringify({
        access_token: this._session.access_token,
        refresh_token: this._session.refresh_token,
        expires_at: this._session.expires_at,
        user: this._session.user,
      }));
    } catch { /* ignore */ }
  }

  _clear() {
    this._session = null;
    this._storageRemove(this.storageKey);
  }

  _emit(type, detail = {}) {
    const event = { type, ...detail };
    for (const listener of [...this._listeners]) {
      try { listener(event); } catch { /* listeners must never break auth */ }
    }
  }

  onChange(listener) {
    if (typeof listener !== 'function') return () => {};
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  _sessionFromResponse(data, fallbackRefresh = null, fallbackUser = null) {
    const tokenData = data && typeof data.access_token === 'string' ? data : (data?.session && typeof data.session.access_token === 'string' ? data.session : null);
    if (!tokenData) return null;
    const now = this.now();
    let expiresAt = now + 3600 * 1000;
    if (typeof tokenData.expires_in === 'number' && tokenData.expires_in > 0) expiresAt = now + tokenData.expires_in * 1000;
    else if (typeof tokenData.expires_at === 'number' && tokenData.expires_at > 0) expiresAt = tokenData.expires_at * 1000;
    const refresh = typeof tokenData.refresh_token === 'string' && tokenData.refresh_token ? tokenData.refresh_token : fallbackRefresh;
    const user = sanitizeUser(tokenData.user ?? data?.user ?? fallbackUser);
    return { access_token: tokenData.access_token, refresh_token: refresh || '', expires_at: expiresAt, user };
  }

  _buildError(status, data, text = '') {
    const code = data?.error_code || (typeof data?.error === 'string' ? data.error : null) || (typeof data?.code === 'string' ? data.code : null);
    const message = data?.msg || data?.message || data?.error_description || text || `HTTP ${status}`;
    if (status === 429) return new AuthError(message, { status, code: code || 'rate_limited', kind: 'rate_limit', sentinel: code });
    if (status >= 500) return new AuthError(message, { status, code: code || 'server_error', kind: 'server', sentinel: code });
    return new AuthError(message, { status, code: code || 'auth_error', kind: 'auth', sentinel: code });
  }

  async _authFetch(path, { method = 'POST', body, token = null, timeoutMs = this.timeoutMs } = {}) {
    if (typeof this.fetchImpl !== 'function') throw new AuthError('fetch unavailable', { status: 0, code: 'network_error', kind: 'network' });
    const headers = { apikey: this.apiKey, Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = `Bearer ${token}`;
    let res;
    try {
      const init = { method, headers };
      if (body !== undefined) init.body = JSON.stringify(body);
      if (AbortSignal && typeof AbortSignal.timeout === 'function') init.signal = AbortSignal.timeout(timeoutMs);
      res = await this.fetchImpl(`${this.baseUrl}${path}`, init);
    } catch (error) {
      if (isAbort(error)) throw new AuthError('timeout', { status: 0, code: 'timeout', kind: 'timeout' });
      throw new AuthError('network_error', { status: 0, code: 'network_error', kind: 'network' });
    }
    const text = await readBody(res);
    const data = parseResponse(res, text);
    if (!res.ok) throw this._buildError(res.status, data, text.slice(0, 200));
    return data;
  }

  _sessionExpiredError() {
    return new AuthError('session expired', { status: 401, code: 'session_expired', kind: 'auth', sentinel: 'session_expired' });
  }

  /** Restore a persisted session; refresh it proactively when it is (almost) expired. */
  async restore() {
    this._load();
    if (!this._session) return null;
    if (this._session.expires_at - this.now() <= 30000) {
      try {
        await this.refresh();
      } catch (error) {
        if (error && error.kind === 'auth') {
          this._clear();
          return null;
        }
        // Offline/timeout: keep the persisted session; API calls will surface a non-blocking error.
        return this.getPublicUser();
      }
    }
    return this.getPublicUser();
  }

  /**
   * Consume the result of an e-mail confirmation / magic-link redirect.
   *
   * Supabase Auth returns its implicit-flow session in the URL fragment:
   *   #access_token=…&refresh_token=…&expires_in=3600&token_type=bearer&type=signup
   * Our custom client does not run supabase-js, so nothing used to save that
   * session after the user clicked the e-mail link. Validate the access token
   * against GoTrue, persist the session exactly like password sign-in, and
   * return only non-sensitive status to the UI. Tokens are never logged or
   * returned; the caller removes them from the address bar afterwards.
   * Error fragments are reduced to a small local reason code (no reflected
   * server text is rendered).
   */
  async acceptAuthRedirect(rawHash) {
    const fragment = String(rawHash || '').replace(/^#/, '');
    if (!fragment || fragment.startsWith('/')) return { handled: false };
    let params;
    try { params = new URLSearchParams(fragment); } catch { return { handled: false }; }
    const authError = params.get('error') || params.get('error_code') || params.get('error_description');
    const hasToken = params.has('access_token') || params.has('refresh_token');
    if (!authError && !hasToken) return { handled: false };

    if (authError) {
      const code = String(params.get('error_code') || params.get('error') || '').toLowerCase();
      const description = String(params.get('error_description') || '').toLowerCase();
      let reason = 'cancelled';
      if (code === 'otp_expired' || code === 'email_link_expired' || /expired|invalid|otp/.test(description)) reason = 'expired_link';
      else if (/server|temporar|unavailable|timeout/.test(code + ' ' + description)) reason = 'temporarily_unavailable';
      else if (code === 'access_denied' || code === 'signup_disabled' || code === 'email_provider_disabled') reason = 'invalid_link';
      return { handled: true, status: 'error', reason };
    }

    const accessToken = params.get('access_token') || '';
    const refreshToken = params.get('refresh_token') || '';
    if (!accessToken || !refreshToken || accessToken.length > 16384 || refreshToken.length > 16384) {
      return { handled: true, status: 'error', reason: 'invalid_link' };
    }
    let user;
    try {
      user = await this._authFetch('/auth/v1/user', { method: 'GET', token: accessToken });
    } catch (error) {
      const reason = error && (error.kind === 'auth' || error.status === 400 || error.status === 401 || error.status === 403)
        ? 'invalid_link'
        : 'temporarily_unavailable';
      return { handled: true, status: 'error', reason };
    }
    if (!user || typeof user.id !== 'string' || !user.id) return { handled: true, status: 'error', reason: 'invalid_link' };
    const now = this.now();
    const expiresIn = Number(params.get('expires_in'));
    const expiresAt = Number.isFinite(expiresIn) && expiresIn > 0 ? now + expiresIn * 1000 : now + 3600 * 1000;
    const session = this._sessionFromResponse({
      access_token: accessToken,
      refresh_token: refreshToken,
      // _sessionFromResponse treats `expires_at` as epoch seconds.
      expires_at: Math.floor(expiresAt / 1000),
      user,
    });
    if (!session) return { handled: true, status: 'error', reason: 'invalid_link' };
    this._session = session;
    this._loaded = true;
    this._persist();
    this._emit('SIGNED_IN', { user: this.getPublicUser() });
    const type = String(params.get('type') || '').toLowerCase();
    const flow = ['recovery', 'signup', 'magiclink', 'email_change', 'invite'].includes(type) ? type : 'other';
    return { handled: true, status: 'signed_in', flow, user: this.getPublicUser() };
  }

  /** Ask GoTrue to send a recovery link. The response is intentionally generic. */
  async requestPasswordReset(email) {
    await this._authFetch('/auth/v1/recover', { body: { email } });
    return { sent: true };
  }

  /** Set a new password for the currently authenticated (recovery) session. */
  async updatePassword(password) {
    const token = await this.getAccessToken({ minValidityMs: 5000 });
    if (!token) throw this._sessionExpiredError();
    const user = await this._authFetch('/auth/v1/user', { method: 'PUT', token, body: { password } });
    if (!user || typeof user.id !== 'string') throw new AuthError('empty user', { status: 0, code: 'empty_session', kind: 'api' });
    if (this._session) {
      this._session.user = sanitizeUser(user);
      this._persist();
      this._emit('USER_UPDATED', { user: this.getPublicUser() });
    }
    return this.getPublicUser();
  }

  /** Single-flight refresh. Invalid/revoked refresh tokens clear the session. */
  async refresh() {
    this._load();
    if (this._refreshPromise) return this._refreshPromise;
    const current = this._session;
    if (!current || !current.refresh_token) {
      this._clear();
      throw this._sessionExpiredError();
    }
    const task = (async () => {
      let data;
      try {
        data = await this._authFetch('/auth/v1/token?grant_type=refresh_token', { body: { refresh_token: current.refresh_token } });
      } catch (error) {
        const invalid = error.status === 400 || error.status === 401 || error.status === 403;
        if (invalid) {
          this._clear();
          this._emit('SESSION_EXPIRED', {});
          throw this._sessionExpiredError();
        }
        throw error;
      }
      const next = this._sessionFromResponse(data, current.refresh_token, current.user);
      if (!next) {
        this._clear();
        this._emit('SESSION_EXPIRED', {});
        throw this._sessionExpiredError();
      }
      this._session = next;
      this._persist();
      this._emit('TOKEN_REFRESHED', { user: this.getPublicUser() });
      return next.access_token;
    })();
    this._refreshPromise = task;
    try {
      return await task;
    } finally {
      if (this._refreshPromise === task) this._refreshPromise = null;
    }
  }

  async getAccessToken({ forceRefresh = false, minValidityMs = 30000 } = {}) {
    this._load();
    if (!this._session) return null;
    if (forceRefresh || this._session.expires_at - this.now() <= minValidityMs) {
      return await this.refresh();
    }
    return this._session.access_token;
  }

  getPublicUser() {
    this._load();
    const user = this._session?.user;
    if (!user) return null;
    const displayName = singleLine(user.user_metadata?.display_name) || (user.email ? user.email.split('@')[0] : 'Участник');
    return { id: user.id || '', email: user.email || '', displayName };
  }

  async signInWithPassword({ email, password }) {
    const data = await this._authFetch('/auth/v1/token?grant_type=password', { body: { email, password } });
    const session = this._sessionFromResponse(data);
    if (!session) throw new AuthError('empty session', { status: 0, code: 'empty_session', kind: 'api' });
    this._session = session;
    this._persist();
    this._emit('SIGNED_IN', { user: this.getPublicUser() });
    return this.getPublicUser();
  }

  async signUp({ email, password, displayName = '' }) {
    const payload = { email, password };
    const cleanName = singleLine(displayName);
    if (cleanName) payload.data = { display_name: cleanName };
    const data = await this._authFetch('/auth/v1/signup', { body: payload });
    const session = this._sessionFromResponse(data);
    if (session) {
      this._session = session;
      this._persist();
      this._emit('SIGNED_IN', { user: this.getPublicUser() });
      return { requiresEmailConfirmation: false, isExisting: false, user: this.getPublicUser() };
    }
    const rawUser = data?.user ?? data?.session?.user ?? data ?? null;
    const isExisting = Array.isArray(rawUser?.identities) && rawUser.identities.length === 0;
    return {
      requiresEmailConfirmation: true,
      isExisting,
      user: { id: rawUser?.id || null, email: typeof rawUser?.email === 'string' ? rawUser.email : email },
    };
  }

  /** Revoke server-side (best effort), always clear local session immediately. */
  async signOut() {
    this._load();
    const current = this._session;
    this._session = null;
    this._storageRemove(this.storageKey);
    this._emit('SIGNED_OUT', {});
    if (current?.access_token) {
      try { await this._authFetch('/auth/v1/logout', { token: current.access_token, timeoutMs: 6000 }); } catch { /* local logout already done */ }
    }
  }

  /** Public GoTrue settings, e.g. whether signup requires e-mail confirmation. */
  async fetchServerSettings() {
    if (this._settings) return this._settings;
    this._load();
    try {
      this._settings = await this._authFetch('/auth/v1/settings', { method: 'GET', timeoutMs: 8000 });
      return this._settings;
    } catch {
      return null;
    }
  }
}

export class VkIdAuthAdapter {
  constructor({ config, storage = globalThis.sessionStorage, locationImpl = globalThis.location, cryptoImpl = globalThis.crypto } = {}) {
    this.config = config;
    this.storage = storage;
    this.locationImpl = locationImpl;
    this.cryptoImpl = cryptoImpl;
  }

  isConfigured() {
    const vk = this.config?.vkId || {};
    return Boolean(vk.clientId && (vk.brokerUrl || vk.redirectUri));
  }

  /**
   * Begin OAuth PKCE authorization. Returns {started:false, reason} when VK ID
   * is not configured; otherwise navigates to the configured broker or VK ID.
   */
  async begin() {
    if (!this.isConfigured()) return { started: false, reason: 'not_configured' };
    const vk = this.config.vkId;
    const state = randomToken(16);
    const verifier = randomToken(48);
    const digest = await this.cryptoImpl.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
    const challenge = base64Url(new Uint8Array(digest));
    const redirectUri = vk.redirectUri || `${this.locationImpl.origin}${this.locationImpl.pathname}`;
    try {
      this.storage.setItem(VK_PKCE_KEY, JSON.stringify({ state, verifier, createdAt: Date.now() }));
    } catch { /* PKCE storage unavailable: redirect still begins, callback will report */ }
    let url;
    if (vk.brokerUrl) {
      url = new URL(vk.brokerUrl, this.locationImpl.origin);
      url.searchParams.set('provider', 'vk_id');
      url.searchParams.set('redirect_uri', redirectUri);
    } else {
      url = new URL('https://id.vk.com/authorize');
      url.searchParams.set('response_type', 'code');
      url.searchParams.set('redirect_uri', redirectUri);
    }
    url.searchParams.set('client_id', vk.clientId);
    url.searchParams.set('scope', vk.scope || 'email');
    url.searchParams.set('state', state);
    url.searchParams.set('code_challenge', challenge);
    url.searchParams.set('code_challenge_method', 'S256');
    this.locationImpl.assign(url.toString());
    return { started: true };
  }
}

export function createAuthService(options) {
  return new GoTrueAuthAdapter(options);
}
