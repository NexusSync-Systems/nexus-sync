const http = require('http');
const jwt = require('jsonwebtoken');
const request = require('supertest');

jest.mock('../src/services/db');
jest.mock('../src/services/logger');
jest.mock('../src/services/alertService');

const mockUse = jest.fn();
const mockOn = jest.fn();
jest.mock('socket.io', () => ({
  Server: jest.fn().mockImplementation(() => ({
    use: mockUse,
    on: mockOn,
    sockets: { adapter: { rooms: new Map() } }
  }))
}));

const prismaMock = require('../src/services/db');
const loggerMock = require('../src/services/logger');
const app = require('../src/app');
const { init: initSocket, resolveSocketUser } = require('../src/services/socket');
const {
  JWT_ALGORITHM,
  parseBearerToken,
  verifySessionJwt,
  isRelayTokenVersionValid,
  isJwtError
} = require('../src/utils/jwt');

function makeUnsignedNoneToken(payload) {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.`;
}

function serializedLogArgs(fn) {
  return JSON.stringify(fn.mock.calls);
}

afterEach(() => {
  jest.clearAllMocks();
});

describe('utils/jwt', () => {
  it('parses only valid single-space Bearer headers', () => {
    expect(parseBearerToken('Bearer valid.jwt.token')).toBe('valid.jwt.token');
    expect(parseBearerToken(undefined)).toBeNull();
    expect(parseBearerToken(null)).toBeNull();
    expect(parseBearerToken(123)).toBeNull();
    expect(parseBearerToken('NotBearer token')).toBeNull();
    expect(parseBearerToken('bearer valid.jwt.token')).toBeNull();
    expect(parseBearerToken('Bearer ')).toBeNull();
    expect(parseBearerToken('Bearer token extra')).toBeNull();
    expect(parseBearerToken('Bearer  token')).toBeNull();
    expect(parseBearerToken('Bearer\ttoken')).toBeNull();
    expect(parseBearerToken('Bearer token\t')).toBeNull();
    expect(parseBearerToken('Bearer token\n')).toBeNull();
    expect(parseBearerToken(['Bearer valid.jwt.token'])).toBeNull();
  });

  it('accepts valid HS256 session JWT with non-empty string userId', () => {
    const token = jwt.sign(
      { userId: 'user-1', agencyId: 'agency-1' },
      process.env.JWT_SECRET,
      { algorithm: JWT_ALGORITHM, expiresIn: '1h' }
    );

    const decoded = verifySessionJwt(token);
    expect(decoded.userId).toBe('user-1');
    expect(decoded.agencyId).toBe('agency-1');
  });

  it('rejects alg: none, HS384, HS512, tampered signature, and future nbf tokens', () => {
    const noneToken = makeUnsignedNoneToken({ userId: 'user-1' });
    const hs384Token = jwt.sign(
      { userId: 'user-1' },
      process.env.JWT_SECRET,
      { algorithm: 'HS384', expiresIn: '1h' }
    );
    const hs512Token = jwt.sign(
      { userId: 'user-1' },
      process.env.JWT_SECRET,
      { algorithm: 'HS512', expiresIn: '1h' }
    );
    const validToken = jwt.sign(
      { userId: 'user-1' },
      process.env.JWT_SECRET,
      { algorithm: JWT_ALGORITHM, expiresIn: '1h' }
    );
    const parts = validToken.split('.');
    const lastChar = parts[2].slice(-1);
    const tamperedSig = parts[2].slice(0, -1) + (lastChar === 'a' ? 'b' : 'a');
    const tamperedToken = `${parts[0]}.${parts[1]}.${tamperedSig}`;
    const notYetValid = jwt.sign(
      { userId: 'user-1' },
      process.env.JWT_SECRET,
      { algorithm: JWT_ALGORITHM, notBefore: '10m' }
    );

    expect(() => verifySessionJwt(noneToken)).toThrow();
    expect(() => verifySessionJwt(hs384Token)).toThrow();
    expect(() => verifySessionJwt(hs512Token)).toThrow();
    expect(() => verifySessionJwt(tamperedToken)).toThrow();
    expect(() => verifySessionJwt(notYetValid)).toThrow(jwt.NotBeforeError);
  });

  it('rejects non-string or empty token inputs', () => {
    for (const invalidInput of [undefined, null, '', 123, {}, []]) {
      expect(() => verifySessionJwt(invalidInput)).toThrow(jwt.JsonWebTokenError);
    }
  });

  it('rejects missing, whitespace-only, or non-string userId and non-object payloads', () => {
    const missingUserId = jwt.sign({ agencyId: 'agency-1' }, process.env.JWT_SECRET, {
      algorithm: JWT_ALGORITHM
    });
    const emptyUserId = jwt.sign({ userId: '' }, process.env.JWT_SECRET, {
      algorithm: JWT_ALGORITHM
    });
    const whitespaceUserId = jwt.sign({ userId: '   ' }, process.env.JWT_SECRET, {
      algorithm: JWT_ALGORITHM
    });
    const numericUserId = jwt.sign({ userId: 42 }, process.env.JWT_SECRET, {
      algorithm: JWT_ALGORITHM
    });
    const stringPayload = jwt.sign('plain-string-payload', process.env.JWT_SECRET, {
      algorithm: JWT_ALGORITHM
    });

    expect(() => verifySessionJwt(missingUserId)).toThrow();
    expect(() => verifySessionJwt(emptyUserId)).toThrow();
    expect(() => verifySessionJwt(whitespaceUserId)).toThrow();
    expect(() => verifySessionJwt(numericUserId)).toThrow();
    expect(() => verifySessionJwt(stringPayload)).toThrow();
  });

  it('rejects password_reset single-purpose token with INVALID_TOKEN_TYPE', () => {
    const resetToken = jwt.sign(
      { userId: 'user-1', type: 'password_reset' },
      process.env.JWT_SECRET,
      { algorithm: JWT_ALGORITHM }
    );

    let thrown;
    try {
      verifySessionJwt(resetToken);
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeDefined();
    expect(thrown.code).toBe('INVALID_TOKEN_TYPE');
    expect(isJwtError(thrown)).toBe(true);
  });

  it('distinguishes JWT errors from arbitrary database errors', () => {
    expect(isJwtError(new jwt.JsonWebTokenError('bad'))).toBe(true);
    expect(isJwtError(new jwt.TokenExpiredError('expired', new Date()))).toBe(true);
    expect(isJwtError(new jwt.NotBeforeError('not active', new Date()))).toBe(true);
    expect(isJwtError({ code: 'INVALID_TOKEN_TYPE' })).toBe(true);
    expect(isJwtError({ code: 'JWT_SECRET_MISCONFIGURED' })).toBe(false);
    expect(isJwtError(new Error('Database connection lost'))).toBe(false);
    expect(isJwtError(null)).toBe(false);
  });

  it('rejects any non-allowlisted decoded.type claim (not just password_reset)', () => {
    for (const disallowedType of ['email_verification', 'invite', '2fa_pending', 123, null]) {
      const token = jwt.sign(
        { userId: 'user-1', type: disallowedType },
        process.env.JWT_SECRET,
        { algorithm: JWT_ALGORITHM }
      );
      let thrown;
      try {
        verifySessionJwt(token);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeDefined();
      expect(thrown.code).toBe('INVALID_TOKEN_TYPE');
    }

    const relayToken = jwt.sign(
      { userId: 'user-1', type: 'relay', tv: 0 },
      process.env.JWT_SECRET,
      { algorithm: JWT_ALGORITHM }
    );
    expect(verifySessionJwt(relayToken).type).toBe('relay');
  });

  it('validates relay tokenVersion strictly without falsy coercion', () => {
    expect(isRelayTokenVersionValid(0, 0)).toBe(true);
    expect(isRelayTokenVersionValid(undefined, 0)).toBe(true);
    expect(isRelayTokenVersionValid(2, 2)).toBe(true);
    expect(isRelayTokenVersionValid(1, 2)).toBe(false);
    expect(isRelayTokenVersionValid(false, 0)).toBe(false);
    expect(isRelayTokenVersionValid('', 0)).toBe(false);
    expect(isRelayTokenVersionValid(null, 0)).toBe(false);
    expect(isRelayTokenVersionValid('0', 0)).toBe(false);
    expect(isRelayTokenVersionValid(NaN, 0)).toBe(false);
  });

  it('throws non-JWT configuration error when JWT_SECRET is missing or too short', () => {
    const originalSecret = process.env.JWT_SECRET;
    try {
      const token = jwt.sign({ userId: 'user-1' }, originalSecret, { algorithm: JWT_ALGORITHM });
      process.env.JWT_SECRET = 'too-short';
      let thrown;
      try {
        verifySessionJwt(token);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeDefined();
      expect(thrown.code).toBe('JWT_SECRET_MISCONFIGURED');
      expect(isJwtError(thrown)).toBe(false);
    } finally {
      process.env.JWT_SECRET = originalSecret;
    }
  });
});

describe('HTTP authMiddleware JWT verification', () => {
  it('rejects missing, empty, wrong-scheme, and extra-segment Authorization headers with 401', async () => {
    const headers = [
      undefined,
      'NotBearer abc',
      'Bearer ',
      'Bearer token extra',
      'Bearer  token'
    ];

    for (const header of headers) {
      const req = request(app).get('/api/auth/me');
      if (header !== undefined) {
        req.set('Authorization', header);
      }
      const res = await req;
      expect(res.status).toBe(401);
      expect(res.body.message).toBe('No token provided');
    }
  });

  it('rejects invalid signature, expired, alg:none, and HS512 tokens and logs without raw token', async () => {
    const invalidSig = jwt.sign({ userId: 'user-1' }, 'wrong-secret-key-that-is-32-chars-long!', {
      algorithm: JWT_ALGORITHM
    });
    const expired = jwt.sign({ userId: 'user-1' }, process.env.JWT_SECRET, {
      algorithm: JWT_ALGORITHM,
      expiresIn: '-5s'
    });
    const noneToken = makeUnsignedNoneToken({ userId: 'user-1' });
    const hs512Token = jwt.sign({ userId: 'user-1' }, process.env.JWT_SECRET, {
      algorithm: 'HS512'
    });

    for (const token of [invalidSig, expired, noneToken, hs512Token]) {
      jest.clearAllMocks();
      const res = await request(app)
        .get('/api/auth/me?token=query-secret-value')
        .set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(401);
      expect(res.body.message).toBe('Invalid or expired token');
      expect(loggerMock.warn).toHaveBeenCalledTimes(1);
      expect(loggerMock.warn).toHaveBeenCalledWith(
        '[Auth] JWT verification failed',
        expect.objectContaining({
          errorType: expect.any(String),
          path: '/api/auth/me'
        })
      );
      const logged = serializedLogArgs(loggerMock.warn);
      expect(logged).not.toContain(token);
      expect(logged).not.toContain('query-secret-value');
    }
  });

  it('rejects password_reset tokens on HTTP routes with 401 Invalid token type', async () => {
    const resetToken = jwt.sign(
      { userId: 'user-1', type: 'password_reset' },
      process.env.JWT_SECRET,
      { algorithm: JWT_ALGORITHM }
    );

    const res = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${resetToken}`);

    expect(res.status).toBe(401);
    expect(res.body.message).toBe('Invalid token type');
    expect(prismaMock.user.findUnique).not.toHaveBeenCalled();
    expect(loggerMock.warn).toHaveBeenCalledWith(
      '[Auth] Invalid token type rejected',
      expect.objectContaining({ path: '/api/auth/me' })
    );
    expect(serializedLogArgs(loggerMock.warn)).not.toContain(resetToken);
  });

  it('rejects not-yet-valid (nbf) tokens with 401 and logs NotBeforeError without calling DB', async () => {
    const nbfToken = jwt.sign(
      { userId: 'user-1' },
      process.env.JWT_SECRET,
      { algorithm: JWT_ALGORITHM, notBefore: '5m' }
    );

    const res = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${nbfToken}`);

    expect(res.status).toBe(401);
    expect(res.body.message).toBe('Invalid or expired token');
    expect(prismaMock.user.findUnique).not.toHaveBeenCalled();
    expect(loggerMock.warn).toHaveBeenCalledWith(
      '[Auth] JWT verification failed',
      expect.objectContaining({
        errorType: 'NotBeforeError',
        path: '/api/auth/me'
      })
    );
    expect(serializedLogArgs(loggerMock.warn)).not.toContain(nbfToken);
  });

  it('overrides stale role baked into JWT with fresh role from database', async () => {
    const staleAdminToken = jwt.sign(
      {
        userId: 'user-1',
        agencyId: 'agency-1',
        role: { name: 'App Owner', isManager: true, isAppOwner: true }
      },
      process.env.JWT_SECRET,
      { algorithm: JWT_ALGORITHM, expiresIn: '1h' }
    );

    prismaMock.user.findUnique.mockResolvedValueOnce({
      tokenVersion: 0,
      role: { name: 'Operator', isManager: false, isAppOwner: false }
    });

    const authMiddleware = require('../src/middleware/authMiddleware');
    const req = {
      headers: { authorization: `Bearer ${staleAdminToken}` },
      originalUrl: '/api/profiles',
      ip: '127.0.0.1'
    };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();

    await authMiddleware(req, res, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(req.user.role).toEqual({
      name: 'Operator',
      isManager: false,
      isAppOwner: false
    });
  });

  it('rejects tokens with missing or non-string userId without DB lookup', async () => {
    const badPayload = jwt.sign(
      { userId: 12345 },
      process.env.JWT_SECRET,
      { algorithm: JWT_ALGORITHM }
    );

    const res = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${badPayload}`);

    expect(res.status).toBe(401);
    expect(res.body.message).toBe('Invalid or expired token');
    expect(prismaMock.user.findUnique).not.toHaveBeenCalled();
  });

  it('rejects revoked relay token on tokenVersion mismatch or missing user', async () => {
    const relayToken = jwt.sign(
      { userId: 'user-1', agencyId: 'agency-1', type: 'relay', tv: 1 },
      process.env.JWT_SECRET,
      { algorithm: JWT_ALGORITHM }
    );

    prismaMock.user.findUnique.mockResolvedValueOnce({
      tokenVersion: 2,
      role: { name: 'App Owner', isManager: true, isAppOwner: true }
    });
    const mismatchRes = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${relayToken}`);
    expect(mismatchRes.status).toBe(401);
    expect(mismatchRes.body.message).toBe('Relay token revoked');

    prismaMock.user.findUnique.mockResolvedValueOnce(null);
    const missingUserRes = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${relayToken}`);
    expect(missingUserRes.status).toBe(401);
    expect(missingUserRes.body.message).toBe('Relay token revoked');

    // Non-integer falsy/string tv must not coerce to 0
    const coercedRelayToken = jwt.sign(
      { userId: 'user-1', agencyId: 'agency-1', type: 'relay', tv: '0' },
      process.env.JWT_SECRET,
      { algorithm: JWT_ALGORITHM }
    );
    prismaMock.user.findUnique.mockResolvedValueOnce({
      tokenVersion: 0,
      role: { name: 'App Owner', isManager: true, isAppOwner: true }
    });
    const coercedRes = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${coercedRelayToken}`);
    expect(coercedRes.status).toBe(401);
    expect(coercedRes.body.message).toBe('Relay token revoked');
  });

  it('returns 500 and logs error when JWT_SECRET is misconfigured at runtime', async () => {
    const originalSecret = process.env.JWT_SECRET;
    const token = jwt.sign(
      { userId: 'user-1', agencyId: 'agency-1' },
      originalSecret,
      { algorithm: JWT_ALGORITHM, expiresIn: '1h' }
    );
    try {
      delete process.env.JWT_SECRET;
      const res = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(500);
      expect(res.body.message).toBe('Authentication service error');
      expect(loggerMock.error).toHaveBeenCalledWith(
        '[Auth] Unexpected auth error',
        expect.objectContaining({
          error: 'JWT_SECRET is not properly configured',
          path: '/api/auth/me'
        })
      );
      expect(serializedLogArgs(loggerMock.error)).not.toContain(token);
    } finally {
      process.env.JWT_SECRET = originalSecret;
    }
  });

  it('returns 500 and logs error when database lookup fails during auth', async () => {
    const token = jwt.sign(
      { userId: 'user-1', agencyId: 'agency-1' },
      process.env.JWT_SECRET,
      { algorithm: JWT_ALGORITHM, expiresIn: '1h' }
    );
    prismaMock.user.findUnique.mockRejectedValueOnce(new Error('DB pool exhausted'));

    const res = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(500);
    expect(res.body.message).toBe('Authentication service error');
    expect(loggerMock.error).toHaveBeenCalledWith(
      '[Auth] Unexpected auth error',
      expect.objectContaining({
        error: 'DB pool exhausted',
        path: '/api/auth/me'
      })
    );
    expect(serializedLogArgs(loggerMock.error)).not.toContain(token);
  });

  it('returns 500 when database lookup fails for a relay token', async () => {
    const relayToken = jwt.sign(
      { userId: 'user-1', agencyId: 'agency-1', type: 'relay', tv: 0 },
      process.env.JWT_SECRET,
      { algorithm: JWT_ALGORITHM, expiresIn: '1h' }
    );
    prismaMock.user.findUnique.mockRejectedValueOnce(new Error('Connection terminated'));

    const res = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${relayToken}`);

    expect(res.status).toBe(500);
    expect(res.body.message).toBe('Authentication service error');
    expect(serializedLogArgs(loggerMock.error)).not.toContain(relayToken);
  });

  it('keeps non-relay compatibility when dbUser lookup returns null', async () => {
    const token = jwt.sign(
      {
        userId: 'user-legacy',
        agencyId: 'agency-1',
        role: { name: 'Operator', isManager: false, isAppOwner: false }
      },
      process.env.JWT_SECRET,
      { algorithm: JWT_ALGORITHM, expiresIn: '1h' }
    );
    prismaMock.user.findUnique.mockResolvedValueOnce(null);

    const authMiddleware = require('../src/middleware/authMiddleware');
    const req = {
      headers: { authorization: `Bearer ${token}` },
      originalUrl: '/api/profiles',
      ip: '127.0.0.1'
    };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();

    await authMiddleware(req, res, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(req.user.userId).toBe('user-legacy');
  });
});

describe('Socket.IO JWT verification', () => {
  it('accepts valid HS256 session JWT in resolveSocketUser', async () => {
    const token = jwt.sign(
      { userId: 'user-1', agencyId: 'agency-1' },
      process.env.JWT_SECRET,
      { algorithm: JWT_ALGORITHM, expiresIn: '1h' }
    );

    const user = await resolveSocketUser({ token });
    expect(user.userId).toBe('user-1');
    expect(user.agencyId).toBe('agency-1');
  });

  it('accepts valid relay token when tokenVersion matches (including default 0)', async () => {
    const relayToken = jwt.sign(
      { userId: 'user-1', agencyId: 'agency-1', type: 'relay' },
      process.env.JWT_SECRET,
      { algorithm: JWT_ALGORITHM, expiresIn: '1h' }
    );

    prismaMock.user.findUnique.mockResolvedValueOnce({ tokenVersion: 0 });
    const user = await resolveSocketUser({ token: relayToken });
    expect(user.userId).toBe('user-1');
    expect(user.type).toBe('relay');
  });

  it('rejects null, empty, or non-string token inputs in resolveSocketUser', async () => {
    await expect(resolveSocketUser(null)).rejects.toThrow('No token provided');
    await expect(resolveSocketUser({})).rejects.toThrow('No token provided');
    await expect(resolveSocketUser({ token: '' })).rejects.toThrow('No token provided');
    await expect(resolveSocketUser({ token: { forged: true } })).rejects.toThrow();
    await expect(resolveSocketUser({ token: ['tok1', 'tok2'] })).rejects.toThrow();
    await expect(resolveSocketUser({ apiKey: ['key', 'secret'] })).rejects.toThrow('Invalid API key');
  });

  it('rejects alg:none, HS512, expired, password_reset, and invalid userId in resolveSocketUser', async () => {
    const badTokens = [
      makeUnsignedNoneToken({ userId: 'user-1' }),
      jwt.sign({ userId: 'user-1' }, process.env.JWT_SECRET, { algorithm: 'HS512' }),
      jwt.sign({ userId: 'user-1' }, process.env.JWT_SECRET, { algorithm: JWT_ALGORITHM, expiresIn: '-1s' }),
      jwt.sign({ userId: 'user-1', type: 'password_reset' }, process.env.JWT_SECRET, { algorithm: JWT_ALGORITHM }),
      jwt.sign({ agencyId: 'agency-1' }, process.env.JWT_SECRET, { algorithm: JWT_ALGORITHM }),
      jwt.sign({ userId: 99 }, process.env.JWT_SECRET, { algorithm: JWT_ALGORITHM })
    ];

    for (const token of badTokens) {
      await expect(resolveSocketUser({ token })).rejects.toThrow();
    }
  });

  it('rejects revoked relay token in resolveSocketUser', async () => {
    const relayToken = jwt.sign(
      { userId: 'user-1', agencyId: 'agency-1', type: 'relay', tv: 0 },
      process.env.JWT_SECRET,
      { algorithm: JWT_ALGORITHM }
    );

    prismaMock.user.findUnique.mockResolvedValueOnce({ tokenVersion: 1 });
    await expect(resolveSocketUser({ token: relayToken })).rejects.toThrow('Relay token revoked');

    prismaMock.user.findUnique.mockResolvedValueOnce(null);
    await expect(resolveSocketUser({ token: relayToken })).rejects.toThrow('Relay token revoked');

    const badTvRelayToken = jwt.sign(
      { userId: 'user-1', agencyId: 'agency-1', type: 'relay', tv: false },
      process.env.JWT_SECRET,
      { algorithm: JWT_ALGORITHM }
    );
    prismaMock.user.findUnique.mockResolvedValueOnce({ tokenVersion: 0 });
    await expect(resolveSocketUser({ token: badTvRelayToken })).rejects.toThrow('Relay token revoked');
  });

  it('sanitizes internal errors and logs rejected socket handshakes without secrets', async () => {
    initSocket(http.createServer());
    expect(mockUse).toHaveBeenCalledTimes(1);
    const handshakeMiddleware = mockUse.mock.calls[0][0];

    // Internal DB error must not leak details to client
    const relayToken = jwt.sign(
      { userId: 'user-1', agencyId: 'agency-1', type: 'relay', tv: 0 },
      process.env.JWT_SECRET,
      { algorithm: JWT_ALGORITHM }
    );
    prismaMock.user.findUnique.mockRejectedValueOnce(
      new Error('Invalid prisma.user.findUnique() invocation at postgres://secret')
    );

    const dbErr = await new Promise((resolve) => {
      handshakeMiddleware({ id: 'sock-1', handshake: { auth: { token: relayToken }, query: {} } }, resolve);
    });
    expect(dbErr).toBeInstanceOf(Error);
    expect(dbErr.message).toBe('Authentication error: Invalid or expired token');
    expect(dbErr.message).not.toContain('prisma');
    expect(dbErr.message).not.toContain('secret');
    expect(loggerMock.warn).toHaveBeenCalledWith(
      '[Socket Auth] Handshake rejected',
      expect.objectContaining({
        reason: 'auth_failed',
        socketId: 'sock-1'
      })
    );
    expect(serializedLogArgs(loggerMock.warn)).not.toContain(relayToken);

    // Password reset token rejected with safe explicit error
    jest.clearAllMocks();
    const resetToken = jwt.sign(
      { userId: 'user-1', type: 'password_reset' },
      process.env.JWT_SECRET,
      { algorithm: JWT_ALGORITHM }
    );
    const resetErr = await new Promise((resolve) => {
      handshakeMiddleware({ id: 'sock-2', handshake: { auth: { token: resetToken }, query: {} } }, resolve);
    });
    expect(resetErr).toBeInstanceOf(Error);
    expect(resetErr.message).toBe('Authentication error: Invalid token type');
    expect(serializedLogArgs(loggerMock.warn)).not.toContain(resetToken);

    // Invalid API key must never be leaked into logs
    jest.clearAllMocks();
    const secretApiKey = 'keyId123.super-secret-api-key-value';
    const apiKeyErr = await new Promise((resolve) => {
      handshakeMiddleware({ id: 'sock-3', handshake: { auth: { apiKey: secretApiKey }, query: {} } }, resolve);
    });
    expect(apiKeyErr).toBeInstanceOf(Error);
    expect(apiKeyErr.message).toBe('Authentication error: Invalid API key');
    expect(serializedLogArgs(loggerMock.warn)).not.toContain(secretApiKey);

    // Missing query object and missing token should fail cleanly without TypeError
    jest.clearAllMocks();
    const noTokenErr = await new Promise((resolve) => {
      handshakeMiddleware({ id: 'sock-4', handshake: { auth: {} } }, resolve);
    });
    expect(noTokenErr).toBeInstanceOf(Error);
    expect(noTokenErr.message).toBe('Authentication error: No token provided');

    // Array query token must be rejected safely without leaking secret values
    jest.clearAllMocks();
    const queryErr = await new Promise((resolve) => {
      handshakeMiddleware(
        { id: 'sock-5', handshake: { auth: {}, query: { token: ['secret-tok-1', 'secret-tok-2'] } } },
        resolve
      );
    });
    expect(queryErr).toBeInstanceOf(Error);
    expect(queryErr.message).toBe('Authentication error: Invalid or expired token');
    expect(serializedLogArgs(loggerMock.warn)).not.toContain('secret-tok-1');

    // Future nbf token reports NotBeforeError reason in logs without leaking token
    jest.clearAllMocks();
    const nbfToken = jwt.sign(
      { userId: 'user-1' },
      process.env.JWT_SECRET,
      { algorithm: JWT_ALGORITHM, notBefore: '5m' }
    );
    const nbfErr = await new Promise((resolve) => {
      handshakeMiddleware({ id: 'sock-6', handshake: { auth: { token: nbfToken }, query: {} } }, resolve);
    });
    expect(nbfErr).toBeInstanceOf(Error);
    expect(nbfErr.message).toBe('Authentication error: Invalid or expired token');
    expect(loggerMock.warn).toHaveBeenCalledWith(
      '[Socket Auth] Handshake rejected',
      expect.objectContaining({
        reason: 'NotBeforeError',
        socketId: 'sock-6'
      })
    );
    expect(serializedLogArgs(loggerMock.warn)).not.toContain(nbfToken);
  });
});

describe('authController JWT hardening', () => {
  it('signs access and relay tokens explicitly with HS256', async () => {
    const bcrypt = require('bcryptjs');
    const passwordHash = await bcrypt.hash('ValidPass1', 10);
    const user = {
      id: 'user-1',
      email: 'owner@agency.com',
      name: 'Owner',
      password: passwordHash,
      agencyId: 'agency-1',
      roleId: 'role-owner',
      tokenVersion: 3,
      role: { name: 'App Owner', isManager: true, isAppOwner: true },
      agency: { id: 'agency-1', name: 'Test Agency' },
      assignedProfiles: []
    };

    prismaMock.user.findUnique.mockResolvedValue(user);
    prismaMock.profile.findMany.mockResolvedValue([]);
    prismaMock.refreshToken.create.mockResolvedValue({ id: 'rt-1', token: 'refresh-tok' });

    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ email: 'owner@agency.com', password: 'ValidPass1' });
    expect(loginRes.status).toBe(200);
    const accessHeader = jwt.decode(loginRes.body.token, { complete: true }).header;
    expect(accessHeader.alg).toBe('HS256');

    prismaMock.user.findUnique.mockResolvedValue({
      ...user,
      tokenVersion: 3,
      role: { name: 'App Owner', isManager: true, isAppOwner: true }
    });
    const relayRes = await request(app)
      .get('/api/auth/relay-token')
      .set('Authorization', `Bearer ${loginRes.body.token}`);
    expect(relayRes.status).toBe(200);
    const relayHeader = jwt.decode(relayRes.body.token, { complete: true }).header;
    expect(relayHeader.alg).toBe('HS256');
  });

  it('rejects non-string token in resetPasswordConfirm safely with 400', async () => {
    const res = await request(app)
      .post('/api/auth/reset-password')
      .send({ token: { forged: true }, password: 'NewValidPassword1' });

    expect(res.status).toBe(400);
    expect(res.body).toHaveProperty('message', 'Invalid token');
    expect(prismaMock.user.findUnique).not.toHaveBeenCalled();
  });

  it('rejects malformed, session, wrong-secret, and HS512 tokens in resetPasswordConfirm', async () => {
    const malformedRes = await request(app)
      .post('/api/auth/reset-password')
      .send({ token: 'not-a-jwt', password: 'NewValidPassword1' });
    expect(malformedRes.status).toBe(400);
    expect(malformedRes.body.message).toBe('Invalid token');

    const sessionToken = jwt.sign(
      { userId: 'user-1', agencyId: 'agency-1' },
      process.env.JWT_SECRET,
      { algorithm: JWT_ALGORITHM, expiresIn: '1h' }
    );
    const sessionRes = await request(app)
      .post('/api/auth/reset-password')
      .send({ token: sessionToken, password: 'NewValidPassword1' });
    expect(sessionRes.status).toBe(400);
    expect(sessionRes.body.message).toBe('Invalid token');

    const user = { id: 'user-1', password: '$2a$12$existinghashedpasswordvalue' };
    prismaMock.user.findUnique.mockResolvedValueOnce(user);
    const wrongSecretReset = jwt.sign(
      { userId: 'user-1', type: 'password_reset' },
      process.env.JWT_SECRET,
      { algorithm: JWT_ALGORITHM, expiresIn: '1h' }
    );
    const wrongSecretRes = await request(app)
      .post('/api/auth/reset-password')
      .send({ token: wrongSecretReset, password: 'NewValidPassword1' });
    expect(wrongSecretRes.status).toBe(400);
    expect(wrongSecretRes.body.message).toBe('Invalid or expired reset token');

    prismaMock.user.findUnique.mockResolvedValueOnce(user);
    const hs512Reset = jwt.sign(
      { userId: 'user-1', type: 'password_reset' },
      process.env.JWT_SECRET + user.password,
      { algorithm: 'HS512', expiresIn: '1h' }
    );
    const hs512Res = await request(app)
      .post('/api/auth/reset-password')
      .send({ token: hs512Reset, password: 'NewValidPassword1' });
    expect(hs512Res.status).toBe(400);
    expect(hs512Res.body.message).toBe('Invalid or expired reset token');

    // Non-existent user returns generic message (no userId enumeration oracle)
    prismaMock.user.findUnique.mockResolvedValueOnce(null);
    const unknownUserReset = jwt.sign(
      { userId: 'non-existent-user', type: 'password_reset' },
      process.env.JWT_SECRET,
      { algorithm: JWT_ALGORITHM, expiresIn: '1h' }
    );
    const unknownUserRes = await request(app)
      .post('/api/auth/reset-password')
      .send({ token: unknownUserReset, password: 'NewValidPassword1' });
    expect(unknownUserRes.status).toBe(400);
    expect(unknownUserRes.body.message).toBe('Invalid or expired reset token');

    // Whitespace-only userId is rejected before DB lookup
    const whitespaceUserReset = jwt.sign(
      { userId: '   ', type: 'password_reset' },
      process.env.JWT_SECRET,
      { algorithm: JWT_ALGORITHM, expiresIn: '1h' }
    );
    const whitespaceUserRes = await request(app)
      .post('/api/auth/reset-password')
      .send({ token: whitespaceUserReset, password: 'NewValidPassword1' });
    expect(whitespaceUserRes.status).toBe(400);
    expect(whitespaceUserRes.body.message).toBe('Invalid token');
  });

  it('increments tokenVersion and revokes refresh tokens on successful password reset', async () => {
    const user = { id: 'user-1', password: '$2a$12$existinghashedpasswordvalue' };
    const validResetToken = jwt.sign(
      { userId: 'user-1', type: 'password_reset' },
      process.env.JWT_SECRET + user.password,
      { algorithm: JWT_ALGORITHM, expiresIn: '1h' }
    );

    prismaMock.user.findUnique.mockResolvedValueOnce(user);
    prismaMock.user.update.mockResolvedValueOnce({ id: 'user-1' });
    prismaMock.refreshToken.updateMany.mockResolvedValueOnce({ count: 2 });

    const res = await request(app)
      .post('/api/auth/reset-password')
      .send({ token: validResetToken, password: 'NewValidPassword1' });

    expect(res.status).toBe(200);
    expect(prismaMock.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'user-1' },
        data: expect.objectContaining({
          password: expect.any(String),
          tokenVersion: { increment: 1 }
        })
      })
    );
    expect(prismaMock.refreshToken.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: 'user-1', revokedAt: null }
      })
    );
  });
});
