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

function formatEnglishRelativeTime(dateValue) {
  const elapsedSeconds = Math.max(0, Math.floor((Date.now() - new Date(dateValue).getTime()) / 1000));
  if (elapsedSeconds < 5) return 'just now';

  const formatter = new Intl.RelativeTimeFormat('en', {
    numeric: 'always',
    style: 'long'
  });

  if (elapsedSeconds < 60) return formatter.format(-elapsedSeconds, 'second');
  if (elapsedSeconds < 3600) return formatter.format(-Math.floor(elapsedSeconds / 60), 'minute');
  return formatter.format(-Math.floor(elapsedSeconds / 3600), 'hour');
}

function buildPresenceEmbed() {
  const state = streamState();
  const mods = getMods();

  const liveStatus = state?.is_live
    ? 'مباشر 🟢'
    : 'أوفلاين 🔴';

  const modList = mods.length
    ? mods.map(m => {
        const last = formatEnglishRelativeTime(m.last_activity_at);
        return `• <@${m.discord_id}> — \`${m.kick_username}\` — آخر تفاعل: ${last}`;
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
        value: `**${mods.length}**`,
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
