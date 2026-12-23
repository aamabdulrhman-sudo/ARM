const { DatabaseSync } = require('node:sqlite');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { config } = require('./config');

let db = null;
const changeListeners = new Set();

function onDataChanged(fn) {
    if (typeof fn === 'function') changeListeners.add(fn);
    return () => changeListeners.delete(fn);
}

function emitDataChanged(reason) {
    for (const fn of changeListeners) {
        try { fn(reason || 'data_change'); } catch {}
    }
}

function getDbPath() {
    return path.join(config.dataDir, 'mawaid.db');
}

function init() {
    fs.mkdirSync(config.dataDir, { recursive: true });
    db = new DatabaseSync(getDbPath());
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
        CREATE TABLE IF NOT EXISTS subscription_plans (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            slug TEXT NOT NULL UNIQUE,
            name_ar TEXT NOT NULL,
            name_en TEXT NOT NULL DEFAULT '',
            tagline_ar TEXT NOT NULL DEFAULT '',
            tagline_en TEXT NOT NULL DEFAULT '',
            badge_ar TEXT NOT NULL DEFAULT '',
            badge_en TEXT NOT NULL DEFAULT '',
            base_price REAL NOT NULL DEFAULT 0,
            direct_discount_type TEXT NOT NULL DEFAULT 'none' CHECK (direct_discount_type IN ('none', 'percent', 'fixed')),
            direct_discount_value REAL NOT NULL DEFAULT 0,
            direct_discount_label_ar TEXT NOT NULL DEFAULT '',
            direct_discount_label_en TEXT NOT NULL DEFAULT '',
            duration_value INTEGER NOT NULL DEFAULT 1,
            duration_unit TEXT NOT NULL DEFAULT 'months' CHECK (duration_unit IN ('days', 'weeks', 'months', 'years')),
            features_ar TEXT NOT NULL DEFAULT '[]',
            features_en TEXT NOT NULL DEFAULT '[]',
            is_featured INTEGER NOT NULL DEFAULT 0,
            active INTEGER NOT NULL DEFAULT 1,
            sort_order INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );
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
    if (!contactCols.has('plan_id')) {
        db.exec('ALTER TABLE contacts ADD COLUMN plan_id INTEGER');
    }
    if (!contactCols.has('plan_name')) {
        db.exec("ALTER TABLE contacts ADD COLUMN plan_name TEXT NOT NULL DEFAULT ''");
    }
    if (!contactCols.has('subscription_started_at')) {
        db.exec('ALTER TABLE contacts ADD COLUMN subscription_started_at INTEGER');
    }
    if (!contactCols.has('subscription_expires_at')) {
        db.exec('ALTER TABLE contacts ADD COLUMN subscription_expires_at INTEGER');
    }
    if (!contactCols.has('free_trial_used')) {
        db.exec('ALTER TABLE contacts ADD COLUMN free_trial_used INTEGER NOT NULL DEFAULT 0');
    }
    if (!contactCols.has('google_cal_tokens')) {
        db.exec("ALTER TABLE contacts ADD COLUMN google_cal_tokens TEXT NOT NULL DEFAULT ''");
    }
    if (!contactCols.has('google_cal_email')) {
        db.exec("ALTER TABLE contacts ADD COLUMN google_cal_email TEXT NOT NULL DEFAULT ''");
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_contacts_cal_token ON contacts(calendar_token)');

    const apptCols = new Set(db.prepare('PRAGMA table_info(appointments)').all().map((c) => c.name));
    if (!apptCols.has('google_event_id')) {
        db.exec("ALTER TABLE appointments ADD COLUMN google_event_id TEXT NOT NULL DEFAULT ''");
    }

    const orderCols = new Set(db.prepare('PRAGMA table_info(payment_orders)').all().map((c) => c.name));
    if (!orderCols.has('plan_id')) {
        db.exec('ALTER TABLE payment_orders ADD COLUMN plan_id INTEGER');
    }
    if (!orderCols.has('plan_name')) {
        db.exec("ALTER TABLE payment_orders ADD COLUMN plan_name TEXT NOT NULL DEFAULT ''");
    }
    if (!orderCols.has('duration_value')) {
        db.exec('ALTER TABLE payment_orders ADD COLUMN duration_value INTEGER NOT NULL DEFAULT 1');
    }
    if (!orderCols.has('duration_unit')) {
        db.exec("ALTER TABLE payment_orders ADD COLUMN duration_unit TEXT NOT NULL DEFAULT 'months'");
    }

    // Backfill private calendar tokens for any existing subscribers
    const missingTokens = db.prepare("SELECT jid FROM contacts WHERE calendar_token = '' OR calendar_token IS NULL").all();
    for (const row of missingTokens) {
        const tok = crypto.randomBytes(24).toString('hex');
        db.prepare('UPDATE contacts SET calendar_token = ? WHERE jid = ?').run(tok, row.jid);
    }

    seedDefaultPlansIfEmpty();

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

    db.exec(`
        CREATE TABLE IF NOT EXISTS linked_contacts (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            owner_jid TEXT NOT NULL,
            contact_name TEXT NOT NULL,
            contact_phone TEXT NOT NULL,
            contact_jid TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            UNIQUE(owner_jid, contact_jid)
        );
        CREATE INDEX IF NOT EXISTS idx_linked_contacts_owner ON linked_contacts(owner_jid, updated_at DESC);

        CREATE TABLE IF NOT EXISTS appointment_shares (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            appointment_id INTEGER NOT NULL,
            owner_jid TEXT NOT NULL,
            owner_name TEXT NOT NULL DEFAULT '',
            recipient_name TEXT NOT NULL DEFAULT '',
            recipient_phone TEXT NOT NULL,
            recipient_jid TEXT NOT NULL,
            is_recipient_subscriber INTEGER NOT NULL DEFAULT 0,
            recipient_appointment_id INTEGER,
            status TEXT NOT NULL DEFAULT 'sent',
            guest_reply_count INTEGER NOT NULL DEFAULT 0,
            last_guest_reply_at INTEGER,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_shares_appt ON appointment_shares(appointment_id);
        CREATE INDEX IF NOT EXISTS idx_shares_recipient ON appointment_shares(recipient_jid, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_shares_owner ON appointment_shares(owner_jid, created_at DESC);

        CREATE TABLE IF NOT EXISTS broadcasts (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            release_key TEXT UNIQUE,
            title TEXT NOT NULL,
            message TEXT NOT NULL,
            created_by TEXT NOT NULL DEFAULT 'system',
            target_mode TEXT NOT NULL DEFAULT 'active',
            created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_broadcasts_created ON broadcasts(created_at DESC);

        CREATE TABLE IF NOT EXISTS broadcast_deliveries (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            broadcast_id INTEGER NOT NULL,
            chat_jid TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'sent' CHECK (status IN ('sent', 'failed')),
            error TEXT NOT NULL DEFAULT '',
            sent_at INTEGER NOT NULL,
            UNIQUE(broadcast_id, chat_jid)
        );
        CREATE INDEX IF NOT EXISTS idx_bcast_deliv_bid ON broadcast_deliveries(broadcast_id, status);
    `);
}

function addAppointment(chatJid, title, eventAtMs, stage, nextReminderAtMs) {
    const stmt = db.prepare(`
        INSERT INTO appointments (chat_jid, title, event_at, stage, next_reminder_at, status, created_at)
        VALUES (?, ?, ?, ?, ?, 'active', ?)
    `);
    const result = stmt.run(chatJid, title, eventAtMs, stage, nextReminderAtMs, Date.now());
    const id = Number(result.lastInsertRowid);
    emitDataChanged('appointment_added');
    return id;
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
    emitDataChanged('appointment_cancelled');
    return true;
}

function setAppointmentGoogleEventId(id, googleEventId) {
    db.prepare('UPDATE appointments SET google_event_id = ? WHERE id = ?').run(String(googleEventId || ''), Number(id));
}

function setContactGoogleCalendar(jid, tokensObj, email = '') {
    const raw = tokensObj ? JSON.stringify(tokensObj) : '';
    db.prepare('UPDATE contacts SET google_cal_tokens = ?, google_cal_email = ? WHERE jid = ?')
        .run(raw, String(email || '').trim().slice(0, 160), String(jid));
    emitDataChanged('google_calendar_updated');
}

function getContactGoogleCalendar(jid) {
    const row = db.prepare('SELECT jid, google_cal_tokens, google_cal_email FROM contacts WHERE jid = ?').get(String(jid || ''));
    if (!row || !row.google_cal_tokens) return null;
    try {
        const tokens = JSON.parse(row.google_cal_tokens);
        if (!tokens || (!tokens.refresh_token && !tokens.access_token)) return null;
        return { tokens, email: row.google_cal_email || '' };
    } catch {
        return null;
    }
}

function countGoogleCalendarConnected() {
    const row = db.prepare("SELECT COUNT(*) AS c FROM contacts WHERE google_cal_tokens != ''").get();
    return Number((row && row.c) || 0);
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
    emitDataChanged('appointment_updated');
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
    const changes = Number(res.changes || 0);
    if (changes > 0) emitDataChanged('appointments_cancelled');
    return changes;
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
    emitDataChanged('owner_updated');
}

function computeExpiryMs(startMs, durationValue, durationUnit) {
    const val = Math.max(1, parseInt(durationValue, 10) || 1);
    const d = new Date(Number(startMs) || Date.now());
    switch (String(durationUnit || 'months').toLowerCase()) {
        case 'days':
            d.setDate(d.getDate() + val);
            break;
        case 'weeks':
            d.setDate(d.getDate() + val * 7);
            break;
        case 'years':
            d.setFullYear(d.getFullYear() + val);
            break;
        case 'months':
        default:
            d.setMonth(d.getMonth() + val);
            break;
    }
    return d.getTime();
}

function formatDurationAr(val, unit) {
    const n = Math.max(1, parseInt(val, 10) || 1);
    if (unit === 'days') {
        if (n === 1) return 'يوم واحد';
        if (n === 2) return 'يومان';
        if (n <= 10) return `${n} أيام`;
        return `${n} يومًا`;
    }
    if (unit === 'weeks') {
        if (n === 1) return 'أسبوع واحد';
        if (n === 2) return 'أسبوعان';
        if (n <= 10) return `${n} أسابيع`;
        return `${n} أسبوعًا`;
    }
    if (unit === 'years') {
        if (n === 1) return 'سنة كاملة';
        if (n === 2) return 'سنتان';
        if (n <= 10) return `${n} سنوات`;
        return `${n} سنة`;
    }
    if (n === 1) return 'شهر واحد';
    if (n === 2) return 'شهران';
    if (n <= 10) return `${n} أشهر`;
    return `${n} شهرًا`;
}

function formatDurationEn(val, unit) {
    const n = Math.max(1, parseInt(val, 10) || 1);
    const map = {
        days: n === 1 ? '1 day' : `${n} days`,
        weeks: n === 1 ? '1 week' : `${n} weeks`,
        months: n === 1 ? '1 month' : `${n} months`,
        years: n === 1 ? '1 year' : `${n} years`,
    };
    return map[unit] || map.months;
}

function upsertContact(jid, name, overwriteName = false, extra = null) {
    const cleanName = String(name || '').trim().slice(0, 120);
    const promoCode = extra && extra.promoCode ? String(extra.promoCode).trim().toUpperCase().slice(0, 40) : '';
    const finalPrice = extra && Number.isFinite(Number(extra.finalPrice)) ? Number(extra.finalPrice) : null;
    const planTier = extra && extra.planTier === 'free' ? 'free' : 'pro';
    const planId = extra && Number.isFinite(Number(extra.planId)) ? Number(extra.planId) : null;
    const planName = extra && extra.planName ? String(extra.planName).trim().slice(0, 120) : '';
    const existing = db.prepare('SELECT jid, calendar_token, subscription_expires_at, plan_tier, free_trial_used FROM contacts WHERE jid = ?').get(jid);
    const calToken = (existing && existing.calendar_token) || crypto.randomBytes(24).toString('hex');
    const now = Date.now();

    let startedAt = now;
    let expiresAt = null;
    if (extra && extra.durationValue && extra.durationUnit) {
        const currentExp = existing && existing.subscription_expires_at ? Number(existing.subscription_expires_at) : 0;
        const baseStart = (planTier === 'pro' && existing && existing.plan_tier === 'pro' && currentExp > now)
            ? currentExp
            : now;
        expiresAt = computeExpiryMs(baseStart, extra.durationValue, extra.durationUnit);
    } else if (extra && Number.isFinite(Number(extra.expiresAt))) {
        expiresAt = Number(extra.expiresAt);
    }

    const freeTrialUsed = (existing && existing.free_trial_used) || (planTier === 'free' ? 1 : 0);

    if (overwriteName) {
        db.prepare(`
            INSERT INTO contacts (
                jid, name, updated_at, promo_code, final_price, plan_tier, appointment_limit,
                calendar_token, plan_id, plan_name, subscription_started_at, subscription_expires_at, free_trial_used
            )
            VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(jid) DO UPDATE SET
                name = CASE WHEN excluded.name != '' THEN excluded.name ELSE contacts.name END,
                updated_at = excluded.updated_at,
                promo_code = excluded.promo_code,
                final_price = excluded.final_price,
                plan_tier = excluded.plan_tier,
                appointment_limit = NULL,
                calendar_token = CASE WHEN contacts.calendar_token != '' THEN contacts.calendar_token ELSE excluded.calendar_token END,
                plan_id = excluded.plan_id,
                plan_name = excluded.plan_name,
                subscription_started_at = excluded.subscription_started_at,
                subscription_expires_at = excluded.subscription_expires_at,
                free_trial_used = CASE WHEN contacts.free_trial_used = 1 OR excluded.free_trial_used = 1 THEN 1 ELSE 0 END
        `).run(jid, cleanName, now, promoCode, finalPrice, planTier, calToken, planId, planName, startedAt, expiresAt, freeTrialUsed);
    } else {
        db.prepare(`
            INSERT INTO contacts (jid, name, updated_at, plan_tier, appointment_limit, calendar_token)
            VALUES (?, ?, ?, 'pro', NULL, ?)
            ON CONFLICT(jid) DO UPDATE SET
                name = CASE WHEN contacts.name = '' AND excluded.name != '' THEN excluded.name ELSE contacts.name END,
                updated_at = excluded.updated_at,
                calendar_token = CASE WHEN contacts.calendar_token != '' THEN contacts.calendar_token ELSE excluded.calendar_token END
        `).run(jid, cleanName, now, calToken);
    }
    emitDataChanged('subscriber_updated');
    return { existed: Boolean(existing), calendarToken: calToken, expiresAt };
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
    return db.prepare(`
        SELECT jid, name, updated_at, promo_code, final_price, plan_tier, appointment_limit,
               calendar_token, plan_id, plan_name, subscription_started_at, subscription_expires_at, free_trial_used,
               google_cal_email, (CASE WHEN google_cal_tokens != '' THEN 1 ELSE 0 END) AS google_cal_connected
        FROM contacts WHERE jid = ?
    `).get(jid) || null;
}

function getContactByCalendarToken(token) {
    const clean = String(token || '').trim();
    if (!/^[a-f0-9]{24,64}$/i.test(clean)) return null;
    return db.prepare(`
        SELECT jid, name, updated_at, promo_code, final_price, plan_tier, appointment_limit,
               calendar_token, plan_id, plan_name, subscription_started_at, subscription_expires_at, free_trial_used,
               google_cal_email, (CASE WHEN google_cal_tokens != '' THEN 1 ELSE 0 END) AS google_cal_connected
        FROM contacts WHERE calendar_token = ?
    `).get(clean) || null;
}

function ensureCalendarToken(jid) {
    const contact = getContactByJidOrPhone(jid);
    if (!contact) return null;
    if (contact.calendar_token) return contact.calendar_token;
    const tok = crypto.randomBytes(24).toString('hex');
    db.prepare('UPDATE contacts SET calendar_token = ? WHERE jid = ?').run(tok, contact.jid);
    return tok;
}

function hasUsedFreeTrial(jid) {
    const contact = getContactByJidOrPhone(jid);
    if (contact && contact.free_trial_used) return true;
    const row = db.prepare(`
        SELECT id FROM activity_logs
        WHERE jid = ? AND source IN ('free_subscribe', 'free_resubscribe')
        LIMIT 1
    `).get(String(jid || ''));
    return Boolean(row);
}

function checkSubscriptionStatus(jid, nowMs = Date.now()) {
    const contact = getContactByJidOrPhone(jid);
    if (!contact) {
        return { subscribed: false, active: false, expired: false, expiresAt: null, daysLeft: null, tier: 'none', planName: '' };
    }
    const expiresAt = contact.subscription_expires_at != null ? Number(contact.subscription_expires_at) : null;
    const tier = contact.plan_tier === 'free' ? 'free' : 'pro';
    const planName = contact.plan_name || (tier === 'free' ? 'الباقة المجانية التجريبية' : 'الباقة الاحترافية');
    if (expiresAt === null) {
        return { subscribed: true, active: true, expired: false, expiresAt: null, daysLeft: null, tier, planName };
    }
    const expired = nowMs > expiresAt;
    const daysLeft = expired ? 0 : Math.max(1, Math.ceil((expiresAt - nowMs) / (24 * 60 * 60 * 1000)));
    return { subscribed: true, active: !expired, expired, expiresAt, daysLeft, tier, planName };
}

function checkAppointmentQuota(jid) {
    const st = checkSubscriptionStatus(jid);
    return {
        allowed: st.active,
        expired: st.expired,
        expiresAt: st.expiresAt,
        daysLeft: st.daysLeft,
        tier: st.tier,
        planName: st.planName,
        limit: null,
        remaining: null,
    };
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
    return db.prepare(`
        SELECT jid, name, updated_at, promo_code, final_price, plan_tier, appointment_limit,
               calendar_token, plan_id, plan_name, subscription_started_at, subscription_expires_at, free_trial_used
        FROM contacts ORDER BY updated_at DESC
    `).all();
}

function deleteContact(jid) {
    db.prepare('DELETE FROM contacts WHERE jid = ?').run(jid);
    emitDataChanged('subscriber_deleted');
}

function clearContacts() {
    db.prepare('DELETE FROM contacts').run();
    emitDataChanged('subscribers_cleared');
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

function parsePlanRow(row) {
    if (!row) return null;
    let featuresAr = [];
    let featuresEn = [];
    try { featuresAr = JSON.parse(row.features_ar || '[]'); } catch {}
    try { featuresEn = JSON.parse(row.features_en || '[]'); } catch {}
    const durationValue = Math.max(1, parseInt(row.duration_value, 10) || 1);
    const durationUnit = ['days', 'weeks', 'months', 'years'].includes(row.duration_unit) ? row.duration_unit : 'months';
    return {
        id: Number(row.id),
        slug: row.slug,
        nameAr: row.name_ar,
        nameEn: row.name_en || row.name_ar,
        taglineAr: row.tagline_ar || '',
        taglineEn: row.tagline_en || row.tagline_ar || '',
        badgeAr: row.badge_ar || '',
        badgeEn: row.badge_en || row.badge_ar || '',
        basePrice: Number(row.base_price || 0),
        directDiscountType: ['none', 'percent', 'fixed'].includes(row.direct_discount_type) ? row.direct_discount_type : 'none',
        directDiscountValue: Number(row.direct_discount_value || 0),
        directDiscountLabelAr: row.direct_discount_label_ar || '',
        directDiscountLabelEn: row.direct_discount_label_en || '',
        durationValue,
        durationUnit,
        durationLabelAr: formatDurationAr(durationValue, durationUnit),
        durationLabelEn: formatDurationEn(durationValue, durationUnit),
        featuresAr: Array.isArray(featuresAr) ? featuresAr : [],
        featuresEn: Array.isArray(featuresEn) ? featuresEn : [],
        isFeatured: Boolean(row.is_featured),
        active: Boolean(row.active),
        sortOrder: Number(row.sort_order || 0),
        isFree: Number(row.base_price || 0) <= 0,
        createdAt: Number(row.created_at || 0),
        updatedAt: Number(row.updated_at || 0),
    };
}

function defaultSeedPlans() {
    const legacy = getPlan();
    const monthlyPrice = Number.isFinite(Number(legacy.basePrice)) && Number(legacy.basePrice) > 0
        ? Number(legacy.basePrice)
        : 29;
    return [
        {
            slug: 'free-trial-3m',
            nameAr: 'باقة التجربة المجانية',
            nameEn: 'Free Trial Plan',
            taglineAr: 'جرّب وكيلك الذكي ومزامنة التقويم بدون بطاقة بنكية وبدون أي التزام — وقرّر بعد ما تعيش التجربة بنفسك.',
            taglineEn: 'Experience your 24/7 AI Agent & private calendar sync with zero card required.',
            badgeAr: 'تجربة مجانية — 3 أشهر',
            badgeEn: 'Free Trial — 3 Months',
            basePrice: 0,
            directDiscountType: 'none',
            directDiscountValue: 0,
            directDiscountLabelAr: '',
            directDiscountLabelEn: '',
            durationValue: 3,
            durationUnit: 'months',
            featuresAr: [
                'مواعيد غير محدودة طوال فترة التجربة (3 أشهر كاملة)',
                'وكيل ذكي يفهم النص والرسائل الصوتية والصور وملفات PDF',
                'ربط تقويمك الخاص بجوالك (آيفون / أندرويد / Google / Outlook)',
                'تذكير تلقائي مزدوج بالتاريخين الميلادي والهجري — بدون بطاقة بنكية',
            ],
            featuresEn: [
                'Unlimited appointments throughout your full 3-month trial',
                'AI Agent for text, voice notes, images & PDFs',
                'Private personal calendar sync (Apple / Google / Outlook)',
                'Double Gregorian & Hijri reminders — no card needed',
            ],
            isFeatured: false,
            active: true,
            sortOrder: 1,
        },
        {
            slug: 'pro-monthly',
            nameAr: 'الباقة الاحترافية الشهرية',
            nameEn: 'Monthly Pro Plan',
            taglineAr: 'استثمار أقل من ريال في اليوم يمنحك راحة بال كاملة — وداعًا لنسيان موعد طبيب أو اجتماع أو رحلة مهمة.',
            taglineEn: 'Less than 1 SAR/day for complete peace of mind — never miss an appointment again.',
            badgeAr: 'الأكثر اختيارًا',
            badgeEn: 'Most Popular',
            basePrice: monthlyPrice,
            directDiscountType: legacy.directDiscountType || 'none',
            directDiscountValue: Number(legacy.directDiscountValue || 0),
            directDiscountLabelAr: legacy.directDiscountLabelAr || '',
            directDiscountLabelEn: legacy.directDiscountLabelEn || '',
            durationValue: 1,
            durationUnit: 'months',
            featuresAr: [
                'مواعيد غير محدودة واستخدام كامل للوكيل الذكي 24/7',
                'يفهم لهجتك ورسائلك الصوتية والصور وتذاكر الطيران وملفات PDF في ثوانٍ',
                'تقويم خاص ومستقل يتزامن تلقائيًا مع كل أجهزتك بدون تداخل',
                'تذكير ذكي مزدوج (قبل الموعد بيوم وصباح يومه) ميلادي وهجري',
                'تعديل وتأجيل وحذف واستعراض جدولك برسالة عابرة داخل واتساب',
            ],
            featuresEn: [
                'Unlimited appointments & 24/7 AI Agent access',
                'Understands voice notes, screenshots, tickets & PDFs in seconds',
                'Strictly private calendar synced automatically to all your devices',
                'Smart double reminders (day before & morning of) in Gregorian & Hijri',
                'Reschedule, cancel, or ask about your week naturally inside WhatsApp',
            ],
            isFeatured: true,
            active: true,
            sortOrder: 2,
        },
        {
            slug: 'pro-yearly',
            nameAr: 'الباقة السنوية — راحة بال لعام كامل',
            nameEn: 'Annual Pro Plan',
            taglineAr: 'اشترك مرة واحدة وارتَح 12 شهرًا كاملًا — موعد واحد مهم تنقذه يساوي أضعاف قيمة اشتراك العام كامل.',
            taglineEn: 'Subscribe once and stay organized for 12 full months with big savings.',
            badgeAr: 'أفضل توفير سنوي',
            badgeEn: 'Best Annual Value',
            basePrice: Math.round(monthlyPrice * 8.5),
            directDiscountType: 'none',
            directDiscountValue: 0,
            directDiscountLabelAr: '',
            directDiscountLabelEn: '',
            durationValue: 1,
            durationUnit: 'years',
            featuresAr: [
                'جميع مزايا الباقة الاحترافية لمدة سنة كاملة بدون انقطاع',
                'توفير كبير مقارنة بالاشتراك الشهري المتكرر',
                'مواعيد غير محدودة + وكيل ذكي متعدد الوسائط + تقويمك الخاص',
                'تذكيرات تلقائية مزدوجة طوال العام بالتاريخين الميلادي والهجري',
            ],
            featuresEn: [
                'All Pro features uninterrupted for 12 full months',
                'Significant savings compared to monthly renewals',
                'Unlimited appointments + Multimodal AI Agent + Private Calendar Sync',
                'Automatic double reminders all year long',
            ],
            isFeatured: false,
            active: true,
            sortOrder: 3,
        },
    ];
}

function seedDefaultPlansIfEmpty() {
    const countRow = db.prepare('SELECT COUNT(*) AS c FROM subscription_plans').get();
    if (countRow && Number(countRow.c) > 0) return;
    for (const p of defaultSeedPlans()) {
        createSubscriptionPlan(p);
    }
}

function listSubscriptionPlans({ activeOnly = false } = {}) {
    const sql = activeOnly
        ? 'SELECT * FROM subscription_plans WHERE active = 1 ORDER BY sort_order ASC, id ASC'
        : 'SELECT * FROM subscription_plans ORDER BY sort_order ASC, id ASC';
    return db.prepare(sql).all().map(parsePlanRow);
}

function getSubscriptionPlan(id) {
    const row = db.prepare('SELECT * FROM subscription_plans WHERE id = ?').get(Number(id));
    return parsePlanRow(row);
}

function createSubscriptionPlan(p) {
    const now = Date.now();
    const baseSlug = String(p.slug || p.nameEn || p.nameAr || 'plan')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 40) || 'plan';
    const slug = `${baseSlug}-${crypto.randomBytes(3).toString('hex')}`;
    const finalSlug = p.slug && !db.prepare('SELECT id FROM subscription_plans WHERE slug = ?').get(String(p.slug))
        ? String(p.slug)
        : slug;

    const result = db.prepare(`
        INSERT INTO subscription_plans (
            slug, name_ar, name_en, tagline_ar, tagline_en, badge_ar, badge_en,
            base_price, direct_discount_type, direct_discount_value,
            direct_discount_label_ar, direct_discount_label_en,
            duration_value, duration_unit, features_ar, features_en,
            is_featured, active, sort_order, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
        finalSlug,
        String(p.nameAr || 'باقة جديدة').trim().slice(0, 90),
        String(p.nameEn || '').trim().slice(0, 90),
        String(p.taglineAr || '').trim().slice(0, 240),
        String(p.taglineEn || '').trim().slice(0, 240),
        String(p.badgeAr || '').trim().slice(0, 60),
        String(p.badgeEn || '').trim().slice(0, 60),
        Math.max(0, Number(p.basePrice) || 0),
        ['none', 'percent', 'fixed'].includes(p.directDiscountType) ? p.directDiscountType : 'none',
        Math.max(0, Number(p.directDiscountValue) || 0),
        String(p.directDiscountLabelAr || '').trim().slice(0, 60),
        String(p.directDiscountLabelEn || '').trim().slice(0, 60),
        Math.max(1, parseInt(p.durationValue, 10) || 1),
        ['days', 'weeks', 'months', 'years'].includes(p.durationUnit) ? p.durationUnit : 'months',
        JSON.stringify(Array.isArray(p.featuresAr) ? p.featuresAr : []),
        JSON.stringify(Array.isArray(p.featuresEn) ? p.featuresEn : []),
        p.isFeatured ? 1 : 0,
        p.active === false ? 0 : 1,
        Number.isFinite(Number(p.sortOrder)) ? Number(p.sortOrder) : 0,
        now,
        now,
    );
    const created = getSubscriptionPlan(Number(result.lastInsertRowid));
    emitDataChanged('plan_created');
    return created;
}

function updateSubscriptionPlan(id, p) {
    const existing = getSubscriptionPlan(id);
    if (!existing) return null;
    const now = Date.now();
    db.prepare(`
        UPDATE subscription_plans SET
            name_ar = ?, name_en = ?, tagline_ar = ?, tagline_en = ?, badge_ar = ?, badge_en = ?,
            base_price = ?, direct_discount_type = ?, direct_discount_value = ?,
            direct_discount_label_ar = ?, direct_discount_label_en = ?,
            duration_value = ?, duration_unit = ?, features_ar = ?, features_en = ?,
            is_featured = ?, active = ?, sort_order = ?, updated_at = ?
        WHERE id = ?
    `).run(
        String(p.nameAr !== undefined ? p.nameAr : existing.nameAr).trim().slice(0, 90) || existing.nameAr,
        String(p.nameEn !== undefined ? p.nameEn : existing.nameEn).trim().slice(0, 90),
        String(p.taglineAr !== undefined ? p.taglineAr : existing.taglineAr).trim().slice(0, 240),
        String(p.taglineEn !== undefined ? p.taglineEn : existing.taglineEn).trim().slice(0, 240),
        String(p.badgeAr !== undefined ? p.badgeAr : existing.badgeAr).trim().slice(0, 60),
        String(p.badgeEn !== undefined ? p.badgeEn : existing.badgeEn).trim().slice(0, 60),
        p.basePrice !== undefined ? Math.max(0, Number(p.basePrice) || 0) : existing.basePrice,
        ['none', 'percent', 'fixed'].includes(p.directDiscountType) ? p.directDiscountType : existing.directDiscountType,
        p.directDiscountValue !== undefined ? Math.max(0, Number(p.directDiscountValue) || 0) : existing.directDiscountValue,
        String(p.directDiscountLabelAr !== undefined ? p.directDiscountLabelAr : existing.directDiscountLabelAr).trim().slice(0, 60),
        String(p.directDiscountLabelEn !== undefined ? p.directDiscountLabelEn : existing.directDiscountLabelEn).trim().slice(0, 60),
        p.durationValue !== undefined ? Math.max(1, parseInt(p.durationValue, 10) || 1) : existing.durationValue,
        ['days', 'weeks', 'months', 'years'].includes(p.durationUnit) ? p.durationUnit : existing.durationUnit,
        JSON.stringify(Array.isArray(p.featuresAr) ? p.featuresAr : existing.featuresAr),
        JSON.stringify(Array.isArray(p.featuresEn) ? p.featuresEn : existing.featuresEn),
        p.isFeatured !== undefined ? (p.isFeatured ? 1 : 0) : (existing.isFeatured ? 1 : 0),
        p.active !== undefined ? (p.active ? 1 : 0) : (existing.active ? 1 : 0),
        p.sortOrder !== undefined && Number.isFinite(Number(p.sortOrder)) ? Number(p.sortOrder) : existing.sortOrder,
        now,
        Number(id),
    );
    const updated = getSubscriptionPlan(id);
    emitDataChanged('plan_updated');
    return updated;
}

function deleteSubscriptionPlan(id) {
    db.prepare('DELETE FROM subscription_plans WHERE id = ?').run(Number(id));
    emitDataChanged('plan_deleted');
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
    emitDataChanged('streampay_settings');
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
    emitDataChanged('sender_settings');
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
    emitDataChanged('agent_settings');
    return getAgentSettings();
}

function defaultGoogleCalSettings() {
    return {
        enabled: Boolean(config.googleCalClientId && config.googleCalClientSecret),
        clientId: config.googleCalClientId || '',
        clientSecret: config.googleCalClientSecret || '',
    };
}

function getGoogleCalSettings() {
    const def = defaultGoogleCalSettings();
    const raw = getSetting('google_cal_settings');
    if (!raw) return def;
    try {
        const p = JSON.parse(raw);
        return {
            enabled: Boolean(p.enabled),
            clientId: String(p.clientId || '').trim() || def.clientId,
            clientSecret: String(p.clientSecret || '').trim() || def.clientSecret,
        };
    } catch {
        return def;
    }
}

function saveGoogleCalSettings(settings) {
    setSetting('google_cal_settings', JSON.stringify(settings));
    emitDataChanged('google_cal_settings');
    return getGoogleCalSettings();
}

function createPaymentOrder(order) {
    const now = Date.now();
    db.prepare(`
        INSERT INTO payment_orders (
            id, jid, phone, name, promo_code, base_price, final_price, currency,
            status, stream_consumer_id, stream_product_id, stream_payment_link_id,
            stream_payment_url, stream_invoice_id, stream_payment_id, client_meta,
            failure_reason, created_at, updated_at, paid_at,
            plan_id, plan_name, duration_value, duration_unit
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, '', '', ?, '', ?, ?, NULL, ?, ?, ?, ?)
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
        order.planId != null ? Number(order.planId) : null,
        String(order.planName || '').trim().slice(0, 120),
        Math.max(1, parseInt(order.durationValue, 10) || 1),
        ['days', 'weeks', 'months', 'years'].includes(order.durationUnit) ? order.durationUnit : 'months',
    );
    const orderRow = getPaymentOrder(order.id);
    emitDataChanged('payment_order_created');
    return orderRow;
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
    const changed = Number(res.changes || 0) > 0;
    if (changed) emitDataChanged('payment_order_paid');
    return { changed, order: getPaymentOrder(id) };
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
    const created = db.prepare('SELECT * FROM promo_codes WHERE id = ?').get(Number(result.lastInsertRowid));
    emitDataChanged('promo_created');
    return created;
}

function togglePromoCode(id, active) {
    db.prepare('UPDATE promo_codes SET active = ? WHERE id = ?').run(active ? 1 : 0, id);
    emitDataChanged('promo_toggled');
    return db.prepare('SELECT * FROM promo_codes WHERE id = ?').get(id) || null;
}

function deletePromoCode(id) {
    db.prepare('DELETE FROM promo_codes WHERE id = ?').run(id);
    emitDataChanged('promo_deleted');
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

function normalizeArabicText(raw) {
    return String(raw || '')
        .trim()
        .toLowerCase()
        .replace(/[\u064B-\u065F\u0670]/g, '')
        .replace(/[أإآ]/g, 'ا')
        .replace(/ة/g, 'ه')
        .replace(/ى/g, 'ي')
        .replace(/\s+/g, ' ');
}

function upsertLinkedContact(ownerJid, contactName, rawPhone) {
    const phone = normalizePhone(rawPhone);
    if (!/^\d{10,15}$/.test(phone)) {
        return { ok: false, error: 'رقم الجوال غير صالح — يرجى إدخال رقم صحيح مثل 05XXXXXXXX أو 9665XXXXXXXX' };
    }
    const contactJid = `${phone}@c.us`;
    if (String(ownerJid || '').trim() === contactJid) {
        return { ok: false, error: 'لا يمكنك ربط رقمك الشخصي كجهة اتصال أخرى' };
    }
    const cleanName = String(contactName || '').trim().slice(0, 80) || phone;
    const now = Date.now();
    db.prepare(`
        INSERT INTO linked_contacts (owner_jid, contact_name, contact_phone, contact_jid, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(owner_jid, contact_jid) DO UPDATE SET
            contact_name = CASE WHEN excluded.contact_name != '' THEN excluded.contact_name ELSE linked_contacts.contact_name END,
            contact_phone = excluded.contact_phone,
            updated_at = excluded.updated_at
    `).run(String(ownerJid), cleanName, phone, contactJid, now, now);
    const row = db.prepare('SELECT * FROM linked_contacts WHERE owner_jid = ? AND contact_jid = ?').get(String(ownerJid), contactJid);
    emitDataChanged('linked_contact_saved');
    return { ok: true, contact: row };
}

function listLinkedContacts(ownerJid) {
    return db.prepare(`
        SELECT id, owner_jid, contact_name, contact_phone, contact_jid, created_at, updated_at
        FROM linked_contacts
        WHERE owner_jid = ?
        ORDER BY updated_at DESC, id DESC
    `).all(String(ownerJid || ''));
}

function findLinkedContactByName(ownerJid, query) {
    const q = normalizeArabicText(query);
    if (!q) return null;
    const qCompact = q.replace(/\s+/g, '');
    const rows = listLinkedContacts(ownerJid);
    // Exact normalized match first
    for (const r of rows) {
        const n = normalizeArabicText(r.contact_name);
        if (n === q || n.replace(/\s+/g, '') === qCompact) return r;
    }
    // Partial match
    for (const r of rows) {
        const n = normalizeArabicText(r.contact_name);
        if (n.includes(q) || q.includes(n) || n.replace(/\s+/g, '').includes(qCompact)) return r;
    }
    // Phone match fallback
    const phoneDigits = normalizePhone(query);
    if (phoneDigits.length >= 7) {
        for (const r of rows) {
            if (r.contact_phone.endsWith(phoneDigits) || r.contact_phone === phoneDigits) return r;
        }
    }
    return null;
}

function deleteLinkedContact(ownerJid, idOrQuery) {
    const owner = String(ownerJid || '');
    const numId = parseInt(idOrQuery, 10);
    if (Number.isFinite(numId) && String(numId) === String(idOrQuery).trim()) {
        const res = db.prepare('DELETE FROM linked_contacts WHERE owner_jid = ? AND id = ?').run(owner, numId);
        if (Number(res.changes || 0) > 0) return { ok: true };
    }
    const found = findLinkedContactByName(owner, String(idOrQuery || ''));
    if (!found) return { ok: false };
    db.prepare('DELETE FROM linked_contacts WHERE owner_jid = ? AND id = ?').run(owner, found.id);
    emitDataChanged('linked_contact_deleted');
    return { ok: true, removed: found };
}

function createAppointmentShare({
    appointmentId,
    ownerJid,
    ownerName = '',
    recipientName = '',
    recipientPhone,
    recipientJid,
    isRecipientSubscriber = false,
    recipientAppointmentId = null,
}) {
    const now = Date.now();
    const res = db.prepare(`
        INSERT INTO appointment_shares (
            appointment_id, owner_jid, owner_name, recipient_name, recipient_phone,
            recipient_jid, is_recipient_subscriber, recipient_appointment_id, status,
            guest_reply_count, last_guest_reply_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'sent', 0, NULL, ?, ?)
    `).run(
        Number(appointmentId),
        String(ownerJid),
        String(ownerName || '').trim().slice(0, 120),
        String(recipientName || '').trim().slice(0, 120),
        String(recipientPhone || '').trim(),
        String(recipientJid || '').trim(),
        isRecipientSubscriber ? 1 : 0,
        recipientAppointmentId != null ? Number(recipientAppointmentId) : null,
        now,
        now,
    );
    const row = db.prepare('SELECT * FROM appointment_shares WHERE id = ?').get(Number(res.lastInsertRowid));
    emitDataChanged('appointment_shared');
    return row;
}

function getSharesByAppointment(appointmentId) {
    return db.prepare(`
        SELECT * FROM appointment_shares
        WHERE appointment_id = ?
        ORDER BY created_at ASC
    `).all(Number(appointmentId));
}

function getSharesByOwner(ownerJid) {
    return db.prepare(`
        SELECT * FROM appointment_shares
        WHERE owner_jid = ?
        ORDER BY created_at DESC
    `).all(String(ownerJid || ''));
}

function countSharesForAppointment(appointmentId) {
    const row = db.prepare('SELECT COUNT(*) AS c FROM appointment_shares WHERE appointment_id = ?').get(Number(appointmentId));
    return Number((row && row.c) || 0);
}

function countOwnerSharesSince(ownerJid, sinceMs) {
    const row = db.prepare('SELECT COUNT(*) AS c FROM appointment_shares WHERE owner_jid = ? AND created_at >= ?').get(String(ownerJid || ''), Number(sinceMs));
    return Number((row && row.c) || 0);
}

function isRecipientOptedOut(recipientJid) {
    const row = db.prepare("SELECT id FROM appointment_shares WHERE recipient_jid = ? AND status = 'opted_out' LIMIT 1").get(String(recipientJid || ''));
    return Boolean(row);
}

function markRecipientOptedOut(recipientJid) {
    const now = Date.now();
    db.prepare("UPDATE appointment_shares SET status = 'opted_out', updated_at = ? WHERE recipient_jid = ?").run(now, String(recipientJid || ''));
}

function getActiveGuestSharesForRecipient(recipientJid, nowMs = Date.now()) {
    if (!recipientJid) return [];
    if (isRecipientOptedOut(recipientJid)) return [];
    const windowStart = nowMs - (14 * 24 * 60 * 60 * 1000);
    return db.prepare(`
        SELECT s.*, a.title AS appt_title, a.event_at AS appt_event_at, a.status AS appt_status
        FROM appointment_shares s
        LEFT JOIN appointments a ON a.id = s.appointment_id
        WHERE s.recipient_jid = ?
          AND s.status != 'opted_out'
          AND (s.created_at >= ? OR (a.event_at IS NOT NULL AND a.event_at >= ?))
        ORDER BY s.created_at DESC
        LIMIT 10
    `).all(String(recipientJid), windowStart, nowMs - (24 * 60 * 60 * 1000));
}

function incrementGuestReplyCount(recipientJid) {
    const latest = db.prepare(`
        SELECT id, guest_reply_count FROM appointment_shares
        WHERE recipient_jid = ? AND status != 'opted_out'
        ORDER BY created_at DESC LIMIT 1
    `).get(String(recipientJid || ''));
    if (!latest) return 0;
    const next = Number(latest.guest_reply_count || 0) + 1;
    db.prepare('UPDATE appointment_shares SET guest_reply_count = ?, last_guest_reply_at = ?, updated_at = ? WHERE id = ?')
        .run(next, Date.now(), Date.now(), latest.id);
    return next;
}

function getPendingUpcomingSharesForNewSubscriber(recipientJid, nowMs = Date.now()) {
    return db.prepare(`
        SELECT s.*, a.title AS appt_title, a.event_at AS appt_event_at, a.status AS appt_status
        FROM appointment_shares s
        INNER JOIN appointments a ON a.id = s.appointment_id
        WHERE s.recipient_jid = ?
          AND s.status != 'opted_out'
          AND s.recipient_appointment_id IS NULL
          AND a.status = 'active'
          AND a.event_at >= ?
        ORDER BY a.event_at ASC
    `).all(String(recipientJid || ''), nowMs);
}

function setShareRecipientAppointmentId(shareId, recipientAppointmentId) {
    db.prepare('UPDATE appointment_shares SET recipient_appointment_id = ?, is_recipient_subscriber = 1, updated_at = ? WHERE id = ?')
        .run(recipientAppointmentId != null ? Number(recipientAppointmentId) : null, Date.now(), Number(shareId));
}

function defaultBroadcastSettings() {
    return {
        autoAnnounceUpdates: true,
        delayMs: 1800,
    };
}

function getBroadcastSettings() {
    const def = defaultBroadcastSettings();
    const raw = getSetting('broadcast_settings');
    if (!raw) return def;
    try {
        const p = JSON.parse(raw);
        return {
            autoAnnounceUpdates: p.autoAnnounceUpdates !== undefined ? Boolean(p.autoAnnounceUpdates) : def.autoAnnounceUpdates,
            delayMs: Math.min(10000, Math.max(500, parseInt(p.delayMs, 10) || def.delayMs)),
        };
    } catch {
        return def;
    }
}

function saveBroadcastSettings(settings) {
    const cur = getBroadcastSettings();
    const next = {
        autoAnnounceUpdates: settings.autoAnnounceUpdates !== undefined ? Boolean(settings.autoAnnounceUpdates) : cur.autoAnnounceUpdates,
        delayMs: settings.delayMs !== undefined
            ? Math.min(10000, Math.max(500, parseInt(settings.delayMs, 10) || cur.delayMs))
            : cur.delayMs,
    };
    setSetting('broadcast_settings', JSON.stringify(next));
    return getBroadcastSettings();
}

function ensureReleaseBroadcast({ releaseKey, title, message }) {
    const cleanKey = String(releaseKey || '').trim().slice(0, 80);
    if (!cleanKey) return null;
    const existing = db.prepare('SELECT * FROM broadcasts WHERE release_key = ?').get(cleanKey);
    if (existing) {
        return { created: false, broadcast: existing };
    }
    const now = Date.now();
    const res = db.prepare(`
        INSERT INTO broadcasts (release_key, title, message, created_by, target_mode, created_at)
        VALUES (?, ?, ?, 'system', 'active', ?)
    `).run(
        cleanKey,
        String(title || cleanKey).trim().slice(0, 160),
        String(message || '').trim().slice(0, 4000),
        now,
    );
    return {
        created: true,
        broadcast: db.prepare('SELECT * FROM broadcasts WHERE id = ?').get(Number(res.lastInsertRowid)),
    };
}

function createManualBroadcast({ title, message, targetMode = 'active', createdBy = 'admin' }) {
    const now = Date.now();
    const res = db.prepare(`
        INSERT INTO broadcasts (release_key, title, message, created_by, target_mode, created_at)
        VALUES (NULL, ?, ?, ?, ?, ?)
    `).run(
        String(title || 'تحديث جديد').trim().slice(0, 160),
        String(message || '').trim().slice(0, 4000),
        String(createdBy || 'admin').trim().slice(0, 60),
        targetMode === 'all' ? 'all' : 'active',
        now,
    );
    return db.prepare('SELECT * FROM broadcasts WHERE id = ?').get(Number(res.lastInsertRowid));
}

function getBroadcastById(id) {
    return db.prepare('SELECT * FROM broadcasts WHERE id = ?').get(Number(id)) || null;
}

function getPendingRecipientsForBroadcast(broadcast, nowMs = Date.now()) {
    if (!broadcast) return [];
    const contacts = getContacts();
    const sentRows = db.prepare("SELECT chat_jid FROM broadcast_deliveries WHERE broadcast_id = ? AND status = 'sent'")
        .all(Number(broadcast.id));
    const sentSet = new Set(sentRows.map((r) => r.chat_jid));
    const isAutoRelease = Boolean(broadcast.release_key);
    const activeOnly = broadcast.target_mode !== 'all';

    return contacts.filter((c) => {
        if (!c || !c.jid || c.jid === 'google-reviewer-demo@c.us' || sentSet.has(c.jid)) return false;
        if (activeOnly && c.subscription_expires_at != null && nowMs > Number(c.subscription_expires_at)) {
            return false;
        }
        if (isAutoRelease && c.subscription_started_at != null && Number(c.subscription_started_at) > (Number(broadcast.created_at) + 5000)) {
            return false;
        }
        return true;
    });
}

function recordBroadcastDelivery(broadcastId, chatJid, status, error = '') {
    const safeStatus = status === 'sent' ? 'sent' : 'failed';
    db.prepare(`
        INSERT INTO broadcast_deliveries (broadcast_id, chat_jid, status, error, sent_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(broadcast_id, chat_jid) DO UPDATE SET
            status = excluded.status,
            error = excluded.error,
            sent_at = excluded.sent_at
    `).run(
        Number(broadcastId),
        String(chatJid || ''),
        safeStatus,
        String(error || '').slice(0, 260),
        Date.now(),
    );
}

function listBroadcasts(limit = 30) {
    const safeLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 30));
    const rows = db.prepare('SELECT * FROM broadcasts ORDER BY created_at DESC, id DESC LIMIT ?').all(safeLimit);
    const statsRows = db.prepare(`
        SELECT broadcast_id,
            SUM(CASE WHEN status = 'sent' THEN 1 ELSE 0 END) AS sent_count,
            SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed_count
        FROM broadcast_deliveries
        GROUP BY broadcast_id
    `).all();
    const statsMap = new Map(statsRows.map((r) => [Number(r.broadcast_id), r]));
    return rows.map((r) => {
        const st = statsMap.get(Number(r.id)) || { sent_count: 0, failed_count: 0 };
        const pendingCount = getPendingRecipientsForBroadcast(r).length;
        return {
            id: Number(r.id),
            releaseKey: r.release_key || '',
            title: r.title,
            message: r.message,
            createdBy: r.created_by || 'system',
            targetMode: r.target_mode || 'active',
            createdAt: Number(r.created_at || 0),
            sentCount: Number(st.sent_count || 0),
            failedCount: Number(st.failed_count || 0),
            pendingCount,
        };
    });
}

function defaultBackupSettings() {
    return {
        enabled: true,
        clientId: '',
        clientSecret: '',
        folderName: 'Mawaid Backups',
        folderId: '',
        latestFileId: '',
        debounceSeconds: 15,
        retentionDays: 30,
        tokens: null,
        email: '',
        lastBackupAt: null,
        lastBackupReason: '',
        lastBackupSizeBytes: 0,
        lastBackupError: '',
        lastDailyKey: '',
        totalBackupsCount: 0,
    };
}

function getBackupSettings() {
    const def = defaultBackupSettings();
    const raw = getSetting('gdrive_backup_settings');
    if (!raw) return def;
    try {
        const p = JSON.parse(raw);
        const tokens = (p.tokens && typeof p.tokens === 'object' && (p.tokens.refresh_token || p.tokens.access_token))
            ? p.tokens
            : null;
        return {
            enabled: p.enabled !== undefined ? Boolean(p.enabled) : def.enabled,
            clientId: String(p.clientId || '').trim(),
            clientSecret: String(p.clientSecret || '').trim(),
            folderName: String(p.folderName || def.folderName).trim().slice(0, 80) || def.folderName,
            folderId: String(p.folderId || '').trim(),
            latestFileId: String(p.latestFileId || '').trim(),
            debounceSeconds: Math.min(300, Math.max(5, parseInt(p.debounceSeconds, 10) || def.debounceSeconds)),
            retentionDays: Math.min(365, Math.max(3, parseInt(p.retentionDays, 10) || def.retentionDays)),
            tokens,
            email: String(p.email || '').trim().slice(0, 160),
            lastBackupAt: p.lastBackupAt ? Number(p.lastBackupAt) : null,
            lastBackupReason: String(p.lastBackupReason || '').trim().slice(0, 100),
            lastBackupSizeBytes: Number(p.lastBackupSizeBytes || 0),
            lastBackupError: String(p.lastBackupError || '').trim().slice(0, 300),
            lastDailyKey: String(p.lastDailyKey || '').trim().slice(0, 20),
            totalBackupsCount: Number(p.totalBackupsCount || 0),
        };
    } catch {
        return def;
    }
}

function saveBackupSettings(patch) {
    const cur = getBackupSettings();
    const next = { ...cur, ...patch };
    setSetting('gdrive_backup_settings', JSON.stringify(next));
    return getBackupSettings();
}

function createConsistentSnapshot(targetFilePath) {
    const target = path.resolve(String(targetFilePath));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    try { fs.unlinkSync(target); } catch {}
    const escaped = target.replace(/'/g, "''");
    db.exec(`VACUUM INTO '${escaped}'`);
    return target;
}

function restoreFromSqliteBuffer(rawDbBuffer) {
    if (!Buffer.isBuffer(rawDbBuffer) || rawDbBuffer.length < 100) {
        throw new Error('ملف النسخة الاحتياطية فارغ أو غير صالح');
    }
    const header = rawDbBuffer.subarray(0, 16).toString('utf8');
    if (!header.startsWith('SQLite format 3')) {
        throw new Error('الملف ليس قاعدة بيانات SQLite صالحة');
    }

    const backupsDir = path.join(config.dataDir, 'backups');
    fs.mkdirSync(backupsDir, { recursive: true });
    const tmpPath = path.join(backupsDir, `restore-verify-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.db`);
    fs.writeFileSync(tmpPath, rawDbBuffer);

    let testDb = null;
    try {
        testDb = new DatabaseSync(tmpPath);
        const check = testDb.prepare('PRAGMA integrity_check').get();
        const integrity = check ? Object.values(check)[0] : '';
        if (String(integrity).toLowerCase() !== 'ok') {
            throw new Error(`فشل فحص سلامة قاعدة البيانات: ${integrity}`);
        }
        const tables = new Set(
            testDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name),
        );
        if (!tables.has('contacts') || !tables.has('appointments') || !tables.has('settings')) {
            throw new Error('قاعدة البيانات لا تحتوي على جداول منصة مواعيد المطلوبة');
        }
    } catch (err) {
        if (testDb) { try { testDb.close(); } catch {} }
        try { fs.unlinkSync(tmpPath); } catch {}
        throw err;
    }
    try { testDb.close(); } catch {}

    // Keep current Drive OAuth settings if the restored DB does not have active tokens
    const currentBackupCfg = getBackupSettings();

    // Save a safety pre-restore snapshot of current live database
    const preRestorePath = path.join(backupsDir, `pre-restore-${Date.now()}.db`);
    try {
        createConsistentSnapshot(preRestorePath);
    } catch {}

    // Close live DB, replace atomically, and reopen
    const dbPath = getDbPath();
    try { db.close(); } catch {}
    db = null;

    try {
        for (const suffix of ['-wal', '-shm', '-journal']) {
            try { fs.unlinkSync(dbPath + suffix); } catch {}
        }
        fs.copyFileSync(tmpPath, dbPath);
        try { fs.unlinkSync(tmpPath); } catch {}
        init();

        const restoredCfg = getBackupSettings();
        if (!restoredCfg.tokens && currentBackupCfg.tokens) {
            saveBackupSettings({
                tokens: currentBackupCfg.tokens,
                email: currentBackupCfg.email,
                folderId: currentBackupCfg.folderId,
                latestFileId: currentBackupCfg.latestFileId,
                clientId: currentBackupCfg.clientId,
                clientSecret: currentBackupCfg.clientSecret,
            });
        }
    } catch (err) {
        // Fallback: try to reopen pre-restore DB if swap failed
        try {
            if (fs.existsSync(preRestorePath)) {
                fs.copyFileSync(preRestorePath, dbPath);
            }
            init();
        } catch {}
        throw err;
    }

    return { ok: true, preRestorePath };
}

module.exports = {
    init, getDbPath, onDataChanged, emitDataChanged, createConsistentSnapshot, restoreFromSqliteBuffer,
    getBackupSettings, saveBackupSettings,
    addAppointment, listActive, getById, cancel, cancelAllForChat, updateAppointment, setAppointmentGoogleEventId, dueReminders, updateReminder, markPast,
    addChatMessage, getChatHistory, clearChatHistory,
    setContactGoogleCalendar, getContactGoogleCalendar, countGoogleCalendarConnected,
    getOwner, setOwner, upsertContact, getContact, getContactByJidOrPhone, getContactByCalendarToken, ensureCalendarToken, hasUsedFreeTrial, checkSubscriptionStatus, checkAppointmentQuota, computeExpiryMs, formatDurationAr, formatDurationEn, isSubscribed, getContacts, deleteContact, clearContacts, getAppointmentSummary, listByChat, normalizePhone,
    upsertLinkedContact, listLinkedContacts, findLinkedContactByName, deleteLinkedContact,
    createAppointmentShare, getSharesByAppointment, getSharesByOwner, countSharesForAppointment, countOwnerSharesSince,
    isRecipientOptedOut, markRecipientOptedOut, getActiveGuestSharesForRecipient, incrementGuestReplyCount,
    getPendingUpcomingSharesForNewSubscriber, setShareRecipientAppointmentId,
    getBroadcastSettings, saveBroadcastSettings, ensureReleaseBroadcast, createManualBroadcast,
    getBroadcastById, getPendingRecipientsForBroadcast, recordBroadcastDelivery, listBroadcasts,
    getSetting, setSetting, deleteSetting,
    defaultPlan, getPlan, savePlan,
    listSubscriptionPlans, getSubscriptionPlan, createSubscriptionPlan, updateSubscriptionPlan, deleteSubscriptionPlan, defaultSeedPlans,
    getSenderSettings, saveSenderSettings,
    getAgentSettings, saveAgentSettings, VALID_GEMINI_MODELS,
    getGoogleCalSettings, saveGoogleCalSettings,
    getStreamPaySettings, saveStreamPaySettings,
    createPaymentOrder, getPaymentOrder, getPaymentOrderByLinkId, getPaymentOrderByInvoiceId,
    markPaymentOrderPaid, markPaymentOrderFailed, listPaymentOrders,
    listPromoCodes, getPromoByCode, createPromoCode, togglePromoCode, deletePromoCode, incrementPromoUsage,
    addActivityLog, listActivityLogs, getActivityLogStats,
};