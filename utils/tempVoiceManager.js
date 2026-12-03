const fs = require('fs');
const path = require('path');
const {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    ChannelType,
    EmbedBuilder,
    PermissionFlagsBits,
    UserSelectMenuBuilder
} = require('discord.js');
const {
    parseUserIdsFromText,
    addMembersToPrivateRoom,
    formatMemberMentions
} = require('./privateRoomHelper');

const DATA_DIR = path.join(__dirname, '..', 'data');
const TEMPVOICE_FILE = path.join(DATA_DIR, 'tempvoice.json');
const EMPTY_TIMEOUT_MS = 10 * 60 * 1000; // 10 menit
const DELETE_DELAY_MS = 10 * 1000; // 10 detik jeda sebelum hapus manual
const INVITE_SELECT_PREFIX = 'tempvoice_invite_select:';
const DELETE_CANCEL_PREFIX = 'tempvoice_delete_cancel:';

// Timer penghapusan otomatis untuk channel yang kosong (channelId -> Timeout)
const emptyTimers = new Map();
// Timer penghapusan manual dengan jeda 10 detik (channelId -> { timer, deleteTimestamp, actorId, guild, updateMessage })
const pendingDeletes = new Map();
// Mencegah race condition saat member join hub berkali-kali dengan cepat
const creatingForUser = new Set();

function ensureStorage() {
    if (!fs.existsSync(DATA_DIR)) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    if (!fs.existsSync(TEMPVOICE_FILE)) {
        fs.writeFileSync(TEMPVOICE_FILE, JSON.stringify({ guilds: {} }, null, 2), 'utf8');
    }
}

function readAll() {
    ensureStorage();
    try {
        const parsed = JSON.parse(fs.readFileSync(TEMPVOICE_FILE, 'utf8'));
        return parsed && typeof parsed.guilds === 'object' ? parsed : { guilds: {} };
    } catch (err) {
        console.error('[TEMPVOICE] Error membaca tempvoice.json:', err);
        return { guilds: {} };
    }
}

function writeAll(data) {
    ensureStorage();
    fs.writeFileSync(TEMPVOICE_FILE, JSON.stringify(data, null, 2), 'utf8');
}

function getGuildConfig(guildId) {
    if (!guildId) return { hubChannelId: null, categoryId: null, rooms: {} };
    const data = readAll();
    const guildData = data.guilds[guildId];
    if (!guildData) {
        return { hubChannelId: null, categoryId: null, rooms: {} };
    }
    return {
        hubChannelId: guildData.hubChannelId || null,
        categoryId: guildData.categoryId || null,
        rooms: guildData.rooms && typeof guildData.rooms === 'object' ? guildData.rooms : {}
    };
}

function setHubConfig(guildId, hubChannelId, categoryId = null) {
    const data = readAll();
    const existing = getGuildConfig(guildId);
    data.guilds[guildId] = {
        hubChannelId,
        categoryId,
        rooms: existing.rooms
    };
    writeAll(data);
    return data.guilds[guildId];
}

function clearHubConfig(guildId) {
    const data = readAll();
    if (!data.guilds[guildId]) return false;
    data.guilds[guildId].hubChannelId = null;
    data.guilds[guildId].categoryId = null;
    writeAll(data);
    return true;
}

function getRoom(guildId, channelId) {
    const cfg = getGuildConfig(guildId);
    return cfg.rooms[channelId] || null;
}

function saveRoom(guildId, roomData) {
    const data = readAll();
    if (!data.guilds[guildId]) {
        data.guilds[guildId] = { hubChannelId: null, categoryId: null, rooms: {} };
    }
    if (!data.guilds[guildId].rooms) {
        data.guilds[guildId].rooms = {};
    }
    data.guilds[guildId].rooms[roomData.channelId] = roomData;
    writeAll(data);
    return roomData;
}

function deleteRoomRecord(guildId, channelId) {
    const data = readAll();
    const guildData = data.guilds[guildId];
    if (!guildData || !guildData.rooms || !guildData.rooms[channelId]) return null;
    const removed = guildData.rooms[channelId];
    delete guildData.rooms[channelId];
    writeAll(data);
    return removed;
}

function findRoomByOwner(guildId, ownerId) {
    const cfg = getGuildConfig(guildId);
    return Object.values(cfg.rooms).find(r => r.ownerId === ownerId) || null;
}

function getLowestAvailableTempVoiceNumber(guild) {
    const usedNumbers = new Set();
    guild.roles.cache.forEach(role => {
        const match = role.name.match(/^tempvoice-(\d+)$/i);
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

function cancelEmptyCleanup(guildId, channelId) {
    const existingTimer = emptyTimers.get(channelId);
    if (existingTimer) {
        clearTimeout(existingTimer);
        emptyTimers.delete(channelId);
    }

    const room = getRoom(guildId, channelId);
    if (room && room.emptySince) {
        room.emptySince = null;
        saveRoom(guildId, room);
    }
}

function cancelDelayedDelete(channelId) {
    const pending = pendingDeletes.get(channelId);
    if (!pending) return false;

    clearTimeout(pending.timer);
    pendingDeletes.delete(channelId);
    return true;
}

async function cleanupRoom(guild, channelId, reason = 'TempVoice dihapus') {
    const existingTimer = emptyTimers.get(channelId);
    if (existingTimer) {
        clearTimeout(existingTimer);
        emptyTimers.delete(channelId);
    }

    cancelDelayedDelete(channelId);

    if (!guild) return false;
    const room = deleteRoomRecord(guild.id, channelId);
    if (!room) return false;

    if (room.roleId) {
        const role = guild.roles.cache.get(room.roleId) || await guild.roles.fetch(room.roleId).catch(() => null);
        if (role) {
            await role.delete(reason).catch(err => {
                console.warn(`[TEMPVOICE] Gagal menghapus role ${room.roleId}:`, err.message);
            });
        }
    }

    const channel = guild.channels.cache.get(channelId) || await guild.channels.fetch(channelId).catch(() => null);
    if (channel) {
        await channel.delete(reason).catch(err => {
            console.warn(`[TEMPVOICE] Gagal menghapus channel ${channelId}:`, err.message);
        });
    }

    return true;
}

function scheduleEmptyCleanup(guild, channelId, delayMs = EMPTY_TIMEOUT_MS) {
    if (!guild || !channelId) return;

    const existingTimer = emptyTimers.get(channelId);
    if (existingTimer) {
        clearTimeout(existingTimer);
    }

    const room = getRoom(guild.id, channelId);
    if (!room) return;

    if (!room.emptySince) {
        room.emptySince = Date.now();
        saveRoom(guild.id, room);
    }

    const safeDelay = Math.max(1000, delayMs);
    const timer = setTimeout(async () => {
        emptyTimers.delete(channelId);
        try {
            const channel = guild.channels.cache.get(channelId) || await guild.channels.fetch(channelId).catch(() => null);
            if (channel && channel.members && channel.members.size > 0) {
                cancelEmptyCleanup(guild.id, channelId);
                return;
            }
            await cleanupRoom(guild, channelId, 'TempVoice kosong selama 10 menit (auto-cleanup)');
            console.log(`[TEMPVOICE] Auto-deleted empty channel ${channelId} in guild ${guild.name}`);
        } catch (err) {
            console.error(`[TEMPVOICE] Error saat auto-cleanup channel ${channelId}:`, err);
        }
    }, safeDelay);

    emptyTimers.set(channelId, timer);
}

/**
 * Buat tombol Cancel untuk menunda/membatalkan penghapusan TempVoice.
 * @param {string} channelId
 * @param {boolean} [disabled=false]
 * @returns {ActionRowBuilder}
 */
function buildDeleteCancelRow(channelId, disabled = false) {
    return new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`${DELETE_CANCEL_PREFIX}${channelId}`)
            .setLabel('Batalkan Penghapusan')
            .setEmoji('✖️')
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(disabled)
    );
}

/**
 * Jadwalkan penghapusan TempVoice dengan jeda waktu 10 detik dan tombol Cancel.
 * @param {import('discord.js').Guild} guild
 * @param {object} room
 * @param {import('discord.js').VoiceChannel} channel
 * @param {import('discord.js').GuildMember} actorMember
 * @param {object} [options]
 * @param {number} [options.delayMs=10000]
 * @param {(payload: object) => Promise<any>} [options.updateMessage]
 * @returns {{ alreadyPending: boolean, deleteTimestamp: number, embed: EmbedBuilder, components: ActionRowBuilder[], setUpdater: (fn: (payload: object) => Promise<any>) => void }}
 */
function scheduleDelayedDelete(guild, room, channel, actorMember, options = {}) {
    const channelId = channel.id;
    const delayMs = typeof options.delayMs === 'number' ? Math.max(1000, options.delayMs) : DELETE_DELAY_MS;

    if (pendingDeletes.has(channelId)) {
        const existing = pendingDeletes.get(channelId);
        const tsSeconds = Math.floor(existing.deleteTimestamp / 1000);
        const alreadyEmbed = new EmbedBuilder()
            .setColor(0xFEE75C)
            .setTitle('⏳ Penghapusan Sudah Dijadwalkan')
            .setDescription(
                `TempVoice **${channel.name}** sudah dalam antrean penghapusan (<t:${tsSeconds}:R>).\n` +
                'Klik tombol **Batalkan Penghapusan** di bawah jika ingin membatalkannya.'
            )
            .setTimestamp();

        return {
            alreadyPending: true,
            deleteTimestamp: existing.deleteTimestamp,
            embed: alreadyEmbed,
            components: [buildDeleteCancelRow(channelId)],
            setUpdater: (fn) => {
                if (typeof fn === 'function') existing.updateMessage = fn;
            }
        };
    }

    const deleteTimestamp = Date.now() + delayMs;
    const tsSeconds = Math.floor(deleteTimestamp / 1000);

    const pendingRecord = {
        timer: null,
        deleteTimestamp,
        actorId: actorMember.id,
        guild,
        channelName: channel.name,
        updateMessage: typeof options.updateMessage === 'function' ? options.updateMessage : null
    };

    const embed = new EmbedBuilder()
        .setColor(0xED4245)
        .setTitle('🗑️ Menghapus TempVoice...')
        .setDescription(
            `TempVoice **${channel.name}** akan dihapus <t:${tsSeconds}:R> (10 detik).\n` +
            `Diminta oleh <@${actorMember.id}>.\n\n` +
            'Klik tombol **Batalkan Penghapusan** di bawah jika berubah pikiran.'
        )
        .setTimestamp();

    pendingRecord.timer = setTimeout(async () => {
        const current = pendingDeletes.get(channelId);
        if (!current) return;
        pendingDeletes.delete(channelId);

        try {
            const deleted = await cleanupRoom(
                guild,
                channelId,
                `TempVoice dihapus oleh ${actorMember.user.tag} setelah jeda 10 detik`
            );

            if (typeof current.updateMessage === 'function') {
                const doneEmbed = new EmbedBuilder()
                    .setColor(deleted ? 0x57F287 : 0x99AAB5)
                    .setTitle(deleted ? '✅ TempVoice Dihapus' : '⚠️ TempVoice Tidak Ditemukan')
                    .setDescription(
                        deleted
                            ? `TempVoice **${current.channelName}** beserta role privatnya telah dihapus.`
                            : `TempVoice **${current.channelName}** sudah tidak ditemukan.`
                    )
                    .setTimestamp();

                await current.updateMessage({
                    embeds: [doneEmbed],
                    components: [buildDeleteCancelRow(channelId, true)]
                }).catch(() => {});
            }
        } catch (err) {
            console.error(`[TEMPVOICE] Error saat delayed delete channel ${channelId}:`, err);
        }
    }, delayMs);

    pendingDeletes.set(channelId, pendingRecord);

    return {
        alreadyPending: false,
        deleteTimestamp,
        embed,
        components: [buildDeleteCancelRow(channelId)],
        setUpdater: (fn) => {
            if (typeof fn === 'function') pendingRecord.updateMessage = fn;
        }
    };
}

/**
 * Inisialisasi TempVoice saat bot ready: bersihkan data yatim & lanjutkan timer kosong.
 */
async function initTempVoice(client) {
    const data = readAll();
    const guildIds = Object.keys(data.guilds);

    for (const guildId of guildIds) {
        const guild = client.guilds.cache.get(guildId) || await client.guilds.fetch(guildId).catch(() => null);
        if (!guild) continue;

        const cfg = getGuildConfig(guildId);
        for (const [channelId, room] of Object.entries(cfg.rooms)) {
            const channel = guild.channels.cache.get(channelId) || await guild.channels.fetch(channelId).catch(() => null);
            if (!channel) {
                await cleanupRoom(guild, channelId, 'TempVoice tidak ditemukan saat startup');
                continue;
            }

            if (channel.members.size === 0) {
                const elapsed = room.emptySince ? Date.now() - room.emptySince : 0;
                const remaining = EMPTY_TIMEOUT_MS - elapsed;
                if (remaining <= 0) {
                    await cleanupRoom(guild, channelId, 'TempVoice kosong melebihi 10 menit saat startup');
                } else {
                    scheduleEmptyCleanup(guild, channelId, remaining);
                }
            } else if (room.emptySince) {
                cancelEmptyCleanup(guild.id, channelId);
            }
        }
    }
}

/**
 * Tangani perpindahan voice channel member (join hub -> buat & pindahkan, leave -> cek 10 menit kosong).
 */
async function handleVoiceStateUpdate(oldState, newState) {
    const guild = newState.guild || oldState.guild;
    if (!guild) return;

    // 1. Jika meninggalkan channel TempVoice, cek apakah sekarang kosong
    if (oldState.channelId && oldState.channelId !== newState.channelId) {
        const leftRoom = getRoom(guild.id, oldState.channelId);
        if (leftRoom) {
            const leftChannel = oldState.channel || guild.channels.cache.get(oldState.channelId);
            if (!leftChannel) {
                await cleanupRoom(guild, oldState.channelId, 'TempVoice channel sudah tidak ada');
            } else if (leftChannel.members.size === 0) {
                scheduleEmptyCleanup(guild, oldState.channelId, EMPTY_TIMEOUT_MS);
            }
        }
    }

    // 2. Jika masuk ke channel TempVoice yang sudah ada, batalkan timer kosong
    if (newState.channelId && newState.channelId !== oldState.channelId) {
        const joinedRoom = getRoom(guild.id, newState.channelId);
        if (joinedRoom) {
            cancelEmptyCleanup(guild.id, newState.channelId);
        }
    }

    // 3. Jika member (non-bot) masuk ke Hub TempVoice, buat & pindahkan ke voice channel pribadinya
    const member = newState.member;
    if (!member || member.user.bot || !newState.channelId) return;

    const cfg = getGuildConfig(guild.id);
    if (!cfg.hubChannelId || newState.channelId !== cfg.hubChannelId) return;

    const lockKey = `${guild.id}:${member.id}`;
    if (creatingForUser.has(lockKey)) return;
    creatingForUser.add(lockKey);

    try {
        // Jika member sudah punya TempVoice aktif, pindahkan ke channel tersebut
        const existingRoom = findRoomByOwner(guild.id, member.id);
        if (existingRoom) {
            const existingChannel = guild.channels.cache.get(existingRoom.channelId) ||
                await guild.channels.fetch(existingRoom.channelId).catch(() => null);
            if (existingChannel) {
                cancelEmptyCleanup(guild.id, existingChannel.id);
                await member.voice.setChannel(existingChannel, 'Memindahkan ke TempVoice milik member').catch(() => {});
                return;
            }
            // Bersihkan data usang jika channel sudah dihapus
            await cleanupRoom(guild, existingRoom.channelId, 'Membersihkan data TempVoice usang');
        }

        const botMember = guild.members.me || await guild.members.fetchMe().catch(() => null);
        if (!botMember || !botMember.permissions.has(PermissionFlagsBits.ManageChannels) || !botMember.permissions.has(PermissionFlagsBits.MoveMembers)) {
            console.warn(`[TEMPVOICE] Bot kekurangan izin ManageChannels/MoveMembers di guild ${guild.name}`);
            return;
        }

        const hubChannel = newState.channel;
        const parentId = hubChannel?.parentId || cfg.categoryId || undefined;
        const defaultName = `🔊 ${member.displayName}`.slice(0, 100);

        const voiceChannel = await guild.channels.create({
            name: defaultName,
            type: ChannelType.GuildVoice,
            parent: parentId,
            permissionOverwrites: [
                {
                    id: member.id,
                    allow: [
                        PermissionFlagsBits.ViewChannel,
                        PermissionFlagsBits.Connect,
                        PermissionFlagsBits.Speak,
                        PermissionFlagsBits.Stream,
                        PermissionFlagsBits.ManageChannels,
                        PermissionFlagsBits.MoveMembers
                    ]
                },
                {
                    id: guild.client.user.id,
                    allow: [
                        PermissionFlagsBits.ViewChannel,
                        PermissionFlagsBits.Connect,
                        PermissionFlagsBits.Speak,
                        PermissionFlagsBits.ManageChannels,
                        PermissionFlagsBits.ManageRoles,
                        PermissionFlagsBits.MoveMembers
                    ]
                }
            ],
            reason: `TempVoice dibuat untuk ${member.user.tag}`
        });

        saveRoom(guild.id, {
            channelId: voiceChannel.id,
            ownerId: member.id,
            isPrivate: false,
            roleId: null,
            roleName: null,
            roomNumber: null,
            createdAt: new Date().toISOString(),
            emptySince: null
        });

        try {
            await member.voice.setChannel(voiceChannel, 'Memindahkan member ke TempVoice baru');
        } catch (moveErr) {
            console.warn(`[TEMPVOICE] Gagal memindahkan ${member.user.tag} ke ${voiceChannel.id}:`, moveErr.message);
            if (voiceChannel.members.size === 0) {
                scheduleEmptyCleanup(guild, voiceChannel.id, EMPTY_TIMEOUT_MS);
            }
        }

        // Kirim panduan kontrol singkat ke text-in-voice channel
        const guideEmbed = new EmbedBuilder()
            .setColor(0x5865F2)
            .setTitle('🎙️ TempVoice Siap Digunakan!')
            .setDescription(
                `Halo <@${member.id}>! Ini adalah voice channel pribadimu.\n` +
                `Kamu punya kontrol penuh menggunakan perintah slash \`/tempvoice\` atau prefix \`!tv\` / \`!tempvoice\`:\n\n` +
                `• \`rename <nama>\` — Ganti nama voice channel\n` +
                `• \`limit <0-99>\` — Atur batas maksimal member (\`0\` = tanpa batas)\n` +
                `• \`private [member]\` / \`public\` — Ubah mode privasi *(mode private membuat role khusus tanpa batas undangan)*\n` +
                `• \`invite <member>\` / \`remove <member>\` — Tambah atau keluarkan akses member\n` +
                `• \`delete\` — Hapus voice channel ini beserta datanya *(jeda 10 detik + tombol batal)*\n\n` +
                `⏱️ *Jika voice channel kosong selama **10 menit**, bot akan otomatis menghapusnya beserta role privatnya.*`
            )
            .setTimestamp();

        await voiceChannel.send({ content: `<@${member.id}>`, embeds: [guideEmbed] }).catch(() => {});
    } catch (err) {
        console.error('[TEMPVOICE] Error saat membuat TempVoice:', err);
    } finally {
        creatingForUser.delete(lockKey);
    }
}

/**
 * Bersihkan data & role jika channel TempVoice atau Hub dihapus manual di Discord.
 */
async function handleChannelDelete(channel) {
    if (!channel || !channel.guild) return;
    const guild = channel.guild;
    const cfg = getGuildConfig(guild.id);

    if (cfg.hubChannelId === channel.id) {
        clearHubConfig(guild.id);
        console.log(`[TEMPVOICE] Hub channel ${channel.id} dihapus di ${guild.name}, konfigurasi hub dibersihkan.`);
        return;
    }

    if (cfg.rooms[channel.id]) {
        await cleanupRoom(guild, channel.id, 'TempVoice channel dihapus manual');
    }
}

/**
 * Cari TempVoice aktif yang berhak dikelola oleh member.
 */
async function resolveOwnedTempVoice(guild, member, currentTextChannelId = null) {
    if (!guild || !member) {
        return { error: '❌ Perintah ini hanya bisa digunakan di dalam server.' };
    }

    const isAdmin =
        member.permissions.has(PermissionFlagsBits.Administrator) ||
        member.permissions.has(PermissionFlagsBits.ManageChannels);

    // Prioritas 1: Voice channel tempat member berada saat ini
    const voiceChannelId = member.voice?.channelId;
    let room = voiceChannelId ? getRoom(guild.id, voiceChannelId) : null;

    // Prioritas 2: Text-in-voice channel tempat perintah dikirim
    if (!room && currentTextChannelId) {
        room = getRoom(guild.id, currentTextChannelId);
    }

    // Prioritas 3: TempVoice yang dimiliki member di server ini
    if (!room) {
        room = findRoomByOwner(guild.id, member.id);
    }

    if (!room) {
        return {
            error: '❌ Kamu tidak memiliki atau tidak sedang berada di dalam **TempVoice** aktif.\nJoin ke voice hub terlebih dahulu untuk membuat TempVoice milikmu!'
        };
    }

    if (room.ownerId !== member.id && !isAdmin) {
        return {
            error: `❌ Hanya pemilik voice channel ini (<@${room.ownerId}>) atau Moderator/Admin yang dapat mengubah pengaturannya.`
        };
    }

    const channel = guild.channels.cache.get(room.channelId) ||
        await guild.channels.fetch(room.channelId).catch(() => null);

    if (!channel) {
        await cleanupRoom(guild, room.channelId, 'Channel TempVoice sudah tidak ada');
        return { error: '⚠️ TempVoice channel tersebut sudah tidak ditemukan dan datanya telah dibersihkan.' };
    }

    return { room, channel };
}

/**
 * Ubah TempVoice menjadi Private dengan sistem role (tanpa batas member).
 */
async function setRoomPrivate(guild, room, channel, actorMember, membersInput = '') {
    const botMember = guild.members.me || await guild.members.fetchMe().catch(() => null);
    if (!botMember || !botMember.permissions.has(PermissionFlagsBits.ManageRoles) || !botMember.permissions.has(PermissionFlagsBits.ManageChannels)) {
        return { error: '❌ Bot memerlukan izin **Manage Roles** dan **Manage Channels** untuk mengaktifkan mode private.' };
    }

    let role = null;
    if (room.roleId) {
        role = guild.roles.cache.get(room.roleId) || await guild.roles.fetch(room.roleId).catch(() => null);
    }

    let roomNumber = room.roomNumber;
    let roleName = room.roleName;

    if (!role) {
        roomNumber = getLowestAvailableTempVoiceNumber(guild);
        roleName = `tempvoice-${roomNumber}`;
        role = await guild.roles.create({
            name: roleName,
            color: 0x5865F2,
            mentionable: false,
            reason: `TempVoice private role dibuat oleh ${actorMember.user.tag}`
        });
    }

    // Berikan role ke pemilik channel
    const ownerMember = await guild.members.fetch(room.ownerId).catch(() => null);
    if (ownerMember && !ownerMember.roles.cache.has(role.id)) {
        await ownerMember.roles.add(role).catch(() => {});
    }

    // Berikan role ke semua member yang diundang (tanpa batas jumlah)
    const invitedIds = parseUserIdsFromText(membersInput);
    const { addedUsers, alreadyInUsers, failedIds } = await addMembersToPrivateRoom(
        guild,
        role,
        invitedIds,
        room.ownerId
    );

    // Terapkan permission overwrites private pada voice channel
    await channel.permissionOverwrites.set([
        {
            id: guild.roles.everyone.id,
            deny: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect]
        },
        {
            id: role.id,
            allow: [
                PermissionFlagsBits.ViewChannel,
                PermissionFlagsBits.Connect,
                PermissionFlagsBits.Speak,
                PermissionFlagsBits.Stream
            ]
        },
        {
            id: room.ownerId,
            allow: [
                PermissionFlagsBits.ViewChannel,
                PermissionFlagsBits.Connect,
                PermissionFlagsBits.Speak,
                PermissionFlagsBits.Stream,
                PermissionFlagsBits.ManageChannels,
                PermissionFlagsBits.MoveMembers
            ]
        },
        {
            id: guild.client.user.id,
            allow: [
                PermissionFlagsBits.ViewChannel,
                PermissionFlagsBits.Connect,
                PermissionFlagsBits.Speak,
                PermissionFlagsBits.ManageChannels,
                PermissionFlagsBits.ManageRoles,
                PermissionFlagsBits.MoveMembers
            ]
        }
    ], `TempVoice diubah menjadi Private oleh ${actorMember.user.tag}`);

    room.isPrivate = true;
    room.roleId = role.id;
    room.roleName = roleName;
    room.roomNumber = roomNumber;
    saveRoom(guild.id, room);

    return { role, addedUsers, alreadyInUsers, failedIds };
}

/**
 * Ubah TempVoice menjadi Public dan hapus role privatnya jika ada.
 */
async function setRoomPublic(guild, room, channel, actorMember) {
    const botMember = guild.members.me || await guild.members.fetchMe().catch(() => null);
    if (!botMember || !botMember.permissions.has(PermissionFlagsBits.ManageChannels)) {
        return { error: '❌ Bot memerlukan izin **Manage Channels** untuk mengubah mode ke public.' };
    }

    await channel.permissionOverwrites.set([
        {
            id: guild.roles.everyone.id,
            allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect]
        },
        {
            id: room.ownerId,
            allow: [
                PermissionFlagsBits.ViewChannel,
                PermissionFlagsBits.Connect,
                PermissionFlagsBits.Speak,
                PermissionFlagsBits.Stream,
                PermissionFlagsBits.ManageChannels,
                PermissionFlagsBits.MoveMembers
            ]
        },
        {
            id: guild.client.user.id,
            allow: [
                PermissionFlagsBits.ViewChannel,
                PermissionFlagsBits.Connect,
                PermissionFlagsBits.Speak,
                PermissionFlagsBits.ManageChannels,
                PermissionFlagsBits.ManageRoles,
                PermissionFlagsBits.MoveMembers
            ]
        }
    ], `TempVoice diubah menjadi Public oleh ${actorMember.user.tag}`);

    if (room.roleId) {
        const role = guild.roles.cache.get(room.roleId) || await guild.roles.fetch(room.roleId).catch(() => null);
        if (role) {
            await role.delete(`TempVoice diubah ke Public oleh ${actorMember.user.tag}`).catch(() => {});
        }
    }

    room.isPrivate = false;
    room.roleId = null;
    room.roleName = null;
    room.roomNumber = null;
    saveRoom(guild.id, room);

    return { ok: true };
}

/**
 * Cabut akses member dari Private TempVoice dan putuskan koneksinya jika sedang berada di voice.
 */
async function removeMembersFromTempVoice(guild, room, channel, userIds) {
    const removedUsers = [];
    const failedIds = [];
    const role = room.roleId
        ? (guild.roles.cache.get(room.roleId) || await guild.roles.fetch(room.roleId).catch(() => null))
        : null;

    for (const userId of [...new Set(userIds)]) {
        if (userId === room.ownerId) continue;
        try {
            const targetMember = await guild.members.fetch(userId);
            if (!targetMember) {
                failedIds.push(userId);
                continue;
            }
            if (role && targetMember.roles.cache.has(role.id)) {
                await targetMember.roles.remove(role);
            }
            if (targetMember.voice?.channelId === channel.id) {
                await targetMember.voice.disconnect('Akses TempVoice dicabut oleh pemilik').catch(() => {});
            }
            removedUsers.push(targetMember.user);
        } catch {
            failedIds.push(userId);
        }
    }

    return { removedUsers, failedIds };
}

function buildTempVoiceInviteSelectRow(channelId) {
    const select = new UserSelectMenuBuilder()
        .setCustomId(`${INVITE_SELECT_PREFIX}${channelId}`)
        .setPlaceholder('Pilih hingga 25 member untuk diundang (bisa diulang tanpa batas)')
        .setMinValues(1)
        .setMaxValues(25);

    return new ActionRowBuilder().addComponents(select);
}

/**
 * Tangani interaksi tombol Cancel hapus & dropdown UserSelectMenu untuk TempVoice.
 */
async function handleTempVoiceComponentInteraction(interaction) {
    if (interaction.isButton() && interaction.customId.startsWith(DELETE_CANCEL_PREFIX)) {
        const channelId = interaction.customId.slice(DELETE_CANCEL_PREFIX.length);
        const guild = interaction.guild;
        if (!guild) {
            await interaction.reply({ content: '❌ Perintah ini hanya berlaku di dalam server.', ephemeral: true });
            return true;
        }

        const room = getRoom(guild.id, channelId);
        if (!room) {
            await interaction.reply({
                content: '⚠️ TempVoice ini sudah dihapus atau tidak ditemukan.',
                ephemeral: true
            });
            return true;
        }

        const isAdmin =
            interaction.memberPermissions?.has(PermissionFlagsBits.Administrator) ||
            interaction.memberPermissions?.has(PermissionFlagsBits.ManageChannels);

        if (room.ownerId !== interaction.user.id && !isAdmin) {
            await interaction.reply({
                content: '❌ Hanya pemilik TempVoice atau Admin yang dapat membatalkan penghapusan.',
                ephemeral: true
            });
            return true;
        }

        const cancelled = cancelDelayedDelete(channelId);
        if (!cancelled) {
            await interaction.reply({
                content: '⚠️ Proses penghapusan sudah selesai atau sebelumnya telah dibatalkan.',
                ephemeral: true
            });
            return true;
        }

        const cancelEmbed = new EmbedBuilder()
            .setColor(0x57F287)
            .setTitle('🛑 Penghapusan Dibatalkan')
            .setDescription(`Penghapusan TempVoice telah dibatalkan oleh <@${interaction.user.id}>.`)
            .setTimestamp();

        await interaction.update({
            embeds: [cancelEmbed],
            components: []
        });
        return true;
    }

    if (!interaction.isUserSelectMenu() || !interaction.customId.startsWith(INVITE_SELECT_PREFIX)) {
        return false;
    }

    const channelId = interaction.customId.slice(INVITE_SELECT_PREFIX.length);
    const guild = interaction.guild;
    if (!guild) {
        await interaction.reply({ content: '❌ Perintah ini hanya berlaku di dalam server.', ephemeral: true });
        return true;
    }

    const room = getRoom(guild.id, channelId);
    if (!room || !room.isPrivate || !room.roleId) {
        await interaction.reply({
            content: '⚠️ TempVoice ini sudah tidak dalam mode private atau sudah dihapus.',
            ephemeral: true
        });
        return true;
    }

    const isAdmin =
        interaction.memberPermissions?.has(PermissionFlagsBits.Administrator) ||
        interaction.memberPermissions?.has(PermissionFlagsBits.ManageChannels);

    if (room.ownerId !== interaction.user.id && !isAdmin) {
        await interaction.reply({
            content: '❌ Hanya pemilik TempVoice atau Admin yang dapat mengundang member.',
            ephemeral: true
        });
        return true;
    }

    const role = guild.roles.cache.get(room.roleId) || await guild.roles.fetch(room.roleId).catch(() => null);
    if (!role) {
        await interaction.reply({ content: '❌ Role private TempVoice tidak ditemukan.', ephemeral: true });
        return true;
    }

    await interaction.deferReply({ ephemeral: true });

    const { addedUsers, alreadyInUsers, failedIds } = await addMembersToPrivateRoom(
        guild,
        role,
        interaction.values,
        room.ownerId
    );

    const lines = [];
    if (addedUsers.length > 0) {
        lines.push(`✅ **Berhasil ditambahkan (${addedUsers.length}):** ${formatMemberMentions(addedUsers)}`);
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

    await interaction.editReply({
        content: lines.join('\n')
    });
    return true;
}

module.exports = {
    EMPTY_TIMEOUT_MS,
    DELETE_DELAY_MS,
    getGuildConfig,
    setHubConfig,
    clearHubConfig,
    getRoom,
    findRoomByOwner,
    initTempVoice,
    handleVoiceStateUpdate,
    handleChannelDelete,
    cleanupRoom,
    scheduleDelayedDelete,
    cancelDelayedDelete,
    buildDeleteCancelRow,
    resolveOwnedTempVoice,
    setRoomPrivate,
    setRoomPublic,
    removeMembersFromTempVoice,
    buildTempVoiceInviteSelectRow,
    handleTempVoiceComponentInteraction,
    parseUserIdsFromText,
    addMembersToPrivateRoom,
    formatMemberMentions
};