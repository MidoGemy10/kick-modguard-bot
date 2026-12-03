const { EmbedBuilder } = require('discord.js');
const config = require('../config');
const { formatDuration } = require('../utils/time');
const chatMessageHistory = require('../utils/chatMessageHistory');
const moderationReasons = require('./moderationReasons');

let clientRef = null;

function setClient(client) {
  clientRef = client;
}

async function sendLog(embed, { required = false } = {}) {
  const fail = (message, cause = null) => {
    const error = cause instanceof Error ? cause : new Error(message);
    if (cause && error.message !== message) error.message = `${message}: ${error.message}`;
    console.error('[LOG_CHANNEL_ERROR]', error.message);
    if (required) throw error;
    return null;
  };

  if (!clientRef) return fail('Discord client is not initialized');
  if (typeof clientRef.isReady === 'function' && !clientRef.isReady()) {
    return fail('Discord client is not ready yet');
  }
  if (!config.logChannelId) return fail('LOG_CHANNEL_ID is missing');

  try {
    const channel = await clientRef.channels.fetch(config.logChannelId);
    if (!channel) return fail(`Log channel ${config.logChannelId} was not found`);
    if (typeof channel.isTextBased === 'function' && !channel.isTextBased()) {
      return fail(`Log channel ${config.logChannelId} is not a text channel`);
    }
    if (typeof channel.send !== 'function') {
      return fail(`Bot cannot send messages to log channel ${config.logChannelId}`);
    }
    return await channel.send({ embeds: [embed] });
  } catch (err) {
    return fail(`Failed to send log to channel ${config.logChannelId}`, err);
  }
}

function baseEmbed(title, color = 0x2b2d31) {
  return new EmbedBuilder().setTitle(title).setColor(color).setTimestamp(new Date());
}

function formatActionTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'غير متاح';
  return new Intl.DateTimeFormat('en-US', {
    timeZone: config.reportTimeZone || 'Africa/Cairo',
    year: 'numeric', month: 'long', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true
  }).format(date);
}

function safeValue(value, fallback = 'غير معروف', max = 900) {
  const text = value === undefined || value === null || value === '' ? fallback : String(value);
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

async function logShiftStart({ mod, shift }) {
  await sendLog(baseEmbed('🟢 تم فتح شيفت مود', 0x22c55e)
    .addFields(
      { name: 'المود', value: `<@${mod.discord_id}>`, inline: true },
      { name: 'Kick', value: mod.kick_username, inline: true },
      { name: 'بداية الشيفت', value: `<t:${Math.floor(new Date(shift.started_at).getTime() / 1000)}:f>`, inline: false }
    ));
}

async function logShiftClosed({ mod, shift, reason }) {
  const total = shift.total_minutes || 0;
  const idle = shift.idle_minutes || 0;
  const active = shift.active_minutes || Math.max(0, total - idle);
  await sendLog(baseEmbed('⛔ تم قفل شيفت مود', 0xef4444)
    .addFields(
      { name: 'المود', value: `<@${mod.discord_id}>`, inline: true },
      { name: 'Kick', value: mod.kick_username, inline: true },
      { name: 'السبب', value: reason || shift.close_reason || 'غير محدد', inline: false },
      { name: 'الإجمالي', value: formatDuration(total), inline: true },
      { name: 'النشط', value: formatDuration(active), inline: true },
      { name: 'الخامل', value: formatDuration(idle), inline: true }
    ));
}

async function logModerationAction({ mod = null, details = {}, content = null, resultReason = null }) {
  const isTimeout = details.kind === 'timeout' || details.type === 'moderation_timeout';
  const title = isTimeout ? '⏱️ تايم أوت من مود Kick' : '🔨 بان من مود Kick';
  const color = isTimeout ? 0xf59e0b : 0xef4444;
  const moderatorDiscord = mod?.discord_id ? `<@${mod.discord_id}>` : 'غير مربوط بديسكورد';
  const moderatorKick = safeValue(details.moderatorUsername || mod?.kick_username);
  const target = safeValue(details.targetUsername);
  const duration = isTimeout ? safeValue(details.durationText, 'غير متاحة') : 'دائم';
  const actionTime = details.createdAt || new Date().toISOString();
  const lastMessage = details.lastMessage
    ? safeValue(details.lastMessage, 'لا توجد رسالة سابقة')
    : 'لا توجد رسالة محفوظة قبل الإجراء';
  const initialReason = details.reason && details.reason !== 'غير مذكور'
    ? safeValue(details.reason)
    : (mod?.discord_id ? 'بانتظار تسجيل السبب من المود…' : 'غير متوفر');

  const embed = baseEmbed(title, color).addFields(
    { name: 'مود Discord', value: moderatorDiscord, inline: true },
    { name: 'مود Kick', value: moderatorKick, inline: true },
    { name: 'الإجراء', value: details.actionText || (isTimeout ? 'تايم أوت' : 'بان'), inline: true },
    { name: 'على المستخدم', value: target, inline: true },
    { name: 'المدة', value: duration, inline: true },
    { name: 'وقت الإجراء', value: formatActionTime(actionTime), inline: false },
    { name: 'آخر رسالة كتبها المستخدم', value: lastMessage, inline: false },
    { name: 'السبب', value: initialReason, inline: false }
  );

  if (resultReason && !mod?.discord_id) {
    const reasonField = embed.data.fields.find((field) => field.name === 'السبب');
    if (reasonField && initialReason === 'غير متوفر') reasonField.value = safeValue(resultReason);
  }

  // A moderation webhook must not be acknowledged to Kick unless Discord accepted the log.
  const sent = await sendLog(embed, { required: true });
  if (!sent?.id) throw new Error('Discord did not return a message ID for the moderation log');
  console.log(`[MODERATION_LOG_SENT] action=${details.kind || details.type || 'unknown'} target=${target} message=${sent.id}`);
  if (mod?.discord_id) {
    const request = await moderationReasons.requestReason({
      client: clientRef,
      mod,
      details: { ...details, actionText: details.actionText || (isTimeout ? 'تايم أوت' : 'بان'), durationText: duration, createdAt: actionTime },
      logMessage: { id: sent.id, channelId: sent.channelId }
    });
    if (!request.requested && initialReason === 'بانتظار تسجيل السبب من المود…') {
      const failedEmbed = EmbedBuilder.from(embed);
      const reasonField = failedEmbed.data.fields.find((field) => field.name === 'السبب');
      if (reasonField) reasonField.value = `تعذر إرسال طلب السبب أو إنشاء القناة البديلة: ${request.reason || 'غير معروف'}`;
      await sent.edit({ embeds: [failedEmbed] }).catch((error) => {
        console.error('[MOD_REASON_LOG_EDIT_ERROR]', error.message);
        return null;
      });
    }
  }
  return sent;
}

async function logSanctionRemoval({ sanction, event }) {
  const isTimeout = sanction.sanction_type === 'timeout';
  const embed = baseEmbed(isTimeout ? '♻️ تمت إزالة Timeout قبل انتهائه' : '♻️ تم فك Ban', 0x22c55e)
    .addFields(
      { name: 'منفذ الإزالة', value: safeValue(event.actorUsername), inline: true },
      { name: 'المستخدم', value: safeValue(sanction.target_username), inline: true },
      { name: 'العقوبة السابقة', value: isTimeout ? 'Timeout' : 'Ban', inline: true },
      { name: 'وقت الإزالة', value: formatActionTime(event.createdAt), inline: false },
      { name: 'وقت انتهاء العقوبة الأصلي', value: sanction.expires_at ? formatActionTime(sanction.expires_at) : 'دائمة', inline: false }
    );
  return sendLog(embed, { required: true });
}

async function logActivity({ mod, type, content, details = null }) {
  if (!String(type || '').startsWith('moderation_')) return;
  await logModerationAction({ mod, details: details || { type, summary: content, actionText: 'مودريشن' }, content });
}

module.exports = { setClient, sendLog, baseEmbed, logShiftStart, logShiftClosed, logActivity, logModerationAction, logSanctionRemoval };
