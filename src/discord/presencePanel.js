const { EmbedBuilder } = require('discord.js');
const config = require('../config');
const db = require('../db');

let clientRef = null;

function setClient(client) {
  clientRef = client;
}

function streamState() {
  return db.prepare('SELECT * FROM stream_state WHERE id = 1').get();
}

function getMods() {
  const state = streamState();

  if (!state?.is_live) {
    return [];
  }

  const mods = db.prepare(`
    SELECT
      discord_id,
      kick_username,
      last_activity_at
    FROM mods
    WHERE active = 1
  `).all();

  const now = Date.now();

  return mods
    .filter(mod => {
      if (!mod.last_activity_at) return false;
      const elapsed = now - new Date(mod.last_activity_at).getTime();
      return Number.isFinite(elapsed) && elapsed <= config.presenceActiveMinutes * 60000;
    })
    .sort((a, b) => new Date(b.last_activity_at) - new Date(a.last_activity_at));
}

function formatArabicRelativeTime(timestamp) {
  const elapsedSeconds = Math.max(0, Math.floor((Date.now() - new Date(timestamp).getTime()) / 1000));

  if (elapsedSeconds < 5) return 'منذ لحظات';

  const units = [
    { limit: 60, size: 1, singular: 'ثانية', dual: 'ثانيتين', plural: 'ثوانٍ', many: 'ثانية' },
    { limit: 3600, size: 60, singular: 'دقيقة', dual: 'دقيقتين', plural: 'دقائق', many: 'دقيقة' },
    { limit: 86400, size: 3600, singular: 'ساعة', dual: 'ساعتين', plural: 'ساعات', many: 'ساعة' },
    { limit: Infinity, size: 86400, singular: 'يوم', dual: 'يومين', plural: 'أيام', many: 'يومًا' }
  ];

  const unit = units.find(item => elapsedSeconds < item.limit) || units[units.length - 1];
  const amount = Math.max(1, Math.floor(elapsedSeconds / unit.size));

  if (amount === 1) return `منذ ${unit.singular}`;
  if (amount === 2) return `منذ ${unit.dual}`;
  if (amount >= 3 && amount <= 10) return `منذ ${amount} ${unit.plural}`;
  return `منذ ${amount} ${unit.many}`;
}

function buildPresenceEmbed() {
  const state = streamState();
  const mods = getMods();

  const liveStatus = state?.is_live
    ? 'مباشر 🟢'
    : 'أوفلاين 🔴';

  const modList = mods.length
    ? mods.map(m => {
        return `• <@${m.discord_id}> — \`${m.kick_username}\` — آخر تفاعل ${formatArabicRelativeTime(m.last_activity_at)}`;
      }).join('\n')
    : 'لا يوجد مودات متصلة';

  return new EmbedBuilder()
    .setTitle('لوحة وجود مودات Kick')
    .setColor(state?.is_live ? 0x22c55e : 0xef4444)
    .addFields(
      {
        name: 'حالة اللايف 🟢',
        value: liveStatus,
        inline: false
      },
      {
        name: 'المودات المتصلة 👥',
        value: `**${mods.length}**\n\n______________\n${modsList}`,
        inline: false
      },
      {
        name: '━━━━━━━━━━━━',
        value: mods.length
          ? modList.slice(0, 1024)
          : 'لا يوجد مودات متصلة',
        inline: false
      }
    )
    .setTimestamp();
}

async function getPanelChannel() {
  if (!clientRef || !config.presenceChannelId) return null;

  const channel = await clientRef.channels
    .fetch(config.presenceChannelId)
    .catch(() => null);

  if (!channel || !channel.isTextBased?.()) return null;

  return channel;
}

async function savePanelMessage(message) {
  db.prepare(`
    UPDATE stream_state
    SET panel_message_id = ?, panel_channel_id = ?
    WHERE id = 1
  `).run(message.id, message.channel.id);
}

async function updatePresencePanel() {
  const channel = await getPanelChannel();

  if (!channel) {
    return {
      ok: false,
      reason: 'presence channel not found'
    };
  }

  const state = streamState();
  const embed = buildPresenceEmbed();

  if (state?.panel_message_id) {
    const oldChannel = state.panel_channel_id
      ? await clientRef.channels
          .fetch(state.panel_channel_id)
          .catch(() => channel)
      : channel;

    const message = await oldChannel.messages
      .fetch(state.panel_message_id)
      .catch(() => null);

    if (message) {
      await message.edit({
        embeds: [embed]
      });

      return {
        ok: true,
        edited: true,
        live: Boolean(state?.is_live)
      };
    }
  }

  const message = await channel.send({
    embeds: [embed]
  });

  await savePanelMessage(message);

  return {
    ok: true,
    created: true,
    live: Boolean(state?.is_live)
  };
}

async function handleStreamStatusChanged() {
  return updatePresencePanel();
}

module.exports = {
  setClient,
  updatePresencePanel,
  handleStreamStatusChanged,
  buildPresenceEmbed
};
