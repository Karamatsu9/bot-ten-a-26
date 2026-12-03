const {
    SlashCommandBuilder,
    ChannelType,
    PermissionFlagsBits,
    EmbedBuilder
} = require('discord.js');
const {
    getGuildConfig,
    setHubConfig,
    clearHubConfig,
    scheduleDelayedDelete,
    resolveOwnedTempVoice,
    setRoomPrivate,
    setRoomPublic,
    removeMembersFromTempVoice,
    buildTempVoiceInviteSelectRow,
    parseUserIdsFromText,
    addMembersToPrivateRoom,
    formatMemberMentions
} = require('../utils/tempVoiceManager');

function hasModPermission(member) {
    if (!member) return false;
    return (
        member.permissions.has(PermissionFlagsBits.ManageChannels) ||
        member.permissions.has(PermissionFlagsBits.Administrator)
    );
}

function buildTempVoiceHelpEmbed(prefix) {
    return new EmbedBuilder()
        .setColor(0x5865F2)
        .setTitle('🎙️ Panduan TempVoice')
        .setDescription(
            'Join ke **Voice Hub** yang dibuat oleh Moderator/Admin untuk otomatis dibuatkan voice channel pribadimu! ' +
            'Channel yang kosong selama **10 menit** akan dihapus otomatis beserta role privatnya.'
        )
        .addFields(
            {
                name: '🎛️ Kontrol Member (Slash & Prefix)',
                value:
                    `• \`/tempvoice rename\` | \`${prefix}tv rename <nama_baru>\` — Ganti nama voice channel\n` +
                    `• \`/tempvoice limit\` | \`${prefix}tv limit <0-99>\` — Batasi jumlah member (\`0\` = tanpa batas)\n` +
                    `• \`/tempvoice public\` | \`${prefix}tv public\` — Jadikan voice channel terbuka untuk umum\n` +
                    `• \`/tempvoice private\` | \`${prefix}tv private [@user1 @user2 ...]\` — Ubah ke mode private dengan sistem role\n` +
                    `• \`/tempvoice invite\` | \`${prefix}tv invite <@user1 @user2 ...>\` — Tambah member ke private voice *(tanpa batas jumlah)*\n` +
                    `• \`/tempvoice remove\` | \`${prefix}tv remove <@user1 @user2 ...>\` — Cabut akses & keluarkan member dari private voice\n` +
                    `• \`/tempvoice delete\` | \`${prefix}tv delete\` — Hapus voice channel beserta datanya *(jeda 10 detik + tombol batal)*\n` +
                    `• \`/tempvoice info\` | \`${prefix}tv info\` — Lihat status Hub & TempVoice milikmu`
            },
            {
                name: '⚙️ Setup Moderator / Admin',
                value:
                    `• \`/tempvoice setup nama:<nama> [kategori:<kategori>]\`\n` +
                    `• \`${prefix}tv setup <nama> [| <nama/ID kategori>]\` — Buat voice hub baru *(aman diganti namanya kapan saja karena memakai ID)*\n` +
                    `• \`/tempvoice unset\` | \`${prefix}tv unset\` — Nonaktifkan/hapus konfigurasi voice hub`
            }
        );
}

/**
 * Resolve category channel dari teks (ID, mention <#id>, atau nama kategori).
 */
function resolveCategoryFromText(guild, rawCategory) {
    if (!rawCategory) return null;
    const trimmed = rawCategory.trim();
    const idMatch = trimmed.match(/^(?:<#)?(\d{17,20})>?$/);
    if (idMatch) {
        const ch = guild.channels.cache.get(idMatch[1]);
        return ch && ch.type === ChannelType.GuildCategory ? ch : null;
    }
    return guild.channels.cache.find(
        c => c.type === ChannelType.GuildCategory && c.name.toLowerCase() === trimmed.toLowerCase()
    ) || null;
}

/**
 * Adapter respon seragam untuk Slash Command (interaction) & Prefix Command (message).
 */
async function sendReply(ctx, isInteraction, payload) {
    if (isInteraction) {
        if (ctx.deferred || ctx.replied) {
            return ctx.editReply(payload);
        }
        return ctx.reply(payload);
    }
    return ctx.reply(payload);
}

async function executeAction(ctx, isInteraction, subcommand, params, prefix) {
    const guild = ctx.guild;
    const member = ctx.member;
    const user = isInteraction ? ctx.user : ctx.author;
    const currentChannelId = ctx.channelId || ctx.channel?.id;

    if (!guild || !member) {
        return sendReply(ctx, isInteraction, {
            content: '⚠️ Perintah ini hanya bisa digunakan di dalam server Discord.',
            ephemeral: true
        });
    }

    // ==================== SETUP (MOD/ADMIN) ====================
    if (subcommand === 'setup') {
        if (!hasModPermission(member)) {
            return sendReply(ctx, isInteraction, {
                content: '❌ **Akses Ditolak!** Hanya **Moderator** (Manage Channels) atau **Administrator** yang dapat melakukan setup TempVoice.',
                ephemeral: true
            });
        }

        const botMember = guild.members.me || await guild.members.fetchMe().catch(() => null);
        if (!botMember || !botMember.permissions.has(PermissionFlagsBits.ManageChannels) || !botMember.permissions.has(PermissionFlagsBits.MoveMembers)) {
            return sendReply(ctx, isInteraction, {
                content: '❌ Bot memerlukan izin **Manage Channels**, **Manage Roles**, dan **Move Members** untuk menjalankan TempVoice!',
                ephemeral: true
            });
        }

        const hubName = (params.nama || '').trim();
        if (!hubName || hubName.length > 100) {
            return sendReply(ctx, isInteraction, {
                content: `⚠️ Masukkan nama voice hub yang valid (1–100 karakter).\nContoh: \`${prefix}tv setup ➕ Buat Voice | Voice Channels\``,
                ephemeral: true
            });
        }

        if (isInteraction && !ctx.deferred) {
            await ctx.deferReply();
        }

        const categoryChannel = params.category || null;
        const hubChannel = await guild.channels.create({
            name: hubName,
            type: ChannelType.GuildVoice,
            parent: categoryChannel ? categoryChannel.id : undefined,
            reason: `TempVoice Hub dibuat oleh ${user.tag}`
        });

        setHubConfig(guild.id, hubChannel.id, categoryChannel ? categoryChannel.id : null);

        const embed = new EmbedBuilder()
            .setColor(0x57F287)
            .setTitle('✅ TempVoice Hub Berhasil Dibuat!')
            .setDescription(
                `Member yang bergabung ke <#${hubChannel.id}> akan otomatis dibuatkan voice channel pribadi dan langsung dipindahkan ke sana.`
            )
            .addFields(
                { name: '🔊 Voice Hub', value: `<#${hubChannel.id}> (\`${hubChannel.id}\`)`, inline: true },
                { name: '📁 Kategori', value: categoryChannel ? `**${categoryChannel.name}**` : '*Root (Tanpa Kategori)*', inline: true },
                {
                    name: 'ℹ️ Catatan Penting',
                    value: 'Bot melacak hub berdasarkan **Channel ID**, jadi kamu bebas mengubah nama atau memindahkan posisi channel ini kapan saja tanpa merusak fungsinya.'
                }
            );

        return sendReply(ctx, isInteraction, { embeds: [embed] });
    }

    // ==================== UNSET (MOD/ADMIN) ====================
    if (subcommand === 'unset') {
        if (!hasModPermission(member)) {
            return sendReply(ctx, isInteraction, {
                content: '❌ **Akses Ditolak!** Hanya **Moderator** atau **Administrator** yang dapat menonaktifkan konfigurasi TempVoice Hub.',
                ephemeral: true
            });
        }

        const cfg = getGuildConfig(guild.id);
        if (!cfg.hubChannelId) {
            return sendReply(ctx, isInteraction, {
                content: 'ℹ️ Server ini belum memiliki TempVoice Hub yang terdaftar.',
                ephemeral: true
            });
        }

        const oldHubId = cfg.hubChannelId;
        clearHubConfig(guild.id);

        return sendReply(ctx, isInteraction, {
            content: `🧹 Konfigurasi TempVoice Hub (<#${oldHubId}> / \`${oldHubId}\`) telah dihapus dari sistem bot. *(Channel Discord tidak dihapus otomatis jika masih ingin kamu simpan/hapus manual).*`
        });
    }

    // ==================== INFO / STATUS ====================
    if (subcommand === 'info' || subcommand === 'status') {
        const cfg = getGuildConfig(guild.id);
        const hubCh = cfg.hubChannelId ? guild.channels.cache.get(cfg.hubChannelId) : null;
        const ownedRes = await resolveOwnedTempVoice(guild, member, currentChannelId);

        const embed = new EmbedBuilder()
            .setColor(0x5865F2)
            .setTitle('🎙️ Status TempVoice')
            .addFields({
                name: '🔊 Voice Hub Server',
                value: cfg.hubChannelId
                    ? (hubCh ? `<#${hubCh.id}> (\`${hubCh.id}\`)` : `\`${cfg.hubChannelId}\` *(channel tidak ditemukan)*`)
                    : '*Belum diatur. Gunakan `/tempvoice setup`*'
            });

        if (ownedRes.room && ownedRes.channel) {
            const r = ownedRes.room;
            const ch = ownedRes.channel;
            embed.addFields({
                name: '🎧 TempVoice Aktif Kamu',
                value:
                    `• **Channel:** <#${ch.id}> (**${ch.name}**)\n` +
                    `• **Mode:** ${r.isPrivate ? '🔒 Private' : '🌐 Public'}\n` +
                    (r.roleId ? `• **Role Akses:** <@&${r.roleId}>\n` : '') +
                    `• **Batas Member:** ${ch.userLimit === 0 ? 'Tanpa batas' : `${ch.userLimit} member`}\n` +
                    `• **Terhubung Saat Ini:** ${ch.members.size} member`
            });
        } else {
            embed.addFields({
                name: '🎧 TempVoice Aktif Kamu',
                value: '*Kamu belum memiliki TempVoice aktif saat ini.*'
            });
        }

        return sendReply(ctx, isInteraction, { embeds: [embed], ephemeral: true });
    }

    // ==================== HELP ====================
    if (subcommand === 'help') {
        return sendReply(ctx, isInteraction, {
            embeds: [buildTempVoiceHelpEmbed(prefix)],
            ephemeral: true
        });
    }

    // ==================== MEMBER COMMANDS (MEMBUTUHKAN TEMPVOICE AKTIF) ====================
    const { room, channel, error } = await resolveOwnedTempVoice(guild, member, currentChannelId);
    if (error) {
        return sendReply(ctx, isInteraction, { content: error, ephemeral: true });
    }

    // 1. RENAME
    if (subcommand === 'rename') {
        const newName = (params.nama || '').trim();
        if (!newName || newName.length > 100) {
            return sendReply(ctx, isInteraction, {
                content: `⚠️ Masukkan nama baru yang valid (1–100 karakter). Contoh: \`${prefix}tv rename Mabar Santai\``,
                ephemeral: true
            });
        }

        await channel.setName(newName, `TempVoice renamed by ${user.tag}`);
        return sendReply(ctx, isInteraction, {
            content: `✏️ Nama voice channel berhasil diubah menjadi **${newName}** (<#${channel.id}>).`
        });
    }

    // 2. LIMIT
    if (subcommand === 'limit') {
        const limitNum = params.jumlah;
        if (limitNum === null || limitNum === undefined || Number.isNaN(limitNum) || limitNum < 0 || limitNum > 99) {
            return sendReply(ctx, isInteraction, {
                content: `⚠️ Masukkan batas jumlah member antara **0** sampai **99** (\`0\` = tanpa batas).\nContoh: \`${prefix}tv limit 5\``,
                ephemeral: true
            });
        }

        await channel.setUserLimit(limitNum, `TempVoice limit updated by ${user.tag}`);
        return sendReply(ctx, isInteraction, {
            content: limitNum === 0
                ? `👥 Batas member <#${channel.id}> dihapus (**tanpa batas**).`
                : `👥 Batas member <#${channel.id}> diatur menjadi maksimal **${limitNum} member**.`
        });
    }

    // 3. PUBLIC
    if (subcommand === 'public') {
        if (isInteraction && !ctx.deferred) await ctx.deferReply();
        const res = await setRoomPublic(guild, room, channel, member);
        if (res.error) {
            return sendReply(ctx, isInteraction, { content: res.error, ephemeral: true });
        }
        return sendReply(ctx, isInteraction, {
            content: `🌐 <#${channel.id}> sekarang berstatus **Public**! Semua member dapat melihat dan bergabung.`
        });
    }

    // 4. PRIVATE
    if (subcommand === 'private') {
        if (isInteraction && !ctx.deferred) await ctx.deferReply();
        const res = await setRoomPrivate(guild, room, channel, member, params.members || '');
        if (res.error) {
            return sendReply(ctx, isInteraction, { content: res.error, ephemeral: true });
        }

        const lines = [
            `🔒 <#${channel.id}> sekarang berstatus **Private** dengan role <@&${res.role.id}>!`,
            `• Pemilik (<@${room.ownerId}>) otomatis mendapatkan akses.`
        ];
        if (res.addedUsers.length > 0) {
            lines.push(`• **Diundang (${res.addedUsers.length}):** ${formatMemberMentions(res.addedUsers)}`);
        }
        if (res.failedIds.length > 0) {
            lines.push(`• **Gagal ditambahkan:** ${res.failedIds.map(id => `\`${id}\``).join(', ')}`);
        }
        lines.push(`💡 Gunakan dropdown di bawah atau perintah \`${prefix}tv invite @member ...\` untuk menambah member lain **tanpa batas jumlah**.`);

        return sendReply(ctx, isInteraction, {
            content: lines.join('\n'),
            components: [buildTempVoiceInviteSelectRow(channel.id)]
        });
    }

    // 5. INVITE / ADD
    if (subcommand === 'invite' || subcommand === 'add') {
        if (!room.isPrivate || !room.roleId) {
            return sendReply(ctx, isInteraction, {
                content: `ℹ️ Voice channel ini sedang dalam mode **Public**. Ubah ke **Private** terlebih dahulu dengan \`/tempvoice private\` atau \`${prefix}tv private\`.`,
                ephemeral: true
            });
        }

        const role = guild.roles.cache.get(room.roleId) || await guild.roles.fetch(room.roleId).catch(() => null);
        if (!role) {
            return sendReply(ctx, isInteraction, {
                content: '❌ Role private TempVoice tidak ditemukan. Coba jalankan `private` ulang.',
                ephemeral: true
            });
        }

        const invitedIds = parseUserIdsFromText(params.members || '');
        if (invitedIds.length === 0) {
            return sendReply(ctx, isInteraction, {
                content: `➕ Pilih member yang ingin diundang ke <#${channel.id}> lewat menu di bawah *(bisa pilih hingga 25 per batch dan diulang tanpa batas)*, atau ketik \`${prefix}tv invite @user1 @user2 ...\`:`,
                components: [buildTempVoiceInviteSelectRow(channel.id)],
                ephemeral: isInteraction
            });
        }

        if (isInteraction && !ctx.deferred) await ctx.deferReply();
        const { addedUsers, alreadyInUsers, failedIds } = await addMembersToPrivateRoom(
            guild,
            role,
            invitedIds,
            room.ownerId
        );

        const lines = [];
        if (addedUsers.length > 0) {
            lines.push(`✅ **Berhasil ditambahkan ke <#${channel.id}> (${addedUsers.length}):** ${formatMemberMentions(addedUsers)}`);
        }
        if (alreadyInUsers.length > 0) {
            lines.push(`ℹ️ **Sudah memiliki akses (${alreadyInUsers.length}):** ${formatMemberMentions(alreadyInUsers)}`);
        }
        if (failedIds.length > 0) {
            lines.push(`⚠️ **Gagal ditambahkan (${failedIds.length}):** ${failedIds.map(id => `\`${id}\``).join(', ')}`);
        }
        if (lines.length === 0) {
            lines.push('ℹ️ Tidak ada member baru yang ditambahkan.');
        }

        return sendReply(ctx, isInteraction, { content: lines.join('\n') });
    }

    // 6. REMOVE / KICK
    if (subcommand === 'remove' || subcommand === 'kick') {
        const targetIds = parseUserIdsFromText(params.members || '');
        if (targetIds.length === 0) {
            return sendReply(ctx, isInteraction, {
                content: `⚠️ Mention atau masukkan ID member yang ingin dicabut aksesnya!\nContoh: \`${prefix}tv remove @user1 @user2\``,
                ephemeral: true
            });
        }

        if (isInteraction && !ctx.deferred) await ctx.deferReply();
        const { removedUsers, failedIds } = await removeMembersFromTempVoice(guild, room, channel, targetIds);

        const lines = [];
        if (removedUsers.length > 0) {
            lines.push(`🚫 **Akses dicabut & dikeluarkan (${removedUsers.length}):** ${formatMemberMentions(removedUsers)}`);
        }
        if (failedIds.length > 0) {
            lines.push(`⚠️ **Gagal diproses (${failedIds.length}):** ${failedIds.map(id => `\`${id}\``).join(', ')}`);
        }
        if (lines.length === 0) {
            lines.push('ℹ️ Tidak ada member yang dapat diproses (pemilik channel tidak bisa dihapus).');
        }

        return sendReply(ctx, isInteraction, { content: lines.join('\n') });
    }

    // 7. DELETE (Jeda 10 detik + tombol Cancel)
    if (subcommand === 'delete') {
        const { embed, components, setUpdater } = scheduleDelayedDelete(guild, room, channel, member);

        const sent = await sendReply(ctx, isInteraction, {
            embeds: [embed],
            components
        });

        setUpdater(async (payload) => {
            if (isInteraction) {
                return ctx.editReply(payload);
            }
            if (sent && typeof sent.edit === 'function') {
                return sent.edit(payload);
            }
            return null;
        });

        return sent;
    }

    return sendReply(ctx, isInteraction, {
        embeds: [buildTempVoiceHelpEmbed(prefix)],
        ephemeral: true
    });
}

/**
 * Handler untuk Prefix Commands: [prefix]tempvoice ... atau [prefix]tv ...
 */
async function handleTempVoicePrefix(message, prefix, alias = 'tempvoice') {
    const content = message.content.trim();
    const rawArgs = content.slice(prefix.length + alias.length).trim();

    if (!rawArgs) {
        return message.reply({ embeds: [buildTempVoiceHelpEmbed(prefix)] });
    }

    const firstSpace = rawArgs.indexOf(' ');
    const subcommand = (firstSpace === -1 ? rawArgs : rawArgs.slice(0, firstSpace)).toLowerCase();
    const rest = firstSpace === -1 ? '' : rawArgs.slice(firstSpace + 1).trim();

    if (subcommand === 'setup') {
        const pipeIdx = rest.indexOf('|');
        let nama = rest;
        let category = null;
        if (pipeIdx !== -1) {
            nama = rest.slice(0, pipeIdx).trim();
            const catInput = rest.slice(pipeIdx + 1).trim();
            if (catInput) {
                category = resolveCategoryFromText(message.guild, catInput);
                if (!category) {
                    return message.reply(`⚠️ Kategori \`${catInput}\` tidak ditemukan di server ini. Pastikan nama atau ID kategori benar.`);
                }
            }
        }
        return executeAction(message, false, 'setup', { nama, category }, prefix);
    }

    if (subcommand === 'rename') {
        return executeAction(message, false, 'rename', { nama: rest }, prefix);
    }

    if (subcommand === 'limit') {
        const parsed = rest === '' ? NaN : parseInt(rest, 10);
        return executeAction(message, false, 'limit', { jumlah: parsed }, prefix);
    }

    if (['private', 'invite', 'add', 'remove', 'kick'].includes(subcommand)) {
        return executeAction(message, false, subcommand, { members: rest }, prefix);
    }

    if (['public', 'delete', 'unset', 'info', 'status', 'help'].includes(subcommand)) {
        return executeAction(message, false, subcommand, {}, prefix);
    }

    return message.reply({ embeds: [buildTempVoiceHelpEmbed(prefix)] });
}

module.exports = {
    data: new SlashCommandBuilder()
        .setName('tempvoice')
        .setDescription('Kelola sistem TempVoice (Buat hub & atur voice channel pribadimu)')
        .addSubcommand(sub =>
            sub.setName('setup')
                .setDescription('Buat Voice Hub TempVoice baru (Khusus Moderator/Admin)')
                .addStringOption(opt =>
                    opt.setName('nama')
                        .setDescription('Nama voice channel hub (bisa diubah kapan saja nanti)')
                        .setRequired(true)
                        .setMaxLength(100)
                )
                .addChannelOption(opt =>
                    opt.setName('kategori')
                        .setDescription('Kategori tempat Voice Hub & TempVoice dibuat (opsional)')
                        .addChannelTypes(ChannelType.GuildCategory)
                        .setRequired(false)
                )
        )
        .addSubcommand(sub =>
            sub.setName('unset')
                .setDescription('Hapus konfigurasi Voice Hub TempVoice dari bot (Khusus Moderator/Admin)')
        )
        .addSubcommand(sub =>
            sub.setName('rename')
                .setDescription('Ganti nama TempVoice channel milikmu')
                .addStringOption(opt =>
                    opt.setName('nama')
                        .setDescription('Nama baru untuk voice channel')
                        .setRequired(true)
                        .setMaxLength(100)
                )
        )
        .addSubcommand(sub =>
            sub.setName('limit')
                .setDescription('Atur batas jumlah member di TempVoice channel milikmu')
                .addIntegerOption(opt =>
                    opt.setName('jumlah')
                        .setDescription('Jumlah maksimal member (0 = tanpa batas, maks 99)')
                        .setRequired(true)
                        .setMinValue(0)
                        .setMaxValue(99)
                )
        )
        .addSubcommand(sub =>
            sub.setName('public')
                .setDescription('Ubah TempVoice menjadi Public (terbuka untuk semua member)')
        )
        .addSubcommand(sub =>
            sub.setName('private')
                .setDescription('Ubah TempVoice menjadi Private dengan sistem role')
                .addStringOption(opt =>
                    opt.setName('members')
                        .setDescription('Mention atau ID member yang langsung diundang (tanpa batas jumlah)')
                        .setRequired(false)
                )
        )
        .addSubcommand(sub =>
            sub.setName('invite')
                .setDescription('Undang member lain ke Private TempVoice (tanpa batas jumlah)')
                .addStringOption(opt =>
                    opt.setName('members')
                        .setDescription('Mention atau ID member (kosongkan untuk memilih lewat menu)')
                        .setRequired(false)
                )
        )
        .addSubcommand(sub =>
            sub.setName('remove')
                .setDescription('Cabut akses & keluarkan member dari Private TempVoice')
                .addStringOption(opt =>
                    opt.setName('members')
                        .setDescription('Mention atau ID member yang ingin dicabut aksesnya')
                        .setRequired(true)
                )
        )
        .addSubcommand(sub =>
            sub.setName('delete')
                .setDescription('Hapus TempVoice channel milikmu beserta role & datanya')
        )
        .addSubcommand(sub =>
            sub.setName('info')
                .setDescription('Lihat status Voice Hub dan TempVoice milikmu')
        ),

    async execute(interaction) {
        const subcommand = interaction.options.getSubcommand();
        const params = {
            nama: interaction.options.getString('nama'),
            category: interaction.options.getChannel('kategori'),
            jumlah: interaction.options.getInteger('jumlah'),
            members: interaction.options.getString('members')
        };

        const storage = require('../utils/storage');
        const prefix = storage.getGuildPrefix(interaction.guildId);
        return executeAction(interaction, true, subcommand, params, prefix);
    },

    handleTempVoicePrefix
};