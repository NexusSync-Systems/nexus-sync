const prisma = require('../services/db');

// ── Helpers ──────────────────────────────────────────────────────────────────
const getAgencyScope = (req, res) => {
  const { role, agencyId } = req.user || {};
  if (role?.isAppOwner) return { ok: true, isOwner: true, agencyId: agencyId || null, where: {} };
  if (!agencyId) {
    res.status(403).json({ message: 'Agency scope required' });
    return { ok: false };
  }
  return { ok: true, isOwner: false, agencyId, where: { agencyId } };
};

// ── Locations ─────────────────────────────────────────────────────────────────
exports.getLocations = async (req, res) => {
  try {
    const scope = getAgencyScope(req, res);
    if (!scope.ok) return;
    const locs = await prisma.inventoryLocation.findMany({
      where: scope.where,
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
    const scope = getAgencyScope(req, res);
    if (!scope.ok) return;
    const { name } = req.body;
    if (!name?.trim()) return res.status(400).json({ message: 'Name required' });
    const agencyId = scope.agencyId;
    const loc = await prisma.inventoryLocation.create({ data: { name: name.trim(), agencyId } });
    res.status(201).json(loc);
  } catch (e) {
    console.error('[Inventory] createLocation:', e);
    res.status(500).json({ message: 'Server error' });
  }
};

exports.deleteLocation = async (req, res) => {
  try {
    const scope = getAgencyScope(req, res);
    if (!scope.ok) return;
    const { id } = req.params;
    const existing = await prisma.inventoryLocation.findUnique({ where: { id } });
    if (!existing || (!scope.isOwner && existing.agencyId !== scope.agencyId)) {
      return res.status(404).json({ message: 'Location not found' });
    }
    await prisma.inventoryLocation.delete({ where: { id } });
    res.json({ ok: true });
  } catch (e) {
    console.error('[Inventory] deleteLocation:', e);
    res.status(500).json({ message: 'Server error' });
  }
};

// ── Items ─────────────────────────────────────────────────────────────────────
exports.getItems = async (req, res) => {
  try {
    const scope = getAgencyScope(req, res);
    if (!scope.ok) return;
    const { locationId } = req.query;
    const normalizedLocationId = typeof locationId === 'string' && locationId.trim() ? locationId.trim() : null;
    const items = await prisma.inventoryItem.findMany({
      where: { ...scope.where, ...(normalizedLocationId ? { locationId: normalizedLocationId } : {}) },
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
    const scope = getAgencyScope(req, res);
    if (!scope.ok) return;
    const { name, quantity = 0, threshold = 10, locationId } = req.body;
    if (!name?.trim() || !locationId) return res.status(400).json({ message: 'name + locationId required' });
    const location = await prisma.inventoryLocation.findUnique({ where: { id: locationId } });
    if (!location || (!scope.isOwner && location.agencyId !== scope.agencyId)) {
      return res.status(404).json({ message: 'Location not found' });
    }
    const agencyId = scope.isOwner ? (location.agencyId || scope.agencyId) : scope.agencyId;
    const item = await prisma.inventoryItem.create({
      data: { name: name.trim(), quantity: Number(quantity), threshold: Number(threshold), locationId, agencyId },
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
    const scope = getAgencyScope(req, res);
    if (!scope.ok) return;
    const { id } = req.params;
    const { name, quantity, threshold, locationId } = req.body;
    const existing = await prisma.inventoryItem.findUnique({ where: { id } });
    if (!existing || (!scope.isOwner && existing.agencyId !== scope.agencyId)) {
      return res.status(404).json({ message: 'Item not found' });
    }
    if (locationId !== undefined) {
      const targetLocation = await prisma.inventoryLocation.findUnique({ where: { id: locationId } });
      const targetAgencyMismatch = existing.agencyId
        ? targetLocation?.agencyId !== existing.agencyId
        : targetLocation?.agencyId !== null;
      if (!targetLocation || (!scope.isOwner && targetLocation.agencyId !== scope.agencyId) || targetAgencyMismatch) {
        return res.status(404).json({ message: 'Location not found' });
      }
    }
    const item = await prisma.inventoryItem.update({
      where: { id },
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
    const scope = getAgencyScope(req, res);
    if (!scope.ok) return;
    const { id } = req.params;
    const existing = await prisma.inventoryItem.findUnique({ where: { id } });
    if (!existing || (!scope.isOwner && existing.agencyId !== scope.agencyId)) {
      return res.status(404).json({ message: 'Item not found' });
    }
    await prisma.inventoryItem.delete({ where: { id } });
    res.json({ ok: true });
  } catch (e) {
    console.error('[Inventory] deleteItem:', e);
    res.status(500).json({ message: 'Server error' });
  }
};
