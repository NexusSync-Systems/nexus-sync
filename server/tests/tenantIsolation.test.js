const jwt = require('jsonwebtoken');

const mockPrisma = {
  user: { findUnique: jest.fn(), findMany: jest.fn() },
  profile: { findMany: jest.fn(), findUnique: jest.fn(), findFirst: jest.fn(), create: jest.fn() },
  chat: { findUnique: jest.fn(), findMany: jest.fn() },
  message: { findUnique: jest.fn(), findMany: jest.fn() },
  agency: { findUnique: jest.fn(), update: jest.fn() },
  emergencyEvent: { findUnique: jest.fn() },
  emergencyReceipt: { findUnique: jest.fn(), update: jest.fn() },
  safetySession: { findUnique: jest.fn(), findFirst: jest.fn(), create: jest.fn(), update: jest.fn() },
  sOSAlert: { findUnique: jest.fn() },
  deviceBinding: { findMany: jest.fn(), findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  sipTrunk: { findMany: jest.fn() },
  aiSuggestion: { groupBy: jest.fn(), findUnique: jest.fn() },
  auditLog: { findFirst: jest.fn(), create: jest.fn() }
};

jest.mock('../src/services/db', () => mockPrisma);
jest.mock('../src/services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn()
}));
jest.mock('../src/services/asteriskConfigGenerator', () => ({
  regenerateAsteriskConfig: jest.fn()
}));

const { requireAgencyId, agencyWhere, assertSameAgency } = require('../src/utils/tenantScope');
const authMiddleware = require('../src/middleware/authMiddleware');
const { povoleneProfily, smiNaProfil } = require('../src/utils/rozsahProfilu');
const messageController = require('../src/controllers/messageController');
const emergencyController = require('../src/controllers/emergencyController');
const safetyController = require('../src/controllers/safetyController');
const sosController = require('../src/controllers/sosController');
const sipController = require('../src/controllers/sipController');
const aiController = require('../src/controllers/aiController');
const deviceController = require('../src/controllers/deviceController');
const auditController = require('../src/controllers/auditController');
const callController = require('../src/controllers/callController');
const { regenerateAsteriskConfig } = require('../src/services/asteriskConfigGenerator');

function mockRes() {
  const res = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
}

describe('Tenant isolation helpers (tenantScope.js)', () => {
  test('requireAgencyId returns valid trimmed string or null (never "undefined"/"null")', () => {
    expect(requireAgencyId({ agencyId: 'ag-1' })).toBe('ag-1');
    expect(requireAgencyId({ agencyId: '  ag-2  ' })).toBe('ag-2');
    expect(requireAgencyId(null)).toBeNull();
    expect(requireAgencyId(undefined)).toBeNull();
    expect(requireAgencyId({})).toBeNull();
    expect(requireAgencyId({ agencyId: null })).toBeNull();
    expect(requireAgencyId({ agencyId: undefined })).toBeNull();
    expect(requireAgencyId({ agencyId: '' })).toBeNull();
    expect(requireAgencyId({ agencyId: '   ' })).toBeNull();
    expect(requireAgencyId({ agencyId: 'undefined' })).toBeNull();
    expect(requireAgencyId({ agencyId: 'null' })).toBeNull();
  });

  test('agencyWhere enforces fail-closed scope for non-owners and allows owner override', () => {
    expect(agencyWhere({ agencyId: 'ag-1', role: { name: 'Operator' } }, { active: true }))
      .toEqual({ active: true, agencyId: 'ag-1' });
    expect(agencyWhere({ agencyId: undefined, role: { name: 'Operator' } }, { active: true }))
      .toBeNull();
    expect(agencyWhere({ agencyId: 'undefined', role: { name: 'Manager', isManager: true } }))
      .toBeNull();
    expect(agencyWhere({ agencyId: null, role: { name: 'App Owner', isAppOwner: true } }, { active: true }))
      .toEqual({ active: true });
    expect(agencyWhere({ agencyId: null, role: { name: 'App Owner', isAppOwner: true } }, { active: true }, { allowOwner: false }))
      .toBeNull();
  });

  test('assertSameAgency fails closed on null/undefined/"undefined"/"null" pairs', () => {
    expect(assertSameAgency('ag-1', 'ag-1')).toBe(true);
    expect(assertSameAgency('ag-1', 'ag-2')).toBe(false);
    expect(assertSameAgency(undefined, undefined)).toBe(false);
    expect(assertSameAgency(null, null)).toBe(false);
    expect(assertSameAgency('undefined', 'undefined')).toBe(false);
    expect(assertSameAgency('null', 'null')).toBe(false);
    expect(assertSameAgency('ag-1', null, { allowOwner: true, role: { isAppOwner: true } })).toBe(true);
    expect(assertSameAgency('ag-1', null, { allowOwner: false, role: { isAppOwner: true } })).toBe(false);
  });
});

describe('authMiddleware fresh agencyId override (prevents stale JWT tenant access)', () => {
  beforeEach(() => jest.clearAllMocks());

  test('overwrites stale agencyId from JWT with current DB agencyId', async () => {
    const token = jwt.sign(
      { userId: 'u-1', agencyId: 'ag-old', role: { name: 'Operator' } },
      process.env.JWT_SECRET,
      { algorithm: 'HS256' }
    );
    mockPrisma.user.findUnique.mockResolvedValue({
      tokenVersion: 0,
      agencyId: 'ag-new',
      role: { name: 'Operator', isManager: false, isAppOwner: false }
    });

    const req = { headers: { authorization: `Bearer ${token}` } };
    const res = mockRes();
    const next = jest.fn();

    await authMiddleware(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(req.user.agencyId).toBe('ag-new');
    expect(mockPrisma.user.findUnique).toHaveBeenCalledWith(expect.objectContaining({
      select: expect.objectContaining({ agencyId: true })
    }));
  });

  test('clears agencyId in req.user when user is detached from agency (DB agencyId: null)', async () => {
    const token = jwt.sign(
      { userId: 'u-2', agencyId: 'ag-old', role: { name: 'Operator' } },
      process.env.JWT_SECRET,
      { algorithm: 'HS256' }
    );
    mockPrisma.user.findUnique.mockResolvedValue({
      tokenVersion: 0,
      agencyId: null,
      role: { name: 'Operator', isManager: false, isAppOwner: false }
    });

    const req = { headers: { authorization: `Bearer ${token}` } };
    const res = mockRes();
    const next = jest.fn();

    await authMiddleware(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(req.user.agencyId).toBeNull();
  });
});

describe('rozsahProfilu fail-closed behavior', () => {
  beforeEach(() => jest.clearAllMocks());

  test('returns [] without querying DB when agencyId or userId is missing/invalid', async () => {
    expect(await povoleneProfily({ userId: 'u-1', agencyId: undefined, role: { name: 'Operator' } })).toEqual([]);
    expect(await povoleneProfily({ userId: 'u-1', agencyId: 'undefined', role: { name: 'Operator' } })).toEqual([]);
    expect(await povoleneProfily({ userId: '', agencyId: 'ag-1', role: { name: 'Operator' } })).toEqual([]);
    expect(mockPrisma.profile.findMany).not.toHaveBeenCalled();
  });

  test('smiNaProfil denies access when profileId is missing or user lacks agencyId', async () => {
    expect(await smiNaProfil({ userId: 'u-1', agencyId: null, role: { name: 'Operator' } }, 'p-1')).toBe(false);
    expect(await smiNaProfil({ userId: 'u-1', agencyId: 'ag-1', role: { name: 'Operator' } }, null)).toBe(false);
  });
});

describe('Cross-tenant & fail-closed controller regressions', () => {
  beforeEach(() => jest.clearAllMocks());

  test('messageController.getOutbox denies operator not assigned to profile', async () => {
    mockPrisma.profile.findUnique.mockResolvedValue({ agencyId: 'ag-1' });
    mockPrisma.profile.findMany.mockResolvedValue([{ id: 'prof-own' }]);

    const req = {
      query: { profileId: 'prof-other' },
      user: { userId: 'op-1', agencyId: 'ag-1', role: { name: 'Operator', isManager: false } }
    };
    const res = mockRes();

    await messageController.getOutbox(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(mockPrisma.message.findMany).not.toHaveBeenCalled();
  });

  test('messageController.getRelayHistory denies operator not assigned to profile', async () => {
    mockPrisma.profile.findUnique.mockResolvedValue({ agencyId: 'ag-1' });
    mockPrisma.profile.findMany.mockResolvedValue([{ id: 'prof-own' }]);

    const req = {
      query: { profileId: 'prof-other' },
      user: { userId: 'op-1', agencyId: 'ag-1', role: { name: 'Operator', isManager: false } }
    };
    const res = mockRes();

    await messageController.getRelayHistory(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(mockPrisma.message.findMany).not.toHaveBeenCalled();
  });

  test('messageController.getOutbox and getRelayHistory fail closed when agencyId is missing', async () => {
    const req = { query: { profileId: 'prof-1' }, user: { userId: 'op-1', agencyId: 'undefined', role: { name: 'Operator' } } };
    const res1 = mockRes();
    const res2 = mockRes();

    await messageController.getOutbox(req, res1);
    await messageController.getRelayHistory(req, res2);

    expect(res1.status).toHaveBeenCalledWith(403);
    expect(res2.status).toHaveBeenCalledWith(403);
    expect(mockPrisma.profile.findUnique).not.toHaveBeenCalled();
  });

  test('emergencyController.getDetail fails closed when both event.session.agencyId and user.agencyId are undefined', async () => {
    mockPrisma.emergencyEvent.findUnique.mockResolvedValue({ id: 'ev-1', session: {} });
    const req = { params: { id: 'ev-1' }, user: { userId: 'u-1' } };
    const res = mockRes();

    await emergencyController.getDetail(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
  });

  test('safetyController._verifySessionAgency fails closed when both agencyIds are null/undefined', async () => {
    mockPrisma.safetySession.findUnique.mockResolvedValue({ agencyId: null });
    const req = { user: { userId: 'u-1', agencyId: null, role: { name: 'Operator' } } };
    const res = mockRes();

    const result = await safetyController._verifySessionAgency('sess-1', req, res);

    expect(result).toBeNull();
    expect(res.status).toHaveBeenCalledWith(403);
  });

  test('safetyController.getSettings returns 404 when agency does not exist instead of crashing', async () => {
    mockPrisma.agency.findUnique.mockResolvedValue(null);
    const req = { user: { userId: 'u-1', agencyId: 'ag-missing' } };
    const res = mockRes();

    await safetyController.getSettings(req, res);

    expect(res.status).toHaveBeenCalledWith(404);
  });

  test('sosController.acknowledgeSOS fails closed when both agencyIds are undefined', async () => {
    mockPrisma.sOSAlert.findUnique.mockResolvedValue({ id: 'sos-1', agencyId: undefined });
    const req = { params: { id: 'sos-1' }, user: { userId: 'u-1', role: { name: 'Operator' } } };
    const res = mockRes();

    await sosController.acknowledgeSOS(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
  });

  test('sipController.reloadAsterisk rejects non-owner manager without agencyId (prevents global config leak)', async () => {
    const req = { user: { userId: 'mgr-1', agencyId: null, role: { name: 'Manager', isManager: true } } };
    const res = mockRes();

    await sipController.reloadAsterisk(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(regenerateAsteriskConfig).not.toHaveBeenCalled();
  });

  test('aiController.suggestionStats rejects "undefined" agencyId', async () => {
    const req = { query: { days: '7' }, user: { agencyId: 'undefined', role: { name: 'Manager', isManager: true } } };
    const res = mockRes();

    await aiController.suggestionStats(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(mockPrisma.aiSuggestion.groupBy).not.toHaveBeenCalled();
  });

  test('deviceController.revokeDeviceBinding fails closed when both binding and manager agencyId are null', async () => {
    mockPrisma.deviceBinding.findUnique.mockResolvedValue({
      installationId: 'inst-1',
      userId: 'other-user',
      agencyId: null
    });
    const req = {
      body: { installationId: 'inst-1' },
      user: { userId: 'mgr-1', agencyId: null, role: { name: 'Manager', isManager: true } }
    };
    const res = mockRes();

    await deviceController.revokeDeviceBinding(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(mockPrisma.deviceBinding.update).not.toHaveBeenCalled();
  });

  test('auditController.logAction normalizes undefined agencyId to explicit null (prevents cross-tenant hash chain)', async () => {
    mockPrisma.auditLog.findFirst.mockResolvedValue(null);
    mockPrisma.auditLog.create.mockResolvedValue({ id: 'log-1' });

    await auditController.logAction(undefined, 'u-1', 'TEST_ACTION', { ok: true });

    expect(mockPrisma.auditLog.findFirst).toHaveBeenCalledWith({
      where: { agencyId: null },
      orderBy: { timestamp: 'desc' }
    });
    expect(mockPrisma.auditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ agencyId: null })
    }));
  });

  test('safetyController.createSession scopes existing active session lookup by agencyId', async () => {
    mockPrisma.profile.findUnique.mockResolvedValue({ agencyId: 'ag-1' });
    mockPrisma.safetySession.findFirst.mockResolvedValue(null);
    mockPrisma.safetySession.create.mockResolvedValue({ id: 'sess-new', agencyId: 'ag-1' });

    const req = {
      body: { profileId: 'prof-1' },
      user: { userId: 'op-1', agencyId: 'ag-1', role: { name: 'Operator' } }
    };
    const res = mockRes();

    await safetyController.createSession(req, res);

    expect(mockPrisma.safetySession.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ profileId: 'prof-1', agencyId: 'ag-1' })
    }));
  });

  test('callController.webrtcIce fails closed for App Owner without agencyId when installationId is supplied', async () => {
    const req = {
      body: { installationId: 'inst-1', candidate: 'cand', direction: 'phone-to-browser' },
      user: { userId: 'owner-1', agencyId: null, role: { name: 'App Owner', isAppOwner: true } }
    };
    const res = mockRes();

    await callController.webrtcIce(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
  });
});
