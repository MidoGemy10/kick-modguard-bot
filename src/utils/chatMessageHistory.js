const db = require('../db');

const MAX_MESSAGES_PER_USER = 20;
const insertMessage = db.prepare(`
  INSERT INTO kick_recent_messages (kick_user_id, kick_username, content, created_at)
  VALUES (?, ?, ?, ?)
`);
const pruneMessages = db.prepare(`
  DELETE FROM kick_recent_messages
  WHERE kick_user_id = ?
    AND id NOT IN (
      SELECT id FROM kick_recent_messages
      WHERE kick_user_id = ?
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    )
`);

function storeChatMessage({ kickUserId, kickUsername, content, createdAt }) {
  if (kickUserId === undefined || kickUserId === null || content === undefined || content === null) return;
  const parsed = createdAt ? new Date(createdAt) : new Date();
  if (Number.isNaN(parsed.getTime())) return;
  const userId = String(kickUserId);
  const iso = parsed.toISOString();
  db.transaction(() => {
    insertMessage.run(userId, kickUsername ? String(kickUsername) : null, String(content), iso);
    pruneMessages.run(userId, userId, MAX_MESSAGES_PER_USER);
  })();
}

function getLastMessageBefore({ kickUserId, kickUsername, before }) {
  const parsed = before ? new Date(before) : new Date();
  const beforeIso = Number.isNaN(parsed.getTime()) ? new Date().toISOString() : parsed.toISOString();
  if (kickUserId !== undefined && kickUserId !== null) {
    const row = db.prepare(`
      SELECT content, created_at FROM kick_recent_messages
      WHERE kick_user_id = ? AND created_at <= ?
      ORDER BY created_at DESC, id DESC LIMIT 1
    `).get(String(kickUserId), beforeIso);
    if (row) return row;
  }
  if (kickUsername) {
    return db.prepare(`
      SELECT content, created_at FROM kick_recent_messages
      WHERE kick_username = ? COLLATE NOCASE AND created_at <= ?
      ORDER BY created_at DESC, id DESC LIMIT 1
    `).get(String(kickUsername), beforeIso) || null;
  }
  return null;
}

module.exports = { storeChatMessage, getLastMessageBefore };
