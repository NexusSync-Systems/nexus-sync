const jwt = require('jsonwebtoken');

const JWT_ALGORITHM = 'HS256';
const JWT_SECRET_MIN_LENGTH = 32;
const ALLOWED_SESSION_TOKEN_TYPES = new Set(['relay']);

function parseBearerToken(authHeader) {
  if (typeof authHeader !== 'string') {
    return null;
  }

  const parts = authHeader.split(' ');
  if (parts.length !== 2 || parts[0] !== 'Bearer' || !parts[1] || /\s/.test(parts[1])) {
    return null;
  }

  return parts[1];
}

function createInvalidTokenTypeError(message = 'Invalid token type') {
  const err = new Error(message);
  err.name = 'InvalidTokenTypeError';
  err.code = 'INVALID_TOKEN_TYPE';
  return err;
}

function getValidatedJwtSecret() {
  const secret = process.env.JWT_SECRET;
  if (typeof secret !== 'string' || secret.length < JWT_SECRET_MIN_LENGTH) {
    const err = new Error('JWT_SECRET is not properly configured');
    err.name = 'JwtConfigurationError';
    err.code = 'JWT_SECRET_MISCONFIGURED';
    throw err;
  }
  return secret;
}

function verifySessionJwt(token) {
  const secret = getValidatedJwtSecret();

  if (typeof token !== 'string' || token.length === 0) {
    throw new jwt.JsonWebTokenError('jwt must be provided');
  }

  const decoded = jwt.verify(token, secret, {
    algorithms: [JWT_ALGORITHM]
  });

  if (
    !decoded ||
    typeof decoded !== 'object' ||
    Array.isArray(decoded) ||
    typeof decoded.userId !== 'string' ||
    decoded.userId.trim().length === 0
  ) {
    throw new jwt.JsonWebTokenError('Invalid token payload');
  }

  // Allowlist session token types so single-purpose tokens (password_reset,
  // email_verification, invite, etc.) can never act as session bearers.
  if (decoded.type !== undefined && !ALLOWED_SESSION_TOKEN_TYPES.has(decoded.type)) {
    throw createInvalidTokenTypeError('Invalid token type');
  }

  return decoded;
}

function isRelayTokenVersionValid(decodedTv, dbTokenVersion) {
  const expectedTv = Number.isInteger(dbTokenVersion) ? dbTokenVersion : 0;
  const tokenTv = decodedTv === undefined ? 0 : decodedTv;
  return Number.isInteger(tokenTv) && tokenTv === expectedTv;
}

function isJwtError(err) {
  return Boolean(
    err && (
      err.name === 'JsonWebTokenError' ||
      err.name === 'TokenExpiredError' ||
      err.name === 'NotBeforeError' ||
      err.code === 'INVALID_TOKEN_TYPE'
    )
  );
}

module.exports = {
  JWT_ALGORITHM,
  JWT_SECRET_MIN_LENGTH,
  parseBearerToken,
  verifySessionJwt,
  isRelayTokenVersionValid,
  isJwtError
};
