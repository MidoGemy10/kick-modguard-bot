require('dotenv').config();
const { REST, Routes, SlashCommandBuilder } = require('discord.js');
const config = require('./config');

const commands = [
  new SlashCommandBuilder()
    .setName('اضافة-مود')
    .setDescription('إضافة مود إلى نظام حضور Kick')
    .addUserOption((option) => option.setName('عضو').setDescription('عضو الديسكورد').setRequired(true))
    .addStringOption((option) => option.setName('يوزر_كيك').setDescription('اسم مستخدم Kick بدون @').setRequired(true)),
  new SlashCommandBuilder()
    .setName('حذف-مود')
    .setDescription('تعطيل مود من نظام حضور Kick')
    .addUserOption((option) => option.setName('عضو').setDescription('عضو الديسكورد').setRequired(true)),
  new SlashCommandBuilder()
    .setName('حالتي')
    .setDescription('عرض إحصائيات نشاطك ونقاطك وإجراءات المودريشن'),
  new SlashCommandBuilder()
    .setName('تقرير-المودات')
    .setDescription('تقرير نشاط ونقاط وترتيب وإجراءات المودات')
    .addStringOption((option) => option
      .setName('الفترة')
      .setDescription('الفترة المطلوبة')
      .setRequired(true)
      .addChoices(
        { name: 'اليوم', value: 'today' },
        { name: 'آخر 7 أيام', value: 'week' },
        { name: 'آخر 30 يوم', value: 'month' },
        { name: 'آخر عدد ساعات (مخصص)', value: 'hours' },
        { name: 'منذ بداية التسجيل', value: 'all' }
      ))
    .addIntegerOption((option) => option
      .setName('عدد_الساعات')
      .setDescription('عدد الساعات السابقة المطلوبة (من 1 إلى 8760)')
      .setMinValue(1)
      .setMaxValue(8760)
      .setRequired(false)),
  new SlashCommandBuilder()
    .setName('تقرير-يومي')
    .setDescription('تقرير يوم محدد حسب المنطقة الزمنية المضبوطة')
    .addStringOption((option) => option.setName('التاريخ').setDescription('التاريخ بصيغة YYYY-MM-DD').setRequired(false)),
  new SlashCommandBuilder()
    .setName('سجل-يوم')
    .setDescription('عرض سجل أحداث المودات في يوم محدد')
    .addStringOption((option) => option
      .setName('التاريخ')
      .setDescription('التاريخ بصيغة YYYY-MM-DD')
      .setRequired(true)),
  new SlashCommandBuilder()
    .setName('لوحة-المودات')
    .setDescription('إرسال أو تحديث لوحة حضور المودات')
].map((command) => command.toJSON());

async function main() {
  if (!config.discordToken || !config.clientId) {
    throw new Error('DISCORD_TOKEN و DISCORD_CLIENT_ID مطلوبان لنشر الأوامر.');
  }
  const rest = new REST({ version: '10' }).setToken(config.discordToken);
  if (config.guildId) {
    await rest.put(Routes.applicationGuildCommands(config.clientId, config.guildId), { body: commands });
  } else {
    await rest.put(Routes.applicationCommands(config.clientId), { body: commands });
  }
  console.log(`تم نشر ${commands.length} أمر Discord.`);
}

main().catch((error) => {
  console.error('[DEPLOY_COMMANDS_ERROR]', error);
  process.exit(1);
});
