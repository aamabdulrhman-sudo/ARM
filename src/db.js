const { DatabaseSync } = require('node:sqlite');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { config } = require('./config');

let db = null;

function init() {
    fs.mkdirSync(config.dataDir, { recursive: true });
    db = new DatabaseSync(path.join(config.dataDir, 'mawaid.db'));
    db.exec(`
        CREATE TABLE IF NOT EXISTS appointments (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            chat_jid TEXT NOT NULL,
            title TEXT NOT NULL,
            event_at INTEGER NOT NULL,
            stage INTEGER NOT NULL DEFAULT 0,
            next_reminder_at INTEGER,
            status TEXT NOT NULL DEFAULT 'active',
            created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_appt_due ON appointments(status, next_reminder_at);
        CREATE INDEX IF NOT EXISTS idx_appt_chat ON appointments(chat_jid, status);
        CREATE TABLE IF NOT EXISTS owner (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            username TEXT NOT NULL,
            password_hash TEXT NOT NULL,
            created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS contacts (
            jid TEXT PRIMARY KEY,
            name TEXT NOT NULL DEFAULT '',
            updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS promo_codes (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            code TEXT NOT NULL UNIQUE,
            discount_type TEXT NOT NULL CHECK (discount_type IN ('percent', 'fixed')),
            discount_value REAL NOT NULL,
            max_uses INTEGER,
            used_count INTEGER NOT NULL DEFAULT 0,
            expires_at INTEGER,
            active INTEGER NOT NULL DEFAULT 1,
            created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS activity_logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            action TEXT NOT NULL CHECK (action IN ('add', 'remove')),
            actor TEXT NOT NULL,
            source TEXT NOT NULL,
            jid TEXT NOT NULL,
            phone TEXT NOT NULL,
            name TEXT NOT NULL DEFAULT '',
            meta TEXT NOT NULL DEFAULT '{}',
            created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_logs_created ON activity_logs(created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_logs_action ON activity_logs(action, created_at DESC);
        CREATE TABLE IF NOT EXISTS payment_orders (
            id TEXT PRIMARY KEY,
            jid TEXT NOT NULL,
            phone TEXT NOT NULL,
            name TEXT NOT NULL,
            promo_code TEXT NOT NULL DEFAULT '',
            base_price REAL NOT NULL DEFAULT 0,
            final_price REAL NOT NULL DEFAULT 0,
            currency TEXT NOT NULL DEFAULT 'SAR',
            status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'failed', 'expired')),
            stream_consumer_id TEXT NOT NULL DEFAULT '',
            stream_product_id TEXT NOT NULL DEFAULT '',
            stream_payment_link_id TEXT NOT NULL DEFAULT '',
            stream_payment_url TEXT NOT NULL DEFAULT '',
            stream_invoice_id TEXT NOT NULL DEFAULT '',
            stream_payment_id TEXT NOT NULL DEFAULT '',
            client_meta TEXT NOT NULL DEFAULT '{}',
            failure_reason TEXT NOT NULL DEFAULT '',
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            paid_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_pay_orders_created ON payment_orders(created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_pay_orders_link ON payment_orders(stream_payment_link_id);
        CREATE INDEX IF NOT EXISTS idx_pay_orders_status ON payment_orders(status, created_at DESC);
        CREATE TABLE IF NOT EXISTS chat_history (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            chat_jid TEXT NOT NULL,
            role TEXT NOT NULL CHECK (role IN ('user', 'model')),
            content TEXT NOT NULL,
            created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_chat_history_jid ON chat_history(chat_jid, id DESC);
    `);

    const contactCols = new Set(db.prepare('PRAGMA table_info(contacts)').all().map((c) => c.name));
    if (!contactCols.has('promo_code')) {
        db.exec("ALTER TABLE contacts ADD COLUMN promo_code TEXT NOT NULL DEFAULT ''");
    }
    if (!contactCols.has('final_price')) {
        db.exec('ALTER TABLE contacts ADD COLUMN final_price REAL');
    }
    if (!contactCols.has('plan_tier')) {
        db.exec("ALTER TABLE contacts ADD COLUMN plan_tier TEXT NOT NULL DEFAULT 'pro'");
    }
    if (!contactCols.has('appointment_limit')) {
        db.exec('ALTER TABLE contacts ADD COLUMN appointment_limit INTEGER');
    }
    if (!contactCols.has('calendar_token')) {
        db.exec("ALTER TABLE contacts ADD COLUMN calendar_token TEXT NOT NULL DEFAULT ''");
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_contacts_cal_token ON contacts(calendar_token)');

    // Backfill private calendar tokens for any existing subscribers
    const missingTokens = db.prepare("SELECT jid FROM contacts WHERE calendar_token = '' OR calendar_token IS NULL").all();
    for (const row of missingTokens) {
        const tok = crypto.randomBytes(24).toString('hex');
        db.prepare('UPDATE contacts SET calendar_token = ? WHERE jid = ?').run(tok, row.jid);
    }

    const logCols = new Set(db.prepare('PRAGMA table_info(activity_logs)').all().map((c) => c.name));
    if (!logCols.has('ip')) {
        db.exec("ALTER TABLE activity_logs ADD COLUMN ip TEXT NOT NULL DEFAULT ''");
    }
    if (!logCols.has('user_agent')) {
        db.exec("ALTER TABLE activity_logs ADD COLUMN user_agent TEXT NOT NULL DEFAULT ''");
    }
    if (!logCols.has('device_fingerprint')) {
        db.exec("ALTER TABLE activity_logs ADD COLUMN device_fingerprint TEXT NOT NULL DEFAULT ''");
    }
}

function addAppointment(chatJid, title, eventAtMs, stage, nextReminderAtMs) {
    const stmt = db.prepare(`
        INSERT INTO appointments (chat_jid, title, event_at, stage, next_reminder_at, status, created_at)
        VALUES (?, ?, ?, ?, ?, 'active', ?)
    `);
    const result = stmt.run(chatJid, title, eventAtMs, stage, nextReminderAtMs, Date.now());
    return Number(result.lastInsertRowid);
}

function listActive(chatJid) {
    return db.prepare(`
        SELECT * FROM appointments
        WHERE chat_jid = ? AND status = 'active'
        ORDER BY event_at ASC
    `).all(chatJid);
}

function getById(id) {
    return db.prepare('SELECT * FROM appointments WHERE id = ?').get(id);
}

function cancel(id, chatJid) {
    const row = getById(id);
    if (!row || row.chat_jid !== chatJid || row.status !== 'active') return false;
    db.prepare("UPDATE appointments SET status = 'cancelled', next_reminder_at = NULL WHERE id = ?").run(id);
    return true;
}

function updateAppointment(id, chatJid, { title, eventAtMs, stage, nextReminderAtMs }) {
    const row = getById(id);
    if (!row || row.chat_jid !== chatJid || row.status !== 'active') return null;
    const nextTitle = title ? String(title).trim().slice(0, 200) : row.title;
    const nextEventAt = Number.isFinite(Number(eventAtMs)) ? Number(eventAtMs) : Number(row.event_at);
    const nextStage = Number.isFinite(Number(stage)) ? Number(stage) : Number(row.stage);
    const nextRem = nextReminderAtMs !== undefined ? nextReminderAtMs : row.next_reminder_at;
    db.prepare(`
        UPDATE appointments
        SET title = ?, event_at = ?, stage = ?, next_reminder_at = ?
        WHERE id = ? AND chat_jid = ?
    `).run(nextTitle, nextEventAt, nextStage, nextRem, id, chatJid);
    return getById(id);
}

function addChatMessage(chatJid, role, content) {
    const clean = String(content || '').trim().slice(0, 3000);
    if (!clean || (role !== 'user' && role !== 'model')) return;
    db.prepare('INSERT INTO chat_history (chat_jid, role, content, created_at) VALUES (?, ?, ?, ?)')
        .run(String(chatJid), role, clean, Date.now());
    // Keep only the latest 24 messages per subscriber
    db.prepare(`
        DELETE FROM chat_history
        WHERE chat_jid = ? AND id NOT IN (
            SELECT id FROM chat_history WHERE chat_jid = ? ORDER BY id DESC LIMIT 24
        )
    `).run(String(chatJid), String(chatJid));
}

function getChatHistory(chatJid, limit = 12) {
    const safeLimit = Math.min(24, Math.max(1, parseInt(limit, 10) || 12));
    const rows = db.prepare(`
        SELECT role, content, created_at FROM chat_history
        WHERE chat_jid = ?
        ORDER BY id DESC
        LIMIT ?
    `).all(String(chatJid), safeLimit);
    return rows.reverse();
}

function clearChatHistory(chatJid) {
    db.prepare('DELETE FROM chat_history WHERE chat_jid = ?').run(String(chatJid));
}

function cancelAllForChat(chatJid) {
    const res = db.prepare("UPDATE appointments SET status = 'cancelled', next_reminder_at = NULL WHERE chat_jid = ? AND status = 'active'").run(chatJid);
    return Number(res.changes || 0);
}

function dueReminders(nowMs) {
    return db.prepare(`
        SELECT * FROM appointments
        WHERE status = 'active' AND next_reminder_at IS NOT NULL AND next_reminder_at <= ?
        ORDER BY next_reminder_at ASC
    `).all(nowMs);
}

function updateReminder(id, stage, nextReminderAtMs, status) {
    db.prepare(`
        UPDATE appointments SET stage = ?, next_reminder_at = ?, status = ?
        WHERE id = ?
    `).run(stage, nextReminderAtMs, status, id);
}

function markPast(nowMs) {
    db.prepare(`
        UPDATE appointments SET status = 'past', next_reminder_at = NULL
        WHERE status = 'active' AND event_at < ?
    `).run(nowMs);
}

function getOwner() {
    return db.prepare('SELECT username, password_hash FROM owner WHERE id = 1').get() || null;
}

function setOwner(username, passwordHash) {
    db.prepare(`
        INSERT INTO owner (id, username, password_hash, created_at)
        VALUES (1, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET username = excluded.username, password_hash = excluded.password_hash
    `).run(username, passwordHash, Date.now());
}

function upsertContact(jid, name, overwriteName = false, extra = null) {
    const cleanName = String(name || '').trim().slice(0, 120);
    const promoCode = extra && extra.promoCode ? String(extra.promoCode).trim().toUpperCase().slice(0, 40) : '';
    const finalPrice = extra && Number.isFinite(Number(extra.finalPrice)) ? Number(extra.finalPrice) : null;
    const planTier = extra && extra.planTier === 'free' ? 'free' : 'pro';
    const appointmentLimit = planTier === 'free'
        ? Math.max(1, parseInt(extra && extra.appointmentLimit != null ? extra.appointmentLimit : 3, 10) || 3)
        : null;
    const existing = db.prepare('SELECT jid, calendar_token FROM contacts WHERE jid = ?').get(jid);
    const calToken = (existing && existing.calendar_token) || crypto.randomBytes(24).toString('hex');
    if (overwriteName) {
        db.prepare(`
            INSERT INTO contacts (jid, name, updated_at, promo_code, final_price, plan_tier, appointment_limit, calendar_token)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(jid) DO UPDATE SET
                name = CASE WHEN excluded.name != '' THEN excluded.name ELSE contacts.name END,
                updated_at = excluded.updated_at,
                promo_code = excluded.promo_code,
                final_price = excluded.final_price,
                plan_tier = excluded.plan_tier,
                appointment_limit = excluded.appointment_limit,
                calendar_token = CASE WHEN contacts.calendar_token != '' THEN contacts.calendar_token ELSE excluded.calendar_token END
        `).run(jid, cleanName, Date.now(), promoCode, finalPrice, planTier, appointmentLimit, calToken);
    } else {
        db.prepare(`
            INSERT INTO contacts (jid, name, updated_at, plan_tier, appointment_limit, calendar_token)
            VALUES (?, ?, ?, 'pro', NULL, ?)
            ON CONFLICT(jid) DO UPDATE SET
                name = CASE WHEN contacts.name = '' AND excluded.name != '' THEN excluded.name ELSE contacts.name END,
                updated_at = excluded.updated_at,
                calendar_token = CASE WHEN contacts.calendar_token != '' THEN contacts.calendar_token ELSE excluded.calendar_token END
        `).run(jid, cleanName, Date.now(), calToken);
    }
    return { existed: Boolean(existing), calendarToken: calToken };
}

function normalizeDigits(raw) {
    const arabicDigits = {
        '٠': '0', '١': '1', '٢': '2', '٣': '3', '٤': '4',
        '٥': '5', '٦': '6', '٧': '7', '٨': '8', '٩': '9',
        '۰': '0', '۱': '1', '۲': '2', '۳': '3', '۴': '4',
        '۵': '5', '۶': '6', '۷': '7', '۸': '8', '۹': '9',
    };
    return String(raw || '').replace(/[٠-٩۰-۹]/g, (d) => arabicDigits[d] || d);
}

function normalizePhone(raw) {
    let s = normalizeDigits(raw).replace(/\D/g, '');
    if (s.startsWith('00')) s = s.slice(2);
    if (/^05\d{8}$/.test(s)) s = '966' + s.slice(1);
    return s;
}

function getContact(jid) {
    return db.prepare('SELECT jid, name, updated_at, promo_code, final_price, plan_tier, appointment_limit, calendar_token FROM contacts WHERE jid = ?').get(jid) || null;
}

function getContactByCalendarToken(token) {
    const clean = String(token || '').trim();
    if (!/^[a-f0-9]{24,64}$/i.test(clean)) return null;
    return db.prepare('SELECT jid, name, updated_at, promo_code, final_price, plan_tier, appointment_limit, calendar_token FROM contacts WHERE calendar_token = ?').get(clean) || null;
}

function ensureCalendarToken(jid) {
    const contact = getContactByJidOrPhone(jid);
    if (!contact) return null;
    if (contact.calendar_token) return contact.calendar_token;
    const tok = crypto.randomBytes(24).toString('hex');
    db.prepare('UPDATE contacts SET calendar_token = ? WHERE jid = ?').run(tok, contact.jid);
    return tok;
}

function checkAppointmentQuota(jid) {
    const contact = getContactByJidOrPhone(jid);
    if (!contact) {
        return { allowed: false, used: 0, limit: 0, remaining: 0, tier: 'none' };
    }
    const tier = contact.plan_tier === 'free' ? 'free' : 'pro';
    const limit = tier === 'free' && contact.appointment_limit != null
        ? Math.max(1, Number(contact.appointment_limit))
        : null;
    const row = db.prepare("SELECT COUNT(*) AS c FROM appointments WHERE chat_jid = ? AND status != 'cancelled'").get(contact.jid);
    const used = Number((row && row.c) || 0);
    if (limit === null) {
        return { allowed: true, used, limit: null, remaining: null, tier };
    }
    const remaining = Math.max(0, limit - used);
    return { allowed: used < limit, used, limit, remaining, tier };
}

function getContactByJidOrPhone(rawJidOrPhone) {
    const raw = String(rawJidOrPhone || '').trim();
    if (!raw) return null;
    const direct = getContact(raw);
    if (direct) return direct;
    // Do not treat WhatsApp LIDs, groups, or newsletters as phone numbers directly
    if (raw.includes('@') && !raw.endsWith('@c.us') && !raw.endsWith('@s.whatsapp.net')) {
        return null;
    }
    const phonePart = raw.includes('@') ? raw.split('@')[0] : raw;
    const normalized = normalizePhone(phonePart);
    if (!/^\d{10,15}$/.test(normalized)) return null;
    return getContact(`${normalized}@c.us`);
}

function isSubscribed(rawJidOrPhone) {
    return Boolean(getContactByJidOrPhone(rawJidOrPhone));
}

function getContacts() {
    return db.prepare('SELECT jid, name, updated_at, promo_code, final_price, plan_tier, appointment_limit, calendar_token FROM contacts ORDER BY updated_at DESC').all();
}

function deleteContact(jid) {
    db.prepare('DELETE FROM contacts WHERE jid = ?').run(jid);
}

function clearContacts() {
    db.prepare('DELETE FROM contacts').run();
}

function getAppointmentSummary() {
    const nowMs = Date.now();
    return db.prepare(`
        SELECT chat_jid,
            COUNT(*) AS total,
            SUM(CASE WHEN status = 'active' AND event_at >= ? THEN 1 ELSE 0 END) AS active,
            MIN(CASE WHEN status = 'active' AND event_at >= ? THEN event_at END) AS next_at
        FROM appointments
        GROUP BY chat_jid
    `).all(nowMs, nowMs);
}

function listByChat(chatJid) {
    return db.prepare(`
        SELECT * FROM appointments
        WHERE chat_jid = ?
        ORDER BY event_at DESC
    `).all(chatJid);
}

function getSetting(key) {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    return row ? row.value : '';
}

function setSetting(key, value) {
    db.prepare(`
        INSERT INTO settings (key, value) VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(key, String(value || ''));
}

function deleteSetting(key) {
    db.prepare('DELETE FROM settings WHERE key = ?').run(key);
}

function defaultPlan() {
    const parsedPrice = Number(config.subscriptionPriceSar);
    return {
        nameAr: 'الباقة الاحترافية — راحة بالك تبدأ هنا',
        nameEn: 'Pro Plan — Never Miss What Matters',
        basePrice: Number.isFinite(parsedPrice) && parsedPrice >= 0 ? parsedPrice : 29,
        periodAr: 'ريال / شهريًا — أقل من ريال واحد في اليوم!',
        periodEn: 'SAR / month — less than 1 SAR a day!',
        directDiscountType: 'none',
        directDiscountValue: 0,
        directDiscountLabelAr: '',
        directDiscountLabelEn: '',
        featuresAr: [
            'مواعيد غير محدودة — وداعًا لنسيان موعد طبيب أو اجتماع مهم أو رحلة طيران',
            'وكيلك الذكي الشخصي 24/7 في واتساب: يفهم كلامك، رسائلك الصوتية، الصور، وملفات PDF في ثوانٍ',
            'ربط تلقائي ومباشر بتقويم جوالك وجهازك (آيفون، أندرويد، Google، Outlook) بتقويم خاص بك وحدك',
            'تذكير ذكي مزدوج (قبل الموعد بيوم وصباح يومه) بالتاريخين الميلادي والهجري لتصل دائمًا قبل الوقت',
            'تعديل وتأجيل وحذف واستعراض جدولك كاملًا برسالة صوتية أو نصية عابرة — بدون أي تطبيق إضافي',
        ],
        featuresEn: [
            'Unlimited appointments — never miss a doctor visit, client meeting, flight, or deadline again',
            'Your 24/7 Personal AI Agent inside WhatsApp: understands text, voice notes, images, and PDFs instantly',
            'Private 1-tap calendar sync with iPhone, Android, Google Calendar & Outlook — strictly yours alone',
            'Smart double reminders (day before & morning of event) in Gregorian & Hijri so you are always ahead',
            'Reschedule, cancel, or ask about your week in natural conversation — zero extra apps needed',
        ],
        freeEnabled: true,
        freeMaxAppointments: 3,
        freeNameAr: 'الباقة المجانية — جرّب بنفسك الآن',
        freeNameEn: 'Free Trial — Experience It Risk-Free',
        freeDescAr: 'سجّل مجانًا بدون بطاقة بنكية وجرّب الوكيل الذكي ومزامنة التقويم على مواعيدك الحقيقية.',
        freeDescEn: 'Sign up free with no card required and test the AI Agent & calendar sync on real appointments.',
        freeFeaturesAr: [
            'حتى {limit} مواعيد مجانية لتجربة الخدمة فعليًا',
            'تجربة الوكيل الذكي (نص + رسالة صوتية + صورة + PDF)',
            'رابط تقويم خاص بك يتزامن مع جوالك تلقائيًا',
            'تذكير تلقائي بالتاريخ الميلادي والهجري — وترقية فورية متى ما حبيت',
        ],
        freeFeaturesEn: [
            'Up to {limit} free appointments to test the full experience',
            'Full AI Agent access (text, voice notes, images & PDFs)',
            'Private personal calendar sync link for your phone',
            'Automatic Gregorian & Hijri reminders — upgrade anytime in seconds',
        ],
    };
}

function getPlan() {
    const def = defaultPlan();
    const raw = getSetting('subscription_plan');
    if (!raw) return def;
    try {
        const parsed = JSON.parse(raw);
        return {
            ...def,
            ...parsed,
            basePrice: Number.isFinite(Number(parsed.basePrice)) && Number(parsed.basePrice) >= 0
                ? Number(parsed.basePrice)
                : def.basePrice,
            directDiscountType: ['none', 'percent', 'fixed'].includes(parsed.directDiscountType)
                ? parsed.directDiscountType
                : 'none',
            directDiscountValue: Number.isFinite(Number(parsed.directDiscountValue)) && Number(parsed.directDiscountValue) >= 0
                ? Number(parsed.directDiscountValue)
                : 0,
            featuresAr: Array.isArray(parsed.featuresAr) && parsed.featuresAr.length ? parsed.featuresAr : def.featuresAr,
            featuresEn: Array.isArray(parsed.featuresEn) && parsed.featuresEn.length ? parsed.featuresEn : def.featuresEn,
            freeEnabled: parsed.freeEnabled !== undefined ? Boolean(parsed.freeEnabled) : def.freeEnabled,
            freeMaxAppointments: Math.min(100, Math.max(1, parseInt(parsed.freeMaxAppointments, 10) || def.freeMaxAppointments)),
            freeNameAr: String(parsed.freeNameAr || def.freeNameAr).trim().slice(0, 80) || def.freeNameAr,
            freeNameEn: String(parsed.freeNameEn || def.freeNameEn).trim().slice(0, 80) || def.freeNameEn,
            freeDescAr: String(parsed.freeDescAr || def.freeDescAr).trim().slice(0, 220) || def.freeDescAr,
            freeDescEn: String(parsed.freeDescEn || def.freeDescEn).trim().slice(0, 220) || def.freeDescEn,
            freeFeaturesAr: Array.isArray(parsed.freeFeaturesAr) && parsed.freeFeaturesAr.length ? parsed.freeFeaturesAr : def.freeFeaturesAr,
            freeFeaturesEn: Array.isArray(parsed.freeFeaturesEn) && parsed.freeFeaturesEn.length ? parsed.freeFeaturesEn : def.freeFeaturesEn,
        };
    } catch {
        return def;
    }
}

function savePlan(plan) {
    setSetting('subscription_plan', JSON.stringify(plan));
    return getPlan();
}

const DEFAULT_PAYMENT_METHODS = ['MADA', 'APPLE_PAY', 'VISA', 'MASTERCARD', 'SAMSUNG_PAY'];

function defaultStreamPaySettings() {
    return {
        enabled: Boolean(config.streamPayEnabled),
        mode: config.streamPayMode === 'live' ? 'live' : 'sandbox',
        baseUrl: config.streamPayBaseUrl || 'https://stream-app-service.streampay.sa/api/v2',
        apiKey: config.streamPayApiKey || '',
        apiSecret: config.streamPayApiSecret || '',
        webhookSecret: config.streamPayWebhookSecret || '',
        branchId: config.streamPayBranchId || '',
        publicBaseUrl: config.publicBaseUrl || '',
        currency: config.streamPayCurrency || 'SAR',
        billingType: 'ONE_OFF',
        vatExempt: false,
        productId: '',
        paymentMethods: [...DEFAULT_PAYMENT_METHODS],
    };
}

function getStreamPaySettings() {
    const def = defaultStreamPaySettings();
    const raw = getSetting('streampay_settings');
    if (!raw) return def;
    try {
        const p = JSON.parse(raw);
        const allowedMethods = ['MADA', 'APPLE_PAY', 'VISA', 'MASTERCARD', 'SAMSUNG_PAY', 'AMEX', 'STC_PAY'];
        const methods = Array.isArray(p.paymentMethods)
            ? p.paymentMethods.map((m) => String(m || '').toUpperCase()).filter((m) => allowedMethods.includes(m))
            : def.paymentMethods;
        return {
            enabled: Boolean(p.enabled),
            mode: p.mode === 'live' ? 'live' : 'sandbox',
            baseUrl: String(p.baseUrl || def.baseUrl).trim().replace(/\/+$/, '') || def.baseUrl,
            apiKey: String(p.apiKey || '').trim() || def.apiKey,
            apiSecret: String(p.apiSecret || '').trim() || def.apiSecret,
            webhookSecret: String(p.webhookSecret || '').trim() || def.webhookSecret,
            branchId: String(p.branchId || '').trim(),
            publicBaseUrl: String(p.publicBaseUrl || def.publicBaseUrl).trim().replace(/\/+$/, ''),
            currency: String(p.currency || def.currency).trim().toUpperCase() || 'SAR',
            billingType: p.billingType === 'RECURRING' ? 'RECURRING' : 'ONE_OFF',
            vatExempt: Boolean(p.vatExempt),
            productId: String(p.productId || '').trim(),
            paymentMethods: methods.length ? methods : def.paymentMethods,
        };
    } catch {
        return def;
    }
}

function saveStreamPaySettings(settings) {
    setSetting('streampay_settings', JSON.stringify(settings));
    return getStreamPaySettings();
}

function defaultSenderSettings() {
    return {
        senderName: config.siteName || 'مواعيد',
        syncWhatsappProfileName: true,
        prefixMessages: true,
    };
}

function getSenderSettings() {
    const def = defaultSenderSettings();
    const raw = getSetting('sender_settings');
    if (!raw) return def;
    try {
        const p = JSON.parse(raw);
        return {
            senderName: String(p.senderName || def.senderName).trim().slice(0, 40) || def.senderName,
            syncWhatsappProfileName: p.syncWhatsappProfileName !== undefined ? Boolean(p.syncWhatsappProfileName) : def.syncWhatsappProfileName,
            prefixMessages: p.prefixMessages !== undefined ? Boolean(p.prefixMessages) : def.prefixMessages,
        };
    } catch {
        return def;
    }
}

function saveSenderSettings(settings) {
    setSetting('sender_settings', JSON.stringify(settings));
    return getSenderSettings();
}

const VALID_GEMINI_MODELS = [
    'gemini-3.5-flash-lite',
    'gemini-3.5-flash',
    'gemini-3.8-flash',
    'gemini-flash-latest',
];

function defaultAgentSettings() {
    return {
        enabled: true,
        apiKey: config.geminiApiKey || '',
        model: config.geminiModel || 'gemini-3.5-flash-lite',
        customInstructions: '',
        maxHistory: 12,
    };
}

function getAgentSettings() {
    const def = defaultAgentSettings();
    const raw = getSetting('agent_settings');
    if (!raw) return def;
    try {
        const p = JSON.parse(raw);
        let model = String(p.model || def.model).trim();
        if (!model) model = 'gemini-3.5-flash-lite';
        return {
            enabled: p.enabled !== undefined ? Boolean(p.enabled) : def.enabled,
            apiKey: String(p.apiKey || '').trim() || def.apiKey,
            model,
            customInstructions: String(p.customInstructions || '').trim().slice(0, 1500),
            maxHistory: Math.min(24, Math.max(2, parseInt(p.maxHistory, 10) || def.maxHistory)),
        };
    } catch {
        return def;
    }
}

function saveAgentSettings(settings) {
    setSetting('agent_settings', JSON.stringify(settings));
    return getAgentSettings();
}

function createPaymentOrder(order) {
    const now = Date.now();
    db.prepare(`
        INSERT INTO payment_orders (
            id, jid, phone, name, promo_code, base_price, final_price, currency,
            status, stream_consumer_id, stream_product_id, stream_payment_link_id,
            stream_payment_url, stream_invoice_id, stream_payment_id, client_meta,
            failure_reason, created_at, updated_at, paid_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, '', '', ?, '', ?, ?, NULL)
    `).run(
        String(order.id),
        String(order.jid),
        String(order.phone),
        String(order.name || '').trim().slice(0, 120),
        String(order.promoCode || '').trim().toUpperCase().slice(0, 40),
        Number(order.basePrice || 0),
        Number(order.finalPrice || 0),
        String(order.currency || 'SAR').toUpperCase(),
        String(order.streamConsumerId || ''),
        String(order.streamProductId || ''),
        String(order.streamPaymentLinkId || ''),
        String(order.streamPaymentUrl || ''),
        JSON.stringify(order.clientMeta || {}),
        now,
        now,
    );
    return getPaymentOrder(order.id);
}

function getPaymentOrder(id) {
    return db.prepare('SELECT * FROM payment_orders WHERE id = ?').get(String(id || '')) || null;
}

function getPaymentOrderByLinkId(linkId) {
    if (!linkId) return null;
    return db.prepare('SELECT * FROM payment_orders WHERE stream_payment_link_id = ? ORDER BY created_at DESC LIMIT 1').get(String(linkId)) || null;
}

function getPaymentOrderByInvoiceId(invoiceId) {
    if (!invoiceId) return null;
    return db.prepare('SELECT * FROM payment_orders WHERE stream_invoice_id = ? ORDER BY created_at DESC LIMIT 1').get(String(invoiceId)) || null;
}

function markPaymentOrderPaid(id, { streamInvoiceId = '', streamPaymentId = '' } = {}) {
    const now = Date.now();
    const res = db.prepare(`
        UPDATE payment_orders
        SET status = 'paid',
            stream_invoice_id = CASE WHEN ? != '' THEN ? ELSE stream_invoice_id END,
            stream_payment_id = CASE WHEN ? != '' THEN ? ELSE stream_payment_id END,
            updated_at = ?,
            paid_at = COALESCE(paid_at, ?)
        WHERE id = ? AND status != 'paid'
    `).run(streamInvoiceId, streamInvoiceId, streamPaymentId, streamPaymentId, now, now, String(id));
    return { changed: Number(res.changes || 0) > 0, order: getPaymentOrder(id) };
}

function markPaymentOrderFailed(id, reason = '') {
    const now = Date.now();
    db.prepare(`
        UPDATE payment_orders
        SET status = CASE WHEN status = 'paid' THEN 'paid' ELSE 'failed' END,
            failure_reason = ?,
            updated_at = ?
        WHERE id = ?
    `).run(String(reason || '').slice(0, 300), now, String(id));
    return getPaymentOrder(id);
}

function listPaymentOrders(limit = 50) {
    const safeLimit = Math.min(200, Math.max(1, parseInt(limit, 10) || 50));
    return db.prepare('SELECT * FROM payment_orders ORDER BY created_at DESC LIMIT ?').all(safeLimit);
}

function listPromoCodes() {
    return db.prepare('SELECT * FROM promo_codes ORDER BY created_at DESC').all();
}

function getPromoByCode(code) {
    const clean = String(code || '').trim().toUpperCase();
    if (!clean) return null;
    return db.prepare('SELECT * FROM promo_codes WHERE UPPER(code) = ?').get(clean) || null;
}

function createPromoCode({ code, discountType, discountValue, maxUses, expiresAt }) {
    const cleanCode = String(code || '').trim().toUpperCase();
    const result = db.prepare(`
        INSERT INTO promo_codes (code, discount_type, discount_value, max_uses, used_count, expires_at, active, created_at)
        VALUES (?, ?, ?, ?, 0, ?, 1, ?)
    `).run(cleanCode, discountType, discountValue, maxUses, expiresAt, Date.now());
    return db.prepare('SELECT * FROM promo_codes WHERE id = ?').get(Number(result.lastInsertRowid));
}

function togglePromoCode(id, active) {
    db.prepare('UPDATE promo_codes SET active = ? WHERE id = ?').run(active ? 1 : 0, id);
    return db.prepare('SELECT * FROM promo_codes WHERE id = ?').get(id) || null;
}

function deletePromoCode(id) {
    db.prepare('DELETE FROM promo_codes WHERE id = ?').run(id);
}

function incrementPromoUsage(id) {
    db.prepare('UPDATE promo_codes SET used_count = used_count + 1 WHERE id = ?').run(id);
}

function addActivityLog({ action, actor, source, jid, phone, name, ip = '', userAgent = '', deviceFingerprint = '', meta }) {
    if (action !== 'add' && action !== 'remove') return;
    db.prepare(`
        INSERT INTO activity_logs (action, actor, source, jid, phone, name, ip, user_agent, device_fingerprint, meta, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
        action,
        String(actor || 'system'),
        String(source || ''),
        String(jid || ''),
        String(phone || ''),
        String(name || '').trim().slice(0, 120),
        String(ip || '').trim().slice(0, 100),
        String(userAgent || '').trim().slice(0, 500),
        String(deviceFingerprint || '').trim().slice(0, 64),
        JSON.stringify(meta || {}),
        Date.now(),
    );
}

function listActivityLogs({ action = 'all', q = '', limit = 200 } = {}) {
    const safeLimit = Math.min(500, Math.max(1, parseInt(limit, 10) || 200));
    const where = [];
    const params = [];
    if (action === 'add' || action === 'remove') {
        where.push('action = ?');
        params.push(action);
    }
    const cleanQ = String(q || '').trim();
    if (cleanQ) {
        where.push('(phone LIKE ? OR name LIKE ? OR ip LIKE ? OR device_fingerprint LIKE ?)');
        const like = `%${cleanQ}%`;
        params.push(like, like, like, like);
    }
    const sql = `
        SELECT id, action, actor, source, jid, phone, name, ip, user_agent, device_fingerprint, meta, created_at
        FROM activity_logs
        ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
        ORDER BY created_at DESC, id DESC
        LIMIT ?
    `;
    params.push(safeLimit);
    return db.prepare(sql).all(...params);
}

function getActivityLogStats() {
    const row = db.prepare(`
        SELECT
            COUNT(*) AS total,
            SUM(CASE WHEN action = 'add' THEN 1 ELSE 0 END) AS added,
            SUM(CASE WHEN action = 'remove' THEN 1 ELSE 0 END) AS removed
        FROM activity_logs
    `).get() || {};
    return {
        total: Number(row.total || 0),
        added: Number(row.added || 0),
        removed: Number(row.removed || 0),
    };
}

module.exports = {
    init, addAppointment, listActive, getById, cancel, cancelAllForChat, updateAppointment, dueReminders, updateReminder, markPast,
    addChatMessage, getChatHistory, clearChatHistory,
    getOwner, setOwner, upsertContact, getContact, getContactByJidOrPhone, getContactByCalendarToken, ensureCalendarToken, checkAppointmentQuota, isSubscribed, getContacts, deleteContact, clearContacts, getAppointmentSummary, listByChat,
    getSetting, setSetting, deleteSetting,
    defaultPlan, getPlan, savePlan,
    getSenderSettings, saveSenderSettings,
    getAgentSettings, saveAgentSettings, VALID_GEMINI_MODELS,
    getStreamPaySettings, saveStreamPaySettings,
    createPaymentOrder, getPaymentOrder, getPaymentOrderByLinkId, getPaymentOrderByInvoiceId,
    markPaymentOrderPaid, markPaymentOrderFailed, listPaymentOrders,
    listPromoCodes, getPromoByCode, createPromoCode, togglePromoCode, deletePromoCode, incrementPromoUsage,
    addActivityLog, listActivityLogs, getActivityLogStats,
};