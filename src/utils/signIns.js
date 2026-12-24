// How long somebody stays signed in. Their access token lasts 15 minutes. The
// refresh token beside it lasts 7 days, and is replaced whenever the shop renews
// the sign-in (POST /api/auth/refresh). The database keeps its hash only.
//
// A replaced token still counts for half a minute, as long as the sign-in does.
// Requests that were on their way carry it, and so does a second tab that renews
// at the same moment.

import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { query } from '../db/index.js';

export const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');

/**
 * The sign-in this refresh token belongs to, or null if it has ended. `current`
 * is false when a newer token has taken its place.
 */
export async function findSignIn(token, db = { query }) {
  let payload;
  try { payload = jwt.verify(token, process.env.JWT_REFRESH_SECRET); }
  catch { return null; } // none, not ours, or older than 7 days
  const hash = hashToken(token);
  // Locked, so that two renewals at once take turns.
  const { rows: [stored] } = await db.query(
    `SELECT id, user_id, token_hash FROM refresh_tokens
      WHERE user_id = $1 AND (token_hash = $2 OR token_hash LIKE $3) AND expires_at > NOW()
      FOR UPDATE`,
    [payload.sub, hash, `replaced:${hash}:%`]
  );
  if (!stored) return null;
  const newest = stored.token_hash.split(':').at(-1);
  // Signing out, on this device or from another one, ends the session.
  const { rows: [session] } = await db.query(
    'SELECT id, revoked_at FROM user_sessions WHERE user_id = $1 AND token_hash = $2',
    [payload.sub, newest]
  );
  if (session?.revoked_at) return null;
  return { id: stored.id, user_id: stored.user_id, session_id: session?.id, hash, current: newest === hash };
}

/** Puts a new refresh token in the place of this sign-in's current one. */
export async function replaceToken(client, signIn, token) {
  const hash = hashToken(token);
  await client.query(
    "UPDATE refresh_tokens SET token_hash = $1, expires_at = NOW() + INTERVAL '30 seconds' WHERE id = $2",
    [`replaced:${signIn.hash}:${hash}`, signIn.id]
  );
  await client.query(
    "INSERT INTO refresh_tokens (user_id, token_hash, expires_at) VALUES ($1, $2, NOW() + INTERVAL '7 days')",
    [signIn.user_id, hash]
  );
  await client.query('UPDATE user_sessions SET token_hash = $1, last_seen_at = NOW() WHERE id = $2', [hash, signIn.session_id]);
  await client.query("DELETE FROM refresh_tokens WHERE user_id = $1 AND token_hash LIKE 'replaced:%' AND expires_at < NOW()", [signIn.user_id]);
}
