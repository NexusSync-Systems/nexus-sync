const jwt = require('jsonwebtoken');

jest.mock('../src/services/db');
jest.mock('../src/services/logger');
jest.mock('../src/services/alertService');
jest.mock('../src/services/emailService', () => ({
  sendPasswordReset: jest.fn(),
  sendWelcomeEmail: jest.fn(),
  sendAgencyRegistrationEmail: jest.fn()
}));

const prismaMock = require('../src/services/db');
const authMiddleware = require('../src/middleware/authMiddleware');
const { resolveSocketUser } = require('../src/services/socket');
const authController = require('../src/controllers/authController');
const auditController = require('../src/controllers/auditController');
const clientController = require('../src/controllers/clientController');
const inventoryController = require('../src/controllers/inventoryController');
const roleController = require('../src/controllers/roleController');
const {
  parsePermissions,
  hasPermission,
  requirePermission
} = require('../src/utils/authz');

function createRes() {
  const res = {
    statusCode: 200,
    body: null,
    locals: {},
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    }
  };
  return res;
}

afterEach(() => jest.clearAllMocks());

describe('authMiddleware JWT allowlist and audit reason preservation', () => {
  it('allows standard access token without type and overwrites role + permissions from DB', async () => {
    const token = jwt.sign(
      { userId: 'user-1', agencyId: 'agency-1', role: { name: 'Agency Admin', isManager: true } },
      process.env.JWT_SECRET,
      { algorithm: 'HS256', expiresIn: '1h' }
    );
    prismaMock.user.findUnique.mockResolvedValue({
      tokenVersion: 0,
      role: { name: 'Operator', isManager: false, isAppOwner: false, permissions: '{"messaging":true}' }
    });

    const req = { headers: { authorization: `Bearer ${token}` } };
    const res = createRes();
    const next = jest.fn();

    await authMiddleware(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(req.user.role).toEqual({
      name: 'Operator',
      isManager: false,
      isAppOwner: false,
      permissions: '{"messaging":true}'
    });
    expect(prismaMock.user.findUnique).toHaveBeenCalledWith({
      where: { id: 'user-1' },
      select: {
        tokenVersion: true,
        role: { select: { name: true, isManager: true, isAppOwner: true, permissions: true } }
      }
    });
  });

  it('allows explicit access token type', async () => {
    const token = jwt.sign(
      { userId: 'user-1', type: 'access' },
      process.env.JWT_SECRET,
      { algorithm: 'HS256', expiresIn: '1h' }
    );
    const req = { headers: { authorization: `Bearer ${token}` } };
    const res = createRes();
    const next = jest.fn();

    await authMiddleware(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
  });

  it.each(['password_reset', 'refresh', 'invite', 'unknown', null, ''])(
    'rejects disallowed token type: %p',
    async (badType) => {
      const token = jwt.sign(
        { userId: 'user-1', type: badType },
        process.env.JWT_SECRET,
        { algorithm: 'HS256', expiresIn: '1h' }
      );
      const req = { headers: { authorization: `Bearer ${token}` } };
      const res = createRes();
      const next = jest.fn();

      await authMiddleware(req, res, next);

      expect(next).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(401);
      expect(res.locals.auditReason).toBe('invalid_token_type');
    }
  );

  it('rejects token with missing/invalid userId', async () => {
    const token = jwt.sign(
      { userId: '   ', type: 'access' },
      process.env.JWT_SECRET,
      { algorithm: 'HS256', expiresIn: '1h' }
    );
    const req = { headers: { authorization: `Bearer ${token}` } };
    const res = createRes();
    const next = jest.fn();

    await authMiddleware(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(401);
    expect(res.locals.auditReason).toBe('invalid_token_payload');
  });

  it('rejects revoked relay token when tokenVersion mismatches', async () => {
    const token = jwt.sign(
      { userId: 'user-1', type: 'relay', tv: 1 },
      process.env.JWT_SECRET,
      { algorithm: 'HS256', expiresIn: '1h' }
    );
    prismaMock.user.findUnique.mockResolvedValue({ tokenVersion: 2, role: null });

    const req = { headers: { authorization: `Bearer ${token}` } };
    const res = createRes();
    const next = jest.fn();

    await authMiddleware(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(401);
    expect(res.locals.auditReason).toBe('relay_token_revoked');
  });

  it('rejects relay token when user no longer exists in DB', async () => {
    const token = jwt.sign(
      { userId: 'deleted-user', type: 'relay', tv: 0 },
      process.env.JWT_SECRET,
      { algorithm: 'HS256', expiresIn: '1h' }
    );
    prismaMock.user.findUnique.mockResolvedValue(null);

    const req = { headers: { authorization: `Bearer ${token}` } };
    const res = createRes();
    const next = jest.fn();

    await authMiddleware(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(401);
    expect(res.locals.auditReason).toBe('relay_token_revoked');
  });

  it('accepts valid relay token with matching tokenVersion', async () => {
    const token = jwt.sign(
      { userId: 'user-1', type: 'relay', tv: 3 },
      process.env.JWT_SECRET,
      { algorithm: 'HS256', expiresIn: '1h' }
    );
    prismaMock.user.findUnique.mockResolvedValue({
      tokenVersion: 3,
      role: { name: 'Model', isManager: false, isAppOwner: false, permissions: '{}' }
    });

    const req = { headers: { authorization: `Bearer ${token}` } };
    const res = createRes();
    const next = jest.fn();

    await authMiddleware(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
  });

  it('rejects non-HS256 token and sets invalid_or_expired_token auditReason', async () => {
    const token = jwt.sign(
      { userId: 'user-1', type: 'access' },
      process.env.JWT_SECRET,
      { algorithm: 'HS384', expiresIn: '1h' }
    );
    const req = { headers: { authorization: `Bearer ${token}` } };
    const res = createRes();
    const next = jest.fn();

    await authMiddleware(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(401);
    expect(res.locals.auditReason).toBe('invalid_or_expired_token');
  });

  it('rejects missing authorization header with missing_token auditReason', async () => {
    const req = { headers: {} };
    const res = createRes();
    const next = jest.fn();

    await authMiddleware(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(401);
    expect(res.locals.auditReason).toBe('missing_token');
  });
});

describe('socket resolveSocketUser JWT hardening', () => {
  it('rejects non-allowlisted token types', async () => {
    const token = jwt.sign(
      { userId: 'user-1', type: 'password_reset' },
      process.env.JWT_SECRET,
      { algorithm: 'HS256', expiresIn: '1h' }
    );

    await expect(resolveSocketUser({ token })).rejects.toThrow('Invalid token type');
  });

  it('rejects token with invalid algorithm (HS384)', async () => {
    const token = jwt.sign(
      { userId: 'user-1' },
      process.env.JWT_SECRET,
      { algorithm: 'HS384', expiresIn: '1h' }
    );

    await expect(resolveSocketUser({ token })).rejects.toThrow();
  });

  it('rejects revoked relay token', async () => {
    const token = jwt.sign(
      { userId: 'user-1', type: 'relay', tv: 0 },
      process.env.JWT_SECRET,
      { algorithm: 'HS256', expiresIn: '1h' }
    );
    prismaMock.user.findUnique.mockResolvedValue({ tokenVersion: 1 });

    await expect(resolveSocketUser({ token })).rejects.toThrow('Relay token revoked');
  });

  it('accepts valid access token', async () => {
    const token = jwt.sign(
      { userId: 'user-1', agencyId: 'agency-1' },
      process.env.JWT_SECRET,
      { algorithm: 'HS256', expiresIn: '1h' }
    );

    const user = await resolveSocketUser({ token });
    expect(user.userId).toBe('user-1');
    expect(user.agencyId).toBe('agency-1');
  });

  it('rejects token with invalid userId payload', async () => {
    const token = jwt.sign(
      { userId: '', agencyId: 'agency-1' },
      process.env.JWT_SECRET,
      { algorithm: 'HS256', expiresIn: '1h' }
    );

    await expect(resolveSocketUser({ token })).rejects.toThrow('Invalid token payload');
  });

  it('accepts valid relay token with matching tokenVersion', async () => {
    const token = jwt.sign(
      { userId: 'user-1', agencyId: 'agency-1', type: 'relay', tv: 2 },
      process.env.JWT_SECRET,
      { algorithm: 'HS256', expiresIn: '1h' }
    );
    prismaMock.user.findUnique.mockResolvedValue({ tokenVersion: 2 });

    const user = await resolveSocketUser({ token });
    expect(user.userId).toBe('user-1');
    expect(user.type).toBe('relay');
  });
});

describe('authController.resetPasswordConfirm relay token revocation', () => {
  it('increments tokenVersion and revokes refresh tokens on password reset', async () => {
    const oldPasswordHash = 'existing-bcrypt-hash';
    const resetToken = jwt.sign(
      { userId: 'user-1', type: 'password_reset' },
      process.env.JWT_SECRET + oldPasswordHash,
      { algorithm: 'HS256', expiresIn: '15m' }
    );
    prismaMock.user.findUnique.mockResolvedValue({ id: 'user-1', password: oldPasswordHash });
    prismaMock.user.update.mockResolvedValue({ id: 'user-1' });
    prismaMock.refreshToken.updateMany.mockResolvedValue({ count: 2 });

    const req = { body: { token: resetToken, password: 'NewStrongPassword1' } };
    const res = createRes();

    await authController.resetPasswordConfirm(req, res);

    expect(res.statusCode).toBe(200);
    expect(prismaMock.user.update).toHaveBeenCalledWith({
      where: { id: 'user-1' },
      data: {
        password: expect.any(String),
        tokenVersion: { increment: 1 }
      }
    });
    expect(prismaMock.refreshToken.updateMany).toHaveBeenCalledWith({
      where: { userId: 'user-1', revokedAt: null },
      data: { revokedAt: expect.any(Date) }
    });
  });
});

describe('auditController fail-closed agency isolation', () => {
  it('blocks Agency Admin without agencyId from reading global audit logs', async () => {
    const req = {
      user: { userId: 'u1', agencyId: null, role: { name: 'Agency Admin', isManager: true, isAppOwner: false } },
      query: {}
    };
    const res = createRes();

    await auditController.getAuditLogs(req, res);

    expect(res.statusCode).toBe(403);
    expect(prismaMock.auditLog.findMany).not.toHaveBeenCalled();
  });
});

describe('clientController fail-closed agency isolation', () => {
  it('blocks getClientByPhone when agencyId is missing', async () => {
    const req = { params: { phone: '+420777111222' }, user: { agencyId: undefined } };
    const res = createRes();

    await clientController.getClientByPhone(req, res);

    expect(res.statusCode).toBe(400);
    expect(prismaMock.client.findFirst).not.toHaveBeenCalled();
  });

  it('blocks getClientStats when agencyId is missing', async () => {
    const req = { user: { agencyId: null } };
    const res = createRes();

    await clientController.getClientStats(req, res);

    expect(res.statusCode).toBe(400);
    expect(prismaMock.client.count).not.toHaveBeenCalled();
    expect(prismaMock.client.aggregate).not.toHaveBeenCalled();
  });
});

describe('inventoryController fail-closed agency isolation', () => {
  it('blocks getLocations when non-owner has no agencyId', async () => {
    const req = { user: { role: { name: 'Operator', isAppOwner: false }, agencyId: undefined } };
    const res = createRes();

    await inventoryController.getLocations(req, res);

    expect(res.statusCode).toBe(403);
    expect(prismaMock.inventoryLocation.findMany).not.toHaveBeenCalled();
  });

  it('blocks creating item into another agency location', async () => {
    prismaMock.inventoryLocation.findUnique.mockResolvedValue({ id: 'loc-2', agencyId: 'agency-2' });
    const req = {
      user: { role: { name: 'Manager', isAppOwner: false }, agencyId: 'agency-1' },
      body: { name: 'Soap', locationId: 'loc-2' }
    };
    const res = createRes();

    await inventoryController.createItem(req, res);

    expect(res.statusCode).toBe(404);
    expect(prismaMock.inventoryItem.create).not.toHaveBeenCalled();
  });

  it('blocks moving item to another agency location on updateItem', async () => {
    prismaMock.inventoryItem.findUnique.mockResolvedValue({ id: 'item-1', agencyId: 'agency-1', locationId: 'loc-1' });
    prismaMock.inventoryLocation.findUnique.mockResolvedValue({ id: 'loc-2', agencyId: 'agency-2' });
    const req = {
      user: { role: { name: 'Manager', isAppOwner: false }, agencyId: 'agency-1' },
      params: { id: 'item-1' },
      body: { locationId: 'loc-2' }
    };
    const res = createRes();

    await inventoryController.updateItem(req, res);

    expect(res.statusCode).toBe(404);
    expect(prismaMock.inventoryItem.update).not.toHaveBeenCalled();
  });

  it('blocks deleting location from another agency', async () => {
    prismaMock.inventoryLocation.findUnique.mockResolvedValue({ id: 'loc-2', agencyId: 'agency-2' });
    const req = {
      user: { role: { name: 'Manager', isAppOwner: false }, agencyId: 'agency-1' },
      params: { id: 'loc-2' }
    };
    const res = createRes();

    await inventoryController.deleteLocation(req, res);

    expect(res.statusCode).toBe(404);
    expect(prismaMock.inventoryLocation.delete).not.toHaveBeenCalled();
  });

  it('ignores non-string locationId query parameter on getItems while preserving agencyId scope', async () => {
    prismaMock.inventoryItem.findMany.mockResolvedValue([]);
    const req = {
      user: { role: { name: 'Manager', isAppOwner: false }, agencyId: 'agency-1' },
      query: { locationId: ['loc-1', 'loc-2'] }
    };
    const res = createRes();

    await inventoryController.getItems(req, res);

    expect(res.statusCode).toBe(200);
    expect(prismaMock.inventoryItem.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { agencyId: 'agency-1' } })
    );
  });

  it('blocks deleting item from another agency', async () => {
    prismaMock.inventoryItem.findUnique.mockResolvedValue({ id: 'item-2', agencyId: 'agency-2' });
    const req = {
      user: { role: { name: 'Manager', isAppOwner: false }, agencyId: 'agency-1' },
      params: { id: 'item-2' }
    };
    const res = createRes();

    await inventoryController.deleteItem(req, res);

    expect(res.statusCode).toBe(404);
    expect(prismaMock.inventoryItem.delete).not.toHaveBeenCalled();
  });

  it('blocks creating location without agencyId for non-owner', async () => {
    const req = {
      user: { role: { name: 'Manager', isAppOwner: false }, agencyId: null },
      body: { name: 'Warehouse' }
    };
    const res = createRes();

    await inventoryController.createLocation(req, res);

    expect(res.statusCode).toBe(403);
    expect(prismaMock.inventoryLocation.create).not.toHaveBeenCalled();
  });

  it('blocks App Owner from moving null-agency item into an agency-owned location', async () => {
    prismaMock.inventoryItem.findUnique.mockResolvedValue({ id: 'item-null', agencyId: null, locationId: 'loc-null' });
    prismaMock.inventoryLocation.findUnique.mockResolvedValue({ id: 'loc-2', agencyId: 'agency-2' });
    const req = {
      user: { role: { name: 'App Owner', isAppOwner: true }, agencyId: null },
      params: { id: 'item-null' },
      body: { locationId: 'loc-2' }
    };
    const res = createRes();

    await inventoryController.updateItem(req, res);

    expect(res.statusCode).toBe(404);
    expect(prismaMock.inventoryItem.update).not.toHaveBeenCalled();
  });
});

describe('authz fail-closed dynamic permissions', () => {
  it('parsePermissions returns empty object on malformed JSON or non-objects', () => {
    expect(parsePermissions('{invalid')).toEqual({});
    expect(parsePermissions('[]')).toEqual({});
    expect(parsePermissions(null)).toEqual({});
    expect(parsePermissions('true')).toEqual({});
  });

  it('hasPermission strictly requires boolean true and rejects prototype keys', () => {
    const role = { name: 'Operator', isAppOwner: false, permissions: '{"messaging":true,"inventory":"true","count":1}' };
    expect(hasPermission(role, 'messaging')).toBe(true);
    expect(hasPermission(role, 'inventory')).toBe(false);
    expect(hasPermission(role, 'count')).toBe(false);
    expect(hasPermission(role, 'unknown')).toBe(false);
    expect(hasPermission(role, '__proto__')).toBe(false);
    expect(hasPermission(role, 'constructor')).toBe(false);
    expect(hasPermission(null, 'messaging')).toBe(false);
    expect(hasPermission({ name: 'App Owner', isAppOwner: true }, 'anything')).toBe(true);
  });

  it('requirePermission returns 403 when missing permission and calls next when granted', () => {
    const mw = requirePermission('inventory');
    const resDenied = createRes();
    const nextDenied = jest.fn();
    mw({ user: { role: { name: 'Operator', permissions: '{"messaging":true}' } } }, resDenied, nextDenied);
    expect(resDenied.statusCode).toBe(403);
    expect(nextDenied).not.toHaveBeenCalled();

    const resAllowed = createRes();
    const nextAllowed = jest.fn();
    mw({ user: { role: { name: 'Manager', permissions: '{"inventory":true}' } } }, resAllowed, nextAllowed);
    expect(nextAllowed).toHaveBeenCalledTimes(1);
  });
});

describe('roleController fail-closed permission validation and anti-escalation', () => {
  it('rejects non-owner without agencyId', async () => {
    const req = {
      params: { id: 'role-1' },
      body: { permissions: { messaging: true } },
      user: { userId: 'u1', agencyId: null, role: { name: 'Manager', isManager: true, isAppOwner: false } }
    };
    const res = createRes();

    await roleController.updateRolePermissions(req, res);

    expect(res.statusCode).toBe(403);
    expect(prismaMock.role.update).not.toHaveBeenCalled();
  });

  it('rejects non-boolean permission values', async () => {
    const req = {
      params: { id: 'role-1' },
      body: { permissions: { messaging: 'yes' } },
      user: { userId: 'u1', agencyId: 'agency-1', role: { name: 'Manager', isManager: true, isAppOwner: false } }
    };
    const res = createRes();

    await roleController.updateRolePermissions(req, res);

    expect(res.statusCode).toBe(400);
    expect(prismaMock.role.update).not.toHaveBeenCalled();
  });

  it('rejects prototype pollution keys in permissions payload', async () => {
    const req = {
      params: { id: 'role-1' },
      body: { permissions: JSON.parse('{"__proto__":true}') },
      user: { userId: 'u1', agencyId: 'agency-1', role: { name: 'Manager', isManager: true, isAppOwner: false } }
    };
    const res = createRes();

    await roleController.updateRolePermissions(req, res);

    expect(res.statusCode).toBe(400);
    expect(prismaMock.role.update).not.toHaveBeenCalled();
  });

  it('blocks non-owner from granting merged_with_admin', async () => {
    prismaMock.role.findUnique.mockResolvedValue({ id: 'role-1', name: 'Manager', agencyId: 'agency-1' });
    const req = {
      params: { id: 'role-1' },
      body: { permissions: { merged_with_admin: true } },
      user: { userId: 'u1', agencyId: 'agency-1', role: { name: 'Manager', isManager: true, isAppOwner: false } }
    };
    const res = createRes();

    await roleController.updateRolePermissions(req, res);

    expect(res.statusCode).toBe(403);
    expect(prismaMock.role.update).not.toHaveBeenCalled();
  });

  it('blocks non-owner from modifying global role templates', async () => {
    prismaMock.role.findUnique.mockResolvedValue({ id: 'role-global', name: 'Operator', agencyId: null });
    const req = {
      params: { id: 'role-global' },
      body: { permissions: { messaging: false } },
      user: { userId: 'u1', agencyId: 'agency-1', role: { name: 'Agency Admin', isManager: true, isAppOwner: false } }
    };
    const res = createRes();

    await roleController.updateRolePermissions(req, res);

    expect(res.statusCode).toBe(403);
    expect(prismaMock.role.update).not.toHaveBeenCalled();
  });

  it('blocks non-owner from modifying another agency role', async () => {
    prismaMock.role.findUnique.mockResolvedValue({ id: 'role-other', name: 'Operator', agencyId: 'agency-2' });
    const req = {
      params: { id: 'role-other' },
      body: { permissions: { messaging: false } },
      user: { userId: 'u1', agencyId: 'agency-1', role: { name: 'Agency Admin', isManager: true, isAppOwner: false } }
    };
    const res = createRes();

    await roleController.updateRolePermissions(req, res);

    expect(res.statusCode).toBe(403);
    expect(prismaMock.role.update).not.toHaveBeenCalled();
  });

  it('rejects malformed permissions JSON string and array payload', async () => {
    const baseUser = { userId: 'u1', agencyId: 'agency-1', role: { name: 'Manager', isManager: true, isAppOwner: false } };

    const resMalformed = createRes();
    await roleController.updateRolePermissions({ params: { id: 'r1' }, body: { permissions: '{bad' }, user: baseUser }, resMalformed);
    expect(resMalformed.statusCode).toBe(400);

    const resArray = createRes();
    await roleController.updateRolePermissions({ params: { id: 'r1' }, body: { permissions: [true] }, user: baseUser }, resArray);
    expect(resArray.statusCode).toBe(400);
    expect(prismaMock.role.update).not.toHaveBeenCalled();
  });

  it('allows App Owner to grant merged_with_admin and marks auditLogged', async () => {
    prismaMock.role.findUnique.mockResolvedValue({ id: 'role-mgr', name: 'Manager', agencyId: 'agency-1' });
    prismaMock.role.update.mockResolvedValue({ id: 'role-mgr', permissions: '{"merged_with_admin":true}' });
    prismaMock.auditLog.findFirst.mockResolvedValue(null);
    prismaMock.auditLog.create.mockResolvedValue({ id: 'audit-1' });

    const req = {
      params: { id: 'role-mgr' },
      body: { permissions: { merged_with_admin: true } },
      user: { userId: 'owner-1', agencyId: null, role: { name: 'App Owner', isManager: true, isAppOwner: true } }
    };
    const res = createRes();

    await roleController.updateRolePermissions(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.locals.auditLogged).toBe(true);
    expect(prismaMock.role.update).toHaveBeenCalledWith({
      where: { id: 'role-mgr' },
      data: { permissions: '{"merged_with_admin":true}' }
    });
    // Wait a tick for async logAction to write under the target role's agencyId
    await new Promise(resolve => setImmediate(resolve));
    expect(prismaMock.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ agencyId: 'agency-1', action: 'ROLE_UPDATED' })
      })
    );
  });

  it('blocks App Owner from granting merged_with_admin on global role template', async () => {
    prismaMock.role.findUnique.mockResolvedValue({ id: 'role-global-mgr', name: 'Manager', agencyId: null });
    const req = {
      params: { id: 'role-global-mgr' },
      body: { permissions: { merged_with_admin: true } },
      user: { userId: 'owner-1', agencyId: null, role: { name: 'App Owner', isManager: true, isAppOwner: true } }
    };
    const res = createRes();

    await roleController.updateRolePermissions(req, res);

    expect(res.statusCode).toBe(400);
    expect(prismaMock.role.update).not.toHaveBeenCalled();
  });

  it('rejects empty or whitespace permission keys', async () => {
    const req = {
      params: { id: 'role-1' },
      body: { permissions: { '   ': true } },
      user: { userId: 'u1', agencyId: 'agency-1', role: { name: 'Manager', isManager: true, isAppOwner: false } }
    };
    const res = createRes();

    await roleController.updateRolePermissions(req, res);

    expect(res.statusCode).toBe(400);
    expect(prismaMock.role.update).not.toHaveBeenCalled();
  });

  it('getRoles safely parses malformed JSON and strips forbidden prototype keys', async () => {
    prismaMock.role.findMany.mockResolvedValue([
      { id: 'r1', name: 'Operator', permissions: '{"messaging":true,"__proto__":true}' },
      { id: 'r2', name: 'Model', permissions: '{invalid-json' }
    ]);
    const req = {
      query: {},
      user: { userId: 'u1', agencyId: 'agency-1', role: { name: 'Agency Admin', isManager: true, isAppOwner: false } }
    };
    const res = createRes();

    await roleController.getRoles(req, res);

    expect(res.statusCode).toBe(200);
    expect(Object.prototype.hasOwnProperty.call(res.body[0].permissions, '__proto__')).toBe(false);
    expect(res.body[0].permissions).toEqual({ messaging: true });
    expect(res.body[1].permissions).toEqual({});
  });
});
