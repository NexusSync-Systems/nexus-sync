const request = require('supertest');
const jwt = require('jsonwebtoken');

jest.mock('../src/services/db');
jest.mock('../src/services/logger');
jest.mock('../src/services/alertService');

const prismaMock = require('../src/services/db');
const app = require('../src/app');
const { parsePermissions, hasPermission, requirePermission } = require('../src/utils/authz');

function makeToken(role, overrides = {}) {
  return jwt.sign(
    {
      userId: 'user-1',
      agencyId: 'agency-1',
      role,
      ...overrides,
    },
    process.env.JWT_SECRET,
    { expiresIn: '1h' }
  );
}

afterEach(() => jest.resetAllMocks());

describe('authz permission helpers', () => {
  it('parses JSON string and object permissions safely', () => {
    expect(parsePermissions({ permissions: '{"analytics":true,"inventory":false}' })).toEqual({
      analytics: true,
      inventory: false,
    });
    expect(parsePermissions({ permissions: { messaging: true } })).toEqual({ messaging: true });
    expect(parsePermissions({ permissions: '{invalid-json' })).toEqual({});
    expect(parsePermissions({ permissions: ['analytics'] })).toEqual({});
    expect(parsePermissions(null)).toEqual({});
  });

  it('enforces explicit permission flags and allows App Owner bypass', () => {
    expect(hasPermission({ name: 'App Owner', isAppOwner: true }, 'anything')).toBe(true);
    expect(hasPermission({ name: 'Manager', isManager: true, permissions: '{"analytics":false}' }, 'analytics')).toBe(false);
    expect(hasPermission({ name: 'Operator', isManager: false, permissions: '{"analytics":true}' }, 'analytics')).toBe(true);
    expect(hasPermission({ name: 'Operator', isManager: false, permissions: '{}' }, 'analytics')).toBe(false);
    expect(hasPermission({ name: 'Senior Operator', isManager: true, permissions: '{}' }, 'analytics')).toBe(true);
    expect(hasPermission({ name: 'Custom', isManager: false, permissions: '{"all":true}' }, 'inventory')).toBe(true);
  });

  it('requirePermission middleware denies unauthorized callers and records audit reason', () => {
    const req = { user: { role: { name: 'Operator', isManager: false, permissions: '{"analytics":false}' } } };
    const res = {
      locals: {},
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };
    const next = jest.fn();

    requirePermission('analytics')(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.locals.auditReason).toBe('missing_permission');
  });
});

describe('Endpoint permission validation', () => {
  it('denies Operator from reading analytics summary and daily stats', async () => {
    const token = makeToken({ name: 'Operator', isManager: false, isAppOwner: false });

    const summary = await request(app).get('/api/analytics/summary').set('Authorization', `Bearer ${token}`);
    const daily = await request(app).get('/api/analytics/daily').set('Authorization', `Bearer ${token}`);
    const generate = await request(app).post('/api/analytics/generate').set('Authorization', `Bearer ${token}`).send({});

    expect(summary.status).toBe(403);
    expect(daily.status).toBe(403);
    expect(generate.status).toBe(403);
  });

  it('denies Manager when DB role explicitly sets analytics=false', async () => {
    const token = makeToken({ name: 'Manager', isManager: true, isAppOwner: false });
    prismaMock.user.findUnique.mockResolvedValueOnce({
      tokenVersion: 0,
      role: { name: 'Manager', isManager: true, isAppOwner: false, permissions: JSON.stringify({ analytics: false }) },
    });

    const res = await request(app).get('/api/analytics/summary').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(403);
  });

  it('denies Operator from reading client revenue stats', async () => {
    const token = makeToken({ name: 'Operator', isManager: false, isAppOwner: false });
    const res = await request(app).get('/api/clients/stats').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(403);
  });

  it('denies Model and Operator from mutating inventory', async () => {
    const token = makeToken({ name: 'Model', isManager: false, isAppOwner: false });

    const createLoc = await request(app)
      .post('/api/inventory/locations')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'Main' });
    const createItem = await request(app)
      .post('/api/inventory/items')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'Item', locationId: 'loc-1' });

    expect(createLoc.status).toBe(403);
    expect(createItem.status).toBe(403);
  });

  it('blocks Agency Admin from escalating owner-only permissions in role updates', async () => {
    const token = makeToken({ name: 'Agency Admin', isManager: true, isAppOwner: false });
    prismaMock.role.findUnique.mockResolvedValue({
      id: 'role-op',
      name: 'Operator',
      agencyId: 'agency-1',
      permissions: '{}',
    });

    for (const key of ['merged_with_admin', 'all', 'infrastructure', 'agencies', 'global_features', 'maintenance']) {
      const res = await request(app)
        .patch('/api/agency/roles/role-op/permissions')
        .set('Authorization', `Bearer ${token}`)
        .send({ permissions: { [key]: true } });

      expect(res.status).toBe(403);
    }
    expect(prismaMock.role.update).not.toHaveBeenCalled();
  });

  it('rejects non-boolean or malformed permissions payload', async () => {
    const token = makeToken({ name: 'Agency Admin', isManager: true, isAppOwner: false });

    const res = await request(app)
      .patch('/api/agency/roles/role-op/permissions')
      .set('Authorization', `Bearer ${token}`)
      .send({ permissions: { messaging: 'yes' } });

    expect(res.status).toBe(400);
    expect(prismaMock.role.update).not.toHaveBeenCalled();
  });
});
