const { SlashCommandBuilder } = require('discord.js');
const { askGemini, splitMessage, startTypingLoop } = require('../utils/gemini');

const MAX_DISCORD_FILES = 10;

module.exports = {
    data: new SlashCommandBuilder()
        .setName('ask')
        .setDescription('Tanyakan apa saja, analisis file, atau buat file ke bot TEN A \'26')
        .addStringOption(opt =>
            opt.setName('question')
                .setDescription('Pertanyaan atau instruksi untuk file yang dilampirkan / dibuat')
                .setRequired(false)
        )
        .addAttachmentOption(opt =>
            opt.setName('file')
                .setDescription('Lampiran file (PDF, DOCX, XLSX, PPTX, ZIP, gambar, TXT, CSV, kode, audio/video)')
                .setRequired(false)
        ),

    async execute(interaction) {
        const rawQuestion = interaction.options.getString('question');
        const attachment = interaction.options.getAttachment('file');

        if (!rawQuestion && !attachment) {
            return interaction.reply({
                content: '⚠️ Masukkan pertanyaan pada opsi `question` atau lampirkan file pada opsi `file`!',
                ephemeral: true
            });
        }

        const question = rawQuestion || 'Tolong baca, rangkum, dan jelaskan isi dari file yang dilampirkan ini.';
        const attachments = attachment ? [attachment] : [];

        await interaction.deferReply();
        const stopTyping = startTypingLoop(interaction.channel);

        try {
            const userInfo = {
                id: interaction.user.id,
                username: interaction.user.username,
                displayName: interaction.member?.displayName || interaction.user.globalName || interaction.user.username
            };

            const result = await askGemini(question, attachments, userInfo);
            const answerText = typeof result === 'string' ? result : (result?.text || '');
            const discordFiles = Array.isArray(result?.files)
                ? result.files.slice(0, MAX_DISCORD_FILES).map(f => ({
                    attachment: f.buffer,
                    name: f.name
                }))
                : [];

            const fileBadge = attachment ? `\n> 📎 **Lampiran:** \`${attachment.name}\`` : '';
            const shortQuestion = question.length > 250 ? question.substring(0, 247) + '...' : question;
            const header = `> 💬 **Pertanyaan:** ${shortQuestion}${fileBadge}\n\n`;

            const firstChunkLimit = Math.max(400, 1950 - header.length);
            const firstPass = splitMessage(answerText, firstChunkLimit);

            let chunks = [];
            if (firstPass.length > 0) {
                chunks.push(firstPass[0]);
                if (firstPass.length > 1) {
                    const restText = answerText.slice(firstPass[0].length).trim();
                    if (restText) {
                        chunks = chunks.concat(splitMessage(restText, 1950));
                    }
                }
            }

            stopTyping();

            if (chunks.length === 0) {
                await interaction.editReply({
                    content: header.trim(),
                    files: discordFiles
                });
                return;
            }

            const firstPayload = {
                content: `${header}${chunks[0]}`
            };
            if (chunks.length === 1 && discordFiles.length > 0) {
                firstPayload.files = discordFiles;
            }

            await interaction.editReply(firstPayload);

            for (let i = 1; i < chunks.length; i++) {
                const isLast = i === chunks.length - 1;
                const followUpPayload = { content: chunks[i] };
                if (isLast && discordFiles.length > 0) {
                    followUpPayload.files = discordFiles;
                }
                await interaction.followUp(followUpPayload);
            }
        } catch (error) {
            console.error('Error pada /ask command:', error);
            if (error.code === 'MISSING_API_KEY' || error.message === 'MISSING_API_KEY') {
                return interaction.editReply({
                    content: '⚠️ **Gemini API Key belum dimasukkan!**\nSilakan buka file `.env` dan masukkan API Key Anda pada `GEMINI_API_KEY=...` (Bisa didapatkan gratis di [Google AI Studio](https://aistudio.google.com/app/apikey)).'
                });
            }
            if (error.code === 'FILE_TOO_LARGE' || error.code === 'UNSUPPORTED_FILE_TYPE') {
                return interaction.editReply({
                    content: `⚠️ ${error.message}\nFormat yang didukung: **PDF, DOCX, XLSX, PPTX, ZIP, gambar (PNG/JPG/WEBP), file teks/data/kode (TXT, CSV, JSON, MD, PY, JS, HTML, dll.), serta audio/video** (maks. 15 MB).`
                });
            }
            if (error.code === 'DRIVE_ACCESS_DENIED') {
                return interaction.editReply({ content: `🔒 ${error.message}` });
            }

            return interaction.editReply({
                content: '❌ Terjadi kesalahan saat memproses pertanyaan atau filemu. Silakan coba lagi beberapa saat lagi.'
            });
        } finally {
            stopTyping();
        }
    }
};