const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const HEALTH_PATHS = new Set(['/health', '/api/health']);
const SAFE_HOST_PATTERN = /^[a-z0-9.-]+(?::\d{1,5})?$/i;

function isLoopbackHost(hostHeader) {
  const raw = String(hostHeader || '').trim().toLowerCase();
  if (!raw) return false;
  if (LOOPBACK_HOSTS.has(raw)) return true;
  if (raw.startsWith('[::1]:')) return true;
  const hostOnly = raw.split(':')[0];
  return LOOPBACK_HOSTS.has(hostOnly);
}

function isRequestSecure(req) {
  if (req.secure) return true;
  const forwardedProto = req.headers?.['x-forwarded-proto'];
  if (typeof forwardedProto === 'string') {
    const first = forwardedProto.split(',')[0].trim().toLowerCase();
    if (first === 'https') return true;
  }
  return false;
}

function shouldEnforceHttps(env = process.env) {
  const explicit = String(env.ENFORCE_HTTPS || '').trim().toLowerCase();
  if (explicit === 'false' || explicit === '0') return false;
  if (explicit === 'true' || explicit === '1') return true;
  return String(env.NODE_ENV || '').trim().toLowerCase() === 'production';
}

function createHttpsEnforcementMiddleware(options = {}) {
  const env = options.env || process.env;
  return function httpsEnforcementMiddleware(req, res, next) {
    if (!shouldEnforceHttps(env)) return next();

    const pathname = String(req.path || req.originalUrl || '').split('?')[0];
    if (HEALTH_PATHS.has(pathname)) return next();

    const host = String(req.headers?.host || '').trim();
    if (isLoopbackHost(host)) return next();

    if (isRequestSecure(req)) return next();

    const method = String(req.method || 'GET').toUpperCase();
    const isApiRequest = pathname.startsWith('/api/');

    if (!isApiRequest && (method === 'GET' || method === 'HEAD')) {
      if (!host || !SAFE_HOST_PATTERN.test(host)) {
        return res.status(400).json({ message: 'Invalid Host header' });
      }
      const targetUrl = `https://${host}${req.originalUrl || '/'}`;
      return res.redirect(301, targetUrl);
    }

    res.setHeader('Upgrade', 'TLS/1.2');
    res.setHeader('Connection', 'Upgrade');
    return res.status(426).json({
      message: 'HTTPS is required for this endpoint'
    });
  };
}

module.exports = {
  createHttpsEnforcementMiddleware,
  httpsEnforcementMiddleware: createHttpsEnforcementMiddleware(),
  isLoopbackHost,
  isRequestSecure,
  shouldEnforceHttps
};
