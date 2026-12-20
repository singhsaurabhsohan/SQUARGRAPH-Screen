export async function hasProfileTables(env) {
  return Boolean(await env.VIEWERS.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'viewer_profiles'").first());
}

export function viewerDeletionStatements(db, userId, withProfiles) {
  const profiles = withProfiles ? ['viewer_votes', 'viewer_vote_limits', 'viewer_profiles'] : [];
  return [
    ...profiles.map(table => db.prepare(`DELETE FROM ${table} WHERE user_id = ?`).bind(userId)),
    db.prepare('DELETE FROM login_codes WHERE email = (SELECT email FROM users WHERE id = ?)').bind(userId),
    db.prepare('DELETE FROM viewer_data WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM users WHERE id = ?').bind(userId),
  ];
}
