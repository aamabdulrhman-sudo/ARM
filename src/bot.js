const { EventEmitter } = require('events');
const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcodeTerminal = require('qrcode-terminal');
const QRCode = require('qrcode');
const fs = require('fs');
const path = require('path');
const db = require('./db');
const dates = require('./dates');
const parser = require('./parser');
const gemini = require('./gemini');
const agent = require('./agent');
const queries = require('./queries');
const messenger = require('./messenger');
const reminders = require('./reminders');
const calendar = require('./calendar');
const gcal = require('./gcal');
const broadcasts = require('./broadcasts');
const { config } = require('./config');

const HELP_TEXT = [
    '🤖 الوكيل الذكي لمنصة مواعيد — يفهمك بطبيعتك',
    '',
    '• اكتب موعدك نصًا: "مقابلة مع شركة أفق يوم 20/12 الساعة 10"',
    '• أرسل رسالة صوتية بموعدك أو سؤالك وسأفهمها فورًا',
    '• أرسل صورة أو ملف PDF (تذكرة، بطاقة موعد، جدول) وسأقرأه وأسجّله',
    '• اسأل أو عدّل بحرية: "وش مواعيدي هذا الأسبوع؟" أو "أجّل موعد الطبيب لبكرة الساعة 6"',
    '• اربط أرقام أصدقائك وشاركهم مواعيدك: "اربط رقم عبدالله 05XXXXXXXX" أو اطلب مشاركة أي موعد معه عبر واتساب',
    '',
    'أوامر سريعة (اختيارية): موعودي | حذف 2 | مساعدة',
].join('\n');

const pending = new Map();
const statusBus = new EventEmitter();
statusBus.setMaxListeners(50);

let client = null;
let clientSeq = 0;

const whatsappState = {
    state: 'initializing', // initializing | qr | pairing | authenticated | loading | ready | disconnected | error
    connected: false,
    authenticated: false,
    qrDataUrl: null,
    qrUpdatedAt: null,
    pairingCode: null,
    pairingPhone: null,
    pairingUpdatedAt: null,
    loadingPercent: null,
    loadingMessage: null,
    account: null,
    lastError: null,
    canRequestPairingCode: false,
    busy: false,
};

let lastActivity = Date.now();
let reconnectTimer = null;
let watchdogTimer = null;
let lifecyclePromise = null;

function touchActivity() {
    lastActivity = Date.now();
}

function getStatus() {
    return {
        state: whatsappState.state,
        connected: whatsappState.connected,
        authenticated: whatsappState.authenticated,
        qrDataUrl: whatsappState.qrDataUrl,
        qrUpdatedAt: whatsappState.qrUpdatedAt,
        pairingCode: whatsappState.pairingCode,
        pairingPhone: whatsappState.pairingPhone,
        pairingUpdatedAt: whatsappState.pairingUpdatedAt,
        loadingPercent: whatsappState.loadingPercent,
        loadingMessage: whatsappState.loadingMessage,
        account: whatsappState.account ? { ...whatsappState.account } : null,
        lastError: whatsappState.lastError,
        canRequestPairingCode: whatsappState.canRequestPairingCode,
        busy: whatsappState.busy,
        metaEnabled: messenger.isMetaEnabled(),
    };
}

function emitStatus() {
    statusBus.emit('status', getStatus());
}

function subscribeStatus(listener) {
    statusBus.on('status', listener);
    return () => statusBus.off('status', listener);
}

function normalizePhone(raw) {
    const arabicDigits = {
        '٠': '0', '١': '1', '٢': '2', '٣': '3', '٤': '4',
        '٥': '5', '٦': '6', '٧': '7', '٨': '8', '٩': '9',
        '۰': '0', '۱': '1', '۲': '2', '۳': '3', '۴': '4',
        '۵': '5', '۶': '6', '۷': '7', '۸': '8', '۹': '9',
    };
    let s = String(raw || '').replace(/[٠-٩۰-۹]/g, (d) => arabicDigits[d] || d);
    s = s.replace(/\D/g, '');
    if (s.startsWith('00')) s = s.slice(2);
    if (/^05\d{8}$/.test(s)) s = '966' + s.slice(1);
    return s;
}

function formatPairingCode(code) {
    const clean = String(code || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
    if (clean.length === 8) return `${clean.slice(0, 4)}-${clean.slice(4)}`;
    return clean;
}

function clearReconnectTimer() {
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
}

function scheduleReconnect(delayMs, wipeSession = false) {
    if (reconnectTimer || whatsappState.busy) return;
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (whatsappState.connected || whatsappState.busy) return;
        console.log('🔄 إعادة الاتصال بواتساب...');
        const op = wipeSession ? disconnectAndLogout() : restartConnection();
        op.catch((err) => {
            console.error('فشلت إعادة الاتصال:', err && err.message ? err.message : err);
        });
    }, delayMs);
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

function removeSessionDir() {
    const sessionDir = path.join(config.authDir, 'session');
    try {
        fs.rmSync(sessionDir, { recursive: true, force: true });
    } catch (err) {
        console.error('تعذر حذف مجلد الجلسة:', err && err.message ? err.message : err);
    }
}

function resetStateForInit() {
    whatsappState.state = 'initializing';
    whatsappState.connected = false;
    whatsappState.authenticated = false;
    whatsappState.qrDataUrl = null;
    whatsappState.qrUpdatedAt = null;
    whatsappState.pairingCode = null;
    whatsappState.pairingPhone = null;
    whatsappState.pairingUpdatedAt = null;
    whatsappState.loadingPercent = null;
    whatsappState.loadingMessage = null;
    whatsappState.account = null;
    whatsappState.lastError = null;
    whatsappState.canRequestPairingCode = false;
    emitStatus();
}

async function addAppointment(jid, title, eventAt) {
    const subStatus = db.checkSubscriptionStatus(jid);
    if (!subStatus.active) {
        const baseUrl = calendar.getEffectiveBaseUrl();
        await messenger.send(jid, [
            `⏰ انتهت مدة اشتراكك في «${subStatus.planName}».`,
            'جدّد اشتراكك الآن في دقيقة واحدة للاستمرار في تسجيل المواعيد والتذكيرات ومزامنة تقويمك:',
            `${baseUrl}/#subscribe`,
        ].join('\n'));
        return null;
    }
    title = (title || 'موعد').trim().slice(0, 200) || 'موعد';
    const slots = reminders.reminderSlots(eventAt);
    const now = Date.now();
    const next = slots.find((s) => s.at.getTime() > now) || null;
    const id = db.addAppointment(jid, title, eventAt.getTime(), next ? next.stage : 2, next ? next.at.getTime() : null);
    const createdAppt = db.getById(id);
    const syncRes = await gcal.syncCreateEvent(jid, createdAppt);
    const hijri = dates.formatHijri(eventAt);
    let brandName = config.siteName || 'مواعيد';
    try { brandName = db.getSenderSettings().senderName || brandName; } catch {}
    await messenger.send(jid, [
        `✅ تم تسجيل الموعد رقم ${id}`,
        `📌 ${title}`,
        `🗓 ${dates.formatDateTime(eventAt)}`,
        hijri ? `🌙 ${hijri}` : null,
        '⏰ التذكير: يوم قبل الموعد وصباح يومه',
        syncRes && syncRes.synced
            ? '⚡ تمت المزامنة الفورية مع تقويم Google الخاص بك'
            : `📅 إضافة فورية لتقويم Google:\n${calendar.buildGoogleEventUrl(createdAppt, brandName)}`,
    ].filter(Boolean).join('\n'));
    return id;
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
    const existing = db.getById(id);
    const ok = db.cancel(id, jid);
    if (ok && existing && existing.google_event_id) {
        await gcal.syncDeleteEvent(jid, existing.google_event_id);
    }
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

function clearPending(jid) {
    if (!jid) return;
    pending.delete(jid);
    try { db.clearChatHistory(jid); } catch {}
}

async function resolveIncomingPhoneJid(msg) {
    const rawJid = String((msg && msg.from) || '').trim();
    if (!rawJid) return null;

    if (rawJid.endsWith('@c.us') || rawJid.endsWith('@s.whatsapp.net')) {
        const phone = normalizePhone(rawJid.split('@')[0]);
        if (/^\d{10,15}$/.test(phone)) return `${phone}@c.us`;
    }

    if (client && typeof client.getContactLidAndPhone === 'function') {
        try {
            const mapped = await client.getContactLidAndPhone([rawJid]);
            const entry = Array.isArray(mapped) ? mapped[0] : null;
            if (entry && entry.pn) {
                const phone = normalizePhone(String(entry.pn).split('@')[0]);
                if (/^\d{10,15}$/.test(phone)) return `${phone}@c.us`;
            }
        } catch {
        }
    }

    if (msg && typeof msg.getContact === 'function') {
        try {
            const waContact = await msg.getContact();
            if (waContact && waContact.number) {
                const phone = normalizePhone(waContact.number);
                if (/^\d{10,15}$/.test(phone)) return `${phone}@c.us`;
            }
        } catch {
        }
    }

    return null;
}

async function resolveSubscriberJid(msg) {
    const rawJid = String((msg && msg.from) || '').trim();
    if (!rawJid) return null;

    const direct = db.getContactByJidOrPhone(rawJid);
    if (direct) return { contact: direct, jid: direct.jid };

    const resolvedPhoneJid = await resolveIncomingPhoneJid(msg);
    if (resolvedPhoneJid) {
        const byPhone = db.getContactByJidOrPhone(resolvedPhoneJid);
        if (byPhone) return { contact: byPhone, jid: byPhone.jid };
    }

    return null;
}

async function handleMessage(msg) {
    if (msg.fromMe) return;
    const rawJid = msg.from || '';
    if (!rawJid || rawJid === 'status@broadcast' || rawJid.endsWith('@g.us') || rawJid.endsWith('@newsletter')) return;

    const subscriber = await resolveSubscriberJid(msg);
    if (!subscriber) {
        // Check if this non-subscriber was invited to a shared appointment and wants to chat
        const guestJid = await resolveIncomingPhoneJid(msg);
        if (guestJid) {
            const guestShares = db.getActiveGuestSharesForRecipient(guestJid);
            if (guestShares.length) {
                const guestText = String(msg.caption || msg.body || '').trim();
                if (!guestText) return;
                try {
                    const res = await agent.runGuestAgent({
                        jid: guestJid,
                        text: guestText,
                        shares: guestShares,
                    });
                    if (res && res.handled && res.reply) {
                        await messenger.send(guestJid, res.reply, {
                            allowNonSubscriber: true,
                            reason: 'guest_share_chat',
                        });
                    }
                } catch (err) {
                    console.error('❌ فشلت محادثة الضيف:', err && err.message ? err.message : err);
                }
                return;
            }
        }
        console.log(`🚫 تجاهل رسالة من رقم غير مسجل في قائمة المشتركين: ${rawJid}`);
        return;
    }
    const jid = subscriber.jid;
    const subStatus = db.checkSubscriptionStatus(jid);
    if (subStatus.expired) {
        const baseUrl = calendar.getEffectiveBaseUrl();
        const expLabel = subStatus.expiresAt ? dates.formatDateTime(new Date(subStatus.expiresAt)) : '';
        return messenger.send(jid, [
            `⏰ أهلًا ${(subscriber.contact && subscriber.contact.name) || ''}! انتهت مدة اشتراكك في *${subStatus.planName}*${expLabel ? ` بتاريخ ${expLabel}` : ''}.`,
            '',
            'للاستمرار في استخدام الوكيل الذكي والتذكيرات ومزامنة التقويم، اختر باقتك وجدّد الآن:',
            `${baseUrl}/#subscribe`,
        ].join('\n'));
    }
    const subscriberName = (subscriber.contact && subscriber.contact.name) || '';
    const text = String(msg.caption || msg.body || '').trim();

    let downloadedMedia = null;
    if (msg.hasMedia) {
        try {
            downloadedMedia = await msg.downloadMedia();
        } catch (err) {
            console.error('تعذر تنزيل المرفق:', err && err.message ? err.message : err);
            return messenger.send(jid, 'تعذر تنزيل المرفق — يرجى إعادة الإرسال مرة أخرى');
        }
        if (!downloadedMedia || !downloadedMedia.data) {
            return messenger.send(jid, 'المرفق فارغ — يرجى المحاولة مرة أخرى');
        }
    }

    if (!downloadedMedia && !text) return;

    // Smart Multimodal AI Agent (handles text, voice/audio, images, PDFs, memory, and tools)
    if (agent.isEnabled()) {
        try {
            const res = await agent.runAgent({
                jid,
                subscriberName,
                text,
                media: downloadedMedia,
            });
            if (res && res.handled && res.reply) {
                return messenger.send(jid, res.reply);
            }
        } catch (err) {
            console.error('❌ تعذر تنفيذ الوكيل الذكي:', err && err.message ? err.message : err);
            if (downloadedMedia) {
                return messenger.send(jid, 'حدث خلل مؤقت أثناء قراءة المرفق بالوكيل الذكي — يرجى المحاولة بعد لحظات أو كتابة تفاصيل الموعد نصًا.');
            }
            // For plain text, fall through gracefully to local command parser
        }
    } else if (downloadedMedia) {
        return messenger.send(jid, 'ميزة قراءة الصور والصوت وملفات PDF تحتاج تفعيل الوكيل الذكي (Gemini API) من لوحة المشرف. يمكنك حاليًا كتابة الموعد نصًا وسأسجله.');
    }

    // Local fallback when AI Agent is disabled or temporarily unavailable
    if (/^(تقويم|التقويم|رابط\s+التقويم|ربط\s+التقويم|calendar)$/i.test(text)) {
        const token = db.ensureCalendarToken(jid);
        if (token) {
            const urls = calendar.getCalendarUrls(token);
            return messenger.send(jid, [
                '🗓 *رابط تقويمك الخاص* (منفصل تمامًا ولا يتداخل مع أي مشترك آخر):',
                '',
                `📱 للربط السريع (آيفون / أندرويد / Google / Outlook):`,
                urls.connectUrl,
                '',
                `🔗 رابط الاشتراك المباشر (.ics):`,
                urls.icsUrl,
            ].join('\n'));
        }
    }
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

    const parsedFree = dates.parseDateTime(text);
    if (parsedFree.eventAt) {
        return addAppointment(jid, dates.cleanTitle(text, parsedFree.spans) || 'موعد', parsedFree.eventAt);
    }

    return messenger.send(jid, HELP_TEXT);
}

async function exposeIfAbsent(page, name, fn) {
    const exists = await page.evaluate((n) => n in window, name);
    if (!exists) {
        await page.exposeFunction(name, fn);
    }
}

function installLoginCompat(targetClient) {
    const origInject = targetClient.inject.bind(targetClient);

    targetClient.inject = async function compatInject() {
        const page = this.pupPage;
        if (!page) return origInject();

        const authTimeout = this.options.authTimeoutMs || 60000;
        await page.waitForFunction(
            () => {
                if (typeof window.Debug === 'undefined' || !window.Debug.VERSION) return false;
                try {
                    const st = window.require && window.require('WAWebSocketModel')?.Socket?.state;
                    if (st && st !== 'OPENING' && st !== 'UNLAUNCHED' && st !== 'PAIRING') return true;
                } catch {}
                try {
                    if (window.require && window.require('WAWebConnModel')?.Conn?.ref) return true;
                } catch {}
                if (document.querySelector('[data-ref]')) return true;
                return false;
            },
            { timeout: authTimeout },
        );

        const pageMode = await page.evaluate(() => {
            let sockState = null;
            try {
                sockState = window.require && window.require('WAWebSocketModel')?.Socket?.state || null;
            } catch {}
            return {
                hasSocket: Boolean(sockState),
                sockState,
                isLoginPath: location.pathname.startsWith('/login'),
            };
        });

        if (pageMode.hasSocket) {
            return origInject();
        }

        // New WhatsApp Web /login/ route where WAWebSocketModel.Socket is absent until linked
        try {
            await this.setDeviceName(this.options.deviceName, this.options.browserName);
        } catch {}

        await exposeIfAbsent(page, 'onQRChangedEvent', async (qr) => {
            if (qr) this.emit('qr', qr);
        });

        await exposeIfAbsent(page, 'onMawaidSocketReady', async () => {
            try {
                await origInject();
            } catch (err) {
                console.error('فشل استكمال الحقن بعد الدخول:', err && err.message ? err.message : err);
            }
        });

        await page.evaluate(async () => {
            if (window.__mawaidLoginHooked) return;
            window.__mawaidLoginHooked = true;

            let lastQr = null;
            const emitQr = (val) => {
                if (!val || val === lastQr) return;
                lastQr = val;
                window.onQRChangedEvent(val);
            };

            const extractFromDom = () => {
                const raw = document.querySelector('[data-ref]')?.getAttribute('data-ref') || '';
                if (!raw) return null;
                const hashIdx = raw.indexOf('#');
                return hashIdx > -1 ? raw.slice(hashIdx + 1) : raw;
            };

            let buildQr = null;
            try {
                const registrationInfo = await window.require('WAWebSignalStoreApi').waSignalStore.getRegistrationInfo();
                const noiseKeyPair = await window.require('WAWebUserPrefsInfoStore').waNoiseInfo.get();
                const staticKeyB64 = window.require('WABase64').encodeB64(noiseKeyPair.staticKeyPair.pubKey);
                const identityKeyB64 = window.require('WABase64').encodeB64(registrationInfo.identityKeyPair.pubKey);
                const advSecretKey = await window.require('WAWebUserPrefsMultiDevice').getADVSecretKey();
                const platform = window.require('WAWebCompanionRegClientUtils').DEVICE_PLATFORM;
                buildQr = (ref) => (ref ? `${ref},${staticKeyB64},${identityKeyB64},${advSecretKey},${platform}` : null);
            } catch {}

            try {
                const conn = window.require('WAWebConnModel')?.Conn;
                if (conn) {
                    const initial = (buildQr && buildQr(conn.ref)) || extractFromDom();
                    emitQr(initial);
                    conn.on('change:ref', (_, ref) => {
                        if (!ref) return;
                        emitQr((buildQr && buildQr(ref)) || extractFromDom());
                    });
                } else {
                    emitQr(extractFromDom());
                }
            } catch {
                emitQr(extractFromDom());
            }

            const domTimer = setInterval(() => {
                try {
                    const st = window.require && window.require('WAWebSocketModel')?.Socket?.state;
                    if (st && st !== 'UNPAIRED' && st !== 'UNPAIRED_IDLE' && st !== 'OPENING') {
                        clearInterval(domTimer);
                        window.onMawaidSocketReady();
                        return;
                    }
                } catch {}
                const domQr = extractFromDom();
                if (domQr) emitQr(domQr);
            }, 2000);
        });
    };
}

function createClient() {
    clearStaleLocks();
    const seq = ++clientSeq;
    let senderName = config.siteName || 'مواعيد';
    try { senderName = db.getSenderSettings().senderName || senderName; } catch {}
    const currentClient = new Client({
        authStrategy: new LocalAuth({ dataPath: config.authDir }),
        authTimeoutMs: 120000,
        deviceName: senderName,
        puppeteer: puppeteerOptions(),
    });
    installLoginCompat(currentClient);
    client = currentClient;
    messenger.init(currentClient);

    currentClient.on('qr', (qr) => {
        if (seq !== clientSeq) return;
        clearReconnectTimer();
        touchActivity();
        whatsappState.canRequestPairingCode = true;
        whatsappState.lastError = null;
        console.log('📱 امسح رمز QR من لوحة التحكم أو من الطرفية:');
        qrcodeTerminal.generate(qr, { small: true });
        QRCode.toDataURL(qr, {
            margin: 2,
            width: 320,
            color: { dark: '#111b21', light: '#ffffff' },
        })
            .then((url) => {
                if (seq !== clientSeq || whatsappState.connected || whatsappState.authenticated) return;
                whatsappState.qrDataUrl = url;
                whatsappState.qrUpdatedAt = Date.now();
                if (whatsappState.state !== 'pairing') {
                    whatsappState.state = 'qr';
                }
                emitStatus();
            })
            .catch((err) => {
                console.error('فشل توليد صورة QR:', err && err.message ? err.message : err);
            });
    });

    currentClient.on('code', (code) => {
        if (seq !== clientSeq || whatsappState.connected || whatsappState.authenticated) return;
        touchActivity();
        whatsappState.pairingCode = formatPairingCode(code);
        whatsappState.pairingUpdatedAt = Date.now();
        whatsappState.state = 'pairing';
        whatsappState.lastError = null;
        console.log('🔢 رمز ربط واتساب برقم الجوال:', whatsappState.pairingCode);
        emitStatus();
    });

    currentClient.on('authenticated', () => {
        if (seq !== clientSeq) return;
        touchActivity();
        console.log('🔐 تم المصادقة');
        whatsappState.authenticated = true;
        whatsappState.state = 'authenticated';
        whatsappState.qrDataUrl = null;
        whatsappState.pairingCode = null;
        whatsappState.pairingPhone = null;
        whatsappState.pairingUpdatedAt = null;
        whatsappState.canRequestPairingCode = false;
        whatsappState.lastError = null;
        emitStatus();
    });

    currentClient.on('loading_screen', (percent, message) => {
        if (seq !== clientSeq || whatsappState.connected) return;
        touchActivity();
        whatsappState.state = 'loading';
        whatsappState.loadingPercent = Number.isFinite(Number(percent)) ? Number(percent) : null;
        whatsappState.loadingMessage = message ? String(message) : null;
        emitStatus();
    });

    currentClient.on('ready', async () => {
        if (seq !== clientSeq) return;
        touchActivity();
        const info = currentClient.info || null;
        let sender = { senderName: config.siteName || 'مواعيد', syncWhatsappProfileName: true };
        try { sender = db.getSenderSettings(); } catch {}
        const displayName = sender.senderName || config.siteName || 'مواعيد';
        whatsappState.account = {
            phone: info && info.wid && info.wid.user ? String(info.wid.user) : '',
            name: displayName,
            profileName: info && info.pushname ? String(info.pushname) : '',
            displayNameSynced: null,
            platform: info && info.platform ? String(info.platform) : '',
            connectedAt: Date.now(),
        };
        if (whatsappState.account.phone) {
            try { db.setSetting('connected_whatsapp_phone', whatsappState.account.phone); } catch {}
        }
        whatsappState.connected = true;
        whatsappState.authenticated = true;
        whatsappState.state = 'ready';
        whatsappState.qrDataUrl = null;
        whatsappState.qrUpdatedAt = null;
        whatsappState.pairingCode = null;
        whatsappState.pairingPhone = null;
        whatsappState.pairingUpdatedAt = null;
        whatsappState.loadingPercent = null;
        whatsappState.loadingMessage = null;
        whatsappState.canRequestPairingCode = false;
        whatsappState.lastError = null;
        console.log(`✅ البوت جاهز (${displayName} — ${whatsappState.account.phone || 'واتساب متصل'})`);
        emitStatus();

        // Auto-deliver any new platform release updates once WhatsApp is ready
        setTimeout(() => {
            if (seq !== clientSeq || !whatsappState.connected) return;
            broadcasts.processPendingReleaseBroadcasts().catch((err) => {
                console.error('تعذر إرسال إشعارات التحديثات التلقائية:', err && err.message ? err.message : err);
            });
        }, 5000);

        if (sender.syncWhatsappProfileName && typeof currentClient.setDisplayName === 'function') {
            try {
                const ok = await currentClient.setDisplayName(displayName);
                if (seq === clientSeq && whatsappState.account) {
                    whatsappState.account.displayNameSynced = Boolean(ok);
                    emitStatus();
                }
                if (ok) {
                    console.log(`🏷️ تم ضبط اسم المرسل في واتساب إلى: ${displayName}`);
                } else {
                    console.log('ℹ️ تعذر تعديل اسم الملف الشخصي تلقائيًا (قد يكون حساب واتساب أعمال — عدّله من تطبيق واتساب أعمال)');
                }
            } catch (err) {
                console.error('تعذر تحديث اسم العرض في واتساب:', err && err.message ? err.message : err);
            }
        }
    });

    currentClient.on('disconnected', (reason) => {
        if (seq !== clientSeq) return;
        touchActivity();
        console.log('🔌 انقطع الاتصال:', reason);
        whatsappState.connected = false;
        whatsappState.authenticated = false;
        whatsappState.account = null;
        whatsappState.qrDataUrl = null;
        whatsappState.pairingCode = null;
        whatsappState.pairingPhone = null;
        whatsappState.canRequestPairingCode = false;
        whatsappState.state = 'disconnected';
        whatsappState.lastError = reason ? `انقطع الاتصال (${reason})` : 'انقطع الاتصال بواتساب';
        emitStatus();
        const isLogout = String(reason || '').toUpperCase().includes('LOGOUT');
        scheduleReconnect(6000, isLogout);
    });

    currentClient.on('auth_failure', (m) => {
        if (seq !== clientSeq) return;
        touchActivity();
        console.error('❌ فشلت المصادقة:', m);
        whatsappState.connected = false;
        whatsappState.authenticated = false;
        whatsappState.account = null;
        whatsappState.qrDataUrl = null;
        whatsappState.pairingCode = null;
        whatsappState.canRequestPairingCode = false;
        whatsappState.state = 'error';
        whatsappState.lastError = m ? `فشلت المصادقة: ${m}` : 'فشلت المصادقة مع واتساب';
        emitStatus();
        scheduleReconnect(8000);
    });

    currentClient.on('message', async (msg) => {
        if (seq !== clientSeq) return;
        try {
            await handleMessage(msg);
        } catch (err) {
            console.error('معالجة رسالة فشلت:', err);
        }
    });

    return { currentClient, seq };
}

function start() {
    resetStateForInit();
    const { currentClient, seq } = createClient();

    if (!watchdogTimer) {
        watchdogTimer = setInterval(() => {
            if (whatsappState.connected || whatsappState.busy || whatsappState.state === 'error') return;
            if (Date.now() - lastActivity < 150000) return;
            console.log('⏰ العميل صامت — إحياء...');
            touchActivity();
            scheduleReconnect(0);
        }, 45000);
    }

    initializeWithRetry(currentClient, seq, 0);
}

function initializeWithRetry(targetClient, seq, attempt) {
    if (seq !== clientSeq) return;
    targetClient.initialize().then(() => {
        if (seq !== clientSeq) {
            targetClient.destroy().catch(() => {});
        }
    }).catch(async (err) => {
        if (seq !== clientSeq) {
            targetClient.destroy().catch(() => {});
            return;
        }
        const msg = err && err.message ? err.message : String(err);
        console.error(`فشل إقلاع واتساب (محاولة ${attempt + 1}):`, msg);
        if (attempt >= 4) {
            console.error('توقفت المحاولات — يمكنك إعادة المحاولة من لوحة التحكم');
            whatsappState.state = 'error';
            whatsappState.lastError = `تعذر تشغيل جلسة واتساب: ${msg}`;
            whatsappState.canRequestPairingCode = false;
            emitStatus();
            return;
        }
        whatsappState.lastError = `إعادة محاولة الاتصال (${attempt + 1}/5)…`;
        emitStatus();
        console.log('إعادة المحاولة بعد 10 ثوانٍ...');
        setTimeout(async () => {
            if (seq !== clientSeq || whatsappState.busy) return;
            try {
                await targetClient.destroy();
            } catch {
            }
            if (seq !== clientSeq || whatsappState.busy) return;
            const next = createClient();
            initializeWithRetry(next.currentClient, next.seq, attempt + 1);
        }, 10000);
    });
}

function makeError(message, statusCode) {
    const err = new Error(message);
    err.statusCode = statusCode;
    return err;
}

async function requestPairingCode(rawPhone) {
    if (whatsappState.connected || whatsappState.authenticated) {
        throw makeError('واتساب مرتبط بالفعل — افصله أولًا لربط رقم آخر', 409);
    }
    if (whatsappState.busy) {
        throw makeError('هناك عملية جارية حاليًا — انتظر لحظة ثم حاول مجددًا', 409);
    }
    const phone = normalizePhone(rawPhone);
    if (!/^\d{10,15}$/.test(phone)) {
        throw makeError('أدخل رقم جوال صحيح بالصيغة الدولية (مثل 9665XXXXXXXX أو 05XXXXXXXX)', 400);
    }
    if (!client || !client.pupPage || !whatsappState.canRequestPairingCode) {
        throw makeError('جلسة واتساب ما زالت قيد التهيئة — انتظر بضع ثوانٍ حتى يجهز الربط ثم حاول مجددًا', 503);
    }

    whatsappState.busy = true;
    whatsappState.lastError = null;
    whatsappState.pairingPhone = phone;
    emitStatus();
    try {
        const page = client.pupPage;
        const activeClient = client;
        await exposeIfAbsent(page, 'onCodeReceivedEvent', async (c) => {
            if (c) activeClient.emit('code', c);
            return c;
        });
        const code = await page.evaluate(async (phoneNumber) => {
            const getCode = async () => {
                const api = window.require('WAWebAltDeviceLinkingApi');
                api.setPairingType('ALT_DEVICE_LINKING');
                await api.initializeAltDeviceLinking();
                return api.startAltLinkingFlow(phoneNumber, true);
            };
            if (window.codeInterval) {
                clearInterval(window.codeInterval);
            }
            window.codeInterval = setInterval(async () => {
                try {
                    const state = window.require('WAWebSocketModel')?.Socket?.state;
                    if (state && state !== 'UNPAIRED' && state !== 'UNPAIRED_IDLE') {
                        clearInterval(window.codeInterval);
                        return;
                    }
                    const nextCode = await getCode();
                    window.onCodeReceivedEvent(nextCode);
                } catch {}
            }, 180000);
            return window.onCodeReceivedEvent(await getCode());
        }, phone);

        const formattedCode = formatPairingCode(code);
        touchActivity();
        whatsappState.pairingCode = formattedCode;
        whatsappState.pairingUpdatedAt = Date.now();
        whatsappState.state = 'pairing';
        whatsappState.lastError = null;
        return { code: String(code), formattedCode, phone };
    } catch (err) {
        whatsappState.pairingPhone = null;
        const detail = err && err.message ? err.message : String(err);
        whatsappState.lastError = `تعذر توليد كود الربط: ${detail}`;
        throw makeError(`تعذر توليد كود الربط — تأكد من صحة الرقم وحاول مجددًا (${detail})`, 500);
    } finally {
        whatsappState.busy = false;
        emitStatus();
    }
}

async function switchToQr() {
    if (whatsappState.connected || whatsappState.authenticated) return getStatus();
    if (whatsappState.busy) {
        throw makeError('هناك عملية جارية حاليًا — انتظر لحظة', 409);
    }
    whatsappState.pairingCode = null;
    whatsappState.pairingPhone = null;
    whatsappState.pairingUpdatedAt = null;
    if (client && client.pupPage && whatsappState.state === 'pairing') {
        try {
            await client.pupPage.evaluate(async () => {
                if (window.codeInterval) {
                    clearInterval(window.codeInterval);
                    window.codeInterval = undefined;
                }
                try { window.require('WAWebLaunchSocketUtils')?.refreshQR?.(); } catch {}
                try { window.require('WAWebCmd')?.Cmd?.refreshQR?.(); } catch {}
                try {
                    const api = window.require('WAWebAltDeviceLinkingApi');
                    api?.setPairingType?.('QR_LINKING');
                    await api?.initializeQRLinking?.();
                } catch {}
            });
        } catch {
            return restartConnection();
        }
    }
    whatsappState.state = whatsappState.qrDataUrl ? 'qr' : 'initializing';
    whatsappState.lastError = null;
    emitStatus();
    return getStatus();
}

async function runLifecycle(fn) {
    if (lifecyclePromise) return lifecyclePromise;
    whatsappState.busy = true;
    emitStatus();
    lifecyclePromise = (async () => {
        try {
            return await fn();
        } finally {
            whatsappState.busy = false;
            lifecyclePromise = null;
            emitStatus();
        }
    })();
    return lifecyclePromise;
}

async function destroyCurrentClient(doLogout) {
    clearReconnectTimer();
    const oldClient = client;
    clientSeq++;
    client = null;
    messenger.init(null);
    if (!oldClient) return;

    if (doLogout && oldClient.pupPage) {
        try {
            await Promise.race([
                oldClient.logout(),
                new Promise((resolve) => setTimeout(resolve, 8000)),
            ]);
        } catch {
        }
    }
    try {
        await Promise.race([
            oldClient.destroy(),
            new Promise((resolve) => setTimeout(resolve, 6000)),
        ]);
    } catch {
    }
}

function restartConnection() {
    return runLifecycle(async () => {
        console.log('🔄 إعادة تهيئة اتصال واتساب...');
        await destroyCurrentClient(false);
        resetStateForInit();
        touchActivity();
        const { currentClient, seq } = createClient();
        initializeWithRetry(currentClient, seq, 0);
        return getStatus();
    });
}

function disconnectAndLogout() {
    return runLifecycle(async () => {
        console.log('🔓 فصل حساب واتساب ومسح الجلسة...');
        try { db.deleteSetting('connected_whatsapp_phone'); } catch {}
        await destroyCurrentClient(true);
        removeSessionDir();
        resetStateForInit();
        touchActivity();
        const { currentClient, seq } = createClient();
        initializeWithRetry(currentClient, seq, 0);
        return getStatus();
    });
}

async function applySenderName(name, syncProfile = true) {
    const cleanName = String(name || config.siteName || 'مواعيد').trim().slice(0, 40) || 'مواعيد';
    if (whatsappState.account) {
        whatsappState.account.name = cleanName;
    }
    let whatsappProfileUpdated = null;
    if (syncProfile && whatsappState.connected && client && typeof client.setDisplayName === 'function') {
        try {
            const ok = await client.setDisplayName(cleanName);
            whatsappProfileUpdated = Boolean(ok);
            if (whatsappState.account) {
                whatsappState.account.displayNameSynced = whatsappProfileUpdated;
            }
        } catch {
            whatsappProfileUpdated = false;
        }
    }
    emitStatus();
    return { senderName: cleanName, whatsappProfileUpdated };
}

module.exports = {
    start,
    getStatus,
    subscribeStatus,
    requestPairingCode,
    switchToQr,
    restartConnection,
    disconnectAndLogout,
    clearPending,
    handleMessage,
    applySenderName,
};