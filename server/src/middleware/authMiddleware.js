const jwt = require('jsonwebtoken');
const prisma = require('../services/db');

const ALLOWED_TOKEN_TYPES = new Set(['access', 'relay']);

function setAuditReason(res, reason) {
  if (res && res.locals) {
    res.locals.auditReason = reason;
  }
}

module.exports = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      setAuditReason(res, 'missing_token');
      return res.status(401).json({ message: 'No token provided' });
    }

    const token = authHeader.split(' ')[1];
    if (!token) {
      setAuditReason(res, 'missing_token');
      return res.status(401).json({ message: 'No token provided' });
    }

    const decoded = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });

    // Allowlist token types: standard access tokens omit `type` (undefined),
    // explicit 'access' and 'relay' are allowed. Single-purpose tokens
    // (e.g. password_reset, refresh, or unknown types) must never act as bearers.
    if (decoded.type !== undefined && !ALLOWED_TOKEN_TYPES.has(decoded.type)) {
      setAuditReason(res, 'invalid_token_type');
      return res.status(401).json({ message: 'Invalid token type' });
    }

    if (typeof decoded.userId !== 'string' || !decoded.userId.trim()) {
      setAuditReason(res, 'invalid_token_payload');
      return res.status(401).json({ message: 'Invalid token payload' });
    }

    // Jediný DB lookup: čerstvá role (autorita vč. permissions) + tokenVersion (revokace relay tokenů).
    // #7: NIKDY nedůvěřujeme roli zapečené v JWT — zastará, jakmile admin uživateli
    // roli změní (degradace/povýšení). Autoritou je vždy aktuální role z DB.
    const dbUser = await prisma.user.findUnique({
      where: { id: decoded.userId },
      select: {
        tokenVersion: true,
        role: { select: { name: true, isManager: true, isAppOwner: true, permissions: true } }
      }
    });

    // Relay tokeny (automatizace) jsou revokovatelné přes user.tokenVersion.
    if (decoded.type === 'relay') {
      if (!dbUser || (decoded.tv || 0) !== (dbUser.tokenVersion || 0)) {
        setAuditReason(res, 'relay_token_revoked');
        return res.status(401).json({ message: 'Relay token revoked' });
      }
    }

    // Čerstvá role z DB přepíše zastaralý snapshot v tokenu. Když uživatel v DB není
    // (smazaný účet), roli nepřepisujeme — access token je krátkodobý a refresh
    // takovému účtu stejně selže; instant revokace smazaného účtu řeší tokenVersion.
    if (dbUser?.role) {
      decoded.role = dbUser.role;
    }

    req.user = decoded;
    next();
  } catch {
    setAuditReason(res, 'invalid_or_expired_token');
    return res.status(401).json({ message: 'Invalid or expired token' });
  }
};
