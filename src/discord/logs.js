const { EmbedBuilder } = require('discord.js');
const config = require('../config');
const { formatDuration } = require('../utils/time');
const chatMessageHistory = require('../utils/chatMessageHistory');
const moderationReasons = require('./moderationReasons');

let clientRef = null;

function setClient(client) {
  clientRef = client;
}

async function sendLog(embed) {
  if (!clientRef || !config.logChannelId) return null;
  try {
    const channel = await clientRef.channels.fetch(config.logChannelId);
    if (!channel) return null;
    return await channel.send({ embeds: [embed] });
  } catch (err) {
    console.error('[LOG_CHANNEL_ERROR]', err.message);
    return null;
  }
}

function baseEmbed(title, color = 0x2b2d31) {
  return new EmbedBuilder().setTitle(title).setColor(color).setTimestamp(new Date());
}

function formatActionTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'غير متاح';
  return new Intl.DateTimeFormat('ar-EG', {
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
    : (mod?.discord_id ? 'بانتظار رد المود في الخاص…' : 'غير متوفر');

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

  const sent = await sendLog(embed);
  if (sent && mod?.discord_id) {
    const request = await moderationReasons.requestReason({
      client: clientRef,
      mod,
      details: { ...details, actionText: details.actionText || (isTimeout ? 'تايم أوت' : 'بان'), durationText: duration, createdAt: actionTime },
      logMessage: { id: sent.id, channelId: sent.channelId }
    });
    if (!request.requested && initialReason === 'بانتظار رد المود في الخاص…') {
      const failedEmbed = EmbedBuilder.from(embed);
      const reasonField = failedEmbed.data.fields.find((field) => field.name === 'السبب');
      if (reasonField) reasonField.value = `تعذر طلب السبب في الخاص: ${request.reason || 'غير معروف'}`;
      await sent.edit({ embeds: [failedEmbed] }).catch(() => null);
    }
  }
  return sent;
}

async function logActivity({ mod, type, content, details = null }) {
  if (!String(type || '').startsWith('moderation_')) return;
  await logModerationAction({ mod, details: details || { type, summary: content, actionText: 'مودريشن' }, content });
}

module.exports = { setClient, sendLog, baseEmbed, logShiftStart, logShiftClosed, logActivity, logModerationAction };
