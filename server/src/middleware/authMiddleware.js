const prisma = require('../services/db');
const logger = require('../services/logger');
const {
  parseBearerToken,
  verifySessionJwt,
  isRelayTokenVersionValid,
  isJwtError
} = require('../utils/jwt');

module.exports = async (req, res, next) => {
  const safePath = String(req.originalUrl || req.path || '').split('?')[0];

  try {
    const token = parseBearerToken(req.headers.authorization);
    if (!token) {
      return res.status(401).json({ message: 'No token provided' });
    }

    const decoded = verifySessionJwt(token);

    // Jediný DB lookup: čerstvá role (autorita) + tokenVersion (revokace relay tokenů).
    // #7: NIKDY nedůvěřujeme roli zapečené v JWT — zastará, jakmile admin uživateli
    // roli změní (degradace/povýšení). Autoritou je vždy aktuální role z DB.
    const dbUser = await prisma.user.findUnique({
      where: { id: decoded.userId },
      select: {
        tokenVersion: true,
        role: { select: { name: true, isManager: true, isAppOwner: true } }
      }
    });

    // Relay tokeny (automatizace) jsou revokovatelné přes user.tokenVersion.
    if (decoded.type === 'relay') {
      if (!dbUser || !isRelayTokenVersionValid(decoded.tv, dbUser.tokenVersion)) {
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
  } catch (err) {
    if (err?.code === 'INVALID_TOKEN_TYPE') {
      logger.warn('[Auth] Invalid token type rejected', {
        ip: req.ip,
        path: safePath
      });
      return res.status(401).json({ message: 'Invalid token type' });
    }

    if (isJwtError(err)) {
      logger.warn('[Auth] JWT verification failed', {
        errorType: err.name,
        ip: req.ip,
        path: safePath
      });
      return res.status(401).json({ message: 'Invalid or expired token' });
    }

    logger.error('[Auth] Unexpected auth error', {
      error: err?.message,
      ip: req.ip,
      path: safePath
    });
    return res.status(500).json({ message: 'Authentication service error' });
  }
};
