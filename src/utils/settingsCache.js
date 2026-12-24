import { query } from '../db/index.js';
import { logger } from './logger.js';

let cache = null;

/**
 * The store's settings. In a transaction, pass its client. Asking for a second
 * connection there can leave twenty orders placed at once each holding one and
 * waiting for another, with none left to give.
 */
export async function getSettings(client = { query }) {
  if (cache) return cache;
  const { rows } = await client.query('SELECT key, value FROM site_settings');
  cache = Object.fromEntries(rows.map(r => [r.key, r.value]));
  return cache;
}

export function invalidateSettings() {
  cache = null;
}

export function requireFeature(key) {
  return async (req, res, next) => {
    try {
      const s = await getSettings();
      if (s[key] === 'false' || s[key] === false) {
        return res.status(503).json({ error: 'This feature is currently disabled' });
      }
    } catch (err) {
      // Fail open — a broken settings cache shouldn't block requests — but
      // still surface it, since it's a real operational problem either way.
      logger.error('requireFeature settings check failed', { key, err: err.message });
    }
    next();
  };
}
