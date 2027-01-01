const request = require('supertest');
const jwt = require('jsonwebtoken');

jest.mock('../src/services/db');
jest.mock('../src/services/logger');
jest.mock('../src/services/alertService');
jest.mock('stripe', () => jest.fn().mockImplementation(() => ({})));

const prismaMock = require('../src/services/db');
const app = require('../src/app');
const {
  DEFAULT_ROLE_PERMISSIONS,
  ALLOWED_PERMISSION_KEYS,
  PROTECTED_PERMISSION_KEYS,
  APP_OWNER_ONLY_PERMISSION_KEYS,
  parsePermissions,
  validatePermissionsPayload
} = require('../src/constants/permissions');
const {
  resolveRolePermissions,
  hasPermission,
  hasAnyPermission,
  requirePermission,
  requireAnyPermission
} = require('../src/utils/authz');
const roleController = require('../src/controllers/roleController');

function makeToken(overrides = {}) {
  return jwt.sign(
    {
      userId: 'user-1',
      agencyId: 'agency-1',
      role: { name: 'Agency Admin', isManager: true, isAppOwner: false },
      ...overrides
    },
    process.env.JWT_SECRET,
    { expiresIn: '1h' }
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  // Default: let token role stand unless a test explicitly mocks a DB lookup result.
  prismaMock.user.findUnique.mockResolvedValue(undefined);
});

describe('constants/permissions', () => {
  it('defines the expected 20 allowed permission keys and protected keys', () => {
    expect(ALLOWED_PERMISSION_KEYS).toHaveLength(20);
    expect(PROTECTED_PERMISSION_KEYS).toEqual(['merged_with_admin', 'can_add_users']);
    expect(DEFAULT_ROLE_PERMISSIONS['App Owner'].infrastructure).toBe(true);
    expect(DEFAULT_ROLE_PERMISSIONS['Operator'].messaging).toBe(true);
    expect(DEFAULT_ROLE_PERMISSIONS['Model'].profiles).toBe(false);
  });

  it('safely parses null, invalid JSON, arrays, primitives, and objects', () => {
    expect(parsePermissions(null)).toEqual({});
    expect(parsePermissions(undefined)).toEqual({});
    expect(parsePermissions('{invalid json')).toEqual({});
    expect(parsePermissions('["a","b"]')).toEqual({});
    expect(parsePermissions('123')).toEqual({});
    expect(parsePermissions('{"inventory":true,"analytics":false}')).toEqual({
      inventory: true,
      analytics: false
    });
    expect(parsePermissions({ qa_hub: true })).toEqual({ qa_hub: true });
    // Ignores prototype-pollution keys
    const polluted = parsePermissions('{"__proto__":{"polluted":true},"safety":true}');
    expect(polluted).toEqual({ safety: true });
    expect({}.polluted).toBeUndefined();
  });

  it('validates allowed keys and boolean types', () => {
    const ok = validatePermissionsPayload({ inventory: true, analytics: false }, { isAppOwner: false });
    expect(ok).toEqual({
      valid: true,
      status: 200,
      sanitized: { inventory: true, analytics: false },
      error: null
    });

    const unknown = validatePermissionsPayload({ super_admin: true }, { isAppOwner: true });
    expect(unknown.valid).toBe(false);
    expect(unknown.status).toBe(400);

    const nonBoolean = validatePermissionsPayload({ inventory: 'yes' }, { isAppOwner: true });
    expect(nonBoolean.valid).toBe(false);
    expect(nonBoolean.status).toBe(400);

    const malformed = validatePermissionsPayload('{bad', { isAppOwner: true });
    expect(malformed.valid).toBe(false);
    expect(malformed.status).toBe(400);

    const arrayPayload = validatePermissionsPayload(['inventory'], { isAppOwner: true });
    expect(arrayPayload.valid).toBe(false);
    expect(arrayPayload.status).toBe(400);
  });

  it('blocks protected and App-Owner-only permission changes for non-App-Owner callers with 403', () => {
    const deniedMerge = validatePermissionsPayload({ merged_with_admin: true }, { isAppOwner: false });
    expect(deniedMerge.valid).toBe(false);
    expect(deniedMerge.status).toBe(403);

    const deniedAddUsers = validatePermissionsPayload({ can_add_users: true }, { isAppOwner: false });
    expect(deniedAddUsers.valid).toBe(false);
    expect(deniedAddUsers.status).toBe(403);

    for (const key of APP_OWNER_ONLY_PERMISSION_KEYS) {
      const denied = validatePermissionsPayload({ [key]: true }, { isAppOwner: false });
      expect(denied.valid).toBe(false);
      expect(denied.status).toBe(403);
    }

    // Unchanged protected/App-Owner-only values pass when existingPermissions matches (UI full-object save)
    const unchanged = validatePermissionsPayload(
      { merged_with_admin: true, infrastructure: false, inventory: true },
      { isAppOwner: false, existingPermissions: { merged_with_admin: true, infrastructure: false } }
    );
    expect(unchanged.valid).toBe(true);
    expect(unchanged.sanitized).toEqual({ merged_with_admin: true, infrastructure: false, inventory: true });

    // Flipping an existing protected value from true -> false is still rejected for non-App-Owner
    const flipDenied = validatePermissionsPayload(
      { merged_with_admin: false },
      { isAppOwner: false, existingPermissions: { merged_with_admin: true } }
    );
    expect(flipDenied.valid).toBe(false);
    expect(flipDenied.status).toBe(403);

    const allowedOwner = validatePermissionsPayload(
      { merged_with_admin: true, can_add_users: true, infrastructure: true },
      { isAppOwner: true }
    );
    expect(allowedOwner.valid).toBe(true);
    expect(allowedOwner.sanitized).toEqual({ merged_with_admin: true, can_add_users: true, infrastructure: true });
  });
});

describe('utils/authz granular permissions', () => {
  it('merges default role permissions with DB overrides', () => {
    const role = {
      name: 'Operator',
      isManager: false,
      isAppOwner: false,
      permissions: JSON.stringify({ inventory: true, messaging: false })
    };
    const resolved = resolveRolePermissions(role);
    expect(resolved.inventory).toBe(true);
    expect(resolved.messaging).toBe(false);
    expect(resolved.calendar).toBe(true);
    expect(hasPermission(role, 'inventory')).toBe(true);
    expect(hasPermission(role, 'messaging')).toBe(false);
    expect(hasAnyPermission(role, ['analytics', 'inventory'])).toBe(true);
  });

  it('handles case-insensitive and diacritic role names', () => {
    expect(hasPermission({ name: 'SENIOR OPERÁTOR' }, 'qa_hub')).toBe(true);
    expect(hasPermission({ name: 'modelka' }, 'safety')).toBe(true);
    expect(hasPermission({ name: 'modelka' }, 'profiles')).toBe(false);
  });

  it('returns 401/403/next correctly in requirePermission and requireAnyPermission', () => {
    const makeRes = () => {
      const res = {};
      res.status = jest.fn().mockReturnValue(res);
      res.json = jest.fn().mockReturnValue(res);
      return res;
    };

    const mw = requirePermission('inventory');
    const next = jest.fn();

    // Missing req.user → 401
    const res401 = makeRes();
    mw({}, res401, next);
    expect(res401.status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();

    // Operator without inventory → 403
    const res403 = makeRes();
    mw({ user: { role: { name: 'Operator' } } }, res403, next);
    expect(res403.status).toHaveBeenCalledWith(403);
    expect(res403.json).toHaveBeenCalledWith({
      message: 'Insufficient permissions',
      requiredPermission: 'inventory'
    });

    // App Owner bypasses by default
    mw({ user: { role: { name: 'App Owner', isAppOwner: true } } }, makeRes(), next);
    expect(next).toHaveBeenCalledTimes(1);

    // requireAnyPermission
    const anyMw = requireAnyPermission(['analytics', 'inventory']);
    anyMw({ user: { role: { name: 'Operator', permissions: { inventory: true } } } }, makeRes(), next);
    expect(next).toHaveBeenCalledTimes(2);
  });
});

describe('roleController.isEffectiveAdmin', () => {
  it('recognizes normalized role names and merged_with_admin flag', async () => {
    expect(await roleController.isEffectiveAdmin({ name: 'agency admin' }, 'agency-1')).toBe(true);
    expect(await roleController.isEffectiveAdmin({ name: 'OWNER' }, null)).toBe(true);

    prismaMock.role.findFirst.mockResolvedValue({
      permissions: JSON.stringify({ merged_with_admin: true })
    });
    expect(await roleController.isEffectiveAdmin({ name: 'MANAGER' }, 'agency-1')).toBe(true);

    prismaMock.role.findFirst.mockResolvedValue({
      permissions: '{corrupted-json'
    });
    expect(await roleController.isEffectiveAdmin({ name: 'Manager' }, 'agency-1')).toBe(false);
  });
});

describe('HTTP permission enforcement & escalation protection', () => {
  it('loads role.permissions from DB in authMiddleware and enforces DB override', async () => {
    // Operator normally lacks inventory; DB grants inventory: true
    prismaMock.user.findUnique.mockResolvedValue({
      tokenVersion: 0,
      role: {
        name: 'Operator',
        isManager: false,
        isAppOwner: false,
        permissions: JSON.stringify({ inventory: true })
      }
    });
    prismaMock.inventoryItem.findMany.mockResolvedValue([]);

    const allowedRes = await request(app)
      .get('/api/inventory/items')
      .set('Authorization', `Bearer ${makeToken({ role: { name: 'Operator', isManager: false } })}`);
    expect(allowedRes.status).toBe(200);

    // Manager normally has inventory; DB revokes inventory: false
    prismaMock.user.findUnique.mockResolvedValue({
      tokenVersion: 0,
      role: {
        name: 'Manager',
        isManager: true,
        isAppOwner: false,
        permissions: JSON.stringify({ inventory: false })
      }
    });

    const deniedRes = await request(app)
      .get('/api/inventory/items')
      .set('Authorization', `Bearer ${makeToken({ role: { name: 'Manager', isManager: true } })}`);
    expect(deniedRes.status).toBe(403);
    expect(deniedRes.body.requiredPermission).toBe('inventory');
  });

  it('rejects unknown permission keys (400) and protected keys from non-App-Owner (403)', async () => {
    prismaMock.role.findUnique.mockResolvedValue({
      id: 'role-op',
      name: 'Operator',
      agencyId: 'agency-1',
      permissions: '{}'
    });

    const unknownRes = await request(app)
      .patch('/api/agency/roles/role-op/permissions')
      .set('Authorization', `Bearer ${makeToken()}`)
      .send({ permissions: { evil_flag: true } });
    expect(unknownRes.status).toBe(400);
    expect(prismaMock.role.update).not.toHaveBeenCalled();

    const escalateMergeRes = await request(app)
      .patch('/api/agency/roles/role-op/permissions')
      .set('Authorization', `Bearer ${makeToken()}`)
      .send({ permissions: { merged_with_admin: true } });
    expect(escalateMergeRes.status).toBe(403);
    expect(prismaMock.role.update).not.toHaveBeenCalled();

    const escalateAddUsersRes = await request(app)
      .patch('/api/agency/roles/role-op/permissions')
      .set('Authorization', `Bearer ${makeToken()}`)
      .send({ permissions: { can_add_users: true } });
    expect(escalateAddUsersRes.status).toBe(403);
    expect(prismaMock.role.update).not.toHaveBeenCalled();
  });

  it('allows valid permission update for own agency role', async () => {
    prismaMock.role.findUnique.mockResolvedValue({
      id: 'role-op',
      name: 'Operator',
      agencyId: 'agency-1',
      permissions: '{}'
    });
    prismaMock.role.update.mockResolvedValue({
      id: 'role-op',
      name: 'Operator',
      agencyId: 'agency-1',
      permissions: JSON.stringify({ inventory: true, analytics: false })
    });

    const res = await request(app)
      .patch('/api/agency/roles/role-op/permissions')
      .set('Authorization', `Bearer ${makeToken()}`)
      .send({ permissions: { inventory: true, analytics: false } });

    expect(res.status).toBe(200);
    expect(res.body.permissions).toEqual({ inventory: true, analytics: false });
  });

  it('blocks Manager without permissions grant from escalating role permissions (403)', async () => {
    const managerToken = makeToken({
      userId: 'mgr-1',
      role: { name: 'Manager', isManager: true, isAppOwner: false }
    });
    prismaMock.role.findUnique.mockResolvedValue({
      id: 'role-mgr',
      name: 'Manager',
      agencyId: 'agency-1',
      permissions: '{}'
    });

    const res = await request(app)
      .patch('/api/agency/roles/role-mgr/permissions')
      .set('Authorization', `Bearer ${managerToken}`)
      .send({ permissions: { permissions: true, audit_logs: true } });

    expect(res.status).toBe(403);
    expect(res.body.requiredPermission).toBe('permissions');
    expect(prismaMock.role.update).not.toHaveBeenCalled();
  });

  it('enforces safety:false override on blacklist/safety while keeping SOS unblocked for Model', async () => {
    prismaMock.user.findUnique.mockResolvedValue({
      tokenVersion: 0,
      role: {
        name: 'Model',
        isManager: false,
        isAppOwner: false,
        permissions: JSON.stringify({ safety: false })
      }
    });
    const modelToken = makeToken({
      userId: 'model-1',
      role: { name: 'Model', isManager: false, isAppOwner: false }
    });

    const blacklistRes = await request(app)
      .get('/api/blacklist')
      .set('Authorization', `Bearer ${modelToken}`);
    expect(blacklistRes.status).toBe(403);
    expect(blacklistRes.body.requiredPermission).toBe('safety');

    prismaMock.sOSAlert.create.mockResolvedValue({
      id: 'sos-1',
      agencyId: 'agency-1',
      userId: 'model-1',
      status: 'active'
    });
    const sosRes = await request(app)
      .post('/api/sos')
      .set('Authorization', `Bearer ${modelToken}`)
      .send({ message: 'Emergency' });
    expect(sosRes.status).not.toBe(403);
  });

  it('respects explicit merged_with_admin: false without DB fallback and handles variant DB names', async () => {
    expect(await roleController.isEffectiveAdmin(
      { name: 'Manager', permissions: { merged_with_admin: false } },
      'agency-1'
    )).toBe(false);
    expect(prismaMock.role.findFirst).not.toHaveBeenCalled();

    prismaMock.role.findFirst.mockResolvedValue(null);
    prismaMock.role.findMany.mockResolvedValue([
      { name: 'manager', permissions: JSON.stringify({ merged_with_admin: true }) }
    ]);
    expect(await roleController.isEffectiveAdmin({ name: 'Manager' }, 'agency-1')).toBe(true);
  });

  it('keeps Agency Admin messaging API accessible by default but enforces explicit messaging:false override', async () => {
    prismaMock.chat.findMany.mockResolvedValue([]);
    const res = await request(app)
      .get('/api/chats')
      .set('Authorization', `Bearer ${makeToken()}`);
    expect(res.status).toBe(200);

    prismaMock.user.findUnique.mockResolvedValue({
      tokenVersion: 0,
      role: {
        name: 'Agency Admin',
        isManager: true,
        isAppOwner: false,
        permissions: JSON.stringify({ messaging: false })
      }
    });
    const revokedRes = await request(app)
      .get('/api/chats')
      .set('Authorization', `Bearer ${makeToken()}`);
    expect(revokedRes.status).toBe(403);
    expect(revokedRes.body.requiredPermission).toBe('messaging');
  });

  it('blocks Agency Admin from granting App-Owner-only permissions or editing an App Owner role', async () => {
    prismaMock.role.findUnique.mockResolvedValue({
      id: 'role-op',
      name: 'Operator',
      agencyId: 'agency-1',
      permissions: JSON.stringify({ infrastructure: false })
    });

    const escalateInfra = await request(app)
      .patch('/api/agency/roles/role-op/permissions')
      .set('Authorization', `Bearer ${makeToken()}`)
      .send({ permissions: { infrastructure: true } });
    expect(escalateInfra.status).toBe(403);
    expect(prismaMock.role.update).not.toHaveBeenCalled();

    prismaMock.role.findUnique.mockResolvedValue({
      id: 'role-owner',
      name: 'App Owner',
      isAppOwner: true,
      agencyId: 'agency-1',
      permissions: '{}'
    });
    const editOwnerRole = await request(app)
      .patch('/api/agency/roles/role-owner/permissions')
      .set('Authorization', `Bearer ${makeToken()}`)
      .send({ permissions: { analytics: true } });
    expect(editOwnerRole.status).toBe(403);
    expect(prismaMock.role.update).not.toHaveBeenCalled();
  });

  it('preserves protected keys when Agency Admin updates a merged Manager role and logs audit under target agency', async () => {
    prismaMock.role.findUnique.mockResolvedValue({
      id: 'role-mgr',
      name: 'Manager',
      agencyId: 'agency-1',
      permissions: JSON.stringify({ merged_with_admin: true, can_add_users: true, infrastructure: false, inventory: false })
    });
    prismaMock.role.update.mockImplementation(async ({ data }) => ({
      id: 'role-mgr',
      name: 'Manager',
      agencyId: 'agency-1',
      permissions: data.permissions
    }));

    // Partial update preserves merged_with_admin and can_add_users
    const partialRes = await request(app)
      .patch('/api/agency/roles/role-mgr/permissions')
      .set('Authorization', `Bearer ${makeToken()}`)
      .send({ permissions: { inventory: true } });
    expect(partialRes.status).toBe(200);
    expect(partialRes.body.permissions).toEqual({
      inventory: true,
      merged_with_admin: true,
      can_add_users: true,
      infrastructure: false
    });

    // Full-object UI save with unchanged protected keys succeeds
    const fullRes = await request(app)
      .patch('/api/agency/roles/role-mgr/permissions')
      .set('Authorization', `Bearer ${makeToken()}`)
      .send({ permissions: { inventory: true, merged_with_admin: true, can_add_users: true, infrastructure: false } });
    expect(fullRes.status).toBe(200);

    // App Owner editing another agency's role logs audit under existingRole.agencyId
    const ownerToken = makeToken({
      userId: 'owner-1',
      agencyId: 'owner-agency',
      role: { name: 'App Owner', isManager: true, isAppOwner: true }
    });
    await request(app)
      .patch('/api/agency/roles/role-mgr/permissions')
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ permissions: { inventory: false } });
    const lastAudit = prismaMock.auditLog.create.mock.calls.at(-1)[0];
    expect(lastAudit.data.agencyId).toBe('agency-1');
  });

  it('never blocks authenticated Model from accessing own profile list or triggering SOS', async () => {
    const modelToken = makeToken({
      userId: 'model-1',
      role: { name: 'Model', isManager: false, isAppOwner: false }
    });

    // Own profile access (rozsahProfilu scopes it)
    prismaMock.profile.findMany.mockResolvedValue([{ id: 'p-own', ownerId: 'model-1', agencyId: 'agency-1' }]);
    const profilesRes = await request(app)
      .get('/api/profiles')
      .set('Authorization', `Bearer ${modelToken}`);
    expect(profilesRes.status).toBe(200);

    // Operator cannot access referrals, QA hub, or inventory
    const opToken = makeToken({
      userId: 'op-1',
      role: { name: 'Operator', isManager: false, isAppOwner: false }
    });
    const invRes = await request(app).get('/api/inventory/items').set('Authorization', `Bearer ${opToken}`);
    const qaRes = await request(app).get('/api/qa/leaderboard').set('Authorization', `Bearer ${opToken}`);
    const refRes = await request(app).get('/api/referrals/stats').set('Authorization', `Bearer ${opToken}`);
    expect(invRes.status).toBe(403);
    expect(qaRes.status).toBe(403);
    expect(refRes.status).toBe(403);

    // SOS stays unblocked for Model (even without any extra permission)
    prismaMock.sOSAlert.create.mockResolvedValue({
      id: 'sos-1',
      agencyId: 'agency-1',
      userId: 'model-1',
      status: 'active'
    });
    const sosRes = await request(app)
      .post('/api/sos')
      .set('Authorization', `Bearer ${modelToken}`)
      .send({ message: 'Help needed' });
    expect(sosRes.status).not.toBe(403);
  });
});
