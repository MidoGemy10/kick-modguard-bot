const { EmbedBuilder, PermissionFlagsBits } = require('discord.js');
const config = require('../config');
const shiftManager = require('../shiftManager');
const presencePanel = require('./presencePanel');
const { formatDuration } = require('../utils/time');

function isAdmin(interaction) {
  if (!interaction.member) return false;
  if (interaction.member.permissions?.has(PermissionFlagsBits.Administrator)) return true;
  if (config.adminRoleId && interaction.member.roles?.cache?.has(config.adminRoleId)) return true;
  return false;
}

async function requireAdmin(interaction) {
  if (isAdmin(interaction)) return true;
  await interaction.reply({ content: '❌ الأمر ده للإدارة فقط.', ephemeral: true });
  return false;
}

function formatRows(rows, includeRanking = true) {
  if (!rows.length) return ['لا توجد بيانات مسجلة في الفترة دي.'];
  return rows.map((row, index) => {
    const rank = includeRanking ? `**${index + 1}.** ` : '';
    const hours = formatDuration(Number(row.active_minutes || 0));
    const legacy = Number(row.legacy_shift_minutes || 0);
    const legacyLine = legacy > 0 ? `\nالشيفتات القديمة المحفوظة: **${formatDuration(legacy)}**` : '';
    return `${rank}<@${row.discord_id}> — Kick: \`${row.kick_username}\`\n` +
      `النشاط: **${hours}** | النقاط: **${row.points || 0}** | الرسائل: **${row.messages_count || 0}**\n` +
      `إجراءات المودريشن: **${row.moderation_count || 0}** (بان: ${row.ban_count || 0}، تايم أوت: ${row.timeout_count || 0})${legacyLine}`;
  });
}

function makeReportEmbeds(title, rows) {
  const lines = formatRows(rows);
  const pages = [];
  let chunk = '';
  for (const line of lines) {
    const candidate = chunk ? `${chunk}\n\n${line}` : line;
    if (candidate.length > 3800 && chunk) {
      pages.push(chunk);
      chunk = line;
    } else {
      chunk = candidate;
    }
  }
  if (chunk) pages.push(chunk);
  return pages.map((description, index) => new EmbedBuilder()
    .setTitle(pages.length > 1 ? `${title} (${index + 1}/${pages.length})` : title)
    .setColor(0x3b82f6)
    .setDescription(description)
    .setFooter({ text: `الترتيب حسب النقاط ثم وقت النشاط | المنطقة الزمنية: ${config.reportTimeZone}` })
    .setTimestamp());
}

async function sendPagedReports(interaction, embeds, ephemeral = false) {
  await interaction.reply({ embeds: embeds.slice(0, 10), ephemeral });
  for (let index = 10; index < embeds.length; index += 10) {
    await interaction.followUp({ embeds: embeds.slice(index, index + 10), ephemeral });
  }
}

async function handleInteraction(interaction) {
  if (!interaction.isChatInputCommand()) return;
  const name = interaction.commandName;

  if (name === 'اضافة-مود') {
    if (!(await requireAdmin(interaction))) return;
    const user = interaction.options.getUser('عضو', true);
    const kickUsername = interaction.options.getString('يوزر_كيك', true).replace(/^@/, '').trim();
    const existing = shiftManager.getModByDiscord(user.id);
    if (existing?.active) {
      return interaction.reply({ content: `❌ <@${user.id}> موجود بالفعل في النظام.`, ephemeral: true });
    }
    const mod = shiftManager.addMod({ discordId: user.id, kickUsername });
    return interaction.reply({
      content: `✅ تم إضافة <@${user.id}> وربطه بحساب Kick: **${mod.kick_username}**. يبدأ احتساب نشاطه تلقائيًا عند أول تفاعل مؤهل أثناء اللايف.`,
      ephemeral: true
    });
  }

  if (name === 'حذف-مود') {
    if (!(await requireAdmin(interaction))) return;
    const user = interaction.options.getUser('عضو', true);
    const existing = shiftManager.getModByDiscord(user.id);
    if (!existing?.active) {
      return interaction.reply({ content: `❌ <@${user.id}> غير موجود في النظام.`, ephemeral: true });
    }
    shiftManager.removeMod(user.id);
    return interaction.reply({ content: `✅ تم تعطيل <@${user.id}> وإغلاق جلسة نشاطه المفتوحة.`, ephemeral: true });
  }

  if (name === 'حالتي') {
    const status = shiftManager.getModStatus(interaction.user.id);
    if (!status) return interaction.reply({ content: '❌ أنت مش متضاف كمود في النظام.', ephemeral: true });
    const lastActivity = status.mod.last_activity_at
      ? `<t:${Math.floor(new Date(status.mod.last_activity_at).getTime() / 1000)}:R>`
      : 'لم يحدث تفاعل بعد';
    const embed = new EmbedBuilder()
      .setTitle('📌 إحصائيات المود')
      .setColor(status.isPresent ? 0x22c55e : 0xef4444)
      .addFields(
        { name: 'حساب Kick', value: status.mod.kick_username, inline: true },
        { name: 'حالة اللايف', value: status.live ? '🟢 مباشر' : '🔴 أوفلاين', inline: true },
        { name: 'الحضور', value: status.isPresent ? '🟢 نشط حسب آخر تفاعل' : '⚫ غير نشط حاليًا', inline: true },
        { name: 'آخر تفاعل', value: lastActivity, inline: true },
        { name: 'إجمالي النشاط المحسوب', value: formatDuration(Math.floor(status.activeSeconds / 60)), inline: true },
        { name: 'النقاط', value: String(status.points), inline: true },
        { name: 'الرسائل المؤهلة', value: String(status.messagesCount), inline: true },
        { name: 'إجمالي إجراءات المودريشن', value: String(status.moderationCount), inline: true },
        { name: 'بان / تايم أوت', value: `${status.banCount} / ${status.timeoutCount}`, inline: true }
      )
      .setFooter({ text: `النشاط يُحسب بين التفاعلات المؤهلة بفاصل أقصاه ${config.activityGapMaxMinutes} دقائق` })
      .setTimestamp();
    return interaction.reply({ embeds: [embed], ephemeral: true });
  }

  if (name === 'تقرير-المودات') {
    if (!(await requireAdmin(interaction))) return;
    const period = interaction.options.getString('الفترة') || 'today';
    const rows = shiftManager.getReport(period);
    const title = period === 'week' ? 'آخر 7 أيام' : period === 'month' ? 'آخر 30 يوم' : period === 'all' ? 'منذ بداية التسجيل' : 'اليوم';
    return sendPagedReports(interaction, makeReportEmbeds(`📊 تقرير المودات — ${title}`, rows), false);
  }

  if (name === 'تقرير-يومي') {
    if (!(await requireAdmin(interaction))) return;
    const date = interaction.options.getString('التاريخ') || undefined;
    let report;
    try {
      report = shiftManager.getDailyReport(date);
    } catch (error) {
      return interaction.reply({ content: `❌ ${error.message}`, ephemeral: true });
    }
    return sendPagedReports(interaction, makeReportEmbeds(`📅 التقرير اليومي — ${report.date}`, report.rows), false);
  }

  if (name === 'لوحة-المودات') {
    if (!(await requireAdmin(interaction))) return;
    await interaction.deferReply({ ephemeral: true });
    const result = await presencePanel.updatePresencePanel('تحديث يدوي من الإدارة');
    if (!result.ok) return interaction.editReply(`❌ لم يتم تحديث اللوحة: ${result.reason || 'سبب غير معروف'}`);
    const status = result.live ? '🟢 اللايف شغال' : '🔴 اللايف أوفلاين';
    return interaction.editReply(`${result.created ? '✅ تم إرسال لوحة المودات.' : '✅ تم تحديث لوحة المودات.'}\n${status}`);
  }
}

module.exports = { handleInteraction };
