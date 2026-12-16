const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcodeTerminal = require('qrcode-terminal');
const QRCode = require('qrcode');
const fs = require('fs');
const path = require('path');
const db = require('./db');
const dates = require('./dates');
const parser = require('./parser');
const gemini = require('./gemini');
const queries = require('./queries');
const messenger = require('./messenger');
const reminders = require('./reminders');
const { config } = require('./config');

const HELP_TEXT = [
    '🤖 بوت مawaid — ذكي وبدون أوامر ثابتة',
    '',
    '• اكتب موعدك: "مقابلة مع ABC يوم 20/12 الساعة 10"',
    '• اسأل بلغة طبيعية: "وش مواعيدي هذا الاسبوع؟"',
    '• أرسل صورة أو PDF فيها الموعد وأرسله معاه',
    '• بدون تاريخ؟ اسأل: "ضيف تنسيق اجتماع لجنة" وأسألك متى',
    '',
    'أوامر سريعة (اختيارية): موعودي | حذف 2 | مساعدة',
].join('\n');

const pending = new Map();

let client = null;

const whatsappState = {
    connected: false,
    authenticated: false,
    qrDataUrl: null,
};

let lastActivity = Date.now();
let reconnectTimer = null;

function touchActivity() {
    lastActivity = Date.now();
}

function scheduleReconnect(delayMs) {
    if (reconnectTimer) return;
    reconnectTimer = setTimeout(async () => {
        reconnectTimer = null;
        if (whatsappState.connected) return;
        console.log('🔄 إعادة الاتصال بواتساب...');
        try {
            await client.destroy();
        } catch {
        }
        initializeWithRetry(0);
    }, delayMs);
}

function getStatus() {
    return {
        connected: whatsappState.connected,
        authenticated: whatsappState.authenticated,
        qrDataUrl: whatsappState.qrDataUrl,
    };
}

function puppeteerArgs() {
    const base = ['--no-sandbox', '--disable-setuid-sandbox'];
    const extra = (process.env.PUPPETEER_ARGS || '').trim();
    return extra ? base.concat(extra.split(/\s+/)) : base;
}

function puppeteerOptions() {
    const opts = { headless: true, handleSIGINT: false, args: puppeteerArgs() };
    const exe = (process.env.PUPPETEER_EXECUTABLE_PATH || '').trim();
    if (exe) opts.executablePath = exe;
    return opts;
}

function clearStaleLocks() {
    const sessionDir = path.join(config.authDir, 'session');
    for (const name of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
        try {
            fs.unlinkSync(path.join(sessionDir, name));
        } catch {
        }
    }
}

function addAppointment(jid, title, eventAt) {
    title = (title || 'موعد').trim().slice(0, 200) || 'موعد';
    const slots = reminders.reminderSlots(eventAt);
    const now = Date.now();
    const next = slots.find((s) => s.at.getTime() > now) || null;
    const id = db.addAppointment(jid, title, eventAt.getTime(), next ? next.stage : 2, next ? next.at.getTime() : null);
    const hijri = dates.formatHijri(eventAt);
    return messenger.send(jid, [
        `✅ تم تسجيل الموعد رقم ${id}`,
        `📌 ${title}`,
        `🗓 ${dates.formatDateTime(eventAt)}`,
        hijri ? `🌙 ${hijri}` : null,
        '⏰ التذكير: يوم قبل الموعد ومساء يومه',
    ].filter(Boolean).join('\n')).then(() => id);
}

function formatRows(rows) {
    return rows.map((r, i) => {
        const d = new Date(r.event_at);
        const hijri = dates.formatHijri(d);
        return `${i + 1}. ${r.title} — ${dates.formatDateTime(d)}${hijri ? ` (${hijri})` : ''}`;
    }).join('\n');
}

async function sendList(jid, range) {
    let rows = db.listActive(jid);
    const win = range ? queries.rangeWindow(range) : null;
    if (win) {
        rows = rows.filter((r) => r.event_at >= win.start.getTime() && r.event_at < win.end.getTime());
    }
    if (!rows.length) {
        const label = range && queries.RANGE_LABELS[range] ? ` ${queries.RANGE_LABELS[range]}` : '';
        return messenger.send(jid, `📋 لا توجد مواعيد${label}.\nأضف موعدًا: اكتبه نصًا أو أرسل صورة/PDF`);
    }
    return messenger.send(jid, `📋 مواعيدك${range && queries.RANGE_LABELS[range] ? ' ' + queries.RANGE_LABELS[range] : ' القادمة'}:\n${formatRows(rows)}\n\nللحذف: حذف <رقم>`);
}

async function handleDeleteById(jid, id) {
    const ok = db.cancel(id, jid);
    return messenger.send(jid, ok
        ? `🗑 تم حذف الموعد رقم ${id}`
        : 'لم أجد موعدًا نشطًا بهذا الرقم — أرسل "موعودي" لعرض الأرقام');
}

async function handleDeleteByQuery(jid, query) {
    const rows = db.listActive(jid);
    const matches = rows.filter((r) => queries.titleMatches(r.title, query));
    if (!matches.length) {
        return messenger.send(jid, `لم أجد موعدًا مطابقًا لـ "${query}" — أرسل "موعودي" لعرض القائمة`);
    }
    if (matches.length === 1) {
        db.cancel(matches[0].id, jid);
        return messenger.send(jid, `🗑 تم حذف: ${matches[0].title}`);
    }
    const lines = matches.map((r) => `${r.id}. ${r.title}`).join('\n');
    return messenger.send(jid, `عندي أكثر من موعد مطابق:\n${lines}\nأرسل: حذف <رقم>`);
}

function askDate(jid, title) {
    const queue = pending.get(jid) || [];
    queue.push(title);
    pending.set(jid, queue);
    return messenger.send(jid, `📅 متى أسجل "${title}"؟\nرد بـ: هذا الاسبوع / الاسبوع القادم / أو تاريخ محدد مثل 20/12`);
}

function popPending(jid) {
    const queue = pending.get(jid) || [];
    queue.shift();
    if (queue.length) pending.set(jid, queue);
    else pending.delete(jid);
    return queue.length ? queue[0] : null;
}

async function resolvePendingDate(text, title) {
    if (config.geminiApiKey) {
        const r = await gemini.resolvePending(text, title);
        if (r && r.found) {
            if (r.date) {
                const d = new Date(r.date);
                if (!isNaN(d.getTime())) return d;
            }
            if (r.range) {
                const d = queries.defaultDateForRange(r.range);
                if (d) return d;
            }
        }
        if (r && r.found === false) {
            const local = dates.parseDateTime(text);
            if (local.eventAt) return local.eventAt;
            const range = queries.localRangeGuess(text);
            if (range) return queries.defaultDateForRange(range);
            return null;
        }
    }
    const local = dates.parseDateTime(text);
    if (local.eventAt) return local.eventAt;
    const range = queries.localRangeGuess(text);
    if (range) return queries.defaultDateForRange(range);
    return null;
}

async function handleMedia(msg, jid) {
    let media;
    try {
        media = await msg.downloadMedia();
    } catch {
        return messenger.send(jid, 'تعذر تنزيل المرفق — حاول مرة ثانية');
    }
    if (!media || !media.data) return messenger.send(jid, 'المرفق فارغ');
    const mime = String(media.mimetype || '');
    if (!mime.startsWith('image/') && mime !== 'application/pdf') {
        return messenger.send(jid, 'أرسل صورة أو PDF، أو اكتب الموعد نصًا وسأسجله');
    }
    const hint = String(msg.caption || msg.body || '').trim();
    const items = await gemini.extractFromMedia(media.data, mime, hint);
    if (!items || !items.length) {
        return messenger.send(jid, 'لم أجد موعدًا واضحًا في المرفق — اكتب التفاصيل نصًا وسأسجله');
    }
    for (const it of items) {
        if (it.eventAt) {
            await addAppointment(jid, it.title, it.eventAt);
        } else {
            await askDate(jid, it.title);
        }
    }
}

async function captureContact(msg) {
    try {
        const contact = await msg.getContact();
        const name = String((contact && (contact.pushname || contact.name)) || '').trim();
        db.upsertContact(msg.from, name);
    } catch {
        // تجاهل — الاسم اختياري
    }
}

async function handleMessage(msg) {
    if (msg.fromMe) return;
    const jid = msg.from;

    captureContact(msg);

    if (msg.hasMedia) return handleMedia(msg, jid);

    const text = (msg.body || '').trim();
    if (!text) return;

    const intent = parser.parseMessage(text);
    if (intent.type === 'list') return sendList(jid, null);
    if (intent.type === 'delete') return handleDeleteById(jid, intent.id);
    if (intent.type === 'help') return messenger.send(jid, HELP_TEXT);
    if (intent.type === 'add-candidate') {
        const parsed = dates.parseDateTime(intent.raw);
        if (parsed.eventAt) {
            return addAppointment(jid, dates.cleanTitle(intent.raw, parsed.spans), parsed.eventAt);
        }
        return askDate(jid, dates.cleanTitle(intent.raw, parsed.spans) || 'الموعد');
    }

    const queue = pending.get(jid);
    if (queue && queue.length) {
        const title = queue[0];
        const eventAt = await resolvePendingDate(text, title);
        if (eventAt) {
            await addAppointment(jid, title, eventAt);
            const nextTitle = popPending(jid);
            if (nextTitle) await askDate(jid, nextTitle);
            return;
        }
    }

    if (config.geminiApiKey) {
        const u = await gemini.understand(text);
        if (u) {
            if (u.intent === 'list') return sendList(jid, u.range || null);
            if (u.intent === 'help') return messenger.send(jid, HELP_TEXT);
            if (u.intent === 'delete') return handleDeleteByQuery(jid, u.query || text);
            if (u.intent === 'add') {
                if (u.date) {
                    const d = new Date(u.date);
                    if (!isNaN(d.getTime())) return addAppointment(jid, u.title || 'موعد', d);
                }
                if (u.range) {
                    const d = queries.defaultDateForRange(u.range);
                    if (d) return addAppointment(jid, u.title || 'موعد', d);
                }
                return askDate(jid, u.title || 'الموعد');
            }
        }
    }
    return messenger.send(jid, HELP_TEXT);
}

function start() {
    clearStaleLocks();
    client = new Client({
        authStrategy: new LocalAuth({ dataPath: config.authDir }),
        authTimeoutMs: 120000,
        puppeteer: puppeteerOptions(),
    });
    messenger.init(client);

    client.on('qr', (qr) => {
        touchActivity();
        console.log('📱 امسح رمز QR من لوحة التحكم أو من الطرفية:');
        qrcodeTerminal.generate(qr, { small: true });
        whatsappState.qrDataUrl = null;
        QRCode.toDataURL(qr, { margin: 1, width: 320 })
            .then((url) => { whatsappState.qrDataUrl = url; })
            .catch(() => {});
    });
    client.on('authenticated', () => {
        touchActivity();
        console.log('🔐 تم المصادقة');
        whatsappState.authenticated = true;
    });
    client.on('ready', () => {
        touchActivity();
        console.log('✅ البوت جاهز — أرسل "مساعدة" من أي محادثة');
        whatsappState.connected = true;
        whatsappState.authenticated = true;
        whatsappState.qrDataUrl = null;
    });
    client.on('disconnected', (reason) => {
        touchActivity();
        console.log('🔌 انقطع الاتصال:', reason);
        whatsappState.connected = false;
        whatsappState.authenticated = false;
        scheduleReconnect(8000);
    });
    client.on('auth_failure', (m) => {
        touchActivity();
        console.error('❌ فشلت المصادقة:', m);
        whatsappState.connected = false;
        whatsappState.authenticated = false;
        scheduleReconnect(8000);
    });

    setInterval(() => {
        if (whatsappState.connected) return;
        if (Date.now() - lastActivity < 150000) return;
        console.log('⏰ العميل صامت — إحياء...');
        touchActivity();
        scheduleReconnect(0);
    }, 45000);

    client.on('message', async (msg) => {
        try {
            await handleMessage(msg);
        } catch (err) {
            console.error('معالجة رسالة فشلت:', err);
        }
    });

    initializeWithRetry(0);
}

function initializeWithRetry(attempt) {
    client.initialize().catch(async (err) => {
        const msg = err && err.message ? err.message : String(err);
        console.error(`فشل إقلاع واتساب (محاولة ${attempt + 1}):`, msg);
        if (attempt >= 4) {
            console.error('توقفت المحاولات — أعد تشغيل الحاوية: docker restart mawaid');
            return;
        }
        console.log('إعادة المحاولة بعد 10 ثوانٍ...');
        setTimeout(async () => {
            try {
                await client.destroy();
            } catch {
            }
            initializeWithRetry(attempt + 1);
        }, 10000);
    });
}

module.exports = { start, getStatus };