const {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    ModalBuilder,
    PermissionFlagsBits,
    TextInputBuilder,
    TextInputStyle,
    UserSelectMenuBuilder
} = require('discord.js');
const storage = require('./storage');

/**
 * Bersihkan dan format nama channel agar sesuai aturan penamaan channel teks Discord.
 * @param {string|null|undefined} name
 * @returns {string}
 */
function sanitizeChannelName(name) {
    if (!name || typeof name !== 'string') return '';
    return name
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9-_]/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 100);
}

/**
 * Ekstrak semua Discord user ID (dari mention <@id> / <@!id> atau ID angka langsung)
 * secara unik tanpa batas jumlah.
 * @param {string|null|undefined} text
 * @returns {string[]}
 */
function parseUserIdsFromText(text) {
    if (!text || typeof text !== 'string') return [];

    const ids = [];
    const seen = new Set();

    // Cocokkan mention <@123...> / <@!123...> atau snowflake ID berdiri sendiri (17-20 digit)
    const regex = /<@!?(\d{17,20})>|(?<!\d)(\d{17,20})(?!\d)/g;
    let match;
    while ((match = regex.exec(text)) !== null) {
        const id = match[1] || match[2];
        if (id && !seen.has(id)) {
            seen.add(id);
            ids.push(id);
        }
    }

    return ids;
}

/**
 * Cari data private room dan role ID-nya berdasarkan channel.
 * @param {import('discord.js').Guild} guild
 * @param {import('discord.js').TextBasedChannel} channel
 * @returns {{ roleId: string|null, roomData: object|null }}
 */
function resolvePrivateRoomRole(guild, channel) {
    if (!guild || !channel) return { roleId: null, roomData: null };

    const roomData = storage.getPrivateRoomByChannel(guild.id, channel.id);
    let roleId = roomData ? roomData.roleId : null;

    if (!roleId && channel.permissionOverwrites) {
        const privateRoleOverwrite = channel.permissionOverwrites.cache.find(overwrite => {
            if (overwrite.type !== 0) return false;
            const role = guild.roles.cache.get(overwrite.id);
            return role && /^private-room-\d+$/i.test(role.name);
        });
        if (privateRoleOverwrite) {
            roleId = privateRoleOverwrite.id;
        }
    }

    return { roleId, roomData };
}

/**
 * Cek apakah member berhak mengelola/mengubah private room.
 * Hanya pemilik/pembuat room (creatorId) yang diizinkan.
 * @param {import('discord.js').GuildMember} member
 * @param {string} _targetRoleId
 * @param {object|null} roomData
 * @returns {boolean}
 */
function hasPrivateRoomPermission(member, _targetRoleId, roomData) {
    if (!member) return false;
    if (roomData && roomData.creatorId) {
        return roomData.creatorId === member.id;
    }
    // Fallback hanya jika room lama belum memiliki data creatorId di storage
    return (
        member.permissions.has(PermissionFlagsBits.Administrator) ||
        member.permissions.has(PermissionFlagsBits.ManageChannels)
    );
}

/**
 * Buat pesan penolakan yang menyebutkan pemilik room jika tersedia.
 * @param {string} actionLabel
 * @param {object|null} roomData
 * @returns {string}
 */
function buildOwnerOnlyError(actionLabel, roomData) {
    const ownerMention = roomData && roomData.creatorId ? ` (<@${roomData.creatorId}>)` : '';
    return `❌ Hanya pemilik/pembuat room${ownerMention} yang dapat ${actionLabel} private room ini.`;
}

/**
 * Tambahkan role private room ke daftar user ID tanpa batas jumlah.
 * @param {import('discord.js').Guild} guild
 * @param {import('discord.js').Role} role
 * @param {string[]} userIds
 * @param {string|null} excludeUserId
 * @returns {Promise<{ addedUsers: import('discord.js').User[], alreadyInUsers: import('discord.js').User[], failedIds: string[] }>}
 */
async function addMembersToPrivateRoom(guild, role, userIds, excludeUserId = null) {
    const addedUsers = [];
    const alreadyInUsers = [];
    const failedIds = [];
    const uniqueIds = [...new Set(userIds)];

    for (const userId of uniqueIds) {
        if (excludeUserId && userId === excludeUserId) continue;

        try {
            const member = await guild.members.fetch(userId);
            if (!member) {
                failedIds.push(userId);
                continue;
            }

            if (member.roles.cache.has(role.id)) {
                alreadyInUsers.push(member.user);
                continue;
            }

            await member.roles.add(role);
            addedUsers.push(member.user);
        } catch (err) {
            console.error(`Gagal menambahkan role private ke user ${userId}:`, err.message);
            failedIds.push(userId);
        }
    }

    return { addedUsers, alreadyInUsers, failedIds };
}

/**
 * Format daftar mention user agar aman dari batas karakter pesan/embed Discord.
 * @param {Array<{ id: string }>} users
 * @param {string} separator
 * @param {number} maxLength
 * @returns {string}
 */
function formatMemberMentions(users, separator = ', ', maxLength = 1000) {
    if (!users || users.length === 0) return '-';

    const parts = [];
    let currentLength = 0;

    for (let i = 0; i < users.length; i++) {
        const mention = separator === '\n' ? `• <@${users[i].id}>` : `<@${users[i].id}>`;
        const extra = parts.length > 0 ? separator.length : 0;

        if (currentLength + extra + mention.length > maxLength) {
            const remaining = users.length - i;
            parts.push(`... dan **${remaining}** member lainnya`);
            break;
        }

        parts.push(mention);
        currentLength += extra + mention.length;
    }

    return parts.join(separator);
}

/**
 * Buat row UserSelectMenu untuk mengundang member (hingga 25 per pilihan, bisa diulang tanpa batas).
 * @param {string} channelId
 * @returns {ActionRowBuilder}
 */
function buildInviteSelectRow(channelId) {
    return new ActionRowBuilder().addComponents(
        new UserSelectMenuBuilder()
            .setCustomId(`private_room_select:${channelId}`)
            .setPlaceholder('Pilih member untuk diundang (maks 25/batch, bisa diulang)')
            .setMinValues(1)
            .setMaxValues(25)
    );
}

/**
 * Buat row tombol aksi pada pesan sambutan private room.
 * @param {string} channelId
 * @returns {ActionRowBuilder}
 */
function buildRoomWelcomeButtons(channelId) {
    return new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`private_room_invite:${channelId}`)
            .setLabel('Undang Member')
            .setEmoji('➕')
            .setStyle(ButtonStyle.Primary),
        new ButtonBuilder()
            .setCustomId(`private_room_rename:${channelId}`)
            .setLabel('Ubah Nama')
            .setEmoji('✏️')
            .setStyle(ButtonStyle.Secondary)
    );
}

/**
 * Tangani interaksi tombol, dropdown, & modal private room secara persisten.
 * @param {import('discord.js').Interaction} interaction
 * @returns {Promise<boolean>} true jika interaksi ditangani oleh handler ini
 */
async function handlePrivateRoomComponentInteraction(interaction) {
    if (interaction.isButton() && interaction.customId.startsWith('private_room_invite:')) {
        const channelId = interaction.customId.split(':')[1];
        const guild = interaction.guild;
        if (!guild) return true;

        const targetChannel = guild.channels.cache.get(channelId) || await guild.channels.fetch(channelId).catch(() => null);
        if (!targetChannel) {
            await interaction.reply({ content: '❌ Private channel ini sudah tidak ditemukan.', ephemeral: true });
            return true;
        }

        const { roleId, roomData } = resolvePrivateRoomRole(guild, targetChannel);
        if (!roleId) {
            await interaction.reply({ content: '❌ Data role private room tidak ditemukan.', ephemeral: true });
            return true;
        }

        if (!hasPrivateRoomPermission(interaction.member, roleId, roomData)) {
            await interaction.reply({ content: buildOwnerOnlyError('mengundang member ke', roomData), ephemeral: true });
            return true;
        }

        await interaction.reply({
            content:
                '👥 **Undang Member ke Private Room**\n' +
                'Pilih member di menu bawah (maksimal 25 per pilihan). Untuk mengundang lebih banyak, cukup pilih lagi berulang kali tanpa batas!',
            components: [buildInviteSelectRow(channelId)],
            ephemeral: true
        });
        return true;
    }

    if (interaction.isButton() && interaction.customId.startsWith('private_room_rename:')) {
        const channelId = interaction.customId.split(':')[1];
        const guild = interaction.guild;
        if (!guild) return true;

        const targetChannel = guild.channels.cache.get(channelId) || await guild.channels.fetch(channelId).catch(() => null);
        if (!targetChannel) {
            await interaction.reply({ content: '❌ Private channel ini sudah tidak ditemukan.', ephemeral: true });
            return true;
        }

        const { roleId, roomData } = resolvePrivateRoomRole(guild, targetChannel);
        if (!roleId) {
            await interaction.reply({ content: '❌ Data role private room tidak ditemukan.', ephemeral: true });
            return true;
        }

        if (!hasPrivateRoomPermission(interaction.member, roleId, roomData)) {
            await interaction.reply({ content: buildOwnerOnlyError('mengubah nama', roomData), ephemeral: true });
            return true;
        }

        const modal = new ModalBuilder()
            .setCustomId(`private_room_rename_modal:${channelId}`)
            .setTitle('Ubah Nama Private Room');

        const nameInput = new TextInputBuilder()
            .setCustomId('new_channel_name')
            .setLabel('Nama Channel Baru')
            .setStyle(TextInputStyle.Short)
            .setPlaceholder('contoh: diskusi-proyek')
            .setValue(targetChannel.name)
            .setMinLength(1)
            .setMaxLength(100)
            .setRequired(true);

        modal.addComponents(new ActionRowBuilder().addComponents(nameInput));
        await interaction.showModal(modal);
        return true;
    }

    if (interaction.isModalSubmit() && interaction.customId.startsWith('private_room_rename_modal:')) {
        const channelId = interaction.customId.split(':')[1];
        const guild = interaction.guild;
        if (!guild) return true;

        const targetChannel = guild.channels.cache.get(channelId) || await guild.channels.fetch(channelId).catch(() => null);
        if (!targetChannel) {
            await interaction.reply({ content: '❌ Private channel ini sudah tidak ditemukan.', ephemeral: true });
            return true;
        }

        const { roleId, roomData } = resolvePrivateRoomRole(guild, targetChannel);
        if (!roleId) {
            await interaction.reply({ content: '❌ Data role private room tidak ditemukan.', ephemeral: true });
            return true;
        }

        if (!hasPrivateRoomPermission(interaction.member, roleId, roomData)) {
            await interaction.reply({ content: buildOwnerOnlyError('mengubah nama', roomData), ephemeral: true });
            return true;
        }

        const botMember = guild.members.me;
        if (!botMember.permissions.has(PermissionFlagsBits.ManageChannels)) {
            await interaction.reply({ content: '❌ Bot memerlukan izin **Manage Channels** untuk mengubah nama channel.', ephemeral: true });
            return true;
        }

        const rawName = interaction.fields.getTextInputValue('new_channel_name');
        const cleanName = sanitizeChannelName(rawName);
        if (!cleanName) {
            await interaction.reply({
                content: '❌ Nama channel tidak valid! Gunakan huruf, angka, tanda hubung (`-`), atau garis bawah (`_`).',
                ephemeral: true
            });
            return true;
        }

        if (cleanName === targetChannel.name) {
            await interaction.reply({
                content: `ℹ️ Nama channel saat ini sudah \`${targetChannel.name}\`.`,
                ephemeral: true
            });
            return true;
        }

        await interaction.deferReply({ ephemeral: true });

        try {
            const oldName = targetChannel.name;
            await targetChannel.setName(cleanName, `Nama private room diubah oleh ${interaction.user.tag}`);

            await targetChannel.send({
                content: `✏️ Nama channel diubah dari \`${oldName}\` menjadi **#${cleanName}** oleh <@${interaction.user.id}>.`
            }).catch(() => {});

            await interaction.editReply({
                content: `✅ Nama channel berhasil diubah menjadi **#${cleanName}**!`
            });
        } catch (err) {
            console.error('Gagal mengubah nama private room:', err);
            await interaction.editReply({
                content: `❌ Gagal mengubah nama channel: ${err.message}`
            });
        }
        return true;
    }

    if (interaction.isUserSelectMenu() && interaction.customId.startsWith('private_room_select:')) {
        const channelId = interaction.customId.split(':')[1];
        const guild = interaction.guild;
        if (!guild) return true;

        await interaction.deferReply({ ephemeral: true });

        const targetChannel = guild.channels.cache.get(channelId) || await guild.channels.fetch(channelId).catch(() => null);
        if (!targetChannel) {
            await interaction.editReply({ content: '❌ Private channel ini sudah tidak ditemukan.' });
            return true;
        }

        const { roleId, roomData } = resolvePrivateRoomRole(guild, targetChannel);
        if (!roleId) {
            await interaction.editReply({ content: '❌ Data role private room tidak ditemukan.' });
            return true;
        }

        if (!hasPrivateRoomPermission(interaction.member, roleId, roomData)) {
            await interaction.editReply({ content: buildOwnerOnlyError('mengundang member ke', roomData) });
            return true;
        }

        const role = guild.roles.cache.get(roleId) || await guild.roles.fetch(roleId).catch(() => null);
        if (!role) {
            await interaction.editReply({ content: '❌ Role private room sudah dihapus atau tidak ditemukan.' });
            return true;
        }

        const { addedUsers, alreadyInUsers, failedIds } = await addMembersToPrivateRoom(
            guild,
            role,
            interaction.values
        );

        const summaryLines = [];
        if (addedUsers.length > 0) {
            summaryLines.push(`✅ **Berhasil diundang (${addedUsers.length}):** ${formatMemberMentions(addedUsers, ', ', 1200)}`);
        }
        if (alreadyInUsers.length > 0) {
            summaryLines.push(`ℹ️ **Sudah berada di room (${alreadyInUsers.length}):** ${formatMemberMentions(alreadyInUsers, ', ', 400)}`);
        }
        if (failedIds.length > 0) {
            summaryLines.push(`⚠️ **Gagal ditambahkan (${failedIds.length}):** ${failedIds.map(id => `<@${id}>`).join(', ')}`);
        }

        if (addedUsers.length > 0) {
            await targetChannel.send({
                content: `👋 <@${interaction.user.id}> mengundang ${formatMemberMentions(addedUsers, ', ', 1500)} ke dalam room!`
            }).catch(() => {});
        }

        await interaction.editReply({
            content:
                (summaryLines.length > 0 ? summaryLines.join('\n') : 'ℹ️ Tidak ada member baru yang ditambahkan.') +
                '\n\n*Ingin mengundang member lagi? Pilih lagi di bawah (tanpa batas jumlah):*',
            components: [buildInviteSelectRow(channelId)]
        });
        return true;
    }

    return false;
}

module.exports = {
    sanitizeChannelName,
    parseUserIdsFromText,
    resolvePrivateRoomRole,
    hasPrivateRoomPermission,
    buildOwnerOnlyError,
    addMembersToPrivateRoom,
    formatMemberMentions,
    buildInviteSelectRow,
    buildRoomWelcomeButtons,
    handlePrivateRoomComponentInteraction
};