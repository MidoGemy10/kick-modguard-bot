require('dotenv').config();

function bool(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback;
  return String(value).toLowerCase() === 'true';
}

function int(value, fallback) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
}

module.exports = {
  discordToken: process.env.DISCORD_TOKEN,
  clientId: process.env.DISCORD_CLIENT_ID,
  guildId: process.env.GUILD_ID,
  logChannelId: process.env.LOG_CHANNEL_ID,
  adminRoleId: process.env.ADMIN_ROLE_ID || null,
  moderationReasonCategoryId: process.env.MODERATION_REASON_CHANNEL_CATEGORY_ID || null,
  moderationReasonChannelTimeoutMinutes: Math.max(5, Math.min(1440, int(process.env.MODERATION_REASON_CHANNEL_TIMEOUT_MINUTES, 30))),

  port: int(process.env.PORT, 3000),
  publicUrl: process.env.PUBLIC_URL,
  databasePath: process.env.DATABASE_PATH || 'modguard.sqlite',

  kickBroadcasterUserId: process.env.KICK_BROADCASTER_USER_ID,
  kickChannelSlug: process.env.KICK_CHANNEL_SLUG || '',
  kickChatroomId: process.env.KICK_CHATROOM_ID || '',
  kickChannelId: process.env.KICK_CHANNEL_ID || '',
  kickAccessToken: process.env.KICK_APP_ACCESS_TOKEN,
  kickVerifySignature: bool(process.env.KICK_VERIFY_SIGNATURE, true),

  // قناة لوحة وجود المودات. لو مش موجودة، البوت يستخدم LOG_CHANNEL_ID.
  presenceChannelId: process.env.PRESENCE_CHANNEL_ID || process.env.LOG_CHANNEL_ID,
  presenceActiveMinutes: Math.min(30, Math.max(1, int(process.env.PRESENCE_ACTIVE_MINUTES || process.env.INACTIVITY_MINUTES, 30))),
  activityGapMaxMinutes: 5,
  reportTimeZone: process.env.REPORT_TIMEZONE || 'Africa/Cairo',
  presenceUpdateSeconds: Math.max(10, int(process.env.PRESENCE_UPDATE_SECONDS, 10)),

  duplicateWindowMinutes: 10,
  countOnlyWhenLive: bool(process.env.COUNT_ONLY_WHEN_LIVE, false),
  closeShiftWhenStreamEnds: bool(process.env.CLOSE_SHIFT_WHEN_STREAM_ENDS, true)
};
