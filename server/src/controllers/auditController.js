const prisma = require('../services/db');
const logger = require('../services/logger');
const { isEffectiveAdmin } = require('./roleController');
const { redactSensitiveData, redactInlineSecrets, stripControlChars } = require('../utils/redact');
const crypto = require('crypto');

const GLOBAL_CHAIN_KEY = '__global__';
const agencyChains = new Map();
const MAX_LIMIT = 200;
const DEFAULT_LIMIT = 50;
const MAX_ACTION_LENGTH = 200;

function serializeForAgency(agencyId, task) {
  const key = agencyId || GLOBAL_CHAIN_KEY;
  const previous = agencyChains.get(key) || Promise.resolve();
  const next = previous
    .catch(() => {})
    .then(task);

  const tracked = next
    .catch(() => {})
    .finally(() => {
      if (agencyChains.get(key) === tracked) {
        agencyChains.delete(key);
      }
    });

  agencyChains.set(key, tracked);
  return next;
}

function normalizeDetails(details) {
  if (details === null || details === undefined) return null;
  const redacted = redactSensitiveData(details);
  if (typeof redacted === 'string') return redacted;
  try {
    return JSON.stringify(redacted);
  } catch {
    return '[Unserializable details]';
  }
}

// Utility: log an audit event (call from other controllers or middleware)
exports.logAction = async (agencyId, userId, action, details = null) => {
  const safeAgencyId = agencyId || null;
  const safeUserId = userId || null;
  const safeAction = redactInlineSecrets(stripControlChars(String(action || 'UNKNOWN_ACTION')), MAX_ACTION_LENGTH);
  const safeDetails = normalizeDetails(details);

  try {
    return await serializeForAgency(safeAgencyId, async () => {
      // 1. Get the last log's hash to build the chain (serialized per agency, deterministic order)
      const lastLog = await prisma.auditLog.findFirst({
        where: { agencyId: safeAgencyId },
        orderBy: [{ timestamp: 'desc' }, { id: 'desc' }]
      });
      const previousHash = lastLog?.integrityHash || 'NEXUS_ROOT_HASH';

      // 2. Prepare data for hashing
      const timestamp = new Date();
      const dataToHash = `${safeAgencyId}|${safeUserId}|${safeAction}|${JSON.stringify(safeDetails)}|${timestamp.toISOString()}|${previousHash}`;

      // 3. Calculate SHA-256 hash
      const hash = crypto.createHash('sha256').update(dataToHash).digest('hex');

      // 4. Create log entry
      return prisma.auditLog.create({
        data: {
          agencyId: safeAgencyId,
          userId: safeUserId,
          action: safeAction,
          details: safeDetails,
          timestamp,
          integrityHash: hash
        }
      });
    });
  } catch (err) {
    logger.error('Audit log write error', {
      agencyId: safeAgencyId,
      userId: safeUserId,
      action: safeAction,
      error: err.message
    });
    return null;
  }
};

// GET /api/audit-logs — list audit logs for the agency
exports.getAuditLogs = async (req, res) => {
  try {
    const { agencyId, role } = req.user;
    const effectiveAdmin = await isEffectiveAdmin(role, agencyId);

    // Only Agency Admin (or merged Manager) or App Owner can access audit logs
    if (!effectiveAdmin && !role?.isAppOwner) {
      return res.status(403).json({ message: 'Only Agency Admin can access audit logs' });
    }

    // Agency-scoped users must never access global (agencyId: null) or cross-agency logs
    if (!role?.isAppOwner && !agencyId) {
      return res.status(403).json({ message: 'Agency scope required to access audit logs' });
    }

    const parsedPage = Number.parseInt(req.query.page, 10);
    const parsedLimit = Number.parseInt(req.query.limit, 10);
    const page = Number.isFinite(parsedPage) && parsedPage >= 1 ? parsedPage : 1;
    const limit = Number.isFinite(parsedLimit) && parsedLimit >= 1
      ? Math.min(parsedLimit, MAX_LIMIT)
      : DEFAULT_LIMIT;
    const skip = (page - 1) * limit;

    const { action, userId } = req.query;
    const where = role?.isAppOwner ? {} : { agencyId };
    if (typeof action === 'string' && action.trim()) {
      where.action = { contains: action.trim().slice(0, MAX_ACTION_LENGTH), mode: 'insensitive' };
    }
    if (typeof userId === 'string' && userId.trim()) {
      where.userId = userId.trim().slice(0, 128);
    }

    const [logs, total] = await Promise.all([
      prisma.auditLog.findMany({
        where,
        include: {
          user: { select: { id: true, name: true, email: true } }
        },
        orderBy: { timestamp: 'desc' },
        skip,
        take: limit
      }),
      prisma.auditLog.count({ where })
    ]);

    res.json({
      logs: logs.map(l => ({
        id: l.id,
        action: l.action,
        details: l.details,
        userName: l.user?.name || 'System',
        userEmail: l.user?.email || null,
        timestamp: l.timestamp,
        hash: l.integrityHash
      })),
      total,
      page,
      pages: Math.ceil(total / limit)
    });
  } catch (error) {
    logger.error('Error fetching audit logs', { error: error.message });
    res.status(500).json({ message: 'Failed to fetch audit logs' });
  }
};
