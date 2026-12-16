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
    `);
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
    db.prepare("UPDATE appointments SET status = 'cancelled' WHERE id = ?").run(id);
    return true;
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

function upsertContact(jid, name) {
    db.prepare(`
        INSERT INTO contacts (jid, name, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(jid) DO UPDATE SET
            name = CASE WHEN excluded.name != '' THEN excluded.name ELSE contacts.name END,
            updated_at = excluded.updated_at
    `).run(jid, String(name || '').trim(), Date.now());
}

function getContacts() {
    return db.prepare('SELECT jid, name FROM contacts ORDER BY updated_at DESC').all();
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

module.exports = {
    init, addAppointment, listActive, getById, cancel, dueReminders, updateReminder, markPast,
    getOwner, setOwner, upsertContact, getContacts, getAppointmentSummary, listByChat,
};