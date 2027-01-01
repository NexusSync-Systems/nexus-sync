const crypto = require('crypto');
const logger = require('../services/logger');
const { redactUrl, redactInlineSecrets, stripControlChars } = require('../utils/redact');

const MUTATION_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const SECURITY_STATUS_CODES = new Set([401, 403]);
const EXCLUDED_EXACT_PATHS = new Set(['/health', '/api/health', '/api/admin/health']);
const SAFE_REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

const MAX_BODY_KEYS = 30;
const MAX_ACTION_PATH_LENGTH = 120;
const MAX_USER_AGENT_LENGTH = 200;
const MAX_FIELD_LENGTH = 120;

function extractPathWithoutQuery(rawUrl) {
  const url = String(rawUrl || '/');
  const qIdx = url.indexOf('?');
  const hIdx = url.indexOf('#');
  let end = url.length;
  if (qIdx !== -1 && qIdx < end) end = qIdx;
  if (hIdx !== -1 && hIdx < end) end = hIdx;
  return url.slice(0, end) || '/';
}

function isExcludedFromDbAudit(pathname) {
  if (EXCLUDED_EXACT_PATHS.has(pathname)) return true;
  if (pathname === '/downloads' || pathname.startsWith('/downloads/')) return true;
  if (pathname.includes('/webrtc/')) return true;
  return false;
}

function resolveRequestId(req) {
  const incoming = req.headers?.['x-request-id'];
  if (typeof incoming === 'string' && SAFE_REQUEST_ID_PATTERN.test(incoming.trim())) {
    return incoming.trim();
  }
  return crypto.randomUUID();
}

function getSafeBodyKeys(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Buffer.isBuffer(body)) {
    return undefined;
  }
  const keys = Object.keys(body);
  if (keys.length === 0) return undefined;
  return keys.slice(0, MAX_BODY_KEYS);
}

function buildAuditAction(method, statusCode, pathname) {
  if (statusCode === 401) return 'SECURITY_401';
  if (statusCode === 403) return 'SECURITY_403';
  const safePath = redactInlineSecrets(stripControlChars(pathname), MAX_ACTION_PATH_LENGTH);
  return `HTTP_${method} ${safePath}`;
}

function auditMiddleware(req, res, next) {
  const startNs = process.hrtime.bigint();
  const requestId = resolveRequestId(req);
  req.id = requestId;

  if (!res.headersSent) {
    res.setHeader('X-Request-Id', requestId);
  }

  let finished = false;
  res.on('finish', () => {
    if (finished) return;
    finished = true;

    const durationMs = Number((process.hrtime.bigint() - startNs) / 1000000n);
    const rawUrl = req.originalUrl || req.url || '/';
    const redactedPath = redactUrl(rawUrl);
    const pathname = extractPathWithoutQuery(rawUrl);
    const method = req.method || 'GET';
    const statusCode = res.statusCode || 200;
    const ip = req.ip || req.socket?.remoteAddress || null;
    const userId = req.user?.userId || req.user?.id || req.relayBinding?.userId || null;
    const agencyId = req.user?.agencyId || req.agencyId || req.agency?.id || req.relayBinding?.agencyId || null;
    const rawUserAgent = req.headers?.['user-agent'];
    const userAgent = typeof rawUserAgent === 'string'
      ? stripControlChars(rawUserAgent).slice(0, MAX_USER_AGENT_LENGTH)
      : null;

    const meta = {
      requestId,
      method,
      path: redactedPath,
      statusCode,
      durationMs,
      ip,
      userId,
      agencyId,
      userAgent,
    };

    const accessMessage = `${method} ${redactedPath} ${statusCode} ${durationMs}ms`;
    if (statusCode >= 500) {
      logger.error(accessMessage, meta);
    } else if (statusCode >= 400) {
      logger.warn(accessMessage, meta);
    } else {
      logger.info(accessMessage, meta);
    }

    const shouldAuditDb =
      (MUTATION_METHODS.has(method) || SECURITY_STATUS_CODES.has(statusCode)) &&
      !isExcludedFromDbAudit(pathname) &&
      !res.locals?.auditLogged;

    if (!shouldAuditDb) return;

    const details = {
      requestId,
      method,
      path: redactedPath,
      statusCode,
      durationMs,
      ip,
      userAgent,
    };

    if (req.params?.id) {
      details.entityId = stripControlChars(String(req.params.id)).slice(0, MAX_FIELD_LENGTH);
    }
    if (res.locals?.auditReason) {
      details.reason = stripControlChars(String(res.locals.auditReason)).slice(0, MAX_FIELD_LENGTH);
    }
    const bodyKeys = getSafeBodyKeys(req.body);
    if (bodyKeys) {
      details.bodyKeys = bodyKeys;
    }

    const action = buildAuditAction(method, statusCode, pathname);

    // Lazy require avoids circular dependency during app bootstrap
    const { logAction } = require('../controllers/auditController');
    Promise.resolve(logAction(agencyId, userId, action, details)).catch((err) => {
      logger.error('Async audit dispatch failed', {
        requestId,
        action,
        error: err?.message,
      });
    });
  });

  next();
}

module.exports = auditMiddleware;
module.exports.isExcludedFromDbAudit = isExcludedFromDbAudit;
module.exports.extractPathWithoutQuery = extractPathWithoutQuery;
module.exports.buildAuditAction = buildAuditAction;
