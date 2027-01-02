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
  parseHashRoute, buildLocationHash, createDraftStore, resolveLocationTarget, normalizeRole, trustedAvatarData, AVATAR_DATA_PREFIX,
  ZONE_CATEGORIES, ZONE_CATEGORY_LABELS, zoneArchiveStateLabel, filterGameZones, zoneCategoryCounts, zoneExcerpt,
  resolveZoneTarget, buildZoneHash, createdAsc, mergeZonePost, validateZonePostBody, createZoneDraftStore,
  validateZoneAdminTitle, validateZoneAdminDescription, validateZoneAdminCategory, mergeGameZone,
} from './model.js';
import {
  uuidv4, isUuid, formatTimestamp, formatClock, countLabel, initialOf, toneFor,
  formatInt, charLength, singleLine, isEmbeddedMode,
} from './utils.js';
import { el, clear, icon, setBusy, prefersReducedMotion } from './dom.js';

const POLL_MS = APP_CONFIG.pollingIntervalMs;
const NOTIFICATIONS_POLL_MS = 12000;
const LIMITS = APP_CONFIG.limits;
const REPLY_MAX_RECIPIENTS = 12;
const $ = (id) => document.getElementById(id);

const auth = new GoTrueAuthAdapter({ config: APP_CONFIG, storage: window.localStorage });
const api = new RescueApi({ config: APP_CONFIG, auth });
const vkAuth = new VkIdAuthAdapter({ config: APP_CONFIG });
const drafts = createDraftStore(window.localStorage);
// Zone drafts are deliberately separate from location drafts (own prefixes).
const zoneDrafts = createZoneDraftStore(window.localStorage);
// Android WebView opens index.html?embedded=app#/location/<legacy_topic_id>.
// Normal browser/PWA use leaves this false and keeps PWA install/SW behaviour.
const EMBEDDED_MODE = isEmbeddedMode(window.location.search);

const state = {
  epoch: 0,
  user: null,
  avatar: { busy: false },
  // Membership gate (migration 0009): every sign-in/restore path confirms the
  // server-side status before any locations, profile or notifications load.
  access: createAccessState(),
  selectedId: null,
  auth: {
    mode: 'signin',
    submitting: false,
    serverAutoconfirm: null, // null = unknown -> conservative explanatory note
    notice: null,
  },
  locations: { items: [], loaded: false, loading: false, error: null, search: '' },
  // Game zones are a completely separate archive: own items, own filters,
  // own detail feed. They never enter locations/feeds/search/map counts.
  zones: createZonesState(),
  feeds: new Map(),
  composers: new Map(),
  reply: { activePostId: null, drafts: new Map() },
  create: { open: false, sending: false, coverData: null, processing: false, processingSeq: 0 },
  // Public profile route (#/profile/<handle>): the single source of truth for
  // the gallery, the character editor and the signed-in member's own card.
  profile: createProfileState(),
  myProfile: null,
  myProfileSeq: 0,
  // Public member directory route (#/members/): real active listed profiles only.
  directory: createDirectoryState(),
  // Admin-only moderation dialog (remove / blacklist / restore).
  moderation: { open: false, mode: null, memberId: null, memberName: '', username: null, sending: false },
  // Brand greeting page (#/welcome): a quiet threshold before the world.
  welcome: createWelcomeState(),
  notifications: createNotificationsState(),
  pendingPostJump: null,
  pendingNotificationsScroll: false,
  profileDialog: { open: false, sending: false },
  characterDialog: {
    open: false, mode: 'create', id: null, ownerId: null, ownerName: '', own: true,
    existingAvatar: '', avatarData: null, processing: false, processingSeq: 0, sending: false,
  },
  characterDelete: { open: false, id: null, ownerId: null, ownerName: '', own: true, sending: false },
  // Post editing/deletion: separate dialogs with request-scoped state. All
  // ownership/moderation checks are repeated here as UI convenience only;
  // the edit_post/delete_post RPCs remain authoritative.
  postEdit: { open: false, id: null, locationId: null, isReply: false, original: '', draft: '', sending: false },
  postDelete: {
    open: false, id: null, locationId: null, isReply: false, isOwn: true,
    authorName: '', snippet: '', replyCount: 0, sending: false,
  },
  ui: {
    expiring: false,
    catalogOpen: false,
    renderedFeedLocation: null,
    scrollCatalogToActive: false,
  },
};

const dom = {};
let pollTimer = null;
let notificationsTimer = null;
// Optimistic read receipts outlive the RPC until a fresh server list confirms
// them; this prevents an older in-flight poll from flashing already-read rows
// back to unread while the POST is settling.
const optimisticNotificationReads = new Map();
let optimisticAllNotificationsReadAt = null;
let deferredInstallPrompt = null;
let catalogMq = null;
let toastTimer = null;
let highlightTimer = null;
let highlightedNode = null;
// Monotonic request tokens make late edit/delete responses harmless after a
// dialog was closed, reopened for another post or reset by navigation/logout.
let postEditSeq = 0;
let postDeleteSeq = 0;
// Monotonic token for the async membership gate: a stale check (e.g. a quick
// logout/login) can never paint the workspace after a newer attempt started.
let accessGateSeq = 0;
// Own-avatar work is request-scoped: logout, profile navigation or a newer
// pick supersedes an older canvas/RPC operation so it can never repaint stale UI.
let avatarWorkSeq = 0;
// Rows this session successfully deleted never come back from a stale poll
// that was already in flight when delete_post committed.
const deletedPostTombstones = new Set();

/* Catalog geography: one stable section per world region (seed + free text). */
/* <catalog-places> */
const PLACE_GROUPS = Object.freeze([
  { key: 'illior', title: 'Иллиор', stems: ['иллиор', 'illior'] },
  { key: 'west', title: 'Запад', stems: ['запад', 'west'] },
  { key: 'east', title: 'Восток', stems: ['восток', 'восточ', 'east'] },
  { key: 'north', title: 'Север', stems: ['север', 'north'] },
  { key: 'south', title: 'Юг', stems: ['южн', 'south'], pattern: /(^|[^а-яё])юг(?:а|у|ом|е)?(?=$|[^а-яё])/ },
  { key: 'wasteland', title: 'Пустоши', stems: ['пустош', 'wasteland'] },
  { key: 'soaring', title: 'Парящие острова', stems: ['парящ', 'soaring'] },
  { key: 'outside', title: 'Вне миров', stems: ['вне миров', 'вне мир', 'внемир', 'outside'] },
]);
const OTHER_PLACE_GROUP = Object.freeze({ key: 'other', title: 'Другие места', stems: [] });
const CATALOG_PLACES = Object.freeze([...PLACE_GROUPS, OTHER_PLACE_GROUP]);

/** Resolve any stored/free-form region text to one of the nine catalog places. */
function placeGroupForRegion(rawRegion) {
  const text = String(rawRegion ?? '').toLocaleLowerCase('ru-RU').trim();
  if (text) {
    for (const group of PLACE_GROUPS) {
      if (group.stems.some((stem) => text.includes(stem))) return group;
      if (group.pattern && group.pattern.test(text)) return group;
    }
  }
  return OTHER_PLACE_GROUP;
}
/* </catalog-places> */

const AVATAR_WIDTH = 256;
const AVATAR_HEIGHT = 376;
const AVATAR_WEBP_QUALITY = 0.82;
const MAX_AVATAR_FILE_BYTES = 15 * 1024 * 1024;
const MAX_AVATAR_SOURCE_SIDE = 12000;
const MAX_AVATAR_DATA_LENGTH = 500000;
const PROFILE_AVATAR_SIZE = 384;
const PROFILE_AVATAR_WEBP_QUALITY = 0.8;
const PROFILE_AVATAR_MAX_DATA_LENGTH = 300000;
const PROFILE_AVATAR_FILE_TYPES = Object.freeze(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const PROFILE_AVATAR_FAILED = 'Не удалось сохранить аватар. Выберите другое изображение.';
const COVER_WIDTH = 1200;
const COVER_HEIGHT = 750;
const COVER_WEBP_QUALITY = 0.78;
const MAX_COVER_FILE_BYTES = 15 * 1024 * 1024;
const MAX_COVER_SOURCE_SIDE = 12000;
const MAX_COVER_DATA_LENGTH = 500000;
const COVER_DATA_PREFIX = 'data:image/webp;base64,';
const DISPLAY_NAME_MAX = 80;
const USERNAME_MAX = 64;
const CHARACTER_NAME_MAX = 120;
const CHARACTER_RACE_MAX = 80;
const CHARACTER_AGE_MAX = 40;

function createProfileState(overrides = {}) {
  return {
    active: false,
    status: 'idle',
    handle: null,
    requestId: 0,
    id: null,
    displayName: '',
    username: null,
    createdAt: null,
    role: 'member',
    avatarUrl: null,
    characters: [],
    error: null,
    ...overrides,
  };
}

function createDirectoryState(overrides = {}) {
  return {
    active: false,
    status: 'idle',
    requestId: 0,
    items: [],
    loaded: false,
    loading: false,
    error: null,
    moderated: [],
    moderatedLoaded: false,
    moderatedLoading: false,
    moderatedError: null,
    filter: 'active',
    ...overrides,
  };
}

function createAccessState(overrides = {}) {
  return {
    status: 'idle',
    reason: null,
    membership: null,
    error: null,
    loading: false,
    returning: false,
    ...overrides,
  };
}

function createWelcomeState(overrides = {}) {
  return { active: false, ...overrides };
}

function createNotificationsState(overrides = {}) {
  return {
    items: [],
    loaded: false,
    loading: false,
    error: null,
    requestSeq: 0,
    ...overrides,
  };
}

function createZoneDetailState(overrides = {}) {
  return {
    routeRef: null,
    zoneId: null,
    status: 'idle', // idle | waiting | loading | ready | notfound | error
    requestId: 0,
    posts: [],
    error: null,
    ...overrides,
  };
}

function createZoneComposerState(overrides = {}) {
  return {
    zoneId: null,
    mode: 'root', // root | reply
    replyToId: null,
    root: { text: '', guid: null },
    reply: { text: '', guid: null },
    sending: false,
    error: null,
    ...overrides,
  };
}

function createZoneAdminState(overrides = {}) {
  return {
    dialogOpen: false,
    draft: { category: 'episode', title: '', description: '', guid: null },
    sending: false,
    error: null,
    fieldErrors: { category: null, title: null, description: null },
    stateBusyZoneId: null,
    stateError: null,
    highlightId: null,
    ...overrides,
  };
}

function createZonesState(overrides = {}) {
  return {
    items: [],
    loaded: false,
    loading: false,
    error: null,
    filter: 'all',
    active: false,
    mode: null, // directory | zone
    detail: createZoneDetailState(),
    composer: createZoneComposerState(),
    admin: createZoneAdminState(),
    ...overrides,
  };
}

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
    userRole: $('user-chip-role'),
    userAvatar: $('user-avatar'),
    userChip: $('user-chip'),
    notifBadge: $('notif-badge'),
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
    createCoverInput: $('create-cover-input'),
    createCoverPhoto: $('create-cover-photo'),
    createCoverRemove: $('create-cover-remove'),
    createCoverError: $('create-cover-error'),
    createCoverPreview: $('create-cover-preview'),
    createCoverPreviewImg: $('create-cover-preview-img'),
    createCoverPlaceholder: $('create-cover-placeholder'),
    createCoverLoading: $('create-cover-loading'),
    createClose: $('create-close'),
    createCancel: $('create-cancel'),
    createSubmit: $('create-submit'),
    profileView: $('profile-view'),
    profileAvatarInput: $('profile-avatar-input'),
    membersView: $('members-view'),
    welcomeView: $('welcome-view'),
    zonesView: $('zones-view'),
    zonesCount: $('zones-count'),
    moderationView: $('moderation-view'),
    moderationCard: $('moderation-card'),
    moderationBrandCopy: $('moderation-brand-copy'),
    moderationContent: $('moderation-content'),
    moderationLogoutBtn: null,
    moderationReturnBtn: null,
    moderationError: null,
    memberModerationDialog: $('member-moderation-dialog'),
    memberModerationForm: $('member-moderation-form'),
    memberModerationEyebrow: $('member-moderation-eyebrow'),
    memberModerationTitle: $('member-moderation-title'),
    memberModerationAvatar: $('member-moderation-avatar'),
    memberModerationName: $('member-moderation-name'),
    memberModerationUsername: $('member-moderation-username'),
    memberModerationIntro: $('member-moderation-intro'),
    memberModerationWarning: $('member-moderation-warning'),
    memberModerationError: $('member-moderation-error'),
    memberModerationReason: $('member-moderation-reason'),
    memberModerationReasonLabel: $('member-moderation-reason-label'),
    memberModerationReasonHint: $('member-moderation-reason-hint'),
    memberModerationReasonCount: $('member-moderation-reason-count'),
    memberModerationClose: $('member-moderation-close'),
    memberModerationCancel: $('member-moderation-cancel'),
    memberModerationConfirm: $('member-moderation-confirm'),
    profileDialog: $('profile-dialog'),
    profileForm: $('profile-form'),
    profileFormError: $('profile-form-error'),
    profileDisplayName: $('profile-display-name'),
    profileDisplayNameError: $('profile-display-name-error'),
    profileDisplayNameCount: $('profile-display-name-count'),
    profileUsernameInput: $('profile-username-input'),
    profileUsernameError: $('profile-username-error'),
    profileUsernameCount: $('profile-username-count'),
    profileDialogClose: $('profile-dialog-close'),
    profileCancel: $('profile-cancel'),
    profileSave: $('profile-save'),
    characterDialog: $('character-dialog'),
    characterForm: $('character-form'),
    characterFormError: $('character-form-error'),
    characterDialogTitle: $('character-dialog-title'),
    characterDialogIntro: $('character-dialog-intro'),
    characterDialogClose: $('character-dialog-close'),
    characterCancel: $('character-cancel'),
    characterSave: $('character-save'),
    characterName: $('character-name'),
    characterNameError: $('character-name-error'),
    characterNameCount: $('character-name-count'),
    characterRace: $('character-race'),
    characterRaceError: $('character-race-error'),
    characterRaceCount: $('character-race-count'),
    characterAge: $('character-age'),
    characterAgeError: $('character-age-error'),
    characterAgeCount: $('character-age-count'),
    characterPhoto: $('character-photo'),
    characterPhotoHint: $('character-photo-hint'),
    characterPhotoError: $('character-photo-error'),
    characterPreview: $('character-preview'),
    characterPreviewImg: $('character-preview-img'),
    characterPreviewPlaceholder: $('character-preview-placeholder'),
    characterPreviewLabel: $('character-preview-label'),
    characterPreviewLoading: $('character-preview-loading'),
    characterDeleteDialog: $('character-delete-dialog'),
    characterDeleteText: $('character-delete-text'),
    characterDeleteError: $('character-delete-error'),
    characterDeleteClose: $('character-delete-close'),
    characterDeleteCancel: $('character-delete-cancel'),
    characterDeleteConfirm: $('character-delete-confirm'),
    postEditDialog: $('post-edit-dialog'),
    postEditForm: $('post-edit-form'),
    postEditFormError: $('post-edit-form-error'),
    postEditEyebrow: $('post-edit-eyebrow'),
    postEditTitle: $('post-edit-title'),
    postEditIntro: $('post-edit-intro'),
    postEditLabel: $('post-edit-label'),
    postEditInput: $('post-edit-input'),
    postEditCount: $('post-edit-count'),
    postEditError: $('post-edit-error'),
    postEditClose: $('post-edit-close'),
    postEditCancel: $('post-edit-cancel'),
    postEditSave: $('post-edit-save'),
    postDeleteDialog: $('post-delete-dialog'),
    postDeleteEyebrow: $('post-delete-eyebrow'),
    postDeleteTitle: $('post-delete-title'),
    postDeleteAuthor: $('post-delete-author'),
    postDeleteSnippet: $('post-delete-snippet'),
    postDeleteText: $('post-delete-text'),
    postDeleteError: $('post-delete-error'),
    postDeleteClose: $('post-delete-close'),
    postDeleteCancel: $('post-delete-cancel'),
    postDeleteConfirm: $('post-delete-confirm'),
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
    dom.moderationView.addEventListener('click', onModerationViewClick);
    dom.installBtn.addEventListener('click', onInstallClick);

  // Create dialog
  dom.createForm.addEventListener('submit', onCreateSubmit);
  dom.createForm.addEventListener('input', onCreateInput);
  dom.createCoverInput.addEventListener('change', onCoverPhotoChange);
  dom.createCoverRemove.addEventListener('click', onCoverRemoveClick);
  dom.createClose.addEventListener('click', closeCreateDialog);
  dom.createCancel.addEventListener('click', closeCreateDialog);
  dom.createDialog.addEventListener('cancel', (event) => {
    if (state.create.sending) event.preventDefault();
  });
  dom.createDialog.addEventListener('close', () => {
    state.create.open = false;
    // Any in-flight cover conversion belongs to the closed dialog instance.
    state.create.processingSeq = (state.create.processingSeq || 0) + 1;
    state.create.processing = false;
    syncCreateCoverPreview();
  });
  dom.createDialog.addEventListener('click', (event) => {
    if (event.target === dom.createDialog && !state.create.sending) closeCreateDialog();
  });

  // Public profile, own profile editor and character cards
  dom.userChip.addEventListener('click', onUserChipClick);
    dom.profileView.addEventListener('click', onProfileClick);
    dom.membersView.addEventListener('click', onMembersClick);
    dom.membersView.addEventListener('keydown', onMembersKeydown);
    dom.zonesView?.addEventListener('click', onZonesClick);
    dom.zonesView?.addEventListener('input', onZoneComposerInput);
    dom.zonesView?.addEventListener('submit', onZoneComposerSubmit);
    dom.zonesView?.addEventListener('keydown', onZoneComposerKeydown);
    const zoneAdminDialog = document.getElementById('zone-admin-dialog');
    document.getElementById('zone-admin-close')?.addEventListener('click', () => closeZoneAdminDialog());
    document.getElementById('zone-admin-cancel')?.addEventListener('click', () => closeZoneAdminDialog());
    document.getElementById('zone-admin-form')?.addEventListener('submit', onZoneAdminFormSubmit);
    document.getElementById('zone-admin-form')?.addEventListener('input', onZoneAdminFormInput);
    zoneAdminDialog?.addEventListener('cancel', (event) => {
      if (state.zones?.admin?.sending) event.preventDefault();
    });
    zoneAdminDialog?.addEventListener('close', () => {
      const admin = state.zones?.admin;
      if (!admin) return;
      if (!admin.sending) resetZoneAdminDraft();
      admin.dialogOpen = false;
      admin.stateError = null;
    });
  dom.welcomeView?.addEventListener('click', (event) => {
    if (event.target.closest('#welcome-notifications')) state.pendingNotificationsScroll = true;
  });
  dom.profileForm.addEventListener('submit', onProfileSubmit);
  dom.profileForm.addEventListener('input', onProfileFormInput);
  dom.profileAvatarInput?.addEventListener('change', onProfileAvatarChange);
  dom.profileDialogClose.addEventListener('click', closeProfileDialog);
  dom.profileCancel.addEventListener('click', closeProfileDialog);
  dom.profileDialog.addEventListener('cancel', (event) => {
    if (state.profileDialog.sending) event.preventDefault();
  });
  dom.profileDialog.addEventListener('close', () => {
    state.profileDialog.open = false;
  });
  dom.profileDialog.addEventListener('click', (event) => {
    if (event.target === dom.profileDialog && !state.profileDialog.sending) closeProfileDialog();
  });

  dom.characterForm.addEventListener('submit', onCharacterSubmit);
  dom.characterForm.addEventListener('input', onCharacterInput);
  dom.characterPhoto.addEventListener('change', onCharacterPhotoChange);
  dom.characterDialogClose.addEventListener('click', closeCharacterDialog);
  dom.characterCancel.addEventListener('click', closeCharacterDialog);
  dom.characterDialog.addEventListener('cancel', (event) => {
    if (state.characterDialog.sending) event.preventDefault();
  });
  dom.characterDialog.addEventListener('close', () => {
    state.characterDialog.open = false;
  });
  dom.characterDialog.addEventListener('click', (event) => {
    if (event.target === dom.characterDialog && !state.characterDialog.sending) closeCharacterDialog();
  });
  dom.characterDeleteConfirm.addEventListener('click', onCharacterDeleteConfirm);
  dom.characterDeleteClose.addEventListener('click', closeCharacterDeleteDialog);
  dom.characterDeleteCancel.addEventListener('click', closeCharacterDeleteDialog);
  dom.characterDeleteDialog.addEventListener('cancel', (event) => {
    if (state.characterDelete.sending) event.preventDefault();
  });
  dom.characterDeleteDialog.addEventListener('close', () => {
    state.characterDelete.open = false;
  });
  dom.characterDeleteDialog.addEventListener('click', (event) => {
    if (event.target === dom.characterDeleteDialog && !state.characterDelete.sending) closeCharacterDeleteDialog();
  });

  // Post edit dialog (author only)
  dom.postEditForm.addEventListener('submit', onPostEditSubmit);
  dom.postEditInput.addEventListener('input', onPostEditInput);
  dom.postEditInput.addEventListener('blur', onPostEditBlur);
  dom.postEditClose.addEventListener('click', () => closePostEditDialog());
  dom.postEditCancel.addEventListener('click', () => closePostEditDialog());
  dom.postEditDialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    if (!state.postEdit.sending) closePostEditDialog();
  });
  dom.postEditDialog.addEventListener('close', () => {
    // Native close paths (e.g. browser dismiss) still reset our state.
    if (state.postEdit.open && !state.postEdit.sending) resetPostEditDialog({ restoreFocus: false });
  });
  dom.postEditDialog.addEventListener('click', (event) => {
    if (event.target === dom.postEditDialog && !state.postEdit.sending) closePostEditDialog();
  });

  // Post delete confirmation (own post or confirmed moderator/admin)
  dom.postDeleteConfirm.addEventListener('click', onPostDeleteConfirm);
  dom.postDeleteClose.addEventListener('click', () => closePostDeleteDialog());
  dom.postDeleteCancel.addEventListener('click', () => closePostDeleteDialog());
  dom.postDeleteDialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    if (!state.postDelete.sending) closePostDeleteDialog();
  });
  dom.postDeleteDialog.addEventListener('close', () => {
    if (state.postDelete.open && !state.postDelete.sending) resetPostDeleteDialog({ restoreFocus: false });
  });
    dom.postDeleteDialog.addEventListener('click', (event) => {
      if (event.target === dom.postDeleteDialog && !state.postDelete.sending) closePostDeleteDialog();
    });
    // Admin member moderation dialog: Escape/backdrop only dismiss without sending.
    dom.memberModerationForm.addEventListener('submit', onModerationSubmit);
    dom.memberModerationReason.addEventListener('input', onModerationReasonInput);
    dom.memberModerationClose.addEventListener('click', () => closeMemberModerationDialog());
    dom.memberModerationCancel.addEventListener('click', () => closeMemberModerationDialog());
    dom.memberModerationDialog.addEventListener('cancel', (event) => {
      if (state.moderation.sending) { event.preventDefault(); return; }
      closeMemberModerationDialog();
    });
    dom.memberModerationDialog.addEventListener('click', (event) => {
      if (event.target === dom.memberModerationDialog && !state.moderation.sending) closeMemberModerationDialog();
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

/* Public encyclopaedia / rules of the project. They live on the same GitHub
   Pages site as this PWA, but need absolute URLs because the Android build is
   served from a local WebView origin. Paths are percent-encoded for safety. */
const SITE_MATERIALS_ORIGIN = 'https://yuki-akage.github.io/lore-wiki-therescue';
const SITE_MATERIALS_PATHS = Object.freeze({
  bestiary: '/%D0%91%D0%B5%D1%81%D1%82%D0%B8%D0%B0%D1%80%D0%B8%D0%B9/',
  characters: '/%D0%9F%D0%B5%D1%80%D1%81%D0%BE%D0%BD%D0%B0%D0%B6%D0%B8',
  rules: '/%D0%9F%D1%80%D0%B0%D0%B2%D0%B8%D0%BB%D0%B0',
  story: '/%D0%A1%D1%8E%D0%B6%D0%B5%D1%82',
  registration: '/%D0%A0%D0%B5%D0%B3%D0%B8%D1%81%D1%82%D1%80%D0%B0%D1%86%D0%B8%D1%8F',
});

function setupMaterialsMenu() {
  for (const link of document.querySelectorAll('.guide-link[data-guide]')) {
    const path = SITE_MATERIALS_PATHS[link.dataset.guide];
    if (path) link.href = `${SITE_MATERIALS_ORIGIN}${path}`;
  }
}

async function init() {
  cacheStaticDom();
  buildLocationView();
  bindStaticEvents();
  setupMaterialsMenu();

  catalogMq = window.matchMedia('(max-width: 980px)');
  if (typeof catalogMq.addEventListener === 'function') catalogMq.addEventListener('change', syncCatalogMode);

  configureAuthUi();
  configureVkUi();
  updateAuthCopy();
  syncCatalogMode();
  if (EMBEDDED_MODE) {
    document.documentElement.dataset.embedded = 'app';
    dom.embeddedBar.hidden = false;
    // Атлас — отдельный документ: передаём ему режим приложения для возврата.
    const atlasLink = document.getElementById('open-atlas-btn');
    if (atlasLink) atlasLink.setAttribute('href', './map/index.html?embedded=app');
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
  const entered = restored ? await enterApp(restored) : false;
  if (!restored) {
    showAuthScreen();
    if (redirectOutcome.handled && redirectOutcome.status === 'error') {
      showAuthNotice(authRedirectNotice(redirectOutcome.reason), 'warning');
    }
  }
  if (entered && restored && redirectOutcome.handled && redirectOutcome.status === 'signed_in') {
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
  if (dom.moderationView) dom.moderationView.hidden = true;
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
      await enterApp(user);
      return;
    }
    const result = await auth.signUp({ email: data.email, password: data.password, displayName: data.name });
    if (!result.requiresEmailConfirmation && result.user) {
      dom.authPassword.value = '';
      setAuthBusy(false);
      await enterApp(result.user);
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

function stopNotificationsPolling() {
  if (notificationsTimer !== null) {
    window.clearInterval(notificationsTimer);
    notificationsTimer = null;
  }
}

function startNotificationsPolling() {
  stopNotificationsPolling();
  notificationsTimer = window.setInterval(() => {
    if (!state.user || document.visibilityState !== 'visible' || state.notifications.loading) return;
    void loadNotifications();
  }, NOTIFICATIONS_POLL_MS);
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
  if (document.visibilityState !== 'visible' || !state.user) return;
  if (!state.notifications.loading) void loadNotifications();
  if (!state.selectedId) return;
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
  stopNotificationsPolling();
  optimisticNotificationReads.clear();
  optimisticAllNotificationsReadAt = null;
  state.user = null;
  avatarWorkSeq += 1;
  state.avatar = { busy: false };
  state.access = createAccessState();
  state.moderation = { open: false, mode: null, memberId: null, memberName: '', username: null, sending: false };
  state.selectedId = null;
  state.locations = { items: [], loaded: false, loading: false, error: null, search: '' };
  state.zones = createZonesState();
  state.feeds = new Map();
  state.composers = new Map();
  state.reply = { activePostId: null, drafts: new Map() };
  state.profile = createProfileState();
  state.directory = createDirectoryState();
  state.welcome = createWelcomeState();
  state.notifications = createNotificationsState();
  state.pendingPostJump = null;
  state.pendingNotificationsScroll = false;
  state.myProfile = null;
  state.myProfileSeq = 0;
  state.profileDialog = { open: false, sending: false };
  if (state.characterDialog) state.characterDialog.processingSeq = (state.characterDialog.processingSeq || 0) + 1;
  state.characterDialog = {
    open: false, mode: 'create', id: null, ownerId: null, ownerName: '', own: true,
    existingAvatar: '', avatarData: null, processing: false, processingSeq: 0, sending: false,
  };
  state.characterDelete = { open: false, id: null, ownerId: null, ownerName: '', own: true, sending: false };
  state.postEdit = { open: false, id: null, locationId: null, isReply: false, original: '', draft: '', sending: false };
  state.postDelete = {
    open: false, id: null, locationId: null, isReply: false, isOwn: true,
    authorName: '', snippet: '', replyCount: 0, sending: false,
  };
  postEditSeq += 1;
  postDeleteSeq += 1;
  deletedPostTombstones.clear();
  for (const dialog of [dom.profileDialog, dom.characterDialog, dom.characterDeleteDialog, dom.postEditDialog, dom.postDeleteDialog, dom.memberModerationDialog]) {
    if (dialog && dialog.open) { try { dialog.close(); } catch { /* ignore */ } }
  }
  const zoneAdminDialog = document.getElementById('zone-admin-dialog');
  if (zoneAdminDialog && zoneAdminDialog.open) { try { zoneAdminDialog.close(); } catch { /* ignore */ } }
  if (dom.profileView) {
    clear(dom.profileView);
    dom.profileView.hidden = true;
  }
  if (dom.membersView) {
    clear(dom.membersView);
    dom.membersView.hidden = true;
  }
  if (dom.welcomeView) {
    clear(dom.welcomeView);
    dom.welcomeView.hidden = true;
  }
  if (dom.zonesView) {
    clear(dom.zonesView);
    dom.zonesView.hidden = true;
  }
  if (dom.zonesCount) dom.zonesCount.textContent = '0';
  state.ui.renderedFeedLocation = null;
  state.ui.catalogOpen = false;
  state.ui.scrollCatalogToActive = false;
  state.create.open = false;
  state.create.sending = false;
  state.create.processing = false;
  state.create.processingSeq = (state.create.processingSeq || 0) + 1;
  state.create.coverData = null;
  if (clearDrafts) {
    drafts.clearAll();
    zoneDrafts.clearAll();
  }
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
  syncAdminUi();
  syncCatalogMode();
  syncMainState();
}

const ACCESS_CHECK_FAILED_NOTICE = 'Не удалось проверить доступ к платформе. Попробуйте войти снова.';
const MODERATION_COPY = Object.freeze({
  left: {
    kicker: 'Доступ приостановлен',
    brandTitle: 'Ваша история ещё не окончена.',
    brandLead: 'Профиль и персонажи сохранены. Вы можете вернуться, когда будете готовы.',
    icon: 'door',
    eyebrow: 'Доступ приостановлен',
    title: 'Участие в проекте приостановлено',
    documentTitle: 'Участие приостановлено — The Rescue',
  },
  blocked: {
    kicker: 'Чёрный список',
    brandTitle: 'Вход закрыт.',
    brandLead: 'Доступ к сообществу ограничен навсегда.',
    icon: 'ban',
    eyebrow: 'Чёрный список',
    title: 'Доступ к платформе закрыт',
    documentTitle: 'Доступ закрыт — The Rescue',
  },
  pending: {
    kicker: 'Доступ ограничен',
    brandTitle: 'Требуется проверка.',
    brandLead: 'Доступ к сообществу откроется после подтверждения профиля.',
    icon: 'alert',
    eyebrow: 'Ожидает подтверждения',
    title: 'Доступ к платформе пока недоступен',
    documentTitle: 'Доступ ограничен — The Rescue',
  },
  unknown: {
    kicker: 'Доступ ограничен',
    brandTitle: 'Требуется проверка.',
    brandLead: 'Войти в сообщество сейчас нельзя.',
    icon: 'alert',
    eyebrow: 'Доступ ограничен',
    title: 'Доступ к платформе пока недоступен',
    documentTitle: 'Доступ ограничен — The Rescue',
  },
});

/**
 * The single entry into the workspace. Every path (cold restore, password
 * sign-in, immediate signup session, auth redirect and self-return) awaits the
 * server-side membership check first. Nothing from the active UI is painted
 * or loaded for a non-active member; RPC failures fail closed to auth.
 * Resolves true only when the normal workspace was entered.
 */
async function enterApp(user) {
  if (!user) { showAuthScreen(); return false; }
  const seq = ++accessGateSeq;
  resetWorkspace({ clearDrafts: false });
  state.access = createAccessState({ status: 'checking', loading: true });
  let membership = null;
  try {
    membership = await api.getMyMembership();
  } catch (error) {
    membership = null;
  }
  if (seq !== accessGateSeq) return false;
  if (!membership) {
    // Fail closed. The signed-in user never sees locations, profile,
    // notifications or any cached active workspace when the gate is unknown.
    accessGateSeq += 1;
    let pending = null;
    try { pending = auth.signOut(); } catch { pending = null; }
    resetWorkspace({ clearDrafts: true });
    try { history.replaceState(null, '', `${location.pathname}${location.search}`); } catch { /* ignore */ }
    setAuthMode('signin', { preserveEmail: false });
    showAuthNotice(ACCESS_CHECK_FAILED_NOTICE, 'warning');
    showAuthScreen();
    if (pending) { try { await pending; } catch { /* local session already cleared */ } }
    return false;
  }
  if (membership.status !== 'active') {
    state.user = user;
    showModerationScreen(membership);
    return false;
  }
  state.access = createAccessState({ status: 'active', membership, loading: false });
  state.user = user;
  dom.boot.hidden = true;
  dom.authView.hidden = true;
  dom.moderationView.hidden = true;
  dom.appView.hidden = false;
  dom.userName.textContent = user.displayName;
  dom.userAvatar.dataset.tone = String(toneFor(user.id || user.displayName));
  state.user.avatarUrl = renderAvatar(dom.userAvatar, user.displayName, user.avatarUrl);
  updateUserChip();
  dom.installBtn.hidden = EMBEDDED_MODE || !deferredInstallPrompt;
  document.title = 'The Rescue — локации';
  syncCatalogMode();
  // A deep link to a public profile must not leave the feed polling in the
  // background: the profile route owns the main column until the user leaves.
  const route = parseHashRoute(location.hash);
  if (route.view === 'home') {
    // Cold entry / password login without a deep link always greets the member.
    replaceHashSilently('#/welcome');
    openWelcome();
  } else if (route.view === 'profile') openProfile(route.handle);
  else if (route.view === 'members') openMembersDirectory();
  else if (route.view === 'welcome') openWelcome();
  else if (route.view === 'zones') openZonesDirectory();
  else if (route.view === 'zone') openZoneDetail(route.zoneId);
  else startPolling();
  loadInitialLocations();
  loadInitialZones();
  loadMyProfile();
  void loadNotifications();
  startNotificationsPolling();
  return true;
}

/* ========================================================================== */
/* Membership gate: excluded-account screen (left / blocked / pending)       */
/* ========================================================================== */

function moderationReasonBlock(reason) {
  if (!reason) return null;
  return el('div', { class: 'moderation-reason', role: 'note', 'aria-label': 'Комментарий администрации' },
    el('p', { class: 'moderation-reason__label' }, icon('quill'), el('span', null, 'Комментарий администрации')),
    el('p', { class: 'moderation-reason__text' }, reason),
  );
}

function renderModerationBrand(copy) {
  if (!dom.moderationBrandCopy) return;
  clear(dom.moderationBrandCopy);
  dom.moderationBrandCopy.appendChild(el('p', { class: 'auth-brand__kicker moderation-brand__kicker' }, copy.kicker));
  dom.moderationBrandCopy.appendChild(el('p', { class: 'auth-brand__title moderation-brand__title' }, copy.brandTitle));
  dom.moderationBrandCopy.appendChild(el('p', { class: 'auth-brand__lead moderation-brand__lead' }, copy.brandLead));
}

function moderationHeading(copy, variant) {
  return [
    el('div', { class: `moderation-emblem moderation-emblem--${variant}`, 'aria-hidden': 'true' }, icon(copy.icon)),
    el('p', { class: 'eyebrow moderation-eyebrow' }, copy.eyebrow),
    el('h1', { class: 'auth-card__title moderation-title', id: 'moderation-title', tabindex: '-1' }, copy.title),
  ];
}

function moderationLogoutButton(variant) {
  return el('button', {
    type: 'button',
    class: `btn ${variant === 'blocked' ? 'btn-primary' : 'btn-outline'} btn-lg btn-block moderation-logout`,
    id: 'moderation-logout-btn',
    'data-action': 'moderation-logout',
  }, icon('logout'), el('span', { 'data-btn-label': '' }, 'Выйти из аккаунта'));
}

/** Build the status-specific excluded screen. Only own membership data is shown. */
function renderModerationScreen() {
  const content = dom.moderationContent;
  if (!content) return;
  const access = state.access;
  const status = ['left', 'blocked', 'pending'].includes(access.status) ? access.status : 'unknown';
  const copy = MODERATION_COPY[status];
  const membership = access.membership || {};
  dom.moderationView.dataset.access = status;
  dom.moderationView.className = `auth moderation-view moderation-view--${status}`;
  renderModerationBrand(copy);
  clear(content);
  dom.moderationReturnBtn = null;
  dom.moderationError = null;
  dom.moderationLogoutBtn = null;
  for (const part of moderationHeading(copy, status)) content.appendChild(part);
  const actions = el('div', { class: 'moderation-actions' });

  if (status === 'left') {
    content.appendChild(el('p', { class: 'auth-card__sub moderation-lead' },
      'Ваш профиль снят с платформы и скрыт из каталога участников. Персонажи и публикации сохранены — они снова появятся, когда вы вернётесь.'));
    content.appendChild(el('p', { class: 'moderation-text' },
      'Доступ к локациям и общению приостановлен. Вы можете вернуться на платформу самостоятельно — профиль не удалён.'));
    content.appendChild(moderationReasonBlock(membership.reason));
    const error = el('div', { class: 'form-error moderation-error', id: 'moderation-error', role: 'alert', tabindex: '-1' }, access.error || '');
    error.hidden = !access.error;
    dom.moderationError = error;
    content.appendChild(error);
    const returning = Boolean(access.returning);
    if (membership.canReturn === true) {
      const returnButton = el('button', {
        type: 'button',
        class: 'btn btn-primary btn-lg btn-block moderation-return',
        id: 'return-to-platform-btn',
        'data-action': 'return-from-left',
      }, el('span', { class: 'spinner spinner--btn', 'aria-hidden': 'true' }), icon('door'), el('span', { 'data-btn-label': '' }, 'Вернуться на платформу'));
      if (returning) setBusy(returnButton, true, 'Возвращаем доступ…', 'Вернуться на платформу');
      dom.moderationReturnBtn = returnButton;
      actions.appendChild(returnButton);
    }
    const logout = moderationLogoutButton(status);
    if (returning) logout.disabled = true;
    dom.moderationLogoutBtn = logout;
    actions.appendChild(logout);
    content.appendChild(actions);
    content.appendChild(el('p', { class: 'moderation-footnote' },
      'Если возвращение не сработает, попробуйте войти снова или обратитесь к администрации.'));
    return;
  }

  if (status === 'blocked') {
    content.appendChild(el('p', { class: 'auth-card__sub moderation-lead' },
      'Ваш аккаунт заблокирован и внесён в чёрный список за нарушение правил сообщества. Доступ к платформе закрыт навсегда: вернуться или восстановить профиль нельзя.'));
    content.appendChild(moderationReasonBlock(membership.reason));
    const logout = moderationLogoutButton(status);
    dom.moderationLogoutBtn = logout;
    actions.appendChild(logout);
    content.appendChild(actions);
    content.appendChild(el('p', { class: 'moderation-note moderation-note--firm' },
      icon('ban'), el('span', null, 'Если вы считаете блокировку ошибкой, свяжитесь с администрацией вне платформы.')));
    return;
  }

  // pending / unknown: a neutral, closed screen with no way back through the UI.
  content.appendChild(el('p', { class: 'auth-card__sub moderation-lead' },
    status === 'pending'
      ? 'Ваш профиль ещё не активирован или ожидает подтверждения администрацией. Доступ к сообществу сейчас закрыт.'
      : 'Не удалось определить статус вашего профиля. Доступ к сообществу сейчас закрыт.'));
  content.appendChild(moderationReasonBlock(membership.reason));
  const logout = moderationLogoutButton(status);
  dom.moderationLogoutBtn = logout;
  actions.appendChild(logout);
  content.appendChild(actions);
  content.appendChild(el('p', { class: 'moderation-note' },
    icon('alert'), el('span', null, 'Если вы считаете это ошибкой, обратитесь к администрации сообщества.')));
}

function showModerationScreen(membership) {
  const rawStatus = membership && typeof membership.status === 'string' ? membership.status : '';
  const status = ['left', 'blocked', 'pending'].includes(rawStatus) ? rawStatus : 'unknown';
  state.access = createAccessState({
    status,
    reason: membership?.reason || null,
    membership,
    error: null,
    loading: false,
    returning: false,
  });
  dom.boot.hidden = true;
  dom.authView.hidden = true;
  dom.appView.hidden = true;
  dom.moderationView.hidden = false;
  renderModerationScreen();
  document.title = MODERATION_COPY[status].documentTitle;
  try { dom.moderationContent.querySelector('#moderation-title')?.focus({ preventScroll: true }); } catch { /* focus is best-effort */ }
}

function onModerationViewClick(event) {
  const target = event.target && typeof event.target.closest === 'function' ? event.target.closest('[data-action]') : null;
  if (!target || !dom.moderationView.contains(target)) return;
  const action = target.dataset.action;
  if (action === 'return-from-left') { event.preventDefault(); void onReturnToPlatformClick(target); }
  else if (action === 'moderation-logout') { event.preventDefault(); void onModerationLogoutClick(target); }
}

async function onReturnToPlatformClick(button) {
  if (state.access.returning || state.access.status !== 'left' || state.access.membership?.canReturn !== true) return;
  const user = state.user;
  if (!user) return;
  const seq = accessGateSeq;
  state.access.returning = true;
  state.access.error = null;
  setBusy(button, true, 'Возвращаем доступ…', 'Вернуться на платформу');
  if (dom.moderationError) { dom.moderationError.hidden = true; dom.moderationError.textContent = ''; }
  if (dom.moderationLogoutBtn) dom.moderationLogoutBtn.disabled = true;
  try {
    const membership = await api.returnFromLeft();
    if (seq !== accessGateSeq) return;
    if (membership && membership.status === 'active') {
      const entered = await enterApp(user);
      if (entered) showToast('С возвращением! Доступ восстановлен.');
      return;
    }
    if (membership && membership.status !== 'unknown') {
      showModerationScreen(membership);
      return;
    }
    state.access.returning = false;
    state.access.error = 'Не удалось подтвердить восстановление доступа. Попробуйте ещё раз.';
    renderModerationScreen();
    try { dom.moderationError?.focus({ preventScroll: true }); } catch { /* ignore */ }
  } catch (error) {
    if (seq !== accessGateSeq) return;
    if (error && (error.sentinel === 'member_blacklisted' || error.message === 'member_blacklisted')) {
      // The account became blacklisted while this screen was open: never keep
      // offering self-return. Refresh the authoritative state and switch.
      let blocked = null;
      try {
        blocked = await api.getMyMembership();
      } catch (refreshError) {
        if (seq !== accessGateSeq) return;
        if (isSessionError(refreshError)) { await handleSessionExpired(); return; }
      }
      if (seq !== accessGateSeq) return;
      if (blocked && blocked.status !== 'active') showModerationScreen(blocked);
      else showModerationScreen({ ...(state.access.membership || {}), status: 'blocked', canReturn: false });
      return;
    }
    if (isSessionError(error)) { await handleSessionExpired(); return; }
    state.access.returning = false;
    state.access.error = humanizeError(error, 'generic');
    renderModerationScreen();
    try { dom.moderationError?.focus({ preventScroll: true }); } catch { /* ignore */ }
  }
}

async function onModerationLogoutClick(button) {
  if (state.access.returning) return;
  accessGateSeq += 1;
  if (button) setBusy(button, true, 'Выходим…', 'Выйти из аккаунта');
  let pending = null;
  try { pending = auth.signOut(); } catch { pending = null; }
  resetWorkspace({ clearDrafts: true });
  try { history.replaceState(null, '', `${location.pathname}${location.search}`); } catch { /* ignore */ }
  setAuthMode('signin', { preserveEmail: false });
  showAuthNotice('Вы вышли из аккаунта. Черновики на этом устройстве очищены.', 'info');
  showAuthScreen();
  if (pending) await pending.catch(() => {});
}

async function onLogoutClick() {
  if (!state.user) return;
  accessGateSeq += 1;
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
  accessGateSeq += 1;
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
  if (location.hash === '#/welcome') {
    if (!state.welcome.active) handleRouteChange();
  } else {
    location.hash = '#/welcome';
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
  // Zones are independent of public.locations: their directory/detail route
  // must never be redirected to a map location when the location catalog lands.
  if (route.view === 'zones' || route.view === 'zone') return;
  if (route.view === 'home') {
    replaceHashSilently('#/welcome');
    if (!state.welcome.active) openWelcome();
    return;
  }
  if (route.view === 'profile') {
    if (!state.profile.active || state.profile.handle !== route.handle) openProfile(route.handle);
    return;
  }
  if (route.view === 'members') {
    if (!state.directory.active) openMembersDirectory();
    return;
  }
  if (route.view === 'welcome') {
    if (!state.welcome.active) openWelcome();
    return;
  }
  if (state.profile.active) closeProfileView();
  if (state.directory.active) closeDirectoryView();
  if (state.welcome.active) closeWelcomeView();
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
  // Any route change leaves post dialogs behind; a late RPC completion is
  // ignored for dialog/focus/toast purposes by its captured request token.
  closePostDialogsForNavigation();
  const route = parseHashRoute(location.hash);
  if (route.view === 'home') {
    if (location.hash !== '#/welcome') replaceHashSilently('#/welcome');
    if (!state.welcome.active) openWelcome();
    return;
  }
  if (route.view === 'profile') {
    if (!state.profile.active || state.profile.handle !== route.handle) openProfile(route.handle);
    return;
  }
  if (route.view === 'members') {
    if (!state.directory.active) openMembersDirectory();
    return;
  }
  if (route.view === 'welcome') {
    if (!state.welcome.active) openWelcome();
    return;
  }
  if (route.view === 'zones') {
    if (!state.zones.active || state.zones.mode !== 'directory') openZonesDirectory();
    return;
  }
  if (route.view === 'zone') {
    const d = state.zones.detail;
    if (!state.zones.active || state.zones.mode !== 'zone' || !d || d.routeRef !== route.zoneId) openZoneDetail(route.zoneId);
    return;
  }
  if (!state.locations.loaded) {
    // A profile deep link can be shown before the catalog finishes loading;
    // leaving it early returns to the ordinary loading state with no residue.
    if (state.profile.active) {
      closeProfileView();
      syncMainState();
    }
    if (state.directory.active) {
      closeDirectoryView();
      syncMainState();
    }
    if (state.welcome.active) {
      closeWelcomeView();
      syncMainState();
    }
    if (state.zones.active) {
      closeZonesView();
      syncMainState();
    }
    return;
  }
  if (state.profile.active) closeProfileView();
  if (state.directory.active) closeDirectoryView();
  if (state.welcome.active) closeWelcomeView();
  if (state.zones.active) closeZonesView();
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
  if (state.user && state.zones.active) {
    // The game-zone directory/story owns the main column and is independent
    // of the location catalog loading/error/empty/missing states.
    dom.locationView.hidden = true;
    dom.mainLoading.hidden = true;
    dom.mainError.hidden = true;
    dom.mainEmpty.hidden = true;
    dom.mainMissing.hidden = true;
    if (dom.profileView) dom.profileView.hidden = true;
    if (dom.membersView) dom.membersView.hidden = true;
    if (dom.welcomeView) dom.welcomeView.hidden = true;
    if (dom.zonesView) dom.zonesView.hidden = false;
    return;
  }
  if (dom.zonesView) dom.zonesView.hidden = true;
  if (state.user && state.welcome.active) {
    // The greeting page owns the main column: no feed, profile or directory
    // residue is visible behind it.
    dom.locationView.hidden = true;
    dom.mainLoading.hidden = true;
    dom.mainError.hidden = true;
    dom.mainEmpty.hidden = true;
    dom.mainMissing.hidden = true;
    if (dom.profileView) dom.profileView.hidden = true;
    if (dom.membersView) dom.membersView.hidden = true;
    if (dom.welcomeView) dom.welcomeView.hidden = false;
    return;
  }
  if (dom.welcomeView) dom.welcomeView.hidden = true;
  if (state.user && state.profile.active) {
    // The profile owns the main column: location view and every catalog/feed
    // state are hidden, including while the profile itself is loading/failed.
    dom.locationView.hidden = true;
    dom.mainLoading.hidden = true;
    dom.mainError.hidden = true;
    dom.mainEmpty.hidden = true;
    dom.mainMissing.hidden = true;
    if (dom.membersView) dom.membersView.hidden = true;
    if (dom.profileView) dom.profileView.hidden = false;
    return;
  }
  if (state.user && state.directory.active) {
    // The member directory also owns the whole main column: the profile,
    // selected location and every catalog/feed state stay hidden.
    dom.locationView.hidden = true;
    dom.mainLoading.hidden = true;
    dom.mainError.hidden = true;
    dom.mainEmpty.hidden = true;
    dom.mainMissing.hidden = true;
    if (dom.profileView) dom.profileView.hidden = true;
    if (dom.membersView) dom.membersView.hidden = false;
    return;
  }
  if (dom.profileView) dom.profileView.hidden = true;
  if (dom.membersView) dom.membersView.hidden = true;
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

  // Every location (VK archive and community-created alike) belongs to exactly
  // one geographic section; the source badge stays on the individual item.
  const buckets = new Map(CATALOG_PLACES.map((group) => [group.key, { key: group.key, title: group.title, items: [] }]));
  for (const loc of filtered) {
    const place = placeGroupForRegion(loc.region);
    buckets.get(place.key).items.push(loc);
  }
  const nonEmpty = CATALOG_PLACES.map((group) => buckets.get(group.key)).filter((group) => group.items.length > 0);
  const activeLoc = state.selectedId ? getLocation(state.selectedId) : null;
  const activePlaceKey = activeLoc ? placeGroupForRegion(activeLoc.region).key : null;
  const searching = singleLine(search).length > 0;
  let firstNonEmpty = true;
  for (const group of nonEmpty) {
    const headingId = `catalog-group-${group.key}`;
    const isFirst = firstNonEmpty;
    firstNonEmpty = false;
    const open = searching || isFirst || group.key === activePlaceKey;
    const list = el('ul', { class: 'catalog-items', 'aria-labelledby': headingId });
    for (const loc of group.items) list.appendChild(buildLocationItem(loc));
    dom.catalogList.appendChild(el('details', {
      class: 'catalog-group',
      'data-group': `place-${group.key}`,
      open: open ? true : null,
    },
      el('summary', { class: 'catalog-group__head', id: headingId },
        el('span', { class: 'catalog-group__chevron', 'aria-hidden': 'true' }, icon('chevron')),
        el('span', { class: 'catalog-group__title' }, group.title),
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
  // A small editorial thumbnail replaces the generic folder icon for migrated
  // locations that have preserved VK cover art. Lazy loading keeps the long
  // regional catalog light; the fallback icon remains for new text-only places.
  const leadingVisual = loc.coverUrl
    ? el('span', { class: 'location-item__cover', 'aria-hidden': 'true' },
        el('img', { src: loc.coverUrl, alt: '', width: '68', height: '68', loading: 'lazy', decoding: 'async' }))
    : el('span', { class: 'location-item__icon', 'aria-hidden': 'true' }, icon(loc.legacy ? 'archive' : 'pin'));
  const button = el('button', {
    type: 'button',
    class: `location-item${active ? ' is-active' : ''}`,
    'data-location-id': loc.id,
    'data-source': loc.source,
    'data-legacy': loc.legacy ? 'true' : 'false',
    'aria-current': active ? 'true' : null,
  },
    leadingVisual,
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
  closePostDialogsForNavigation();
  if (state.pendingPostJump && state.pendingPostJump.locationId !== String(id)) state.pendingPostJump = null;
  if (state.profile.active) closeProfileView();
  if (state.directory.active) closeDirectoryView();
  if (state.welcome.active) closeWelcomeView();
  if (state.zones.active) closeZonesView();
  if (state.user && pollTimer === null) startPolling();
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
  dom.locCover = el('img', {
    class: 'location-hero__cover', id: 'loc-cover', src: '', alt: '', 'aria-hidden': 'true',
    decoding: 'async', width: '800', height: '500', hidden: true,
  });
  dom.locHero = el('section', { class: 'location-hero', id: 'location-hero', 'aria-labelledby': 'loc-title' },
    dom.locCover,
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
  const hasCover = Boolean(loc.coverUrl);
  dom.locHero.dataset.hasCover = hasCover ? 'true' : 'false';
  if (hasCover) {
    dom.locCover.hidden = false;
    dom.locCover.src = loc.coverUrl;
    dom.locCover.alt = '';
  } else {
    dom.locCover.hidden = true;
    dom.locCover.removeAttribute('src');
  }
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
      // A poll launched before our delete_post committed may still contain the
      // deleted row; successful deletions are tombstoned for this session so
      // neither that stale response nor any later merge can resurrect it.
      const incomingPosts = incoming.filter((post) => !deletedPostTombstones.has(String(post.id)));
      const merged = mergePosts([...feed.posts.values()], incomingPosts);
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
  if (!locationId || state.welcome.active) return;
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
  resolvePendingPostJump({ afterLoad: Boolean(feed.loaded) });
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
  resolvePendingPostJump({ afterLoad: Boolean(feed.loaded) });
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

/**
 * Shared participant-avatar renderer. Only strict, size-bounded WebP data URLs
 * are painted as <img>; missing/untrusted values fall back to the monogram
 * initial, keeping the existing tone/ring classes untouched.
 */
function renderAvatar(node, name, url) {
  if (!node) return null;
  const safe = trustedAvatarData(url);
  clear(node);
  node.classList.toggle('has-photo', Boolean(safe));
  node.dataset.hasAvatar = safe ? 'true' : 'false';
  if (safe) {
    const img = document.createElement('img');
    img.className = 'avatar__img';
    img.src = safe;
    img.alt = '';
    img.setAttribute('aria-hidden', 'true');
    img.draggable = false;
    img.decoding = 'async';
    node.appendChild(img);
  } else {
    node.textContent = initialOf(name || 'Участник');
  }
  return safe;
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
  });
  renderAvatar(avatar, authorName, post.avatarUrl);

  const nameRow = el('div', { class: 'post__name-row' }, el('span', { class: 'post__author' }, authorName));
  if (post.archive) {
    nameRow.appendChild(el('span', { class: 'post__archive' }, icon('archive'), 'Из VK · архив'));
  }

  const meta = el('div', { class: 'post__meta' });
  const formatted = formatTimestamp(post.createdAt);
  meta.appendChild(el('time', { datetime: post.createdAt || null, title: formatted || null }, formatted || 'Дата неизвестна'));
  if (isReply && replyAuthor) {
    const addresseeNames = [];
    for (const targetId of post.replyTargetIds || [post.replyToId]) {
      const target = feed.posts.get(targetId) || (targetId === post.replyToId ? parentPost : null);
      const targetName = target ? target.authorDisplay : (targetId === post.replyToId ? replyAuthor : '');
      if (targetName && !addresseeNames.includes(targetName)) addresseeNames.push(targetName);
    }
    if (addresseeNames.length > 1) {
      // The quote below still belongs to the primary parent; list every recipient
      // in the header so a group reply is visibly addressed to all of them.
      meta.appendChild(el('span', { class: 'reply-to reply-to--multi' }, 'в ответ сразу нескольким: ', el('strong', null, addresseeNames.join(', '))));
    } else {
      meta.appendChild(el('span', { class: 'reply-to' }, 'в ответ ', el('strong', null, replyAuthor)));
    }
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
  const kindAcc = isReply ? 'ответ' : 'публикацию';
  // Controls are rendered only for app posts. Editing is strictly author-only;
  // moderation deletion appears for another member's app post only after the
  // own profile has confirmed admin/moderator. Archive rows (VK/legacy) never
  // receive either control, even for an administrator.
  if (canEditPost(post)) {
    actions.appendChild(el('button', {
      type: 'button', class: 'post-action post-action--edit', 'data-action': 'edit-post', 'data-post-id': post.id,
      'aria-label': `Редактировать ${kindAcc}: ${authorName}`,
    }, icon('edit'), 'Редактировать'));
  }
  if (canDeletePost(post)) {
    const moderate = !isOwnPost(post);
    actions.appendChild(el('button', {
      type: 'button', class: 'post-action post-action--delete', 'data-action': 'delete-post', 'data-post-id': post.id,
      'aria-label': moderate ? `Удалить ${kindAcc} участника ${authorName}` : `Удалить ${kindAcc}: ${authorName}`,
    }, icon('trash'), 'Удалить'));
  }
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
    draft = { text: '', guid: uuidv4(), sending: false, error: null, targets: [postId] };
    state.reply.drafts.set(postId, draft);
  }
  if (!Array.isArray(draft.targets) || draft.targets.length === 0) draft.targets = [postId];
  if (draft.targets[0] !== postId) draft.targets = [postId, ...draft.targets.filter((id) => id !== postId)];
  return draft;
}

function counterClasses(counter, length, max) {
  counter.classList.toggle('is-near', length >= max * 0.9 && length < max);
  counter.classList.toggle('is-full', length >= max);
}

function buildReplyComposer(targetPost, nest = null) {
  const draft = getReplyDraft(targetPost.id);
  const max = LIMITS.replyMax;
  const feed = state.selectedId ? getFeed(state.selectedId) : null;
  const targetPosts = draft.targets.map((id) => (id === targetPost.id ? targetPost : feed && feed.posts.get(id))).filter(Boolean);
  if (targetPosts.length === 0) targetPosts.push(targetPost);
  const isMulti = targetPosts.length > 1;
  const recipientNames = targetPosts.map((post) => post.authorDisplay);
  const ta = el('textarea', {
    class: 'reply-composer__input', id: 'reply-input', rows: '3', maxlength: String(max),
    placeholder: isMulti ? 'Напишите общий ответ…' : 'Напишите ответ…',
    'aria-label': isMulti ? `Текст общего ответа для ${recipientNames.join(', ')}` : `Текст ответа для ${targetPost.authorDisplay}`,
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
    el('span', { 'data-btn-label': '' }, draft.sending ? 'Отправляем…' : (isMulti ? `Отправить ответ (${targetPosts.length})` : 'Отправить ответ')),
  );
  const cancel = el('button', { type: 'button', class: 'btn btn-ghost btn-sm', 'data-action': 'cancel-reply', disabled: draft.sending }, 'Отмена');
  const recipients = el('div', { class: 'reply-composer__recipients', role: 'list', 'aria-label': 'Адресаты ответа' });
  for (const post of targetPosts) {
    recipients.appendChild(el('span', { class: 'reply-recipient', role: 'listitem' },
      el('span', { class: 'reply-recipient__name' }, post.authorDisplay),
      isMulti ? el('button', {
        type: 'button', class: 'reply-recipient__remove', 'data-action': 'remove-recipient', 'data-post-id': post.id,
        'aria-label': `Убрать из адресатов: ${post.authorDisplay}`, title: `Убрать ${post.authorDisplay} из адресатов`, disabled: draft.sending || null,
      }, '×') : null,
    ));
  }
  const hintText = isMulti
    ? `Ответ уйдёт всем адресатам сразу. Добавить ещё одного — кнопка «Ответить» под его сообщением.`
    : 'Хотите ответить сразу нескольким? Нажмите «Ответить» под другим сообщением — собеседник добавится сюда, а текст сохранится.';
  const excerpts = targetPosts.map((post) => el('p', {
    class: `reply-composer__excerpt${isMulti ? ' reply-composer__excerpt--multi' : ''}`, title: `Сообщение ${post.authorDisplay}, на которое вы отвечаете`,
  }, ...(isMulti ? [el('strong', { class: 'reply-composer__excerpt-author' }, `${post.authorDisplay}: `), post.body] : [post.body])));
  const form = el('form', {
    class: 'reply-composer', id: 'reply-composer', 'data-composer-for': targetPost.id,
    'data-recipients': String(targetPosts.length),
    'data-nest': nest === null ? null : String(nest), novalidate: true,
    'aria-label': isMulti ? `Общий ответ для ${recipientNames.join(', ')}` : `Ответ для ${targetPost.authorDisplay}`,
    'aria-busy': draft.sending ? 'true' : 'false',
  },
    el('div', { class: 'reply-composer__top' },
      el('span', { class: 'reply-composer__label' }, isMulti ? 'Отвечаете сразу нескольким:' : 'Кому отвечаете:'),
      recipients,
    ),
    el('div', { class: 'reply-composer__excerpts' }, ...excerpts),
    el('p', { class: 'reply-composer__multi-hint', id: 'reply-multi-hint' }, hintText),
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
  ta.setAttribute('aria-describedby', 'reply-multi-hint reply-count reply-error');
  return form;
}

function onFeedClick(event) {
  const actionEl = event.target.closest('[data-action]');
  if (!actionEl || !dom.feed.contains(actionEl)) return;
  const action = actionEl.dataset.action;
  if (action === 'reply') {
    handleReplyClick(actionEl.dataset.postId);
  } else if (action === 'edit-post') {
    openPostEditDialog(actionEl.dataset.postId);
  } else if (action === 'delete-post') {
    openPostDeleteDialog(actionEl.dataset.postId);
  } else if (action === 'remove-recipient') {
    removeReplyRecipient(actionEl.dataset.postId);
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

function captureReplyInputState() {
  const input = dom.feed?.querySelector('.reply-composer__input');
  if (!input) return null;
  return { start: input.selectionStart, end: input.selectionEnd, scrollTop: input.scrollTop };
}

function focusReplyComposer({ reveal = true, inputState = null } = {}) {
  const ta = dom.feed.querySelector('.reply-composer__input');
  if (!ta) return;
  try { ta.focus({ preventScroll: true }); } catch { /* ignore */ }
  // Rebuilding the composer for another addressee replaces the textarea node:
  // put the caret and its own scroll position back exactly where the author left them.
  if (inputState) {
    try {
      if (typeof inputState.start === 'number' && typeof inputState.end === 'number') ta.setSelectionRange(inputState.start, inputState.end);
    } catch { /* ignore */ }
    try { ta.scrollTop = inputState.scrollTop || 0; } catch { /* ignore */ }
  }
  if (reveal) {
    const form = ta.closest('.reply-composer');
    if (form) form.scrollIntoView({ block: 'nearest', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
  }
}

function replyAuthorKey(post) {
  if (!post) return '';
  return post.authorId ? `id:${post.authorId}` : `name:${post.authorLabel || post.authorDisplay}`;
}

function handleReplyClick(postId) {
  if (!postId || !state.selectedId) return;
  const feed = getFeed(state.selectedId);
  if (!feed.posts.has(postId)) return;
  const activeId = state.reply.activePostId;
  const targetPost = feed.posts.get(postId);
  // One composer can address several people. Clicking "Ответить" under another
  // post while a draft is open adds that post's author instead of discarding the
  // draft or moving the composer; typing keeps flowing into the same reply.
  if (activeId && activeId !== postId) {
    const draft = getReplyDraft(activeId);
    const inputState = captureReplyInputState();
    if (draft.sending) {
      showToast('Дождитесь окончания отправки ответа.');
      return;
    }
    if (draft.targets.includes(postId)) {
      focusReplyComposer({ reveal: false, inputState });
      showToast(`${targetPost.authorDisplay} уже среди адресатов этого ответа.`);
      return;
    }
    const activeAuthor = replyAuthorKey(feed.posts.get(activeId));
    if (draft.targets.some((id) => replyAuthorKey(feed.posts.get(id)) === replyAuthorKey(targetPost))) {
      focusReplyComposer({ reveal: false, inputState });
      showToast(`${targetPost.authorDisplay} уже среди адресатов этого ответа.`);
      return;
    }
    if (draft.targets.length >= REPLY_MAX_RECIPIENTS) {
      showToast(`В одном ответе может быть не больше ${REPLY_MAX_RECIPIENTS} адресатов.`);
      return;
    }
    draft.targets.push(postId);
    draft.error = null;
    renderFeedPreserving({ addedIds: [] });
    // Adding an addressee must not throw the author out of their draft: keep
    // the caret, textarea scroll and page position, only grow the recipients.
    focusReplyComposer({ reveal: false, inputState });
    showToast(`Добавлен адресат: ${targetPost.authorDisplay}. Ответ уйдёт всем сразу.`);
    return;
  }
  if (activeId === postId) {
    focusReplyComposer();
    return;
  }
  state.reply.activePostId = postId;
  state.reply.drafts.set(postId, { text: '', guid: uuidv4(), sending: false, error: null, targets: [postId] });
  renderFeedPreserving({ addedIds: [] });
  focusReplyComposer();
}

function removeReplyRecipient(postId) {
  const primaryId = state.reply.activePostId;
  if (!primaryId || !postId) return;
  const draft = state.reply.drafts.get(primaryId);
  if (!draft || draft.sending) return;
  const index = draft.targets.indexOf(postId);
  if (index < 0) return;
  if (draft.targets.length <= 1) {
    cancelReply();
    return;
  }
  const inputState = captureReplyInputState();
  const removedName = getFeed(state.selectedId)?.posts.get(postId)?.authorDisplay || 'Собеседник';
  draft.targets.splice(index, 1);
  draft.error = null;
  if (index === 0) {
    // The first recipient anchors the composer. Promote the next addressee and
    // move the same draft (text, retry guid) to that post.
    state.reply.drafts.delete(primaryId);
    state.reply.activePostId = draft.targets[0];
    state.reply.drafts.set(state.reply.activePostId, draft);
  }
  renderFeedPreserving({ addedIds: [] });
  focusReplyComposer({ reveal: index === 0, inputState });
  showToast(`${removedName} больше не адресат этого ответа.`);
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
  const feedForTargets = getFeed(locationId);
  // Drop addressees that disappeared during a feed refresh; the primary parent
  // is always kept and must stay first.
  draft.targets = draft.targets.filter((id, index) => index === 0 || feedForTargets.posts.has(id));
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
    const saved = await api.publishPost({ locationId, body, replyToPostId: postId, additionalTargetIds: draft.targets.slice(1), clientGuid: guid });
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
      submitBtn.querySelector('[data-btn-label]').textContent = draft.targets.length > 1 ? `Отправить ответ (${draft.targets.length})` : 'Отправить ответ';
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
  if (highlightedNode && highlightedNode !== node) {
    highlightedNode.classList.remove('is-highlighted');
    highlightedNode.classList.remove('is-jumped');
  }
  if (highlightTimer !== null) window.clearTimeout(highlightTimer);
  node.classList.remove('is-highlighted', 'is-jumped');
  // Force a reflow so the highlight animation can restart on repeated clicks.
  void node.offsetWidth;
  node.classList.add('is-highlighted');
  node.classList.add('is-jumped');
  highlightedNode = node;
  highlightTimer = window.setTimeout(() => {
    node.classList.remove('is-highlighted');
    if (highlightedNode === node) highlightedNode = null;
    highlightTimer = null;
  }, 2050);
  node.scrollIntoView({ block: 'center', inline: 'nearest', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
  try { node.focus({ preventScroll: true }); } catch { /* ignore */ }
}

function resolvePendingPostJump({ afterLoad = false } = {}) {
  const pending = state.pendingPostJump;
  if (!pending || state.welcome.active || state.selectedId !== pending.locationId) return false;
  const node = findRenderedPost(pending.postId);
  if (node) {
    state.pendingPostJump = null;
    jumpToPost(pending.postId);
    return true;
  }
  const feed = state.feeds.get(pending.locationId);
  if (afterLoad && feed && feed.loaded) {
    state.pendingPostJump = null;
    showToast('Ответ пока не загрузился. Возможно, он был удалён или ещё не доехал до ленты.', { error: true, duration: 4500 });
  }
  return false;
}

/* ========================================================================== */
/* Posts: author edit + author/moderation deletion                            */
/* ========================================================================== */

function postDeleteConfirmLabel(isReply) {
  return isReply ? 'Удалить ответ' : 'Удалить публикацию';
}

function focusPostAction(postId, action) {
  if (!postId || !action) return;
  try {
    const node = findRenderedPost(String(postId));
    const btn = node ? node.querySelector(`[data-action="${action}"]`) : null;
    if (btn) btn.focus({ preventScroll: true });
  } catch { /* focus restoration is best-effort */ }
}

/* ---------------------------------- edit --------------------------------- */

function syncPostEditControls() {
  const d = state.postEdit;
  const len = String(d.draft ?? '').length;
  const max = LIMITS.postMax;
  if (dom.postEditCount) {
    dom.postEditCount.textContent = `${formatInt(len)} / ${formatInt(max)}`;
    counterClasses(dom.postEditCount, len, max);
  }
  if (dom.postEditInput) dom.postEditInput.disabled = Boolean(d.sending);
  if (dom.postEditClose) dom.postEditClose.disabled = Boolean(d.sending);
  if (dom.postEditCancel) dom.postEditCancel.disabled = Boolean(d.sending);
  if (dom.postEditSave) dom.postEditSave.disabled = Boolean(d.sending) || !String(d.draft ?? '').trim();
}

function clearPostEditErrors() {
  if (dom.postEditError) setFieldError(dom.postEditInput, dom.postEditError, '');
  if (dom.postEditFormError) {
    dom.postEditFormError.textContent = '';
    dom.postEditFormError.hidden = true;
  }
}

function showPostEditFormError(text) {
  if (!dom.postEditFormError) return;
  dom.postEditFormError.textContent = text;
  dom.postEditFormError.hidden = !text;
}

function resetPostEditDialog({ restoreFocus = false } = {}) {
  const previousId = state.postEdit?.id || null;
  postEditSeq += 1;
  state.postEdit = { open: false, id: null, locationId: null, isReply: false, original: '', draft: '', sending: false };
  if (dom.postEditDialog) {
    if (dom.postEditDialog.open) { try { dom.postEditDialog.close(); } catch { /* ignore */ } }
    else dom.postEditDialog.removeAttribute('open');
  }
  if (dom.postEditSave) setBusy(dom.postEditSave, false, 'Сохраняем…', 'Сохранить');
  if (dom.postEditInput) dom.postEditInput.disabled = false;
  if (dom.postEditClose) dom.postEditClose.disabled = false;
  if (dom.postEditCancel) dom.postEditCancel.disabled = false;
  if (dom.postEditSave) dom.postEditSave.disabled = true;
  if (dom.postEditInput) dom.postEditInput.value = '';
  clearPostEditErrors();
  if (dom.postEditCount) {
    dom.postEditCount.textContent = `0 / ${formatInt(LIMITS.postMax)}`;
    dom.postEditCount.classList.remove('is-near', 'is-full');
  }
  if (restoreFocus && previousId) focusPostAction(previousId, 'edit-post');
}

/** Close the edit dialog. Escape/backdrop/cancel are ignored while sending. */
function closePostEditDialog({ force = false } = {}) {
  if (state.postEdit.sending && !force) return;
  resetPostEditDialog({ restoreFocus: !force });
}

function openPostEditDialog(postId) {
  if (!postId || !state.user || !state.selectedId || state.postEdit.open) return;
  const feed = getFeed(state.selectedId);
  const post = feed.posts.get(String(postId));
  if (!post || !canEditPost(post)) return;
  if (typeof dom.postEditDialog.showModal !== 'function' && dom.postEditDialog.open) return;
  const isReply = Boolean(post.replyToId);
  const locationId = state.selectedId;
  postEditSeq += 1;
  state.postEdit = {
    open: true, id: post.id, locationId, isReply, original: post.body, draft: post.body,
    sending: false, requestSeq: postEditSeq,
  };
  dom.postEditEyebrow.textContent = isReply ? 'Ваш ответ' : 'Ваша публикация';
  dom.postEditTitle.textContent = isReply ? 'Редактировать ответ' : 'Редактировать публикацию';
  dom.postEditLabel.textContent = isReply ? 'Текст ответа' : 'Текст публикации';
  dom.postEditIntro.textContent = isReply
    ? 'Изменения сразу появятся в ленте, а ответ будет отмечен пометкой «изменено». Автор и дата ответа сохранятся.'
    : 'Изменения сразу появятся в ленте, а публикация будет отмечена пометкой «изменено». Автор и дата публикации сохранятся.';
  dom.postEditInput.maxLength = LIMITS.postMax;
  dom.postEditInput.value = post.body;
  dom.postEditInput.disabled = false;
  dom.postEditInput.removeAttribute('aria-invalid');
  dom.postEditError.textContent = '';
  dom.postEditError.hidden = true;
  showPostEditFormError('');
  dom.postEditClose.disabled = false;
  dom.postEditCancel.disabled = false;
  setBusy(dom.postEditSave, false, 'Сохраняем…', 'Сохранить');
  syncPostEditControls();
  if (typeof dom.postEditDialog.showModal === 'function') dom.postEditDialog.showModal();
  else dom.postEditDialog.setAttribute('open', '');
  window.requestAnimationFrame(() => {
    try {
      dom.postEditInput.focus({ preventScroll: true });
      const end = dom.postEditInput.value.length;
      dom.postEditInput.setSelectionRange(end, end);
      dom.postEditInput.scrollTop = 0;
    } catch { /* ignore */ }
  });
}

function onPostEditInput() {
  const d = state.postEdit;
  if (!d.open || d.sending) return;
  d.draft = dom.postEditInput.value;
  // Typing clears stale validation/server errors; the counter and save state
  // update live, including the NBSP-grouped 20 000 limit.
  clearPostEditErrors();
  syncPostEditControls();
}

function onPostEditBlur() {
  const d = state.postEdit;
  if (!d.open || d.sending) return;
  if (!String(d.draft ?? '').trim()) setFieldError(dom.postEditInput, dom.postEditError, 'Текст публикации не может быть пустым.');
}

/**
 * Merge the normalized row returned by edit_post into the local feed map.
 * Author fields come from the view; local-only state already on the row is
 * preserved by the spread. Replies quoting this post get the new quote body
 * immediately, before the background full-feed reconciliation arrives.
 */
function applyLocalPostEdit(locationId, editedId, updated) {
  const feed = state.feeds.get(locationId);
  if (!feed || !updated) return;
  const id = String(editedId);
  const existing = feed.posts.get(id);
  if (!existing) return;
  const merged = { ...existing, ...updated };
  feed.posts.set(id, merged);
  for (const [replyId, reply] of Array.from(feed.posts.entries())) {
    if (replyId === id) continue;
    if (reply.replyToId && String(reply.replyToId) === id) {
      feed.posts.set(replyId, {
        ...reply,
        replyBody: merged.body,
        replyAuthor: merged.authorDisplay || reply.replyAuthor || existing.authorDisplay || null,
      });
    }
  }
}

async function onPostEditSubmit(event) {
  event.preventDefault();
  const d = state.postEdit;
  if (!d.open || d.sending) return;
  // Read the live field value so programmatic/paste edge cases cannot leave
  // state.postEdit.draft behind the textarea.
  d.draft = dom.postEditInput.value;
  const body = d.draft.trim();
  clearPostEditErrors();
  if (!body) {
    setFieldError(dom.postEditInput, dom.postEditError, 'Текст публикации не может быть пустым.');
    syncPostEditControls();
    try { dom.postEditInput.focus(); } catch { /* ignore */ }
    return;
  }
  if (body.length > LIMITS.postMax) {
    setFieldError(dom.postEditInput, dom.postEditError, `Текст публикации не может превышать ${formatInt(LIMITS.postMax)} символов.`);
    syncPostEditControls();
    try { dom.postEditInput.focus(); } catch { /* ignore */ }
    return;
  }
  // Saving an unchanged text is a harmless no-op: close without any RPC and
  // therefore without touching edited_at.
  if (body === String(d.original ?? '').trim()) {
    closePostEditDialog();
    return;
  }
  const { id, locationId, isReply, requestSeq } = d;
  const epoch = state.epoch;
  d.sending = true;
  syncPostEditControls();
  setBusy(dom.postEditSave, true, 'Сохраняем…', 'Сохранить');
  syncPostEditControls();
  try {
    const updated = await api.updatePost(id, body);
    if (epoch !== state.epoch) return;
    // Even if the dialog was dismissed by navigation, the server committed:
    // keep the cached feed row and local quotes truthful for that location.
    applyLocalPostEdit(locationId, id, updated);
    const sameDialog = state.postEdit.open && state.postEdit.sending
      && state.postEdit.requestSeq === requestSeq && String(state.postEdit.id) === String(id)
      && state.postEdit.locationId === locationId;
    if (!sameDialog) return;
    resetPostEditDialog({ restoreFocus: false });
    const feed = state.feeds.get(locationId);
    if (feed) feed.statusInfo = { kind: 'updated', text: `Обновлено в ${nowClock()}` };
    if (state.selectedId === locationId && !state.welcome.active) {
      if (state.ui.renderedFeedLocation === locationId) renderFeedPreserving({ addedIds: [] });
      else renderFeed();
      renderFeedStatus();
      updateLocationStats(locationId);
    }
    focusPostAction(id, 'edit-post');
    showToast(isReply ? 'Ответ обновлён.' : 'Публикация обновлена.');
    // Reconcile the whole location (other members' quotes, edited_at, author
    // projection). Errors are already handled inside loadFeed.
    void loadFeed(locationId, { reason: 'manual', force: true }).catch(() => {});
  } catch (error) {
    if (epoch !== state.epoch) return;
    const current = state.postEdit;
    if (!current.open || current.requestSeq !== requestSeq || !current.sending) return;
    current.sending = false;
    setBusy(dom.postEditSave, false, 'Сохраняем…', 'Сохранить');
    syncPostEditControls();
    if (isSessionError(error)) {
      await handleSessionExpired();
      return;
    }
    // Keep the draft in the textarea so the author can retry or copy it.
    showPostEditFormError(humanizeError(error, 'editPost'));
    try { dom.postEditInput.focus(); } catch { /* ignore */ }
  }
}

/* --------------------------------- delete -------------------------------- */

/** Count every descendant of a post in the current in-memory feed (cycle-safe). */
function countPostDescendants(feed, postId) {
  if (!feed || !postId) return 0;
  const id = String(postId);
  const children = new Map();
  for (const post of feed.posts.values()) {
    if (!post || post.id === null || post.id === undefined) continue;
    const parent = post.replyToId === null || post.replyToId === undefined ? '' : String(post.replyToId);
    if (!parent || parent === String(post.id)) continue;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(String(post.id));
  }
  const seen = new Set([id]);
  const queue = [id];
  let count = 0;
  while (queue.length) {
    const current = queue.shift();
    for (const child of children.get(current) || []) {
      if (seen.has(child)) continue;
      seen.add(child);
      count += 1;
      queue.push(child);
    }
  }
  return count;
}

function makePostDeleteSnippet(text, max = 180) {
  const flat = singleLine(String(text ?? '')).trim();
  if (flat.length <= max) return flat;
  return `${flat.slice(0, max - 1).trimEnd()}…`;
}

function buildPostDeleteText({ isReply, isOwn, authorName, descendantCount }) {
  let first;
  if (isOwn) first = isReply ? 'Ответ будет удалён безвозвратно.' : 'Публикация будет удалена безвозвратно.';
  else {
    first = isReply
      ? `Ответ участника ${authorName} будет удалён безвозвратно.`
      : `Публикация участника ${authorName} будет удалена безвозвратно.`;
  }
  if (descendantCount > 0) {
    // Only the selected row is deleted; every descendant stays in the feed.
    return `${first} Ответы ниже (${descendantCount}) останутся в ленте как самостоятельные публикации. Это действие нельзя отменить.`;
  }
  return `${first} Это действие нельзя отменить.`;
}

function resetPostDeleteDialog({ restoreFocus = false } = {}) {
  const previousId = state.postDelete?.id || null;
  const previousReply = Boolean(state.postDelete?.isReply);
  postDeleteSeq += 1;
  state.postDelete = {
    open: false, id: null, locationId: null, isReply: false, isOwn: true,
    authorName: '', snippet: '', replyCount: 0, sending: false,
  };
  if (dom.postDeleteDialog) {
    if (dom.postDeleteDialog.open) { try { dom.postDeleteDialog.close(); } catch { /* ignore */ } }
    else dom.postDeleteDialog.removeAttribute('open');
  }
  if (dom.postDeleteClose) dom.postDeleteClose.disabled = false;
  if (dom.postDeleteCancel) dom.postDeleteCancel.disabled = false;
  if (dom.postDeleteConfirm) setBusy(dom.postDeleteConfirm, false, 'Удаляем…', postDeleteConfirmLabel(previousReply));
  if (dom.postDeleteError) {
    dom.postDeleteError.textContent = '';
    dom.postDeleteError.hidden = true;
  }
  if (restoreFocus && previousId) focusPostAction(previousId, 'delete-post');
}

/** Close the confirmation dialog; Escape/backdrop/cancel wait while sending. */
function closePostDeleteDialog({ force = false } = {}) {
  if (state.postDelete.sending && !force) return;
  resetPostDeleteDialog({ restoreFocus: !force });
}

function openPostDeleteDialog(postId) {
  if (!postId || !state.user || !state.selectedId || state.postDelete.open) return;
  const feed = getFeed(state.selectedId);
  const post = feed.posts.get(String(postId));
  if (!post || !canDeletePost(post)) return;
  if (typeof dom.postDeleteDialog.showModal !== 'function' && dom.postDeleteDialog.open) return;
  const isReply = Boolean(post.replyToId);
  const isOwn = isOwnPost(post);
  const authorName = post.authorDisplay || 'Участник';
  // Count all descendants, not just direct children: only the selected row is
  // deleted and grandchildren stay under their promoted parent.
  const descendantCount = countPostDescendants(feed, post.id);
  const locationId = state.selectedId;
  postDeleteSeq += 1;
  state.postDelete = {
    open: true, id: post.id, locationId, isReply, isOwn, authorName,
    snippet: makePostDeleteSnippet(post.body), replyCount: descendantCount,
    sending: false, requestSeq: postDeleteSeq,
  };
  dom.postDeleteEyebrow.textContent = isOwn ? 'Подтверждение' : 'Модерация';
  dom.postDeleteTitle.textContent = isReply ? 'Удалить ответ?' : 'Удалить публикацию?';
  dom.postDeleteAuthor.textContent = authorName;
  dom.postDeleteSnippet.textContent = state.postDelete.snippet || 'Текст недоступен.';
  dom.postDeleteText.textContent = buildPostDeleteText({ isReply, isOwn, authorName, descendantCount });
  dom.postDeleteError.textContent = '';
  dom.postDeleteError.hidden = true;
  dom.postDeleteClose.disabled = false;
  dom.postDeleteCancel.disabled = false;
  setBusy(dom.postDeleteConfirm, false, 'Удаляем…', postDeleteConfirmLabel(isReply));
  if (typeof dom.postDeleteDialog.showModal === 'function') dom.postDeleteDialog.showModal();
  else dom.postDeleteDialog.setAttribute('open', '');
  window.requestAnimationFrame(() => {
    try { dom.postDeleteCancel.focus({ preventScroll: true }); } catch { /* ignore */ }
  });
}

/**
 * Reconcile local reply drafts after a post disappears. A draft whose primary
 * target was deleted moves intact (text + retry guid) to the next addressee;
 * the deleted id is dropped from every other recipient list. Sending is reset
 * so the composer can never stay stuck on a deleted target.
 */
function pruneReplyDraftsAfterDelete(deletedId) {
  const del = String(deletedId);
  const map = state.reply.drafts;
  const activeKey = state.reply.activePostId === null || state.reply.activePostId === undefined
    ? null : String(state.reply.activePostId);
  for (const [key, draft] of Array.from(map.entries())) {
    const keyStr = String(key);
    if (!draft || !Array.isArray(draft.targets) || draft.targets.length === 0) {
      if (keyStr === del) {
        map.delete(key);
        if (activeKey === del) state.reply.activePostId = null;
      }
      continue;
    }
    if (keyStr === del) {
      const remaining = draft.targets.map(String).filter((targetId) => targetId !== del);
      map.delete(key);
      if (remaining.length) {
        const promoted = { ...draft, targets: remaining, sending: false, error: null };
        map.set(remaining[0], promoted);
        if (activeKey === del) state.reply.activePostId = remaining[0];
      } else if (activeKey === del) {
        state.reply.activePostId = null;
      }
    } else {
      const remaining = draft.targets.filter((targetId) => String(targetId) !== del);
      if (remaining.length !== draft.targets.length) draft.targets = remaining;
      if (!remaining.length && activeKey === keyStr) state.reply.activePostId = null;
    }
  }
  if (activeKey === del && String(state.reply.activePostId ?? '') === del) state.reply.activePostId = null;
}

/**
 * Apply the server-confirmed deletion to the local feed: remove exactly the
 * selected row, promote its direct children to roots with no quote/extra
 * recipients, and strip the deleted id from other replies' recipient lists.
 * Grandchildren are untouched and stay below their now-root parent.
 */
function applyLocalPostDelete(locationId, deletedId) {
  const id = String(deletedId);
  deletedPostTombstones.add(id);
  const feed = state.feeds.get(locationId);
  if (feed) {
    feed.posts.delete(id);
    for (const [postId, post] of Array.from(feed.posts.entries())) {
      let next = post;
      if (post.replyToId !== null && post.replyToId !== undefined && String(post.replyToId) === id) {
        next = {
          ...post,
          replyToId: null, replyAuthor: null, replyBody: null, replyCreatedAt: null, replyTargetIds: [],
        };
      } else if (Array.isArray(post.replyTargetIds) && post.replyTargetIds.some((targetId) => String(targetId) === id)) {
        next = { ...post, replyTargetIds: post.replyTargetIds.filter((targetId) => String(targetId) !== id) };
      }
      if (next !== post) feed.posts.set(postId, next);
    }
  }
  pruneReplyDraftsAfterDelete(id);
  if (state.postEdit.open && String(state.postEdit.id) === id) resetPostEditDialog({ restoreFocus: false });
}

async function onPostDeleteConfirm() {
  const d = state.postDelete;
  if (!d.open || !d.id || d.sending) return;
  const { id, locationId, isReply, isOwn, authorName, requestSeq } = d;
  const epoch = state.epoch;
  d.sending = true;
  dom.postDeleteClose.disabled = true;
  dom.postDeleteCancel.disabled = true;
  setBusy(dom.postDeleteConfirm, true, 'Удаляем…', postDeleteConfirmLabel(isReply));
  dom.postDeleteError.hidden = true;
  dom.postDeleteError.textContent = '';
  try {
    const result = await api.deletePost(id);
    if (epoch !== state.epoch) return;
    const sameDialog = state.postDelete.open && state.postDelete.sending && state.postDelete.requestSeq === requestSeq;
    // The server is authoritative and the row is gone even if navigation
    // closed the dialog meanwhile: reconcile both local feed and drafts.
    const deletedId = result && result.deletedId ? result.deletedId : id;
    if (sameDialog) resetPostDeleteDialog({ restoreFocus: false });
    applyLocalPostDelete(locationId, deletedId);
    if (state.selectedId === locationId && !state.welcome.active) {
      if (state.ui.renderedFeedLocation === locationId) renderFeedPreserving({ addedIds: [] });
      else renderFeed();
      const feed = state.feeds.get(locationId);
      if (feed) feed.statusInfo = { kind: 'updated', text: `Обновлено в ${nowClock()}` };
      renderFeedStatus();
      updateLocationStats(locationId);
    }
    if (sameDialog) {
      if (isOwn) showToast(isReply ? 'Ответ удалён.' : 'Публикация удалена.');
      else showToast(isReply ? `Ответ участника ${authorName} удалён.` : `Публикация участника ${authorName} удалена.`);
    }
    // Full reconciliation picks up server-side promotion flags and recipient
    // cleanup on descendants; the deleted id stays tombstoned locally.
    void loadFeed(locationId, { reason: 'manual', force: true }).catch(() => {});
  } catch (error) {
    if (epoch !== state.epoch) return;
    const current = state.postDelete;
    if (!current.open || current.requestSeq !== requestSeq || !current.sending) return;
    current.sending = false;
    dom.postDeleteClose.disabled = false;
    dom.postDeleteCancel.disabled = false;
    setBusy(dom.postDeleteConfirm, false, 'Удаляем…', postDeleteConfirmLabel(isReply));
    if (isSessionError(error)) {
      await handleSessionExpired();
      return;
    }
    dom.postDeleteError.textContent = humanizeError(error, 'deletePost');
    dom.postDeleteError.hidden = false;
    const code = String(error?.sentinel || error?.code || error?.message || '').toLowerCase();
    if (code === 'post_not_found') {
      // Someone else already deleted it: refresh so the stale card disappears.
      void loadFeed(locationId, { reason: 'manual', force: true }).catch(() => {});
    }
  }
}

/** Logout/session expiry and every route change close both modal dialogs. */
function closePostDialogsForNavigation() {
  if (state.postEdit?.open || state.postEdit?.sending) resetPostEditDialog({ restoreFocus: false });
  if (state.postDelete?.open || state.postDelete?.sending) resetPostDeleteDialog({ restoreFocus: false });
}

/* ========================================================================== */
/* Create location dialog                                                     */
/* ========================================================================== */

function updateCreateCounters() {
  dom.createTitleCount.textContent = `${formatInt(dom.createTitleInput.value.length)} / ${formatInt(LIMITS.locationTitleMax)}`;
  dom.createRegionCount.textContent = `${formatInt(dom.createRegionInput.value.length)} / ${formatInt(LIMITS.locationRegionMax)}`;
  dom.createDescriptionCount.textContent = `${formatInt(dom.createDescriptionInput.value.length)} / ${formatInt(LIMITS.locationDescriptionMax)}`;
}

/** Mirror create-dialog cover state (empty / converting / ready) into its controls. */
function syncCreateCoverPreview() {
  const c = state.create;
  if (!dom.createCoverPreview) return;
  const src = c.coverData || '';
  const loading = Boolean(c.processing);
  const sending = Boolean(c.sending);
  dom.createCoverPreview.classList.toggle('is-loading', loading);
  dom.createCoverPreview.dataset.state = loading ? 'loading' : (src ? 'ready' : 'empty');
  dom.createCoverPreview.setAttribute('aria-busy', loading ? 'true' : 'false');
  dom.createCoverLoading.hidden = !loading;
  dom.createCoverPlaceholder.hidden = loading || Boolean(src);
  dom.createCoverPreviewImg.hidden = loading || !src;
  if (src && !loading) {
    if (dom.createCoverPreviewImg.getAttribute('src') !== src) dom.createCoverPreviewImg.src = src;
    dom.createCoverPreviewImg.alt = 'Предпросмотр обложки локации';
  } else if (!loading) {
    dom.createCoverPreviewImg.removeAttribute('src');
  }
  if (dom.createCoverInput) dom.createCoverInput.disabled = sending;
  if (dom.createCoverRemove) {
    dom.createCoverRemove.hidden = loading || !src;
    dom.createCoverRemove.disabled = sending || loading;
  }
  if (dom.createSubmit && !sending) dom.createSubmit.disabled = Boolean(loading);
  if (dom.createForm) dom.createForm.setAttribute('aria-busy', sending || loading ? 'true' : 'false');
  if (dom.createCoverPhoto) {
    dom.createCoverPhoto.classList.toggle('is-disabled', sending);
    dom.createCoverPhoto.setAttribute('aria-disabled', sending ? 'true' : 'false');
  }
  const coverLabel = dom.createCoverPhoto ? dom.createCoverPhoto.querySelector('[data-cover-label]') : null;
  if (coverLabel) coverLabel.textContent = src ? 'Заменить обложку' : 'Выбрать обложку';
}

function resetCreateForm() {
  if (!dom.createForm) return;
  // Invalidate any in-flight FileReader/Image/canvas conversion from a previous dialog instance.
  state.create.processingSeq = (state.create.processingSeq || 0) + 1;
  state.create.processing = false;
  state.create.coverData = null;
  dom.createForm.reset();
  dom.createFormError.hidden = true;
  dom.createFormError.textContent = '';
  setFieldError(dom.createTitleInput, dom.createTitleError, '');
  setFieldError(dom.createRegionInput, dom.createRegionError, '');
  setFieldError(dom.createDescriptionInput, dom.createDescriptionError, '');
  setFieldError(dom.createCoverInput, dom.createCoverError, '');
  dom.createClose.disabled = false;
  dom.createCancel.disabled = false;
  setBusy(dom.createSubmit, false, 'Создаём…', 'Создать локацию');
  state.create.sending = false;
  updateCreateCounters();
  syncCreateCoverPreview();
}

function openCreateDialog() {
  if (!state.user || state.create.open || !isAdmin()) return;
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
  state.create.processingSeq = (state.create.processingSeq || 0) + 1;
  state.create.processing = false;
  if (dom.createDialog.open) dom.createDialog.close();
  else dom.createDialog.removeAttribute('open');
  state.create.open = false;
}

function onCreateInput(event) {
  const target = event.target;
  if (target === dom.createCoverInput) return;
  if (target === dom.createTitleInput) setFieldError(dom.createTitleInput, dom.createTitleError, '');
  else if (target === dom.createRegionInput) setFieldError(dom.createRegionInput, dom.createRegionError, '');
  else if (target === dom.createDescriptionInput) setFieldError(dom.createDescriptionInput, dom.createDescriptionError, '');
  dom.createFormError.hidden = true;
  updateCreateCounters();
}

/**
 * Turn any browser-decodable image into a 1200×750 center-cropped WebP cover.
 * The same math as object-fit: cover — fill the frame, crop the overflowing axis.
 */
async function processCreateCoverImage(file) {
  const dataUrl = await readCharacterFile(file);
  const image = await loadCharacterImage(dataUrl);
  const sourceWidth = image.naturalWidth || image.width;
  const sourceHeight = image.naturalHeight || image.height;
  if (!sourceWidth || !sourceHeight) throw userFacingError('Не удалось определить размер изображения. Попробуйте другой файл.');
  if (Math.max(sourceWidth, sourceHeight) > MAX_COVER_SOURCE_SIDE) {
    throw userFacingError('Изображение слишком большое по размерам. Выберите файл поменьше.');
  }
  const canvas = document.createElement('canvas');
  canvas.width = COVER_WIDTH;
  canvas.height = COVER_HEIGHT;
  let output = '';
  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('canvas_unavailable');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    const scale = Math.max(COVER_WIDTH / sourceWidth, COVER_HEIGHT / sourceHeight);
    const drawWidth = sourceWidth * scale;
    const drawHeight = sourceHeight * scale;
    ctx.drawImage(image, (COVER_WIDTH - drawWidth) / 2, (COVER_HEIGHT - drawHeight) / 2, drawWidth, drawHeight);
    output = canvas.toDataURL('image/webp', COVER_WEBP_QUALITY);
  } catch {
    throw userFacingError('Не удалось подготовить обложку. Попробуйте другое изображение.');
  }
  if (!output || !output.startsWith(COVER_DATA_PREFIX)) {
    throw userFacingError('Браузер не смог сохранить обложку в формате WebP. Откройте The Rescue в актуальной версии Chrome, Edge или Firefox.');
  }
  if (output.length > MAX_COVER_DATA_LENGTH) {
    throw userFacingError('Обложка получилась слишком большой. Попробуйте другое изображение или уменьшите его.');
  }
  return output;
}

async function onCoverPhotoChange() {
  const c = state.create;
  if (!c.open) return;
  const seq = ++c.processingSeq;
  const file = dom.createCoverInput.files && dom.createCoverInput.files[0];
  setFieldError(dom.createCoverInput, dom.createCoverError, '');
  c.coverData = null;
  if (!file) {
    c.processing = false;
    syncCreateCoverPreview();
    return;
  }
  const type = String(file.type || '').toLowerCase();
  let problem = '';
  if (!type || !type.startsWith('image/')) {
    problem = 'Выберите файл изображения: JPEG, PNG, WebP или GIF.';
  } else if (file.size <= 0) {
    problem = 'Файл пуст. Выберите другое изображение.';
  } else if (file.size > MAX_COVER_FILE_BYTES) {
    const megabytes = (file.size / (1024 * 1024)).toFixed(1).replace('.', ',');
    problem = `Файл слишком большой (${megabytes} МБ). Максимум — 15 МБ. Выберите изображение поменьше.`;
  }
  if (problem) {
    c.processing = false;
    setFieldError(dom.createCoverInput, dom.createCoverError, problem);
    syncCreateCoverPreview();
    return;
  }
  c.processing = true;
  syncCreateCoverPreview();
  try {
    const result = await processCreateCoverImage(file);
    if (seq !== c.processingSeq || !c.open || state.create !== c) return;
    c.processing = false;
    c.coverData = result;
    setFieldError(dom.createCoverInput, dom.createCoverError, '');
    syncCreateCoverPreview();
  } catch (error) {
    if (seq !== c.processingSeq || !c.open || state.create !== c) return;
    c.processing = false;
    c.coverData = null;
    setFieldError(dom.createCoverInput, dom.createCoverError, error && error.userMessage ? error.userMessage : 'Не удалось подготовить обложку. Попробуйте другое изображение.');
    syncCreateCoverPreview();
  }
}

function onCoverRemoveClick() {
  const c = state.create;
  if (!c.open || c.sending) return;
  c.processingSeq += 1;
  c.processing = false;
  c.coverData = null;
  if (dom.createCoverInput) dom.createCoverInput.value = '';
  setFieldError(dom.createCoverInput, dom.createCoverError, '');
  syncCreateCoverPreview();
}

async function onCreateSubmit(event) {
  event.preventDefault();
  if (state.create.sending || state.create.processing) return;
  if (!isAdmin()) { closeCreateDialog(); return; }
  const coverData = state.create.coverData || null;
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
  syncCreateCoverPreview();
  try {
    let created = await api.createLocation({ title, region, description, coverData });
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
    syncCreateCoverPreview();
    if (isSessionError(error)) {
      await handleSessionExpired();
      return;
    }
    dom.createFormError.textContent = humanizeError(error, 'createLocation');
    dom.createFormError.hidden = false;
  }
}

/* ========================================================================== */
/* Public profile: routing, own-card sync and read-only gallery               */
/* ========================================================================== */

/* ========================================================================== */
/* Reply notifications: private, non-blocking, owner-only                      */
/* ========================================================================== */

function unreadNotificationsCount() {
  const items = Array.isArray(state.notifications?.items) ? state.notifications.items : [];
  return items.reduce((count, item) => count + (item && !item.readAt ? 1 : 0), 0);
}

function ownProfileHash() {
  if (!state.user) return '#/welcome';
  const handle = state.myProfile?.username || state.user.id;
  return `#/profile/${encodeURIComponent(handle)}`;
}

function formatNotificationTime(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  try {
    return new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(date);
  } catch {
    return '';
  }
}

function updateNotificationsBadge() {
  const count = unreadNotificationsCount();
  const badge = dom.notifBadge;
  if (badge) {
    badge.hidden = count <= 0;
    badge.textContent = count > 99 ? '99+' : (count > 0 ? formatInt(count) : '');
    badge.dataset.count = String(count);
    if (count > 0) badge.setAttribute('aria-label', `Оповещения: ${count} непрочитанных`);
    else badge.removeAttribute('aria-label');
  }
  updateUserChip();
}

function syncWelcomeNotificationsNotice() {
  if (!dom.welcomeView || !state.user || !state.welcome.active) return;
  const footer = dom.welcomeView.querySelector('.welcome__footer');
  if (!footer) return;
  let notice = dom.welcomeView.querySelector('#welcome-notifications');
  const count = unreadNotificationsCount();
  if (count <= 0) {
    if (notice) notice.remove();
    return;
  }
  if (!notice) {
    notice = el('a', { class: 'welcome__notifications', id: 'welcome-notifications', href: ownProfileHash() });
    footer.appendChild(notice);
  }
  notice.href = ownProfileHash();
  const word = pluralRu(count, ['новый ответ', 'новых ответа', 'новых ответов']);
  notice.textContent = `У вас ${formatInt(count)} ${word} → К оповещениям`;
}

function buildNotificationItem(item) {
  const unread = !item.readAt;
  const actorName = item.actorName || 'Участник';
  const locationTitle = item.locationTitle || 'Локация';
  const place = item.locationRegion ? `${locationTitle} · ${item.locationRegion}` : locationTitle;
  const time = formatNotificationTime(item.createdAt || item.replyCreatedAt);
  const locationHref = `#/location/${encodeURIComponent(item.locationId || '')}`;
  return el('li', {
    class: `notif-item${unread ? ' is-unread' : ''}`,
    'data-notification-id': item.id,
    'data-read': unread ? 'false' : 'true',
  },
    el('a', {
      class: 'notif-card',
      href: locationHref,
      'data-action': 'notification-open',
      'data-notification-id': item.id,
      'aria-label': `Открыть ответ от ${actorName} в локации ${locationTitle}`,
    },
      (() => {
        const actorAvatar = el('span', {
          class: 'avatar avatar--notification',
          'data-tone': String(toneFor(item.actorId || actorName)),
          'aria-hidden': 'true',
        });
        renderAvatar(actorAvatar, actorName, item.actorAvatarUrl);
        return actorAvatar;
      })(),
      el('span', { class: 'notif-card__body' },
        el('span', { class: 'notif-card__top' },
          el('span', { class: 'notif-card__event' },
            el('strong', { class: 'notif-card__actor' }, actorName),
            ' ответил(а) на ваш пост'),
          el('time', { class: 'notif-card__time', datetime: item.createdAt || undefined }, time),
        ),
        el('span', { class: 'notif-card__place' }, icon('pin'), el('span', null, place)),
        el('blockquote', { class: 'notif-card__quote' }, item.replyBody || '…'),
        item.targetBody ? el('span', { class: 'notif-card__context' },
          el('span', { class: 'notif-card__context-label' }, 'На ваш пост: '), item.targetBody) : null,
        el('span', { class: 'notif-card__foot' },
          el('span', { class: 'notif-card__unread-dot', 'aria-hidden': 'true' }),
          el('span', { class: 'notif-card__open' }, 'Открыть ответ →')),
      ),
    ),
  );
}

function buildNotificationsPanel() {
  const n = state.notifications;
  const items = Array.isArray(n.items) ? n.items : [];
  const unread = unreadNotificationsCount();
  const section = el('section', {
    class: 'notif-panel',
    id: 'profile-notifications',
    'aria-labelledby': 'notifications-title',
  },
    el('div', { class: 'notif-panel__head' },
      el('div', { class: 'notif-panel__heading' },
        el('span', { class: 'notif-panel__sigil', 'aria-hidden': 'true' }, icon('bell')),
        el('div', { class: 'notif-panel__titles' },
          el('p', { class: 'notif-panel__eyebrow' }, 'Летопись ваших ответов'),
          el('h2', { class: 'notif-panel__title', id: 'notifications-title' }, 'Оповещения ',
            el('span', { class: 'notif-panel__count', id: 'notifications-unread-count' }, `${formatInt(unread)} непрочитанных`)),
        ),
      ),
      unread > 0 ? el('button', {
        type: 'button',
        class: 'btn btn-sm btn-outline notif-panel__readall',
        id: 'notifications-read-all',
        'data-action': 'notifications-read-all',
      }, icon('check'), 'Отметить все прочитанными') : null,
    ),
  );
  if (n.loading && !n.loaded && items.length === 0) {
    section.appendChild(el('div', { class: 'notif-state notif-state--loading', role: 'status' },
      el('span', { class: 'spinner' }), el('span', null, 'Заглядываем в почтовую башню…')));
    return section;
  }
  if (n.error && items.length === 0) {
    section.appendChild(el('div', { class: 'notif-state notif-state--error', role: 'alert' },
      el('p', null, 'Не удалось загрузить оповещения. Они не помешают читать ленту и профиль.'),
      el('button', { type: 'button', class: 'btn btn-sm btn-outline', 'data-action': 'notifications-retry' },
        icon('refresh'), 'Повторить')));
    return section;
  }
  if (items.length === 0) {
    section.appendChild(el('div', { class: 'notif-empty' },
      icon('bell'),
      el('p', { class: 'notif-empty__text' }, 'Пока тихо. Здесь появятся ответы на ваши посты.')));
    return section;
  }
  const list = el('ul', { class: 'notif-list', id: 'notifications-list' });
  for (const item of items.slice(0, 100)) list.appendChild(buildNotificationItem(item));
  section.appendChild(list);
  if (n.error) {
    section.appendChild(el('p', { class: 'notif-panel__stale', role: 'status' },
      'Связь ненадолго пропала — показаны последние загруженные оповещения.'));
  }
  return section;
}

function refreshNotificationsUI() {
  updateNotificationsBadge();
  syncWelcomeNotificationsNotice();
  if (!state.user || !state.profile.active || state.profile.status !== 'ready' || state.profile.id !== state.user.id) return;
  const current = document.getElementById('profile-notifications');
  if (current && dom.profileView.contains(current)) current.replaceWith(buildNotificationsPanel());
}

async function loadNotifications({ force = false } = {}) {
  if (!state.user) return;
  if (state.notifications.loading && !force) return;
  const epoch = state.epoch;
  const seq = state.notifications.requestSeq + 1;
  state.notifications.requestSeq = seq;
  state.notifications.loading = true;
  if (!state.notifications.loaded && state.notifications.items.length === 0) refreshNotificationsUI();
  try {
    let rows = await api.listMyNotifications();
    if (epoch !== state.epoch || seq !== state.notifications.requestSeq || !state.user) return;
    if (optimisticAllNotificationsReadAt) {
      if (rows.every((row) => Boolean(row.readAt))) optimisticAllNotificationsReadAt = null;
      else {
        rows = rows.map((row) => (row.readAt ? row : { ...row, readAt: optimisticAllNotificationsReadAt }));
      }
    }
    rows = rows.map((row) => {
      if (row.readAt) {
        optimisticNotificationReads.delete(row.id);
        return row;
      }
      const stamp = optimisticNotificationReads.get(row.id);
      return stamp ? { ...row, readAt: stamp } : row;
    });
    state.notifications.items = Array.isArray(rows) ? rows : [];
    state.notifications.loaded = true;
    state.notifications.error = null;
  } catch (error) {
    if (epoch !== state.epoch || seq !== state.notifications.requestSeq || !state.user) return;
    if (isSessionError(error)) { await handleSessionExpired(); return; }
    state.notifications.error = humanizeError(error, 'generic');
  } finally {
    if (epoch === state.epoch && seq === state.notifications.requestSeq && state.user) {
      state.notifications.loading = false;
      refreshNotificationsUI();
    }
  }
}

async function markAllNotificationsAsRead() {
  const snapshot = state.notifications.items.map((item) => ({ item, readAt: item.readAt }));
  const stamp = new Date().toISOString();
  const affected = snapshot.filter(({ item }) => !item.readAt);
  if (!affected.length) return;
  optimisticAllNotificationsReadAt = stamp;
  for (const { item } of affected) item.readAt = stamp;
  refreshNotificationsUI();
  try {
    await api.markAllNotificationsRead();
  } catch (error) {
    optimisticAllNotificationsReadAt = null;
    for (const { item, readAt } of snapshot) item.readAt = readAt;
    refreshNotificationsUI();
    if (isSessionError(error)) { await handleSessionExpired(); return; }
    showToast('Не удалось отметить все оповещения прочитанными. Попробуйте ещё раз.', { error: true });
  }
}

async function openNotification(id) {
  if (!state.user || !id) return;
  const item = state.notifications.items.find((entry) => entry.id === String(id));
  if (!item) return;
  const wasUnread = !item.readAt;
  const previousReadAt = item.readAt;
  if (!item.locationId || !item.postId) {
    showToast('Ответ пока не загрузился. Возможно, его уже нет в ленте.', { error: true });
    return;
  }
  if (wasUnread) {
    const stamp = new Date().toISOString();
    optimisticNotificationReads.set(item.id, stamp);
    item.readAt = stamp;
    refreshNotificationsUI();
  }
  state.pendingPostJump = { locationId: String(item.locationId), postId: String(item.postId) };
  const target = `#/location/${encodeURIComponent(item.locationId)}`;
  if (location.hash === target) {
    state.pendingPostJump = null;
    handleRouteChange();
  } else {
    location.hash = target;
  }
  if (!wasUnread) return;
  try {
    await api.markNotificationRead(id);
  } catch (error) {
    optimisticNotificationReads.delete(item.id);
    item.readAt = previousReadAt;
    refreshNotificationsUI();
    if (isSessionError(error)) { await handleSessionExpired(); return; }
    showToast('Не удалось отметить ответ прочитанным. Попробуйте ещё раз.', { error: true });
  }
}

function updateUserChip() {
  if (!state.user || !dom.userChip) return;
  const name = state.myProfile?.displayName || state.user.displayName || 'Участник';
  const username = state.myProfile?.username || null;
  if (dom.userName) dom.userName.textContent = name;
  const unread = unreadNotificationsCount();
  const alert = unread > 0 ? `Оповещения: ${unread} непрочитанных. ` : '';
  dom.userChip.title = `${alert}${username ? `Открыть профиль: ${name} (@${username})` : `Открыть профиль: ${name}`}`;
  dom.userChip.setAttribute('aria-label', `${alert}${username ? `Мой профиль: ${name}, @${username}` : `Мой профиль: ${name}`}`);
}

/**
 * Convenience flag only: the database is authoritative for every privileged
 * action. Until the signed-in member's own profile has loaded with role
 * "admin", all admin-only controls stay hidden.
 */
function isAdmin() {
  return Boolean(state.user && state.myProfile?.role === 'admin');
}

/**
 * UI authorization mirrors for post actions. These only decide which buttons
 * to render: edit_post/delete_post re-check the same rules on the server.
 * state.myProfile is populated exclusively from the signed-in member's own
 * profile row, so an unconfirmed / stale role can never unlock moderation.
 */
function isConfirmedModerator() {
  if (!state.user || !state.myProfile) return false;
  if (state.myProfile.id && String(state.myProfile.id) !== String(state.user.id)) return false;
  return state.myProfile.role === 'admin' || state.myProfile.role === 'moderator';
}

function isOwnPost(post) {
  if (!state.user || !post || post.authorId === null || post.authorId === undefined) return false;
  return String(post.authorId) === String(state.user.id);
}

/** VK / legacy import rows are never editable or deletable from the UI. */
function isProtectedArchivePost(post) {
  if (!post || post.archive) return true;
  if (post.legacyCommentId !== null && post.legacyCommentId !== undefined) return true;
  const source = String(post.source ?? '').trim().toLowerCase();
  return /(^|[_\-\s])(vk|archive|legacy|import|migrat)/i.test(source);
}

function canEditPost(post) {
  return Boolean(state.user && post && !isProtectedArchivePost(post) && isOwnPost(post));
}

function canDeletePost(post) {
  if (!state.user || !post || isProtectedArchivePost(post)) return false;
  return isOwnPost(post) || isConfirmedModerator();
}

/** Show admin-only controls only for a confirmed admin; everyone else keeps them hidden. */
function syncAdminUi() {
  const admin = isAdmin();
  if (dom.newLocationBtn) dom.newLocationBtn.hidden = !admin;
  if (dom.mainCreateBtn) dom.mainCreateBtn.hidden = !admin;
  if (dom.userRole) dom.userRole.textContent = admin ? 'администратор сообщества' : 'участник сообщества';
}

/** Store the member's own public card (no e-mail ever reaches this object). */
function applyOwnProfile(profile) {
  if (!state.user || !profile || profile.id !== state.user.id) return;
  const previousRole = state.myProfile?.role || 'member';
  // Profile edits send only name/nickname; keep the already confirmed role
  // when the constructed response omits it.
  const role = profile.role === undefined ? previousRole : normalizeRole(profile.role);
  // Profile edits may omit avatar_url in their constructed response: keep the
  // already confirmed own photo in that case, but accept an explicit new value.
  const previousAvatarUrl = state.myProfile?.avatarUrl ?? state.user?.avatarUrl ?? null;
  const avatarUrl = profile.avatarUrl === undefined ? trustedAvatarData(previousAvatarUrl) : trustedAvatarData(profile.avatarUrl);
  state.myProfile = {
    id: profile.id,
    displayName: profile.displayName || state.user.displayName || 'Участник',
    username: profile.username || null,
    createdAt: profile.createdAt || null,
    role,
    avatarUrl,
  };
  // Invalidate an older background fetch so it cannot overwrite a fresh save.
  state.myProfileSeq += 1;
  state.user.displayName = state.myProfile.displayName;
  state.user.avatarUrl = avatarUrl;
  if (dom.userAvatar) {
    dom.userAvatar.dataset.tone = String(toneFor(state.user.id || state.user.displayName));
    renderAvatar(dom.userAvatar, state.user.displayName, avatarUrl);
  }
  updateUserChip();
  syncAdminUi();
  // The confirmed role can arrive after #zones was already painted: reveal or
  // remove admin-only create/state controls in place, without changing data.
  if (state.zones?.active && state.zones.loaded && ((previousRole === 'admin') !== (role === 'admin'))) {
    if (!isAdmin() && state.zones.admin?.dialogOpen) closeZoneAdminDialog();
    renderZones();
  }
  // The admin role often arrives after #/members/ was already painted. Refresh
  // the directory in place so tabs and moderation controls appear only once
  // the confirmed role is known, and load the private moderation list then.
  if (state.directory.active) {
    if (isAdmin()) {
      renderMembersDirectory();
      if (!state.directory.moderatedLoaded && !state.directory.moderatedLoading && !state.directory.moderatedError) {
        void loadModeratedDirectory(state.directory.requestId, state.epoch);
      }
    } else {
      renderMembersDirectory();
    }
  }
  if (role !== previousRole && state.user && state.selectedId && !state.welcome.active
      && state.ui.renderedFeedLocation === state.selectedId && state.feeds.get(state.selectedId)?.loaded) {
    // The role may arrive after the feed was already painted: refresh the
    // footer affordances in place, preserving an active reply draft and caret.
    renderFeedPreserving({ addedIds: [] });
  }
  if (state.profile.active && state.profile.status === 'ready') {
    // The role may just have arrived after the gallery: refresh the current
    // page so admin affordances appear only now, without a manual reload.
    if (state.profile.id === state.user.id) {
      state.profile.role = role;
      state.profile.avatarUrl = avatarUrl;
    }
    renderProfile();
  }
}

async function loadMyProfile() {
  if (!state.user) return;
  const userId = state.user.id;
  const epoch = state.epoch;
  const seq = ++state.myProfileSeq;
  try {
    const profile = await api.getProfile(userId);
    if (epoch !== state.epoch || seq !== state.myProfileSeq || !state.user || state.user.id !== userId) return;
    if (profile && profile.id === userId) applyOwnProfile(profile);
    else if (!profile) applyOwnProfile({ id: userId, displayName: state.user.displayName, username: null, createdAt: null });
  } catch (error) {
    if (epoch !== state.epoch) return;
    if (isSessionError(error)) await handleSessionExpired();
    // A background profile lookup is an enhancement; the workspace stays usable.
  }
}

function onUserChipClick() {
  if (!state.user) return;
  state.pendingNotificationsScroll = unreadNotificationsCount() > 0;
  const handle = state.myProfile?.username || state.user.id;
  if (!handle) return;
  const target = `#/profile/${encodeURIComponent(handle)}`;
  if (location.hash === target) {
    if (!state.profile.active) handleRouteChange();
    return;
  }
  location.hash = target;
}

function openProfile(handle) {
  if (!state.user) return;
  closePostDialogsForNavigation();
  const clean = String(handle ?? '').trim().slice(0, 80);
  if (!clean) return;
  avatarWorkSeq += 1;
  state.avatar = { busy: false };
  if (state.welcome.active) closeWelcomeView();
  if (state.directory.active) closeDirectoryView();
  if (state.zones.active) closeZonesView();
  state.pendingPostJump = null;
  stopPolling();
  state.selectedId = null;
  state.reply.activePostId = null;
  if (state.ui.catalogOpen) closeCatalog();
  state.profile = createProfileState({
    active: true,
    status: 'loading',
    handle: clean,
    requestId: state.profile.requestId + 1,
  });
  if (!(state.myProfile && (String(clean) === String(state.myProfile.username || state.myProfile.id)))) {
    state.pendingNotificationsScroll = false;
  }
  if (state.locations.loading || state.locations.loaded) renderCatalog();
  syncMainState();
  renderProfile();
  window.scrollTo(0, 0);
  void loadProfile(clean, state.profile.requestId, state.epoch);
}

function retryProfile() {
  if (!state.user || !state.profile.active || !state.profile.handle) return;
  avatarWorkSeq += 1;
  state.avatar = { busy: false };
  const handle = state.profile.handle;
  stopPolling();
  state.profile = createProfileState({
    active: true,
    status: 'loading',
    handle,
    requestId: state.profile.requestId + 1,
  });
  syncMainState();
  renderProfile();
  void loadProfile(handle, state.profile.requestId, state.epoch);
}

async function loadProfile(handle, requestId, epoch) {
  const isCurrent = () => epoch === state.epoch && state.profile.active && state.profile.requestId === requestId;
  try {
    const profile = await api.getProfile(handle);
    if (!isCurrent()) return;
    if (!profile || (profile.status && profile.status !== 'active')) {
      state.profile.status = 'notfound';
      renderProfile();
      syncMainState();
      return;
    }
    state.profile.id = profile.id;
    state.profile.displayName = profile.displayName || 'Участник';
    state.profile.username = profile.username || null;
    state.profile.createdAt = profile.createdAt || null;
    state.profile.role = normalizeRole(profile.role);
    state.profile.avatarUrl = trustedAvatarData(profile.avatarUrl);
    if (state.user && profile.id === state.user.id) applyOwnProfile(profile);
    const characters = await api.listCharacters(profile.id);
    if (!isCurrent()) return;
    state.profile.characters = sortProfileCharacters(
      (Array.isArray(characters) ? characters : []).map((row) => normalizeCharacterRow(row)).filter(Boolean),
    );
    state.profile.status = 'ready';
    state.profile.error = null;
    renderProfile();
    syncMainState();
    if (state.user && state.profile.id === state.user.id) void loadNotifications({ force: true });
  } catch (error) {
    if (!isCurrent()) return;
    if (isSessionError(error)) { await handleSessionExpired(); return; }
    state.profile.status = 'error';
    state.profile.error = humanizeError(error, 'generic');
    renderProfile();
    syncMainState();
  }
}

/** Leave the public profile route: invalidate pending requests and release its DOM. */
function closeProfileView() {
  avatarWorkSeq += 1;
  state.avatar = { busy: false };
  const nextRequestId = (state.profile?.requestId || 0) + 1;
  state.profile = createProfileState({ requestId: nextRequestId });
  if (dom.profileDialog?.open && !state.profileDialog.sending) closeProfileDialog();
  if (dom.characterDialog?.open && !state.characterDialog.sending) closeCharacterDialog();
  if (dom.characterDeleteDialog?.open && !state.characterDelete.sending) closeCharacterDeleteDialog();
  if (dom.profileView) {
    clear(dom.profileView);
    dom.profileView.hidden = true;
  }
}

/* ========================================================================== */
/* Public member directory (#/members/)                                       */
/* ========================================================================== */

function normalizeDirectoryMembers(rows) {
  const out = [];
  const seen = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== 'object') continue;
    const id = row.id === null || row.id === undefined ? '' : String(row.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const name = singleLine(row.displayName ?? '');
    const rawUsername = row.username === null || row.username === undefined ? '' : singleLine(row.username).replace(/^@+/, '');
    const count = Math.max(0, Math.floor(Number(row.characterCount) || 0));
    out.push({
      id,
      displayName: name || 'Участник',
      username: rawUsername || null,
      createdAt: row.createdAt || null,
      characterCount: count,
      role: normalizeRole(row.role),
      avatarUrl: trustedAvatarData(row.avatarUrl),
    });
  }
  return out;
}

function normalizeModeratedRows(rows) {
  const out = [];
  const seen = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== 'object') continue;
    const id = row.id === null || row.id === undefined ? '' : String(row.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const rawUsername = row.username === null || row.username === undefined ? '' : singleLine(row.username).replace(/^@+/, '');
    const status = row.status === 'left' || row.status === 'blocked' ? row.status : 'unknown';
    if (status === 'unknown') continue;
    const reason = typeof row.reason === 'string' ? row.reason.trim() : '';
    out.push({
      id,
      displayName: singleLine(row.displayName ?? '') || 'Участник',
      username: rawUsername || null,
      role: normalizeRole(row.role),
      status,
      reason: reason || null,
      changedAt: row.changedAt || null,
      actorName: singleLine(row.actorName ?? '') || null,
      characterCount: Math.max(0, Math.floor(Number(row.characterCount) || 0)),
    });
  }
  return out;
}

function moderationErrorMessage(error) {
  if (error && (error.sentinel === 'admin_required' || error.message === 'admin_required')) {
    return 'Недостаточно прав для управления участниками.';
  }
  return humanizeError(error, 'generic');
}

function membersCountWord(n) {
  return pluralRu(Math.max(0, Number(n) || 0), ['участник', 'участника', 'участников']);
}

function membersLabel(n) {
  const count = Math.max(0, Number(n) || 0);
  return `${formatInt(count)} ${membersCountWord(count)}`;
}

function openMembersDirectory() {
  if (!state.user) return;
  closePostDialogsForNavigation();
  if (state.profile.active) closeProfileView();
  if (state.welcome.active) closeWelcomeView();
  if (state.zones.active) closeZonesView();
  stopPolling();
  state.pendingPostJump = null;
  state.selectedId = null;
  state.reply.activePostId = null;
  if (state.ui.catalogOpen) closeCatalog();
  const requestId = (state.directory.requestId || 0) + 1;
  state.directory = createDirectoryState({ active: true, status: 'loading', requestId, loading: true });
  if (state.locations.loading || state.locations.loaded) renderCatalog();
  syncMainState();
  renderMembersDirectory();
  window.scrollTo(0, 0);
  void loadMembersDirectory(requestId, state.epoch);
}

function closeDirectoryView() {
  const nextRequestId = (state.directory?.requestId || 0) + 1;
  state.directory = createDirectoryState({ requestId: nextRequestId });
  if (dom.membersView) {
    clear(dom.membersView);
    dom.membersView.hidden = true;
  }
}

async function loadMembersDirectory(requestId, epoch) {
  const isCurrent = () => epoch === state.epoch && state.directory.active && state.directory.requestId === requestId;
  // Confirmed admins also load the private moderation list. It runs in
  // parallel with the public directory and its failure never hides active
  // members. A late-arriving admin role starts the same loader via applyOwnProfile.
  if (isAdmin()) void loadModeratedDirectory(requestId, epoch);
  try {
    const rows = await api.listMembers();
    if (!isCurrent()) return;
    state.directory.items = normalizeDirectoryMembers(rows);
    state.directory.loaded = true;
    state.directory.loading = false;
    state.directory.error = null;
    state.directory.status = 'ready';
    renderMembersDirectory();
    syncMainState();
    if (isAdmin()) {
      if (!state.directory.moderatedLoaded && !state.directory.moderatedLoading && !state.directory.moderatedError) {
        void loadModeratedDirectory(requestId, epoch);
      } else if (state.directory.moderatedLoaded) {
        renderMembersDirectory();
      }
    }
  } catch (error) {
    if (!isCurrent()) return;
    if (isSessionError(error)) { await handleSessionExpired(); return; }
    state.directory.loading = false;
    state.directory.status = 'error';
    state.directory.error = humanizeError(error, 'generic');
    renderMembersDirectory();
    syncMainState();
  }
}

async function loadModeratedDirectory(requestId, epoch) {
  const isCurrent = () => epoch === state.epoch && state.directory.active && state.directory.requestId === requestId;
  if (!isCurrent() || !isAdmin() || state.directory.moderatedLoading) return;
  state.directory.moderatedLoading = true;
  state.directory.moderatedError = null;
  if (state.directory.status === 'ready') renderMembersDirectory();
  try {
    const rows = await api.listModeratedMembers();
    if (!isCurrent()) return;
    state.directory.moderated = normalizeModeratedRows(rows);
    state.directory.moderatedLoaded = true;
    state.directory.moderatedError = null;
  } catch (error) {
    if (!isCurrent()) return;
    if (isSessionError(error)) { await handleSessionExpired(); return; }
    state.directory.moderatedError = moderationErrorMessage(error);
    state.directory.moderatedLoaded = false;
  } finally {
    if (isCurrent()) {
      state.directory.moderatedLoading = false;
      if (state.directory.status === 'ready') {
        renderMembersDirectory();
        syncMainState();
      }
    }
  }
}

/** Server-authoritative refresh after a moderation action; keeps the selected filter. */
function reloadMembersDirectory() {
  if (!state.user || !state.directory.active) return;
  const filter = ['active', 'left', 'blocked'].includes(state.directory.filter) ? state.directory.filter : 'active';
  const requestId = (state.directory.requestId || 0) + 1;
  state.directory = createDirectoryState({ active: true, status: 'loading', requestId, loading: true, filter });
  renderMembersDirectory();
  syncMainState();
  void loadMembersDirectory(requestId, state.epoch);
}

function buildMembersHero(count) {
  const hasCount = typeof count === 'number' && Number.isFinite(count);
  const safeCount = hasCount ? Math.max(0, Math.floor(count)) : 0;
  const counter = hasCount
    ? el('div', { class: 'members-hero__counter', 'aria-label': `${membersLabel(safeCount)} в каталоге сообщества` },
      el('strong', { class: 'members-hero__count-number', id: 'members-count' }, formatInt(safeCount)),
      el('span', { class: 'members-hero__count-label', id: 'members-count-label' }, membersCountWord(safeCount)))
    : null;
  return el('section', {
    class: `members-hero${hasCount ? '' : ' members-hero--plain'}`,
    id: 'members-hero',
    'aria-labelledby': 'members-title',
  },
    el('img', { class: 'members-hero__watermark', src: 'assets/brand/rose-symbol.svg', alt: '', 'aria-hidden': 'true', width: '280', height: '280' }),
    el('div', { class: 'members-hero__inner' },
      el('span', { class: 'members-hero__emblem', 'aria-hidden': 'true' }, icon('users')),
      el('div', { class: 'members-hero__copy' },
        el('p', { class: 'members-hero__eyebrow' }, 'Сообщество The Rescue'),
        el('h1', { class: 'members-hero__title', id: 'members-title', tabindex: '-1' }, 'Участники'),
        el('p', { class: 'members-hero__lead' }, 'Зарегистрированные участники сообщества и их публичные страницы. Загляните в галереи персонажей.'),
      ),
      counter,
    ),
  );
}

function buildMembersMessage({ iconName = 'users', error = false, title, text, retry = false, home = false }) {
  const actions = el('div', { class: 'members-state__actions' });
  if (retry) {
    actions.appendChild(el('button', {
      type: 'button', class: 'btn btn-primary', id: 'members-retry-btn', 'data-action': 'members-retry',
    }, icon('refresh'), 'Повторить'));
  }
  if (home) {
    actions.appendChild(el('a', { class: 'btn btn-outline', href: '#/locations' }, icon('pin'), 'К локациям'));
  }
  return el('div', { class: `main-state members-state${error ? ' members-state--error' : ''}`, role: error ? 'alert' : 'status' },
    el('div', { class: `main-state__ornament${error ? ' main-state__ornament--error' : ''}` }, icon(iconName)),
    el('h2', { class: 'main-state__title' }, title),
    el('p', { class: 'main-state__text' }, text),
    actions.childNodes.length > 0 ? actions : null,
  );
}

function memberMonogram(name) {
  const text = singleLine(name);
  if (!text) return '?';
  const initial = initialOf(text);
  return initial && initial !== '•' ? initial : '?';
}

function buildMemberCard(member) {
  const name = member.displayName || 'Участник';
  const username = member.username || null;
  const handle = username || member.id;
  const joined = formatMemberDate(member.createdAt);
  const admin = isAdmin();
  const canModerate = admin && member.role !== 'admin' && String(member.id) !== String(state.user?.id || '');
  const memberAvatar = el('span', {
    class: 'avatar member-card__avatar',
    'aria-hidden': 'true',
    'data-tone': String(toneFor(member.id || name)),
  });
  renderAvatar(memberAvatar, member.displayName, member.avatarUrl);
  const card = el('a', {
      class: 'member-card',
      href: `#/profile/${encodeURIComponent(handle)}`,
      'data-member-id': member.id,
      'data-member-role': member.role || 'member',
    },
      memberAvatar,
      el('span', { class: 'member-card__body' },
        el('span', { class: 'member-card__name' }, name),
        el('span', {
          class: `member-card__username${username ? '' : ' member-card__username--empty'}`,
        }, username ? `@${username}` : 'без публичного ника'),
        joined ? el('span', { class: 'member-card__joined' }, `В сообществе с ${joined}`) : null,
        el('span', { class: 'member-card__foot' },
          el('span', { class: 'member-card__stat' }, icon('quill'), charactersLabel(member.characterCount)),
          el('span', { class: 'member-card__arrow', 'aria-hidden': 'true' }, '→'),
        ),
      ),
    );
  if (!canModerate) return el('li', { class: 'members-grid__item' }, card);
  return el('li', { class: 'members-grid__item members-grid__item--manage' },
    card,
    el('div', { class: 'member-admin-actions', role: 'group', 'aria-label': `Действия администратора: ${name}` },
      el('button', {
        type: 'button',
        class: 'btn btn-sm btn-outline member-mod-action member-mod-action--remove',
        'data-action': 'remove-member',
        'data-member-id': member.id,
        'aria-label': `Снять участника ${name} с платформы`,
        title: `Снять участника ${name} с платформы`,
      }, icon('door'), el('span', null, 'Снять с платформы')),
      el('button', {
        type: 'button',
        class: 'btn btn-sm member-mod-action member-mod-action--blacklist',
        'data-action': 'blacklist-member',
        'data-member-id': member.id,
        'aria-label': `Внести ${name} в чёрный список`,
        title: `Внести ${name} в чёрный список`,
      }, icon('ban'), el('span', null, 'Чёрный список')),
    ),
  );
}

function buildModeratedMemberCard(member) {
  const name = member.displayName || 'Участник';
  const username = member.username || null;
  const isLeft = member.status === 'left';
  const statusLabel = isLeft ? 'Покинул проект' : 'Чёрный список';
  const when = formatNotificationTime(member.changedAt);
  const meta = el('div', { class: 'member-mod-meta' });
  if (when) meta.appendChild(el('span', { class: 'member-mod-meta__item' }, `Изменено: ${when}`));
  if (member.actorName) meta.appendChild(el('span', { class: 'member-mod-meta__item' }, `Администратор: ${member.actorName}`));
  const body = el('div', { class: 'member-card__body member-card__body--moderated' },
    el('span', { class: 'member-card__name' }, name),
    el('span', { class: `member-card__username${username ? '' : ' member-card__username--empty'}` },
      username ? `@${username}` : 'без публичного ника'),
    el('span', { class: `member-status-badge member-status-badge--${member.status}` },
      icon(isLeft ? 'door' : 'ban'), el('span', null, statusLabel)),
    member.reason
      ? el('blockquote', { class: 'member-moderation-reason' },
        el('span', { class: 'member-moderation-reason__label' }, 'Комментарий администрации'),
        el('span', { class: 'member-moderation-reason__text' }, member.reason))
      : null,
    meta.childNodes.length ? meta : null,
    el('span', { class: 'member-card__foot member-card__foot--moderated' },
      el('span', { class: 'member-card__stat' }, icon('quill'), charactersLabel(member.characterCount))),
  );
  const article = el('article', {
    class: `member-card member-card--moderated member-card--${member.status}`,
    'data-member-id': member.id,
    'data-member-status': member.status,
    'aria-label': `${name}: ${statusLabel}`,
  },
    el('div', { class: 'member-card__top' },
      el('span', {
        class: 'avatar member-card__avatar',
        'aria-hidden': 'true',
        'data-tone': String(toneFor(member.id || name)),
      }, memberMonogram(member.displayName)),
      body,
    ),
  );
  if (isLeft) {
    article.appendChild(el('div', { class: 'member-admin-actions member-admin-actions--moderated', role: 'group', 'aria-label': `Действия администратора: ${name}` },
      el('button', {
        type: 'button',
        class: 'btn btn-sm btn-primary member-mod-action member-mod-action--restore',
        'data-action': 'restore-member',
        'data-member-id': member.id,
        'aria-label': `Вернуть доступ участника ${name} на платформу`,
        title: `Вернуть доступ участника ${name} на платформу`,
      }, icon('door'), el('span', null, 'Вернуть доступ')),
      el('button', {
        type: 'button',
        class: 'btn btn-sm member-mod-action member-mod-action--blacklist',
        'data-action': 'blacklist-member',
        'data-member-id': member.id,
        'aria-label': `Внести ${name} в чёрный список`,
        title: `Внести ${name} в чёрный список`,
      }, icon('ban'), el('span', null, 'В чёрный список')),
    ));
  } else {
    article.appendChild(el('p', { class: 'member-moderation-permanent' },
      icon('ban'), el('span', null, 'Без возможности вернуться')));
  }
  return el('li', { class: `members-grid__item${isLeft ? ' members-grid__item--manage' : ''}` }, article);
}

function buildMembersFilterTabs(d) {
  const leftCount = d.moderated.filter((m) => m.status === 'left').length;
  const blockedCount = d.moderated.filter((m) => m.status === 'blocked').length;
  const countFor = (key) => {
    if (key === 'active') return d.items.length;
    if (!d.moderatedLoaded) return '…';
    return key === 'left' ? leftCount : blockedCount;
  };
  const tabs = [
    { key: 'active', label: 'Участники', icon: 'users' },
    { key: 'left', label: 'Снятые с платформы', icon: 'door' },
    { key: 'blocked', label: 'Чёрный список', icon: 'ban' },
  ];
  const wrap = el('div', { class: 'members-filter', role: 'tablist', 'aria-label': 'Разделы участников для администратора' });
  for (const tab of tabs) {
    const selected = d.filter === tab.key;
    wrap.appendChild(el('button', {
      type: 'button',
      class: `members-filter__tab${selected ? ' is-active' : ''}`,
      id: `members-filter-${tab.key}`,
      role: 'tab',
      'aria-selected': selected ? 'true' : 'false',
      'aria-controls': 'members-filter-panel',
      tabindex: selected ? '0' : '-1',
      'data-action': 'members-filter',
      'data-filter': tab.key,
    }, icon(tab.icon), el('span', { class: 'members-filter__label' }, tab.label),
    el('span', { class: 'members-filter__count', 'data-count': String(countFor(tab.key)) }, String(countFor(tab.key)))));
  }
  return wrap;
}

function buildModeratedErrorBanner(message) {
  return el('div', { class: 'members-moderated-error', id: 'moderated-members-error', role: 'alert' },
    icon('alert'),
    el('div', { class: 'members-moderated-error__copy' },
      el('p', { class: 'members-moderated-error__title' }, 'Не удалось загрузить снятых и заблокированных участников'),
      el('p', { class: 'members-moderated-error__text' }, message || 'Проверьте подключение к интернету и попробуйте ещё раз.'),
    ),
    el('button', {
      type: 'button', class: 'btn btn-sm btn-outline', id: 'moderated-members-retry-btn', 'data-action': 'moderated-retry',
    }, icon('refresh'), 'Повторить'),
  );
}

function buildModeratedDirectoryContent(d) {
  if (d.moderatedError) return null;
  if (d.moderatedLoading || !d.moderatedLoaded) {
    return el('p', { class: 'members-loading', id: 'moderated-members-loading', role: 'status', 'aria-live': 'polite' },
      el('span', { class: 'spinner spinner--oxblood', 'aria-hidden': 'true' }),
      el('span', null, 'Загружаем список модерации…'));
  }
  const rows = d.moderated.filter((member) => member.status === d.filter);
  if (rows.length === 0) {
    const isLeft = d.filter === 'left';
    return el('div', { class: 'members-moderated-empty', id: 'moderated-members-empty', role: 'status' },
      el('span', { class: 'members-moderated-empty__icon', 'aria-hidden': 'true' }, icon(isLeft ? 'door' : 'ban')),
      el('h2', { class: 'members-moderated-empty__title' }, isLeft ? 'Снятых участников пока нет' : 'Чёрный список пуст'),
      el('p', { class: 'members-moderated-empty__text' }, isLeft
        ? 'Здесь появятся участники, доступ которых приостановлен. Они смогут вернуться самостоятельно или получить доступ обратно по решению администратора.'
        : 'Здесь появятся участники, доступ которых закрыт навсегда. Восстановить их через платформу нельзя.'),
    );
  }
  const title = d.filter === 'left' ? 'Снятые с платформы' : 'Чёрный список';
  const list = el('ul', {
    class: 'members-grid members-grid--moderated',
    id: 'moderated-members-grid',
    'aria-label': `${title}: ${rows.length}`,
  });
  for (const member of rows) list.appendChild(buildModeratedMemberCard(member));
  return list;
}

function renderMembersDirectory() {
  const container = dom.membersView;
  if (!container) return;
  clear(container);
  const d = state.directory;
  if (!state.user || !d.active) {
    container.hidden = true;
    return;
  }
  container.hidden = false;
  document.title = 'Участники — The Rescue';
  const admin = isAdmin();
  if (d.status === 'ready') {
    container.appendChild(buildMembersHero(d.items.length));
    if (admin) container.appendChild(buildMembersFilterTabs(d));
    if (admin && d.moderatedError) container.appendChild(buildModeratedErrorBanner(d.moderatedError));
    if (admin && d.filter !== 'active') {
      const panel = el('div', { id: 'members-filter-panel', role: 'tabpanel', 'aria-labelledby': `members-filter-${d.filter}`, class: 'members-filter-panel' });
      const content = buildModeratedDirectoryContent(d);
      if (content) panel.appendChild(content);
      container.appendChild(panel);
      return;
    }
    // Regular members keep the original plain active-card list with no
    // administrative tabpanel hooks; only the confirmed admin gets tab semantics.
    const activeWrap = admin
      ? el('div', { id: 'members-filter-panel', role: 'tabpanel', 'aria-labelledby': 'members-filter-active' })
      : el('div', { class: 'members-active-list' });
    if (d.items.length === 0) {
      activeWrap.appendChild(buildMembersMessage({
        iconName: 'users',
        title: 'В каталоге участников пока пусто',
        text: 'Здесь появятся зарегистрированные участники сообщества.',
        home: true,
      }));
      container.appendChild(activeWrap);
      return;
    }
    const list = el('ul', {
      class: 'members-grid',
      id: 'members-grid',
      'aria-label': `Участники сообщества: ${membersLabel(d.items.length)}`,
    });
    for (const member of d.items) list.appendChild(buildMemberCard(member));
    activeWrap.appendChild(list);
    container.appendChild(activeWrap);
    return;
  }
  if (d.status === 'error') {
    container.appendChild(buildMembersHero(null));
    container.appendChild(buildMembersMessage({
      iconName: 'alert',
      error: true,
      title: 'Не удалось загрузить участников',
      text: d.error || 'Проверьте подключение к интернету и попробуйте ещё раз.',
      retry: true,
      home: true,
    }));
    return;
  }
  container.appendChild(buildMembersHero(null));
  if (admin) container.appendChild(buildMembersFilterTabs(d));
  container.appendChild(el('p', { class: 'members-loading', role: 'status', 'aria-live': 'polite' },
    el('span', { class: 'spinner spinner--oxblood', 'aria-hidden': 'true' }),
    el('span', null, 'Загружаем участников…')));
  const skeleton = el('ul', { class: 'members-grid members-grid--loading', 'aria-hidden': 'true' });
  for (let i = 0; i < 6; i += 1) skeleton.appendChild(el('li', { class: 'member-skeleton' }));
  container.appendChild(skeleton);
}

function onMembersClick(event) {
  const target = event.target && typeof event.target.closest === 'function' ? event.target.closest('[data-action]') : null;
  if (!target || !dom.membersView.contains(target)) return;
  const action = target.dataset.action;
  if (action === 'members-retry') { openMembersDirectory(); return; }
  if (action === 'members-filter') {
    if (!isAdmin()) return;
    const filter = target.dataset.filter;
    if (!['active', 'left', 'blocked'].includes(filter) || state.directory.filter === filter) return;
    state.directory.filter = filter;
    renderMembersDirectory();
    return;
  }
  if (action === 'moderated-retry') {
    if (!isAdmin() || !state.directory.active || state.directory.moderatedLoading) return;
    state.directory.moderatedError = null;
    void loadModeratedDirectory(state.directory.requestId, state.epoch);
    return;
  }
  if (action === 'remove-member' || action === 'blacklist-member' || action === 'restore-member') {
    event.preventDefault();
    if (!isAdmin()) return;
    const mode = action === 'remove-member' ? 'remove' : (action === 'blacklist-member' ? 'blacklist' : 'restore');
    openMemberModerationDialog(mode, target.dataset.memberId);
  }
}

function onMembersKeydown(event) {
  const keys = ['ArrowLeft', 'ArrowRight', 'Home', 'End'];
  if (!keys.includes(event.key) || !isAdmin()) return;
  const target = event.target && typeof event.target.closest === 'function' ? event.target.closest('[role="tab"][data-action="members-filter"]') : null;
  if (!target || !dom.membersView.contains(target)) return;
  event.preventDefault();
  const order = ['active', 'left', 'blocked'];
  const current = order.indexOf(state.directory.filter);
  let next = current;
  if (event.key === 'Home') next = 0;
  else if (event.key === 'End') next = order.length - 1;
  else if (event.key === 'ArrowRight') next = (current + 1) % order.length;
  else if (event.key === 'ArrowLeft') next = (current - 1 + order.length) % order.length;
  state.directory.filter = order[next];
  renderMembersDirectory();
  const button = document.getElementById(`members-filter-${order[next]}`);
  if (button) button.focus();
}

/* ========================================================================== */
/* Admin member moderation dialog (remove / blacklist / restore)             */
/* ========================================================================== */

const MEMBER_MODERATION_MODES = Object.freeze({
  remove: {
    eyebrow: 'Модерация · приостановка доступа',
    title: 'Снять участника с платформы?',
    intro: (name) => `Профиль участника ${name} будет снят с платформы и скрыт из каталога. Доступ к локациям и общению приостановится, а персонажи и публикации сохранятся. Публичные посты останутся на месте. Участник сможет самостоятельно вернуться кнопкой «Вернуться на платформу» на экране входа, а администратор — восстановить доступ.`,
    warning: '',
    reasonLabel: 'Комментарий для участника и журнала (необязательно)',
    reasonHint: 'До 500 символов. Комментарий увидит участник на экране приостановки доступа; он также сохранится в журнале действий.',
    confirm: 'Снять с платформы',
    busy: 'Снимаем доступ…',
    buttonClass: 'btn btn-danger',
    toast: 'Участник снят с платформы и может вернуться.',
  },
  blacklist: {
    eyebrow: 'Модерация · чёрный список',
    title: 'Внести участника в чёрный список?',
    intro: (name) => `Профиль участника ${name} будет внесён в чёрный список. Доступ к платформе закроется навсегда: участник больше не сможет войти в сообщество, а вернуть его доступ через платформу будет нельзя. Профиль, персонажи и публикации сохранятся в базе, но станут скрыты от сообщества.`,
    warning: 'Это необратимое действие через платформу. После внесения в чёрный список вернуться или восстановить доступ нельзя.',
    reasonLabel: 'Причина для участника и журнала (необязательно)',
    reasonHint: 'До 500 символов. Комментарий увидит участник на экране блокировки; он также сохранится в журнале действий.',
    confirm: 'Внести в чёрный список',
    busy: 'Вносим в чёрный список…',
    buttonClass: 'btn btn-danger',
    toast: 'Участник внесён в чёрный список.',
  },
  restore: {
    eyebrow: 'Модерация · восстановление доступа',
    title: 'Вернуть участника на платформу?',
    intro: (name) => `Доступ участника ${name} будет восстановлен сразу. Профиль снова появится в сообществе, а персонажи и публикации станут доступны участнику и другим членам сообщества.`,
    warning: '',
    reasonLabel: 'Комментарий для журнала действий (необязательно)',
    reasonHint: 'До 500 символов. Комментарий сохранится в журнале модерации и не показывается участнику.',
    confirm: 'Вернуть доступ',
    busy: 'Возвращаем доступ…',
    buttonClass: 'btn btn-primary',
    toast: 'Доступ участника восстановлен.',
  },
});

function findModerationTarget(id) {
  const key = String(id ?? '');
  if (!key) return null;
  const active = state.directory.items.find((member) => String(member.id) === key);
  if (active) return { ...active, status: 'active' };
  const moderated = state.directory.moderated.find((member) => String(member.id) === key);
  return moderated || null;
}

function setModeratedDialogError(text) {
  if (!dom.memberModerationError) return;
  dom.memberModerationError.textContent = text || '';
  dom.memberModerationError.hidden = !text;
}

function updateModerationReasonCount() {
  if (!dom.memberModerationReasonCount || !dom.memberModerationReason) return;
  const length = charLength(dom.memberModerationReason.value);
  dom.memberModerationReasonCount.textContent = `${length} / 500`;
  dom.memberModerationReasonCount.classList.toggle('is-over', length > 500);
}

function onModerationReasonInput() {
  updateModerationReasonCount();
  if (dom.memberModerationError && !dom.memberModerationError.hidden) setModeratedDialogError('');
  if (dom.memberModerationReason) dom.memberModerationReason.removeAttribute('aria-invalid');
}

function setModerationDialogBusy(busy, copy) {
  const dialog = dom.memberModerationDialog;
  const modal = state.moderation;
  setBusy(dom.memberModerationConfirm, busy, copy.busy, copy.confirm);
  if (dom.memberModerationCancel) dom.memberModerationCancel.disabled = busy;
  if (dom.memberModerationClose) dom.memberModerationClose.disabled = busy;
  if (dom.memberModerationReason) dom.memberModerationReason.disabled = busy;
  if (dialog) dialog.dataset.busy = busy ? 'true' : 'false';
  modal.sending = busy;
}

function openMemberModerationDialog(mode, id) {
  const copy = MEMBER_MODERATION_MODES[mode];
  if (!copy || !isAdmin() || !state.user) return;
  const member = findModerationTarget(id);
  if (!member || !member.id) return;
  if (String(member.id) === String(state.user.id)) return;
  if (member.role === 'admin') return;
  if (mode === 'remove' && member.status !== 'active') return;
  if (mode === 'restore' && member.status !== 'left') return;
  if (mode === 'blacklist' && member.status !== 'active' && member.status !== 'left') return;
  if (dom.memberModerationDialog.open) return;
  state.moderation = {
    open: true, mode, memberId: String(member.id), memberName: member.displayName || 'Участник',
    username: member.username || null, sending: false,
  };
  dom.memberModerationEyebrow.textContent = copy.eyebrow;
  dom.memberModerationTitle.textContent = copy.title;
  dom.memberModerationIntro.textContent = copy.intro(member.displayName || 'Участник');
  dom.memberModerationAvatar.textContent = memberMonogram(member.displayName || 'Участник');
  dom.memberModerationAvatar.dataset.tone = String(toneFor(member.id || member.displayName || ''));
  dom.memberModerationName.textContent = member.displayName || 'Участник';
  dom.memberModerationUsername.textContent = member.username ? `@${member.username}` : 'без публичного ника';
  dom.memberModerationWarning.textContent = copy.warning || '';
  dom.memberModerationWarning.hidden = !copy.warning;
  dom.memberModerationReasonLabel.textContent = copy.reasonLabel;
  dom.memberModerationReasonHint.textContent = copy.reasonHint;
  dom.memberModerationReason.value = '';
  dom.memberModerationReason.disabled = false;
  dom.memberModerationReason.removeAttribute('aria-invalid');
  dom.memberModerationReason.setAttribute('aria-invalid', 'false');
  dom.memberModerationReasonCount.classList.remove('is-over');
  updateModerationReasonCount();
  setModeratedDialogError('');
  dom.memberModerationCancel.disabled = false;
  dom.memberModerationClose.disabled = false;
  dom.memberModerationConfirm.className = copy.buttonClass;
  dom.memberModerationConfirm.disabled = false;
  dom.memberModerationConfirm.classList.remove('is-busy');
  dom.memberModerationConfirm.setAttribute('aria-busy', 'false');
  dom.memberModerationConfirm.querySelector('[data-btn-label]').textContent = copy.confirm;
  dom.memberModerationDialog.dataset.mode = mode;
  dom.memberModerationDialog.dataset.memberId = String(member.id);
  dom.memberModerationDialog.dataset.busy = 'false';
  try { dom.memberModerationDialog.showModal(); } catch { state.moderation.open = false; return; }
  try { dom.memberModerationReason.focus({ preventScroll: true }); } catch { /* focus is best-effort */ }
}

function closeMemberModerationDialog({ force = false } = {}) {
  if (state.moderation.sending && !force) return;
  state.moderation = { open: false, mode: null, memberId: null, memberName: '', username: null, sending: false };
  if (dom.memberModerationDialog && dom.memberModerationDialog.open) {
    try { dom.memberModerationDialog.close(); } catch { /* ignore */ }
  }
  if (dom.memberModerationDialog) {
    dom.memberModerationDialog.dataset.busy = 'false';
    delete dom.memberModerationDialog.dataset.mode;
    delete dom.memberModerationDialog.dataset.memberId;
  }
}

async function onModerationSubmit(event) {
  event.preventDefault();
  const modal = state.moderation;
  if (!modal.open || modal.sending) return;
  const copy = MEMBER_MODERATION_MODES[modal.mode];
  if (!copy || !isAdmin() || !state.user) { closeMemberModerationDialog({ force: true }); return; }
  const rawReason = dom.memberModerationReason.value;
  const reason = rawReason.trim();
  if (charLength(reason) > 500) {
    setModeratedDialogError('Комментарий не должен превышать 500 символов.');
    dom.memberModerationReason.setAttribute('aria-invalid', 'true');
    try { dom.memberModerationReason.focus(); } catch { /* ignore */ }
    return;
  }
  const mode = modal.mode;
  const memberId = modal.memberId;
  const epoch = state.epoch;
  setModeratedDialogError('');
  setModerationDialogBusy(true, copy);
  try {
    let updated = null;
    if (mode === 'remove') updated = await api.adminRemoveMember(memberId, reason);
    else if (mode === 'blacklist') updated = await api.adminBlacklistMember(memberId, reason);
    else updated = await api.adminRestoreMember(memberId, reason);
    if (!state.moderation.open || state.moderation.memberId !== memberId || state.moderation.mode !== mode) return;
    if (epoch !== state.epoch) return;
    closeMemberModerationDialog({ force: true });
    showToast(copy.toast);
    // Never guess the new lists locally: re-read both projections from the server.
    reloadMembersDirectory();
  } catch (error) {
    if (epoch !== state.epoch || !state.user) return;
    if (isSessionError(error)) {
      closeMemberModerationDialog({ force: true });
      await handleSessionExpired();
      return;
    }
    if (!state.moderation.open || state.moderation.sending !== true) return;
    setModerationDialogBusy(false, copy);
    setModeratedDialogError(moderationErrorMessage(error));
    try { dom.memberModerationConfirm.focus({ preventScroll: true }); } catch { /* ignore */ }
  }
}

/* ========================================================================== */
/* Welcome page (#/welcome): the threshold of the Twilight World              */
/* ========================================================================== */

const WELCOME_PARAGRAPHS = Object.freeze([
  'Странник, ты стоишь у ворот города, где закат окрашивает шпили в цвет старого вина, а в окнах таверн уже зажигают огни. Здесь не спрашивают, откуда ты пришёл и какую дорогу выбрал. Здесь важны лишь имя, которое ты назовёшь, и история, которую решишь рассказать.',
  'The Rescue — это не просто летопись. Это общий костёр в ночи: каждый приносит свою искру, и вместе мы разгоняем тьму. Примерь судьбу героя или злодея, найди союзников, поспорь с драконом, открой дверь, которой ещё вчера не было, — этот мир достаточно велик, чтобы вместить все наши вымыслы.',
  'Пусть твой путь будет нелёгким, но запоминающимся. Забудь о сомнениях хотя бы на вечер. Сделай вдох, отвори дверь — и войди. Твоя история уже ждёт первой строки.',
]);

function renderWelcome() {
  const container = dom.welcomeView;
  if (!container) return;
  clear(container);
  if (!state.user || !state.welcome.active) {
    container.hidden = true;
    return;
  }
  container.hidden = false;
  const speech = el('div', { class: 'welcome__speech' });
  WELCOME_PARAGRAPHS.forEach((text, index) => {
    speech.appendChild(el('p', {
      class: `welcome__paragraph${index === 0 ? ' welcome__paragraph--first' : ''}`,
    }, text));
  });
  container.appendChild(el('article', {
    class: 'welcome-hero',
    id: 'welcome-hero',
    'aria-labelledby': 'welcome-title',
  },
    el('img', { class: 'welcome-hero__rose', src: 'assets/brand/rose-symbol.svg', alt: '', 'aria-hidden': 'true', width: '420', height: '420' }),
    el('span', { class: 'welcome-hero__quote', 'aria-hidden': 'true' }, '“'),
    el('span', { class: 'welcome__spark welcome__spark--1', 'aria-hidden': 'true' }, '✦'),
    el('span', { class: 'welcome__spark welcome__spark--2', 'aria-hidden': 'true' }, '✧'),
    el('span', { class: 'welcome__spark welcome__spark--3', 'aria-hidden': 'true' }, '✦'),
    el('span', { class: 'welcome__spark welcome__spark--4', 'aria-hidden': 'true' }, '·'),
    el('span', { class: 'welcome__spark welcome__spark--5', 'aria-hidden': 'true' }, '✧'),
    el('div', { class: 'welcome-hero__inner' },
      el('header', { class: 'welcome__head' },
        el('p', { class: 'welcome__eyebrow' },
          el('span', { class: 'welcome__eyebrow-star', 'aria-hidden': 'true' }, '✦'),
          el('span', null, 'THE RESCUE · ПОРОГ СУМЕРЕЧНОГО МИРА')),
        el('h1', { class: 'welcome__title', id: 'welcome-title', tabindex: '-1' }, 'Добро пожаловать'),
        el('div', { class: 'welcome__ornament', 'aria-hidden': 'true' },
          el('span', { class: 'welcome__ornament-line' }),
          icon('spark'),
          el('span', { class: 'welcome__ornament-line' })),
      ),
      speech,
      el('footer', { class: 'welcome__footer' },
        el('p', { class: 'welcome__signature' }, '— хранители летописи The Rescue'),
        el('div', { class: 'welcome__actions' },
          el('a', {
            class: 'btn btn-welcome',
            id: 'welcome-cta',
            href: '#/locations',
            'aria-label': 'Открыть локации — войти в мир The Rescue',
          }, icon('pin'), el('span', null, 'Открыть локации')),
          el('a', { class: 'welcome__secondary', id: 'welcome-members-link', href: '#/members/' },
            el('span', null, 'К участникам'),
            el('span', { class: 'welcome__secondary-arrow', 'aria-hidden': 'true' }, '→')),
        ),
      ),
    ),
  ));
  syncWelcomeNotificationsNotice();
}

function openWelcome() {
  if (!state.user) return;
  closePostDialogsForNavigation();
  if (state.profile.active) closeProfileView();
  if (state.directory.active) closeDirectoryView();
  if (state.zones.active) closeZonesView();
  state.pendingPostJump = null;
  stopPolling();
  state.selectedId = null;
  state.reply.activePostId = null;
  state.ui.renderedFeedLocation = null;
  if (dom.feed) clear(dom.feed);
  if (state.ui.catalogOpen) closeCatalog();
  state.welcome = createWelcomeState({ active: true });
  if (state.locations.loading || state.locations.loaded) renderCatalog();
  syncMainState();
  renderWelcome();
  document.title = 'Добро пожаловать — The Rescue';
  window.scrollTo(0, 0);
  void loadNotifications();
}

function closeWelcomeView() {
  state.welcome = createWelcomeState();
  if (dom.welcomeView) {
    clear(dom.welcomeView);
    dom.welcomeView.hidden = true;
  }
}

function formatMemberDate(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  try {
    return new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' }).format(date);
  } catch {
    return '';
  }
}

function charactersLabel(n) {
  const count = Math.max(0, Number(n) || 0);
  return `${formatInt(count)} ${pluralRu(count, ['персонаж', 'персонажа', 'персонажей'])}`;
}

function buildProfileAvatar(p, own, displayName) {
  const tone = String(toneFor(p.id || displayName));
  const busy = Boolean(own && state.avatar.busy);
  const hasPhoto = Boolean(trustedAvatarData(p.avatarUrl));
  const monogram = el('span', {
    class: 'profile-hero__monogram',
    'aria-hidden': 'true',
    'data-tone': tone,
  });
  renderAvatar(monogram, displayName, p.avatarUrl);
  // Someone else's public page is read-only: a plain photo/monogram, no control.
  if (!own) return monogram;
  const uploadButton = el('button', {
    type: 'button',
    class: `profile-hero__avatar-btn${busy ? ' is-busy' : ''}${hasPhoto ? ' has-photo' : ''}`,
    id: 'profile-avatar-btn',
    'data-action': 'change-avatar',
    'aria-label': 'Изменить аватар профиля',
    title: 'Изменить аватар профиля',
    'aria-busy': busy ? 'true' : 'false',
    disabled: busy ? true : null,
  },
    monogram,
    el('span', { class: 'profile-hero__avatar-overlay', 'aria-hidden': 'true' }, icon('camera')),
    el('span', { class: 'profile-hero__avatar-spinner', 'aria-hidden': 'true' }, el('span', { class: 'spinner spinner--gold' })),
  );
  const removeButton = hasPhoto ? el('button', {
    type: 'button',
    class: 'profile-avatar-remove',
    id: 'profile-avatar-remove-btn',
    'data-action': 'remove-avatar',
    'aria-label': 'Удалить аватар профиля',
    title: 'Удалить аватар профиля',
    disabled: busy ? true : null,
  }, icon('trash')) : null;
  return el('div', { class: 'profile-hero__avatar-wrap', 'data-has-photo': hasPhoto ? 'true' : 'false', 'data-busy': busy ? 'true' : 'false' }, uploadButton, removeButton);
}

function buildProfileHero(p, own) {
  const displayName = p.displayName || 'Участник';
  const username = p.username || null;
  const joined = formatMemberDate(p.createdAt);
  const meta = el('div', { class: 'profile-hero__meta' });
  if (joined) {
    meta.appendChild(el('span', { class: 'profile-hero__meta-item', id: 'profile-joined' },
      icon('users'), el('span', null, `В сообществе с ${joined}`)));
  }
  meta.appendChild(el('span', { class: 'profile-hero__meta-item' },
    icon('quill'), el('span', { id: 'profile-characters-count' }, charactersLabel(p.characters.length))));
  if (p.role === 'admin') {
    meta.appendChild(el('span', {
      class: 'profile-hero__meta-item profile-hero__role-badge', id: 'profile-role-badge',
      title: 'Роль в сообществе: администратор',
    }, icon('spark'), el('span', null, 'Администратор')));
  }
  return el('section', { class: 'profile-hero', id: 'profile-hero', 'aria-labelledby': 'profile-name' },
    el('img', { class: 'profile-hero__watermark', src: 'assets/brand/rose-symbol.svg', alt: '', 'aria-hidden': 'true', width: '310', height: '310' }),
    el('div', { class: 'profile-hero__inner' },
      buildProfileAvatar(p, own, displayName),
      el('div', { class: 'profile-hero__info' },
        el('p', { class: 'profile-hero__eyebrow' }, own ? 'Ваша публичная страница' : 'Участник сообщества'),
        el('h1', { class: 'profile-hero__name', id: 'profile-name', tabindex: '-1' }, displayName),
        el('p', {
          class: `profile-hero__username${username ? '' : ' profile-hero__username--empty'}`,
          id: 'profile-username',
        }, username ? `@${username}` : 'Без публичного ника'),
        meta,
      ),
    ),
  );
}

function buildProfileLoading() {
  const wrap = el('div', { class: 'profile-loading', role: 'status', 'aria-live': 'polite' });
  wrap.appendChild(el('div', { class: 'profile-hero profile-hero--loading' },
    el('img', { class: 'profile-hero__watermark', src: 'assets/brand/rose-symbol.svg', alt: '', 'aria-hidden': 'true', width: '310', height: '310' }),
    el('div', { class: 'profile-hero__inner' },
      el('span', { class: 'profile-hero__monogram profile-hero__monogram--loading', 'aria-hidden': 'true' }, el('span', { class: 'spinner spinner--gold' })),
      el('div', { class: 'profile-hero__info' },
        el('div', { class: 'profile-skeleton profile-skeleton--eyebrow' }),
        el('div', { class: 'profile-skeleton profile-skeleton--title' }),
        el('div', { class: 'profile-skeleton profile-skeleton--line' }),
      ),
    ),
  ));
  const grid = el('div', { class: 'character-gallery character-gallery--loading', 'aria-hidden': 'true' });
  for (let i = 0; i < 8; i += 1) grid.appendChild(el('div', { class: 'character-skeleton' }));
  wrap.appendChild(grid);
  wrap.appendChild(el('span', { class: 'sr-only' }, 'Загружаем профиль…'));
  return wrap;
}

function buildProfileMessage({ iconName = 'users', error = false, title, text, retry = false }) {
  const actions = el('div', { class: 'profile-state__actions' });
  if (retry) {
    actions.appendChild(el('button', { type: 'button', class: 'btn btn-primary', 'data-action': 'profile-retry' },
      icon('refresh'), 'Повторить'));
  }
  actions.appendChild(el('button', { type: 'button', class: `btn ${retry ? 'btn-outline' : 'btn-primary'}`, 'data-action': 'profile-home' },
    icon('pin'), 'На главную'));
  return el('section', { class: `main-state profile-state${error ? ' profile-state--error' : ''}`, role: error ? 'alert' : null },
    el('div', { class: `main-state__ornament${error ? ' main-state__ornament--error' : ''}` }, icon(iconName)),
    el('h1', { class: 'main-state__title' }, title),
    el('p', { class: 'main-state__text' }, text),
    actions,
  );
}

function buildCharacterCard(c, canManage, { otherOwner = false, ownerName = '' } = {}) {
  const id = String(c.id);
  const name = c.name || 'Без имени';
  const ownerHint = otherOwner && ownerName ? ` на странице участника ${ownerName}` : '';
  const hasPortrait = typeof c.avatar === 'string' && /^data:image\/webp;base64,/.test(c.avatar);
  const frame = el('div', { class: 'character-card__frame' },
    hasPortrait
      ? el('img', {
        class: 'character-card__portrait',
        src: c.avatar,
        alt: name,
        loading: 'lazy',
        decoding: 'async',
        width: '256',
        height: '376',
        draggable: 'false',
      })
      : el('div', { class: 'character-card__placeholder', 'aria-hidden': 'true' }, icon('users')),
  );
  const tags = el('div', { class: 'character-card__tags' });
  if (c.race) tags.appendChild(el('span', { class: 'character-chip character-chip--race character-card__race', title: 'Раса' }, c.race));
  if (c.age) tags.appendChild(el('span', { class: 'character-chip character-chip--age character-card__age', title: 'Возраст' }, c.age));
  const body = el('div', { class: 'character-card__body' },
    el('h3', { class: 'character-card__name' }, name),
    tags,
  );
  if (canManage) {
    body.appendChild(el('div', { class: 'character-card__actions' },
      el('button', {
        type: 'button', class: 'btn btn-sm character-card__edit', 'data-action': 'edit-character', 'data-character-id': id,
        'aria-label': `Изменить персонажа ${name}${ownerHint}`,
      }, 'Изменить'),
      el('button', {
        type: 'button', class: 'btn btn-sm btn-ghost character-card__delete', 'data-action': 'delete-character', 'data-character-id': id,
        'aria-label': `Удалить персонажа ${name}${ownerHint}`,
      }, 'Удалить'),
    ));
  }
  return el('li', { class: 'character-card', 'data-character-id': id },
    el('article', { class: 'character-card__inner' }, frame, body));
}

function buildProfileGallery(p, own, canManage = own) {
  const displayName = p.displayName || 'Участник';
  const adminOther = !own && canManage;
  const eyebrow = own ? 'Ваши герои' : (adminOther ? 'Галерея участника · режим администратора' : 'Галерея участника');
  const section = el('section', { class: 'profile-gallery', 'aria-labelledby': 'profile-gallery-title' },
    el('div', { class: 'profile-gallery__head' },
      el('div', null,
        el('p', { class: 'eyebrow' }, eyebrow),
        el('h2', { class: 'profile-gallery__title', id: 'profile-gallery-title' },
          'Персонажи ', el('span', { class: 'profile-gallery__count' }, String(p.characters.length))),
      ),
    ),
  );
  if (p.characters.length === 0) {
    section.appendChild(el('div', { class: 'feed-empty profile-empty' },
      el('div', { class: 'feed-empty__icon', 'aria-hidden': 'true' }, icon('quill')),
      el('h3', { class: 'feed-empty__title' }, own ? 'Здесь появится ваш первый персонаж' : 'Пока без персонажей'),
      el('p', { class: 'feed-empty__text' }, own
        ? 'Нажмите «Добавить персонажа», загрузите портрет и добавьте несколько штрихов — карточка сразу появится в галерее.'
        : (adminOther
          ? `У участника ${displayName} пока нет опубликованных карточек персонажей. Как администратор вы можете добавить первую — она сразу появится в галерее.`
          : 'У этого участника пока нет опубликованных карточек персонажей.')),
      canManage ? el('button', {
        type: 'button', class: 'btn btn-primary', 'data-action': 'add-character',
        'aria-label': adminOther ? `Добавить персонажа на страницу участника ${displayName}` : null,
      }, icon('plus'), 'Добавить персонажа') : null,
    ));
    return section;
  }
  const listLabel = own ? 'Ваши персонажи' : (adminOther ? `Персонажи участника ${displayName}: управление администратора` : `Персонажи: ${displayName}`);
  const list = el('ul', { class: 'character-gallery', id: 'profile-gallery', 'aria-label': listLabel });
  for (const character of p.characters) list.appendChild(buildCharacterCard(character, canManage, { otherOwner: adminOther, ownerName: displayName }));
  section.appendChild(list);
  return section;
}

function buildProfileAdminBar(p) {
  const displayName = p.displayName || 'Участник';
  return el('div', {
    class: 'profile-admin-bar', id: 'profile-admin-bar', role: 'region',
    'aria-label': `Действия администратора на странице участника ${displayName}`,
  },
    el('div', { class: 'profile-admin-bar__copy' },
      el('p', { class: 'profile-admin-bar__title' }, icon('spark'), el('span', null, 'Режим администратора')),
      el('p', { class: 'profile-admin-bar__note' },
        `Вы вошли как администратор. Можно добавлять, редактировать и удалять персонажей на странице участника ${displayName}.`),
    ),
    el('button', {
      type: 'button', class: 'btn btn-primary', id: 'profile-add-character-btn', 'data-action': 'add-character',
      'aria-label': `Добавить персонажа на страницу участника ${displayName}`,
    }, icon('plus'), 'Добавить персонажа'),
  );
}

function renderProfile() {
  const container = dom.profileView;
  if (!container) return;
  const p = state.profile;
  clear(container);
  if (!state.user || !p.active) {
    container.hidden = true;
    return;
  }
  container.hidden = false;
  container.appendChild(el('a', {
    class: 'profile-back-link',
    id: 'profile-back-members',
    href: '#/members/',
    'aria-label': 'Назад к участникам сообщества',
  }, icon('users'), el('span', null, 'Назад к участникам')));
  if (p.status === 'ready') {
    const displayName = p.displayName || 'Участник';
    document.title = `${displayName} — The Rescue`;
    const own = Boolean(state.user && p.id === state.user.id);
    const adminViewingOther = !own && isAdmin();
    const manageCharacters = canManageProfileCharacters();
    container.appendChild(buildProfileHero(p, own));
    if (own) {
      container.appendChild(el('div', { class: 'profile-actions', 'aria-label': 'Управление профилем' },
        el('button', { type: 'button', class: 'btn btn-outline', id: 'profile-edit-btn', 'data-action': 'edit-profile' },
          icon('edit'), 'Редактировать профиль'),
        el('button', { type: 'button', class: 'btn btn-primary', id: 'profile-add-character-btn', 'data-action': 'add-character' },
          icon('plus'), 'Добавить персонажа'),
      ));
      container.appendChild(buildNotificationsPanel());
    } else if (adminViewingOther) {
      container.appendChild(buildProfileAdminBar(p));
    }
    container.appendChild(buildProfileGallery(p, own, manageCharacters));
    if (own && state.pendingNotificationsScroll) {
      state.pendingNotificationsScroll = false;
      window.setTimeout(() => {
        const panel = document.getElementById('profile-notifications');
        if (panel && dom.profileView && !dom.profileView.hidden) {
          panel.scrollIntoView({ block: 'start', inline: 'nearest', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
        }
      }, 80);
    }
    return;
  }
  if (p.status === 'notfound') {
    document.title = 'Профиль не найден — The Rescue';
    container.appendChild(buildProfileMessage({
      iconName: 'users',
      title: 'Профиль не найден',
      text: 'Возможно, ссылка устарела или участник сменил ник. Проверьте адрес или вернитесь к локациям сообщества.',
    }));
    return;
  }
  if (p.status === 'error') {
    document.title = 'Профиль — The Rescue';
    container.appendChild(buildProfileMessage({
      iconName: 'alert',
      error: true,
      title: 'Не удалось загрузить профиль',
      text: p.error || 'Проверьте подключение к интернету и попробуйте ещё раз.',
      retry: true,
    }));
    return;
  }
  document.title = 'Профиль — The Rescue';
  container.appendChild(buildProfileLoading());
}

function onProfileClick(event) {
  const target = event.target.closest('[data-action]');
  if (!target || !dom.profileView.contains(target)) return;
  const action = target.dataset.action;
  if (action === 'profile-home') goHome();
  else if (action === 'profile-retry') retryProfile();
  else if (action === 'edit-profile') openProfileDialog();
  else if (action === 'change-avatar') { event.preventDefault(); onProfileAvatarPick(); }
  else if (action === 'remove-avatar') { event.preventDefault(); void onProfileAvatarRemove(); }
  else if (action === 'add-character') openCharacterDialog({ mode: 'create' });
  else if (action === 'edit-character') openCharacterDialog({ mode: 'edit', id: target.dataset.characterId });
  else if (action === 'delete-character') openCharacterDeleteDialog(target.dataset.characterId);
  else if (action === 'notification-open') { event.preventDefault(); void openNotification(target.dataset.notificationId); }
  else if (action === 'notifications-read-all') { event.preventDefault(); void markAllNotificationsAsRead(); }
  else if (action === 'notifications-retry') { event.preventDefault(); void loadNotifications({ force: true }); }
}

function canManageOwnProfile() {
  return Boolean(state.user && state.profile.active && state.profile.status === 'ready' && state.profile.id === state.user.id);
}

/**
 * Character management is allowed on one's own page and, for a confirmed
 * admin, on any other member's public page. Editing another member's profile
 * name/nickname stays owner-only (canManageOwnProfile).
 */
function canManageProfileCharacters() {
  if (!state.user || !state.profile.active || state.profile.status !== 'ready' || !state.profile.id) return false;
  return state.profile.id === state.user.id || isAdmin();
}

function sortProfileCharacters(list) {
  return [...list].sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0) || String(a.id).localeCompare(String(b.id)));
}

function normalizeCharacterRow(row, fallback = {}) {
  if (!row || typeof row !== 'object') return fallback && fallback.id ? { ...fallback } : null;
  const id = row.id !== null && row.id !== undefined ? String(row.id) : (fallback.id ? String(fallback.id) : '');
  if (!id) return null;
  const rawOrder = row.sort_order !== undefined && row.sort_order !== null
    ? row.sort_order
    : (row.order !== undefined && row.order !== null ? row.order : fallback.order);
  return {
    id,
    name: String(row.name ?? fallback.name ?? ''),
    race: String(row.race ?? fallback.race ?? ''),
    age: String(row.age_label ?? row.age ?? fallback.age ?? ''),
    avatar: String(row.avatar_data ?? row.avatar ?? fallback.avatar ?? ''),
    order: Number.isFinite(Number(rawOrder)) ? Number(rawOrder) : 0,
  };
}

function isUniqueUsernameError(error) {
  if (!error) return false;
  const code = String(error.code || '');
  return error.status === 409 || code === '23505';
}

function friendlyProfileError(error) {
  if (error && error.status === 403) return 'Недостаточно прав для изменения профиля.';
  return humanizeError(error, 'generic');
}

function friendlyCharacterError(error) {
  if (error && error.userMessage) return error.userMessage;
  if (error && error.status === 403) return 'Недостаточно прав для этого действия.';
  if (error && String(error.code || '') === '23514') return 'Некоторые поля заполнены неверно. Проверьте подписи и портрет.';
  return humanizeError(error, 'generic');
}

/* ========================================================================== */
/* Own profile dialog                                                         */
/* ========================================================================== */

function updateProfileCounters() {
  dom.profileDisplayNameCount.textContent = `${formatInt(dom.profileDisplayName.value.length)} / ${formatInt(DISPLAY_NAME_MAX)}`;
  dom.profileUsernameCount.textContent = `${formatInt(dom.profileUsernameInput.value.length)} / ${formatInt(USERNAME_MAX)}`;
}

function clearProfileFormErrors() {
  dom.profileFormError.hidden = true;
  dom.profileFormError.textContent = '';
  setFieldError(dom.profileDisplayName, dom.profileDisplayNameError, '');
  setFieldError(dom.profileUsernameInput, dom.profileUsernameError, '');
}

function openProfileDialog() {
  if (!canManageOwnProfile() || state.profileDialog.open) return;
  clearProfileFormErrors();
  dom.profileDisplayName.value = state.profile.displayName || state.user.displayName || '';
  dom.profileUsernameInput.value = state.profile.username || '';
  updateProfileCounters();
  state.profileDialog.sending = false;
  dom.profileDialogClose.disabled = false;
  dom.profileCancel.disabled = false;
  setBusy(dom.profileSave, false, 'Сохраняем…', 'Сохранить профиль');
  state.profileDialog.open = true;
  if (typeof dom.profileDialog.showModal === 'function') dom.profileDialog.showModal();
  else dom.profileDialog.setAttribute('open', '');
  window.requestAnimationFrame(() => {
    try { dom.profileDisplayName.focus({ preventScroll: true }); } catch { /* ignore */ }
  });
}

function closeProfileDialog() {
  if (state.profileDialog.sending) return;
  state.profileDialog.open = false;
  if (dom.profileDialog.open) dom.profileDialog.close();
  else dom.profileDialog.removeAttribute('open');
}

function onProfileFormInput(event) {
  const target = event.target;
  if (target === dom.profileDisplayName) setFieldError(dom.profileDisplayName, dom.profileDisplayNameError, '');
  else if (target === dom.profileUsernameInput) setFieldError(dom.profileUsernameInput, dom.profileUsernameError, '');
  dom.profileFormError.hidden = true;
  dom.profileFormError.textContent = '';
  updateProfileCounters();
}

/** Lower-case Latin handle; blank means "no public nickname". */
function normalizeUsernameInput(raw) {
  let value = singleLine(raw).toLowerCase().replace(/^@+/, '');
  return value;
}

async function onProfileSubmit(event) {
  event.preventDefault();
  if (state.profileDialog.sending || !canManageOwnProfile()) return;
  clearProfileFormErrors();
  const displayName = singleLine(dom.profileDisplayName.value);
  const username = normalizeUsernameInput(dom.profileUsernameInput.value) || null;
  let valid = true;
  if (!displayName) {
    setFieldError(dom.profileDisplayName, dom.profileDisplayNameError, 'Введите имя для сообщества.');
    valid = false;
  } else if (charLength(displayName) > DISPLAY_NAME_MAX) {
    setFieldError(dom.profileDisplayName, dom.profileDisplayNameError, `Имя не должно превышать ${DISPLAY_NAME_MAX} символов.`);
    valid = false;
  }
  if (username) {
    if (charLength(username) > USERNAME_MAX) {
      setFieldError(dom.profileUsernameInput, dom.profileUsernameError, `Ник не должен превышать ${USERNAME_MAX} символов.`);
      valid = false;
    } else if (!/^[a-z0-9_-]+$/.test(username)) {
      setFieldError(dom.profileUsernameInput, dom.profileUsernameError, 'Ник может содержать только латинские буквы, цифры, дефис и подчёркивание — без пробелов.');
      valid = false;
    }
  }
  if (!valid) {
    const firstInvalid = dom.profileForm.querySelector('[aria-invalid="true"]');
    if (firstInvalid) firstInvalid.focus();
    return;
  }
  dom.profileUsernameInput.value = username || '';
  const epoch = state.epoch;
  const userId = state.user.id;
  const previousUsername = state.profile.username || null;
  state.profileDialog.sending = true;
  setBusy(dom.profileSave, true, 'Сохраняем…', 'Сохранить профиль');
  dom.profileDialogClose.disabled = true;
  dom.profileCancel.disabled = true;
  try {
    const saved = await api.updateOwnProfile(userId, { displayName, username });
    if (epoch !== state.epoch) return;
    const savedName = saved && typeof saved.display_name === 'string' ? singleLine(saved.display_name) : '';
    const newName = savedName || displayName;
    const newUsername = saved && Object.prototype.hasOwnProperty.call(saved, 'username')
      ? (saved.username ? String(saved.username).toLowerCase() : null)
      : username;
    state.user.displayName = newName;
    applyOwnProfile({
      id: userId,
      displayName: newName,
      username: newUsername,
      createdAt: (saved && saved.created_at) || state.profile.createdAt || state.myProfile?.createdAt || null,
      avatarUrl: saved && Object.prototype.hasOwnProperty.call(saved, 'avatar_url') ? trustedAvatarData(saved.avatar_url) : undefined,
    });
    state.profileDialog.sending = false;
    dom.profileDialogClose.disabled = false;
    dom.profileCancel.disabled = false;
    setBusy(dom.profileSave, false, 'Сохраняем…', 'Сохранить профиль');
    if (state.profile.active && state.profile.id === userId) {
      state.profile.displayName = newName;
      state.profile.username = newUsername;
      if (newUsername !== previousUsername) {
        const canonicalHandle = newUsername || userId;
        state.profile.handle = canonicalHandle;
        const nextHash = `#/profile/${encodeURIComponent(canonicalHandle)}`;
        if (location.hash !== nextHash) replaceHashSilently(nextHash);
      }
      renderProfile();
    }
    closeProfileDialog();
    showToast('Профиль сохранён.');
  } catch (error) {
    if (epoch !== state.epoch) return;
    state.profileDialog.sending = false;
    dom.profileDialogClose.disabled = false;
    dom.profileCancel.disabled = false;
    setBusy(dom.profileSave, false, 'Сохраняем…', 'Сохранить профиль');
    if (isSessionError(error)) { await handleSessionExpired(); return; }
    if (isUniqueUsernameError(error)) {
      setFieldError(dom.profileUsernameInput, dom.profileUsernameError, 'Этот ник уже занят. Выберите другой.');
      dom.profileUsernameInput.focus();
    } else {
      dom.profileFormError.textContent = friendlyProfileError(error);
      dom.profileFormError.hidden = false;
    }
  }
}

/* ========================================================================== */
/* Own profile photo: square WebP pipeline, direct-persist, stale-safe        */
/* ========================================================================== */

function avatarFailureMessage(error, fallback) {
  if (error && (error.sentinel === 'invalid_avatar' || error.message === 'invalid_avatar' || error.code === 'invalid_avatar')) return PROFILE_AVATAR_FAILED;
  if (error && error.userMessage) return error.userMessage;
  if (error && (error.sentinel === 'active_member_required' || error.message === 'active_member_required')) {
    return 'Профиль сейчас неактивен. Изменение аватара недоступно.';
  }
  if (error && error.kind === 'network') return 'Не удалось связаться с сервером. Проверьте подключение и попробуйте ещё раз.';
  return fallback;
}

/**
 * Turn any accepted participant photo into a center-cropped 384×384 WebP
 * data URL (q0.80). The output must use the strict prefix/base64 form and fit
 * the backend's 300000-octet cap, otherwise nothing is sent.
 */
async function processProfileAvatarImage(file) {
  const type = String(file && file.type || '').toLowerCase();
  if (!PROFILE_AVATAR_FILE_TYPES.includes(type)) throw userFacingError('Выберите изображение JPEG, PNG, WebP или GIF.');
  if (!file || file.size <= 0) throw userFacingError('Файл пуст. Выберите другое изображение.');
  if (file.size > MAX_AVATAR_FILE_BYTES) throw userFacingError('Файл слишком большой. Максимум — 15 МБ. Выберите изображение поменьше.');
  let dataUrl;
  let image;
  try {
    dataUrl = await readCharacterFile(file);
    image = await loadCharacterImage(dataUrl);
  } catch (error) {
    if (error && error.userMessage) throw error;
    throw userFacingError(PROFILE_AVATAR_FAILED);
  }
  const sourceWidth = image.naturalWidth || image.width;
  const sourceHeight = image.naturalHeight || image.height;
  if (!sourceWidth || !sourceHeight) throw userFacingError('Не удалось определить размер изображения. Выберите другой файл.');
  if (Math.max(sourceWidth, sourceHeight) > MAX_AVATAR_SOURCE_SIDE) throw userFacingError('Изображение слишком большое по размерам. Выберите файл поменьше.');
  const canvas = document.createElement('canvas');
  canvas.width = PROFILE_AVATAR_SIZE;
  canvas.height = PROFILE_AVATAR_SIZE;
  let output = '';
  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('canvas_unavailable');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    // A warm wine backdrop avoids hard black/white fringes on transparent PNGs.
    ctx.fillStyle = '#4d0e1b';
    ctx.fillRect(0, 0, PROFILE_AVATAR_SIZE, PROFILE_AVATAR_SIZE);
    const scale = Math.max(PROFILE_AVATAR_SIZE / sourceWidth, PROFILE_AVATAR_SIZE / sourceHeight);
    const drawWidth = sourceWidth * scale;
    const drawHeight = sourceHeight * scale;
    ctx.drawImage(image, (PROFILE_AVATAR_SIZE - drawWidth) / 2, (PROFILE_AVATAR_SIZE - drawHeight) / 2, drawWidth, drawHeight);
    output = canvas.toDataURL('image/webp', PROFILE_AVATAR_WEBP_QUALITY);
  } catch {
    throw userFacingError(PROFILE_AVATAR_FAILED);
  }
  if (!output || !output.startsWith(AVATAR_DATA_PREFIX)) {
    throw userFacingError('Браузер не смог подготовить аватар в формате WebP. Откройте The Rescue в актуальной версии Chrome, Edge или Firefox.');
  }
  if (output.length > PROFILE_AVATAR_MAX_DATA_LENGTH || !trustedAvatarData(output)) {
    throw userFacingError('Аватар получился слишком большим. Выберите другое изображение.');
  }
  return output;
}

/**
 * Propagate a freshly saved/removed own avatar everywhere it is already on
 * screen, without reloading: topbar, own hero, directory entry, own authored
 * posts/replies in in-memory feeds and own actor rows in notifications.
 */
function applyOwnAvatar(url) {
  if (!state.user) return;
  const userId = String(state.user.id);
  const safe = trustedAvatarData(url);
  state.user.avatarUrl = safe;
  if (state.myProfile) state.myProfile.avatarUrl = safe;
  const ownProfileOpen = Boolean(state.profile.active && state.profile.status === 'ready' && String(state.profile.id) === userId);
  if (ownProfileOpen) state.profile.avatarUrl = safe;
  if (dom.userAvatar) {
    dom.userAvatar.dataset.tone = String(toneFor(state.user.id || state.user.displayName));
    renderAvatar(dom.userAvatar, state.myProfile?.displayName || state.user.displayName || 'Участник', safe);
  }
  let directoryChanged = false;
  for (const member of state.directory.items) {
    if (String(member.id) !== userId) continue;
    if (member.avatarUrl !== safe) { member.avatarUrl = safe; directoryChanged = true; }
  }
  for (const item of state.notifications.items) {
    if (String(item.actorId) === userId && item.actorAvatarUrl !== safe) item.actorAvatarUrl = safe;
  }
  let selectedFeedChanged = false;
  for (const [locationId, feed] of state.feeds) {
    if (!feed || !feed.posts) continue;
    for (const post of feed.posts.values()) {
      if (String(post.authorId) !== userId || post.avatarUrl === safe) continue;
      post.avatarUrl = safe;
      if (String(locationId) === String(state.selectedId)) selectedFeedChanged = true;
    }
  }
  if (directoryChanged && state.directory.active) renderMembersDirectory();
  if (ownProfileOpen) renderProfile();
  if (selectedFeedChanged && state.selectedId && state.ui.renderedFeedLocation === state.selectedId
      && !state.welcome.active && !state.profile.active && !state.directory.active
      && state.feeds.get(state.selectedId)?.loaded) {
    renderFeedPreserving({ addedIds: [] });
  }
  refreshNotificationsUI();
}

function onProfileAvatarPick() {
  if (!canManageOwnProfile() || state.avatar.busy) return;
  const input = dom.profileAvatarInput;
  if (!input) return;
  try {
    input.value = '';
    input.click();
  } catch { /* file picker unavailable */ }
}

async function onProfileAvatarChange() {
  const input = dom.profileAvatarInput;
  const file = input && input.files && input.files[0];
  if (!file || state.avatar.busy) {
    if (input) { try { input.value = ''; } catch { /* ignore */ } }
    return;
  }
  if (!canManageOwnProfile()) {
    if (input) { try { input.value = ''; } catch { /* ignore */ } }
    showToast(PROFILE_AVATAR_FAILED, { error: true });
    return;
  }
  const epoch = state.epoch;
  const userId = String(state.user.id);
  const seq = ++avatarWorkSeq;
  const isCurrent = () => seq === avatarWorkSeq && epoch === state.epoch && state.user && String(state.user.id) === userId;
  state.avatar = { busy: true };
  renderProfile();
  try {
    const data = await processProfileAvatarImage(file);
    if (!isCurrent()) return;
    const saved = await api.updateMyAvatar(data);
    if (!isCurrent()) return;
    if (!saved || String(saved.id) !== userId || !saved.avatarUrl) throw userFacingError(PROFILE_AVATAR_FAILED);
    state.avatar = { busy: false };
    applyOwnAvatar(saved.avatarUrl);
    if (epoch === state.epoch) showToast('Аватар профиля обновлён.');
  } catch (error) {
    if (!isCurrent()) return;
    state.avatar = { busy: false };
    if (isSessionError(error)) { renderProfile(); await handleSessionExpired(); return; }
    renderProfile();
    showToast(avatarFailureMessage(error, PROFILE_AVATAR_FAILED), { error: true });
  } finally {
    // Reset only after the selected File has been fully read/encoded so the
    // same image can be chosen again (change fires for identical value).
    if (input) { try { input.value = ''; } catch { /* ignore */ } }
  }
}

async function onProfileAvatarRemove() {
  if (state.avatar.busy || !canManageOwnProfile()) return;
  const epoch = state.epoch;
  const userId = String(state.user.id);
  const seq = ++avatarWorkSeq;
  const isCurrent = () => seq === avatarWorkSeq && epoch === state.epoch && state.user && String(state.user.id) === userId;
  state.avatar = { busy: true };
  renderProfile();
  try {
    const saved = await api.removeMyAvatar();
    if (!isCurrent()) return;
    if (!saved || String(saved.id) !== userId || saved.avatarUrl !== null) throw userFacingError('Не удалось удалить аватар. Попробуйте ещё раз.');
    state.avatar = { busy: false };
    applyOwnAvatar(null);
    if (epoch === state.epoch) showToast('Аватар профиля удалён.');
  } catch (error) {
    if (!isCurrent()) return;
    state.avatar = { busy: false };
    if (isSessionError(error)) { renderProfile(); await handleSessionExpired(); return; }
    renderProfile();
    showToast(avatarFailureMessage(error, 'Не удалось удалить аватар. Попробуйте ещё раз.'), { error: true });
  }
}

/* ========================================================================== */
/* Character editor: crop/scale to WebP, create, update, confirmed delete     */
/* ========================================================================== */

function userFacingError(message) {
  const error = new Error(message);
  error.userMessage = message;
  return error;
}

function updateCharacterCounters() {
  dom.characterNameCount.textContent = `${formatInt(dom.characterName.value.length)} / ${formatInt(CHARACTER_NAME_MAX)}`;
  dom.characterRaceCount.textContent = `${formatInt(dom.characterRace.value.length)} / ${formatInt(CHARACTER_RACE_MAX)}`;
  dom.characterAgeCount.textContent = `${formatInt(dom.characterAge.value.length)} / ${formatInt(CHARACTER_AGE_MAX)}`;
}

function syncCharacterPreview() {
  const d = state.characterDialog;
  const src = d.avatarData || d.existingAvatar || '';
  const loading = Boolean(d.processing);
  dom.characterPreview.classList.toggle('is-loading', loading);
  dom.characterPreview.dataset.state = loading ? 'loading' : (src ? 'ready' : 'empty');
  dom.characterPreviewLoading.hidden = !loading;
  dom.characterPreviewPlaceholder.hidden = loading || Boolean(src);
  dom.characterPreviewImg.hidden = loading || !src;
  if (src && !loading) {
    if (dom.characterPreviewImg.getAttribute('src') !== src) dom.characterPreviewImg.src = src;
    dom.characterPreviewImg.alt = 'Предпросмотр портрета персонажа';
  } else if (!loading) {
    dom.characterPreviewImg.removeAttribute('src');
  }
}

function syncCharacterSaveState() {
  const d = state.characterDialog;
  const editing = d.mode === 'edit';
  const idleLabel = editing ? 'Сохранить изменения' : 'Добавить персонажа';
  const sendingLabel = editing ? 'Сохраняем…' : 'Добавляем…';
  dom.characterSave.disabled = Boolean(d.sending || d.processing);
  dom.characterSave.classList.toggle('is-busy', Boolean(d.sending));
  dom.characterSave.setAttribute('aria-busy', d.sending ? 'true' : 'false');
  const label = dom.characterSave.querySelector('[data-btn-label]');
  if (label) label.textContent = d.sending ? sendingLabel : idleLabel;
  dom.characterPhoto.disabled = Boolean(d.sending);
  dom.characterDialogClose.disabled = Boolean(d.sending);
  dom.characterCancel.disabled = Boolean(d.sending);
}

function clearCharacterErrors() {
  dom.characterFormError.hidden = true;
  dom.characterFormError.textContent = '';
  setFieldError(dom.characterName, dom.characterNameError, '');
  setFieldError(dom.characterRace, dom.characterRaceError, '');
  setFieldError(dom.characterAge, dom.characterAgeError, '');
  setFieldError(dom.characterPhoto, dom.characterPhotoError, '');
}

function openCharacterDialog({ mode = 'create', id = null } = {}) {
  if (!canManageProfileCharacters() || state.characterDialog.open) return;
  const editing = mode === 'edit';
  const character = editing ? state.profile.characters.find((c) => c.id === String(id)) : null;
  if (editing && !character) return;
  // Capture the gallery owner at open time: an admin acting on another
  // member's page writes to that target profile, never to their own id.
  const ownerId = state.profile.id;
  const ownerName = state.profile.displayName || 'Участник';
  const own = ownerId === state.user.id;
  const previous = state.characterDialog;
  previous.processingSeq = (previous.processingSeq || 0) + 1;
  state.characterDialog = {
    open: true,
    mode: editing ? 'edit' : 'create',
    id: editing ? character.id : null,
    ownerId,
    ownerName,
    own,
    existingAvatar: editing ? (character.avatar || '') : '',
    avatarData: null,
    processing: false,
    processingSeq: previous.processingSeq + 1,
    sending: false,
  };
  dom.characterForm.reset();
  clearCharacterErrors();
  const titleBase = editing ? 'Изменить персонажа' : 'Добавить персонажа';
  dom.characterDialogTitle.textContent = own ? titleBase : `${titleBase} — ${ownerName}`;
  if (dom.characterDialogIntro) {
    dom.characterDialogIntro.textContent = own
      ? 'Карточка появится на вашей публичной странице. Портрет кадрируется по центру в вертикальный формат 256 × 376 и сохраняется в WebP.'
      : `Карточка появится на публичной странице участника ${ownerName}. Портрет кадрируется по центру в вертикальный формат 256 × 376 и сохраняется в WebP.`;
  }
  dom.characterName.value = editing ? character.name : '';
  dom.characterRace.value = editing ? character.race : '';
  dom.characterAge.value = editing ? character.age : '';
  dom.characterPhotoHint.textContent = editing
    ? 'JPEG, PNG, WebP или GIF до 15 МБ. Если не выбирать файл, останется текущий портрет.'
    : 'JPEG, PNG, WebP или GIF до 15 МБ. Портрет кадрируется по центру в формат 256 × 376.';
  updateCharacterCounters();
  syncCharacterPreview();
  syncCharacterSaveState();
  if (typeof dom.characterDialog.showModal === 'function') dom.characterDialog.showModal();
  else dom.characterDialog.setAttribute('open', '');
  window.requestAnimationFrame(() => {
    try { dom.characterName.focus({ preventScroll: true }); } catch { /* ignore */ }
  });
}

function closeCharacterDialog() {
  if (state.characterDialog.sending) return;
  state.characterDialog.processingSeq = (state.characterDialog.processingSeq || 0) + 1;
  state.characterDialog.processing = false;
  state.characterDialog.open = false;
  if (dom.characterDialog.open) dom.characterDialog.close();
  else dom.characterDialog.removeAttribute('open');
}

function onCharacterInput(event) {
  const target = event.target;
  if (target === dom.characterName) setFieldError(dom.characterName, dom.characterNameError, '');
  else if (target === dom.characterRace) setFieldError(dom.characterRace, dom.characterRaceError, '');
  else if (target === dom.characterAge) setFieldError(dom.characterAge, dom.characterAgeError, '');
  else if (target === dom.characterPhoto) return;
  dom.characterFormError.hidden = true;
  dom.characterFormError.textContent = '';
  updateCharacterCounters();
}

function readCharacterFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(userFacingError('Не удалось прочитать файл. Попробуйте выбрать другое изображение.'));
    reader.onabort = () => reject(userFacingError('Чтение файла прервано. Попробуйте ещё раз.'));
    reader.readAsDataURL(file);
  });
}

function loadCharacterImage(src) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.decoding = 'async';
    image.onload = () => resolve(image);
    image.onerror = () => reject(userFacingError('Не удалось открыть изображение. Выберите файл JPEG, PNG, WebP или GIF.'));
    image.src = src;
  });
}

/**
 * Turn any browser-decodable image into a 256×376 center-cropped WebP portrait.
 * The same math as object-fit: cover — fill the frame, crop the overflowing axis.
 */
async function processCharacterImage(file) {
  const dataUrl = await readCharacterFile(file);
  const image = await loadCharacterImage(dataUrl);
  const sourceWidth = image.naturalWidth || image.width;
  const sourceHeight = image.naturalHeight || image.height;
  if (!sourceWidth || !sourceHeight) throw userFacingError('Не удалось определить размер изображения. Попробуйте другой файл.');
  if (Math.max(sourceWidth, sourceHeight) > MAX_AVATAR_SOURCE_SIDE) {
    throw userFacingError('Изображение слишком большое по размерам. Выберите файл поменьше.');
  }
  const canvas = document.createElement('canvas');
  canvas.width = AVATAR_WIDTH;
  canvas.height = AVATAR_HEIGHT;
  let output = '';
  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('canvas_unavailable');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    const scale = Math.max(AVATAR_WIDTH / sourceWidth, AVATAR_HEIGHT / sourceHeight);
    const drawWidth = sourceWidth * scale;
    const drawHeight = sourceHeight * scale;
    ctx.drawImage(image, (AVATAR_WIDTH - drawWidth) / 2, (AVATAR_HEIGHT - drawHeight) / 2, drawWidth, drawHeight);
    output = canvas.toDataURL('image/webp', AVATAR_WEBP_QUALITY);
  } catch {
    throw userFacingError('Не удалось подготовить портрет. Попробуйте другое изображение.');
  }
  if (!output || !output.startsWith('data:image/webp;base64,')) {
    throw userFacingError('Браузер не смог сохранить портрет в формате WebP. Откройте The Rescue в актуальной версии Chrome, Edge или Firefox.');
  }
  if (output.length > MAX_AVATAR_DATA_LENGTH) {
    throw userFacingError('Портрет получился слишком большим. Попробуйте другое изображение.');
  }
  return output;
}

async function onCharacterPhotoChange() {
  const d = state.characterDialog;
  if (!d.open) return;
  const seq = ++d.processingSeq;
  const file = dom.characterPhoto.files && dom.characterPhoto.files[0];
  setFieldError(dom.characterPhoto, dom.characterPhotoError, '');
  d.avatarData = null;
  if (!file) {
    d.processing = false;
    syncCharacterPreview();
    syncCharacterSaveState();
    return;
  }
  const type = String(file.type || '').toLowerCase();
  let problem = '';
  if (!type || !type.startsWith('image/')) {
    problem = 'Выберите файл изображения: JPEG, PNG, WebP или GIF.';
  } else if (file.size <= 0) {
    problem = 'Файл пуст. Выберите другое изображение.';
  } else if (file.size > MAX_AVATAR_FILE_BYTES) {
    const megabytes = (file.size / (1024 * 1024)).toFixed(1).replace('.', ',');
    problem = `Файл слишком большой (${megabytes} МБ). Максимум — 15 МБ. Выберите изображение поменьше.`;
  }
  if (problem) {
    d.processing = false;
    setFieldError(dom.characterPhoto, dom.characterPhotoError, problem);
    syncCharacterPreview();
    syncCharacterSaveState();
    return;
  }
  d.processing = true;
  syncCharacterPreview();
  syncCharacterSaveState();
  try {
    const result = await processCharacterImage(file);
    if (seq !== d.processingSeq || !d.open || state.characterDialog !== d) return;
    d.processing = false;
    d.avatarData = result;
    setFieldError(dom.characterPhoto, dom.characterPhotoError, '');
    syncCharacterPreview();
    syncCharacterSaveState();
  } catch (error) {
    if (seq !== d.processingSeq || !d.open || state.characterDialog !== d) return;
    d.processing = false;
    d.avatarData = null;
    setFieldError(dom.characterPhoto, dom.characterPhotoError, friendlyCharacterError(error));
    syncCharacterPreview();
    syncCharacterSaveState();
  }
}

async function onCharacterSubmit(event) {
  event.preventDefault();
  const d = state.characterDialog;
  if (!d.open || d.sending || d.processing) return;
  if (!canManageProfileCharacters()) { closeCharacterDialog(); return; }
  clearCharacterErrors();
  const name = dom.characterName.value.trim();
  const race = dom.characterRace.value.trim();
  const age = dom.characterAge.value.trim();
  let valid = true;
  if (!name) {
    setFieldError(dom.characterName, dom.characterNameError, 'Введите имя персонажа.');
    valid = false;
  } else if (charLength(name) > CHARACTER_NAME_MAX) {
    setFieldError(dom.characterName, dom.characterNameError, `Имя не должно превышать ${CHARACTER_NAME_MAX} символов.`);
    valid = false;
  }
  if (charLength(race) > CHARACTER_RACE_MAX) {
    setFieldError(dom.characterRace, dom.characterRaceError, `Раса не должна превышать ${CHARACTER_RACE_MAX} символов.`);
    valid = false;
  }
  if (charLength(age) > CHARACTER_AGE_MAX) {
    setFieldError(dom.characterAge, dom.characterAgeError, `Возраст не должен превышать ${CHARACTER_AGE_MAX} символов.`);
    valid = false;
  }
  const avatar = d.avatarData || (d.mode === 'edit' ? d.existingAvatar : '');
  if (!avatar) {
    setFieldError(dom.characterPhoto, dom.characterPhotoError, d.mode === 'edit'
      ? 'Не удалось загрузить портрет. Выберите файл заново.'
      : 'Добавьте портрет персонажа — без него карточка не появится в галерее.');
    valid = false;
  }
  if (!valid) {
    const firstInvalid = dom.characterForm.querySelector('[aria-invalid="true"]');
    if (firstInvalid) firstInvalid.focus();
    return;
  }
  const epoch = state.epoch;
  // Target the captured gallery owner: for an admin on another member's page
  // this is that member's profile id; for the owner it is their own id.
  const targetOwnerId = d.ownerId;
  const targetOwnerName = d.ownerName || 'участник';
  const actingOnOther = targetOwnerId !== state.user.id;
  const editing = d.mode === 'edit';
  const editingId = d.id;
  d.sending = true;
  syncCharacterSaveState();
  try {
    if (!editing) {
      const order = state.profile.characters.reduce((max, c) => Math.max(max, Number(c.order) || 0), 0) + 1;
      const created = await api.createCharacter({ ownerId: targetOwnerId, name, race, age, avatar, order });
      if (epoch !== state.epoch) return;
      const normalized = normalizeCharacterRow(created, { name, race, age, avatar, order });
      if (!normalized || !normalized.id) throw userFacingError('Не удалось сохранить персонажа. Обновите страницу и попробуйте ещё раз.');
      if (state.profile.active && state.profile.id === targetOwnerId) {
        state.profile.characters = sortProfileCharacters([
          ...state.profile.characters.filter((c) => c.id !== normalized.id),
          normalized,
        ]);
        renderProfile();
      }
      d.sending = false;
      syncCharacterSaveState();
      closeCharacterDialog();
    // Contextual gallery confirmations stay a little longer so they can be read
    // (and are not lost behind image decoding/render work after the save).
    showToast(actingOnOther ? `Персонаж добавлен в галерею ${targetOwnerName}.` : 'Персонаж добавлен в галерею.', { duration: 5000 });
    } else {
      const fields = { name, race, age_label: age };
      if (d.avatarData) fields.avatar_data = d.avatarData;
      const updated = await api.updateCharacter(editingId, fields);
      if (epoch !== state.epoch) return;
      if (state.profile.active && state.profile.id === targetOwnerId) {
        state.profile.characters = sortProfileCharacters(state.profile.characters.map((c) => (c.id === editingId
          ? normalizeCharacterRow(updated, { ...c, name, race, age, avatar: fields.avatar_data || c.avatar })
          : c)));
        renderProfile();
      }
      d.sending = false;
      syncCharacterSaveState();
      closeCharacterDialog();
    showToast(actingOnOther ? `Персонаж обновлён в галерее ${targetOwnerName}.` : 'Персонаж обновлён.', { duration: 5000 });
    }
  } catch (error) {
    if (epoch !== state.epoch) return;
    d.sending = false;
    syncCharacterSaveState();
    if (isSessionError(error)) { await handleSessionExpired(); return; }
    dom.characterFormError.textContent = friendlyCharacterError(error);
    dom.characterFormError.hidden = false;
  }
}

function openCharacterDeleteDialog(id) {
  if (!canManageProfileCharacters() || state.characterDelete.open) return;
  const character = state.profile.characters.find((c) => c.id === String(id));
  if (!character) return;
  const ownerId = state.profile.id;
  const ownerName = state.profile.displayName || 'участник';
  const own = ownerId === state.user.id;
  state.characterDelete = { open: true, id: character.id, ownerId, ownerName, own, sending: false };
  dom.characterDeleteText.textContent = own
    ? `Персонаж «${character.name}» и его портрет будут удалены с вашей страницы. Это действие нельзя отменить.`
    : `Персонаж «${character.name}» и его портрет будут удалены со страницы участника ${ownerName}. Это действие нельзя отменить.`;
  dom.characterDeleteError.hidden = true;
  dom.characterDeleteError.textContent = '';
  dom.characterDeleteClose.disabled = false;
  dom.characterDeleteCancel.disabled = false;
  setBusy(dom.characterDeleteConfirm, false, 'Удаляем…', 'Удалить навсегда');
  if (typeof dom.characterDeleteDialog.showModal === 'function') dom.characterDeleteDialog.showModal();
  else dom.characterDeleteDialog.setAttribute('open', '');
  window.requestAnimationFrame(() => {
    try { dom.characterDeleteCancel.focus({ preventScroll: true }); } catch { /* ignore */ }
  });
}

function closeCharacterDeleteDialog() {
  if (state.characterDelete.sending) return;
  state.characterDelete.open = false;
  state.characterDelete.id = null;
  state.characterDelete.ownerId = null;
  if (dom.characterDeleteDialog.open) dom.characterDeleteDialog.close();
  else dom.characterDeleteDialog.removeAttribute('open');
}

async function onCharacterDeleteConfirm() {
  const { id, ownerId, ownerName, own } = state.characterDelete;
  if (!id || !ownerId || state.characterDelete.sending || !canManageProfileCharacters()) return;
  const epoch = state.epoch;
  state.characterDelete.sending = true;
  setBusy(dom.characterDeleteConfirm, true, 'Удаляем…', 'Удалить навсегда');
  dom.characterDeleteClose.disabled = true;
  dom.characterDeleteCancel.disabled = true;
  dom.characterDeleteError.hidden = true;
  dom.characterDeleteError.textContent = '';
  try {
    await api.deleteCharacter(id);
    if (epoch !== state.epoch) return;
    state.characterDelete.sending = false;
    if (state.profile.active && state.profile.id === ownerId) {
      state.profile.characters = state.profile.characters.filter((c) => c.id !== id);
      renderProfile();
    }
    dom.characterDeleteClose.disabled = false;
    dom.characterDeleteCancel.disabled = false;
    setBusy(dom.characterDeleteConfirm, false, 'Удаляем…', 'Удалить навсегда');
    closeCharacterDeleteDialog();
    showToast(own ? 'Персонаж удалён.' : `Персонаж удалён из галереи ${ownerName}.`, { duration: 5000 });
  } catch (error) {
    if (epoch !== state.epoch) return;
    state.characterDelete.sending = false;
    dom.characterDeleteClose.disabled = false;
    dom.characterDeleteCancel.disabled = false;
    setBusy(dom.characterDeleteConfirm, false, 'Удаляем…', 'Удалить навсегда');
    if (isSessionError(error)) { await handleSessionExpired(); return; }
    dom.characterDeleteError.textContent = friendlyCharacterError(error);
    dom.characterDeleteError.hidden = false;
  }
}

/* ========================================================================== */
/* Game zones: legends and meetings outside the map (migration 0011)          */
/* ========================================================================== */

const ZONE_CATEGORY_ICON = Object.freeze({ flashback: 'archive', flashforward: 'spark', episode: 'quill' });
const ZONE_CATEGORY_TAGLINE = Object.freeze({
  flashback: 'Взгляд назад',
  flashforward: 'Взгляд вперёд',
  episode: 'Отдельные истории',
});
const ZONES_DOC_TITLE = 'Игровые зоны — The Rescue';

function zoneIcon(category) {
  return ZONE_CATEGORY_ICON[category] || 'quill';
}

function formatZoneDate(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  try {
    return new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' }).format(date);
  } catch {
    return '';
  }
}

function formatZoneDuration(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const two = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`;
}

function formatZoneBytes(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < 1024) return `${Math.floor(n)} Б`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} КБ`;
  try {
    return `${new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 }).format(n / (1024 * 1024))} МБ`;
  } catch {
    return `${Math.round(n / (1024 * 1024))} МБ`;
  }
}

function syncZonesNav() {
  if (!dom.zonesCount) return;
  const z = state.zones;
  const badge = dom.zonesCount;
  badge.classList.toggle('is-loading', Boolean(z.loading && !z.loaded));
  if (z.loaded) {
    const n = z.items.length;
    badge.textContent = String(n);
    badge.setAttribute('aria-label', `${n} ${pluralRu(n, ['игровая зона', 'игровые зоны', 'игровых зон'])} в архиве`);
  } else if (z.loading) {
    badge.textContent = '…';
    badge.setAttribute('aria-label', 'Игровые зоны загружаются');
  } else if (z.error) {
    badge.textContent = '—';
    badge.setAttribute('aria-label', 'Игровые зоны недоступны');
  } else {
    badge.textContent = '0';
    badge.setAttribute('aria-label', 'Количество игровых зон');
  }
}

/**
 * Zones load independently of the location catalog. A failure or an RLS
 * refusal only paints the gentle retry state inside #zones-view; it never
 * blocks locations, logs the member out or touches state.locations.
 */
async function loadInitialZones({ force = false } = {}) {
  const z = state.zones;
  if (z.loading) return;
  if (z.loaded && !force) return;
  const epoch = state.epoch;
  z.loading = true;
  z.error = null;
  if (z.active && z.mode === 'zone' && z.detail && !z.loaded) {
    z.detail.status = 'waiting';
    z.detail.error = null;
  }
  syncZonesNav();
  if (z.active) renderZones();
  try {
    const items = await api.listGameZones();
    if (epoch !== state.epoch) return;
    z.items = items;
    z.loaded = true;
    z.loading = false;
    z.error = null;
    syncZonesNav();
    if (z.active) {
      if (z.mode === 'directory') renderZones();
      else if (z.mode === 'zone') resolveZoneDetail();
    }
  } catch (error) {
    if (epoch !== state.epoch) return;
    z.loading = false;
    z.loaded = false;
    z.error = humanizeError(error, 'loadZones');
    if (z.active && z.mode === 'zone' && z.detail) {
      z.detail.status = 'error';
      z.detail.error = z.error;
    }
    syncZonesNav();
    if (z.active) renderZones();
  }
}

function openZonesDirectory() {
  if (!state.user) return;
  closePostDialogsForNavigation();
  if (state.profile.active) closeProfileView();
  if (state.directory.active) closeDirectoryView();
  if (state.welcome.active) closeWelcomeView();
  stopPolling();
  state.pendingPostJump = null;
  state.selectedId = null;
  state.reply.activePostId = null;
  state.ui.renderedFeedLocation = null;
  if (state.ui.catalogOpen) closeCatalog();
  const z = state.zones;
  z.detail = createZoneDetailState({ requestId: (z.detail?.requestId || 0) + 1 });
  z.composer = createZoneComposerState();
  z.active = true;
  z.mode = 'directory';
  if (state.locations.loading || state.locations.loaded) renderCatalog();
  syncMainState();
  renderZones();
  window.scrollTo(0, 0);
  if (!z.loaded && !z.loading) void loadInitialZones();
}

function openZoneDetail(routeRef) {
  if (!state.user) return;
  const ref = String(routeRef ?? '').trim();
  if (!ref) return;
  closePostDialogsForNavigation();
  if (state.profile.active) closeProfileView();
  if (state.directory.active) closeDirectoryView();
  if (state.welcome.active) closeWelcomeView();
  stopPolling();
  state.pendingPostJump = null;
  state.selectedId = null;
  state.reply.activePostId = null;
  state.ui.renderedFeedLocation = null;
  if (state.ui.catalogOpen) closeCatalog();
  const z = state.zones;
  const requestId = (z.detail?.requestId || 0) + 1;
  z.detail = createZoneDetailState({ routeRef: ref, status: 'waiting', requestId });
  z.composer = createZoneComposerState();
  z.active = true;
  z.mode = 'zone';
  if (state.locations.loading || state.locations.loaded) renderCatalog();
  syncMainState();
  renderZones();
  window.scrollTo(0, 0);
  if (!z.loaded) {
    if (!z.loading) void loadInitialZones();
  } else {
    resolveZoneDetail();
  }
}

function resolveZoneDetail() {
  const z = state.zones;
  const d = z.detail;
  if (!z.active || z.mode !== 'zone' || !d) return;
  if (!z.loaded) {
    d.status = z.error ? 'error' : 'waiting';
    d.error = z.error || null;
    return;
  }
  const zone = resolveZoneTarget({ view: 'zone', zoneId: d.routeRef, legacyTopicId: /^\d+$/.test(d.routeRef) ? d.routeRef : null }, z.items);
  if (!zone) {
    d.zoneId = null;
    d.status = 'notfound';
    d.error = null;
    d.posts = [];
    renderZones();
    return;
  }
  d.zoneId = zone.id;
  d.routeRef = zone.id;
  const canonical = buildZoneHash(zone.id);
  if (location.hash !== canonical) replaceHashSilently(canonical);
  if (d.status === 'loading' || d.status === 'ready') return;
  d.status = 'loading';
  d.error = null;
  d.posts = [];
  const requestId = d.requestId;
  const epoch = state.epoch;
  renderZones();
  void loadZonePosts(zone.id, requestId, epoch);
}

async function loadZonePosts(zoneId, requestId, epoch) {
  const isCurrent = () => epoch === state.epoch && state.zones.active && state.zones.mode === 'zone'
    && state.zones.detail && state.zones.detail.requestId === requestId && state.zones.detail.zoneId === zoneId;
  try {
    const posts = await api.listGameZonePosts(zoneId);
    if (!isCurrent()) return;
    state.zones.detail.posts = [...posts].sort(createdAsc);
    state.zones.detail.status = 'ready';
    state.zones.detail.error = null;
    hydrateZoneComposer(zoneId, state.zones.detail.posts);
    renderZones();
  } catch (error) {
    if (!isCurrent()) return;
    state.zones.detail.status = 'error';
    state.zones.detail.error = humanizeError(error, 'loadZonePosts');
    renderZones();
  }
}

function retryZonePosts() {
  const z = state.zones;
  const d = z.detail;
  if (!z.active || z.mode !== 'zone' || !d || !d.zoneId) return;
  d.requestId = (d.requestId || 0) + 1;
  d.status = 'loading';
  d.error = null;
  renderZones();
  void loadZonePosts(d.zoneId, d.requestId, state.epoch);
}

/** Leave the zones route: invalidate requests, release the DOM, keep the separate cache. */
function closeZonesView() {
  const z = state.zones;
  if (!z) return;
  closeZoneAdminDialog();
  z.active = false;
  z.mode = null;
  z.detail = createZoneDetailState({ requestId: (z.detail?.requestId || 0) + 1 });
  z.composer = createZoneComposerState();
  z.admin = createZoneAdminState();
  if (dom.zonesView) {
    clear(dom.zonesView);
    dom.zonesView.hidden = true;
  }
}

function onZonesClick(event) {
  const target = event.target;
  if (!target || typeof target.closest !== 'function' || !dom.zonesView) return;
  const filter = target.closest('[data-zone-filter]');
  if (filter && dom.zonesView.contains(filter)) {
    const key = filter.dataset.zoneFilter;
    if (key !== 'all' && !ZONE_CATEGORIES.includes(key)) return;
    if (state.zones.filter !== key) {
      state.zones.filter = key;
      renderZones();
      const next = dom.zonesView.querySelector(`[data-zone-filter="${key}"]`);
      if (next) { try { next.focus({ preventScroll: true }); } catch { /* ignore */ } }
    }
    return;
  }
  const actionEl = target.closest('[data-action]');
  if (!actionEl || !dom.zonesView.contains(actionEl)) return;
  const action = actionEl.dataset.action;
  if (action === 'zones-retry') {
    event.preventDefault();
    void loadInitialZones({ force: true });
  } else if (action === 'zone-posts-retry') {
    event.preventDefault();
    retryZonePosts();
  } else if (action === 'zones-reset-filter') {
    event.preventDefault();
    state.zones.filter = 'all';
    renderZones();
  } else if (action === 'zone-reply-to') {
    event.preventDefault();
    beginZoneReply(actionEl.dataset.postId);
  } else if (action === 'zone-reply-cancel') {
    event.preventDefault();
    cancelZoneReply();
  } else if (action === 'zone-admin-create') {
    event.preventDefault();
    openZoneAdminCreate();
  } else if (action === 'zone-admin-toggle-state') {
    event.preventDefault();
    void toggleZoneAdminState(actionEl.dataset.zoneId || '');
  }
}

/* ---------- Zone composer: new roots and replies, drafts, idempotent retry ---------- */

function activeZoneDraft(composer) {
  return composer.mode === 'reply' ? composer.reply : composer.root;
}

function persistZoneComposerDraft(composer, draft) {
  if (!composer.zoneId) return;
  if (composer.mode === 'reply' && composer.replyToId) zoneDrafts.saveReply(composer.zoneId, composer.replyToId, { text: draft.text, guid: draft.guid });
  else zoneDrafts.saveRoot(composer.zoneId, { text: draft.text, guid: draft.guid });
}

/**
 * Restore this zone's root draft and, when its parent still exists in the
 * freshly loaded feed, the most recent reply draft. Orphan reply drafts are
 * removed by the store; the root draft is never touched by reply switching.
 */
function hydrateZoneComposer(zoneId, posts) {
  const composer = createZoneComposerState({ zoneId });
  const savedRoot = zoneDrafts.loadRoot(zoneId);
  if (savedRoot) {
    let guid = savedRoot.guid;
    if (savedRoot.text.trim() && !guid) {
      guid = uuidv4();
      zoneDrafts.saveRoot(zoneId, { text: savedRoot.text, guid });
    }
    composer.root = { text: savedRoot.text, guid: guid || null };
  }
  const existingIds = new Set((Array.isArray(posts) ? posts : []).map((post) => post.id));
  const savedReply = zoneDrafts.latestReply(zoneId, existingIds);
  if (savedReply) {
    let guid = savedReply.guid;
    if (savedReply.text.trim() && !guid) {
      guid = uuidv4();
      zoneDrafts.saveReply(zoneId, savedReply.parentId, { text: savedReply.text, guid });
    }
    composer.mode = 'reply';
    composer.replyToId = savedReply.parentId;
    composer.reply = { text: savedReply.text, guid: guid || null };
  }
  state.zones.composer = composer;
  return composer;
}

function focusZoneComposer() {
  const input = document.getElementById('zone-composer-input');
  const card = document.getElementById('zone-composer');
  if (!input || !card) return;
  try { card.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'center' }); } catch { /* ignore */ }
  try { input.focus({ preventScroll: true }); } catch { try { input.focus(); } catch { /* ignore */ } }
}

function beginZoneReply(postId) {
  const z = state.zones;
  const d = z.detail;
  const c = z.composer;
  if (!state.user || !z.active || z.mode !== 'zone' || !d || d.status !== 'ready' || !c || !c.zoneId || c.sending) return;
  const parent = d.posts.find((post) => post.id === postId);
  if (!parent) return;
  if (c.mode === 'reply' && c.replyToId === postId) {
    focusZoneComposer();
    return;
  }
  const saved = zoneDrafts.loadReply(c.zoneId, postId);
  let guid = saved?.guid || null;
  if (saved && saved.text.trim() && !guid) {
    guid = uuidv4();
    zoneDrafts.saveReply(c.zoneId, postId, { text: saved.text, guid });
  }
  c.mode = 'reply';
  c.replyToId = postId;
  c.reply = saved ? { text: saved.text, guid } : { text: '', guid: null };
  c.error = null;
  renderZones();
  window.requestAnimationFrame(() => focusZoneComposer());
}

function cancelZoneReply() {
  const c = state.zones.composer;
  if (!c || c.sending || c.mode !== 'reply') return;
  // The root draft lives in c.root (and its own localStorage key) untouched.
  c.mode = 'root';
  c.replyToId = null;
  c.reply = { text: '', guid: null };
  c.error = null;
  renderZones();
  window.requestAnimationFrame(() => focusZoneComposer());
}

function syncZoneComposerControls() {
  const z = state.zones;
  const c = z.composer;
  const input = document.getElementById('zone-composer-input');
  if (!c || !c.zoneId || !input) return;
  const draft = activeZoneDraft(c);
  const max = LIMITS.postMax;
  const len = draft.text.length;
  input.disabled = c.sending;
  const counter = document.getElementById('zone-composer-count');
  if (counter) {
    counter.textContent = `${formatInt(len)} / ${formatInt(max)}`;
    counter.classList.toggle('is-near', len >= max * 0.9 && len < max);
    counter.classList.toggle('is-full', len >= max);
  }
  const error = document.getElementById('zone-composer-error');
  if (error) {
    if (c.error) {
      error.textContent = c.error;
      error.hidden = false;
      input.setAttribute('aria-invalid', 'true');
    } else {
      error.hidden = true;
      error.textContent = '';
      input.removeAttribute('aria-invalid');
    }
  }
  const submit = document.getElementById('zone-composer-submit');
  if (submit) {
    const reply = c.mode === 'reply';
    submit.disabled = Boolean(c.sending) || !draft.text.trim() || draft.text.trim().length > max;
    submit.classList.toggle('is-busy', Boolean(c.sending));
    submit.setAttribute('aria-busy', c.sending ? 'true' : 'false');
    const label = submit.querySelector('[data-btn-label]');
    if (label) label.textContent = c.sending ? (reply ? 'Отправляем ответ…' : 'Публикуем…') : (reply ? 'Опубликовать ответ' : 'Опубликовать пост');
  }
  const cancel = document.getElementById('zone-composer-cancel');
  if (cancel) cancel.disabled = Boolean(c.sending);
  for (const button of dom.zonesView ? dom.zonesView.querySelectorAll('[data-action="zone-reply-to"]') : []) button.disabled = Boolean(c.sending);
}

function onZoneComposerInput(event) {
  const target = event.target;
  if (!target || target.id !== 'zone-composer-input') return;
  const z = state.zones;
  const c = z.composer;
  if (!z.active || z.mode !== 'zone' || !c || !c.zoneId || c.sending) return;
  const draft = activeZoneDraft(c);
  const value = target.value;
  draft.text = value;
  c.error = null;
  // New typed text = new message = new idempotency key. An unchanged draft
  // after a failed request keeps its guid until the user retries or edits it.
  draft.guid = value.trim() ? uuidv4() : null;
  if (value.length > 0) persistZoneComposerDraft(c, draft);
  else if (c.mode === 'reply' && c.replyToId) zoneDrafts.removeReply(c.zoneId, c.replyToId);
  else zoneDrafts.removeRoot(c.zoneId);
  syncZoneComposerControls();
}

function onZoneComposerKeydown(event) {
  const target = event.target;
  if (!target || target.id !== 'zone-composer-input') return;
  const c = state.zones.composer;
  if (!c) return;
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.altKey) {
    event.preventDefault();
    if (c.sending) return;
    const form = document.getElementById('zone-composer-form');
    if (!form) return;
    if (typeof form.requestSubmit === 'function') { try { form.requestSubmit(); } catch { /* handled by validation */ } }
    else void onZoneComposerSubmit({ target: form, preventDefault() {} });
    return;
  }
  if (event.key === 'Escape' && c.mode === 'reply' && !c.sending) {
    event.preventDefault();
    cancelZoneReply();
  }
}

function focusPublishedZonePost(postId) {
  if (!postId) return;
  const target = document.getElementById(`zone-post-${postId}`);
  if (!target) return;
  target.classList.add('is-new');
  try { target.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'center' }); } catch { /* ignore */ }
  try { target.focus({ preventScroll: true }); } catch { try { target.focus(); } catch { /* ignore */ } }
}

async function onZoneComposerSubmit(event) {
  const form = event && event.target;
  if (!form || form.id !== 'zone-composer-form') return;
  event.preventDefault();
  const z = state.zones;
  const d = z.detail;
  const c = z.composer;
  if (!state.user || !z.active || z.mode !== 'zone' || !d || d.status !== 'ready' || !c || !c.zoneId || c.sending) return;
  const draft = activeZoneDraft(c);
  const input = document.getElementById('zone-composer-input');
  if (input) draft.text = input.value;
  const validation = validateZonePostBody(draft.text, LIMITS.postMax);
  if (!validation.ok) {
    c.error = validation.error;
    syncZoneComposerControls();
    if (input) { try { input.focus(); } catch { /* ignore */ } }
    return;
  }
  const mode = c.mode;
  const replyToId = mode === 'reply' ? c.replyToId : null;
  if (mode === 'reply' && !replyToId) {
    c.error = 'Не удалось ответить: сообщение, на которое вы отвечаете, больше недоступно.';
    syncZoneComposerControls();
    return;
  }
  if (!isUuid(draft.guid)) draft.guid = uuidv4();
  const guid = draft.guid;
  const zoneId = c.zoneId;
  persistZoneComposerDraft(c, draft);
  c.sending = true;
  c.error = null;
  syncZoneComposerControls();
  const epoch = state.epoch;
  const detailRequestId = d.requestId;
  const composerRef = c;
  try {
    const saved = await api.publishGameZonePost({ zoneId, body: validation.body, replyToPostId: replyToId, clientGuid: guid });
    if (epoch !== state.epoch) return;
    if (mode === 'reply' && replyToId) zoneDrafts.removeReply(zoneId, replyToId);
    else zoneDrafts.removeRoot(zoneId);
    const live = state.zones;
    const zone = live.items.find((item) => item.id === zoneId) || null;
    const sameComposer = live.composer === composerRef && live.active && live.mode === 'zone'
      && live.detail && live.detail.requestId === detailRequestId && live.detail.zoneId === zoneId;
    let added = false;
    if (sameComposer && live.detail.status === 'ready') {
      const merged = mergeZonePost(live.detail.posts, saved);
      live.detail.posts = merged.posts;
      added = merged.added;
      if (added && zone) zone.commentsCount = (Number(zone.commentsCount) || 0) + 1;
    } else if (zone) {
      const alreadyKnown = live.detail && live.detail.zoneId === zoneId && Array.isArray(live.detail.posts) && live.detail.posts.some((post) => post.id === saved.id);
      if (!alreadyKnown) {
        zone.commentsCount = (Number(zone.commentsCount) || 0) + 1;
        added = true;
      }
    }
    if (sameComposer) {
      composerRef.sending = false;
      composerRef.error = null;
      if (mode === 'reply') {
        composerRef.mode = 'root';
        composerRef.replyToId = null;
        composerRef.reply = { text: '', guid: null };
      } else {
        composerRef.root = { text: '', guid: null };
      }
      renderZones();
      focusPublishedZonePost(saved.id);
    } else if (live.active && live.mode === 'directory') {
      renderZones();
    }
    showToast(mode === 'reply' ? 'Ответ опубликован в игровой зоне.' : 'Пост опубликован в игровой зоне.');
  } catch (error) {
    if (epoch !== state.epoch) return;
    composerRef.sending = false;
    if (isSessionError(error)) {
      await handleSessionExpired();
      return;
    }
    // Keep the exact text and idempotency key: retry replays the same post.
    if (mode === 'reply' && replyToId) zoneDrafts.saveReply(zoneId, replyToId, { text: draft.text, guid: draft.guid });
    else zoneDrafts.saveRoot(zoneId, { text: draft.text, guid: draft.guid });
    if (isZoneClosedError(error)) {
      // The zone was closed by an admin while this composer was open. The RPC
      // rejects new posts/replies; switch the current view to read-only while
      // preserving the private draft for a possible reopen.
      const now = state.zones;
      const closedZone = now.items.find((item) => item.id === zoneId);
      if (closedZone) closedZone.archiveState = 'closed';
      composerRef.error = null;
      if (now.composer === composerRef && now.active && now.mode === 'zone') renderZones();
      showToast(humanizeError(error, 'publish'), { error: true });
      return;
    }
    composerRef.error = humanizeError(error, 'publish');
    if (state.zones.composer === composerRef && state.zones.active && state.zones.mode === 'zone') syncZoneComposerControls();
  }
}

/* ---------- Admin management of game zones (migration 0012) ---------- */

function zoneIsWritable(zone) {
  return Boolean(zone && zone.archiveState === 'open');
}

function isZoneClosedError(error) {
  if (!error) return false;
  const keys = [error.code, error.sentinel, error.message].map((value) => String(value || '').trim().toLowerCase());
  return keys.includes('zone_closed');
}

const ZONE_ADMIN_IDLE = Object.freeze({ category: 'episode', title: '', description: '', guid: null });

function resetZoneAdminDraft() {
  const admin = state.zones?.admin;
  if (!admin) return;
  admin.draft = { ...ZONE_ADMIN_IDLE };
  admin.fieldErrors = { category: null, title: null, description: null };
  admin.sending = false;
  admin.error = null;
  admin.dialogOpen = false;
}

function zoneAdminControls() {
  return {
    dialog: document.getElementById('zone-admin-dialog'),
    form: document.getElementById('zone-admin-form'),
    title: document.getElementById('zone-admin-title-input'),
    description: document.getElementById('zone-admin-description-input'),
    titleCount: document.getElementById('zone-admin-title-count'),
    descriptionCount: document.getElementById('zone-admin-description-count'),
    titleError: document.getElementById('zone-admin-title-error'),
    descriptionError: document.getElementById('zone-admin-description-error'),
    categoryError: document.getElementById('zone-admin-category-error'),
    generalError: document.getElementById('zone-admin-error'),
    submit: document.getElementById('zone-admin-submit'),
    radios: [...document.querySelectorAll('input[name="zone-admin-category"]')],
  };
}

function syncZoneAdminDialog() {
  const admin = state.zones?.admin;
  const ui = zoneAdminControls();
  if (!admin || !ui.form) return;
  const sending = Boolean(admin.sending);
  for (const radio of ui.radios) radio.disabled = sending;
  for (const input of [ui.title, ui.description]) if (input) input.disabled = sending;
  if (ui.titleCount) ui.titleCount.textContent = `${formatInt(ui.title?.value.length || 0)} / ${formatInt(120)}`;
  if (ui.descriptionCount) ui.descriptionCount.textContent = `${formatInt(ui.description?.value.length || 0)} / ${formatInt(5000)}`;
  for (const [key, input, node] of [['title', ui.title, ui.titleError], ['description', ui.description, ui.descriptionError]]) {
    const message = admin.fieldErrors?.[key] || '';
    if (node) { node.textContent = message; node.hidden = !message; }
    if (input) { if (message) input.setAttribute('aria-invalid', 'true'); else input.removeAttribute('aria-invalid'); }
  }
  if (ui.categoryError) {
    ui.categoryError.textContent = admin.fieldErrors?.category || '';
    ui.categoryError.hidden = !admin.fieldErrors?.category;
  }
  if (ui.generalError) {
    ui.generalError.textContent = admin.error || '';
    ui.generalError.hidden = !admin.error;
  }
  if (ui.submit) setBusy(ui.submit, sending, 'Создаём зону…', 'Создать игровую зону');
}

function populateZoneAdminDialog() {
  const admin = state.zones.admin;
  const ui = zoneAdminControls();
  if (!ui.form) return;
  for (const radio of ui.radios) radio.checked = radio.value === admin.draft.category;
  if (ui.title) ui.title.value = admin.draft.title || '';
  if (ui.description) ui.description.value = admin.draft.description || '';
  syncZoneAdminDialog();
}

function openZoneAdminCreate() {
  if (!state.user || !isAdmin() || !state.zones.active || state.zones.mode !== 'directory' || !state.zones.loaded) return;
  const admin = state.zones.admin;
  if (admin.sending || admin.dialogOpen) return;
  resetZoneAdminDraft();
  admin.draft = { ...ZONE_ADMIN_IDLE };
  admin.dialogOpen = true;
  admin.stateError = null;
  populateZoneAdminDialog();
  const dialog = document.getElementById('zone-admin-dialog');
  if (!dialog) return;
  try { dialog.showModal(); } catch { admin.dialogOpen = false; return; }
  window.requestAnimationFrame(() => {
    const title = document.getElementById('zone-admin-title-input');
    if (title) { try { title.focus({ preventScroll: true }); } catch { /* ignore */ } }
  });
}

function closeZoneAdminDialog() {
  const admin = state.zones?.admin;
  if (!admin || admin.sending) return;
  const dialog = document.getElementById('zone-admin-dialog');
  if (dialog && dialog.open) { try { dialog.close(); } catch { /* ignore */ } }
  else resetZoneAdminDraft();
  admin.stateError = null;
}

function onZoneAdminFormInput(event) {
  const admin = state.zones?.admin;
  if (!admin || !admin.dialogOpen || admin.sending) return;
  const target = event.target;
  if (!target) return;
  if (target.name === 'zone-admin-category') {
    admin.draft.category = target.value;
    admin.fieldErrors.category = null;
  } else if (target.id === 'zone-admin-title-input') {
    admin.draft.title = target.value;
    admin.fieldErrors.title = null;
  } else if (target.id === 'zone-admin-description-input') {
    admin.draft.description = target.value;
    admin.fieldErrors.description = null;
  } else {
    return;
  }
  // Any edit after a failed request is a new creation intent: rotate the guid.
  admin.draft.guid = null;
  admin.error = null;
  syncZoneAdminDialog();
}

async function onZoneAdminFormSubmit(event) {
  event.preventDefault();
  if (!state.user || !isAdmin() || !state.zones.active) return;
  const admin = state.zones.admin;
  if (!admin || !admin.dialogOpen || admin.sending) return;
  const ui = zoneAdminControls();
  const rawCategory = ui.radios.find((radio) => radio.checked)?.value || '';
  const rawTitle = ui.title?.value || '';
  const rawDescription = ui.description?.value || '';
  admin.draft.category = rawCategory;
  admin.draft.title = rawTitle;
  admin.draft.description = rawDescription;
  const category = validateZoneAdminCategory(rawCategory);
  const title = validateZoneAdminTitle(rawTitle);
  const description = validateZoneAdminDescription(rawDescription);
  const fieldErrors = { category: category.error, title: title.error, description: description.error };
  if (!category.ok || !title.ok || !description.ok) {
    admin.fieldErrors = fieldErrors;
    admin.error = null;
    admin.draft.guid = null;
    syncZoneAdminDialog();
    if (!category.ok && ui.radios[0]) ui.radios[0].focus();
    else if (!title.ok && ui.title) ui.title.focus();
    else if (!description.ok && ui.description) ui.description.focus();
    return;
  }
  if (!isUuid(admin.draft.guid)) admin.draft.guid = uuidv4();
  const guid = admin.draft.guid;
  admin.sending = true;
  admin.error = null;
  admin.fieldErrors = { category: null, title: null, description: null };
  syncZoneAdminDialog();
  const epoch = state.epoch;
  const adminRef = admin;
  try {
    const saved = await api.createGameZone({ category: category.value, title: title.value, description: description.value, clientGuid: guid });
    if (epoch !== state.epoch) return;
    adminRef.sending = false;
    adminRef.draft.guid = null;
    resetZoneAdminDraft();
    const dialog = document.getElementById('zone-admin-dialog');
    if (dialog && dialog.open) { try { dialog.close(); } catch { /* ignore */ } }
    state.zones.items = mergeGameZone(state.zones.items, saved);
    state.zones.filter = 'all';
    state.zones.error = null;
    adminRef.stateError = null;
    adminRef.highlightId = saved.id;
    syncZonesNav();
    if (state.zones.active) renderZones();
    showToast('Игровая зона создана и открыта для постов.');
    const createdId = saved.id;
    window.requestAnimationFrame(() => {
      const card = document.getElementById(`zone-card-${createdId}`);
      if (!card) return;
      try { card.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'center' }); } catch { /* ignore */ }
      try { card.focus({ preventScroll: true }); } catch { /* ignore */ }
    });
    window.setTimeout(() => {
      if (state.zones?.admin?.highlightId === createdId) state.zones.admin.highlightId = null;
    }, 2600);
  } catch (error) {
    if (epoch !== state.epoch) return;
    adminRef.sending = false;
    if (isSessionError(error)) {
      await handleSessionExpired();
      return;
    }
    // Keep fields and the same client_guid: retrying replays the same zone.
    adminRef.error = humanizeError(error, 'createZone');
    syncZoneAdminDialog();
  }
}

function buildZoneAdminStateButton(zone, { detail = false } = {}) {
  const admin = state.zones.admin;
  const isOpen = zone.archiveState === 'open';
  const target = isOpen ? 'closed' : 'open';
  const busy = admin.stateBusyZoneId === zone.id;
  const composerBusy = !detail && state.zones.mode === 'zone' && Boolean(state.zones.composer?.sending);
  const disabled = busy || composerBusy || (detail && state.zones.composer?.sending);
  const idleLabel = isOpen ? 'Закрыть' : 'Открыть';
  const busyLabel = isOpen ? 'Закрываем…' : 'Открываем…';
  return el('button', {
    type: 'button',
    id: 'zone-admin-toggle-' + zone.id,
    class: `btn btn-sm zone-admin-btn zone-admin-btn--${isOpen ? 'close' : 'open'}${busy ? ' is-busy' : ''}`,
    'data-action': 'zone-admin-toggle-state',
    'data-zone-id': zone.id,
    'data-target-state': target,
    'aria-label': `${idleLabel} игровую зону «${zone.title}»`,
    'aria-busy': busy ? 'true' : 'false',
    disabled: disabled ? true : null,
    title: isOpen ? 'Закрыть зону: новые посты и ответы станут недоступны' : 'Открыть зону для новых постов и ответов',
  },
    el('span', { class: 'spinner spinner--btn', 'aria-hidden': 'true' }),
    icon(isOpen ? 'archive' : 'door', 'icon--idle'),
    el('span', { 'data-btn-label': true }, busy ? busyLabel : idleLabel),
  );
}

function buildZonesAdminDirectoryBar() {
  const admin = state.zones.admin;
  const bar = el('section', { class: 'zones-admin-bar', id: 'zones-admin-bar', 'aria-label': 'Управление игровыми зонами' },
    el('span', { class: 'zones-admin-bar__icon', 'aria-hidden': 'true' }, icon('quill')),
    el('div', { class: 'zones-admin-bar__copy' },
      el('p', { class: 'zones-admin-bar__eyebrow' }, 'Только для администрации'),
      el('p', { class: 'zones-admin-bar__text' }, 'Создавайте новые истории. Закрыть или открыть существующую можно прямо на карточке.'),
    ),
    el('button', { type: 'button', class: 'btn btn-primary zones-admin-bar__create', id: 'new-game-zone-btn', 'data-action': 'zone-admin-create', 'aria-haspopup': 'dialog' },
      icon('plus'), el('span', null, 'Новая игровая зона')),
  );
  if (admin.stateError) {
    bar.appendChild(el('p', { class: 'zones-admin-error', id: 'zones-admin-error', role: 'alert' }, icon('alert'), el('span', null, admin.stateError.message || admin.stateError)));
  }
  return bar;
}

function buildZoneAdminBar(zone) {
  if (!isAdmin()) return null;
  const admin = state.zones.admin;
  const error = admin.stateError && admin.stateError.zoneId === zone.id ? admin.stateError.message : '';
  return el('section', { class: 'zone-admin-bar', id: 'zone-admin-bar', 'data-category': zone.category, 'aria-label': 'Управление игровой зоной' },
    el('span', { class: 'zone-admin-bar__icon', 'aria-hidden': 'true' }, icon('quill')),
    el('div', { class: 'zone-admin-bar__copy' },
      el('p', { class: 'zone-admin-bar__eyebrow' }, 'Управление зоной · для администрации'),
      el('p', { class: 'zone-admin-bar__text' }, zone.archiveState === 'open'
        ? 'Зона открыта: участники могут писать посты и ответы. Закрытие остановит новые публикации, но архив останется доступен для чтения.'
        : 'Зона закрыта для новых публикаций. Откройте её, чтобы участники снова могли писать.'),
    ),
    buildZoneAdminStateButton(zone, { detail: true }),
    error ? el('p', { class: 'zones-admin-error zone-admin-bar__error', role: 'alert' }, icon('alert'), el('span', null, error)) : null,
  );
}

function buildZoneClosedNotice(zone) {
  return el('section', { class: 'zone-closed-notice', id: 'zone-closed-notice', 'data-archive-state': zone.archiveState, 'aria-labelledby': 'zone-closed-title' },
    el('span', { class: 'zone-closed-notice__icon', 'aria-hidden': 'true' }, icon('archive')),
    el('div', { class: 'zone-closed-notice__copy' },
      el('p', { class: 'zone-closed-notice__eyebrow' }, 'Архив для чтения'),
      el('h2', { class: 'zone-closed-notice__title', id: 'zone-closed-title' }, 'Зона закрыта'),
      el('p', { class: 'zone-closed-notice__text' }, 'Зона закрыта. Здесь можно только читать архив.'),
      el('p', { class: 'zone-closed-notice__note' }, 'Новые посты и ответы недоступны. Открыть зону снова может администрация сообщества.'),
    ),
  );
}

async function toggleZoneAdminState(zoneId) {
  if (!state.user || !isAdmin()) return;
  const z = state.zones;
  const admin = z.admin;
  if (!admin || admin.stateBusyZoneId) return;
  const zone = z.items.find((item) => item.id === zoneId);
  if (!zone) return;
  if (z.active && z.mode === 'zone' && z.composer?.sending) return;
  const target = zone.archiveState === 'open' ? 'closed' : 'open';
  admin.stateBusyZoneId = zoneId;
  admin.stateError = null;
  if (z.active) renderZones();
  const epoch = state.epoch;
  const adminRef = admin;
  try {
    const saved = await api.adminSetGameZoneState({ zoneId, archiveState: target });
    if (epoch !== state.epoch) return;
    adminRef.stateBusyZoneId = null;
    adminRef.stateError = null;
    z.items = mergeGameZone(z.items, saved);
    if (z.active) renderZones();
    showToast(saved.archiveState === 'open' ? 'Зона открыта. Участники снова могут писать.' : 'Зона закрыта. Теперь здесь можно только читать.');
    window.requestAnimationFrame(() => {
      const button = document.getElementById(`zone-admin-toggle-${zoneId}`);
      if (!button) return;
      try { button.focus({ preventScroll: true }); } catch { /* ignore */ }
    });
  } catch (error) {
    if (epoch !== state.epoch) return;
    adminRef.stateBusyZoneId = null;
    if (isSessionError(error)) {
      await handleSessionExpired();
      return;
    }
    const message = humanizeError(error, 'setZoneState');
    adminRef.stateError = { zoneId, message };
    if (z.active) renderZones();
    showToast(message, { error: true });
  }
}

function renderZones() {
  const container = dom.zonesView;
  if (!container) return;
  clear(container);
  const z = state.zones;
  if (!state.user || !z.active) {
    container.hidden = true;
    container.removeAttribute('data-mode');
    return;
  }
  container.hidden = false;
  container.dataset.mode = z.mode || '';
  if (z.mode === 'zone') {
    renderZoneStory(container);
    return;
  }
  document.title = ZONES_DOC_TITLE;
  renderZonesDirectory(container);
}

/* ---------- Directory: hero, filter pills and story cards ---------- */

function buildZonesHero(count) {
  const ready = typeof count === 'number';
  const totalLabel = ready ? formatInt(count) : '…';
  const counterLabel = ready ? `${formatInt(count)} ${pluralRu(count, ['игровая зона', 'игровые зоны', 'игровых зон'])} в архиве` : 'Загрузка архива';
  return el('header', { class: 'zones-hero', id: 'zones-hero' },
    el('div', { class: 'zones-hero__glow', 'aria-hidden': 'true' }),
    el('img', { class: 'zones-hero__watermark', src: 'assets/brand/rose-symbol.svg', alt: '', 'aria-hidden': 'true', width: '260', height: '260' }),
    el('div', { class: 'zones-hero__constellation', 'aria-hidden': 'true' },
      el('span', { class: 'zones-hero__orbit zones-hero__orbit--back' }, icon('archive')),
      el('span', { class: 'zones-hero__orbit zones-hero__orbit--forward' }, icon('spark')),
      el('span', { class: 'zones-hero__orbit zones-hero__orbit--episode' }, icon('quill')),
    ),
    el('div', { class: 'zones-hero__content' },
      el('p', { class: 'zones-hero__eyebrow' }, 'ВНЕ КАРТЫ · ИСТОРИИ И ВСТРЕЧИ'),
      el('span', { class: 'zones-hero__badge' }, icon('spark'), el('span', null, 'Игровые зоны')),
      el('h1', { class: 'zones-hero__title', id: 'zones-title' }, 'Игровые зоны'),
      el('p', { class: 'zones-hero__lead' }, 'Легенды и встречи, которым тесно на карте. FlashBack смотрит назад — к истокам; FlashForward — вперёд, в грядущее; Episode собирает отдельные истории.'),
      el('div', { class: 'zones-hero__counter', 'aria-label': counterLabel },
        el('span', { class: 'zones-hero__count-number', id: 'zones-total' }, totalLabel),
        el('span', { class: 'zones-hero__count-label' }, ready ? 'историй вне карты' : 'загружаем архив'),
      ),
    ),
  );
}

function buildZonesLoading() {
  const wrap = el('div', { class: 'zones-loading', id: 'zones-loading', role: 'status', 'aria-live': 'polite' },
    el('div', { class: 'zones-loading__status' },
      el('span', { class: 'spinner spinner--oxblood', 'aria-hidden': 'true' }),
      el('span', null, 'Загружаем игровые зоны…'),
    ),
  );
  const skeleton = el('div', { class: 'zones-grid zones-grid--skeleton', 'aria-hidden': 'true' });
  for (let i = 0; i < 6; i += 1) {
    skeleton.appendChild(el('div', { class: 'zone-skeleton' },
      el('span', { class: 'zone-skeleton__line zone-skeleton__line--badge' }),
      el('span', { class: 'zone-skeleton__line zone-skeleton__line--title' }),
      el('span', { class: 'zone-skeleton__line' }),
      el('span', { class: 'zone-skeleton__line' }),
      el('span', { class: 'zone-skeleton__line zone-skeleton__line--short' }),
    ));
  }
  wrap.appendChild(skeleton);
  return wrap;
}

function buildZonesErrorState(message) {
  return el('div', { class: 'zones-state zones-state--error', id: 'zones-error', role: 'alert' },
    el('div', { class: 'zones-state__ornament' }, icon('alert')),
    el('h2', { class: 'zones-state__title' }, 'Не удалось открыть игровые зоны'),
    el('p', { class: 'zones-state__text' }, message || 'Игровые зоны временно недоступны. Попробуйте обновить.'),
    el('button', { type: 'button', class: 'btn btn-primary', id: 'zones-retry-btn', 'data-action': 'zones-retry' },
      icon('refresh'), el('span', null, 'Повторить')),
  );
}

function buildZonesFilters(counts, active) {
  const bar = el('div', { class: 'zones-toolbar' });
  const filters = el('div', { class: 'zones-filters', role: 'group', 'aria-label': 'Категории игровых зон' });
  const defs = [{ key: 'all', label: 'Все' }, ...ZONE_CATEGORIES.map((key) => ({ key, label: ZONE_CATEGORY_LABELS[key] }))];
  for (const def of defs) {
    const count = counts[def.key] || 0;
    const pressed = active === def.key;
    const button = el('button', {
      type: 'button',
      class: `zone-filter${pressed ? ' is-active' : ''}`,
      'data-zone-filter': def.key,
      'data-filter': def.key,
      'data-category': def.key,
      'aria-pressed': pressed ? 'true' : 'false',
      title: def.key === 'all' ? 'Все игровые зоны' : `${def.label} — ${ZONE_CATEGORY_TAGLINE[def.key]}`,
    },
      el('span', { class: 'zone-filter__glyph', 'aria-hidden': 'true' }, icon(def.key === 'all' ? 'spark' : zoneIcon(def.key))),
      el('span', { class: 'zone-filter__label' }, def.label),
      el('span', { class: 'zone-filter__count' }, String(count)),
    );
    filters.appendChild(button);
  }
  bar.appendChild(filters);
  bar.appendChild(el('p', { class: 'zones-toolbar__hint' }, 'Три главы одной летописи'));
  return bar;
}

function buildZoneCard(zone) {
  const category = ZONE_CATEGORIES.includes(zone.category) ? zone.category : 'episode';
  const label = ZONE_CATEGORY_LABELS[category];
  const statusLabel = zoneArchiveStateLabel(zone.archiveState);
  const excerpt = zoneExcerpt(zone.description, 210);
  const dateText = formatZoneDate(zone.sourceCreatedAt);
  const admin = isAdmin();
  const highlight = Boolean(admin && state.zones.admin.highlightId === zone.id);
  return el('li', { class: `zones-grid__item${admin ? ' zones-grid__item--admin' : ''}` },
    el('a', {
      class: `zone-card${highlight ? ' is-created' : ''}`,
      id: `zone-card-${zone.id}`,
      href: buildZoneHash(zone.id),
      'data-zone-id': zone.id,
      'data-category': category,
      'data-archive-state': zone.archiveState,
      'data-legacy-topic-id': zone.legacyTopicId === null || zone.legacyTopicId === undefined ? null : String(zone.legacyTopicId),
    },
      el('span', { class: 'zone-card__wash', 'aria-hidden': 'true' }),
      el('span', { class: 'zone-card__top' },
        el('span', { class: 'zone-badge zone-badge--category', 'data-category': category },
          el('span', { class: 'zone-badge__glyph', 'aria-hidden': 'true' }, icon(zoneIcon(category))),
          el('span', null, label),
        ),
        statusLabel ? el('span', { class: `zone-status zone-status--${zone.archiveState}` }, icon('archive'), el('span', null, statusLabel)) : null,
      ),
      el('span', { class: 'zone-card__tagline' }, ZONE_CATEGORY_TAGLINE[category]),
      el('h3', { class: 'zone-card__title' }, zone.title),
      el('p', { class: 'zone-card__excerpt' }, excerpt || 'История раскрывается в оригинальном описании.'),
      el('span', { class: 'zone-card__rule', 'aria-hidden': 'true' }),
      el('span', { class: 'zone-card__foot' },
        el('span', { class: 'zone-card__date' },
          el('span', { class: 'zone-card__date-mark', 'aria-hidden': 'true' }, '✦'),
          el('time', { datetime: zone.sourceCreatedAt || null }, dateText || 'Дата не указана'),
        ),
        el('span', { class: 'zone-card__footer-end' },
          el('span', { class: 'zone-card__comments' }, icon('reply'), el('span', null, repliesLabel(zone.commentsCount))),
          el('span', { class: 'zone-card__arrow', 'aria-hidden': 'true' }, icon('chevron')),
        ),
      ),
    ),
    admin ? el('div', { class: 'zone-card__admin', 'data-category': category, 'data-admin-controls': 'zone-card' },
      buildZoneAdminStateButton(zone),
    ) : null,
  );
}

function renderZonesDirectory(container) {
  const z = state.zones;
  container.dataset.status = !z.loaded ? (z.loading ? 'loading' : (z.error ? 'error' : 'idle')) : 'ready';
  container.appendChild(buildZonesHero(z.loaded ? z.items.length : null));
  if (!z.loaded && z.loading) {
    container.appendChild(buildZonesLoading());
    return;
  }
  if (!z.loaded && z.error) {
    container.appendChild(buildZonesErrorState(z.error));
    return;
  }
  if (!z.loaded) {
    container.appendChild(buildZonesLoading());
    return;
  }
  if (z.items.length === 0) {
    container.appendChild(el('div', { class: 'zones-state zones-state--empty', id: 'zones-empty' },
      el('div', { class: 'zones-state__ornament' }, icon('spark')),
      el('h2', { class: 'zones-state__title' }, 'В архиве пока тихо'),
      el('p', { class: 'zones-state__text' }, 'Игровые зоны ещё не открылись. Загляните сюда чуть позже — истории обязательно появятся.'),
    ));
    return;
  }
  const counts = zoneCategoryCounts(z.items);
  const active = ZONE_CATEGORIES.includes(z.filter) ? z.filter : 'all';
  if (isAdmin()) container.appendChild(buildZonesAdminDirectoryBar());
  container.appendChild(buildZonesFilters(counts, active));
  const filtered = filterGameZones(z.items, active);
  const summary = active === 'all'
    ? `Показаны все истории: ${filtered.length} из ${z.items.length}`
    : `${ZONE_CATEGORY_LABELS[active]} · ${ZONE_CATEGORY_TAGLINE[active]} — ${filtered.length} из ${z.items.length}`;
  container.appendChild(el('p', { class: 'zones-result', id: 'zones-filter-summary', 'aria-live': 'polite' }, summary));
  if (filtered.length === 0) {
    container.appendChild(el('div', { class: 'zones-state zones-state--empty', id: 'zones-filter-empty' },
      el('div', { class: 'zones-state__ornament' }, icon('quill')),
      el('h2', { class: 'zones-state__title' }, 'В этой главе пока нет историй'),
      el('p', { class: 'zones-state__text' }, 'Выберите другую категорию или вернитесь ко всем игровым зонам.'),
      el('button', { type: 'button', class: 'btn btn-outline', 'data-action': 'zones-reset-filter' }, 'Показать все'),
    ));
    return;
  }
  const grid = el('ul', { class: 'zones-grid', id: 'zones-grid', 'aria-label': 'Игровые зоны' });
  for (const zone of filtered) grid.appendChild(buildZoneCard(zone));
  container.appendChild(grid);
}

/* ---------- Zone story: dedicated hero, original chronicle, archive ---------- */

function renderZoneStory(container) {
  const z = state.zones;
  const d = z.detail || createZoneDetailState();
  container.dataset.status = d.status;
  const back = el('a', { class: 'zones-back', id: 'zones-back-link', href: '#/zones' },
    el('span', { class: 'zones-back__arrow', 'aria-hidden': 'true' }, '←'),
    el('span', null, ' Все игровые зоны'),
  );
  if (d.status === 'waiting') {
    document.title = 'Игровая зона — The Rescue';
    container.append(back, el('div', { class: 'zones-state zones-state--loading', id: 'zone-loading', role: 'status', 'aria-live': 'polite' },
      el('div', { class: 'zones-state__ornament' }, el('span', { class: 'spinner spinner--oxblood', 'aria-hidden': 'true' })),
      el('h1', { class: 'zones-state__title' }, 'Открываем игровую зону…'),
      el('p', { class: 'zones-state__text' }, 'Ищем историю среди легенд вне карты.'),
    ));
    return;
  }
  if (d.status === 'notfound') {
    document.title = 'Игровая зона не найдена — The Rescue';
    container.append(back, el('div', { class: 'zones-state zones-state--notfound zone-not-found', id: 'zone-not-found', role: 'status' },
      el('div', { class: 'zones-state__ornament' }, icon('archive')),
      el('h1', { class: 'zones-state__title' }, 'Игровая зона не найдена'),
      el('p', { class: 'zones-state__text' }, 'Возможно, ссылка устарела или такой истории нет в архиве. Все легенды и встречи вне карты собраны в отдельном оглавлении.'),
      el('a', { class: 'btn btn-outline zones-state__back-cta', href: '#/zones' }, '← Все игровые зоны'),
    ));
    return;
  }
  if (!d.zoneId || !z.items.some((item) => item.id === d.zoneId)) {
    if (d.status === 'error') {
      document.title = 'Игровая зона — The Rescue';
      container.append(back, buildZonesErrorState(d.error || z.error));
    } else {
      document.title = 'Игровая зона — The Rescue';
      container.append(back, el('div', { class: 'zones-state zones-state--loading', id: 'zone-loading', role: 'status', 'aria-live': 'polite' },
        el('div', { class: 'zones-state__ornament' }, el('span', { class: 'spinner spinner--oxblood', 'aria-hidden': 'true' })),
        el('h1', { class: 'zones-state__title' }, 'Открываем игровую зону…'),
        el('p', { class: 'zones-state__text' }, 'Ищем историю среди легенд вне карты.'),
      ));
    }
    return;
  }
  const zone = z.items.find((item) => item.id === d.zoneId);
  document.title = `${zone.title} — Игровая зона — The Rescue`;
  container.append(back);
  const adminBar = buildZoneAdminBar(zone);
  if (adminBar) container.appendChild(adminBar);
  container.append(buildZoneHero(zone), buildZoneChronicle(zone));
  const writable = zoneIsWritable(zone);
  const composer = d.status === 'ready' && writable && z.composer && z.composer.zoneId === zone.id ? buildZoneComposer(zone, d, z.composer) : null;
  if (composer) container.appendChild(composer);
  else if (d.status === 'ready' && !writable) container.appendChild(buildZoneClosedNotice(zone));
  container.appendChild(buildZoneArchive(zone, d));
  if (composer) syncZoneComposerControls();
}

function buildZoneComposer(zone, d, c) {
  const category = ZONE_CATEGORIES.includes(zone.category) ? zone.category : 'episode';
  const reply = c.mode === 'reply';
  const draft = activeZoneDraft(c);
  const max = LIMITS.postMax;
  const parent = reply ? d.posts.find((post) => post.id === c.replyToId) || null : null;
  const titleId = 'zone-composer-title';
  const canSend = !c.sending && draft.text.trim().length > 0 && draft.text.trim().length <= max;
  const section = el('section', {
    class: `zone-composer${reply ? ' zone-composer--reply' : ''}${c.sending ? ' is-sending' : ''}`,
    id: 'zone-composer',
    'data-category': category,
    'data-mode': reply ? 'reply' : 'root',
    'data-zone-id': zone.id,
    'aria-labelledby': titleId,
  });
  section.appendChild(el('header', { class: 'zone-composer__head' },
    el('span', { class: 'zone-composer__icon', 'aria-hidden': 'true' }, icon(reply ? 'reply' : 'quill')),
    el('div', { class: 'zone-composer__titles' },
      el('p', { class: 'zone-composer__eyebrow' }, reply ? 'Продолжить историю · ответ' : 'Продолжить историю'),
      el('h2', { class: 'zone-composer__title', id: titleId }, reply ? 'Ответить в хронике' : 'Поделиться постом'),
      el('p', { class: 'zone-composer__sub' }, reply
        ? `Ответ появится в хронике игровой зоны «${zone.title}» и будет связан с выбранным сообщением.`
        : `Новый пост появится в хронике этой игровой зоны — «${zone.title}».`),
    ),
  ));
  if (reply && parent) {
    section.appendChild(el('div', { class: 'zone-composer__target', id: 'zone-composer-target' },
      el('span', { class: 'zone-composer__target-icon', 'aria-hidden': 'true' }, icon('reply')),
      el('div', { class: 'zone-composer__target-copy' },
        el('p', { class: 'zone-composer__target-label' }, 'Ответ для ', el('strong', { id: 'zone-composer-target-name' }, parent.authorName)),
        el('p', { class: 'zone-composer__target-quote' }, zoneExcerpt(parent.body, 180) || 'Текст исходного сообщения недоступен.'),
        el('p', { class: 'zone-composer__target-origin' }, parent.archive ? 'Сообщение из архива VK' : 'Пост The Rescue'),
      ),
      el('button', {
        type: 'button', class: 'zone-composer__cancel', id: 'zone-composer-cancel', 'data-action': 'zone-reply-cancel',
        disabled: c.sending ? true : null, 'aria-label': `Отменить ответ для ${parent.authorName}`,
      }, icon('close'), el('span', null, 'Отмена')),
    ));
  }
  const counter = el('span', { class: 'zone-composer__counter', id: 'zone-composer-count', 'aria-live': 'polite' }, `${formatInt(draft.text.length)} / ${formatInt(max)}`);
  counter.classList.toggle('is-near', draft.text.length >= max * 0.9 && draft.text.length < max);
  counter.classList.toggle('is-full', draft.text.length >= max);
  section.appendChild(el('form', { class: 'zone-composer__form', id: 'zone-composer-form', novalidate: true },
    el('label', { class: 'sr-only', for: 'zone-composer-input' }, reply ? 'Текст ответа в игровой зоне' : 'Текст нового поста в игровой зоне'),
    el('textarea', {
      class: 'zone-composer__input',
      id: 'zone-composer-input',
      name: 'zone-post-body',
      rows: '5',
      maxlength: String(max),
      placeholder: reply ? 'Напишите ответ в хронике…' : 'Напишите продолжение истории…',
      'aria-describedby': 'zone-composer-hint zone-composer-count',
      disabled: c.sending ? true : null,
      'aria-invalid': c.error ? 'true' : null,
      spellcheck: 'true',
      autocomplete: 'off',
    }, draft.text),
    el('div', { class: 'zone-composer__foot' },
      el('div', { class: 'zone-composer__meta' },
        counter,
        el('span', { class: 'zone-composer__hint', id: 'zone-composer-hint' }, icon('spark'),
          el('span', null, reply ? 'Черновик ответа сохраняется автоматически' : 'Черновик сохраняется автоматически')),
      ),
      el('div', { class: 'zone-composer__actions' },
        el('button', {
          type: 'submit', class: `btn btn-primary zone-composer__submit${c.sending ? ' is-busy' : ''}`, id: 'zone-composer-submit',
          'aria-busy': c.sending ? 'true' : 'false', disabled: canSend ? null : true,
        },
          el('span', { class: 'spinner spinner--btn', 'aria-hidden': 'true' }),
          icon('send', 'icon--idle'),
          el('span', { 'data-btn-label': true }, c.sending ? (reply ? 'Отправляем ответ…' : 'Публикуем…') : (reply ? 'Опубликовать ответ' : 'Опубликовать пост')),
        ),
      ),
    ),
    el('p', { class: 'form-error zone-composer__error', id: 'zone-composer-error', role: 'alert', hidden: c.error ? null : true }, c.error || ''),
  ));
  return section;
}

function buildZoneHero(zone) {
  const category = ZONE_CATEGORIES.includes(zone.category) ? zone.category : 'episode';
  const label = ZONE_CATEGORY_LABELS[category];
  const statusLabel = zoneArchiveStateLabel(zone.archiveState);
  const dateText = formatZoneDate(zone.sourceCreatedAt);
  return el('header', { class: 'zone-hero', id: 'zone-hero', 'data-category': category, 'data-archive-state': zone.archiveState },
    el('div', { class: 'zone-hero__glow', 'aria-hidden': 'true' }),
    el('img', { class: 'zone-hero__watermark', src: 'assets/brand/rose-symbol.svg', alt: '', 'aria-hidden': 'true', width: '300', height: '300' }),
    el('div', { class: 'zone-hero__ornament', 'aria-hidden': 'true' },
      el('span', { class: 'zone-hero__ring zone-hero__ring--one' }),
      el('span', { class: 'zone-hero__ring zone-hero__ring--two' }),
      el('span', { class: 'zone-hero__star' }, '✦'),
    ),
    el('div', { class: 'zone-hero__inner' },
      el('span', { class: 'zone-hero__emblem', 'aria-hidden': 'true' }, icon(zoneIcon(category))),
      el('div', { class: 'zone-hero__copy' },
        el('p', { class: 'zone-hero__eyebrow' }, `ИГРОВАЯ ЗОНА · ${label.toUpperCase()}`),
        el('h1', { class: 'zone-hero__title', id: 'zone-title', tabindex: '-1' }, zone.title),
        el('div', { class: 'zone-hero__badges' },
          el('span', { class: 'zone-badge zone-badge--category zone-badge--on-dark', 'data-category': category },
            el('span', { class: 'zone-badge__glyph', 'aria-hidden': 'true' }, icon(zoneIcon(category))),
            el('span', null, label),
          ),
          statusLabel ? el('span', { class: `zone-status zone-status--${zone.archiveState} zone-status--on-dark` }, icon('archive'), el('span', null, statusLabel)) : null,
        ),
        el('div', { class: 'zone-hero__meta' },
          el('span', { class: 'zone-hero__meta-item', id: 'zone-published' }, icon('quill'),
            el('span', null, 'Опубликовано '),
            el('time', { datetime: zone.sourceCreatedAt || null }, dateText || 'дата неизвестна'),
          ),
          el('span', { class: 'zone-hero__meta-item' }, icon('reply'),
            el('span', { id: 'zone-comments-count' }, repliesLabel(zone.commentsCount)),
          ),
        ),
      ),
    ),
  );
}

function buildZoneChronicle(zone) {
  const body = zone.description || zone.originalText || '';
  return el('article', { class: 'zone-chronicle', id: 'zone-chronicle', 'aria-labelledby': 'zone-chronicle-title' },
    el('header', { class: 'zone-chronicle__head' },
      el('div', { class: 'zone-chronicle__heading' },
        el('p', { class: 'zone-chronicle__eyebrow' }, 'Оригинальное описание'),
        el('h2', { class: 'zone-chronicle__title', id: 'zone-chronicle-title' }, 'Как всё начиналось'),
      ),
      el('span', { class: 'zone-chronicle__flourish', 'aria-hidden': 'true' }, '✦'),
    ),
    el('div', { class: 'zone-chronicle__body', id: 'zone-description' }, body || 'Описание истории не сохранилось.'),
  );
}

function buildZoneArchive(zone, d) {
  const section = el('section', { class: 'zone-archive', id: 'zone-archive', 'aria-labelledby': 'zone-archive-title' },
    el('header', { class: 'zone-archive__head' },
      el('div', { class: 'zone-archive__heading' },
        el('p', { class: 'zone-archive__eyebrow' }, 'Архив игры'),
        el('h2', { class: 'zone-archive__title', id: 'zone-archive-title' },
          el('span', null, 'Хроника ответов'),
          el('span', { class: 'zone-archive__count', id: 'zone-archive-count' }, String(zone.commentsCount)),
        ),
      ),
      el('p', { class: 'zone-archive__note' }, 'Сохранённые реплики участников — в порядке написания.'),
    ),
  );
  if (d.status === 'loading') {
    section.appendChild(el('div', { class: 'zone-archive__loading', id: 'zone-archive-loading', role: 'status', 'aria-live': 'polite' },
      el('span', { class: 'spinner spinner--oxblood', 'aria-hidden': 'true' }),
      el('span', null, 'Загружаем архив ответов…'),
    ));
    return section;
  }
  if (d.status === 'error') {
    section.appendChild(el('div', { class: 'zones-state zones-state--error zones-state--inline', id: 'zone-archive-error', role: 'alert' },
      el('div', { class: 'zones-state__ornament' }, icon('alert')),
      el('h3', { class: 'zones-state__title' }, 'Архив не загрузился'),
      el('p', { class: 'zones-state__text' }, d.error || 'Не удалось загрузить архив игровой зоны. Попробуйте обновить.'),
      el('button', { type: 'button', class: 'btn btn-primary', id: 'zone-posts-retry-btn', 'data-action': 'zone-posts-retry' },
        icon('refresh'), el('span', null, 'Повторить')),
    ));
    return section;
  }
  if (d.status !== 'ready') return section;
  const posts = Array.isArray(d.posts) ? d.posts : [];
  if (posts.length === 0) {
    section.appendChild(el('div', { class: 'zone-archive__empty', id: 'zone-archive-empty', role: 'status' },
      el('span', { class: 'zone-archive__empty-emblem', 'aria-hidden': 'true' }, icon('quill')),
      el('p', { class: 'zone-archive__empty-title' }, 'Тишина в архиве'),
      el('p', { class: 'zone-archive__empty-text' }, 'В этом эпизоде пока нет ответов — только оригинальное описание.'),
    ));
    return section;
  }
  const byId = new Map(posts.map((post) => [post.id, post]));
  const timeline = el('div', { class: 'zone-timeline', id: 'zone-timeline', role: 'list', 'aria-label': 'Хронология ответов игровой зоны' });
  const writable = zoneIsWritable(zone);
  for (const post of posts) timeline.appendChild(buildZonePost(post, byId, zone.category, writable));
  section.appendChild(timeline);
  return section;
}

function buildZonePost(post, byId, category = 'flashback', writable = true) {
  const isApp = post.source === 'app';
  const article = el('article', {
    class: `zone-post ${isApp ? 'zone-post--app' : 'zone-post--archive'}${post.attachments.length ? ' zone-post--media' : ''}`,
    id: `zone-post-${post.id}`,
    'data-post-id': post.id,
    'data-zone-id': post.zoneId,
    'data-source': post.source,
    'data-category': ZONE_CATEGORIES.includes(category) ? category : 'episode',
    'data-legacy-comment-id': post.legacyCommentId === null ? null : String(post.legacyCommentId),
    role: 'listitem',
    tabindex: '-1',
  });
  const avatar = el('span', {
    class: 'avatar avatar--md zone-post__avatar',
    'aria-hidden': 'true',
    'data-tone': String(toneFor(post.authorId || post.authorLabel || post.authorName)),
  });
  renderAvatar(avatar, post.authorName, post.avatarUrl);
  const nameRow = el('div', { class: 'post__name-row zone-post__name-row' },
    el('span', { class: 'post__author zone-post__author' }, post.authorName),
  );
  if (post.archive) {
    nameRow.appendChild(el('span', { class: 'post__archive zone-post__archive' }, icon('archive'), el('span', null, 'Из VK · архив')));
  } else {
    nameRow.appendChild(el('span', { class: 'zone-post__live' }, icon('spark'), el('span', null, 'The Rescue')));
  }
  const meta = el('div', { class: 'post__meta zone-post__meta' });
  const stamp = formatTimestamp(post.createdAt);
  meta.appendChild(el('time', { datetime: post.createdAt || null, title: stamp || null }, stamp || 'Дата неизвестна'));
  if (post.editedAt && post.editedAt !== post.createdAt) meta.appendChild(el('span', { class: 'post__edited' }, 'изменено'));
  const parent = post.replyToPostId ? byId.get(post.replyToPostId) || null : null;
  if (post.replyToPostId) {
    meta.appendChild(el('span', { class: 'reply-to zone-post__replyto' }, 'в ответ ', el('strong', null, parent ? parent.authorName : 'участнику архива')));
  }
  article.appendChild(el('header', { class: 'zone-post__head' },
    avatar,
    el('div', { class: 'post__identity zone-post__identity' }, nameRow, meta),
  ));
  if (parent) {
    const snippet = zoneExcerpt(parent.body, 240);
    article.appendChild(el('div', { class: 'reply-quote reply-quote--static zone-post__quote' },
      el('span', { class: 'reply-quote__author' }, icon('reply'), el('span', null, parent.authorName)),
      el('span', { class: 'reply-quote__text zone-post__quote-text' }, snippet || 'Текст исходного сообщения недоступен.'),
    ));
  }
  article.appendChild(el('p', { class: 'post__body zone-post__body' }, post.body));
  if (post.attachments.length) article.appendChild(buildZoneAttachments(post.attachments, post));
  if (!writable) return article;
  const composer = state.zones.composer;
  const targeted = Boolean(composer && composer.mode === 'reply' && composer.replyToId === post.id);
  article.appendChild(el('footer', { class: 'zone-post__footer' },
    el('button', {
      type: 'button',
      class: `zone-post__reply-btn${targeted ? ' is-active' : ''}`,
      id: `zone-reply-${post.id}`,
      'data-action': 'zone-reply-to',
      'data-post-id': post.id,
      'aria-label': `Ответить на сообщение ${post.authorName}`,
      'aria-pressed': targeted ? 'true' : 'false',
      title: 'Ответить в хронике',
      disabled: composer && composer.sending ? true : null,
    }, icon('reply'), el('span', null, targeted ? 'Вы отвечаете' : 'Ответить')),
  ));
  return article;
}

function buildZoneAttachments(attachments, post) {
  const wrap = el('div', { class: 'zone-attachments' });
  const photos = attachments.filter((item) => item.type === 'photo');
  const others = attachments.filter((item) => item.type === 'audio' || item.type === 'doc');
  if (photos.length) {
    const grid = el('div', { class: `zone-photos zone-photos--count-${Math.min(photos.length, 4)}` });
    for (const photo of photos) {
      const img = el('img', {
        class: 'zone-photo__img',
        src: photo.url,
        alt: `Фотография из записи автора ${post.authorName}`,
        width: photo.width > 0 ? String(photo.width) : null,
        height: photo.height > 0 ? String(photo.height) : null,
        loading: 'lazy',
        decoding: 'async',
        referrerpolicy: 'no-referrer',
      });
      const link = el('a', {
        class: 'zone-photo__link',
        href: photo.url,
        target: '_blank',
        rel: 'noopener noreferrer nofollow',
        title: 'Открыть фотографию в оригинале',
        'aria-label': `Фотография из записи автора ${post.authorName}. Открыть в новой вкладке`,
      },
        img,
        el('span', { class: 'zone-photo__fallback', 'aria-hidden': 'true' }, icon('image'), el('span', null, 'Фото из архива VK')),
      );
      img.addEventListener('error', () => { link.classList.add('is-missing'); img.hidden = true; });
      grid.appendChild(el('figure', { class: 'zone-photo' }, link));
    }
    wrap.appendChild(grid);
  }
  for (const item of others) {
    if (item.type === 'audio') {
      const metaParts = [];
      if (item.artist) metaParts.push(item.artist);
      if (item.duration > 0) metaParts.push(formatZoneDuration(item.duration));
      wrap.appendChild(el('a', {
        class: 'zone-attachment zone-attachment--audio',
        href: item.url,
        target: '_blank',
        rel: 'noopener noreferrer nofollow',
        title: `Открыть аудиозапись: ${item.title}`,
      },
        el('span', { class: 'zone-attachment__icon', 'aria-hidden': 'true' }, icon('audio')),
        el('span', { class: 'zone-attachment__copy' },
          el('span', { class: 'zone-attachment__title' }, item.title),
          el('span', { class: 'zone-attachment__meta' }, metaParts.join(' · ') || 'Аудиозапись из архива VK'),
        ),
        el('span', { class: 'zone-attachment__kind' }, 'аудио'),
      ));
    } else {
      const metaParts = [];
      if (item.ext) metaParts.push(item.ext.toUpperCase());
      if (item.size > 0) metaParts.push(formatZoneBytes(item.size));
      wrap.appendChild(el('a', {
        class: 'zone-attachment zone-attachment--doc',
        href: item.url,
        target: '_blank',
        rel: 'noopener noreferrer nofollow',
        title: `Открыть документ: ${item.title}`,
      },
        el('span', { class: 'zone-attachment__icon', 'aria-hidden': 'true' }, icon('doc')),
        el('span', { class: 'zone-attachment__copy' },
          el('span', { class: 'zone-attachment__title' }, item.title),
          el('span', { class: 'zone-attachment__meta' }, metaParts.join(' · ') || 'Документ из архива VK'),
        ),
        el('span', { class: 'zone-attachment__kind' }, 'документ'),
      ));
    }
  }
  return wrap;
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
