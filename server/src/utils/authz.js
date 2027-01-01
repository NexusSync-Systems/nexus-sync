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

const parsePermissions = (role) => {
  if (!role || typeof role !== 'object') return {};
  const raw = role.permissions;
  if (!raw) return {};

  let parsed = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return {};
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {};
  }

  return parsed;
};

const hasPermission = (role, permissionKey, options = {}) => {
  if (isAppOwnerRole(role)) return true;
  if (!permissionKey || typeof permissionKey !== 'string') return false;

  const perms = parsePermissions(role);
  if (Object.prototype.hasOwnProperty.call(perms, permissionKey)) {
    return perms[permissionKey] === true;
  }
  if (perms.all === true) {
    return true;
  }

  if (typeof options.fallback === 'boolean') {
    return options.fallback;
  }

  return isManagerRole(role);
};

const setAuditReason = (res, reason) => {
  if (res && res.locals) {
    res.locals.auditReason = reason;
  }
};

const requireAppOwner = (req, res, next) => {
  if (!isAppOwnerRole(req.user?.role)) {
    setAuditReason(res, 'missing_app_owner_role');
    return res.status(403).json({ message: 'Access denied: App Owner role required' });
  }
  next();
};

// Manager+ (Agency Admin / Senior Operator / App Owner). Operatoři a Modelky ne.
const requireManager = (req, res, next) => {
  if (!isManagerRole(req.user?.role)) {
    setAuditReason(res, 'missing_manager_role');
    return res.status(403).json({ message: 'Insufficient permissions' });
  }
  next();
};

const requirePermission = (permissionKey, options = {}) => (req, res, next) => {
  if (!hasPermission(req.user?.role, permissionKey, options)) {
    setAuditReason(res, 'missing_permission');
    return res.status(403).json({
      message: 'Insufficient permissions',
      permission: permissionKey
    });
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
