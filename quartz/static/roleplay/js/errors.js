/**
 * Error types and human-readable Russian messages. Raw server text, request
 * headers and tokens are never shown to the user or written to the console.
 */

export class ApiError extends Error {
  constructor(message, { status = 0, code = null, kind = 'api', sentinel = null } = {}) {
    super(message || 'Request failed');
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.kind = kind; // api | auth | network | timeout | rate_limit | server
    this.sentinel = sentinel;
  }
}

export class AuthError extends ApiError {
  constructor(message, options = {}) {
    super(message, options);
    this.name = 'AuthError';
  }
}

const AUTH_SENTINELS = {
  invalid_credentials: 'Неверная почта или пароль.',
  invalid_login_credentials: 'Неверная почта или пароль.',
  invalid_grant: 'Неверная почта или пароль.',
  email_not_confirmed: 'Почта ещё не подтверждена. Перейдите по ссылке из письма и попробуйте снова.',
  user_already_exists: 'Аккаунт с такой почтой уже зарегистрирован. Войдите в него.',
  email_exists: 'Аккаунт с такой почтой уже зарегистрирован. Войдите в него.',
  weak_password: 'Пароль слишком простой. Используйте надёжный пароль длиной не менее 6 символов.',
  over_email_send_rate_limit: 'Слишком много попыток. Подождите немного и попробуйте снова.',
  over_request_rate_limit: 'Слишком много попыток. Подождите немного и попробуйте снова.',
  over_sms_send_rate_limit: 'Слишком много попыток. Подождите немного и попробуйте снова.',
  signup_disabled: 'Регистрация новых участников временно приостановлена.',
  email_address_invalid: 'Проверьте правильность адреса почты.',
  email_address_not_authorized: 'На этот адрес нельзя отправить письмо. Используйте другую почту.',
  validation_failed: 'Проверьте правильность адреса почты и пароля.',
  user_banned: 'Аккаунт заблокирован. Обратитесь к администрации сообщества.',
  session_not_found: 'Сессия истекла. Войдите снова.',
  refresh_token_not_found: 'Сессия истекла. Войдите снова.',
  refresh_token_already_used: 'Сессия истекла. Войдите снова.',
  bad_jwt: 'Сессия истекла. Войдите снова.',
  no_authorization: 'Сессия истекла. Войдите снова.',
  captcha_failed: 'Не удалось пройти проверку. Попробуйте ещё раз.',
  same_password: 'Новый пароль должен отличаться от прежнего.',
  reauthentication_needed: 'Подтвердите вход и попробуйте снова.',
};

const RPC_SENTINELS = {
  authentication_required: 'Сессия истекла. Войдите снова.',
  active_member_required: 'Аккаунт пока не активирован для этого действия. Обратитесь к администрации сообщества.',
  admin_required: 'Создавать локации могут только администраторы сообщества.',
  invalid_post_body: 'Текст публикации не должен быть пустым и не может превышать 20 000 символов.',
  invalid_location_title: 'Название локации должно быть от 1 до 200 символов.',
  location_not_found: 'Локация не найдена. Возможно, её удалили. Обновите список локаций.',
  location_lock_requires_admin: 'Недостаточно прав для этого действия.',
  reply_parent_not_in_location: 'Не удалось ответить: сообщение, на которое вы отвечаете, больше недоступно.',
  reply_parent_not_found: 'Не удалось ответить: сообщение, на которое вы отвечаете, больше недоступно.',
  client_guid_conflict: 'Не удалось безопасно сохранить публикацию. Обновите страницу и попробуйте снова.',
  publish_failed: 'Не удалось опубликовать сообщение. Попробуйте ещё раз.',
  post_not_found: 'Публикация не найдена. Возможно, её уже удалили. Обновите ленту.',
  post_edit_forbidden: 'Редактировать можно только собственные публикации.',
  post_delete_forbidden: 'Удалять можно только собственные публикации.',
  archive_posts_protected: 'Публикации из архива VK защищены: их нельзя редактировать или удалять.',
  profile_protected_fields: 'Это действие недоступно.',
  immutable_post_fields: 'Это действие недоступно.',
  permission_denied: 'Недостаточно прав для этого действия.',
  // Member moderation (migration 0009). Only friendly Russian copy is shown.
  member_blacklisted: 'Участник находится в чёрном списке: доступ закрыт без возможности восстановления.',
  cannot_moderate_self: 'Нельзя модерировать собственный профиль.',
  cannot_moderate_admin: 'Нельзя модерировать администратора сообщества.',
  member_not_found: 'Участник не найден. Возможно, профиль уже удалён.',
  invalid_moderation_reason: 'Комментарий к действию слишком длинный. Сократите его до 500 символов.',
  invalid_member_status: 'Это действие недоступно для текущего статуса участника.',
  membership_not_active: 'Профиль сейчас неактивен. Доступ к платформе приостановлен до решения администрации.',
  admin_restore_required: 'Вернуть доступ может только администратор сообщества.',
  invalid_avatar: 'Не удалось сохранить аватар. Выберите другое изображение.',
  zone_not_found: 'Игровая зона не найдена. Возможно, ссылка устарела.',
  reply_parent_not_in_zone: 'Не удалось ответить: сообщение, на которое вы отвечаете, больше недоступно в этой игровой зоне.',
  // Game-zone writing / admin management (migrations 0011–0012).
  zone_closed: 'Зона закрыта — сейчас здесь можно только читать.',
  invalid_zone_category: 'Выберите категорию игровой зоны: FlashBack, FlashForward или Episode.',
  invalid_zone_title: 'Укажите название игровой зоны: от 1 до 120 символов, без управляющих символов и лишних пробелов.',
  invalid_zone_description: 'Опишите игровую зону: от 1 до 5 000 символов.',
  invalid_zone_state: 'Это состояние игровой зоны недоступно. Зону можно только открыть или закрыть.',
};

const SESSION_CODES = new Set([
  'session_expired', 'session_not_found', 'refresh_token_not_found', 'refresh_token_already_used',
  'bad_jwt', 'no_authorization', 'not_authenticated', 'authentication_required', 'jwt_expired',
]);

export function isSessionError(error) {
  if (!error) return false;
  const code = String(error.code || '').toLowerCase();
  const sentinel = String(error.sentinel || '').toLowerCase();
  if (SESSION_CODES.has(code) || SESSION_CODES.has(sentinel)) return true;
  if (error.kind === 'auth' && (error.status === 401 || error.status === 0 && error.code === 'session_expired')) return true;
  return error.status === 401 && error.kind === 'auth';
}

function networkMessage(context) {
  switch (context) {
    case 'signin':
    case 'signup':
      return 'Не удалось связаться с сервером. Проверьте подключение к интернету и попробуйте снова.';
    case 'publish':
      return 'Не удалось отправить публикацию. Проверьте подключение — текст сохранён, можно повторить попытку.';
    case 'reply':
      return 'Не удалось отправить ответ. Проверьте подключение — текст сохранён, можно повторить попытку.';
    case 'createLocation':
      return 'Не удалось создать локацию. Проверьте подключение и попробуйте снова.';
    case 'loadLocations':
      return 'Не удалось связаться с сервером. Список локаций не загружен.';
    case 'loadPosts':
      return 'Нет связи с сервером. Проверьте подключение к интернету.';
    case 'loadZones':
      return 'Не удалось связаться с сервером. Игровые зоны сейчас не загружены.';
    case 'loadZonePosts':
      return 'Не удалось связаться с сервером. Архив игровой зоны не загружен.';
    case 'createZone':
      return 'Не удалось создать игровую зону. Проверьте подключение — введённые данные сохранены, можно повторить попытку.';
    case 'setZoneState':
      return 'Не удалось изменить состояние игровой зоны. Проверьте подключение и попробуйте снова.';
    case 'editPost':
      return 'Не удалось сохранить изменения. Проверьте подключение — текст остался в окне редактирования, можно повторить попытку.';
    case 'deletePost':
      return 'Не удалось удалить публикацию. Проверьте подключение и попробуйте ещё раз.';
    default:
      return 'Не удалось связаться с сервером. Проверьте подключение к интернету.';
  }
}

function timeoutMessage(context) {
  switch (context) {
    case 'publish':
      return 'Сервер не ответил вовремя. Текст сохранён — попробуйте повторить публикацию.';
    case 'reply':
      return 'Сервер не ответил вовремя. Текст ответа сохранён — попробуйте повторить.';
    default:
      return 'Сервер отвечает слишком долго. Проверьте подключение и попробуйте ещё раз.';
  }
}

function fallbackMessage(context) {
  switch (context) {
    case 'signin': return 'Не удалось войти. Проверьте почту и пароль и попробуйте снова.';
    case 'signup': return 'Не удалось создать аккаунт. Попробуйте ещё раз.';
    case 'publish': return 'Не удалось опубликовать сообщение. Попробуйте ещё раз.';
    case 'reply': return 'Не удалось отправить ответ. Попробуйте ещё раз.';
    case 'createLocation': return 'Не удалось создать локацию. Попробуйте ещё раз.';
    case 'loadLocations': return 'Не удалось загрузить список локаций. Попробуйте обновить.';
    case 'loadPosts': return 'Не удалось загрузить публикации. Попробуйте обновить.';
    case 'loadZones': return 'Игровые зоны временно недоступны. Попробуйте обновить.';
    case 'loadZonePosts': return 'Не удалось загрузить архив игровой зоны. Попробуйте обновить.';
    case 'createZone': return 'Не удалось создать игровую зону. Проверьте введённые данные и попробуйте снова.';
    case 'setZoneState': return 'Не удалось изменить состояние игровой зоны. Попробуйте ещё раз.';
    case 'editPost': return 'Не удалось сохранить изменения. Попробуйте ещё раз.';
    case 'deletePost': return 'Не удалось удалить публикацию. Попробуйте ещё раз.';
    case 'refresh': return 'Не удалось продлить сессию. Войдите снова.';
    default: return 'Что-то пошло не так. Попробуйте ещё раз.';
  }
}

/** Turn any thrown error into a safe Russian sentence for the given context. */
export function humanizeError(error, context = 'generic') {
  if (!error) return fallbackMessage(context);
  const code = String(error.code || '').toLowerCase();
  const sentinel = String(error.sentinel || '').toLowerCase();
  const rawMessage = typeof error.message === 'string' ? error.message : '';
  const messageKey = /^[a-z0-9_]{3,64}$/.test(rawMessage) ? rawMessage.toLowerCase() : '';

  if (context === 'refresh' && (error.kind === 'auth' || error.status === 400 || error.status === 401)) {
    return AUTH_SENTINELS[code] || AUTH_SENTINELS[sentinel] || 'Сессия истекла. Войдите снова.';
  }
  if (isSessionError(error)) return 'Сессия истекла. Войдите снова.';
  if (AUTH_SENTINELS[code] || AUTH_SENTINELS[sentinel] || AUTH_SENTINELS[messageKey]) {
    return AUTH_SENTINELS[code] || AUTH_SENTINELS[sentinel] || AUTH_SENTINELS[messageKey];
  }
  // Admin actions on the game-zone archive share admin_required with location
  // creation, but the wording must name the right area.
  if ((code === 'admin_required' || sentinel === 'admin_required' || messageKey === 'admin_required') && String(context).startsWith('zone')) {
    return 'Управлять игровыми зонами могут только администраторы сообщества.';
  }
  if (context === 'createZone' && (code === 'client_guid_conflict' || sentinel === 'client_guid_conflict' || messageKey === 'client_guid_conflict')) {
    return 'Не удалось безопасно создать игровую зону. Обновите страницу и попробуйте снова.';
  }
  if (RPC_SENTINELS[sentinel] || RPC_SENTINELS[messageKey] || RPC_SENTINELS[code]) {
    return RPC_SENTINELS[sentinel] || RPC_SENTINELS[messageKey] || RPC_SENTINELS[code];
  }
  // Only admins may create locations; any plain 403 from create_location is
  // therefore the same clear permission message, never raw server internals.
  if (context === 'createLocation' && error.status === 403) return RPC_SENTINELS.admin_required;
  if (error.kind === 'network') return networkMessage(context);
  if (error.kind === 'timeout') return timeoutMessage(context);
  if (error.status === 429 || error.kind === 'rate_limit') return 'Слишком много запросов. Подождите немного и попробуйте снова.';
  if (error.status >= 500 || error.kind === 'server') return 'Сервис временно недоступен. Попробуйте чуть позже.';
  // A friendly Russian message emitted by our own backend may pass through.
  if (/[А-Яа-яЁё]/.test(rawMessage) && rawMessage.length <= 260 && !/token|jwt|password|парол/i.test(rawMessage)) {
    return rawMessage;
  }
  return fallbackMessage(context);
}
