const {
    SlashCommandBuilder,
    ChannelType,
    PermissionFlagsBits,
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    ComponentType
} = require('discord.js');
const storage = require('../utils/storage');
const {
    sanitizeChannelName,
    parseUserIdsFromText,
    resolvePrivateRoomRole,
    hasPrivateRoomPermission,
    buildOwnerOnlyError,
    addMembersToPrivateRoom,
    formatMemberMentions,
    buildInviteSelectRow,
    buildRoomWelcomeButtons
} = require('../utils/privateRoomHelper');

// Melacak channel yang sedang dalam hitung mundur penghapusan agar tidak ganda
const pendingDeletions = new Set();

/**
 * Mencari angka terkecil yang belum digunakan untuk penamaan role private-room-[number]
 * @param {import('discord.js').Guild} guild
 * @returns {number}
 */
function getLowestAvailableRoomNumber(guild) {
    const usedNumbers = new Set();
    guild.roles.cache.forEach(role => {
        const match = role.name.match(/^private-room-(\d+)$/i);
        if (match) {
            usedNumbers.add(parseInt(match[1], 10));
        }
    });

    let num = 1;
    while (usedNumbers.has(num)) {
        num++;
    }
    return num;
}

module.exports = {
    data: new SlashCommandBuilder()
        .setName('private-room')
        .setDescription('Kelola private room (buat, ubah nama, undang member, atau hapus)')
        .addSubcommand(sub =>
            sub.setName('create')
                .setDescription('Buat channel private dan undang member tanpa batas jumlah')
                .addStringOption(opt =>
                    opt.setName('name')
                        .setDescription('Nama kustom untuk channel (opsional, default: private-room-[nomor])')
                        .setRequired(false)
                )
                .addStringOption(opt =>
                    opt.setName('members')
                        .setDescription('Mention atau ID member yang ingin diundang (contoh: @user1 @user2 ... tanpa batas)')
                        .setRequired(false)
                )
        )
        .addSubcommand(sub =>
            sub.setName('rename')
                .setDescription('Ubah nama channel private room ini (khusus pemilik room)')
                .addStringOption(opt =>
                    opt.setName('name')
                        .setDescription('Nama baru untuk channel private room')
                        .setRequired(true)
                        .setMaxLength(100)
                )
        )
        .addSubcommand(sub =>
            sub.setName('invite')
                .setDescription('Undang member tambahan ke private room ini (khusus pemilik room)')
                .addStringOption(opt =>
                    opt.setName('members')
                        .setDescription('Mention atau ID member yang ingin diundang (opsional, bisa pilih lewat menu)')
                        .setRequired(false)
                )
        )
        .addSubcommand(sub =>
            sub.setName('delete')
                .setDescription('Hapus private room ini beserta role privatnya (khusus pemilik room)')
        ),

    async execute(interaction) {
        const guild = interaction.guild;
        if (!guild) {
            return interaction.reply({
                content: 'Perintah ini hanya bisa digunakan di dalam server.',
                ephemeral: true
            });
        }

        const subcommand = interaction.options.getSubcommand();

        if (subcommand === 'create') {
            return handleCreate(interaction, guild);
        }
        if (subcommand === 'rename') {
            return handleRename(interaction, guild);
        }
        if (subcommand === 'invite') {
            return handleInvite(interaction, guild);
        }
        if (subcommand === 'delete') {
            return handleDelete(interaction, guild);
        }
    }
};

async function handleCreate(interaction, guild) {
    const botMember = guild.members.me;
    if (!botMember.permissions.has(PermissionFlagsBits.ManageRoles) || !botMember.permissions.has(PermissionFlagsBits.ManageChannels)) {
        return interaction.reply({
            content: '❌ Bot memerlukan izin **Manage Roles** dan **Manage Channels** untuk membuat private room!',
            ephemeral: true
        });
    }

    const customName = interaction.options.getString('name');
    if (customName && !sanitizeChannelName(customName)) {
        return interaction.reply({
            content: '❌ Nama channel tidak valid! Gunakan huruf, angka, tanda hubung (`-`), atau garis bawah (`_`).',
            ephemeral: true
        });
    }

    await interaction.deferReply({ ephemeral: true });

    try {
        // 1. Dapatkan angka role terkecil yang belum terpakai
        const roomNumber = getLowestAvailableRoomNumber(guild);
        const roleName = `private-room-${roomNumber}`;

        // 2. Buat role baru untuk private room ini
        const role = await guild.roles.create({
            name: roleName,
            color: 0x5865F2,
            mentionable: true,
            reason: `Private room role created by ${interaction.user.tag}`
        });

        // 3. Tambahkan role ke pembuat channel
        await interaction.member.roles.add(role);

        // 4. Kumpulkan user yang diundang dari opsi `members` (tanpa batas jumlah) dan tambahkan rolenya
        const membersInput = interaction.options.getString('members');
        const invitedUserIds = parseUserIdsFromText(membersInput);
        const { addedUsers, failedIds } = await addMembersToPrivateRoom(
            guild,
            role,
            invitedUserIds,
            interaction.user.id
        );

        const addedMembers = [interaction.user, ...addedUsers];

        // 5. Tentukan nama channel & kategori
        const cleanChannelName = customName ? sanitizeChannelName(customName) : roleName;
        const categoryId = storage.getPrivateCategory(guild.id);

        // 6. Buat text channel private dengan permission overwrites
        const channel = await guild.channels.create({
            name: cleanChannelName,
            type: ChannelType.GuildText,
            parent: categoryId || undefined,
            permissionOverwrites: [
                {
                    // Sembunyikan channel dari semua member biasa
                    id: guild.roles.everyone.id,
                    deny: [PermissionFlagsBits.ViewChannel]
                },
                {
                    // Izinkan role private-room-[number] untuk melihat dan mengirim pesan
                    id: role.id,
                    allow: [
                        PermissionFlagsBits.ViewChannel,
                        PermissionFlagsBits.SendMessages,
                        PermissionFlagsBits.ReadMessageHistory,
                        PermissionFlagsBits.AttachFiles,
                        PermissionFlagsBits.EmbedLinks
                    ]
                },
                {
                    // Pastikan bot tetap memiliki akses penuh
                    id: interaction.client.user.id,
                    allow: [
                        PermissionFlagsBits.ViewChannel,
                        PermissionFlagsBits.SendMessages,
                        PermissionFlagsBits.ManageChannels,
                        PermissionFlagsBits.ManageRoles,
                        PermissionFlagsBits.ReadMessageHistory
                    ]
                }
            ],
            reason: `Private room dibuat oleh ${interaction.user.tag}`
        });

        // 7. Simpan data private room ke database/storage
        storage.addPrivateRoom(guild.id, {
            channelId: channel.id,
            roleId: role.id,
            roleName: roleName,
            roomNumber: roomNumber,
            creatorId: interaction.user.id
        });

        // 8. Kirim notifikasi sambutan di dalam private channel baru dan tag rolenya
        const welcomeEmbed = new EmbedBuilder()
            .setColor(0x5865F2)
            .setTitle(`🔒 Private Room: ${channel.name}`)
            .setDescription(
                `Halo <@&${role.id}>! Private channel berhasil dibuat.\n` +
                `Channel ini hanya dapat dilihat oleh member yang memiliki role **${roleName}**.\n\n` +
                `👑 **Pemilik Room:** <@${interaction.user.id}>\n` +
                `👥 **Anggota Room Saat Ini (${addedMembers.length}):**\n${formatMemberMentions(addedMembers, '\n', 2500)}\n\n` +
                `*(Hanya pemilik room yang dapat mengundang member, mengubah nama, atau menghapus room ini.)*\n` +
                `➕ Klik tombol **Undang Member** di bawah atau pakai \`/private-room invite\` untuk menambah member.\n` +
                `✏️ Klik tombol **Ubah Nama** atau pakai \`/private-room rename\` untuk mengganti nama channel.\n\n` +
                `⚠️ **Peringatan Penting:**\nJika urusan sudah selesai, silakan hapus room ini menggunakan command:\n` +
                `\`/private-room delete\`\n` +
                `agar channel beserta role privatnya dibersihkan otomatis.`
            )
            .setFooter({ text: 'Ten A Private Room System' });

        await channel.send({
            content: `🔔 <@&${role.id}> Channel private kalian sudah siap di sini!`,
            embeds: [welcomeEmbed],
            components: [buildRoomWelcomeButtons(channel.id)]
        });

        // 9. Beri balasan ke interaction user beserta menu pilih member tambahan
        let replyContent =
            `✅ **Private room berhasil dibuat!**\n` +
            `• **Channel:** <#${channel.id}>\n` +
            `• **Role Akses:** <@&${role.id}> (\`${roleName}\`)\n` +
            `• **Anggota (${addedMembers.length}):** ${formatMemberMentions(addedMembers, ', ', 1200)}`;

        if (failedIds.length > 0) {
            replyContent += `\n⚠️ **Gagal menambahkan (${failedIds.length}):** ${failedIds.map(id => `<@${id}>`).join(', ')}`;
        }

        replyContent += '\n\n*Ingin mengundang member lagi? Pilih langsung di bawah (bisa diulang tanpa batas):*';

        return interaction.editReply({
            content: replyContent,
            components: [buildInviteSelectRow(channel.id)]
        });
    } catch (error) {
        console.error('Error saat membuat private channel:', error);
        return interaction.editReply({
            content: `❌ Gagal membuat private channel: ${error.message}`
        });
    }
}

async function handleRename(interaction, guild) {
    const channel = interaction.channel;
    if (!channel) {
        return interaction.reply({
            content: 'Perintah ini hanya bisa dijalankan di dalam channel server.',
            ephemeral: true
        });
    }

    const { roleId, roomData } = resolvePrivateRoomRole(guild, channel);
    if (!roleId) {
        return interaction.reply({
            content: '❌ Perintah ini hanya bisa digunakan di dalam **Private Room** yang dibuat oleh bot!',
            ephemeral: true
        });
    }

    if (!hasPrivateRoomPermission(interaction.member, roleId, roomData)) {
        return interaction.reply({
            content: buildOwnerOnlyError('mengubah nama', roomData),
            ephemeral: true
        });
    }

    const botMember = guild.members.me;
    if (!botMember.permissions.has(PermissionFlagsBits.ManageChannels)) {
        return interaction.reply({
            content: '❌ Bot memerlukan izin **Manage Channels** untuk mengubah nama channel!',
            ephemeral: true
        });
    }

    const rawName = interaction.options.getString('name');
    const cleanName = sanitizeChannelName(rawName);
    if (!cleanName) {
        return interaction.reply({
            content: '❌ Nama channel tidak valid! Gunakan huruf, angka, tanda hubung (`-`), atau garis bawah (`_`).',
            ephemeral: true
        });
    }

    if (cleanName === channel.name) {
        return interaction.reply({
            content: `ℹ️ Nama channel saat ini sudah \`${channel.name}\`.`,
            ephemeral: true
        });
    }

    await interaction.deferReply();

    try {
        const oldName = channel.name;
        await channel.setName(cleanName, `Nama private room diubah oleh ${interaction.user.tag}`);

        return interaction.editReply({
            content: `✏️ Nama channel berhasil diubah dari \`${oldName}\` menjadi **#${cleanName}** oleh <@${interaction.user.id}>.`
        });
    } catch (error) {
        console.error('Error saat mengubah nama private channel:', error);
        return interaction.editReply({
            content: `❌ Gagal mengubah nama channel: ${error.message}`
        });
    }
}

async function handleInvite(interaction, guild) {
    const channel = interaction.channel;
    if (!channel) {
        return interaction.reply({
            content: 'Perintah ini hanya bisa dijalankan di dalam channel server.',
            ephemeral: true
        });
    }

    const { roleId, roomData } = resolvePrivateRoomRole(guild, channel);
    if (!roleId) {
        return interaction.reply({
            content: '❌ Perintah ini hanya bisa digunakan di dalam **Private Room** yang dibuat oleh bot!',
            ephemeral: true
        });
    }

    if (!hasPrivateRoomPermission(interaction.member, roleId, roomData)) {
        return interaction.reply({
            content: buildOwnerOnlyError('mengundang member ke', roomData),
            ephemeral: true
        });
    }

    const membersInput = interaction.options.getString('members');
    if (!membersInput) {
        return interaction.reply({
            content:
                '👥 **Undang Member ke Private Room**\n' +
                'Pilih member di menu bawah (maksimal 25 per pilihan). Untuk mengundang lebih banyak, cukup pilih lagi berulang kali tanpa batas!',
            components: [buildInviteSelectRow(channel.id)],
            ephemeral: true
        });
    }

    await interaction.deferReply({ ephemeral: true });

    const role = guild.roles.cache.get(roleId) || await guild.roles.fetch(roleId).catch(() => null);
    if (!role) {
        return interaction.editReply({ content: '❌ Role private room sudah dihapus atau tidak ditemukan.' });
    }

    const invitedUserIds = parseUserIdsFromText(membersInput);
    if (invitedUserIds.length === 0) {
        return interaction.editReply({
            content: '⚠️ Tidak ada mention atau ID member yang valid ditemukan. Pilih member lewat menu di bawah:',
            components: [buildInviteSelectRow(channel.id)]
        });
    }

    const { addedUsers, alreadyInUsers, failedIds } = await addMembersToPrivateRoom(
        guild,
        role,
        invitedUserIds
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
        await channel.send({
            content: `👋 <@${interaction.user.id}> mengundang ${formatMemberMentions(addedUsers, ', ', 1500)} ke dalam room!`
        }).catch(() => {});
    }

    return interaction.editReply({
        content:
            (summaryLines.length > 0 ? summaryLines.join('\n') : 'ℹ️ Tidak ada member baru yang ditambahkan.') +
            '\n\n*Ingin mengundang member lagi? Pilih lagi di bawah (tanpa batas jumlah):*',
        components: [buildInviteSelectRow(channel.id)]
    });
}

async function handleDelete(interaction, guild) {
    const channel = interaction.channel;
    if (!channel) {
        return interaction.reply({
            content: 'Perintah ini hanya bisa dijalankan di dalam server.',
            ephemeral: true
        });
    }

    const { roleId: targetRoleId, roomData } = resolvePrivateRoomRole(guild, channel);

    if (!targetRoleId) {
        return interaction.reply({
            content: '❌ Perintah ini hanya bisa digunakan di dalam **Private Room** yang dibuat oleh bot!',
            ephemeral: true
        });
    }

    if (!hasPrivateRoomPermission(interaction.member, targetRoleId, roomData)) {
        return interaction.reply({
            content: buildOwnerOnlyError('menghapus', roomData),
            ephemeral: true
        });
    }

    if (pendingDeletions.has(channel.id)) {
        return interaction.reply({
            content: '⏳ Penghapusan private room ini sudah dijadwalkan. Tekan tombol **Batalkan Penghapusan** pada pesan konfirmasi di atas jika ingin membatalkannya.',
            ephemeral: true
        });
    }

    pendingDeletions.add(channel.id);

    const buildCancelRow = (disabled = false) =>
        new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId('cancel_delete_private_channel')
                .setLabel('Batalkan Penghapusan')
                .setEmoji('✖️')
                .setStyle(ButtonStyle.Secondary)
                .setDisabled(disabled)
        );

    const deleteTimestamp = Math.floor((Date.now() + 10_000) / 1000);

    await interaction.reply({
        content:
            `⚠️ **Konfirmasi Penghapusan Private Room**\n` +
            `Channel ini beserta role privatnya **akan dihapus dalam 10 detik** (<t:${deleteTimestamp}:R>).\n` +
            `> 📝 *Catatan: Tekan tombol **Batalkan Penghapusan** di bawah sebelum 10 detik berakhir jika tidak jadi menghapus room ini.*`,
        components: [buildCancelRow(false)]
    });

    const replyMsg = await interaction.fetchReply();

    const collector = replyMsg.createMessageComponentCollector({
        componentType: ComponentType.Button,
        time: 10_000
    });

    collector.on('collect', async (btnInteraction) => {
        if (btnInteraction.customId !== 'cancel_delete_private_channel') return;

        if (!hasPrivateRoomPermission(btnInteraction.member, targetRoleId, roomData)) {
            return btnInteraction.reply({
                content: buildOwnerOnlyError('membatalkan penghapusan', roomData),
                ephemeral: true
            });
        }

        pendingDeletions.delete(channel.id);
        collector.stop('cancelled');

        await btnInteraction.update({
            content: `✅ **Penghapusan dibatalkan** oleh <@${btnInteraction.user.id}>. Private room ini tetap aktif.`,
            components: [buildCancelRow(true)]
        });
    });

    collector.on('end', async (_collected, reason) => {
        pendingDeletions.delete(channel.id);

        if (reason === 'cancelled') return;

        try {
            await replyMsg.edit({
                content: '🗑️ **Waktu habis (10 detik)!** Sedang menghapus private room dan role...',
                components: [buildCancelRow(true)]
            }).catch(() => {});

            // Hapus role private jika masih ada
            const role = guild.roles.cache.get(targetRoleId) || await guild.roles.fetch(targetRoleId).catch(() => null);
            if (role) {
                await role.delete(`Private room dihapus oleh ${interaction.user.tag}`);
            }

            // Hapus dari data storage
            storage.removePrivateRoom(guild.id, channel.id);

            // Hapus channel
            await channel.delete(`Private room dihapus oleh ${interaction.user.tag}`);
        } catch (error) {
            console.error('Error saat menghapus private room:', error);
            await channel.send(`❌ Gagal menghapus private room: ${error.message}`).catch(() => {});
        }
    });
}