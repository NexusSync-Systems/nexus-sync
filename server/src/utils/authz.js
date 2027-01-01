const { normalizeRole } = require('./roleUtils');

const roleName = (role) => {
  if (!role) return '';
  return typeof role === 'string' ? role : role.name || '';
};

const normalizedRoleName = (role) => normalizeRole(roleName(role));

const isAppOwnerRole = (role) => {
  const normalized = normalizedRoleName(role);
  return Boolean(role?.isAppOwner) || normalized === 'app_owner' || normalized === 'owner';
};

// Účet modelky. Rozhoduje se podle NÁZVU role, ne podle příznaku, protože
// žádný příznak „tohle je modelka" ve schématu není — a stejně jako
// u `isManagerRole` tím projdou i agentury se staršími daty.
//
// Obě podoby názvu: role z `vychoziRole.js` se jmenuje „Model", ale
// `normalizeRole` zahazuje diakritiku a mezery, takže ručně založená
// „Modelka" se pozná taky.
const isModelRole = (role) => ['model', 'modelka'].includes(normalizedRoleName(role));

const isManagerRole = (role) => {
  const normalized = normalizedRoleName(role);
  return Boolean(role?.isManager) ||
    isAppOwnerRole(role) ||
    ['agency_admin', 'admin', 'manager', 'senior_manager', 'senior_operator'].includes(normalized);
};

const requireAppOwner = (req, res, next) => {
  if (!isAppOwnerRole(req.user?.role)) {
    return res.status(403).json({ message: 'Access denied: App Owner role required' });
  }
  next();
};

// Manager+ (Agency Admin / Senior Operator / App Owner). Operatoři a Modelky ne.
const requireManager = (req, res, next) => {
  if (!isManagerRole(req.user?.role)) {
    return res.status(403).json({ message: 'Insufficient permissions' });
  }
  next();
};

const FORBIDDEN_PERMISSION_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const parsePermissions = (rawPermissions) => {
  if (!rawPermissions) return {};
  let parsed = rawPermissions;
  if (typeof rawPermissions === 'string') {
    try {
      parsed = JSON.parse(rawPermissions);
    } catch {
      return {};
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {};
  }
  const clean = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (!FORBIDDEN_PERMISSION_KEYS.has(key)) {
      clean[key] = value;
    }
  }
  return clean;
};

// Fail-closed permission evaluation: unknown key, invalid JSON, missing role,
// non-boolean truthy value or prototype-pollution key always evaluates to false.
const hasPermission = (role, permissionKey) => {
  if (typeof permissionKey !== 'string') return false;
  const key = permissionKey.trim();
  if (!key || FORBIDDEN_PERMISSION_KEYS.has(key)) return false;
  if (isAppOwnerRole(role)) return true;
  if (!role || typeof role !== 'object') return false;
  const perms = parsePermissions(role.permissions);
  return Object.prototype.hasOwnProperty.call(perms, key) && perms[key] === true;
};

const requirePermission = (permissionKey) => (req, res, next) => {
  if (!hasPermission(req.user?.role, permissionKey)) {
    return res.status(403).json({ message: 'Insufficient permissions' });
  }
  next();
};

module.exports = {
  roleName,
  normalizedRoleName,
  isAppOwnerRole,
  isManagerRole,
  isModelRole,
  parsePermissions,
  hasPermission,
  requireAppOwner,
  requireManager,
  requirePermission
};
