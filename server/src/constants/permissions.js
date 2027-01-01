/**
 * Server-side source of truth for granular RBAC permissions.
 * Mirrors client/src/constants/permissions.js so backend authorization
 * and frontend gating stay aligned without cross-package imports.
 */

const DEFAULT_ROLE_PERMISSIONS = {
  'App Owner': {
    infrastructure: true,
    agencies: true,
    permissions: true,
    plans: true,
    global_features: true,
    hierarchy: false,
    analytics: false,
    messaging: false,
    calendar: false,
    profiles: false,
    web_profiles: false,
    device_setup: false,
    audit_logs: false,
    qa_hub: false,
    settings: false,
    referrals: false,
    inventory: false,
    maintenance: false,
    safety: false,
    relay: false
  },
  'Agency Admin': {
    infrastructure: false,
    agencies: false,
    permissions: true,
    plans: true,
    global_features: false,
    hierarchy: true,
    analytics: true,
    messaging: false,
    calendar: false,
    profiles: true,
    web_profiles: false,
    device_setup: false,
    audit_logs: true,
    qa_hub: true,
    settings: true,
    referrals: true,
    inventory: true,
    maintenance: false,
    safety: true,
    relay: false
  },
  'Manager': {
    infrastructure: false,
    agencies: false,
    permissions: false,
    plans: false,
    global_features: false,
    hierarchy: true,
    analytics: true,
    messaging: true,
    calendar: true,
    profiles: true,
    web_profiles: true,
    device_setup: true,
    audit_logs: true,
    qa_hub: true,
    settings: true,
    referrals: true,
    inventory: true,
    maintenance: false,
    safety: true,
    relay: false
  },
  'Operator': {
    infrastructure: false,
    agencies: false,
    permissions: false,
    plans: false,
    global_features: false,
    hierarchy: false,
    analytics: false,
    messaging: true,
    calendar: true,
    profiles: true,
    web_profiles: true,
    device_setup: true,
    audit_logs: false,
    qa_hub: false,
    settings: true,
    referrals: false,
    inventory: false,
    maintenance: false,
    safety: true,
    relay: false
  },
  'Senior Operator': {
    infrastructure: false,
    agencies: false,
    permissions: false,
    plans: false,
    global_features: false,
    hierarchy: true,
    analytics: true,
    messaging: true,
    calendar: true,
    profiles: true,
    web_profiles: true,
    device_setup: true,
    audit_logs: false,
    qa_hub: true,
    settings: true,
    referrals: true,
    inventory: true,
    maintenance: false,
    safety: true,
    relay: false
  },
  'Model': {
    infrastructure: false,
    agencies: false,
    permissions: false,
    plans: false,
    global_features: false,
    hierarchy: false,
    analytics: false,
    messaging: true,
    calendar: true,
    profiles: false,
    web_profiles: false,
    device_setup: true,
    audit_logs: false,
    qa_hub: false,
    settings: true,
    referrals: true,
    inventory: false,
    maintenance: false,
    safety: true,
    relay: true
  }
};

const ALLOWED_PERMISSION_KEYS = Object.freeze([
  'infrastructure',
  'agencies',
  'permissions',
  'plans',
  'global_features',
  'hierarchy',
  'analytics',
  'messaging',
  'calendar',
  'profiles',
  'web_profiles',
  'device_setup',
  'audit_logs',
  'qa_hub',
  'settings',
  'referrals',
  'inventory',
  'maintenance',
  'safety',
  'relay'
]);

const PROTECTED_PERMISSION_KEYS = Object.freeze([
  'merged_with_admin',
  'can_add_users'
]);

const APP_OWNER_ONLY_PERMISSION_KEYS = Object.freeze([
  'infrastructure',
  'agencies',
  'global_features',
  'maintenance'
]);

const ALLOWED_KEY_SET = new Set(ALLOWED_PERMISSION_KEYS);
const PROTECTED_KEY_SET = new Set(PROTECTED_PERMISSION_KEYS);
const APP_OWNER_ONLY_KEY_SET = new Set(APP_OWNER_ONLY_PERMISSION_KEYS);

const isPlainObject = (value) => (
  value !== null &&
  typeof value === 'object' &&
  !Array.isArray(value)
);

/**
 * Safely parses role.permissions from DB (string JSON, plain object, or null/undefined).
 * Never throws and always returns a plain object.
 */
const parsePermissions = (raw) => {
  if (!raw) return {};

  let parsed = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return {};
    }
  }

  if (!isPlainObject(parsed)) return {};

  const result = {};
  for (const key of Object.keys(parsed)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    result[key] = parsed[key];
  }
  return result;
};

/**
 * Validates and sanitizes an incoming permissions update payload.
 * Rejects malformed payloads, unknown keys, and non-boolean values with status 400.
 * Rejects modifications to protected or App-Owner-only permission keys for
 * non-App-Owner callers with status 403.
 *
 * When `existingPermissions` is provided (from DB), unchanged protected /
 * App-Owner-only keys are tolerated so full-object saves from the UI do not break.
 */
const validatePermissionsPayload = (raw, { isAppOwner = false, existingPermissions = null } = {}) => {
  let candidate = raw;
  if (typeof raw === 'string') {
    try {
      candidate = JSON.parse(raw);
    } catch {
      return { valid: false, status: 400, sanitized: null, error: 'Permissions payload must be valid JSON' };
    }
  }

  if (!isPlainObject(candidate)) {
    return { valid: false, status: 400, sanitized: null, error: 'Permissions payload must be an object' };
  }

  const hasExisting = existingPermissions !== null && existingPermissions !== undefined;
  const existing = hasExisting ? parsePermissions(existingPermissions) : null;

  const sanitized = {};
  const keys = Object.keys(candidate);

  for (const key of keys) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      return { valid: false, status: 400, sanitized: null, error: `Unknown permission key: ${key}` };
    }

    const isProtected = PROTECTED_KEY_SET.has(key);
    const isAppOwnerOnly = APP_OWNER_ONLY_KEY_SET.has(key);
    const isAllowed = ALLOWED_KEY_SET.has(key);

    if (!isAllowed && !isProtected) {
      return { valid: false, status: 400, sanitized: null, error: `Unknown permission key: ${key}` };
    }

    if (typeof candidate[key] !== 'boolean') {
      return { valid: false, status: 400, sanitized: null, error: `Permission "${key}" must be a boolean` };
    }

    if (isProtected && !isAppOwner) {
      const unchanged = existing !== null && existing[key] === candidate[key];
      if (!unchanged) {
        return {
          valid: false,
          status: 403,
          sanitized: null,
          error: `Only the app owner can modify protected permission "${key}"`
        };
      }
    }

    if (isAppOwnerOnly && !isAppOwner) {
      const unchanged = existing !== null
        ? Boolean(existing[key]) === candidate[key]
        : false;
      if (!unchanged) {
        return {
          valid: false,
          status: 403,
          sanitized: null,
          error: `Only the app owner can modify permission "${key}"`
        };
      }
    }

    sanitized[key] = candidate[key];
  }

  return { valid: true, status: 200, sanitized, error: null };
};

module.exports = {
  DEFAULT_ROLE_PERMISSIONS,
  ALLOWED_PERMISSION_KEYS,
  PROTECTED_PERMISSION_KEYS,
  APP_OWNER_ONLY_PERMISSION_KEYS,
  parsePermissions,
  validatePermissionsPayload
};
