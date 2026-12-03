const db = require('../db');
const config = require('../config');

function normalizeMessage(content = '') {
  // Keep letters, punctuation, symbols, emoji and Kick emote markers.
  // Only normalize whitespace and letter case for duplicate detection.
  return String(content == null ? '' : content)
    .replace(/\s+/gu, ' ')
    .trim()
    .toLowerCase();
}

function isValidActivity(content, modId) {
  const normalized = normalizeMessage(content);

  // Any non-whitespace character is a valid interaction, including a single
  // letter, punctuation mark, symbol, emoji, or emote marker.
  if (!normalized) {
    return { ok: false, reason: 'الرسالة فارغة' };
  }

  const since = new Date(Date.now() - config.duplicateWindowMinutes * 60000).toISOString();
  const recentEvents = db.prepare(`
    SELECT content FROM activity_events
    WHERE mod_id = ?
      AND event_type = 'chat_message'
      AND created_at >= ?
  `).all(modId, since);
  const recentLegacy = db.prepare(`
    SELECT content FROM mod_activity
    WHERE mod_id = ?
      AND type = 'chat_message'
      AND created_at >= ?
  `).all(modId, since);

  const duplicate = [...recentEvents, ...recentLegacy]
    .some((row) => normalizeMessage(row.content || '') === normalized);

  if (duplicate) {
    return { ok: false, reason: 'رسالة مكررة خلال آخر 10 دقائق' };
  }

  return { ok: true, normalized };
}

module.exports = { normalizeMessage, isValidActivity };
