const fs = require('fs');
const path = require('path');
const express = require('express');
const request = require('supertest');

jest.mock('../src/services/db');
jest.mock('../src/services/socket');
jest.mock('../src/services/logger');
jest.mock('../src/services/alertService');

const prismaMock = require('../src/services/db');

const ORIGINAL_ENV = { ...process.env };
afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
  jest.resetModules();
  jest.clearAllMocks();
});

const loadRateLimiters = () => {
  jest.resetModules();
  return require('../src/middleware/rateLimiters');
};

describe('rateLimiters helpers', () => {
  it('positiveIntEnv reads valid positive integers and falls back otherwise', () => {
    const { positiveIntEnv } = loadRateLimiters();
    process.env.TEST_LIMIT = '42';
    expect(positiveIntEnv('TEST_LIMIT', 10)).toBe(42);
    process.env.TEST_LIMIT = '0';
    expect(positiveIntEnv('TEST_LIMIT', 10)).toBe(10);
    process.env.TEST_LIMIT = '-5';
    expect(positiveIntEnv('TEST_LIMIT', 10)).toBe(10);
    process.env.TEST_LIMIT = 'abc';
    expect(positiveIntEnv('TEST_LIMIT', 10)).toBe(10);
    delete process.env.TEST_LIMIT;
    expect(positiveIntEnv('TEST_LIMIT', 10)).toBe(10);
  });

  it('normalizeEmailForRateLimit safely handles non-strings and normalizes whitespace/case', () => {
    const { normalizeEmailForRateLimit, hashKey } = loadRateLimiters();
    expect(normalizeEmailForRateLimit({ email: '  User@Example.COM ' })).toBe('user@example.com');
    expect(normalizeEmailForRateLimit({ email: '   ' })).toBeNull();
    expect(normalizeEmailForRateLimit({ email: ['a@b.com'] })).toBeNull();
    expect(normalizeEmailForRateLimit({ email: { nested: true } })).toBeNull();
    expect(normalizeEmailForRateLimit({ email: 12345 })).toBeNull();
    expect(normalizeEmailForRateLimit(undefined)).toBeNull();
    expect(hashKey('user@example.com')).toBe(hashKey('user@example.com'));
    expect(hashKey('user@example.com')).not.toBe('user@example.com');
    expect(hashKey('user@example.com')).toHaveLength(16);
  });
});

describe('jediný zdroj rate limiterů', () => {
  const precti = (rel) => fs.readFileSync(path.join(__dirname, rel), 'utf8');

  it.each([
    '../src/app.js',
    '../src/routes/deviceRoutes.js',
    '../src/routes/api/v1/publicApiRoutes.js'
  ])('%s nedefinuje vlastní inline express-rate-limit', (rel) => {
    const kod = precti(rel);
    expect(kod).not.toContain('express-rate-limit');
    expect(kod).not.toMatch(/\brateLimit\s*\(/);
    expect(kod).toContain('rateLimiters');
  });

  it('publicApiRoutes spouští publicApiIpLimiter PŘED apiKeyAuth a publicApiLimiter PO něm', () => {
    const kod = precti('../src/routes/api/v1/publicApiRoutes.js');
    const ipIdx = kod.indexOf('router.use(publicApiIpLimiter)');
    const authIdx = kod.indexOf('router.use(apiKeyAuth)');
    const keyIdx = kod.indexOf('router.use(publicApiLimiter)');
    expect(ipIdx).toBeGreaterThan(-1);
    expect(authIdx).toBeGreaterThan(ipIdx);
    expect(keyIdx).toBeGreaterThan(authIdx);
  });

  it('app.js nenasazuje extra limiter na /api/sos (safety-critical)', () => {
    const kod = precti('../src/app.js');
    expect(kod).not.toMatch(/app\.use\(\s*['"]\/api\/sos['"]\s*,\s*\w*Limiter/);
  });
});

describe('chování rate limiterů za běhu', () => {
  it('authEmailLimiter sjednocuje velikost písmen a mezery, a vrací 429 s RateLimit hlavičkami', async () => {
    process.env.AUTH_EMAIL_RATE_LIMIT = '2';
    const { authEmailLimiter } = loadRateLimiters();
    const miniApp = express();
    miniApp.use(express.json());
    miniApp.post('/login', authEmailLimiter, (_req, res) => res.json({ ok: true }));

    const r1 = await request(miniApp).post('/login').send({ email: 'Alice@Example.com' });
    const r2 = await request(miniApp).post('/login').send({ email: '  alice@example.com  ' });
    const r3 = await request(miniApp).post('/login').send({ email: 'ALICE@example.com' });

    expect(r1.status).toBe(200);
    expect(r1.headers['ratelimit-limit']).toBe('2');
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(429);
    expect(r3.body.message).toMatch(/Too many attempts/i);
    expect(r3.headers['retry-after']).toBeDefined();
  });

  it('authEmailLimiter nespadne na 500 když email není string', async () => {
    process.env.AUTH_EMAIL_RATE_LIMIT = '2';
    const { authEmailLimiter } = loadRateLimiters();
    const miniApp = express();
    miniApp.use(express.json());
    miniApp.post('/login', authEmailLimiter, (_req, res) => res.json({ ok: true }));

    const r1 = await request(miniApp).post('/login').send({ email: ['not-a-string'] });
    const r2 = await request(miniApp).post('/login').send({ email: { $gt: '' } });
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
  });

  it('writeLimiter přeskakuje GET a /webrtc/, ale omezuje mutační metody', async () => {
    process.env.WRITE_RATE_LIMIT = '1';
    const { writeLimiter } = loadRateLimiters();
    const miniApp = express();
    miniApp.use(writeLimiter);
    miniApp.all('*', (_req, res) => res.json({ ok: true }));

    expect((await request(miniApp).get('/items')).status).toBe(200);
    expect((await request(miniApp).get('/items')).status).toBe(200);
    expect((await request(miniApp).post('/webrtc/ice')).status).toBe(200);
    expect((await request(miniApp).post('/webrtc/ice')).status).toBe(200);
    expect((await request(miniApp).post('/items')).status).toBe(200);
    expect((await request(miniApp).post('/items')).status).toBe(429);
  });

  it('publicApiIpLimiter blokuje opakované neplatné API klíče dřív, než dojde na DB lookup', async () => {
    process.env.PUBLIC_API_IP_RATE_LIMIT = '2';
    const app = require('../src/app');
    prismaMock.apiKey.findUnique.mockResolvedValue(null);

    const r1 = await request(app).get('/api/v1/public/stats').set('X-API-KEY', 'nx_live_bad.1');
    const r2 = await request(app).get('/api/v1/public/stats').set('X-API-KEY', 'nx_live_bad.2');
    const r3 = await request(app).get('/api/v1/public/stats').set('X-API-KEY', 'nx_live_bad.3');

    expect(r1.status).toBe(401);
    expect(r2.status).toBe(401);
    expect(r3.status).toBe(429);
    expect(prismaMock.apiKey.findUnique).toHaveBeenCalledTimes(2);
  });

  it('webhookLimiter omezuje veřejné /api/webhooks endpointy', async () => {
    process.env.WEBHOOK_RATE_LIMIT = '2';
    const app = require('../src/app');

    const r1 = await request(app).post('/api/webhooks/generic').send({});
    const r2 = await request(app).post('/api/webhooks/generic').send({});
    const r3 = await request(app).post('/api/webhooks/generic').send({});

    expect(r1.status).not.toBe(429);
    expect(r2.status).not.toBe(429);
    expect(r3.status).toBe(429);
    expect(r3.headers['ratelimit-limit']).toBe('2');
  });
});
