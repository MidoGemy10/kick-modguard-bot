const db = require('../db');

const insertPending = db.prepare(`
  INSERT INTO pending_moderation_reasons
    (moderator_discord_id, target_username, action_text, duration_text, action_time,
     log_channel_id, log_message_id, dm_channel_id, dm_prompt_message_id, reason, status)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
const findPending = db.prepare(`
  SELECT * FROM pending_moderation_reasons
  WHERE dm_prompt_message_id = ? AND status = 'pending'
  LIMIT 1
`);
const completePending = db.prepare(`
  UPDATE pending_moderation_reasons
  SET reason = ?, status = 'answered', answered_at = ?
  WHERE id = ? AND status = 'pending'
`);

function truncate(value, max = 900) {
  const text = String(value || 'غير متوفر');
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

async function requestReason({ client, mod, details, logMessage }) {
  if (!mod?.discord_id || !client) return { requested: false, reason: 'المود غير مربوط بحساب Discord' };
  try {
    const user = await client.users.fetch(String(mod.discord_id));
    const dm = await user.createDM();
    const prompt = await dm.send({
      content: [
        `⏱️ تم تسجيل إجراء **${details.actionText}** بواسطة حساب Kick الخاص بك.`,
        `المستخدم: **${details.targetUsername}**`,
        `المدة: **${details.durationText}**`,
        '',
        '**من فضلك رد على هذه الرسالة بسبب الإجراء.**',
        'اكتب السبب فقط في رد مباشر على هذه الرسالة، وسيتم تحديث اللوج تلقائيًا.'
      ].join('\n')
    });

    insertPending.run(
      String(mod.discord_id), String(details.targetUsername || ''), String(details.actionText || ''),
      String(details.durationText || ''), String(details.createdAt || new Date().toISOString()),
      logMessage?.channelId || null, logMessage?.id || null, dm.id, prompt.id,
      'بانتظار رد المود في الخاص…', 'pending'
    );
    return { requested: true };
  } catch (error) {
    console.warn('[MOD_REASON_DM_ERROR]', error.message);
    return { requested: false, reason: 'تعذر إرسال رسالة خاصة للمود؛ قد تكون الرسائل الخاصة مغلقة' };
  }
}

async function handleMessage(message) {
  if (!message || message.author?.bot || !message.channel?.isDMBased?.()) return false;
  const referencedId = message.reference?.messageId;
  if (!referencedId) return false;
  const pending = findPending.get(String(referencedId));
  if (!pending || String(message.author.id) !== String(pending.moderator_discord_id)) return false;

  const reason = String(message.content || '').trim();
  if (!reason) {
    await message.reply('اكتب السبب كنص في رد مباشر على رسالة طلب السبب.').catch(() => null);
    return true;
  }

  completePending.run(reason, new Date().toISOString(), pending.id);
  try {
    const channel = await message.client.channels.fetch(pending.log_channel_id);
    const logMessage = await channel.messages.fetch(pending.log_message_id);
    const oldEmbed = logMessage.embeds[0];
    if (oldEmbed) {
      const data = oldEmbed.toJSON();
      const reasonField = (data.fields || []).find((field) => field.name === 'السبب');
      if (reasonField) reasonField.value = truncate(reason);
      await logMessage.edit({ embeds: [data] });
    }
  } catch (error) {
    console.error('[MOD_REASON_LOG_UPDATE_ERROR]', error.message);
  }
  await message.reply('✅ تم استلام السبب وتحديث اللوج بنجاح.').catch(() => null);
  return true;
}

module.exports = { requestReason, handleMessage };
