// Public links have one active identifier; management APIs keep the stable row ID.
export function publicProfileId(profile) {
  return String(profile?.customId || profile?.id || '');
}

export function matchesPublicProfile(profile, identifier) {
  return Boolean(identifier) && publicProfileId(profile) === identifier;
}

export function hasProfileIdentifierConflict(profiles) {
  const owners = new Map();
  for (const profile of profiles) {
    for (const identifier of new Set([profile.id, profile.customId].filter(Boolean))) {
      if (owners.has(identifier) && owners.get(identifier) !== profile.id) return true;
      owners.set(identifier, profile.id);
    }
  }
  return false;
}

export async function clearProfileIdentifierCaches(storage, ...profiles) {
  const identifiers = new Set(profiles.flatMap(profile => [profile?.id, profile?.customId]).filter(Boolean));
  await Promise.all([...identifiers].map(identifier => storage.delete(`node_cache_profile_${identifier}`)));
}
