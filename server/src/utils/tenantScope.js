const { isAppOwnerRole } = require('./authz');

/**
 * Vrátí validní neprázdné ID agentury ze `user` objektu, nebo `null` (fail-closed).
 * Nikdy nevrací řetězce `"undefined"` ani `"null"`.
 */
function requireAgencyId(user) {
  const raw = user?.agencyId;
  if (raw === null || raw === undefined) return null;
  const trimmed = String(raw).trim();
  if (!trimmed || trimmed === 'undefined' || trimmed === 'null') return null;
  return trimmed;
}

/**
 * Sestaví Prisma `where` filtr s vynucenou izolací podle agentury.
 *
 * - Pro App Ownera (pokud `allowOwner !== false`) vrátí `{ ...extraWhere }`.
 * - Pro ostatní role vrátí `{ ...extraWhere, agencyId }`.
 * - Pokud non-owner nemá validní `agencyId`, vrátí `null` (fail-closed —
 *   volající musí odmítnout požadavek nebo vrátit prázdný výsledek).
 */
function agencyWhere(user, extraWhere = {}, { allowOwner = true } = {}) {
  if (allowOwner && isAppOwnerRole(user?.role)) {
    return { ...extraWhere };
  }
  const agencyId = requireAgencyId(user);
  if (!agencyId) return null;
  return { ...extraWhere, agencyId };
}

/**
 * Striktní kontrola, že záznam patří do stejné agentury jako volající uživatel.
 * Při chybějícím `recordAgencyId` nebo `userAgencyId` vždy vrací `false` (fail-closed),
 * s výjimkou App Ownera při `allowOwner: true`.
 */
function assertSameAgency(recordAgencyId, userAgencyId, { allowOwner = false, role = null } = {}) {
  if (allowOwner && isAppOwnerRole(role)) return true;

  const normalizedRecord = requireAgencyId({ agencyId: recordAgencyId });
  const normalizedUser = requireAgencyId({ agencyId: userAgencyId });
  if (!normalizedRecord || !normalizedUser) return false;

  return normalizedRecord === normalizedUser;
}

module.exports = {
  requireAgencyId,
  agencyWhere,
  assertSameAgency
};
