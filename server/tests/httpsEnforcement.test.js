const {
  createHttpsEnforcementMiddleware,
  isLoopbackHost,
  isRequestSecure,
  shouldEnforceHttps
} = require('../src/middleware/httpsEnforcement');

function createMockRes() {
  const headers = {};
  const res = {
    statusCode: 200,
    body: null,
    redirectedTo: null,
    headers,
    setHeader(k, v) {
      headers[k.toLowerCase()] = v;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    redirect(code, url) {
      this.statusCode = code;
      this.redirectedTo = url;
      return this;
    }
  };
  return res;
}

describe('httpsEnforcement middleware', () => {
  test('shouldEnforceHttps respects ENFORCE_HTTPS override and NODE_ENV', () => {
    expect(shouldEnforceHttps({ NODE_ENV: 'test' })).toBe(false);
    expect(shouldEnforceHttps({ NODE_ENV: 'development' })).toBe(false);
    expect(shouldEnforceHttps({ NODE_ENV: 'production' })).toBe(true);
    expect(shouldEnforceHttps({ NODE_ENV: 'production', ENFORCE_HTTPS: 'false' })).toBe(false);
    expect(shouldEnforceHttps({ NODE_ENV: 'development', ENFORCE_HTTPS: 'true' })).toBe(true);
  });

  test('isLoopbackHost detects local addresses', () => {
    expect(isLoopbackHost('localhost:3000')).toBe(true);
    expect(isLoopbackHost('127.0.0.1:4000')).toBe(true);
    expect(isLoopbackHost('[::1]:3000')).toBe(true);
    expect(isLoopbackHost('api.nexusstack.eu')).toBe(false);
  });

  test('isRequestSecure inspects req.secure and x-forwarded-proto', () => {
    expect(isRequestSecure({ secure: true, headers: {} })).toBe(true);
    expect(isRequestSecure({ secure: false, headers: { 'x-forwarded-proto': 'https' } })).toBe(true);
    expect(isRequestSecure({ secure: false, headers: { 'x-forwarded-proto': 'https, http' } })).toBe(true);
    expect(isRequestSecure({ secure: false, headers: { 'x-forwarded-proto': 'http' } })).toBe(false);
  });

  test('allows all requests when enforcement is disabled', () => {
    const mw = createHttpsEnforcementMiddleware({ env: { NODE_ENV: 'test' } });
    const next = jest.fn();
    mw({ secure: false, method: 'POST', path: '/api/auth/login', headers: { host: 'api.example.com' } }, createMockRes(), next);
    expect(next).toHaveBeenCalledTimes(1);
  });

  test('allows health endpoints and loopback hosts even in production', () => {
    const mw = createHttpsEnforcementMiddleware({ env: { NODE_ENV: 'production' } });
    const next1 = jest.fn();
    mw({ secure: false, method: 'GET', path: '/api/health', headers: { host: 'api.example.com' } }, createMockRes(), next1);
    expect(next1).toHaveBeenCalledTimes(1);

    const next2 = jest.fn();
    mw({ secure: false, method: 'GET', path: '/api/clients', headers: { host: '127.0.0.1:5000' } }, createMockRes(), next2);
    expect(next2).toHaveBeenCalledTimes(1);
  });

  test('rejects insecure /api/* requests with 426 Upgrade Required', () => {
    const mw = createHttpsEnforcementMiddleware({ env: { NODE_ENV: 'production' } });
    const res = createMockRes();
    const next = jest.fn();
    mw({
      secure: false,
      method: 'POST',
      path: '/api/auth/login',
      originalUrl: '/api/auth/login',
      headers: { host: 'api.nexusstack.eu', 'x-forwarded-proto': 'http' }
    }, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(426);
    expect(res.headers.upgrade).toBe('TLS/1.2');
    expect(res.body).toEqual({ message: 'HTTPS is required for this endpoint' });
  });

  test('redirects insecure non-API GET requests with 301 to https://', () => {
    const mw = createHttpsEnforcementMiddleware({ env: { NODE_ENV: 'production' } });
    const res = createMockRes();
    const next = jest.fn();
    mw({
      secure: false,
      method: 'GET',
      path: '/downloads/app.apk',
      originalUrl: '/downloads/app.apk?v=1',
      headers: { host: 'api.nexusstack.eu', 'x-forwarded-proto': 'http' }
    }, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(301);
    expect(res.redirectedTo).toBe('https://api.nexusstack.eu/downloads/app.apk?v=1');
  });

  test('rejects malformed Host header on redirect with 400', () => {
    const mw = createHttpsEnforcementMiddleware({ env: { NODE_ENV: 'production' } });
    const res = createMockRes();
    const next = jest.fn();
    mw({
      secure: false,
      method: 'GET',
      path: '/downloads/app.apk',
      originalUrl: '/downloads/app.apk',
      headers: { host: 'evil.com\r\nX-Injected: 1', 'x-forwarded-proto': 'http' }
    }, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(400);
  });
});
