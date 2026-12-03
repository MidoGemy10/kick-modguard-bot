function first(...values) {
  return values.find((value) => value !== undefined && value !== null && value !== '');
}

function validIso(value, fallback = new Date()) {
  if (!value) return fallback.toISOString();
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? fallback.toISOString() : date.toISOString();
}

function formatExactDuration(milliseconds) {
  let seconds = Math.max(0, Math.floor(milliseconds / 1000));
  const days = Math.floor(seconds / 86400); seconds %= 86400;
  const hours = Math.floor(seconds / 3600); seconds %= 3600;
  const minutes = Math.floor(seconds / 60); seconds %= 60;
  const parts = [];
  if (days) parts.push(`${days} يوم`);
  if (hours) parts.push(`${hours} ساعة`);
  if (minutes) parts.push(`${minutes} دقيقة`);
  if (seconds || parts.length === 0) parts.push(`${seconds} ثانية`);
  return parts.join(' و ');
}

function parseModerationAction(payload = {}) {
  const metadata = payload.metadata || {};
  const moderator = payload.moderator || {};
  const target = payload.banned_user || {};
  const createdAt = validIso(first(metadata.created_at, payload.created_at));
  const expiresAtRaw = first(metadata.expires_at, payload.expires_at);
  const expiresDate = expiresAtRaw ? new Date(expiresAtRaw) : null;
  const expiresAt = expiresDate && !Number.isNaN(expiresDate.getTime()) ? expiresDate.toISOString() : null;
  const createdMs = new Date(createdAt).getTime();
  const expiresMs = expiresAt ? new Date(expiresAt).getTime() : null;
  const isTimeout = expiresAtRaw !== undefined && expiresAtRaw !== null && expiresAtRaw !== '';
  const durationText = isTimeout
    ? (expiresMs !== null && expiresMs > createdMs ? formatExactDuration(expiresMs - createdMs) : 'غير متاحة من بيانات Kick')
    : 'دائم';

  const targetUsername = String(first(target.username, payload.target_username, 'غير معروف'));
  const moderatorUsername = first(moderator.username, payload.moderator_username);
  const reason = String(first(metadata.reason, payload.reason, 'غير مذكور'));
  const actionText = isTimeout ? 'تايم أوت' : 'بان';

  return {
    kind: isTimeout ? 'timeout' : 'ban',
    type: isTimeout ? 'moderation_timeout' : 'moderation_ban',
    actionText,
    summary: `${actionText}: ${targetUsername}`,
    moderatorUserId: first(moderator.user_id, moderator.id, payload.moderator_user_id)
      ? String(first(moderator.user_id, moderator.id, payload.moderator_user_id)) : null,
    moderatorUsername: moderatorUsername ? String(moderatorUsername) : null,
    targetUserId: first(target.user_id, target.id, payload.target_user_id)
      ? String(first(target.user_id, target.id, payload.target_user_id)) : null,
    targetUsername,
    reason,
    durationText,
    expiresAt,
    createdAt,
    rawEvent: 'moderation.banned'
  };
}

module.exports = { parseModerationAction, formatExactDuration };
