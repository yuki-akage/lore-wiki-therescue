/**
 * The Rescue · standalone web client (PWA) — application controller.
 *
 * Plain ES modules + fetch. All user-supplied text is rendered via
 * textContent / DOM text nodes; this file never assigns innerHTML.
 * Access and refresh tokens live only in the auth adapter and localStorage.
 */
import { APP_CONFIG } from './config.js';
import { GoTrueAuthAdapter, VkIdAuthAdapter } from './auth.js';
import { RescueApi } from './api.js';
import { humanizeError, isSessionError } from './errors.js';
import {
  sortLocationsForCatalog, filterLocations, buildThreads, mergePosts,
  parseHashRoute, buildLocationHash, createDraftStore, resolveLocationTarget,
} from './model.js';
import {
  uuidv4, isUuid, formatTimestamp, formatClock, countLabel, initialOf, toneFor,
  formatInt, charLength, singleLine, isEmbeddedMode,
} from './utils.js';
import { el, clear, icon, setBusy, prefersReducedMotion } from './dom.js';

const POLL_MS = APP_CONFIG.pollingIntervalMs;
const LIMITS = APP_CONFIG.limits;
const $ = (id) => document.getElementById(id);

const auth = new GoTrueAuthAdapter({ config: APP_CONFIG, storage: window.localStorage });
const api = new RescueApi({ config: APP_CONFIG, auth });
const vkAuth = new VkIdAuthAdapter({ config: APP_CONFIG });
const drafts = createDraftStore(window.localStorage);
// Android WebView opens index.html?embedded=app#/location/<legacy_topic_id>.
// Normal browser/PWA use leaves this false and keeps PWA install/SW behaviour.
const EMBEDDED_MODE = isEmbeddedMode(window.location.search);

const state = {
  epoch: 0,
  user: null,
  selectedId: null,
  auth: {
    mode: 'signin',
    submitting: false,
    serverAutoconfirm: null, // null = unknown -> conservative explanatory note
    notice: null,
  },
  locations: { items: [], loaded: false, loading: false, error: null, search: '' },
  feeds: new Map(),
  composers: new Map(),
  reply: { activePostId: null, drafts: new Map() },
  create: { open: false, sending: false },
  ui: {
    expiring: false,
    catalogOpen: false,
    renderedFeedLocation: null,
    scrollCatalogToActive: false,
  },
};

const dom = {};
let pollTimer = null;
let deferredInstallPrompt = null;
let catalogMq = null;
let toastTimer = null;
let highlightTimer = null;
let highlightedNode = null;

/* ========================================================================== */
/* Small formatting helpers                                                   */
/* ========================================================================== */

const postsLabel = (n) => `${n} ${pluralRu(n, ['публикация', 'публикации', 'публикаций'])}`;
const repliesLabel = (n) => countLabel(n);

function pluralRu(n, forms) {
  const abs = Math.abs(Number(n) || 0) % 100;
  const last = abs % 10;
  if (abs > 10 && abs < 20) return forms[2];
  if (last === 1) return forms[0];
  if (last >= 2 && last <= 4) return forms[1];
  return forms[2];
}

function nowClock() {
  return formatClock(Date.now());
}

function setFieldError(input, errorNode, text) {
  if (errorNode) {
    errorNode.textContent = text;
    errorNode.hidden = !text;
  }
  if (input) {
    if (text) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
  }
}

/* ========================================================================== */
/* Boot                                                                       */
/* ========================================================================== */

function cacheStaticDom() {
  Object.assign(dom, {
    boot: $('boot'),
    authView: $('auth-view'),
    appView: $('app-view'),
    authForm: $('auth-form'),
    authCardTitle: $('auth-card-title'),
    authCardSub: $('auth-card-sub'),
    tabSignin: $('tab-signin'),
    tabSignup: $('tab-signup'),
    authNotice: $('auth-notice'),
    authFormError: $('auth-form-error'),
    fieldName: $('field-name'),
    authName: $('auth-name'),
    authNameError: $('auth-name-error'),
    authEmail: $('auth-email'),
    authEmailError: $('auth-email-error'),
    authPassword: $('auth-password'),
    authPasswordHint: $('auth-password-hint'),
    authPasswordError: $('auth-password-error'),
    passwordToggle: $('password-toggle'),
    signupNote: $('signup-note'),
    authSubmit: $('auth-submit'),
    authSwitchHint: $('auth-switch-hint'),
    authSwitchLink: $('auth-switch-link'),
    vkLoginBtn: $('vk-login-btn'),
    vkNote: $('vk-note'),
    vkSoon: $('vk-soon-chip'),
    catalog: $('catalog'),
    catalogToggle: $('catalog-toggle'),
    catalogClose: $('catalog-close'),
    catalogScrim: $('catalog-scrim'),
    catalogSearch: $('catalog-search'),
    catalogList: $('catalog-list'),
    catalogError: $('catalog-error'),
    catalogErrorText: $('catalog-error-text'),
    catalogRetryBtn: $('catalog-retry-btn'),
    locationsCount: $('locations-count'),
    newLocationBtn: $('new-location-btn'),
    mainRetryBtn: $('main-retry-btn'),
    mainCreateBtn: $('main-create-btn'),
    mainMissingHomeBtn: $('main-missing-home-btn'),
    mainLoading: $('main-loading'),
    mainError: $('main-error'),
    mainErrorText: $('main-error-text'),
    mainEmpty: $('main-empty'),
    mainMissing: $('main-missing'),
    mainRetryWrap: null,
    installBtn: $('install-btn'),
    userName: $('user-name'),
    userAvatar: $('user-avatar'),
    userChip: $('user-chip'),
    logoutBtn: $('logout-btn'),
    createDialog: $('create-dialog'),
    createForm: $('create-form'),
    createFormError: $('create-form-error'),
    createTitleInput: $('create-title-input'),
    createRegionInput: $('create-region-input'),
    createDescriptionInput: $('create-description-input'),
    createTitleError: $('create-title-error'),
    createRegionError: $('create-region-error'),
    createDescriptionError: $('create-description-error'),
    createTitleCount: $('create-title-count'),
    createRegionCount: $('create-region-count'),
    createDescriptionCount: $('create-description-count'),
    createClose: $('create-close'),
    createCancel: $('create-cancel'),
    createSubmit: $('create-submit'),
    toasts: $('toasts'),
    embeddedBar: $('embedded-bar'),
    embeddedBack: $('embedded-back'),
  });
}

function bindStaticEvents() {
  // Auth
  dom.tabSignin.addEventListener('click', () => setAuthMode('signin'));
  dom.tabSignup.addEventListener('click', () => setAuthMode('signup'));
  [dom.tabSignin, dom.tabSignup].forEach((tab) => tab.addEventListener('keydown', onAuthTabsKeydown));
  dom.authSwitchLink.addEventListener('click', () => setAuthMode(state.auth.mode === 'signin' ? 'signup' : 'signin'));
  dom.passwordToggle.addEventListener('click', onPasswordToggle);
  dom.authForm.addEventListener('submit', onAuthSubmit);
  dom.authForm.addEventListener('input', onAuthInput);
  document.getElementById('auth-forgot-btn')?.addEventListener('click', onForgotPasswordClick);
  document.getElementById('recovery-form')?.addEventListener('submit', onRecoverySubmit);
  document.getElementById('recovery-close')?.addEventListener('click', closeRecoveryDialog);
  document.getElementById('recovery-later')?.addEventListener('click', closeRecoveryDialog);
  dom.vkLoginBtn.addEventListener('click', onVkLoginClick);

  // Catalog & shell
  dom.catalogToggle.addEventListener('click', () => (state.ui.catalogOpen ? closeCatalog({ restoreFocus: true }) : openCatalog()));
  dom.catalogClose.addEventListener('click', () => closeCatalog({ restoreFocus: true }));
  dom.catalogScrim.addEventListener('click', () => closeCatalog({ restoreFocus: true }));
  dom.catalogSearch.addEventListener('input', () => {
    state.locations.search = dom.catalogSearch.value;
    renderCatalog();
  });
  dom.catalogList.addEventListener('click', onCatalogClick);
  dom.catalogRetryBtn.addEventListener('click', loadInitialLocations);
  dom.mainRetryBtn.addEventListener('click', loadInitialLocations);
  dom.newLocationBtn.addEventListener('click', openCreateDialog);
  dom.mainCreateBtn.addEventListener('click', openCreateDialog);
  dom.mainMissingHomeBtn.addEventListener('click', goHome);
  dom.logoutBtn.addEventListener('click', onLogoutClick);
  dom.installBtn.addEventListener('click', onInstallClick);

  // Create dialog
  dom.createForm.addEventListener('submit', onCreateSubmit);
  dom.createForm.addEventListener('input', onCreateInput);
  dom.createClose.addEventListener('click', closeCreateDialog);
  dom.createCancel.addEventListener('click', closeCreateDialog);
  dom.createDialog.addEventListener('cancel', (event) => {
    if (state.create.sending) event.preventDefault();
  });
  dom.createDialog.addEventListener('close', () => {
    state.create.open = false;
  });
  dom.createDialog.addEventListener('click', (event) => {
    if (event.target === dom.createDialog && !state.create.sending) closeCreateDialog();
  });

  // Global
  window.addEventListener('hashchange', handleRouteChange);
  document.addEventListener('visibilitychange', onVisibilityChange);
  document.addEventListener('keydown', onGlobalKeydown);
  window.addEventListener('beforeinstallprompt', onBeforeInstallPrompt);
  window.addEventListener('appinstalled', () => {
    deferredInstallPrompt = null;
    if (dom.installBtn) dom.installBtn.hidden = true;
    showToast('The Rescue установлено как приложение.');
  });
}

function authRedirectNotice(reason) {
  if (reason === 'expired_link') return 'Ссылка из письма уже устарела или была использована. Если почта уже подтверждена, просто войдите с паролем. Если нет — попробуйте зарегистрироваться ещё раз, чтобы получить новое письмо.';
  if (reason === 'temporarily_unavailable') return 'Не удалось связаться с сервером, чтобы завершить вход по ссылке. Попробуйте войти с почтой и паролем.';
  return 'Не удалось завершить вход по ссылке из письма. Войдите с почтой и паролем; если почта ещё не подтверждена, попробуйте зарегистрироваться ещё раз, чтобы получить новое письмо.';
}

async function init() {
  cacheStaticDom();
  buildLocationView();
  bindStaticEvents();

  catalogMq = window.matchMedia('(max-width: 980px)');
  if (typeof catalogMq.addEventListener === 'function') catalogMq.addEventListener('change', syncCatalogMode);

  configureAuthUi();
  configureVkUi();
  updateAuthCopy();
  syncCatalogMode();
  if (EMBEDDED_MODE) {
    document.documentElement.dataset.embedded = 'app';
    dom.embeddedBar.hidden = false;
    dom.installBtn.hidden = true;
    dom.installBtn.disabled = true;
  } else {
    setupServiceWorker();
  }

  // Supabase returns an e-mail confirmation / magic link as an implicit-flow
  // session in the URL fragment. Consume and validate it before restoring any
  // older local session, then immediately remove tokens from the address bar.
  let redirectOutcome = { handled: false };
  try {
    redirectOutcome = await auth.acceptAuthRedirect(window.location.hash);
  } catch {
    redirectOutcome = { handled: true, status: 'error', reason: 'temporarily_unavailable' };
  }
  if (redirectOutcome.handled) replaceHashSilently('');

  // Learn whether signup really requires e-mail confirmation (non-blocking).
  auth.fetchServerSettings().then((settings) => {
    if (settings && typeof settings.mailer_autoconfirm === 'boolean') {
      state.auth.serverAutoconfirm = settings.mailer_autoconfirm;
      updateSignupNote();
    }
  }).catch(() => {});

  let restored = null;
  try {
    restored = await auth.restore();
  } catch {
    restored = null;
  }
  if (restored) enterApp(restored);
  else {
    showAuthScreen();
    if (redirectOutcome.handled && redirectOutcome.status === 'error') {
      showAuthNotice(authRedirectNotice(redirectOutcome.reason), 'warning');
    }
  }
  if (restored && redirectOutcome.handled && redirectOutcome.status === 'signed_in') {
    if (redirectOutcome.flow === 'recovery') {
      openRecoveryDialog();
      showToast('Ссылка подтверждена. Осталось придумать новый пароль.');
    } else {
      showToast('Почта подтверждена. Добро пожаловать в The Rescue!');
    }
  }
}

function showAuthScreen() {
  dom.boot.hidden = true;
  dom.appView.hidden = true;
  dom.authView.hidden = false;
  document.title = 'The Rescue — вход в сообщество';
}

/* ========================================================================== */
/* Auth UI                                                                    */
/* ========================================================================== */

const AUTH_COPY = {
  signin: {
    title: 'Вход в The Rescue',
    sub: 'Войдите, чтобы читать ленты локаций, отвечать и открывать новые места.',
    submit: 'Войти',
    busy: 'Входим…',
    hint: 'Впервые в The Rescue?',
    link: 'Создать аккаунт',
  },
  signup: {
    title: 'Создание аккаунта',
    sub: 'Несколько штрихов — и вы в сообществе The Rescue.',
    submit: 'Создать аккаунт',
    busy: 'Создаём аккаунт…',
    hint: 'Уже есть аккаунт?',
    link: 'Войти',
  },
};

function configureAuthUi() {
  dom.authName.maxLength = LIMITS.displayNameMax;
  dom.authSubmit.querySelector('[data-btn-label]').textContent = AUTH_COPY.signin.submit;
}

function requiresEmailConfirmation() {
  // Only an explicit public `mailer_autoconfirm: true` removes the warning.
  return state.auth.serverAutoconfirm !== true;
}

function updateAuthCopy() {
  const copy = AUTH_COPY[state.auth.mode];
  dom.authCardTitle.textContent = copy.title;
  dom.authCardSub.textContent = copy.sub;
  dom.authForm.setAttribute('aria-labelledby', state.auth.mode === 'signin' ? 'tab-signin' : 'tab-signup');
  const label = dom.authSubmit.querySelector('[data-btn-label]');
  if (!state.auth.submitting) label.textContent = copy.submit;
  dom.authSwitchHint.firstChild.textContent = `${copy.hint} `;
  dom.authSwitchLink.textContent = copy.link;
  const forgotWrap = document.getElementById('auth-forgot-wrap');
  if (forgotWrap) forgotWrap.hidden = state.auth.mode !== 'signin';
  updateSignupNote();
}

function updateSignupNote() {
  const show = state.auth.mode === 'signup' && requiresEmailConfirmation();
  dom.signupNote.hidden = !show;
}

function setAuthMode(mode, { preserveNotice = false, preserveEmail = true } = {}) {
  if (mode !== 'signin' && mode !== 'signup') return;
  if (state.auth.submitting) return;
  state.auth.mode = mode;
  const email = preserveEmail ? dom.authEmail.value : '';
  const isSignup = mode === 'signup';
  dom.tabSignin.classList.toggle('is-active', !isSignup);
  dom.tabSignup.classList.toggle('is-active', isSignup);
  dom.tabSignin.setAttribute('aria-selected', String(!isSignup));
  dom.tabSignup.setAttribute('aria-selected', String(isSignup));
  dom.tabSignin.tabIndex = isSignup ? -1 : 0;
  dom.tabSignup.tabIndex = isSignup ? 0 : -1;
  dom.fieldName.hidden = !isSignup;
  dom.authName.disabled = !isSignup;
  dom.authPasswordHint.hidden = !isSignup;
  dom.authPassword.autocomplete = isSignup ? 'new-password' : 'current-password';
  dom.authPassword.placeholder = isSignup ? 'Придумайте пароль' : 'Введите пароль';
  dom.authPassword.value = '';
  resetPasswordVisibility();
  dom.authEmail.value = email;
  clearAuthErrors();
  if (!preserveNotice) clearAuthNotice();
  updateAuthCopy();
}

function onAuthTabsKeydown(event) {
  const keys = ['ArrowLeft', 'ArrowRight', 'Home', 'End'];
  if (!keys.includes(event.key)) return;
  event.preventDefault();
  let target = state.auth.mode === 'signin' ? 'signup' : 'signin';
  if (event.key === 'Home') target = 'signin';
  if (event.key === 'End') target = 'signup';
  setAuthMode(target, { preserveEmail: true });
  (target === 'signin' ? dom.tabSignin : dom.tabSignup).focus();
}

function resetPasswordVisibility() {
  dom.authPassword.type = 'password';
  dom.passwordToggle.setAttribute('aria-pressed', 'false');
  dom.passwordToggle.setAttribute('aria-label', 'Показать пароль');
}

function onPasswordToggle() {
  const show = dom.authPassword.type === 'password';
  dom.authPassword.type = show ? 'text' : 'password';
  dom.passwordToggle.setAttribute('aria-pressed', String(show));
  dom.passwordToggle.setAttribute('aria-label', show ? 'Скрыть пароль' : 'Показать пароль');
}

function showAuthNotice(text, kind = 'info') {
  state.auth.notice = text;
  dom.authNotice.className = `notice notice--${kind}`;
  dom.authNotice.textContent = text;
  dom.authNotice.hidden = false;
}

function clearAuthNotice() {
  state.auth.notice = null;
  dom.authNotice.hidden = true;
  dom.authNotice.textContent = '';
}

function clearAuthErrors() {
  dom.authFormError.hidden = true;
  dom.authFormError.textContent = '';
  setFieldError(dom.authName, dom.authNameError, '');
  setFieldError(dom.authEmail, dom.authEmailError, '');
  setFieldError(dom.authPassword, dom.authPasswordError, '');
}

function onAuthInput(event) {
  const target = event.target;
  if (target === dom.authName) setFieldError(dom.authName, dom.authNameError, '');
  else if (target === dom.authEmail) setFieldError(dom.authEmail, dom.authEmailError, '');
  else if (target === dom.authPassword) setFieldError(dom.authPassword, dom.authPasswordError, '');
  if (!dom.authFormError.hidden) {
    dom.authFormError.hidden = true;
    dom.authFormError.textContent = '';
  }
}

function validateAuthForm() {
  const mode = state.auth.mode;
  const name = singleLine(dom.authName.value);
  const email = dom.authEmail.value.trim();
  const password = dom.authPassword.value;
  const invalid = [];
  setFieldError(dom.authName, dom.authNameError, '');
  setFieldError(dom.authEmail, dom.authEmailError, '');
  setFieldError(dom.authPassword, dom.authPasswordError, '');
  if (mode === 'signup' && charLength(name) > LIMITS.displayNameMax) {
    setFieldError(dom.authName, dom.authNameError, `Имя не должно превышать ${LIMITS.displayNameMax} символов.`);
    invalid.push(dom.authName);
  }
  if (!email) {
    setFieldError(dom.authEmail, dom.authEmailError, 'Введите адрес электронной почты.');
    invalid.push(dom.authEmail);
  } else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    setFieldError(dom.authEmail, dom.authEmailError, 'Введите корректный адрес почты, например name@example.com.');
    invalid.push(dom.authEmail);
  }
  if (!password) {
    setFieldError(dom.authPassword, dom.authPasswordError, 'Введите пароль.');
    invalid.push(dom.authPassword);
  } else if (mode === 'signup' && password.length < LIMITS.passwordMin) {
    setFieldError(dom.authPassword, dom.authPasswordError, `Пароль должен содержать не менее ${LIMITS.passwordMin} символов.`);
    invalid.push(dom.authPassword);
  }
  return { valid: invalid.length === 0, invalid, name, email, password };
}

function setAuthBusy(busy) {
  const mode = state.auth.mode;
  const copy = AUTH_COPY[mode];
  state.auth.submitting = busy;
  setBusy(dom.authSubmit, busy, copy.busy, copy.submit);
  dom.tabSignin.disabled = busy;
  dom.tabSignup.disabled = busy;
}

async function onAuthSubmit(event) {
  event.preventDefault();
  if (state.auth.submitting) return;
  const mode = state.auth.mode;
  const data = validateAuthForm();
  if (!data.valid) {
    data.invalid[0]?.focus();
    return;
  }
  dom.authFormError.hidden = true;
  clearAuthNotice();
  setAuthBusy(true);
  try {
    if (mode === 'signin') {
      const user = await auth.signInWithPassword({ email: data.email, password: data.password });
      dom.authPassword.value = '';
      setAuthBusy(false);
      enterApp(user);
      return;
    }
    const result = await auth.signUp({ email: data.email, password: data.password, displayName: data.name });
    if (!result.requiresEmailConfirmation && result.user) {
      dom.authPassword.value = '';
      setAuthBusy(false);
      enterApp(result.user);
      return;
    }
    // No session was issued: never pretend the user is logged in.
    setAuthBusy(false);
    dom.authPassword.value = '';
    resetPasswordVisibility();
    const email = data.email;
    setAuthMode('signin', { preserveNotice: true });
    dom.authEmail.value = email;
    if (result.isExisting) {
      showAuthNotice('Похоже, аккаунт с такой почтой уже зарегистрирован. Войдите в него или проверьте почту, если регистрация ещё не завершена.', 'warning');
    } else {
      showAuthNotice(`Аккаунт создан, но вход ещё не выполнен. Мы отправили письмо на ${email} — перейдите по ссылке для подтверждения, затем войдите с паролем.`, 'info');
    }
  } catch (error) {
    setAuthBusy(false);
    dom.authFormError.textContent = humanizeError(error, mode === 'signin' ? 'signin' : 'signup');
    dom.authFormError.hidden = false;
  }
}

async function onForgotPasswordClick() {
  if (state.auth.mode !== 'signin' || state.auth.submitting) return;
  const email = dom.authEmail.value.trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    setFieldError(dom.authEmail, dom.authEmailError, 'Введите адрес почты, на который зарегистрирован аккаунт.');
    dom.authEmail.focus();
    return;
  }
  const button = document.getElementById('auth-forgot-btn');
  dom.authFormError.hidden = true;
  clearAuthNotice();
  if (button) { button.disabled = true; button.textContent = 'Отправляем…'; }
  try {
    await auth.requestPasswordReset(email);
    setAuthMode('signin', { preserveNotice: true });
    dom.authEmail.value = email;
    showAuthNotice(`Если аккаунт с адресом ${email} существует, мы отправили на него письмо для восстановления. Перейдите по ссылке из письма и задайте новый пароль. Если письма нет, проверьте «Спам» или попробуйте позже.`, 'info');
  } catch (error) {
    dom.authFormError.textContent = humanizeError(error, 'signin');
    dom.authFormError.hidden = false;
  } finally {
    if (button) { button.disabled = false; button.textContent = 'Забыли пароль?'; }
  }
}

function setRecoveryFieldError(input, errorNode, message) {
  input.setAttribute('aria-invalid', message ? 'true' : 'false');
  errorNode.textContent = message;
  errorNode.hidden = !message;
}

function openRecoveryDialog() {
  const dialog = document.getElementById('recovery-dialog');
  if (!dialog || dialog.open) return;
  for (const id of ['recovery-password', 'recovery-confirm']) {
    const input = document.getElementById(id); input.value = ''; input.removeAttribute('aria-invalid');
  }
  for (const id of ['recovery-password-error', 'recovery-confirm-error']) {
    const error = document.getElementById(id); error.hidden = true; error.textContent = '';
  }
  document.getElementById('recovery-form-error').hidden = true;
  dialog.showModal();
  document.getElementById('recovery-password').focus();
}

function closeRecoveryDialog() {
  const dialog = document.getElementById('recovery-dialog');
  if (dialog && dialog.open) dialog.close();
}

async function onRecoverySubmit(event) {
  event.preventDefault();
  const dialog = document.getElementById('recovery-dialog');
  const password = document.getElementById('recovery-password');
  const confirm = document.getElementById('recovery-confirm');
  const passwordError = document.getElementById('recovery-password-error');
  const confirmError = document.getElementById('recovery-confirm-error');
  const formError = document.getElementById('recovery-form-error');
  const submit = document.getElementById('recovery-submit');
  if (!dialog || submit.disabled) return;
  formError.hidden = true;
  const tooShort = password.value.length < LIMITS.passwordMin;
  const mismatch = !tooShort && password.value !== confirm.value;
  setRecoveryFieldError(password, passwordError, tooShort ? `Пароль должен содержать не менее ${LIMITS.passwordMin} символов.` : '');
  setRecoveryFieldError(confirm, confirmError, !password.value ? 'Повторите новый пароль.' : (mismatch ? 'Пароли не совпадают.' : ''));
  if (tooShort || !password.value || mismatch) { (tooShort || !password.value ? password : confirm).focus(); return; }
  setBusy(submit, true, 'Сохраняем…', 'Сохранить пароль');
  try {
    await auth.updatePassword(password.value);
    password.value = '';
    confirm.value = '';
    setBusy(submit, false, 'Сохраняем…', 'Сохранить пароль');
    dialog.close();
    showToast('Пароль обновлён. В следующий раз входите с новым паролем.');
  } catch (error) {
    setBusy(submit, false, 'Сохраняем…', 'Сохранить пароль');
    formError.textContent = humanizeError(error, 'signup');
    formError.hidden = false;
  }
}

async function onVkLoginClick() {
  if (!vkAuth.isConfigured()) {
    dom.vkNote.textContent = 'Вход через VK ID подключается. Пока используйте почту и пароль.';
    return;
  }
  dom.vkLoginBtn.disabled = true;
  try {
    const result = await vkAuth.begin();
    if (!result.started) {
      dom.vkLoginBtn.disabled = false;
      dom.vkNote.textContent = 'Вход через VK ID пока недоступен. Используйте почту и пароль.';
    }
  } catch {
    dom.vkLoginBtn.disabled = false;
    dom.vkNote.textContent = 'Не удалось открыть страницу VK ID. Попробуйте ещё раз или войдите по почте.';
  }
}

function configureVkUi() {
  if (vkAuth.isConfigured()) {
    dom.vkLoginBtn.disabled = false;
    dom.vkLoginBtn.removeAttribute('aria-describedby');
    dom.vkSoon.hidden = true;
    dom.vkNote.textContent = 'Вход через VK ID откроет защищённую страницу VK.';
  } else {
    dom.vkLoginBtn.disabled = true;
    dom.vkLoginBtn.setAttribute('aria-describedby', 'vk-note');
    dom.vkSoon.hidden = false;
    dom.vkNote.textContent = 'Вход через VK ID подключается. Пока используйте почту и пароль.';
  }
}

/* ========================================================================== */
/* Session / workspace reset                                                  */
/* ========================================================================== */

function stopPolling() {
  if (pollTimer !== null) {
    window.clearInterval(pollTimer);
    pollTimer = null;
  }
}

function startPolling() {
  stopPolling();
  pollTimer = window.setInterval(pollTick, POLL_MS);
}

function pollTick() {
  if (!state.user || document.visibilityState !== 'visible') return;
  const id = state.selectedId;
  if (!id) return;
  const feed = state.feeds.get(id);
  if (feed && feed.inFlight) return;
  loadFeed(id, { reason: 'poll' });
}

function onVisibilityChange() {
  if (document.visibilityState !== 'visible' || !state.user || !state.selectedId) return;
  const feed = state.feeds.get(state.selectedId);
  if (!feed || feed.inFlight) return;
  if (!feed.lastUpdatedAt || Date.now() - feed.lastUpdatedAt >= POLL_MS - 250) {
    loadFeed(state.selectedId, { reason: 'poll' });
  }
}

function onGlobalKeydown(event) {
  if (event.key === 'Escape' && state.ui.catalogOpen) {
    closeCatalog({ restoreFocus: true });
  }
}

function resetWorkspace({ clearDrafts = false } = {}) {
  state.epoch += 1;
  stopPolling();
  state.user = null;
  state.selectedId = null;
  state.locations = { items: [], loaded: false, loading: false, error: null, search: '' };
  state.feeds = new Map();
  state.composers = new Map();
  state.reply = { activePostId: null, drafts: new Map() };
  state.ui.renderedFeedLocation = null;
  state.ui.catalogOpen = false;
  state.ui.scrollCatalogToActive = false;
  state.create.sending = false;
  if (clearDrafts) drafts.clearAll();
  if (dom.createDialog?.open) dom.createDialog.close();
  if (dom.catalog) {
    dom.catalog.classList.remove('is-open');
    dom.catalogScrim?.classList.remove('is-visible');
    dom.catalogToggle?.setAttribute('aria-expanded', 'false');
    document.body.classList.remove('catalog-open');
    if (dom.catalogList) clear(dom.catalogList);
    if (dom.locationsCount) dom.locationsCount.textContent = '0';
    if (dom.catalogError) dom.catalogError.hidden = true;
    if (dom.catalogSearch) dom.catalogSearch.value = '';
  }
  if (dom.feed) {
    clear(dom.feed);
    dom.feedError.hidden = true;
    clear(dom.feedError);
    dom.feedCount.textContent = '';
    dom.feedAnnouncer.textContent = '';
    dom.feedStatus.textContent = '';
    dom.feedStatus.dataset.state = 'idle';
    dom.feedRefreshBtn.disabled = false;
    dom.feedRefreshBtn.classList.remove('is-spinning');
    dom.feedRefreshLabel.textContent = 'Обновить';
  }
  if (dom.composerForm) {
    dom.composerInput.value = '';
    dom.composerInput.disabled = false;
    dom.composerInput.removeAttribute('aria-invalid');
    dom.composerError.hidden = true;
    dom.composerError.textContent = '';
    dom.composerCount.textContent = `0 / ${formatInt(LIMITS.postMax)}`;
    dom.composerCount.classList.remove('is-near', 'is-full');
    dom.composerSubmit.disabled = true;
    dom.composerSubmit.classList.remove('is-busy');
    dom.composerSubmit.setAttribute('aria-busy', 'false');
    dom.composerSubmit.querySelector('[data-btn-label]').textContent = 'Опубликовать пост';
  }
  if (dom.locPostsCount) dom.locPostsCount.textContent = postsLabel(0);
  if (dom.locBadges) clear(dom.locBadges);
  if (dom.locTitle) dom.locTitle.textContent = '';
  if (dom.locRegionText) dom.locRegionText.textContent = '';
  if (dom.locDesc) {
    dom.locDesc.textContent = '';
    dom.locDesc.hidden = true;
  }
  if (dom.toasts) clear(dom.toasts);
  if (toastTimer !== null) {
    window.clearTimeout(toastTimer);
    toastTimer = null;
  }
  highlightedNode = null;
  if (highlightTimer !== null) {
    window.clearTimeout(highlightTimer);
    highlightTimer = null;
  }
  resetCreateForm();
  syncCatalogMode();
  syncMainState();
}

function enterApp(user) {
  resetWorkspace({ clearDrafts: false });
  state.user = user;
  dom.boot.hidden = true;
  dom.authView.hidden = true;
  dom.appView.hidden = false;
  dom.userName.textContent = user.displayName;
  dom.userAvatar.textContent = initialOf(user.displayName);
  dom.userAvatar.dataset.tone = String(toneFor(user.id || user.displayName));
  dom.userChip.title = `Вы вошли как ${user.displayName}`;
  dom.installBtn.hidden = EMBEDDED_MODE || !deferredInstallPrompt;
  document.title = 'The Rescue — локации';
  syncCatalogMode();
  startPolling();
  loadInitialLocations();
}

async function onLogoutClick() {
  if (!state.user) return;
  setBusy(dom.logoutBtn, true, 'Выходим…', 'Выйти');
  const pending = auth.signOut();
  resetWorkspace({ clearDrafts: true });
  try { history.replaceState(null, '', `${location.pathname}${location.search}`); } catch { /* ignore */ }
  setBusy(dom.logoutBtn, false, 'Выходим…', 'Выйти');
  setAuthMode('signin', { preserveEmail: false });
  showAuthNotice('Вы вышли из аккаунта. Черновики на этом устройстве очищены.', 'info');
  showAuthScreen();
  await pending.catch(() => {});
}

async function handleSessionExpired(message = 'Сессия истекла. Войдите снова.') {
  if (!state.user || state.ui.expiring) return;
  state.ui.expiring = true;
  try {
    const pending = auth.signOut();
    resetWorkspace({ clearDrafts: true });
    try { history.replaceState(null, '', `${location.pathname}${location.search}`); } catch { /* ignore */ }
    setAuthMode('signin', { preserveEmail: false });
    showAuthNotice(message, 'warning');
    showAuthScreen();
    await pending.catch(() => {});
  } finally {
    state.ui.expiring = false;
  }
}

/* ========================================================================== */
/* Catalog                                                                    */
/* ========================================================================== */

function getLocation(id) {
  return state.locations.items.find((loc) => loc.id === id) || null;
}

function chooseDefaultLocation() {
  return state.locations.items.find((loc) => !loc.legacy) || state.locations.items[0] || null;
}

function goHome() {
  if (location.hash === '#/' || location.hash === '' || location.hash === '#') {
    handleRouteChange();
  } else {
    location.hash = '#/';
  }
}

/** Replace only the fragment while preserving ?embedded=app and the subpath. */
function replaceHashSilently(hash) {
  try {
    history.replaceState(null, '', `${location.pathname}${location.search}${hash}`);
  } catch {
    location.hash = hash;
  }
}

async function loadInitialLocations() {
  if (state.locations.loading) return;
  const epoch = state.epoch;
  const locState = state.locations;
  locState.loading = true;
  locState.error = null;
  renderCatalog();
  syncMainState();
  try {
    const items = await api.listLocations();
    if (epoch !== state.epoch) return;
    locState.items = sortLocationsForCatalog(items);
    locState.loaded = true;
    locState.loading = false;
    locState.error = null;
    renderCatalog();
    routeAfterInitialLoad();
  } catch (error) {
    if (epoch !== state.epoch) return;
    locState.loading = false;
    if (isSessionError(error)) {
      await handleSessionExpired();
      return;
    }
    locState.error = humanizeError(error, 'loadLocations');
    renderCatalog();
    syncMainState();
  }
}

function routeAfterInitialLoad() {
  const route = parseHashRoute(location.hash);
  if (route.view === 'location') {
    // Accepts canonical UUID, #/location/<legacy_topic_id> and #/vk/<legacy_topic_id>.
    const resolved = resolveLocationTarget(route, state.locations.items);
    if (resolved) {
      const canonical = buildLocationHash(resolved.id);
      if (location.hash !== canonical) replaceHashSilently(canonical);
      activateLocation(resolved.id, { fromRoute: true });
      return;
    }
    state.selectedId = null;
    state.ui.renderedFeedLocation = null;
    renderCatalog();
    syncMainState();
    return;
  }
  const first = chooseDefaultLocation();
  if (first) {
    replaceHashSilently(buildLocationHash(first.id));
    activateLocation(first.id, { fromRoute: true });
  } else {
    state.selectedId = null;
    syncMainState();
  }
}

function handleRouteChange() {
  if (!state.user) return;
  if (!state.locations.loaded) return;
  const route = parseHashRoute(location.hash);
  if (route.view === 'location') {
    const resolved = resolveLocationTarget(route, state.locations.items);
    if (resolved) {
      const canonical = buildLocationHash(resolved.id);
      if (location.hash !== canonical) replaceHashSilently(canonical);
      if (state.selectedId !== resolved.id) activateLocation(resolved.id, { fromRoute: true });
      else if (state.ui.catalogOpen) closeCatalog();
      return;
    }
    state.selectedId = null;
    state.ui.renderedFeedLocation = null;
    if (state.ui.catalogOpen) closeCatalog();
    renderCatalog();
    syncMainState();
    return;
  }
  const first = chooseDefaultLocation();
  if (!first) {
    state.selectedId = null;
    renderCatalog();
    syncMainState();
    return;
  }
  const target = buildLocationHash(first.id);
  if (location.hash === target) {
    if (state.selectedId !== first.id) activateLocation(first.id, { fromRoute: true });
  } else {
    location.hash = target;
  }
}

function syncMainState() {
  if (!dom.locationView) return;
  const loaded = state.locations.loaded;
  const items = state.locations.items;
  const hasSelected = Boolean(state.selectedId && items.some((loc) => loc.id === state.selectedId));
  const showView = Boolean(state.user && hasSelected);
  dom.locationView.hidden = !showView;
  dom.mainLoading.hidden = !(state.user && !showView && !loaded && state.locations.loading);
  dom.mainError.hidden = !(state.user && !showView && !state.locations.loading && !loaded && state.locations.error);
  dom.mainEmpty.hidden = !(state.user && !showView && loaded && items.length === 0);
  dom.mainMissing.hidden = !(state.user && !showView && loaded && items.length > 0 && !hasSelected);
  if (!dom.mainError.hidden) {
    dom.mainErrorText.textContent = state.locations.error || 'Проверьте подключение к интернету и попробуйте ещё раз.';
  }
}

function renderCatalog() {
  if (!dom.catalogList) return;
  const { items, loaded, loading, error, search } = state.locations;
  const scrollTop = dom.catalogList.scrollTop;
  clear(dom.catalogList);
  dom.locationsCount.textContent = String(items.length);
  dom.catalogError.hidden = !error;
  dom.catalogErrorText.textContent = error || '';
  dom.catalogRetryBtn.hidden = !error;

  if (!loaded && loading) {
    dom.catalogList.appendChild(el('div', { class: 'catalog-skeleton', 'aria-hidden': 'true' },
      el('div', { class: 'catalog-skeleton__row' }),
      el('div', { class: 'catalog-skeleton__row' }),
      el('div', { class: 'catalog-skeleton__row' }),
      el('div', { class: 'catalog-skeleton__row' }),
      el('div', { class: 'catalog-skeleton__row' }),
    ));
    return;
  }
  if (!loaded && error) {
    return;
  }
  if (items.length === 0) {
    dom.catalogList.appendChild(el('div', { class: 'catalog-empty' },
      icon('pin'),
      el('strong', null, 'Пока пусто'),
      el('p', null, 'Создайте первую локацию — она сразу появится в каталоге.'),
    ));
    return;
  }

  const filtered = filterLocations(items, search);
  if (filtered.length === 0) {
    dom.catalogList.appendChild(el('div', { class: 'catalog-empty' },
      icon('search'),
      el('strong', null, 'Ничего не найдено'),
      el('p', null, 'Попробуйте изменить запрос или сбросить поиск.'),
      el('button', { type: 'button', class: 'link-btn', 'data-action': 'reset-search' }, 'Сбросить поиск'),
    ));
    dom.catalogList.scrollTop = 0;
    return;
  }

  const groups = [
    { key: 'community', title: 'Сообщество', iconName: 'users', items: filtered.filter((loc) => !loc.legacy) },
    { key: 'archive', title: 'Архив VK', iconName: 'archive', items: filtered.filter((loc) => loc.legacy) },
  ];
  for (const group of groups) {
    if (group.items.length === 0) continue;
    const headingId = `catalog-group-${group.key}`;
    const list = el('ul', { class: 'catalog-items', 'aria-labelledby': headingId });
    for (const loc of group.items) list.appendChild(buildLocationItem(loc));
    dom.catalogList.appendChild(el('section', { class: 'catalog-group', 'data-group': group.key, 'aria-labelledby': headingId },
      el('h3', { class: 'catalog-group__head', id: headingId },
        el('span', { class: 'catalog-group__title' }, icon(group.iconName), group.title),
        el('span', { class: 'catalog-group__count' }, String(group.items.length)),
      ),
      list,
    ));
  }
  dom.catalogList.scrollTop = scrollTop;
}

function buildLocationItem(loc) {
  const active = loc.id === state.selectedId;
  const regionText = loc.region || 'Регион не указан';
  const tags = el('span', { class: 'location-item__tags' });
  if (loc.legacy) {
    tags.appendChild(el('span', { class: 'tag tag--archive' }, icon('archive'), loc.sourceLabel));
  } else {
    tags.appendChild(el('span', { class: 'tag tag--source' }, loc.sourceLabel));
  }
  if (loc.postsCount !== null && loc.postsCount !== undefined) {
    tags.appendChild(el('span', { class: 'tag tag--count' }, postsLabel(loc.postsCount)));
  }
  const button = el('button', {
    type: 'button',
    class: `location-item${active ? ' is-active' : ''}`,
    'data-location-id': loc.id,
    'data-source': loc.source,
    'data-legacy': loc.legacy ? 'true' : 'false',
    'aria-current': active ? 'true' : null,
  },
    el('span', { class: 'location-item__icon', 'aria-hidden': 'true' }, icon(loc.legacy ? 'archive' : 'pin')),
    el('span', { class: 'location-item__body' },
      el('span', { class: 'location-item__title' }, loc.title),
      el('span', { class: 'location-item__meta' },
        icon('pin'),
        el('span', { class: `location-item__meta-text${loc.region ? '' : ' location-item__meta-text--empty'}` }, regionText),
      ),
      tags,
    ),
  );
  return el('li', null, button);
}

function onCatalogClick(event) {
  const reset = event.target.closest('[data-action="reset-search"]');
  if (reset) {
    state.locations.search = '';
    dom.catalogSearch.value = '';
    renderCatalog();
    dom.catalogSearch.focus();
    return;
  }
  const item = event.target.closest('[data-location-id]');
  if (!item) return;
  selectLocation(item.dataset.locationId);
}

function selectLocation(id) {
  if (!getLocation(id)) return;
  const target = buildLocationHash(id);
  if (location.hash === target) {
    if (state.selectedId !== id) activateLocation(id, { fromRoute: true });
    else if (state.ui.catalogOpen) closeCatalog();
  } else {
    location.hash = target;
  }
}

function activateLocation(id, { fromRoute = true } = {}) {
  const loc = getLocation(id);
  if (!loc) return;
  const changed = state.selectedId !== id;
  state.selectedId = id;
  if (changed) {
    state.reply.activePostId = null;
  }
  if (state.ui.catalogOpen) closeCatalog();
  renderCatalog();
  syncLocationView(loc);
  renderFeed();
  renderFeedStatus();
  updateFeedRefreshButton();
  syncMainState();
  document.title = `${loc.title} — The Rescue`;
  if (changed) {
    window.scrollTo(0, 0);
    try { dom.locTitle.focus({ preventScroll: true }); } catch { /* ignore */ }
  }
  if (state.ui.scrollCatalogToActive) {
    state.ui.scrollCatalogToActive = false;
    const activeEl = dom.catalogList.querySelector('.location-item.is-active');
    if (activeEl && typeof activeEl.scrollIntoView === 'function') activeEl.scrollIntoView({ block: 'nearest' });
  }
  loadFeed(id, { reason: 'select' });
}

/* Mobile drawer */
function isMobileCatalog() {
  return Boolean(catalogMq && catalogMq.matches);
}

function openCatalog() {
  if (!isMobileCatalog()) return;
  state.ui.catalogOpen = true;
  dom.catalog.classList.add('is-open');
  dom.catalog.removeAttribute('inert');
  dom.catalog.removeAttribute('aria-hidden');
  dom.catalogScrim.classList.add('is-visible');
  dom.catalogToggle.setAttribute('aria-expanded', 'true');
  document.body.classList.add('catalog-open');
  try { dom.catalogSearch.focus({ preventScroll: true }); } catch { /* ignore */ }
}

function closeCatalog({ restoreFocus = false } = {}) {
  const wasOpen = state.ui.catalogOpen;
  state.ui.catalogOpen = false;
  dom.catalog.classList.remove('is-open');
  dom.catalogScrim.classList.remove('is-visible');
  dom.catalogToggle.setAttribute('aria-expanded', 'false');
  document.body.classList.remove('catalog-open');
  if (isMobileCatalog()) {
    dom.catalog.setAttribute('inert', '');
    dom.catalog.setAttribute('aria-hidden', 'true');
  } else {
    dom.catalog.removeAttribute('inert');
    dom.catalog.removeAttribute('aria-hidden');
  }
  if ((restoreFocus || wasOpen) && isMobileCatalog()) {
    try { dom.catalogToggle.focus({ preventScroll: true }); } catch { /* ignore */ }
  }
}

function syncCatalogMode() {
  if (!dom.catalog) return;
  if (isMobileCatalog()) {
    if (!state.ui.catalogOpen) {
      dom.catalog.classList.remove('is-open');
      dom.catalog.setAttribute('inert', '');
      dom.catalog.setAttribute('aria-hidden', 'true');
      dom.catalogScrim.classList.remove('is-visible');
      dom.catalogToggle.setAttribute('aria-expanded', 'false');
      document.body.classList.remove('catalog-open');
    }
  } else {
    state.ui.catalogOpen = false;
    dom.catalog.classList.remove('is-open');
    dom.catalog.removeAttribute('inert');
    dom.catalog.removeAttribute('aria-hidden');
    dom.catalogScrim.classList.remove('is-visible');
    dom.catalogToggle.setAttribute('aria-expanded', 'false');
    document.body.classList.remove('catalog-open');
  }
}

/* ========================================================================== */
/* Location view skeleton                                                     */
/* ========================================================================== */

function buildLocationView() {
  const container = $('location-view');
  dom.locationView = container;
  clear(container);

  dom.locBadges = el('div', { class: 'location-hero__top', id: 'loc-badges' });
  dom.locTitle = el('h1', { class: 'location-title', id: 'loc-title', tabindex: '-1' });
  dom.locRegionText = el('span', { id: 'loc-region-text' });
  dom.locRegion = el('p', { class: 'location-region', id: 'loc-region' }, icon('pin'), dom.locRegionText);
  dom.locDesc = el('p', { class: 'location-desc', id: 'loc-desc' });
  dom.locPostsCount = el('span', { id: 'loc-posts-count' }, postsLabel(0));
  dom.locHero = el('section', { class: 'location-hero', id: 'location-hero', 'aria-labelledby': 'loc-title' },
    el('img', { class: 'location-hero__watermark', src: 'assets/brand/rose-symbol.svg', alt: '', 'aria-hidden': 'true', width: 240, height: 240 }),
    el('div', { class: 'location-hero__content' },
      dom.locBadges,
      dom.locTitle,
      dom.locRegion,
      dom.locDesc,
      el('div', { class: 'location-meta' },
        el('span', { class: 'location-meta__item' }, icon('quill'), dom.locPostsCount),
        el('span', { class: 'location-meta__item' }, icon('spark'), 'Живая лента сообщества'),
      ),
    ),
  );

  dom.composerInput = el('textarea', {
    class: 'composer__input', id: 'composer-input', rows: '4', maxlength: String(LIMITS.postMax),
    placeholder: 'Поделитесь мыслью, вопросом или историей…', 'aria-describedby': 'composer-count composer-error',
    'aria-label': 'Текст публикации',
  });
  dom.composerInput.maxLength = LIMITS.postMax;
  dom.composerCount = el('span', { class: 'composer__counter', id: 'composer-count' }, `0 / ${formatInt(LIMITS.postMax)}`);
  dom.composerError = el('p', { class: 'form-error', id: 'composer-error', role: 'alert', hidden: true });
  dom.composerSubmit = el('button', { type: 'submit', class: 'btn btn-primary', id: 'composer-submit', disabled: true, 'aria-busy': 'false' },
    el('span', { class: 'spinner spinner--btn', 'aria-hidden': 'true' }),
    icon('send', 'icon--idle'),
    el('span', { 'data-btn-label': '' }, 'Опубликовать пост'),
  );
  dom.composerForm = el('form', { class: 'composer', id: 'composer-form', novalidate: true, 'aria-labelledby': 'composer-title' },
    el('div', { class: 'composer__head' },
      el('span', { class: 'composer__icon', 'aria-hidden': 'true' }, icon('quill')),
      el('div', { class: 'composer__titles' },
        el('h2', { class: 'composer__title', id: 'composer-title' }, 'Поделиться мыслью'),
        el('p', { class: 'composer__sub' }, 'Пост появится в ленте локации сразу после публикации.'),
      ),
    ),
    dom.composerInput,
    el('div', { class: 'composer__foot' },
      el('div', { class: 'composer__left' },
        dom.composerCount,
        el('span', { class: 'composer__hint' }, icon('check'), 'Черновик сохраняется автоматически'),
      ),
      el('div', { class: 'composer__actions' }, dom.composerSubmit),
    ),
    dom.composerError,
  );
  dom.composerForm.addEventListener('submit', onComposerSubmit);
  dom.composerInput.addEventListener('input', onComposerInput);
  dom.composerInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      if (!dom.composerSubmit.disabled) dom.composerForm.requestSubmit();
    }
  });

  dom.feedCount = el('span', { class: 'feed-toolbar__count', id: 'feed-count' });
  dom.feedStatus = el('span', { class: 'feed-status', id: 'feed-status', 'data-state': 'idle' });
  dom.feedAnnouncer = el('span', { class: 'sr-only', id: 'feed-announcer', 'aria-live': 'polite', 'aria-atomic': 'true' });
  dom.feedRefreshLabel = el('span', null, 'Обновить');
  dom.feedRefreshBtn = el('button', { type: 'button', class: 'btn btn-refresh', id: 'feed-refresh-btn', 'aria-label': 'Обновить ленту' },
    icon('refresh'), dom.feedRefreshLabel);
  dom.feedRefreshBtn.addEventListener('click', () => { manualRefresh(); });

  const toolbar = el('div', { class: 'feed-toolbar' },
    el('div', { class: 'feed-toolbar__title-wrap' },
      el('p', { class: 'eyebrow' }, 'Обсуждение'),
      el('h2', { class: 'feed-toolbar__title' }, 'Лента ', dom.feedCount),
    ),
    el('div', { class: 'feed-toolbar__tools' }, dom.feedStatus, dom.feedRefreshBtn),
    dom.feedAnnouncer,
  );

  dom.feedError = el('div', { class: 'banner banner--error', id: 'feed-error', role: 'alert', hidden: true });
  dom.feed = el('div', { class: 'feed', id: 'feed', 'aria-label': 'Лента публикаций' });
  dom.feed.addEventListener('click', onFeedClick);
  dom.feed.addEventListener('submit', onFeedSubmit);
  dom.feed.addEventListener('input', onFeedInput);
  dom.feed.addEventListener('keydown', onFeedKeydown);

  container.append(dom.locHero, dom.composerForm, toolbar, dom.feedError, dom.feed);
}

function syncLocationView(loc) {
  dom.locHero.dataset.source = loc.source;
  clear(dom.locBadges);
  if (loc.legacy) {
    dom.locBadges.appendChild(el('span', { class: 'badge badge--archive', title: `Источник: ${loc.source}` }, icon('archive'), loc.sourceLabel));
  } else {
    dom.locBadges.appendChild(el('span', { class: 'badge badge--community', title: `Источник: ${loc.source}` }, icon('users'), loc.sourceLabel));
  }
  dom.locTitle.textContent = loc.title;
  dom.locRegionText.textContent = loc.region || 'Регион не указан';
  dom.locRegion.classList.toggle('location-region--empty', !loc.region);
  dom.locDesc.textContent = loc.description || '';
  dom.locDesc.hidden = !loc.description;
  updateLocationStats(loc.id);
  syncComposerUI(loc.id);
}

/* ========================================================================== */
/* Main composer (draft per location, stable client_guid while unchanged)     */
/* ========================================================================== */

function getComposer(locationId) {
  let composer = state.composers.get(locationId);
  if (!composer) {
    const saved = drafts.load(locationId);
    const text = saved?.text || '';
    let guid = saved?.guid && isUuid(saved.guid) ? saved.guid : null;
    if (text.trim() && !guid) {
      guid = uuidv4();
      drafts.save(locationId, { text, guid });
    }
    composer = { text, guid, sending: false, error: null };
    state.composers.set(locationId, composer);
  }
  return composer;
}

function syncComposerUI(locationId) {
  if (state.selectedId !== locationId) return;
  const composer = getComposer(locationId);
  const max = LIMITS.postMax;
  dom.composerInput.value = composer.text;
  dom.composerInput.disabled = composer.sending;
  dom.composerInput.maxLength = max;
  const len = composer.text.length;
  dom.composerCount.textContent = `${formatInt(len)} / ${formatInt(max)}`;
  dom.composerCount.classList.toggle('is-near', len >= max * 0.9 && len < max);
  dom.composerCount.classList.toggle('is-full', len >= max);
  if (composer.error) {
    dom.composerError.textContent = composer.error;
    dom.composerError.hidden = false;
    dom.composerInput.setAttribute('aria-invalid', 'true');
  } else {
    dom.composerError.hidden = true;
    dom.composerError.textContent = '';
    dom.composerInput.removeAttribute('aria-invalid');
  }
  dom.composerSubmit.disabled = composer.sending || !composer.text.trim();
  dom.composerSubmit.classList.toggle('is-busy', composer.sending);
  dom.composerSubmit.setAttribute('aria-busy', composer.sending ? 'true' : 'false');
  dom.composerSubmit.querySelector('[data-btn-label]').textContent = composer.sending ? 'Публикуем…' : 'Опубликовать пост';
}

function onComposerInput() {
  const locationId = state.selectedId;
  if (!locationId) return;
  const composer = getComposer(locationId);
  if (composer.sending) return;
  const value = dom.composerInput.value;
  composer.text = value;
  composer.error = null;
  // A new text = a new idempotency key. Unchanged text after a failure keeps its guid.
  composer.guid = value.trim() ? uuidv4() : null;
  if (value.length > 0) drafts.save(locationId, { text: value, guid: composer.guid });
  else drafts.remove(locationId);
  syncComposerUI(locationId);
}

async function onComposerSubmit(event) {
  event.preventDefault();
  const locationId = state.selectedId;
  if (!locationId) return;
  const composer = getComposer(locationId);
  if (composer.sending) return;
  const epoch = state.epoch;
  composer.text = dom.composerInput.value;
  const body = composer.text.trim();
  if (!body) {
    composer.error = 'Введите текст публикации — пустой пост отправить нельзя.';
    syncComposerUI(locationId);
    dom.composerInput.focus();
    return;
  }
  if (!isUuid(composer.guid)) composer.guid = uuidv4();
  const guid = composer.guid;
  drafts.save(locationId, { text: composer.text, guid });
  composer.sending = true;
  composer.error = null;
  syncComposerUI(locationId);
  try {
    const saved = await api.publishPost({ locationId, body, replyToPostId: null, clientGuid: guid });
    if (epoch !== state.epoch) return;
    composer.sending = false;
    composer.text = '';
    composer.guid = null;
    composer.error = null;
    drafts.remove(locationId);
    const feed = getFeed(locationId);
    if (saved) {
      const merged = mergePosts([...feed.posts.values()], [saved]);
      feed.posts = new Map(merged.posts.map((post) => [post.id, post]));
      feed.loaded = true;
      feed.error = null;
    }
    feed.statusInfo = { kind: 'updated', text: `Обновлено в ${nowClock()}` };
    if (state.selectedId === locationId) {
      syncComposerUI(locationId);
      if (saved) renderFeedPreserving({ addedIds: [saved.id] });
      else renderFeedPreserving({ addedIds: [] });
      renderFeedStatus();
      updateLocationStats(locationId);
    }
    showToast('Пост опубликован.');
    loadFeed(locationId, { reason: 'publish', force: true });
  } catch (error) {
    if (epoch !== state.epoch) return;
    composer.sending = false;
    if (isSessionError(error)) {
      await handleSessionExpired();
      return;
    }
    composer.error = humanizeError(error, 'publish');
    drafts.save(locationId, { text: composer.text, guid: composer.guid });
    if (state.selectedId === locationId) {
      syncComposerUI(locationId);
    }
  }
}

/* ========================================================================== */
/* Feeds: loading, polling, merging, status                                  */
/* ========================================================================== */

function getFeed(locationId) {
  let feed = state.feeds.get(locationId);
  if (!feed) {
    feed = {
      posts: new Map(), loaded: false, loading: false, error: null, inFlight: null,
      lastUpdatedAt: null, newIds: new Set(), statusInfo: null, reason: null,
    };
    state.feeds.set(locationId, feed);
  }
  return feed;
}

/**
 * Newest server timestamp already present in the local feed. Polling sends this
 * cursor so PostgREST returns only the cursor row(s) plus anything newer instead
 * of the entire history every five seconds. Initial open/manual refresh still
 * load the complete feed (all pages), so no historical posts are hidden.
 */
function latestPostCursor(posts) {
  let cursor = null;
  let best = -Infinity;
  for (const post of posts || []) {
    const raw = post && post.createdAt;
    const ms = Date.parse(raw || '');
    if (Number.isFinite(ms) && ms > best) {
      best = ms;
      cursor = raw;
    }
  }
  return cursor;
}

function updateLocationStats(locationId) {
  if (locationId !== state.selectedId) return;
  const feed = getFeed(locationId);
  const n = feed.posts.size;
  dom.locPostsCount.textContent = postsLabel(n);
  dom.feedCount.textContent = feed.loaded ? postsLabel(n) : '';
}

function setFeedStatus(locationId, kind, text) {
  const feed = getFeed(locationId);
  feed.statusInfo = { kind, text };
  if (locationId === state.selectedId) renderFeedStatus();
}

function renderFeedStatus() {
  if (!state.selectedId) {
    dom.feedStatus.textContent = '';
    dom.feedStatus.dataset.state = 'idle';
    return;
  }
  const info = getFeed(state.selectedId).statusInfo;
  if (!info) {
    dom.feedStatus.textContent = '';
    dom.feedStatus.dataset.state = 'idle';
    return;
  }
  const mapped = info.kind === 'new' ? 'new' : info.kind === 'error' ? 'error' : (info.kind === 'loading' || info.kind === 'updating') ? 'updating' : 'updated';
  dom.feedStatus.dataset.state = mapped;
  dom.feedStatus.textContent = info.text || '';
}

function updateFeedRefreshButton() {
  if (!dom.feedRefreshBtn) return;
  const feed = state.selectedId ? state.feeds.get(state.selectedId) : null;
  const manualBusy = Boolean(feed && feed.loading && feed.reason === 'manual');
  const initialBusy = Boolean(feed && feed.loading && !feed.loaded);
  dom.feedRefreshBtn.disabled = manualBusy || initialBusy;
  dom.feedRefreshBtn.classList.toggle('is-spinning', manualBusy);
  dom.feedRefreshBtn.setAttribute('aria-busy', manualBusy ? 'true' : 'false');
  dom.feedRefreshLabel.textContent = manualBusy ? 'Обновляем…' : 'Обновить';
}

function announceFeed(text) {
  dom.feedAnnouncer.textContent = '';
  dom.feedAnnouncer.textContent = text;
}

async function manualRefresh() {
  if (!state.user || !state.selectedId) return;
  const locationId = state.selectedId;
  const epoch = state.epoch;
  const feed = getFeed(locationId);
  if (feed.inFlight) {
    try { await feed.inFlight; } catch { /* handled inside */ }
    if (epoch !== state.epoch || state.selectedId !== locationId) return;
    if (feed.inFlight) return;
  }
  await loadFeed(locationId, { reason: 'manual' });
}

async function loadFeed(locationId, { reason = 'poll', force = false } = {}) {
  const feed = getFeed(locationId);
  const epoch = state.epoch;
  if (feed.inFlight) {
    if (!force) return feed.inFlight;
    try { await feed.inFlight; } catch { /* handled by that call */ }
    if (epoch !== state.epoch) return { ok: false, stale: true };
  }
  let task;
  task = (async () => {
    feed.loading = true;
    feed.reason = reason;
    if (reason === 'manual') {
      setFeedStatus(locationId, 'updating', 'Обновляем…');
    } else if (reason === 'select') {
      setFeedStatus(locationId, feed.loaded ? 'updating' : 'loading', feed.loaded ? 'Обновляем…' : 'Загружаем публикации…');
    }
    if (locationId === state.selectedId) updateFeedRefreshButton();
    try {
      const cursor = latestPostCursor(feed.posts.values());
      // Full history on first open and explicit manual refresh (also reconciles
      // edits/deletions). Background polls, revisits and post-send reconciliation
      // only ask for rows >= newest known server timestamp.
      const incremental = Boolean(cursor && feed.loaded && reason !== 'manual');
      const incoming = incremental
        ? await api.listPostsSince(locationId, cursor)
        : await api.listPosts(locationId);
      if (epoch !== state.epoch) return { ok: false, stale: true };
      const merged = mergePosts([...feed.posts.values()], incoming);
      feed.posts = new Map(merged.posts.map((post) => [post.id, post]));
      const added = merged.addedIds;
      feed.loaded = true;
      feed.error = null;
      feed.lastUpdatedAt = Date.now();
      feed.statusInfo = null;
      const time = nowClock();
      const current = state.selectedId === locationId;
      if (reason === 'poll' || reason === 'manual') {
        feed.newIds = new Set(added);
        if (reason === 'poll') {
          if (added.length) setFeedStatus(locationId, 'new', `Обновлено в ${time} · новых: ${added.length}`);
          else setFeedStatus(locationId, 'updated', `Обновлено в ${time}`);
        } else {
          if (added.length) setFeedStatus(locationId, 'new', `Обновлено в ${time} · новых: ${added.length}`);
          else setFeedStatus(locationId, 'updated', `Обновлено в ${time}`);
        }
        if (current) {
          if (state.ui.renderedFeedLocation === locationId) {
            if (added.length || merged.changed || !dom.feed.querySelector('.thread-card, .feed-empty')) {
              renderFeedPreserving({ addedIds: added });
            } else {
              updateLocationStats(locationId);
            }
          } else {
            renderFeed();
          }
          if (reason === 'manual') announceFeed(added.length ? `Лента обновлена. Новых публикаций: ${added.length}` : 'Лента обновлена.');
          else if (added.length) announceFeed(`Новых публикаций: ${added.length}`);
        }
      } else {
        // 'select' (first load / cached refresh) or 'publish' reconciliation.
        feed.newIds = new Set();
        setFeedStatus(locationId, 'updated', `Обновлено в ${time}`);
        if (current) {
          if (reason === 'select' || state.ui.renderedFeedLocation !== locationId) renderFeed();
          else if (merged.changed) renderFeedPreserving({ addedIds: [] });
          else updateLocationStats(locationId);
        }
      }
      return { ok: true, addedIds: added, total: merged.posts.length };
    } catch (error) {
      if (epoch !== state.epoch) return { ok: false, stale: true };
      if (isSessionError(error)) {
        await handleSessionExpired();
        return { ok: false, session: true };
      }
      feed.error = humanizeError(error, 'loadPosts');
      const hasData = feed.loaded || feed.posts.size > 0;
      setFeedStatus(locationId, 'error', hasData ? 'Нет связи · показаны последние данные' : 'Не удалось загрузить');
      if (state.selectedId === locationId) {
        if (state.ui.renderedFeedLocation === locationId) renderFeedPreserving({ addedIds: [] });
        else renderFeed();
      }
      return { ok: false, error: feed.error };
    } finally {
      feed.loading = false;
      if (feed.inFlight === task) feed.inFlight = null;
      if (epoch === state.epoch && locationId === state.selectedId) updateFeedRefreshButton();
    }
  })();
  feed.inFlight = task;
  return task;
}

/* ========================================================================== */
/* Feed rendering                                                             */
/* ========================================================================== */

function buildSkeleton() {
  return el('div', { class: 'feed-skeleton', 'aria-hidden': 'true' },
    el('div', { class: 'skeleton-card' }),
    el('div', { class: 'skeleton-card skeleton-card--short' }),
  );
}

function buildFeedEmpty() {
  return el('div', { class: 'feed-empty' },
    el('div', { class: 'feed-empty__icon', 'aria-hidden': 'true' }, icon('quill')),
    el('h3', { class: 'feed-empty__title' }, 'Здесь пока тихо'),
    el('p', { class: 'feed-empty__text' }, 'Ни одной публикации ещё нет. Начните разговор — расскажите историю, задайте вопрос или просто поздоровайтесь.'),
    el('button', { type: 'button', class: 'btn btn-outline', 'data-action': 'focus-composer' }, icon('quill'), 'Написать первый пост'),
  );
}

function buildFeedErrorState(message) {
  return el('div', { class: 'feed-empty feed-empty--error' },
    el('div', { class: 'feed-empty__icon', 'aria-hidden': 'true' }, icon('alert')),
    el('h3', { class: 'feed-empty__title' }, 'Не удалось загрузить публикации'),
    el('p', { class: 'feed-empty__text' }, message || 'Проверьте подключение к интернету и попробуйте ещё раз.'),
    el('button', { type: 'button', class: 'btn btn-primary', 'data-action': 'retry-feed' }, icon('refresh'), 'Повторить'),
  );
}

function renderFeedErrorBanner() {
  clear(dom.feedError);
  const feed = state.selectedId ? state.feeds.get(state.selectedId) : null;
  const hasCachedView = Boolean(feed && (feed.loaded || feed.posts.size > 0));
  if (!feed || !feed.error || !hasCachedView) {
    dom.feedError.hidden = true;
    return;
  }
  dom.feedError.hidden = false;
  dom.feedError.append(
    icon('alert'),
    el('span', { class: 'banner__text' }, feed.error),
    el('button', { type: 'button', class: 'link-btn', 'data-action': 'retry-feed' }, 'Повторить'),
  );
}

function renderFeed() {
  const locationId = state.selectedId;
  if (!locationId) return;
  const feed = getFeed(locationId);
  state.ui.renderedFeedLocation = locationId;
  clear(dom.feed);
  if (!feed.loaded && feed.error) {
    dom.feed.appendChild(buildFeedErrorState(feed.error));
  } else if (!feed.loaded) {
    dom.feed.appendChild(buildSkeleton());
  } else {
    const active = state.reply.activePostId;
    if (active && !feed.posts.has(active)) state.reply.activePostId = null;
    const { threads } = buildThreads([...feed.posts.values()]);
    if (threads.length === 0) {
      dom.feed.appendChild(buildFeedEmpty());
    } else {
      for (const thread of threads) dom.feed.appendChild(buildThreadCard(thread, feed, new Set()));
    }
  }
  renderFeedErrorBanner();
  updateLocationStats(locationId);
  updateFeedRefreshButton();
}

function findRenderedPost(id) {
  if (!dom.feed) return null;
  const nodes = dom.feed.querySelectorAll('[data-post-id]');
  for (const node of nodes) if (node.dataset.postId === String(id)) return node;
  return null;
}

/** Re-render while preserving scroll position, focused reply composer and caret. */
function renderFeedPreserving({ addedIds = [] } = {}) {
  const locationId = state.selectedId;
  if (!locationId || state.ui.renderedFeedLocation !== locationId) {
    renderFeed();
    return;
  }
  const activeEl = document.activeElement;
  let restoreFocus = null;
  if (activeEl && dom.feed.contains(activeEl) && activeEl.classList && activeEl.classList.contains('reply-composer__input')) {
    restoreFocus = {
      postId: state.reply.activePostId,
      start: activeEl.selectionStart,
      end: activeEl.selectionEnd,
    };
  }
  let anchor = null;
  const candidates = dom.feed.querySelectorAll('[data-post-id]');
  for (const node of candidates) {
    const rect = node.getBoundingClientRect();
    if (rect.bottom > 0 && rect.top < window.innerHeight) {
      anchor = { id: node.dataset.postId, top: rect.top };
      break;
    }
  }
  clear(dom.feed);
  const feed = getFeed(locationId);
  const active = state.reply.activePostId;
  if (active && !feed.posts.has(active)) state.reply.activePostId = null;
  const addedSet = new Set(addedIds.map(String));
  if (!feed.loaded && feed.error) {
    dom.feed.appendChild(buildFeedErrorState(feed.error));
  } else if (!feed.loaded) {
    dom.feed.appendChild(buildSkeleton());
  } else {
    const { threads } = buildThreads([...feed.posts.values()]);
    if (threads.length === 0) dom.feed.appendChild(buildFeedEmpty());
    else for (const thread of threads) dom.feed.appendChild(buildThreadCard(thread, feed, addedSet));
  }
  if (anchor) {
    const target = findRenderedPost(anchor.id);
    if (target) {
      const delta = target.getBoundingClientRect().top - anchor.top;
      if (Math.abs(delta) > 0.5) window.scrollBy(0, delta);
    }
  }
  if (restoreFocus && state.reply.activePostId === restoreFocus.postId) {
    const ta = dom.feed.querySelector('.reply-composer__input');
    if (ta) {
      try {
        ta.focus({ preventScroll: true });
        ta.setSelectionRange(restoreFocus.start, restoreFocus.end);
      } catch { /* ignore */ }
    }
  }
  renderFeedErrorBanner();
  updateLocationStats(locationId);
  updateFeedRefreshButton();
}

function buildThreadCard(thread, feed, addedSet) {
  const root = thread.root;
  const rootIsNew = addedSet.has(root.id);
  const card = el('article', {
    class: `thread-card${rootIsNew ? ' is-new' : ''}`,
    'data-thread-id': root.id,
  });
  card.appendChild(buildPostNode(root, { isRoot: true, thread, feed, addedSet }));
  const activeId = state.reply.activePostId;
  if (activeId === root.id) card.appendChild(buildReplyComposer(root));
  if (thread.replies.length > 0) {
    const repliesBox = el('div', { class: 'thread-replies' });
    for (const entry of thread.replies) {
      repliesBox.appendChild(buildPostNode(entry.post, { isRoot: false, thread, feed, addedSet, entry }));
      if (activeId === entry.post.id) repliesBox.appendChild(buildReplyComposer(entry.post, entry.nest));
    }
    card.appendChild(repliesBox);
  }
  return card;
}

function buildPostNode(post, { isRoot, thread, feed, addedSet, entry = null }) {
  const isNew = addedSet.has(post.id);
  const parentPost = post.replyToId ? feed.posts.get(post.replyToId) || null : null;
  const replyAuthor = post.replyAuthor || (parentPost ? parentPost.authorDisplay : '');
  const replyBody = post.replyBody || (parentPost ? parentPost.body : '');
  const isReply = Boolean(post.replyToId);
  const authorName = post.authorDisplay || 'Участник';
  const article = el('article', {
    class: `post ${isRoot ? 'post--root' : 'post--reply'}${isNew ? ' is-new' : ''}`,
    id: `post-${post.id}`,
    'data-post-id': post.id,
    'data-depth': String(isRoot ? 0 : entry?.depth || 1),
    'data-nest': isRoot ? null : String(entry?.nest || 0),
    tabindex: '-1',
  });

  const avatar = el('span', {
    class: `avatar ${isRoot ? 'avatar--md' : 'avatar--reply'}`,
    'aria-hidden': 'true',
    'data-tone': String(toneFor(post.authorId || post.authorLabel || authorName)),
  }, initialOf(authorName));

  const nameRow = el('div', { class: 'post__name-row' }, el('span', { class: 'post__author' }, authorName));
  if (post.archive) {
    nameRow.appendChild(el('span', { class: 'post__archive' }, icon('archive'), 'Из VK · архив'));
  }

  const meta = el('div', { class: 'post__meta' });
  const formatted = formatTimestamp(post.createdAt);
  meta.appendChild(el('time', { datetime: post.createdAt || null, title: formatted || null }, formatted || 'Дата неизвестна'));
  if (isReply && replyAuthor) {
    meta.appendChild(el('span', { class: 'reply-to' }, 'в ответ ', el('strong', null, replyAuthor)));
  }
  if (post.editedAt && post.editedAt !== post.createdAt) {
    meta.appendChild(el('span', { class: 'post__edited' }, 'изменено'));
  }
  const identity = el('div', { class: 'post__identity' }, nameRow, meta);
  article.appendChild(el('header', { class: 'post__head' }, avatar, identity));

  if (isReply && (replyAuthor || replyBody)) {
    const authorLabel = replyAuthor || 'автора сообщения';
    const quoteContent = [
      el('span', { class: 'reply-quote__author' }, icon('reply'), replyAuthor || 'Сообщение'),
      el('span', { class: 'reply-quote__text' }, replyBody || 'Текст сообщения недоступен.'),
    ];
    if (parentPost) {
      article.appendChild(el('button', {
        type: 'button', class: 'reply-quote', 'data-action': 'jump', 'data-target-id': parentPost.id,
        'aria-label': `Перейти к сообщению, на которое отвечает ${authorName}`,
      }, ...quoteContent));
    } else {
      article.appendChild(el('div', { class: 'reply-quote reply-quote--static' }, ...quoteContent));
    }
  }

  article.appendChild(el('p', { class: 'post__body' }, post.body));

  const footer = el('footer', { class: 'post__footer' });
  const actions = el('div', { class: 'post__actions' });
  const activeId = state.reply.activePostId;
  actions.appendChild(el('button', {
    type: 'button', class: 'post-action', 'data-action': 'reply', 'data-post-id': post.id,
    'aria-expanded': activeId === post.id ? 'true' : 'false',
    'aria-controls': activeId === post.id ? 'reply-composer' : null,
  }, icon('reply'), 'Ответить'));
  footer.appendChild(actions);

  const count = isRoot
    ? Math.max(thread.replyCount || 0, post.replyCount || 0)
    : Math.max(entry?.directReplies || 0, post.replyCount || 0);
  if (count > 0) {
    footer.appendChild(el('span', { class: 'post__count' }, icon('reply'), repliesLabel(count)));
  }
  article.appendChild(footer);
  return article;
}

/* ========================================================================== */
/* Replies                                                                    */
/* ========================================================================== */

function getReplyDraft(postId) {
  let draft = state.reply.drafts.get(postId);
  if (!draft) {
    draft = { text: '', guid: uuidv4(), sending: false, error: null };
    state.reply.drafts.set(postId, draft);
  }
  return draft;
}

function counterClasses(counter, length, max) {
  counter.classList.toggle('is-near', length >= max * 0.9 && length < max);
  counter.classList.toggle('is-full', length >= max);
}

function buildReplyComposer(targetPost, nest = null) {
  const draft = getReplyDraft(targetPost.id);
  const max = LIMITS.replyMax;
  const ta = el('textarea', {
    class: 'reply-composer__input', id: 'reply-input', rows: '3', maxlength: String(max),
    placeholder: 'Напишите ответ…', 'aria-label': `Текст ответа для ${targetPost.authorDisplay}`,
    'aria-describedby': 'reply-count reply-error',
  });
  ta.maxLength = max;
  ta.value = draft.text;
  ta.disabled = draft.sending;
  if (draft.error) ta.setAttribute('aria-invalid', 'true');
  const counter = el('span', { class: 'reply-composer__counter', id: 'reply-count' }, `${formatInt(draft.text.length)} / ${formatInt(max)}`);
  counterClasses(counter, draft.text.length, max);
  const errorNode = el('p', { class: 'form-error', id: 'reply-error', role: 'alert', hidden: draft.error ? null : true }, draft.error || '');
  const submit = el('button', { type: 'submit', class: `btn btn-primary btn-sm${draft.sending ? ' is-busy' : ''}`, disabled: draft.sending || !draft.text.trim(), 'aria-busy': draft.sending ? 'true' : 'false' },
    el('span', { class: 'spinner spinner--btn', 'aria-hidden': 'true' }),
    icon('send', 'icon--idle'),
    el('span', { 'data-btn-label': '' }, draft.sending ? 'Отправляем…' : 'Отправить ответ'),
  );
  const cancel = el('button', { type: 'button', class: 'btn btn-ghost btn-sm', 'data-action': 'cancel-reply', disabled: draft.sending }, 'Отмена');
  const form = el('form', {
    class: 'reply-composer', id: 'reply-composer', 'data-composer-for': targetPost.id,
    'data-nest': nest === null ? null : String(nest), novalidate: true,
    'aria-label': `Ответ для ${targetPost.authorDisplay}`, 'aria-busy': draft.sending ? 'true' : 'false',
  },
    el('div', { class: 'reply-composer__top' },
      el('span', { class: 'reply-composer__label' }, 'Кому отвечаете:'),
      el('span', { class: 'reply-composer__name' }, targetPost.authorDisplay),
    ),
    el('p', { class: 'reply-composer__excerpt', title: 'Сообщение, на которое вы отвечаете' }, targetPost.body),
    ta,
    errorNode,
    el('div', { class: 'reply-composer__foot' },
      el('div', { class: 'reply-composer__left' },
        counter,
        el('span', { class: 'composer__hint' }, 'Ctrl + Enter — отправить'),
      ),
      el('div', { class: 'reply-composer__actions' }, cancel, submit),
    ),
  );
  return form;
}

function onFeedClick(event) {
  const actionEl = event.target.closest('[data-action]');
  if (!actionEl || !dom.feed.contains(actionEl)) return;
  const action = actionEl.dataset.action;
  if (action === 'reply') {
    handleReplyClick(actionEl.dataset.postId);
  } else if (action === 'jump') {
    jumpToPost(actionEl.dataset.targetId);
  } else if (action === 'cancel-reply') {
    cancelReply();
  } else if (action === 'retry-feed') {
    manualRefresh();
  } else if (action === 'focus-composer') {
    dom.composerInput.focus();
    dom.composerForm.scrollIntoView({ block: 'start', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
  }
}

function onFeedInput(event) {
  const ta = event.target.closest('.reply-composer__input');
  if (!ta) return;
  const postId = state.reply.activePostId;
  if (!postId) return;
  const draft = getReplyDraft(postId);
  if (draft.sending) return;
  const value = ta.value;
  draft.text = value;
  draft.error = null;
  draft.guid = value.trim() ? uuidv4() : null;
  const form = ta.closest('.reply-composer');
  const counter = form.querySelector('.reply-composer__counter');
  const max = LIMITS.replyMax;
  counter.textContent = `${formatInt(value.length)} / ${formatInt(max)}`;
  counterClasses(counter, value.length, max);
  const errorNode = form.querySelector('.form-error');
  errorNode.hidden = true;
  errorNode.textContent = '';
  ta.removeAttribute('aria-invalid');
  const submit = form.querySelector('button[type="submit"]');
  submit.disabled = !value.trim();
}

function onFeedKeydown(event) {
  if (event.key !== 'Enter' || !(event.ctrlKey || event.metaKey)) return;
  const ta = event.target.closest('.reply-composer__input');
  if (!ta) return;
  event.preventDefault();
  const form = ta.closest('.reply-composer');
  const submit = form.querySelector('button[type="submit"]');
  if (!submit.disabled) form.requestSubmit();
}

function handleReplyClick(postId) {
  if (!postId || !state.selectedId) return;
  const feed = getFeed(state.selectedId);
  if (!feed.posts.has(postId)) return;
  if (state.reply.activePostId === postId) {
    const existing = dom.feed.querySelector('.reply-composer__input');
    if (existing) {
      existing.focus({ preventScroll: true });
      existing.closest('.reply-composer').scrollIntoView({ block: 'nearest', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
    }
    return;
  }
  state.reply.activePostId = postId;
  if (!state.reply.drafts.has(postId)) state.reply.drafts.set(postId, { text: '', guid: uuidv4(), sending: false, error: null });
  renderFeedPreserving({ addedIds: [] });
  const ta = dom.feed.querySelector('.reply-composer__input');
  if (ta) {
    try { ta.focus({ preventScroll: true }); } catch { /* ignore */ }
    const form = ta.closest('.reply-composer');
    if (form) form.scrollIntoView({ block: 'nearest', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
  }
}

function cancelReply() {
  const postId = state.reply.activePostId;
  if (!postId) return;
  const draft = state.reply.drafts.get(postId);
  if (draft && draft.sending) return;
  state.reply.drafts.delete(postId);
  state.reply.activePostId = null;
  renderFeedPreserving({ addedIds: [] });
  const postEl = findRenderedPost(postId);
  const btn = postEl ? postEl.querySelector('[data-action="reply"]') : null;
  if (btn) {
    try { btn.focus({ preventScroll: true }); } catch { /* ignore */ }
  }
}

async function onFeedSubmit(event) {
  const form = event.target.closest('.reply-composer');
  if (!form) return;
  event.preventDefault();
  const postId = form.dataset.composerFor || state.reply.activePostId;
  const locationId = state.selectedId;
  if (!postId || !locationId) return;
  const draft = getReplyDraft(postId);
  if (draft.sending) return;
  const ta = form.querySelector('.reply-composer__input');
  draft.text = ta.value;
  const body = draft.text.trim();
  if (!body) {
    draft.error = 'Введите текст ответа — пустое сообщение отправить нельзя.';
    showReplyErrorInForm(form, draft.error);
    ta.focus();
    return;
  }
  if (!isUuid(draft.guid)) draft.guid = uuidv4();
  const guid = draft.guid;
  const epoch = state.epoch;
  draft.sending = true;
  draft.error = null;
  // In-place busy state (keeps caret / scroll untouched while sending).
  ta.disabled = true;
  const errorNode = form.querySelector('.form-error');
  errorNode.hidden = true;
  errorNode.textContent = '';
  ta.removeAttribute('aria-invalid');
  const submit = form.querySelector('button[type="submit"]');
  const cancel = form.querySelector('[data-action="cancel-reply"]');
  submit.disabled = true;
  submit.classList.add('is-busy');
  submit.setAttribute('aria-busy', 'true');
  submit.querySelector('[data-btn-label]').textContent = 'Отправляем…';
  cancel.disabled = true;
  form.setAttribute('aria-busy', 'true');
  try {
    const saved = await api.publishPost({ locationId, body, replyToPostId: postId, clientGuid: guid });
    if (epoch !== state.epoch) return;
    draft.sending = false;
    const feed = getFeed(locationId);
    if (saved) {
      const merged = mergePosts([...feed.posts.values()], [saved]);
      feed.posts = new Map(merged.posts.map((p) => [p.id, p]));
      feed.loaded = true;
      feed.error = null;
    }
    state.reply.drafts.delete(postId);
    if (state.reply.activePostId === postId) state.reply.activePostId = null;
    feed.statusInfo = { kind: 'updated', text: `Обновлено в ${nowClock()}` };
    if (state.selectedId === locationId) {
      renderFeedPreserving({ addedIds: saved ? [saved.id] : [] });
      renderFeedStatus();
      updateLocationStats(locationId);
    }
    showToast('Ответ опубликован.');
    loadFeed(locationId, { reason: 'publish', force: true });
  } catch (error) {
    if (epoch !== state.epoch) return;
    draft.sending = false;
    if (isSessionError(error)) {
      await handleSessionExpired();
      return;
    }
    draft.error = humanizeError(error, 'reply');
    // The draft stays in memory and in its composer; retry uses the same guid.
    const currentForm = state.selectedId === locationId && state.reply.activePostId === postId
      ? dom.feed.querySelector('.reply-composer') : null;
    if (currentForm) {
      const input = currentForm.querySelector('.reply-composer__input');
      input.disabled = false;
      input.value = draft.text;
      input.setAttribute('aria-invalid', 'true');
      showReplyErrorInForm(currentForm, draft.error);
      const submitBtn = currentForm.querySelector('button[type="submit"]');
      submitBtn.disabled = !draft.text.trim();
      submitBtn.classList.remove('is-busy');
      submitBtn.setAttribute('aria-busy', 'false');
      submitBtn.querySelector('[data-btn-label]').textContent = 'Отправить ответ';
      const cancelBtn = currentForm.querySelector('[data-action="cancel-reply"]');
      cancelBtn.disabled = false;
      currentForm.setAttribute('aria-busy', 'false');
    }
  }
}

function showReplyErrorInForm(form, text) {
  const ta = form.querySelector('.reply-composer__input');
  const errorNode = form.querySelector('.form-error');
  errorNode.textContent = text;
  errorNode.hidden = false;
  ta.setAttribute('aria-invalid', 'true');
}

function jumpToPost(targetId) {
  if (!targetId) return;
  const node = findRenderedPost(targetId);
  if (!node) return;
  if (highlightedNode && highlightedNode !== node) highlightedNode.classList.remove('is-highlighted');
  if (highlightTimer !== null) window.clearTimeout(highlightTimer);
  node.classList.remove('is-highlighted');
  // Force a reflow so the highlight animation can restart on repeated clicks.
  void node.offsetWidth;
  node.classList.add('is-highlighted');
  highlightedNode = node;
  highlightTimer = window.setTimeout(() => {
    node.classList.remove('is-highlighted');
    if (highlightedNode === node) highlightedNode = null;
    highlightTimer = null;
  }, 2050);
  node.scrollIntoView({ block: 'center', inline: 'nearest', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
  try { node.focus({ preventScroll: true }); } catch { /* ignore */ }
}

/* ========================================================================== */
/* Create location dialog                                                     */
/* ========================================================================== */

function updateCreateCounters() {
  dom.createTitleCount.textContent = `${formatInt(dom.createTitleInput.value.length)} / ${formatInt(LIMITS.locationTitleMax)}`;
  dom.createRegionCount.textContent = `${formatInt(dom.createRegionInput.value.length)} / ${formatInt(LIMITS.locationRegionMax)}`;
  dom.createDescriptionCount.textContent = `${formatInt(dom.createDescriptionInput.value.length)} / ${formatInt(LIMITS.locationDescriptionMax)}`;
}

function resetCreateForm() {
  if (!dom.createForm) return;
  dom.createForm.reset();
  dom.createFormError.hidden = true;
  dom.createFormError.textContent = '';
  setFieldError(dom.createTitleInput, dom.createTitleError, '');
  setFieldError(dom.createRegionInput, dom.createRegionError, '');
  setFieldError(dom.createDescriptionInput, dom.createDescriptionError, '');
  dom.createClose.disabled = false;
  dom.createCancel.disabled = false;
  setBusy(dom.createSubmit, false, 'Создаём…', 'Создать локацию');
  state.create.sending = false;
  updateCreateCounters();
}

function openCreateDialog() {
  if (!state.user || state.create.open) return;
  resetCreateForm();
  state.create.open = true;
  if (typeof dom.createDialog.showModal === 'function') dom.createDialog.showModal();
  else dom.createDialog.setAttribute('open', '');
  window.requestAnimationFrame(() => {
    try { dom.createTitleInput.focus({ preventScroll: true }); } catch { /* ignore */ }
  });
}

function closeCreateDialog() {
  if (state.create.sending) return;
  if (dom.createDialog.open) dom.createDialog.close();
  else dom.createDialog.removeAttribute('open');
  state.create.open = false;
}

function onCreateInput(event) {
  const target = event.target;
  if (target === dom.createTitleInput) setFieldError(dom.createTitleInput, dom.createTitleError, '');
  else if (target === dom.createRegionInput) setFieldError(dom.createRegionInput, dom.createRegionError, '');
  else if (target === dom.createDescriptionInput) setFieldError(dom.createDescriptionInput, dom.createDescriptionError, '');
  dom.createFormError.hidden = true;
  updateCreateCounters();
}

async function onCreateSubmit(event) {
  event.preventDefault();
  if (state.create.sending) return;
  const title = dom.createTitleInput.value.trim();
  const region = dom.createRegionInput.value.trim();
  const description = dom.createDescriptionInput.value.trim();
  let valid = true;
  setFieldError(dom.createTitleInput, dom.createTitleError, '');
  setFieldError(dom.createRegionInput, dom.createRegionError, '');
  setFieldError(dom.createDescriptionInput, dom.createDescriptionError, '');
  if (!title) {
    setFieldError(dom.createTitleInput, dom.createTitleError, 'Введите название локации.');
    valid = false;
  }
  if (charLength(title) > LIMITS.locationTitleMax) {
    setFieldError(dom.createTitleInput, dom.createTitleError, `Название не должно превышать ${LIMITS.locationTitleMax} символов.`);
    valid = false;
  }
  if (charLength(region) > LIMITS.locationRegionMax) {
    setFieldError(dom.createRegionInput, dom.createRegionError, `Регион не должен превышать ${LIMITS.locationRegionMax} символов.`);
    valid = false;
  }
  if (!description) {
    setFieldError(dom.createDescriptionInput, dom.createDescriptionError, 'Добавьте описание локации — хотя бы одно предложение.');
    valid = false;
  }
  if (charLength(description) > LIMITS.locationDescriptionMax) {
    setFieldError(dom.createDescriptionInput, dom.createDescriptionError, `Описание не должно превышать ${LIMITS.locationDescriptionMax} символов.`);
    valid = false;
  }
  if (!valid) {
    const firstInvalid = dom.createForm.querySelector('[aria-invalid="true"]');
    if (firstInvalid) firstInvalid.focus();
    return;
  }
  dom.createFormError.hidden = true;
  const epoch = state.epoch;
  state.create.sending = true;
  setBusy(dom.createSubmit, true, 'Создаём…', 'Создать локацию');
  dom.createClose.disabled = true;
  dom.createCancel.disabled = true;
  try {
    let created = await api.createLocation({ title, region, description });
    if (epoch !== state.epoch) return;
    if (!created) {
      // Defensive fallback: locate the freshly created row in the catalog.
      const fresh = await api.listLocations();
      if (epoch !== state.epoch) return;
      created = fresh.find((loc) => loc.title === title && loc.source === 'app' && !loc.legacy) || null;
    }
    if (!created) {
      throw new Error('create_location_empty');
    }
    state.create.sending = false;
    state.locations.items = sortLocationsForCatalog([created, ...state.locations.items.filter((loc) => loc.id !== created.id)]);
    state.locations.loaded = true;
    state.locations.error = null;
    renderCatalog();
    dom.createDialog.close();
    state.create.open = false;
    resetCreateForm();
    state.ui.scrollCatalogToActive = true;
    showToast('Локация создана. Можно начинать обсуждение.');
    selectLocation(created.id);
  } catch (error) {
    if (epoch !== state.epoch) return;
    state.create.sending = false;
    setBusy(dom.createSubmit, false, 'Создаём…', 'Создать локацию');
    dom.createClose.disabled = false;
    dom.createCancel.disabled = false;
    if (isSessionError(error)) {
      await handleSessionExpired();
      return;
    }
    dom.createFormError.textContent = humanizeError(error, 'createLocation');
    dom.createFormError.hidden = false;
  }
}

/* ========================================================================== */
/* Toasts, PWA, misc                                                          */
/* ========================================================================== */

function showToast(text, { error = false, duration = 3800 } = {}) {
  if (!dom.toasts) return;
  clear(dom.toasts);
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  const node = el('div', { class: `toast${error ? ' toast--error' : ''}` }, icon(error ? 'alert' : 'check'), el('span', null, text));
  dom.toasts.appendChild(node);
  toastTimer = window.setTimeout(() => {
    node.classList.add('is-leaving');
    window.setTimeout(() => { if (node.parentNode) node.remove(); }, 240);
    toastTimer = null;
  }, duration);
}

function onBeforeInstallPrompt(event) {
  if (EMBEDDED_MODE) return;
  event.preventDefault();
  deferredInstallPrompt = event;
  if (state.user && dom.installBtn) dom.installBtn.hidden = false;
}

async function onInstallClick() {
  if (EMBEDDED_MODE || !deferredInstallPrompt) return;
  const promptEvent = deferredInstallPrompt;
  deferredInstallPrompt = null;
  dom.installBtn.hidden = true;
  try {
    promptEvent.prompt();
    await promptEvent.userChoice;
  } catch { /* user dismissed or browser declined */ }
}

function setupServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  const secure = location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1';
  if (!secure) return;
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  });
}

/* ========================================================================== */
/* Start                                                                      */
/* ========================================================================== */

init().catch(() => {
  try {
    if (dom.boot) dom.boot.hidden = true;
    if (dom.authView) dom.authView.hidden = false;
    if (dom.appView) dom.appView.hidden = true;
    dom.authFormError.textContent = 'Не удалось запустить приложение. Обновите страницу и попробуйте снова.';
    dom.authFormError.hidden = false;
  } catch { /* ignore */ }
});
