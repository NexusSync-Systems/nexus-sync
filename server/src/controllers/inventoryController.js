const prisma = require('../services/db');
const { isAppOwnerRole } = require('../utils/authz');
const { requireAgencyId, agencyWhere, assertSameAgency } = require('../utils/tenantScope');

// ── Helpers ──────────────────────────────────────────────────────────────────
const getScopedWhere = (req, extra = {}) => agencyWhere(req.user, extra);

// ── Locations ─────────────────────────────────────────────────────────────────
exports.getLocations = async (req, res) => {
  try {
    const where = getScopedWhere(req);
    if (!where) return res.status(403).json({ message: 'Agency context required' });
    const locs = await prisma.inventoryLocation.findMany({
      where,
      include: { _count: { select: { items: true } } },
      orderBy: { createdAt: 'asc' }
    });
    res.json(locs);
  } catch (e) {
    console.error('[Inventory] getLocations:', e);
    res.status(500).json({ message: 'Server error' });
  }
};

exports.createLocation = async (req, res) => {
  try {
    const { name } = req.body;
    if (!name?.trim()) return res.status(400).json({ message: 'Name required' });
    const isOwner = isAppOwnerRole(req.user?.role);
    const agencyId = isOwner
      ? requireAgencyId({ agencyId: req.body?.agencyId || req.user?.agencyId })
      : requireAgencyId(req.user);
    if (!isOwner && !agencyId) return res.status(403).json({ message: 'Agency context required' });
    const loc = await prisma.inventoryLocation.create({ data: { name: name.trim(), agencyId: agencyId || null } });
    res.status(201).json(loc);
  } catch (e) {
    console.error('[Inventory] createLocation:', e);
    res.status(500).json({ message: 'Server error' });
  }
};

exports.deleteLocation = async (req, res) => {
  try {
    const { id } = req.params;
    const where = getScopedWhere(req, { id });
    if (!where) return res.status(403).json({ message: 'Agency context required' });
    const existing = await prisma.inventoryLocation.findFirst({ where, select: { id: true } });
    if (!existing) return res.status(404).json({ message: 'Location not found' });
    await prisma.inventoryLocation.delete({ where: { id: existing.id } });
    res.json({ ok: true });
  } catch (e) {
    console.error('[Inventory] deleteLocation:', e);
    res.status(500).json({ message: 'Server error' });
  }
};

// ── Items ─────────────────────────────────────────────────────────────────────
exports.getItems = async (req, res) => {
  try {
    const { locationId } = req.query;
    const where = getScopedWhere(req, locationId ? { locationId } : {});
    if (!where) return res.status(403).json({ message: 'Agency context required' });
    const items = await prisma.inventoryItem.findMany({
      where,
      include: { location: { select: { id: true, name: true } } },
      orderBy: { name: 'asc' }
    });
    res.json(items);
  } catch (e) {
    console.error('[Inventory] getItems:', e);
    res.status(500).json({ message: 'Server error' });
  }
};

exports.createItem = async (req, res) => {
  try {
    const { name, quantity = 0, threshold = 10, locationId } = req.body;
    if (!name?.trim() || !locationId) return res.status(400).json({ message: 'name + locationId required' });
    const isOwner = isAppOwnerRole(req.user?.role);
    const agencyId = requireAgencyId(req.user);
    if (!isOwner && !agencyId) return res.status(403).json({ message: 'Agency context required' });

    const location = await prisma.inventoryLocation.findUnique({ where: { id: locationId }, select: { id: true, agencyId: true } });
    if (!location) return res.status(404).json({ message: 'Location not found' });
    if (!assertSameAgency(location.agencyId, agencyId, { allowOwner: true, role: req.user?.role })) {
      return res.status(403).json({ message: 'Access denied' });
    }

    const item = await prisma.inventoryItem.create({
      data: { name: name.trim(), quantity: Number(quantity), threshold: Number(threshold), locationId, agencyId: isOwner ? location.agencyId : agencyId },
      include: { location: { select: { id: true, name: true } } }
    });
    res.status(201).json(item);
  } catch (e) {
    console.error('[Inventory] createItem:', e);
    res.status(500).json({ message: 'Server error' });
  }
};

exports.updateItem = async (req, res) => {
  try {
    const { id } = req.params;
    const { name, quantity, threshold, locationId } = req.body;
    const where = getScopedWhere(req, { id });
    if (!where) return res.status(403).json({ message: 'Agency context required' });
    const existing = await prisma.inventoryItem.findFirst({ where, select: { id: true, agencyId: true } });
    if (!existing) return res.status(404).json({ message: 'Item not found' });

    if (locationId !== undefined) {
      const location = await prisma.inventoryLocation.findUnique({ where: { id: locationId }, select: { id: true, agencyId: true } });
      if (!location) return res.status(404).json({ message: 'Location not found' });
      if (!assertSameAgency(location.agencyId, existing.agencyId, { allowOwner: true, role: req.user?.role })) {
        return res.status(403).json({ message: 'Access denied' });
      }
    }

    const item = await prisma.inventoryItem.update({
      where: { id: existing.id },
      data: {
        ...(name !== undefined && { name: name.trim() }),
        ...(quantity !== undefined && { quantity: Number(quantity) }),
        ...(threshold !== undefined && { threshold: Number(threshold) }),
        ...(locationId !== undefined && { locationId })
      },
      include: { location: { select: { id: true, name: true } } }
    });
    res.json(item);
  } catch (e) {
    console.error('[Inventory] updateItem:', e);
    res.status(500).json({ message: 'Server error' });
  }
};

exports.deleteItem = async (req, res) => {
  try {
    const { id } = req.params;
    const where = getScopedWhere(req, { id });
    if (!where) return res.status(403).json({ message: 'Agency context required' });
    const existing = await prisma.inventoryItem.findFirst({ where, select: { id: true } });
    if (!existing) return res.status(404).json({ message: 'Item not found' });
    await prisma.inventoryItem.delete({ where: { id: existing.id } });
    res.json({ ok: true });
  } catch (e) {
    console.error('[Inventory] deleteItem:', e);
    res.status(500).json({ message: 'Server error' });
  }
};
