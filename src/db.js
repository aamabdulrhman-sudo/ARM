const { DatabaseSync } = require('node:sqlite');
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
    `);

    const contactCols = new Set(db.prepare('PRAGMA table_info(contacts)').all().map((c) => c.name));
    if (!contactCols.has('promo_code')) {
        db.exec("ALTER TABLE contacts ADD COLUMN promo_code TEXT NOT NULL DEFAULT ''");
    }
    if (!contactCols.has('final_price')) {
        db.exec('ALTER TABLE contacts ADD COLUMN final_price REAL');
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
    const existing = db.prepare('SELECT jid FROM contacts WHERE jid = ?').get(jid);
    if (overwriteName) {
        db.prepare(`
            INSERT INTO contacts (jid, name, updated_at, promo_code, final_price)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(jid) DO UPDATE SET
                name = CASE WHEN excluded.name != '' THEN excluded.name ELSE contacts.name END,
                updated_at = excluded.updated_at,
                promo_code = excluded.promo_code,
                final_price = excluded.final_price
        `).run(jid, cleanName, Date.now(), promoCode, finalPrice);
    } else {
        db.prepare(`
            INSERT INTO contacts (jid, name, updated_at)
            VALUES (?, ?, ?)
            ON CONFLICT(jid) DO UPDATE SET
                name = CASE WHEN contacts.name = '' AND excluded.name != '' THEN excluded.name ELSE contacts.name END,
                updated_at = excluded.updated_at
        `).run(jid, cleanName, Date.now());
    }
    return { existed: Boolean(existing) };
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
    return db.prepare('SELECT jid, name, updated_at, promo_code, final_price FROM contacts WHERE jid = ?').get(jid) || null;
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
    return db.prepare('SELECT jid, name, updated_at, promo_code, final_price FROM contacts ORDER BY updated_at DESC').all();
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
        nameAr: 'اشترك في الخدمة',
        nameEn: 'Subscribe to the Service',
        basePrice: Number.isFinite(parsedPrice) && parsedPrice >= 0 ? parsedPrice : 29,
        periodAr: 'ريال سعودي / شهريًا لكل رقم',
        periodEn: 'SAR / month per number',
        directDiscountType: 'none',
        directDiscountValue: 0,
        directDiscountLabelAr: '',
        directDiscountLabelEn: '',
        featuresAr: [
            'مواعيد غير محدودة عبر واتساب',
            'تسجيل بالصورة أو PDF أو النص',
            'تذكيران تلقائيان لكل موعد',
            'إدارة مواعيدك من أي جهاز',
        ],
        featuresEn: [
            'Unlimited appointments via WhatsApp',
            'Add via text, image, or PDF',
            'Two automatic reminders per appointment',
            'Manage your schedule from any device',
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
        };
    } catch {
        return def;
    }
}

function savePlan(plan) {
    setSetting('subscription_plan', JSON.stringify(plan));
    return getPlan();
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
    init, addAppointment, listActive, getById, cancel, cancelAllForChat, dueReminders, updateReminder, markPast,
    getOwner, setOwner, upsertContact, getContact, getContactByJidOrPhone, isSubscribed, getContacts, deleteContact, clearContacts, getAppointmentSummary, listByChat,
    getSetting, setSetting, deleteSetting,
    getPlan, savePlan, listPromoCodes, getPromoByCode, createPromoCode, togglePromoCode, deletePromoCode, incrementPromoUsage,
    addActivityLog, listActivityLogs, getActivityLogStats,
};