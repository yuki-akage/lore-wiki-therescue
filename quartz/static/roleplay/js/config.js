/**
 * Public, browser-safe configuration of The Rescue web client.
 *
 * Only the Supabase URL and the publishable (`sb_publishable_…`) key belong
 * here. Never put a service_role/secret key, a database password or a VK
 * client secret into this file: everything in web/ is shipped to the browser.
 *
 * VK ID is not live yet: the two empty `vkId` fields below are intentional.
 * When the VK ID app/broker is approved, set `clientId` (and optionally
 * `brokerUrl`) and the adapter in js/auth.js becomes active. Until then the
 * landing page honestly says that VK ID sign-in is being connected.
 */
export const APP_CONFIG = Object.freeze({
  appName: 'The Rescue',
  appVersion: '1.0.0',
  supabaseUrl: 'https://eieqktfvgdkawrdjgswb.supabase.co',
  supabaseKey: 'sb_publishable_7pxTIw9heMRaJ8Ea1A1qrw_CVIOo_P_',

  // Public GoTrue `/auth/v1/settings` is consulted on boot. `true` is only the
  // conservative default for the explanatory note while that request runs.
  authConfirmationExpectedByDefault: true,

  // Reserved VK ID OAuth adapter settings (public values, no secrets).
  vkId: Object.freeze({
    clientId: '',
    brokerUrl: '',
    redirectUri: '',
    scope: 'email',
  }),

  // Keep in sync with supabase/migrations/0001_platform.sql.
  limits: Object.freeze({
    displayNameMax: 80,
    passwordMin: 6,
    postMax: 20000,
    replyMax: 20000,
    locationTitleMax: 200,
    locationRegionMax: 200,
    locationDescriptionMax: 5000,
  }),

  pollingIntervalMs: 5000,
  requestTimeoutMs: 20000,
});

export default APP_CONFIG;
