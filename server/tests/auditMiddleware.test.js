const crypto = require('crypto');
const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');

jest.mock('../src/services/db');
jest.mock('../src/services/logger');
jest.mock('../src/services/alertService');

const prismaMock = require('../src/services/db');
const logger = require('../src/services/logger');
const { redactUrl, redactSensitiveData, REDACTED } = require('../src/utils/redact');
const auditMiddleware = require('../src/middleware/auditMiddleware');
const authMiddleware = require('../src/middleware/authMiddleware');
const { logAction } = require('../src/controllers/auditController');
const app = require('../src/app');

const flushAsync = () => new Promise((resolve) => setImmediate(() => setImmediate(resolve)));

function makeToken(overrides = {}) {
  return jwt.sign(
    {
      userId: 'user-1',
      agencyId: 'agency-1',
      role: { name: 'Agency Admin', isManager: true, isAppOwner: false },
      ...overrides,
    },
    process.env.JWT_SECRET,
    { expiresIn: '1h' }
  );
}

afterEach(() => {
  jest.clearAllMocks();
});

describe('redact utils', () => {
  it('redacts sensitive query parameters in URLs', () => {
    const url = '/api/test?token=abc123&api_key=k1&api-key=k2&password=pw&secret=sec&access_token=at&refresh_token=rt&keep=ok';
    const result = redactUrl(url);
    expect(result).toContain('token=[REDACTED]');
    expect(result).toContain('api_key=[REDACTED]');
    expect(result).toContain('api-key=[REDACTED]');
    expect(result).toContain('password=[REDACTED]');
    expect(result).toContain('secret=[REDACTED]');
    expect(result).toContain('access_token=[REDACTED]');
    expect(result).toContain('refresh_token=[REDACTED]');
    expect(result).toContain('keep=ok');
    expect(result).not.toContain('abc123');
    expect(result).not.toContain('pw');
  });

  it('recursively redacts sensitive object keys and inline secrets', () => {
    const input = {
      user: 'alice',
      password: 'super-secret-password',
      nested: {
        refreshToken: 'rt-val',
        accessToken: 'at-val',
        authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature123',
        cookie: 'refresh=xyz',
        apiKey: 'nx_live_123.abcdef',
        'stripe-signature': 't=1,v1=sig',
        tokenVersion: 3,
      },
      note: 'prefix nx_live_abc.secretval suffix',
      pin: '1234',
      cvv: '999',
      cardNumber: '4111111111111111',
      rawBody: Buffer.from('webhook-payload'),
    };

    const output = redactSensitiveData(input);
    expect(output.user).toBe('alice');
    expect(output.password).toBe(REDACTED);
    expect(output.nested.refreshToken).toBe(REDACTED);
    expect(output.nested.accessToken).toBe(REDACTED);
    expect(output.nested.authorization).toBe(REDACTED);
    expect(output.nested.cookie).toBe(REDACTED);
    expect(output.nested.apiKey).toBe(REDACTED);
    expect(output.nested['stripe-signature']).toBe(REDACTED);
    expect(output.nested.tokenVersion).toBe(3);
    expect(output.note).toContain(`nx_live_${REDACTED}`);
    expect(output.note).not.toContain('secretval');
    expect(output.pin).toBe(REDACTED);
    expect(output.cvv).toBe(REDACTED);
    expect(output.cardNumber).toBe(REDACTED);
    expect(output.rawBody).toBe(REDACTED);
  });

  it('handles circular references, deep objects, long strings, and long arrays', () => {
    const obj = { name: 'root', longStr: 'a'.repeat(600), list: Array.from({ length: 60 }, (_, i) => i) };
    obj.self = obj;
    obj.deep = { a: { b: { c: { d: { e: 'too-deep' } } } } };

    const out = redactSensitiveData(obj, { maxDepth: 4, maxStringLength: 100, maxArrayLength: 5 });
    expect(out.self).toBe('[Circular]');
    expect(out.longStr).toContain('...[TRUNCATED]');
    expect(out.longStr.length).toBeLessThan(130);
    expect(out.list).toHaveLength(6);
    expect(out.list[5]).toBe('[+55 more items]');
    expect(out.deep.a.b.c).toBe('[MaxDepth]');
  });

  it('redacts inline secrets in URL paths, strips control chars, and caps length', () => {
    const jwtSample = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturevalue123';
    const url = `/api/reset/${jwtSample}/key/nx_live_abc.secretval?client_secret=cs1&device_secret=ds1&session_id=sid1\r\nInjected: true`;
    const result = redactUrl(url);
    expect(result).not.toContain(jwtSample);
    expect(result).not.toContain('secretval');
    expect(result).not.toContain('cs1');
    expect(result).not.toContain('ds1');
    expect(result).not.toContain('sid1');
    expect(result).not.toContain('\r');
    expect(result).not.toContain('\n');
    expect(result).toContain('client_secret=[REDACTED]');
    expect(result).toContain('device_secret=[REDACTED]');
    expect(result).toContain('session_id=[REDACTED]');

    const hugeUrl = `/api/items?q=${'x'.repeat(3000)}`;
    expect(redactUrl(hugeUrl)).toContain('...[TRUNCATED]');
    expect(redactUrl(hugeUrl).length).toBeLessThan(2100);
  });

  it('redacts additional auth and MFA sensitive keys', () => {
    const out = redactSensitiveData({
      otp: '123456',
      totp: '654321',
      backupCode: 'ABCD-1234',
      passphrase: 'correct horse battery staple',
      sessionId: 'sess-xyz',
      jwt: 'abc.def.ghi',
      signingSecret: 'whsec_123',
      safeField: 'visible',
    });
    expect(out.otp).toBe(REDACTED);
    expect(out.totp).toBe(REDACTED);
    expect(out.backupCode).toBe(REDACTED);
    expect(out.passphrase).toBe(REDACTED);
    expect(out.sessionId).toBe(REDACTED);
    expect(out.jwt).toBe(REDACTED);
    expect(out.signingSecret).toBe(REDACTED);
    expect(out.safeField).toBe('visible');
  });

  it('redacts sensitive fields inside top-level JSON strings without breaking valid JSON', () => {
    const raw = JSON.stringify({ password: 'secret', variabilniSymbol: '1234567890' });
    const out = redactSensitiveData(raw);
    const parsed = JSON.parse(out);
    expect(parsed.password).toBe(REDACTED);
    expect(parsed.variabilniSymbol).toBe('1234567890');
  });
});

describe('auditMiddleware', () => {
  function createTestApp() {
    const testApp = express();
    testApp.use(auditMiddleware);
    testApp.post('/webhook', express.raw({ type: 'application/json' }), (req, res) => {
      res.json({ isBuffer: Buffer.isBuffer(req.body), size: req.body.length });
    });
    testApp.use(express.json());
    testApp.get('/health', (_req, res) => res.json({ status: 'ok' }));
    testApp.get('/api/health', (_req, res) => res.json({ status: 'ok' }));
    testApp.get('/downloads/app.apk', (_req, res) => res.send('apk'));
    testApp.post('/api/webrtc/offer', (_req, res) => res.json({ ok: true }));
    testApp.get('/api/items', (_req, res) => res.json([]));
    testApp.post('/api/items', (req, res) => {
      req.user = { userId: 'u-1', agencyId: 'a-1' };
      res.status(201).json({ id: 'item-1' });
    });
    testApp.patch('/api/items/:id', (req, res) => {
      req.user = { userId: 'u-1', agencyId: 'a-1' };
      res.json({ updated: req.params.id });
    });
    testApp.delete('/api/items/:id', (req, res) => {
      req.user = { userId: 'u-1', agencyId: 'a-1' };
      res.status(204).end();
    });
    testApp.post('/api/manual-audit', (_req, res) => {
      res.locals.auditLogged = true;
      res.status(201).json({ ok: true });
    });
    testApp.get('/api/protected', authMiddleware, (_req, res) => res.json({ ok: true }));
    testApp.get('/api/forbidden', (_req, res) => res.status(403).json({ message: 'Forbidden' }));
    return testApp;
  }

  beforeEach(() => {
    prismaMock.auditLog.findFirst.mockResolvedValue(null);
    prismaMock.auditLog.create.mockImplementation(async ({ data }) => ({ id: 'log-1', ...data }));
  });

  it('generates X-Request-Id and logs structured access metadata on GET without DB audit', async () => {
    const testApp = createTestApp();
    const res = await request(testApp).get('/api/items?token=secret123');
    await flushAsync();

    expect(res.status).toBe(200);
    expect(res.headers['x-request-id']).toMatch(/^[A-Za-z0-9._-]{1,128}$/);
    expect(logger.info).toHaveBeenCalledWith(
      expect.stringContaining('GET /api/items?token=[REDACTED] 200'),
      expect.objectContaining({
        requestId: res.headers['x-request-id'],
        method: 'GET',
        path: '/api/items?token=[REDACTED]',
        statusCode: 200,
        durationMs: expect.any(Number),
      })
    );
    expect(prismaMock.auditLog.create).not.toHaveBeenCalled();
  });

  it('reuses safe incoming X-Request-Id and ignores unsafe values', async () => {
    const testApp = createTestApp();
    const valid = await request(testApp).get('/api/items').set('X-Request-Id', 'req_abc-123.4');
    expect(valid.headers['x-request-id']).toBe('req_abc-123.4');

    // Invalid characters allowed by HTTP client (e.g. spaces/semicolon) must be replaced
    const invalid = await request(testApp).get('/api/items').set('X-Request-Id', 'bad id;drop=1');
    expect(invalid.headers['x-request-id']).not.toContain('drop');
    expect(invalid.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);

    // CRLF header injection tested directly at middleware level (Node HTTP client rejects CRLF)
    const req = { headers: { 'x-request-id': 'bad\r\nX-Injected: 1' }, method: 'GET', url: '/api/items' };
    const headers = {};
    const res = {
      headersSent: false,
      setHeader: (k, v) => { headers[k] = v; },
      on: jest.fn(),
    };
    const next = jest.fn();
    auditMiddleware(req, res, next);
    expect(next).toHaveBeenCalled();
    expect(headers['X-Request-Id']).not.toContain('Injected');
    expect(headers['X-Request-Id']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('writes DB audit for POST, PATCH, DELETE with safe bodyKeys only (no secret values)', async () => {
    const testApp = createTestApp();

    await request(testApp)
      .post('/api/items')
      .send({ name: 'Test', password: 'do-not-store-this' });
    await request(testApp)
      .patch('/api/items/item-42')
      .send({ name: 'Updated' });
    await request(testApp)
      .delete('/api/items/item-42');
    await flushAsync();

    expect(prismaMock.auditLog.create).toHaveBeenCalledTimes(3);

    const postData = prismaMock.auditLog.create.mock.calls[0][0].data;
    expect(postData.agencyId).toBe('a-1');
    expect(postData.userId).toBe('u-1');
    expect(postData.action).toBe('HTTP_POST /api/items');
    expect(postData.details).not.toContain('do-not-store-this');
    const postDetails = JSON.parse(postData.details);
    expect(postDetails.bodyKeys).toEqual(['name', 'password']);

    const patchData = prismaMock.auditLog.create.mock.calls[1][0].data;
    expect(patchData.action).toBe('HTTP_PATCH /api/items/item-42');
    expect(JSON.parse(patchData.details).entityId).toBe('item-42');

    const deleteData = prismaMock.auditLog.create.mock.calls[2][0].data;
    expect(deleteData.action).toBe('HTTP_DELETE /api/items/item-42');
    expect(deleteData.integrityHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('skips DB audit for excluded paths (/health, /api/health, /downloads, /webrtc/)', async () => {
    const testApp = createTestApp();
    await request(testApp).get('/health');
    await request(testApp).get('/api/health');
    await request(testApp).get('/downloads/app.apk');
    await request(testApp).post('/api/webrtc/offer').send({ sdp: 'x' });
    await flushAsync();

    expect(prismaMock.auditLog.create).not.toHaveBeenCalled();
  });

  it('audits 401 with safe auditReason (no token leaked) and 403 responses', async () => {
    const testApp = createTestApp();
    const badRes = await request(testApp)
      .get('/api/protected')
      .set('Authorization', 'Bearer invalid-jwt-secret-value');
    const missingRes = await request(testApp).get('/api/protected');
    const forbiddenRes = await request(testApp).get('/api/forbidden');
    await flushAsync();

    expect(badRes.status).toBe(401);
    expect(missingRes.status).toBe(401);
    expect(forbiddenRes.status).toBe(403);
    expect(prismaMock.auditLog.create).toHaveBeenCalledTimes(3);

    const invalidEntry = prismaMock.auditLog.create.mock.calls[0][0].data;
    expect(invalidEntry.agencyId).toBeNull();
    expect(invalidEntry.userId).toBeNull();
    expect(invalidEntry.action).toBe('SECURITY_401');
    expect(invalidEntry.details).not.toContain('invalid-jwt-secret-value');
    expect(JSON.parse(invalidEntry.details).reason).toBe('invalid_or_expired_token');

    const missingEntry = prismaMock.auditLog.create.mock.calls[1][0].data;
    expect(JSON.parse(missingEntry.details).reason).toBe('missing_token');

    const forbiddenEntry = prismaMock.auditLog.create.mock.calls[2][0].data;
    expect(forbiddenEntry.action).toBe('SECURITY_403');
  });

  it('suppresses duplicate DB audit when res.locals.auditLogged is true', async () => {
    const testApp = createTestApp();
    const res = await request(testApp).post('/api/manual-audit').send({ x: 1 });
    await flushAsync();

    expect(res.status).toBe(201);
    expect(prismaMock.auditLog.create).not.toHaveBeenCalled();
  });

  it('does not read or break raw body needed for webhook signature verification', async () => {
    const testApp = createTestApp();
    const payload = JSON.stringify({ id: 'evt_1', type: 'checkout.session.completed' });
    const res = await request(testApp)
      .post('/webhook')
      .set('Content-Type', 'application/json')
      .send(payload);
    await flushAsync();

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ isBuffer: true, size: Buffer.byteLength(payload) });
    expect(prismaMock.auditLog.create).toHaveBeenCalledTimes(1);
    expect(JSON.parse(prismaMock.auditLog.create.mock.calls[0][0].data.details).bodyKeys).toBeUndefined();
  });

  it('captures agencyId/userId from API key and Relay auth contexts and sanitizes User-Agent', async () => {
    const testApp = express();
    testApp.use(auditMiddleware);
    testApp.post('/api/v1/public/action', (req, res) => {
      req.agency = { id: 'agency-api' };
      res.status(403).json({ message: 'Forbidden' });
    });
    testApp.post('/api/device/relay-action', (req, res) => {
      req.agencyId = 'agency-relay';
      req.relayBinding = { userId: 'user-relay', agencyId: 'agency-relay' };
      res.status(200).json({ ok: true });
    });

    await request(testApp).post('/api/v1/public/action').set('User-Agent', 'Agent/1.0\tExtra');
    await request(testApp).post('/api/device/relay-action');
    await flushAsync();

    expect(prismaMock.auditLog.create).toHaveBeenCalledTimes(2);
    const apiEntry = prismaMock.auditLog.create.mock.calls[0][0].data;
    expect(apiEntry.agencyId).toBe('agency-api');
    expect(JSON.parse(apiEntry.details).userAgent).toBe('Agent/1.0 Extra');

    const relayEntry = prismaMock.auditLog.create.mock.calls[1][0].data;
    expect(relayEntry.agencyId).toBe('agency-relay');
    expect(relayEntry.userId).toBe('user-relay');
  });

  it('is non-blocking and logs via logger.error when DB write fails', async () => {
    prismaMock.auditLog.create.mockRejectedValueOnce(new Error('DB connection lost'));
    const testApp = createTestApp();

    const res = await request(testApp).post('/api/items').send({ name: 'Resilient' });
    await flushAsync();

    expect(res.status).toBe(201);
    expect(logger.error).toHaveBeenCalledWith(
      'Audit log write error',
      expect.objectContaining({
        agencyId: 'a-1',
        userId: 'u-1',
        action: 'HTTP_POST /api/items',
        error: 'DB connection lost',
      })
    );
  });
});

describe('auditController hardening', () => {
  it('serializes integrityHash chaining for concurrent logAction calls in the same agency', async () => {
    const store = [];
    prismaMock.auditLog.findFirst.mockImplementation(async ({ where }) => {
      await new Promise((r) => setTimeout(r, 10));
      const matching = store.filter((row) => row.agencyId === where.agencyId);
      return matching.length > 0 ? matching[matching.length - 1] : null;
    });
    prismaMock.auditLog.create.mockImplementation(async ({ data }) => {
      const record = { id: `log-${store.length + 1}`, ...data };
      store.push(record);
      return record;
    });

    await Promise.all([
      logAction('agency-seq', 'u-1', 'FIRST', { step: 1, password: 'secret' }),
      logAction('agency-seq', 'u-1', 'SECOND', { step: 2 }),
    ]);

    expect(store).toHaveLength(2);
    const [first, second] = store;

    const expectedFirst = crypto
      .createHash('sha256')
      .update(`agency-seq|u-1|FIRST|${JSON.stringify(first.details)}|${first.timestamp.toISOString()}|NEXUS_ROOT_HASH`)
      .digest('hex');
    const expectedSecond = crypto
      .createHash('sha256')
      .update(`agency-seq|u-1|SECOND|${JSON.stringify(second.details)}|${second.timestamp.toISOString()}|${first.integrityHash}`)
      .digest('hex');

    expect(first.integrityHash).toBe(expectedFirst);
    expect(second.integrityHash).toBe(expectedSecond);
    expect(first.details).not.toContain('secret');
    expect(JSON.parse(first.details).password).toBe(REDACTED);
    expect(prismaMock.auditLog.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        orderBy: [{ timestamp: 'desc' }, { id: 'desc' }],
      })
    );
  });

  it('ignores non-string query filters (parameter pollution) in GET /api/audit-logs', async () => {
    prismaMock.auditLog.findMany.mockResolvedValue([]);
    prismaMock.auditLog.count.mockResolvedValue(0);

    const res = await request(app)
      .get('/api/audit-logs?action[foo]=bar&userId[]=u1&userId[]=u2')
      .set('Authorization', `Bearer ${makeToken()}`);

    expect(res.status).toBe(200);
    expect(prismaMock.auditLog.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { agencyId: 'agency-1' },
      })
    );
  });

  it('denies non-owner users without agencyId so they cannot read global logs', async () => {
    const token = makeToken({ agencyId: null });
    const res = await request(app)
      .get('/api/audit-logs')
      .set('Authorization', `Bearer ${token}`);
    await flushAsync();

    expect(res.status).toBe(403);
    expect(prismaMock.auditLog.findMany).not.toHaveBeenCalled();
  });

  it('clamps invalid or excessive page and limit parameters in GET /api/audit-logs', async () => {
    prismaMock.auditLog.findMany.mockResolvedValue([]);
    prismaMock.auditLog.count.mockResolvedValue(0);

    const res = await request(app)
      .get('/api/audit-logs?page=abc&limit=9999')
      .set('Authorization', `Bearer ${makeToken()}`);

    expect(res.status).toBe(200);
    expect(res.body.page).toBe(1);
    expect(prismaMock.auditLog.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        skip: 0,
        take: 200,
      })
    );
  });
});
