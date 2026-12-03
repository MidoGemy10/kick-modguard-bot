const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  ModalBuilder,
  PermissionFlagsBits,
  TextInputBuilder,
  TextInputStyle
} = require('discord.js');
const db = require('../db');
const config = require('../config');

const insertPending = db.prepare(`
  INSERT INTO pending_moderation_reasons
    (moderator_discord_id, target_username, action_text, duration_text, action_time,
     log_channel_id, log_message_id, dm_channel_id, dm_prompt_message_id, reason, status,
     request_mode, private_channel_id, private_message_id, expires_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
const findPending = db.prepare(`
  SELECT * FROM pending_moderation_reasons
  WHERE dm_prompt_message_id = ? AND status = 'pending'
  LIMIT 1
`);
const findPendingById = db.prepare(`
  SELECT * FROM pending_moderation_reasons
  WHERE id = ? AND status = 'pending'
  LIMIT 1
`);
const saveDestination = db.prepare(`
  UPDATE pending_moderation_reasons
  SET request_mode = ?, dm_channel_id = ?, dm_prompt_message_id = ?,
      private_channel_id = ?, private_message_id = ?, expires_at = ?
  WHERE id = ? AND status = 'pending'
`);
const completePending = db.prepare(`
  UPDATE pending_moderation_reasons
  SET reason = ?, status = 'answered', answered_at = ?
  WHERE id = ? AND status = 'pending'
`);
const expiredPending = db.prepare(`
  SELECT * FROM pending_moderation_reasons
  WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at <= ?
`);
const markExpired = db.prepare(`
  UPDATE pending_moderation_reasons
  SET status = 'expired', reason = ?, answered_at = ?
  WHERE id = ? AND status = 'pending'
`);

function truncate(value, max = 900) {
  const text = String(value ?? 'غير متوفر').trim();
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

function reasonRequestContent(details) {
  return [
    `[⏱️](https://discord.com/assets/0936447be3e254dd.svg) تم تسجيل إجراء **${truncate(details.actionText, 80)}** بواسطة حساب Kick الخاص بك.`,
    `المستخدم: **${truncate(details.targetUsername, 100)}**`,
    `المدة: **${truncate(details.durationText, 100)}**`,
    '',
    '**من فضلك أدخل سبب الإجراء.**',
    'اضغط على الزر بالأسفل واكتب السبب فقط في النموذج الذي سيظهر لك.'
  ].join('\n');
}

function reasonButton(pendingId) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`modreason:open:${pendingId}`)
      .setLabel('تسجيل سبب الإجراء')
      .setEmoji('📝')
      .setStyle(ButtonStyle.Primary)
  );
}

async function getGuildAndMember(client, discordId) {
  if (!config.guildId) throw new Error('GUILD_ID غير مضبوط؛ لا يمكن إنشاء قناة خاصة بديلة');
  const guild = await client.guilds.fetch(config.guildId);
  const member = await guild.members.fetch(String(discordId));
  return { guild, member };
}

async function createPrivateReasonChannel({ client, mod, pendingId, details, content }) {
  const { guild, member } = await getGuildAndMember(client, mod.discord_id);
  const me = await guild.members.fetchMe();
  if (!me.permissions.has(PermissionFlagsBits.ManageChannels)) {
    throw new Error('البوت لا يملك صلاحية Manage Channels لإنشاء القناة الخاصة');
  }

  const permissionOverwrites = [
    { id: guild.roles.everyone.id, deny: [PermissionFlagsBits.ViewChannel] },
    {
      id: member.id,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory
      ]
    },
    {
      id: client.user.id,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.ManageChannels
      ]
    }
  ];

  const channel = await guild.channels.create({
    name: `سبب-اجراء-${pendingId}`,
    type: ChannelType.GuildText,
    ...(config.moderationReasonCategoryId ? { parent: config.moderationReasonCategoryId } : {}),
    permissionOverwrites,
    reason: `Temporary private moderation-reason channel for pending request ${pendingId}`
  });

  try {
    const message = await channel.send({
      content: `<@${mod.discord_id}>\n${content}`,
      components: [reasonButton(pendingId)],
      allowedMentions: { users: [String(mod.discord_id)] }
    });
    return { channel, message };
  } catch (error) {
    await channel.delete('Could not send moderation-reason request').catch(() => null);
    throw error;
  }
}

function createPendingRequest({ mod, details, logMessage }) {
  const timeoutMinutes = config.moderationReasonChannelTimeoutMinutes;
  const expiresAt = new Date(Date.now() + timeoutMinutes * 60_000).toISOString();
  const result = insertPending.run(
    String(mod.discord_id), String(details.targetUsername || ''), String(details.actionText || ''),
    String(details.durationText || ''), String(details.createdAt || new Date().toISOString()),
    logMessage?.channelId || null, logMessage?.id || null, null, null,
    'بانتظار تسجيل السبب من المود…', 'pending', null, null, null, expiresAt
  );
  return { id: Number(result.lastInsertRowid), expiresAt };
}

async function requestReason({ client, mod, details, logMessage }) {
  if (!mod?.discord_id || !client) {
    return { requested: false, reason: 'المود غير مربوط بحساب Discord' };
  }

  const pending = createPendingRequest({ mod, details, logMessage });
  const content = reasonRequestContent(details);
  const components = [reasonButton(pending.id)];

  // Prefer DM. The button opens a modal, so the moderator never has to reply to the DM.
  try {
    const user = await client.users.fetch(String(mod.discord_id));
    const dm = await user.createDM();
    const message = await dm.send({ content, components, allowedMentions: { parse: [] } });
    saveDestination.run('dm', dm.id, message.id, null, null, pending.expiresAt, pending.id);
    console.log(`[MOD_REASON_REQUEST_SENT] mode=dm pending=${pending.id} moderator=${mod.discord_id}`);
    return { requested: true, mode: 'dm', pendingId: pending.id };
  } catch (dmError) {
    console.warn('[MOD_REASON_DM_UNAVAILABLE]', {
      pendingId: pending.id,
      moderator: mod.discord_id,
      message: dmError.message
    });
  }

  // DM is closed or unavailable: create a private, temporary server channel for that moderator.
  try {
    const { channel, message } = await createPrivateReasonChannel({
      client, mod, pendingId: pending.id, details, content
    });
    saveDestination.run('private_channel', null, null, channel.id, message.id, pending.expiresAt, pending.id);
    console.log(`[MOD_REASON_REQUEST_SENT] mode=private_channel pending=${pending.id} channel=${channel.id} moderator=${mod.discord_id}`);
    return { requested: true, mode: 'private_channel', pendingId: pending.id, channelId: channel.id };
  } catch (channelError) {
    console.error('[MOD_REASON_PRIVATE_CHANNEL_ERROR]', {
      pendingId: pending.id,
      moderator: mod.discord_id,
      message: channelError.message
    });
    markExpired.run('تعذر إرسال طلب السبب في الخاص وإنشاء قناة بديلة.', new Date().toISOString(), pending.id);
    return {
      requested: false,
      reason: `تعذر إرسال الخاص وإنشاء القناة البديلة: ${channelError.message}`
    };
  }
}

async function updateModerationLog(client, pending, reason) {
  if (!pending.log_channel_id || !pending.log_message_id) {
    throw new Error('بيانات رسالة اللوج غير محفوظة في الطلب');
  }
  const channel = await client.channels.fetch(pending.log_channel_id);
  if (!channel?.messages?.fetch) throw new Error('قناة اللوج غير متاحة');
  const logMessage = await channel.messages.fetch(pending.log_message_id);
  const oldEmbed = logMessage.embeds[0];
  if (!oldEmbed) throw new Error('رسالة اللوج لا تحتوي على Embed');
  const data = oldEmbed.toJSON();
  const reasonField = (data.fields || []).find((field) => field.name === 'السبب');
  if (!reasonField) throw new Error('لم يتم العثور على خانة السبب في اللوج');
  reasonField.value = truncate(reason);
  await logMessage.edit({ embeds: [data] });
}

async function deletePrivateChannel(client, channelId, reason) {
  if (!channelId) return;
  try {
    const channel = await client.channels.fetch(channelId);
    if (channel?.deletable) await channel.delete(reason);
  } catch (error) {
    if (error.code !== 10003) console.warn('[MOD_REASON_CHANNEL_DELETE_ERROR]', error.message);
  }
}

async function submitReason({ interaction, pending, reason }) {
  const normalizedReason = truncate(reason);
  const result = completePending.run(normalizedReason, new Date().toISOString(), pending.id);
  if (!result.changes) {
    await interaction.reply({ content: 'انتهى طلب السبب أو تم تسجيله بالفعل.', ephemeral: true });
    return true;
  }

  let logUpdated = false;
  try {
    await updateModerationLog(interaction.client, pending, normalizedReason);
    logUpdated = true;
  } catch (error) {
    console.error('[MOD_REASON_LOG_UPDATE_ERROR]', {
      pendingId: pending.id,
      message: error.message
    });
  }

  await interaction.reply({
    content: logUpdated
      ? '✅ تم حفظ السبب وتحديث لوج الإجراء بنجاح.'
      : '✅ تم حفظ السبب، لكن تعذر تحديث رسالة اللوج تلقائيًا. راجع سجلات Northflank.',
    ephemeral: true
  });

  if (pending.private_channel_id) {
    await deletePrivateChannel(interaction.client, pending.private_channel_id, 'Moderation reason submitted');
  }
  console.log(`[MOD_REASON_SUBMITTED] pending=${pending.id} moderator=${interaction.user.id} logUpdated=${logUpdated}`);
  return true;
}

async function handleInteraction(interaction) {
  const isButton = interaction.isButton?.() && interaction.customId.startsWith('modreason:open:');
  const isModal = interaction.isModalSubmit?.() && interaction.customId.startsWith('modreason:submit:');
  if (!isButton && !isModal) return false;

  const [prefix, action, idText] = interaction.customId.split(':');
  const pendingId = Number(idText);
  if (!Number.isSafeInteger(pendingId) || pendingId <= 0) {
    await interaction.reply({ content: '❌ طلب السبب غير صالح.', ephemeral: true });
    return true;
  }
  const pending = findPendingById.get(pendingId);
  if (!pending || String(interaction.user.id) !== String(pending.moderator_discord_id)) {
    await interaction.reply({ content: '❌ الطلب غير متاح أو لا يخص حسابك.', ephemeral: true });
    return true;
  }
  if (pending.expires_at && new Date(pending.expires_at).getTime() <= Date.now()) {
    await interaction.reply({ content: 'انتهت مهلة تسجيل سبب الإجراء.', ephemeral: true });
    return true;
  }

  if (isButton && action === 'open') {
    const modal = new ModalBuilder()
      .setCustomId(`modreason:submit:${pendingId}`)
      .setTitle('تسجيل سبب الإجراء');
    const reasonInput = new TextInputBuilder()
      .setCustomId('reason')
      .setLabel('اكتب سبب التايم أوت أو البان')
      .setStyle(TextInputStyle.Paragraph)
      .setPlaceholder('اكتب السبب هنا...')
      .setMinLength(1)
      .setMaxLength(900)
      .setRequired(true);
    modal.addComponents(new ActionRowBuilder().addComponents(reasonInput));
    await interaction.showModal(modal);
    return true;
  }

  if (isModal && action === 'submit') {
    const reason = interaction.fields.getTextInputValue('reason').trim();
    if (!reason) {
      await interaction.reply({ content: 'اكتب سببًا قبل الإرسال.', ephemeral: true });
      return true;
    }
    await submitReason({ interaction, pending, reason });
    return true;
  }

  return false;
}

// Backward compatibility: finish reason requests created by older versions that used message replies.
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
  const result = completePending.run(truncate(reason), new Date().toISOString(), pending.id);
  if (!result.changes) return true;
  try {
    await updateModerationLog(message.client, pending, reason);
  } catch (error) {
    console.error('[MOD_REASON_LOG_UPDATE_ERROR]', error.message);
  }
  await message.reply('✅ تم استلام السبب وتحديث اللوج.').catch(() => null);
  return true;
}

async function cleanupExpired(client) {
  const rows = expiredPending.all(new Date().toISOString());
  for (const pending of rows) {
    const message = 'لم يتم تسجيل سبب الإجراء خلال المهلة المحددة.';
    markExpired.run(message, new Date().toISOString(), pending.id);
    try {
      await updateModerationLog(client, pending, message);
    } catch (error) {
      console.warn('[MOD_REASON_EXPIRE_LOG_UPDATE_ERROR]', {
        pendingId: pending.id,
        message: error.message
      });
    }
    await deletePrivateChannel(client, pending.private_channel_id, 'Moderation reason request expired');
    console.log(`[MOD_REASON_EXPIRED] pending=${pending.id}`);
  }
  return rows.length;
}

module.exports = { requestReason, handleMessage, handleInteraction, cleanupExpired };
