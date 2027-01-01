const crypto = require('crypto');
const rateLimit = require('express-rate-limit');

const FIFTEEN_MINUTES_MS = 15 * 60 * 1000;
const ONE_MINUTE_MS = 60 * 1000;

const positiveIntEnv = (name, fallback) => {
  const parsed = Number.parseInt(process.env[name], 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const hashKey = (value) => (
  crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 16)
);

const normalizeEmailForRateLimit = (body) => {
  const raw = body?.email;
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().toLowerCase();
  return normalized.length > 0 ? normalized : null;
};

const createLimiter = ({ windowMs, max, message, skip, keyGenerator }) => rateLimit({
  windowMs,
  max,
  standardHeaders: true,
  legacyHeaders: false,
  ...(skip ? { skip } : {}),
  ...(keyGenerator ? { keyGenerator } : {}),
  message
});

// Global API limiter: caps total traffic per client IP.
const globalLimiter = createLimiter({
  windowMs: FIFTEEN_MINUTES_MS,
  max: positiveIntEnv('API_GLOBAL_RATE_LIMIT', 5000),
  message: { message: 'Too many requests, please try again later.' }
});

// Auth brute-force protection — two independent layers, whichever trips first:
//  1) per-IP: throttles password spraying across many accounts from one IP.
//  2) per-email: throttles targeted brute-force against a single account across IPs.
const authIpLimiter = createLimiter({
  windowMs: FIFTEEN_MINUTES_MS,
  max: positiveIntEnv('AUTH_IP_RATE_LIMIT', 100),
  keyGenerator: (req) => req.ip,
  message: { message: 'Too many auth attempts, please try again later.' }
});

const authEmailLimiter = createLimiter({
  windowMs: FIFTEEN_MINUTES_MS,
  max: positiveIntEnv('AUTH_EMAIL_RATE_LIMIT', 10),
  skip: (req) => !normalizeEmailForRateLimit(req.body),
  keyGenerator: (req) => `email:${hashKey(normalizeEmailForRateLimit(req.body))}`,
  message: { message: 'Too many attempts for this account, please try again later.' }
});

// Write operations (POST/PUT/PATCH/DELETE).
// WebRTC signaling is exempt here and protected by signalingLimiter below.
const writeLimiter = createLimiter({
  windowMs: FIFTEEN_MINUTES_MS,
  max: positiveIntEnv('WRITE_RATE_LIMIT', 1000),
  skip: (req) => (
    req.method === 'GET' ||
    req.method === 'HEAD' ||
    req.method === 'OPTIONS' ||
    req.originalUrl.includes('/webrtc/')
  ),
  message: { message: 'Too many write requests, please try again later.' }
});

// Device endpoints (relay polling every 15s).
// WebRTC signaling is exempt — isolated bucket prevents starving SMS relay.
const deviceLimiter = createLimiter({
  windowMs: FIFTEEN_MINUTES_MS,
  max: positiveIntEnv('DEVICE_RATE_LIMIT', 3000),
  skip: (req) => req.originalUrl.includes('/webrtc/'),
  message: { message: 'Too many device requests, please try again later.' }
});

// Stricter limiter for unauthenticated device ingress (GoIP, mobile relay).
const deviceUnauthLimiter = createLimiter({
  windowMs: FIFTEEN_MINUTES_MS,
  max: positiveIntEnv('DEVICE_UNAUTH_RATE_LIMIT', 200),
  message: { message: 'Too many device requests, please try again later.' }
});

// Analytics queries.
const analyticsLimiter = createLimiter({
  windowMs: FIFTEEN_MINUTES_MS,
  max: positiveIntEnv('ANALYTICS_RATE_LIMIT', 600),
  message: { message: 'Too many analytics requests, please try again later.' }
});

// Public Stripe webhook: keep raw body for signature verification, but rate-limit abuse.
const billingWebhookLimiter = createLimiter({
  windowMs: FIFTEEN_MINUTES_MS,
  max: positiveIntEnv('BILLING_WEBHOOK_RATE_LIMIT', 300),
  message: { message: 'Too many billing webhook requests, please try again later.' }
});

// Public external webhooks (Telegram, WhatsApp, AdultWork, generic).
const webhookLimiter = createLimiter({
  windowMs: FIFTEEN_MINUTES_MS,
  max: positiveIntEnv('WEBHOOK_RATE_LIMIT', 300),
  message: { message: 'Too many webhook requests, please try again later.' }
});

// Cost-sensitive outbound integrations (AI LLM calls & SMS sending).
const aiLimiter = createLimiter({
  windowMs: FIFTEEN_MINUTES_MS,
  max: positiveIntEnv('AI_RATE_LIMIT', 120),
  keyGenerator: (req) => (req.user?.userId ? `user:${req.user.userId}` : req.ip),
  message: { message: 'Too many AI requests, please try again later.' }
});

const smsLimiter = createLimiter({
  windowMs: FIFTEEN_MINUTES_MS,
  max: positiveIntEnv('SMS_RATE_LIMIT', 120),
  keyGenerator: (req) => (req.user?.agencyId ? `agency:${req.user.agencyId}` : req.ip),
  message: { message: 'Too many SMS requests, please try again later.' }
});

// Public API pre-auth IP limiter: protects DB lookups and bcrypt verification
// against brute-force / CPU DoS using random X-API-KEY values.
const publicApiIpLimiter = createLimiter({
  windowMs: ONE_MINUTE_MS,
  max: positiveIntEnv('PUBLIC_API_IP_RATE_LIMIT', 120),
  keyGenerator: (req) => req.ip,
  message: { message: 'Rate limit exceeded. Too many public API requests from this IP.' }
});

// Public API post-auth per-key limiter: 60 requests per minute per API key.
// Keys by verified apiKeyId (or SHA-256 prefix) so raw secrets are never stored in memory.
const publicApiLimiter = createLimiter({
  windowMs: ONE_MINUTE_MS,
  max: positiveIntEnv('PUBLIC_API_RATE_LIMIT', 60),
  keyGenerator: (req) => {
    if (req.apiKeyId) return `apikey:${req.apiKeyId}`;
    const rawKey = req.headers['x-api-key'];
    if (typeof rawKey === 'string' && rawKey.length > 0) return `apikey:${hashKey(rawKey)}`;
    return req.ip;
  },
  message: { message: 'Rate limit exceeded. Public API is limited to 60 requests per minute.' }
});

/**
 * Dedicated limiter for WebRTC signaling (offer / answer / ICE / hangup).
 *
 * Signaling is bursty: a single call emits many ICE candidates within a few
 * seconds. This bucket is generous AND isolated from the device/write limiters,
 * so a chatty call can neither be throttled by, nor starve, the SMS-relay and
 * message endpoints that share the same client IP.
 */
const signalingLimiter = createLimiter({
  windowMs: FIFTEEN_MINUTES_MS,
  max: positiveIntEnv('SIGNALING_RATE_LIMIT', 2000),
  message: { ok: false, message: 'Too many signaling requests, please slow down.' }
});

module.exports = {
  positiveIntEnv,
  hashKey,
  normalizeEmailForRateLimit,
  globalLimiter,
  authIpLimiter,
  authEmailLimiter,
  writeLimiter,
  deviceLimiter,
  deviceUnauthLimiter,
  analyticsLimiter,
  billingWebhookLimiter,
  webhookLimiter,
  aiLimiter,
  smsLimiter,
  publicApiIpLimiter,
  publicApiLimiter,
  signalingLimiter
};
