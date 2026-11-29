const {
    SlashCommandBuilder,
    PermissionFlagsBits,
    ChannelType
} = require('discord.js');
const {
    parseEmojiInput,
    parseMessageReference,
    getGuildReactionRoles,
    removeReactionRole,
    clearMessageReactionRoles,
    clearGuildReactionRoles,
    fetchTargetMessage,
    addReactionRoleAction,
    removeBotReaction,
    removeBotReactionsForMessage,
    removeBotReactionsForGuild,
    buildListEmbed
} = require('../utils/reactionroleManager');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('reactionrole')
        .setDescription('Atur pemberian role otomatis melalui emoji reaction pada pesan')
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
        .addSubcommand(sub =>
            sub.setName('add')
                .setDescription('Tambahkan reaction role ke sebuah pesan')
                .addStringOption(opt =>
                    opt.setName('message_id')
                        .setDescription('ID pesan atau link pesan tujuan')
                        .setRequired(true)
                )
                .addStringOption(opt =>
                    opt.setName('emoji')
                        .setDescription('Emoji untuk reaction (contoh: 🎉 atau custom emoji server)')
                        .setRequired(true)
                )
                .addRoleOption(opt =>
                    opt.setName('role')
                        .setDescription('Role yang akan diberikan saat member menekan reaction')
                        .setRequired(true)
                )
                .addChannelOption(opt =>
                    opt.setName('channel')
                        .setDescription('Channel lokasi pesan (opsional, default channel ini)')
                        .addChannelTypes(
                            ChannelType.GuildText,
                            ChannelType.GuildAnnouncement,
                            ChannelType.PublicThread,
                            ChannelType.PrivateThread
                        )
                        .setRequired(false)
                )
        )
        .addSubcommand(sub =>
            sub.setName('remove')
                .setDescription('Hapus salah satu reaction role dari pesan')
                .addStringOption(opt =>
                    opt.setName('message_id')
                        .setDescription('ID pesan atau link pesan tujuan')
                        .setRequired(true)
                )
                .addStringOption(opt =>
                    opt.setName('emoji')
                        .setDescription('Emoji reaction yang ingin dihapus')
                        .setRequired(true)
                )
                .addChannelOption(opt =>
                    opt.setName('channel')
                        .setDescription('Channel lokasi pesan (opsional)')
                        .addChannelTypes(
                            ChannelType.GuildText,
                            ChannelType.GuildAnnouncement,
                            ChannelType.PublicThread,
                            ChannelType.PrivateThread
                        )
                        .setRequired(false)
                )
        )
        .addSubcommand(sub =>
            sub.setName('list')
                .setDescription('Lihat daftar reaction role aktif di server ini')
                .addStringOption(opt =>
                    opt.setName('message_id')
                        .setDescription('Filter berdasarkan ID atau link pesan tertentu (opsional)')
                        .setRequired(false)
                )
        )
        .addSubcommand(sub =>
            sub.setName('clear')
                .setDescription('Hapus semua reaction role pada pesan tertentu atau seluruh server')
                .addStringOption(opt =>
                    opt.setName('message_id')
                        .setDescription('ID atau link pesan yang ingin dibersihkan')
                        .setRequired(false)
                )
                .addBooleanOption(opt =>
                    opt.setName('semua')
                        .setDescription('Pilih True untuk menghapus SEMUA reaction role di server ini')
                        .setRequired(false)
                )
        ),

    async execute(interaction) {
        if (!interaction.guildId) {
            return interaction.reply({
                content: '⚠️ Perintah ini hanya bisa digunakan di dalam server Discord.',
                ephemeral: true
            });
        }

        const hasPerm =
            interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild) ||
            interaction.memberPermissions?.has(PermissionFlagsBits.ManageRoles);

        if (!hasPerm) {
            return interaction.reply({
                content: '❌ **Akses Ditolak!** Hanya **Moderator** atau **Administrator** yang dapat mengatur Reaction Role.',
                ephemeral: true
            });
        }

        const subcommand = interaction.options.getSubcommand();
        const guild = interaction.guild;

        if (subcommand === 'add') {
            const rawMsgId = interaction.options.getString('message_id');
            const rawEmoji = interaction.options.getString('emoji');
            const role = interaction.options.getRole('role');
            const optChannel = interaction.options.getChannel('channel');

            const parsedRef = parseMessageReference(rawMsgId, guild.id);
            if (!parsedRef) {
                return interaction.reply({
                    content: '⚠️ Format `message_id` tidak valid. Masukkan ID pesan (angka) atau link pesan Discord.',
                    ephemeral: true
                });
            }
            if (parsedRef.error) {
                return interaction.reply({ content: parsedRef.error, ephemeral: true });
            }

            let targetChannel = optChannel || interaction.channel;
            if (parsedRef.channelId && !optChannel) {
                targetChannel = guild.channels.cache.get(parsedRef.channelId) ||
                    await guild.channels.fetch(parsedRef.channelId).catch(() => null);
            }

            const parsedEmoji = await parseEmojiInput(guild, rawEmoji);
            if (!parsedEmoji) {
                return interaction.reply({
                    content: `⚠️ Emoji \`${rawEmoji}\` tidak valid atau tidak dikenali.`,
                    ephemeral: true
                });
            }

            const fetched = await fetchTargetMessage(guild, parsedRef.messageId, targetChannel);
            if (fetched.error) {
                return interaction.reply({ content: fetched.error, ephemeral: true });
            }

            const result = await addReactionRoleAction({
                guild,
                actorMember: interaction.member,
                targetMessage: fetched.message,
                parsedEmoji,
                role
            });

            if (result.error) {
                return interaction.reply({ content: result.error, ephemeral: true });
            }

            return interaction.reply({
                content:
                    `✅ **Reaction Role berhasil ditambahkan!**\n` +
                    `• **Pesan:** [Klik untuk lihat](${result.messageUrl}) (\`${fetched.message.id}\` di <#${fetched.channel.id}>)\n` +
                    `• **Emoji:** ${parsedEmoji.display}\n` +
                    `• **Role:** <@&${role.id}>${result.reactWarning}`,
                ephemeral: true
            });
        }

        if (subcommand === 'remove') {
            const rawMsgId = interaction.options.getString('message_id');
            const rawEmoji = interaction.options.getString('emoji');
            const optChannel = interaction.options.getChannel('channel');

            const parsedRef = parseMessageReference(rawMsgId, guild.id);
            if (!parsedRef) {
                return interaction.reply({
                    content: '⚠️ Format `message_id` tidak valid. Masukkan ID pesan atau link pesan Discord.',
                    ephemeral: true
                });
            }
            if (parsedRef.error) {
                return interaction.reply({ content: parsedRef.error, ephemeral: true });
            }

            const parsedEmoji = await parseEmojiInput(guild, rawEmoji);
            if (!parsedEmoji) {
                return interaction.reply({
                    content: `⚠️ Emoji \`${rawEmoji}\` tidak valid atau tidak dikenali.`,
                    ephemeral: true
                });
            }

            const removedData = removeReactionRole(guild.id, parsedRef.messageId, parsedEmoji.key);
            if (!removedData) {
                return interaction.reply({
                    content: `⚠️ Reaction role untuk emoji ${parsedEmoji.display} pada pesan \`${parsedRef.messageId}\` tidak ditemukan.`,
                    ephemeral: true
                });
            }

            await interaction.deferReply({ ephemeral: true });

            const { removed, channelId: storedChannelId } = removedData;
            const resolvedChannelId = storedChannelId || optChannel?.id || parsedRef.channelId || interaction.channelId;
            await removeBotReaction(interaction.client, resolvedChannelId, parsedRef.messageId, removed.emojiDisplay);

            return interaction.editReply({
                content: `🗑️ Reaction role ${removed.emojiDisplay} → <@&${removed.roleId}> pada pesan \`${parsedRef.messageId}\` berhasil dihapus.`
            });
        }

        if (subcommand === 'list') {
            const rawMsgId = interaction.options.getString('message_id');
            let filterMsgId = null;

            if (rawMsgId) {
                const parsedRef = parseMessageReference(rawMsgId, guild.id);
                if (!parsedRef || parsedRef.error) {
                    return interaction.reply({
                        content: parsedRef?.error || '⚠️ Format `message_id` tidak valid.',
                        ephemeral: true
                    });
                }
                filterMsgId = parsedRef.messageId;
            }

            const guildRoles = getGuildReactionRoles(guild.id);
            const embed = buildListEmbed(guild, guildRoles, filterMsgId);
            return interaction.reply({ embeds: [embed], ephemeral: true });
        }

        if (subcommand === 'clear') {
            const rawMsgId = interaction.options.getString('message_id');
            const clearAll = interaction.options.getBoolean('semua');

            if (clearAll) {
                await interaction.deferReply({ ephemeral: true });
                const { messages, count } = clearGuildReactionRoles(guild.id);
                await removeBotReactionsForGuild(interaction.client, messages);
                return interaction.editReply({
                    content: `🧹 Berhasil menghapus semua (**${count}**) reaction role di server ini.`
                });
            }

            if (!rawMsgId) {
                return interaction.reply({
                    content: '⚠️ Masukkan `message_id` pesan yang ingin dibersihkan, atau aktifkan opsi `semua: True`.',
                    ephemeral: true
                });
            }

            const parsedRef = parseMessageReference(rawMsgId, guild.id);
            if (!parsedRef || parsedRef.error) {
                return interaction.reply({
                    content: parsedRef?.error || '⚠️ Format `message_id` tidak valid.',
                    ephemeral: true
                });
            }

            const cleared = clearMessageReactionRoles(guild.id, parsedRef.messageId);
            if (!cleared || cleared.count === 0) {
                return interaction.reply({
                    content: `⚠️ Tidak ada reaction role yang terdaftar pada pesan \`${parsedRef.messageId}\`.`,
                    ephemeral: true
                });
            }

            await interaction.deferReply({ ephemeral: true });
            await removeBotReactionsForMessage(interaction.client, cleared.channelId, parsedRef.messageId, cleared.roles);

            return interaction.editReply({
                content: `🧹 Berhasil menghapus **${cleared.count}** reaction role dari pesan \`${parsedRef.messageId}\`.`
            });
        }
    }
};
