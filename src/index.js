const { Client, GatewayIntentBits, Partials } = require('discord.js');
const config = require('./config');
const { startWebhookServer } = require('./kick/webhookServer');
const { handleInteraction } = require('./discord/handlers');
const logs = require('./discord/logs');
const presencePanel = require('./discord/presencePanel');
const shiftManager = require('./shiftManager');
const moderationReasons = require('./discord/moderationReasons');
const realtimeModeration = require('./kick/realtimeModeration');

if (!config.discordToken) {
  console.error('DISCORD_TOKEN missing in .env');
  process.exit(1);
}

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.DirectMessages, GatewayIntentBits.MessageContent],
  partials: [Partials.Channel]
});

client.once('ready', () => {
  console.log(`[DISCORD] Logged in as ${client.user.tag}`);
  realtimeModeration.startKickRealtimeMonitor().catch((err) => console.error('[KICK_CHAT_FATAL]', err));

  logs.setClient(client);
  presencePanel.setClient(client);

  const updateMs = Math.max(10, config.presenceUpdateSeconds) * 1000;

  setInterval(() => {
    presencePanel
      .updatePresencePanel()
      .catch((err) => console.error('[PRESENCE_PANEL_ERROR]', err));
  }, updateMs);

  presencePanel
    .updatePresencePanel()
    .catch((err) => console.error('[PRESENCE_PANEL_START_ERROR]', err));

  // Expire stale presence sessions; no periodic points are fabricated.
  setInterval(() => {
    shiftManager.closeInactivePresenceSessions();
  }, 30000);

  console.log(
    `[PRESENCE] Panel update every ${config.presenceUpdateSeconds} seconds.`
  );
});

client.on('messageCreate', (message) => {
  moderationReasons.handleMessage(message).catch((err) => {
    console.error('[MOD_REASON_REPLY_ERROR]', err);
  });
});

client.on('interactionCreate', async (interaction) => {
  try {
    const handledReasonInteraction = await moderationReasons.handleInteraction(interaction);
    if (handledReasonInteraction) return;
    await handleInteraction(interaction);
  } catch (err) {
    console.error('[INTERACTION_ERROR]', err);

    const msg = {
      content: '❌ حصل خطأ غير متوقع.',
      ephemeral: true
    };

    if (interaction.deferred || interaction.replied) {
      await interaction.followUp(msg).catch(() => null);
    } else {
      await interaction.reply(msg).catch(() => null);
    }
  }
});

client.once('ready', () => {
  moderationReasons.cleanupExpired(client).catch((err) => {
    console.error('[MOD_REASON_CLEANUP_START_ERROR]', err);
  });
  setInterval(() => {
    moderationReasons.cleanupExpired(client).catch((err) => {
      console.error('[MOD_REASON_CLEANUP_ERROR]', err);
    });
  }, 60_000);
});

startWebhookServer();
client.login(config.discordToken);
