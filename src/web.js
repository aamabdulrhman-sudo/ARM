const path = require('path');
const crypto = require('crypto');
const express = require('express');
const db = require('./db');
const dates = require('./dates');
const bot = require('./bot');
const { config } = require('./config');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const SESSION_COOKIE = 'mawaid_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const sessions = new Map();

function hashPassword(password) {
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync(password, salt, 64).toString('hex');
    return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
    const [salt, hash] = String(stored || '').split(':');
    if (!salt || !hash) return false;
    const candidate = crypto.scryptSync(password, salt, 64);
    const expected = Buffer.from(hash, 'hex');
    return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
}

function parseCookies(req) {
    const header = req.headers.cookie || '';
    const out = {};
    for (const part of header.split(';')) {
        const idx = part.indexOf('=');
        if (idx > -1) out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    }
    return out;
}

function getSession(req) {
    const token = parseCookies(req)[SESSION_COOKIE];
    if (!token) return null;
    const session = sessions.get(token);
    if (!session) return null;
    if (session.expires < Date.now()) {
        sessions.delete(token);
        return null;
    }
    return session;
}

function createSession(res, username) {
    const token = crypto.randomBytes(32).toString('hex');
    sessions.set(token, { username, expires: Date.now() + SESSION_TTL_MS });
    res.setHeader('Set-Cookie', `${SESSION_COOKIE}=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`);
}

function requireAuth(req, res, next) {
    const session = getSession(req);
    if (!session) return res.redirect('/login');
    req.session = session;
    next();
}

function jidToDisplay(jid) {
    return String(jid || '').split('@')[0];
}

function createServer() {
    const app = express();
    app.use(express.urlencoded({ extended: false }));
    app.use(express.static(PUBLIC_DIR));

    app.get('/api/public-info', (req, res) => {
        res.json({
            subscriptionPriceSar: config.subscriptionPriceSar,
            publicWhatsapp: config.publicWhatsapp,
            hasOwner: !!db.getOwner(),
        });
    });

    app.get('/setup', (req, res) => {
        if (db.getOwner()) return res.redirect('/login');
        res.sendFile(path.join(PUBLIC_DIR, 'setup.html'), { dotfiles: 'allow' });
    });

    app.post('/setup', (req, res) => {
        if (db.getOwner()) return res.redirect('/login');
        const username = String(req.body.username || '').trim();
        const password = String(req.body.password || '');
        const confirm = String(req.body.confirm || '');
        if (username.length < 3) {
            return res.redirect('/setup?error=' + encodeURIComponent('اسم المستخدم يجب أن يكون 3 أحرف على الأقل'));
        }
        if (password.length < 6) {
            return res.redirect('/setup?error=' + encodeURIComponent('كلمة المرور يجب أن تكون 6 أحرف على الأقل'));
        }
        if (password !== confirm) {
            return res.redirect('/setup?error=' + encodeURIComponent('كلمتا المرور غير متطابقتين'));
        }
        db.setOwner(username, hashPassword(password));
        createSession(res, username);
        res.redirect('/dashboard');
    });

    app.get('/login', (req, res) => {
        if (!db.getOwner()) return res.redirect('/setup');
        if (getSession(req)) return res.redirect('/dashboard');
        res.sendFile(path.join(PUBLIC_DIR, 'login.html'), { dotfiles: 'allow' });
    });

    app.post('/login', (req, res) => {
        const owner = db.getOwner();
        if (!owner) return res.redirect('/setup');
        const username = String(req.body.username || '').trim();
        const password = String(req.body.password || '');
        if (username === owner.username && verifyPassword(password, owner.password_hash)) {
            createSession(res, username);
            return res.redirect('/dashboard');
        }
        res.redirect('/login?error=' + encodeURIComponent('اسم المستخدم أو كلمة المرور غير صحيحة'));
    });

    app.post('/logout', (req, res) => {
        const token = parseCookies(req)[SESSION_COOKIE];
        if (token) sessions.delete(token);
        res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0`);
        res.redirect('/login');
    });

    app.get('/dashboard', requireAuth, (req, res) => {
        res.sendFile(path.join(PUBLIC_DIR, 'dashboard.html'), { dotfiles: 'allow' });
    });

    app.get('/appointments', requireAuth, (req, res) => {
        res.sendFile(path.join(PUBLIC_DIR, 'appointments.html'), { dotfiles: 'allow' });
    });

    app.get('/api/whatsapp', requireAuth, (req, res) => {
        res.json(bot.getStatus());
    });

    app.get('/api/contacts', requireAuth, (req, res) => {
        const contacts = db.getContacts();
        const summaries = db.getAppointmentSummary();
        const byJid = new Map(summaries.map((s) => [s.chat_jid, s]));
        const rows = [];
        const seen = new Set();
        for (const c of contacts) {
            seen.add(c.jid);
            const s = byJid.get(c.jid) || { total: 0, active: 0, next_at: null };
            rows.push({
                jid: c.jid,
                display: jidToDisplay(c.jid),
                name: c.name || '',
                total: Number(s.total || 0),
                active: Number(s.active || 0),
                nextAt: s.next_at ? Number(s.next_at) : null,
            });
        }
        for (const s of summaries) {
            if (seen.has(s.chat_jid)) continue;
            rows.push({
                jid: s.chat_jid,
                display: jidToDisplay(s.chat_jid),
                name: '',
                total: Number(s.total || 0),
                active: Number(s.active || 0),
                nextAt: s.next_at ? Number(s.next_at) : null,
            });
        }
        rows.sort((a, b) => (b.active - a.active) || (b.total - a.total) || a.display.localeCompare(b.display));
        res.json({ owner: req.session.username, rows });
    });

    app.get('/api/appointments', requireAuth, (req, res) => {
        const jid = String(req.query.jid || '').trim();
        if (!jid) return res.status(400).json({ error: 'jid مطلوب' });
        const rows = db.listByChat(jid).map((r) => {
            const d = new Date(r.event_at);
            return {
                id: Number(r.id),
                title: r.title,
                eventAt: r.event_at,
                eventLabel: dates.formatDateTime(d),
                hijriLabel: dates.formatHijri(d) || '',
                status: r.status,
                nextReminderAt: r.next_reminder_at ? Number(r.next_reminder_at) : null,
            };
        });
        res.json({ jid, display: jidToDisplay(jid), rows });
    });

    app.use((req, res) => {
        if (!db.getOwner() && req.path !== '/setup') return res.redirect('/setup');
        res.status(404).send('غير موجود');
    });

    return app;
}

function start() {
    const app = createServer();
    app.listen(config.port, () => {
        console.log(`🌐 لوحة التحكم: http://localhost:${config.port}`);
    });
}

module.exports = { start, createServer };