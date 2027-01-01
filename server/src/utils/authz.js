const { normalizeRole } = require('./roleUtils');
const { DEFAULT_ROLE_PERMISSIONS, parsePermissions } = require('../constants/permissions');

const DEFAULT_ROLE_PERMISSIONS_BY_KEY = Object.entries(DEFAULT_ROLE_PERMISSIONS).reduce((acc, [name, perms]) => {
  acc[normalizeRole(name)] = perms;
  return acc;
}, {});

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

const resolveRolePermissions = (role) => {
  const normalized = normalizedRoleName(role);
  const aliasKey = normalized === 'modelka'
    ? 'model'
    : (normalized === 'owner' ? 'app_owner' : normalized);
  const defaults = DEFAULT_ROLE_PERMISSIONS_BY_KEY[aliasKey] || {};
  const overrides = typeof role === 'object' && role !== null
    ? parsePermissions(role.permissions)
    : {};

  return {
    ...defaults,
    ...overrides
  };
};

const hasPermission = (role, permissionKey) => {
  if (!role || !permissionKey) return false;
  const resolved = resolveRolePermissions(role);
  return resolved[permissionKey] === true;
};

const hasAnyPermission = (role, permissionKeys = []) => {
  if (!Array.isArray(permissionKeys) || permissionKeys.length === 0) return false;
  return permissionKeys.some((key) => hasPermission(role, key));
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

const requirePermission = (permissionKey, { allowAppOwner = true, allowWhen } = {}) => (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({ message: 'Authentication required' });
  }

  const userRole = req.user.role;
  if (allowAppOwner && isAppOwnerRole(userRole)) {
    return next();
  }

  if (typeof allowWhen === 'function' && allowWhen(req)) {
    return next();
  }

  if (hasPermission(userRole, permissionKey)) {
    return next();
  }

  return res.status(403).json({
    message: 'Insufficient permissions',
    requiredPermission: permissionKey
  });
};

const requireAnyPermission = (permissionKeys, { allowAppOwner = true, allowWhen } = {}) => (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({ message: 'Authentication required' });
  }

  const userRole = req.user.role;
  if (allowAppOwner && isAppOwnerRole(userRole)) {
    return next();
  }

  if (typeof allowWhen === 'function' && allowWhen(req)) {
    return next();
  }

  if (hasAnyPermission(userRole, permissionKeys)) {
    return next();
  }

  return res.status(403).json({
    message: 'Insufficient permissions',
    requiredPermissions: permissionKeys
  });
};

module.exports = {
  roleName,
  normalizedRoleName,
  isAppOwnerRole,
  isManagerRole,
  isModelRole,
  resolveRolePermissions,
  hasPermission,
  hasAnyPermission,
  requireAppOwner,
  requireManager,
  requirePermission,
  requireAnyPermission
};
