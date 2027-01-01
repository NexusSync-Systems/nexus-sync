const { isManagerRole, isAppOwnerRole, normalizedRoleName, hasPermission } = require('../utils/authz');
const {
    PROTECTED_PERMISSION_KEYS,
    APP_OWNER_ONLY_PERMISSION_KEYS,
    parsePermissions,
    validatePermissionsPayload
} = require('../constants/permissions');
const prisma = require('../services/db');
const logger = require('../services/logger');
// logAction se requiruje lazy uvnitř handlerů — auditController ↔ roleController
// mají cyklus a top-level destrukturující require by zachytil undefined:
// auditController se načítá první (přes authController) a v okamžiku, kdy odsud
// requirujeme zpět, exports.logAction ještě neexistuje. Zápis do auditu by pak
// tiše zmizel a handler by spadl do catch až PO úspěšném zápisu role.

/**
 * Role Controller - Handles dynamic permissions and add-ons
 */

/**
 * Helper used by agencyController & auditController.
 * Returns true if the user effectively has Agency Admin privileges:
 *   - role is App Owner, OR
 *   - normalized role name is 'agency_admin', OR
 *   - normalized role name is 'manager' AND the agency-specific role has merged_with_admin: true
 * Does a single DB lookup, only called on the 3 sensitive operations.
 */
exports.isEffectiveAdmin = async (userRole, userAgencyId) => {
    if (isAppOwnerRole(userRole)) return true;
    const normalized = normalizedRoleName(userRole);
    if (normalized === 'agency_admin') return true;
    if (normalized === 'manager' && userAgencyId) {
        try {
            const directPerms = parsePermissions(userRole?.permissions);
            if (Object.prototype.hasOwnProperty.call(directPerms, 'merged_with_admin')) {
                return directPerms.merged_with_admin === true;
            }

            let role = await prisma.role.findFirst({
                where: { name: 'Manager', agencyId: userAgencyId }
            });
            if (!role) {
                const agencyRoles = await prisma.role.findMany({
                    where: { agencyId: userAgencyId }
                });
                if (Array.isArray(agencyRoles)) {
                    role = agencyRoles.find((r) => normalizedRoleName(r?.name) === 'manager') || null;
                }
            }
            if (!role) return false;
            const perms = parsePermissions(role.permissions);
            return perms.merged_with_admin === true;
        } catch { return false; }
    }
    return false;
};

exports.getRoles = async (req, res) => {
    try {
        const { agencyId } = req.query;
        const { role: userRole, agencyId: userAgencyId } = req.user;

        if (!isManagerRole(userRole)) {
            return res.status(403).json({ message: 'Access denied' });
        }

        const isAppOwner = isAppOwnerRole(userRole);

        // Build where clause
        let where;
        if (!isAppOwner) {
            if (!userAgencyId) return res.status(403).json({ message: 'No agency' });
            where = { agencyId: String(userAgencyId) };
        } else if (agencyId) {
            where = { agencyId: String(agencyId) };
        } else {
            // Global view: fetch agencyId null AND empty string to catch all global-scoped roles
            where = { OR: [{ agencyId: null }, { agencyId: '' }] };
        }

        const raw = await prisma.role.findMany({ where, orderBy: { createdAt: 'asc' } });

        // Deduplicate by normalized name — first occurrence wins
        const seen = new Set();
        const roles = raw.filter(r => {
            if (!r?.name) return false;
            const key = normalizedRoleName(r.name);
            if (!key || seen.has(key)) return false;
            seen.add(key);
            return true;
        });

        // Parse permissions safely
        const parsedRoles = roles.map(r => ({
            ...r,
            permissions: parsePermissions(r.permissions)
        }));

        res.json(parsedRoles);
    } catch (error) {
        logger.error('Error fetching roles:', error);
        res.status(500).json({ message: 'Failed to fetch roles' });
    }
};

exports.updateRolePermissions = async (req, res) => {
    try {
        const { id } = req.params;
        const { permissions } = req.body;
        const { role: userRole } = req.user;

        if (!isManagerRole(userRole)) {
            return res.status(403).json({ message: 'Not authorized to modify roles' });
        }

        const isAppOwner = isAppOwnerRole(userRole);
        if (!isAppOwner && !hasPermission(userRole, 'permissions')) {
            return res.status(403).json({ message: 'Insufficient permissions', requiredPermission: 'permissions' });
        }

        const existingRole = await prisma.role.findUnique({ where: { id } });
        if (!existingRole) {
            return res.status(404).json({ message: 'Role not found' });
        }

        if (!isAppOwner) {
            // Agency managers can only modify roles belonging to their agency, and never global templates or App Owner roles
            if (!existingRole.agencyId || existingRole.agencyId !== req.user.agencyId) {
                return res.status(403).json({ message: 'Can only modify roles for your own agency' });
            }
            if (isAppOwnerRole(existingRole)) {
                return res.status(403).json({ message: 'Only App Owner can modify App Owner role permissions' });
            }
        }

        const existingPerms = parsePermissions(existingRole.permissions);

        // Strict whitelist + boolean type + protected / App-Owner-only keys validation
        const validation = validatePermissionsPayload(permissions, {
            isAppOwner,
            existingPermissions: existingPerms
        });
        if (!validation.valid) {
            return res.status(validation.status).json({ message: validation.error });
        }

        // Preserve existing protected and App-Owner-only keys when a non-App-Owner submits a partial payload
        const nextPermissions = { ...validation.sanitized };
        if (!isAppOwner) {
            for (const key of [...PROTECTED_PERMISSION_KEYS, ...APP_OWNER_ONLY_PERMISSION_KEYS]) {
                if (
                    Object.prototype.hasOwnProperty.call(existingPerms, key) &&
                    !Object.prototype.hasOwnProperty.call(nextPermissions, key)
                ) {
                    nextPermissions[key] = existingPerms[key];
                }
            }
        }

        const serializedPerms = JSON.stringify(nextPermissions);

        const role = await prisma.role.update({
            where: { id },
            data: { permissions: serializedPerms }
        });

        // Cascade global template updates down to all agencies using this role
        if (!existingRole.agencyId) {
            await prisma.role.updateMany({
                where: { name: existingRole.name, agencyId: { not: null } },
                data: { permissions: serializedPerms }
            });
            logger.info(`Global role template "${existingRole.name}" edited. Changes cascaded to all agencies.`);
        }

        logger.info(`Role ${id} permissions updated by ${req.user.userId}`);
        const { logAction } = require('./auditController');
        logAction(
            existingRole.agencyId || req.user.agencyId,
            req.user.userId || req.user.id,
            'ROLE_UPDATED',
            `Role "${existingRole.name}" permissions changed`
        );
        res.json({ ...role, permissions: nextPermissions });
    } catch (error) {
        logger.error('Error updating role permissions:', error);
        res.status(500).json({ message: 'Failed to update role' });
    }
};

exports.purchaseAddon = async (req, res) => {
    try {
        const { agencyId, featureKey } = req.body;
        const { role: userRole } = req.user;

        // In a real app, verify payment here
        if (!isAppOwnerRole(userRole)) return res.status(403).json({ message: 'Mock purchase only for admins' });

        const agency = await prisma.agency.findUnique({ where: { id: agencyId } });
        if (!agency) return res.status(404).json({ message: 'Agency not found' });

        let extras = [];
        try {
            extras = JSON.parse(agency.extraFeatures || '[]');
        } catch { extras = []; }

        if (!extras.includes(featureKey)) {
            extras.push(featureKey);
        }

        await prisma.agency.update({
            where: { id: agencyId },
            data: { extraFeatures: JSON.stringify(extras) }
        });

        res.json({ success: true, extraFeatures: extras });
    } catch (error) {
        logger.error('Error purchasing addon:', error);
        res.status(500).json({ message: 'Failed to purchase addon' });
    }
};

/**
 * Toggle merged_with_admin flag on an agency-specific Manager role.
 * App Owner only. Allows smaller agencies to merge Manager + Agency Admin privileges.
 */
exports.toggleAdminMerge = async (req, res) => {
    try {
        const { id } = req.params;
        const { role: userRole } = req.user;

        if (!isAppOwnerRole(userRole)) {
            return res.status(403).json({ message: 'Only App Owner can merge roles' });
        }

        const existing = await prisma.role.findUnique({ where: { id } });
        if (!existing) return res.status(404).json({ message: 'Role not found' });
        if (normalizedRoleName(existing.name) !== 'manager') {
            return res.status(400).json({ message: 'Only Manager role can be merged with Agency Admin' });
        }
        if (!existing.agencyId) {
            return res.status(400).json({ message: 'Cannot merge global role templates' });
        }

        let perms = parsePermissions(existing.permissions);

        const wasMerged = perms.merged_with_admin === true;
        const newMerged = !wasMerged;

        if (newMerged) {
            perms = { ...perms, merged_with_admin: true, settings: true, audit_logs: true, can_add_users: true, plans: true };
        } else {
            const { merged_with_admin: _merged, can_add_users: _canAdd, ...rest } = perms;
            perms = { ...rest, settings: false, audit_logs: false, plans: false };
        }

        await prisma.role.update({ where: { id }, data: { permissions: JSON.stringify(perms) } });

        logger.info(`Manager role (${id}) admin-merge → ${newMerged}`);
        const { logAction } = require('./auditController');
        logAction(existing.agencyId, req.user.userId, 'ROLE_MERGE_TOGGLED',
            `Manager role merged_with_admin set to ${newMerged}`);

        res.json({ success: true, merged: newMerged, permissions: perms });
    } catch (error) {
        logger.error('Error toggling admin merge:', error);
        res.status(500).json({ message: 'Failed to toggle role merge' });
    }
};
