const fs = require('fs');
const path = require('path');
const { EmbedBuilder, PermissionFlagsBits, Routes } = require('discord.js');
const { validateTargetRole, resolveRoleFromInput } = require('./autoroleManager');

const DATA_DIR = path.join(__dirname, '..', 'data');
const REACTIONROLE_FILE = path.join(DATA_DIR, 'reactionroles.json');

function ensureStorage() {
    if (!fs.existsSync(DATA_DIR)) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    if (!fs.existsSync(REACTIONROLE_FILE)) {
        fs.writeFileSync(REACTIONROLE_FILE, JSON.stringify({ guilds: {} }, null, 2), 'utf8');
    }
}

function readAll() {
    ensureStorage();
    try {
        const parsed = JSON.parse(fs.readFileSync(REACTIONROLE_FILE, 'utf8'));
        return parsed && typeof parsed.guilds === 'object' ? parsed : { guilds: {} };
    } catch {
        return { guilds: {} };
    }
}

function writeAll(data) {
    ensureStorage();
    fs.writeFileSync(REACTIONROLE_FILE, JSON.stringify(data, null, 2), 'utf8');
}

function normalizeUnicodeEmoji(str) {
    return str.replace(/\uFE0F/g, '');
}

function getEmojiKey(emoji) {
    if (!emoji) return null;
    if (emoji.id) return emoji.id;
    if (emoji.name) return normalizeUnicodeEmoji(emoji.name);
    return null;
}

/**
 * Parse input emoji (Unicode atau Custom Emoji) menjadi { key, display, reactTarget }
 */
async function parseEmojiInput(guild, rawInput) {
    if (!rawInput) return null;
    const cleaned = rawInput.trim();
    if (!cleaned) return null;

    // 1. Custom emoji format: <:name:id> atau <a:name:id>
    const customMatch = cleaned.match(/^<(a?):([a-zA-Z0-9_]+):(\d{17,20})>$/);
    if (customMatch) {
        const emojiId = customMatch[3];
        return {
            key: emojiId,
            display: cleaned,
            reactTarget: emojiId
        };
    }

    // 2. Format name:id atau ID angka murni
    const nameIdMatch = cleaned.match(/^(?:[a-zA-Z0-9_]+:)?(\d{17,20})$/);
    if (nameIdMatch) {
        const emojiId = nameIdMatch[1];
        const guildEmoji = guild.emojis.cache.get(emojiId) || await guild.emojis.fetch(emojiId).catch(() => null);
        if (guildEmoji) {
            return {
                key: guildEmoji.id,
                display: guildEmoji.toString(),
                reactTarget: guildEmoji.id
            };
        }
        return null;
    }

    // 3. Format :name:
    const colonMatch = cleaned.match(/^:([a-zA-Z0-9_]+):$/);
    if (colonMatch) {
        const found = guild.emojis.cache.find(e => e.name.toLowerCase() === colonMatch[1].toLowerCase());
        if (found) {
            return {
                key: found.id,
                display: found.toString(),
                reactTarget: found.id
            };
        }
        return null;
    }

    // 4. Unicode emoji (termasuk keycap seperti 1️⃣)
    const isEmoji = /[\p{Emoji_Presentation}\p{Extended_Pictographic}]/u.test(cleaned) ||
        /^[0-9#*]\uFE0F?\u20E3$/.test(cleaned);

    if (!isEmoji) return null;

    return {
        key: normalizeUnicodeEmoji(cleaned),
        display: cleaned,
        reactTarget: cleaned
    };
}

/**
 * Parse Message ID atau Discord Message Link
 */
function parseMessageReference(rawTarget, guildId) {
    if (!rawTarget) return null;
    const cleaned = rawTarget.trim();

    const linkMatch = cleaned.match(/^https?:\/\/(?:ptb\.|canary\.)?discord\.com\/channels\/(\d+)\/(\d+)\/(\d+)$/i);
    if (linkMatch) {
        if (linkMatch[1] !== guildId) {
            return { error: '⚠️ Link pesan tersebut berasal dari server lain!' };
        }
        return {
            channelId: linkMatch[2],
            messageId: linkMatch[3]
        };
    }

    if (/^\d{17,20}$/.test(cleaned)) {
        return {
            channelId: null,
            messageId: cleaned
        };
    }

    return null;
}

/**
 * Ambil data reaction role untuk 1 emoji pada 1 pesan
 */
function getReactionRole(guildId, messageId, emojiKey) {
    if (!guildId || !messageId || !emojiKey) return null;
    const data = readAll();
    return data.guilds[guildId]?.[messageId]?.roles?.[emojiKey] || null;
}

function getGuildReactionRoles(guildId) {
    const data = readAll();
    return data.guilds[guildId] || {};
}

function setReactionRole(guildId, channelId, messageId, emojiKey, emojiDisplay, roleId) {
    const data = readAll();
    if (!data.guilds[guildId]) {
        data.guilds[guildId] = {};
    }
    if (!data.guilds[guildId][messageId]) {
        data.guilds[guildId][messageId] = {
            channelId,
            roles: {}
        };
    }
    data.guilds[guildId][messageId].channelId = channelId;
    data.guilds[guildId][messageId].roles[emojiKey] = {
        roleId,
        emojiDisplay
    };
    writeAll(data);
    return data.guilds[guildId][messageId];
}

function removeReactionRole(guildId, messageId, emojiKey) {
    const data = readAll();
    const msgEntry = data.guilds[guildId]?.[messageId];
    if (!msgEntry || !msgEntry.roles?.[emojiKey]) return null;

    const channelId = msgEntry.channelId;
    const removed = msgEntry.roles[emojiKey];
    delete msgEntry.roles[emojiKey];

    if (Object.keys(msgEntry.roles).length === 0) {
        delete data.guilds[guildId][messageId];
    }
    if (Object.keys(data.guilds[guildId]).length === 0) {
        delete data.guilds[guildId];
    }

    writeAll(data);
    return { removed, channelId };
}

function clearMessageReactionRoles(guildId, messageId) {
    const data = readAll();
    const msgEntry = data.guilds[guildId]?.[messageId];
    if (!msgEntry) return null;

    const roles = Object.values(msgEntry.roles || {});
    const result = {
        channelId: msgEntry.channelId,
        roles,
        count: roles.length
    };
    delete data.guilds[guildId][messageId];

    if (Object.keys(data.guilds[guildId]).length === 0) {
        delete data.guilds[guildId];
    }

    writeAll(data);
    return result;
}

function clearGuildReactionRoles(guildId) {
    const data = readAll();
    const guildEntries = data.guilds[guildId];
    if (!guildEntries) return { messages: {}, count: 0 };

    const count = Object.values(guildEntries).reduce(
        (sum, msg) => sum + Object.keys(msg.roles || {}).length,
        0
    );
    delete data.guilds[guildId];
    writeAll(data);
    return { messages: guildEntries, count };
}

function toRestEmojiIdentifier(emojiDisplay) {
    if (!emojiDisplay) return null;
    const customMatch = emojiDisplay.match(/^<a?:([a-zA-Z0-9_]+):(\d+)>$/);
    if (customMatch) {
        return `${customMatch[1]}:${customMatch[2]}`;
    }
    return emojiDisplay;
}

/**
 * Hapus reaksi milik bot sendiri pada pesan via REST (aman meskipun ReactionManager cache = 0)
 */
async function removeBotReaction(client, channelId, messageId, emojiDisplay) {
    if (!client?.rest || !channelId || !messageId || !emojiDisplay) return false;
    const identifier = toRestEmojiIdentifier(emojiDisplay);
    if (!identifier) return false;

    try {
        await client.rest.delete(
            Routes.channelMessageOwnReaction(channelId, messageId, encodeURIComponent(identifier))
        );
        return true;
    } catch (err) {
        // Fallback jika Unicode emoji memiliki/tidak memiliki variation selector \uFE0F
        const stripped = normalizeUnicodeEmoji(identifier);
        if (stripped !== identifier) {
            try {
                await client.rest.delete(
                    Routes.channelMessageOwnReaction(channelId, messageId, encodeURIComponent(stripped))
                );
                return true;
            } catch {
                return false;
            }
        }
        return false;
    }
}

async function removeBotReactionsForMessage(client, channelId, messageId, roleEntries) {
    if (!channelId || !messageId || !Array.isArray(roleEntries)) return;
    for (const entry of roleEntries) {
        await removeBotReaction(client, channelId, messageId, entry.emojiDisplay);
    }
}

async function removeBotReactionsForGuild(client, messagesMap) {
    if (!messagesMap || typeof messagesMap !== 'object') return;
    for (const [messageId, msgEntry] of Object.entries(messagesMap)) {
        const roles = Object.values(msgEntry.roles || {});
        await removeBotReactionsForMessage(client, msgEntry.channelId, messageId, roles);
    }
}

/**
 * Fetch pesan target dari channel tertentu atau channel fallback
 */
async function fetchTargetMessage(guild, messageId, targetChannel) {
    if (!targetChannel || !targetChannel.isTextBased()) {
        return { error: '⚠️ Channel tujuan tidak valid atau bukan text channel.' };
    }

    const msg = await targetChannel.messages.fetch(messageId).catch(() => null);
    if (!msg) {
        return {
            error: `❌ Pesan dengan ID \`${messageId}\` tidak ditemukan di <#${targetChannel.id}>.\nPastikan ID pesan benar dan bot memiliki izin **View Channel** serta **Read Message History** di channel tersebut.`
        };
    }

    return { channel: targetChannel, message: msg };
}

/**
 * Pasang reaction role & tambahkan reaksi bot ke pesan target
 */
async function addReactionRoleAction({ guild, actorMember, targetMessage, parsedEmoji, role }) {
    const roleError = await validateTargetRole(guild, actorMember, role);
    if (roleError) return { error: roleError };

    let reactWarning = '';
    try {
        await targetMessage.react(parsedEmoji.reactTarget);
    } catch (err) {
        console.warn('[REACTIONROLE] Gagal menambahkan reaksi bot ke pesan:', err.message);
        reactWarning = '\n⚠️ *Catatan: Bot gagal menambahkan reaksi ke pesan tersebut (pastikan bot punya izin **Add Reactions** atau emoji berasal dari server yang dapat diakses bot).*';
    }

    setReactionRole(
        guild.id,
        targetMessage.channel.id,
        targetMessage.id,
        parsedEmoji.key,
        parsedEmoji.display,
        role.id
    );

    return {
        success: true,
        reactWarning,
        messageUrl: targetMessage.url
    };
}

/**
 * Event handler ketika user menambahkan atau melepas reaction
 */
async function handleReactionEvent(reaction, user, isAdd) {
    try {
        if (!user || user.bot) return;

        const message = reaction.message;
        if (!message) return;

        const guildId = message.guildId || message.guild?.id;
        if (!guildId) return;

        const emojiKey = getEmojiKey(reaction.emoji);
        if (!emojiKey) return;

        const entry = getReactionRole(guildId, message.id, emojiKey);
        if (!entry) return;

        const guild = message.guild || reaction.client.guilds.cache.get(guildId) || await reaction.client.guilds.fetch(guildId).catch(() => null);
        if (!guild) return;

        const botMember = guild.members.me || await guild.members.fetchMe().catch(() => null);
        if (!botMember || !botMember.permissions.has(PermissionFlagsBits.ManageRoles)) return;

        const member = await guild.members.fetch(user.id).catch(() => null);
        if (!member || member.user.bot) return;

        const role = guild.roles.cache.get(entry.roleId) || await guild.roles.fetch(entry.roleId).catch(() => null);
        if (!role || role.managed || role.id === guild.id || role.position >= botMember.roles.highest.position) return;

        if (isAdd) {
            if (!member.roles.cache.has(role.id)) {
                await member.roles.add(role, `Reaction Role (${entry.emojiDisplay})`);
            }
        } else {
            if (member.roles.cache.has(role.id)) {
                await member.roles.remove(role, `Reaction Role dilepas (${entry.emojiDisplay})`);
            }
        }
    } catch (err) {
        console.error(`[REACTIONROLE] Gagal ${isAdd ? 'memberikan' : 'menghapus'} role:`, err);
    }
}

function buildListEmbed(guild, guildRoles, filterMessageId = null) {
    const entries = Object.entries(guildRoles).filter(([msgId]) => !filterMessageId || msgId === filterMessageId);

    const embed = new EmbedBuilder()
        .setColor(0x5865F2)
        .setTitle(`🎭 Daftar Reaction Role • ${guild.name}`);

    if (entries.length === 0) {
        embed.setDescription(
            filterMessageId
                ? `Belum ada reaction role pada pesan \`${filterMessageId}\`.`
                : 'Belum ada reaction role yang terdaftar di server ini.'
        );
        return embed;
    }

    let totalMappings = 0;
    const fields = [];

    for (const [msgId, info] of entries.slice(0, 15)) {
        const roleEntries = Object.values(info.roles || {});
        totalMappings += roleEntries.length;

        const lines = roleEntries.map(r => `${r.emojiDisplay} → <@&${r.roleId}>`);
        const msgUrl = `https://discord.com/channels/${guild.id}/${info.channelId}/${msgId}`;
        fields.push({
            name: `Pesan \`${msgId}\``,
            value: `📍 <#${info.channelId}> • [Buka Pesan](${msgUrl})\n${lines.join('\n')}`,
            inline: false
        });
    }

    embed.setDescription(`Total: **${entries.length}** pesan • **${totalMappings}** reaction role aktif.`);
    embed.addFields(fields);

    if (entries.length > 15) {
        embed.setFooter({ text: `Menampilkan 15 dari ${entries.length} pesan terdaftar.` });
    }

    return embed;
}

function buildPrefixUsage(prefix) {
    return (
        `🎭 **Cara Menggunakan Reaction Role:**\n` +
        `• **Dengan Reply Pesan:**\n` +
        `  Reply pesan target lalu ketik: \`${prefix}rr add <emoji> <@role>\`\n` +
        `• **Dengan Message ID / Link (Channel Opsional):**\n` +
        `  \`${prefix}rr add <message_id/link> <emoji> <@role> [#channel]\`\n` +
        `• **Hapus 1 Reaction Role:**\n` +
        `  Reply pesan: \`${prefix}rr remove <emoji>\`\n` +
        `  Atau pakai ID: \`${prefix}rr remove <message_id/link> <emoji> [#channel]\`\n` +
        `• **Lihat Daftar:** \`${prefix}rr list\` *(atau reply pesan untuk filter pesan itu)*\n` +
        `• **Bersihkan:** \`${prefix}rr clear [message_id | all]\``
    );
}

/**
 * Ekstrak channel mention <#id> dari daftar token jika ada
 */
function extractChannelToken(guild, tokens) {
    let channel = null;
    const remaining = [];

    for (const token of tokens) {
        const chMatch = token.match(/^<#(\d{17,20})>$/);
        if (chMatch && !channel) {
            const found = guild.channels.cache.get(chMatch[1]);
            if (found) {
                channel = found;
                continue;
            }
        }
        remaining.push(token);
    }

    return { channel, remaining };
}

/**
 * Handler command prefix: [prefix]reactionrole atau [prefix]rr
 */
async function handleReactionRolePrefix(message, prefix, commandName = 'reactionrole') {
    if (!message.guild) {
        return message.reply('⚠️ Perintah ini hanya bisa digunakan di dalam server.');
    }

    const hasPerm =
        message.member?.permissions.has(PermissionFlagsBits.ManageGuild) ||
        message.member?.permissions.has(PermissionFlagsBits.ManageRoles);

    if (!hasPerm) {
        return message.reply('❌ **Akses Ditolak!** Hanya **Moderator** atau **Administrator** yang dapat mengatur Reaction Role.');
    }

    const rawArgs = message.content.trim().slice(prefix.length + commandName.length).trim();
    const tokens = rawArgs.split(/\s+/).filter(Boolean);
    const sub = (tokens[0] || 'list').toLowerCase();
    const restTokens = tokens.slice(1);

    if (sub === 'help' || sub === 'bantuan') {
        return message.reply(buildPrefixUsage(prefix));
    }

    if (sub === 'list' || sub === 'status') {
        const guildRoles = getGuildReactionRoles(message.guild.id);
        let filterMsgId = null;

        if (restTokens[0]) {
            const parsedRef = parseMessageReference(restTokens[0], message.guild.id);
            if (parsedRef?.messageId) filterMsgId = parsedRef.messageId;
        } else if (message.reference?.messageId) {
            filterMsgId = message.reference.messageId;
        }

        const embed = buildListEmbed(message.guild, guildRoles, filterMsgId);
        return message.reply({ embeds: [embed] });
    }

    if (sub === 'add' || sub === 'set') {
        const { channel: explicitChannel, remaining } = extractChannelToken(message.guild, restTokens);

        let targetChannel = explicitChannel || message.channel;
        let targetMessageId = null;
        let emojiToken = null;
        let roleRaw = null;

        // Cek apakah token pertama adalah Message ID / Link
        const firstRef = remaining[0] ? parseMessageReference(remaining[0], message.guild.id) : null;

        if (firstRef?.error) {
            return message.reply(firstRef.error);
        }

        if (firstRef && firstRef.messageId) {
            targetMessageId = firstRef.messageId;
            if (firstRef.channelId) {
                targetChannel = message.guild.channels.cache.get(firstRef.channelId) ||
                    await message.guild.channels.fetch(firstRef.channelId).catch(() => null);
            }
            emojiToken = remaining[1];
            roleRaw = remaining.slice(2).join(' ');
        } else if (message.reference?.messageId) {
            // Mode Reply langsung
            targetMessageId = message.reference.messageId;
            if (message.reference.channelId) {
                targetChannel = message.guild.channels.cache.get(message.reference.channelId) || message.channel;
            }
            emojiToken = remaining[0];
            roleRaw = remaining.slice(1).join(' ');
        } else {
            return message.reply(
                `⚠️ Format belum lengkap!\n` +
                `• Reply pesan target lalu ketik: \`${prefix}rr add <emoji> <@role>\`\n` +
                `• Atau pakai ID pesan: \`${prefix}rr add <message_id> <emoji> <@role> [#channel]\``
            );
        }

        if (!emojiToken || !roleRaw) {
            return message.reply(
                `⚠️ Masukkan **emoji** dan **role**!\n` +
                `Contoh: \`${prefix}rr add ${targetMessageId ? targetMessageId + ' ' : ''}🎮 @Gamer\``
            );
        }

        const parsedEmoji = await parseEmojiInput(message.guild, emojiToken);
        if (!parsedEmoji) {
            return message.reply(`⚠️ Emoji \`${emojiToken}\` tidak valid atau tidak dikenali.`);
        }

        const role = await resolveRoleFromInput(message.guild, roleRaw);
        if (!role) {
            return message.reply(`⚠️ Role \`${roleRaw}\` tidak ditemukan di server ini.`);
        }

        const fetched = await fetchTargetMessage(message.guild, targetMessageId, targetChannel);
        if (fetched.error) {
            return message.reply(fetched.error);
        }

        const result = await addReactionRoleAction({
            guild: message.guild,
            actorMember: message.member,
            targetMessage: fetched.message,
            parsedEmoji,
            role
        });

        if (result.error) {
            return message.reply(result.error);
        }

        return message.reply({
            content:
                `✅ **Reaction Role berhasil ditambahkan!**\n` +
                `• **Pesan:** [Klik untuk lihat](${result.messageUrl}) (\`${fetched.message.id}\` di <#${fetched.channel.id}>)\n` +
                `• **Emoji:** ${parsedEmoji.display}\n` +
                `• **Role:** <@&${role.id}>${result.reactWarning}`,
            allowedMentions: { parse: [] }
        });
    }

    if (sub === 'remove' || sub === 'hapus') {
        const { channel: explicitChannel, remaining } = extractChannelToken(message.guild, restTokens);

        let targetMessageId = null;
        let targetChannel = explicitChannel || message.channel;
        let emojiToken = null;

        const firstRef = remaining[0] ? parseMessageReference(remaining[0], message.guild.id) : null;
        if (firstRef?.error) {
            return message.reply(firstRef.error);
        }

        if (firstRef && firstRef.messageId) {
            targetMessageId = firstRef.messageId;
            if (firstRef.channelId) {
                targetChannel = message.guild.channels.cache.get(firstRef.channelId) ||
                    await message.guild.channels.fetch(firstRef.channelId).catch(() => null);
            }
            emojiToken = remaining[1];
        } else if (message.reference?.messageId) {
            targetMessageId = message.reference.messageId;
            if (message.reference.channelId) {
                targetChannel = message.guild.channels.cache.get(message.reference.channelId) || message.channel;
            }
            emojiToken = remaining[0];
        } else {
            return message.reply(
                `⚠️ Format belum lengkap!\n` +
                `• Reply pesan target lalu ketik: \`${prefix}rr remove <emoji>\`\n` +
                `• Atau pakai ID pesan: \`${prefix}rr remove <message_id> <emoji> [#channel]\``
            );
        }

        if (!emojiToken) {
            return message.reply(`⚠️ Masukkan emoji yang ingin dihapus dari pesan \`${targetMessageId}\`.`);
        }

        const parsedEmoji = await parseEmojiInput(message.guild, emojiToken);
        if (!parsedEmoji) {
            return message.reply(`⚠️ Emoji \`${emojiToken}\` tidak valid atau tidak dikenali.`);
        }

        const removedData = removeReactionRole(message.guild.id, targetMessageId, parsedEmoji.key);
        if (!removedData) {
            return message.reply(`⚠️ Reaction role untuk emoji ${parsedEmoji.display} pada pesan \`${targetMessageId}\` tidak ditemukan.`);
        }

        const { removed, channelId: storedChannelId } = removedData;
        const resolvedChannelId = storedChannelId || targetChannel?.id;
        await removeBotReaction(message.client, resolvedChannelId, targetMessageId, removed.emojiDisplay);

        return message.reply({
            content: `🗑️ Reaction role ${removed.emojiDisplay} → <@&${removed.roleId}> pada pesan \`${targetMessageId}\` berhasil dihapus.`,
            allowedMentions: { parse: [] }
        });
    }

    if (sub === 'clear' || sub === 'reset') {
        const arg = restTokens[0];
        if (arg && arg.toLowerCase() === 'all') {
            const { messages, count } = clearGuildReactionRoles(message.guild.id);
            await removeBotReactionsForGuild(message.client, messages);
            return message.reply(`🧹 Berhasil menghapus semua (**${count}**) reaction role di server ini.`);
        }

        let targetMessageId = null;
        if (arg) {
            const parsedRef = parseMessageReference(arg, message.guild.id);
            if (parsedRef?.error) return message.reply(parsedRef.error);
            targetMessageId = parsedRef?.messageId || null;
        } else if (message.reference?.messageId) {
            targetMessageId = message.reference.messageId;
        }

        if (!targetMessageId) {
            return message.reply(
                `⚠️ Sebutkan pesan yang ingin dibersihkan!\n` +
                `• Reply pesan lalu ketik \`${prefix}rr clear\`\n` +
                `• Atau ketik \`${prefix}rr clear <message_id>\`\n` +
                `• Atau hapus semua di server: \`${prefix}rr clear all\``
            );
        }

        const cleared = clearMessageReactionRoles(message.guild.id, targetMessageId);
        if (!cleared || cleared.count === 0) {
            return message.reply(`⚠️ Tidak ada reaction role yang terdaftar pada pesan \`${targetMessageId}\`.`);
        }

        await removeBotReactionsForMessage(message.client, cleared.channelId, targetMessageId, cleared.roles);

        return message.reply(`🧹 Berhasil menghapus **${cleared.count}** reaction role dari pesan \`${targetMessageId}\`.`);
    }

    return message.reply(buildPrefixUsage(prefix));
}

module.exports = {
    parseEmojiInput,
    parseMessageReference,
    getReactionRole,
    getGuildReactionRoles,
    removeReactionRole,
    clearMessageReactionRoles,
    clearGuildReactionRoles,
    fetchTargetMessage,
    addReactionRoleAction,
    removeBotReaction,
    removeBotReactionsForMessage,
    removeBotReactionsForGuild,
    handleReactionEvent,
    buildListEmbed,
    handleReactionRolePrefix
};
