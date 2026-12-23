const path = require('path');
const crypto = require('crypto');
const express = require('express');
const db = require('./db');
const dates = require('./dates');
const bot = require('./bot');
const messenger = require('./messenger');
const streampay = require('./streampay');
const agent = require('./agent');
const calendar = require('./calendar');
const gcal = require('./gcal');
const reminders = require('./reminders');
const broadcasts = require('./broadcasts');
const backups = require('./backups');
const { config } = require('./config');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const SESSION_COOKIE = 'mawaid_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const OTP_TTL_MS = 5 * 60 * 1000;
const OTP_COOLDOWN_MS = 60 * 1000;
const OTP_HOUR_MS = 60 * 60 * 1000;
const OTP_MAX_PER_HOUR = 5;
const OTP_MAX_ATTEMPTS = 5;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILS = 10;

const sessions = new Map();
const subscribeOtps = new Map();
const unsubscribeOtps = new Map();
const loginAttempts = new Map();

function hashOtp(code) {
    return crypto.createHash('sha256').update(String(code)).digest();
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

function isHttpsRequest(req) {
    if (!req) return false;
    const proto = String(req.headers['x-forwarded-proto'] || req.protocol || '').split(',')[0].trim().toLowerCase();
    return Boolean(req.secure || proto === 'https');
}

function createSession(res, username, req = null) {
    const token = crypto.randomBytes(32).toString('hex');
    sessions.set(token, { username, expires: Date.now() + SESSION_TTL_MS });
    const secureFlag = isHttpsRequest(req) ? '; Secure' : '';
    res.setHeader('Set-Cookie', `${SESSION_COOKIE}=${token}; HttpOnly; Path=/; SameSite=Lax${secureFlag}; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`);
}

function importPendingSharedAppointments(jid) {
    const pending = db.getPendingUpcomingSharesForNewSubscriber(jid);
    if (!pending.length) return [];
    const imported = [];
    for (const sh of pending) {
        try {
            const eventAt = new Date(sh.appt_event_at);
            if (isNaN(eventAt.getTime())) continue;
            const title = `${sh.appt_title || 'موعد'} (مع ${sh.owner_name || 'صديقك'})`.slice(0, 200);
            const slots = reminders.reminderSlots(eventAt);
            const next = slots.find((s) => s.at.getTime() > Date.now()) || null;
            const newId = db.addAppointment(
                jid,
                title,
                eventAt.getTime(),
                next ? next.stage : 2,
                next ? next.at.getTime() : null,
            );
            db.setShareRecipientAppointmentId(sh.id, newId);
            const created = db.getById(newId);
            if (created) {
                gcal.syncCreateEvent(jid, created).catch(() => {});
                imported.push(created);
            }
        } catch {}
    }
    return imported;
}

function requireAuth(req, res, next) {
    const session = getSession(req);
    if (!session) {
        if (req.path.startsWith('/api/')) {
            return res.status(401).json({ error: 'غير مصرح — يرجى تسجيل الدخول' });
        }
        return res.redirect('/login');
    }
    req.session = session;
    next();
}

function jidToDisplay(jid) {
    return String(jid || '').split('@')[0];
}

function normalizePhone(raw) {
    let s = normalizeDigits(raw).replace(/\D/g, '');
    if (s.startsWith('00')) s = s.slice(2);
    if (/^05\d{8}$/.test(s)) s = '966' + s.slice(1);
    return s;
}

function roundMoney(n) {
    return Math.round((Number(n) || 0) * 100) / 100;
}

function computePricing(plan, promoRow = null) {
    const basePrice = roundMoney(Math.max(0, Number(plan.basePrice) || 0));
    let directDiscountAmount = 0;
    const dVal = Math.max(0, Number(plan.directDiscountValue) || 0);
    if (plan.directDiscountType === 'percent' && dVal > 0) {
        directDiscountAmount = roundMoney(basePrice * Math.min(100, dVal) / 100);
    } else if (plan.directDiscountType === 'fixed' && dVal > 0) {
        directDiscountAmount = roundMoney(Math.min(basePrice, dVal));
    }
    const afterDirectPrice = roundMoney(Math.max(0, basePrice - directDiscountAmount));

    let promoDiscountAmount = 0;
    if (promoRow) {
        const pVal = Math.max(0, Number(promoRow.discount_value) || 0);
        if (promoRow.discount_type === 'percent' && pVal > 0) {
            promoDiscountAmount = roundMoney(afterDirectPrice * Math.min(100, pVal) / 100);
        } else if (promoRow.discount_type === 'fixed' && pVal > 0) {
            promoDiscountAmount = roundMoney(Math.min(afterDirectPrice, pVal));
        }
    }
    const finalPrice = roundMoney(Math.max(0, afterDirectPrice - promoDiscountAmount));
    return {
        basePrice,
        directDiscountAmount,
        afterDirectPrice,
        promoDiscountAmount,
        finalPrice,
    };
}

function validatePromo(rawCode) {
    const code = String(rawCode || '').trim().toUpperCase();
    if (!code) return { ok: false, error: 'أدخل كود الخصم', errorEn: 'Enter a promo code' };
    const promo = db.getPromoByCode(code);
    if (!promo) return { ok: false, error: 'كود الخصم غير صحيح', errorEn: 'Invalid promo code' };
    if (!promo.active) return { ok: false, error: 'كود الخصم موقوف حاليًا', errorEn: 'Promo code is disabled' };
    if (promo.expires_at && Date.now() > Number(promo.expires_at)) {
        return { ok: false, error: 'انتهت صلاحية كود الخصم', errorEn: 'Promo code has expired' };
    }
    if (promo.max_uses != null && Number(promo.used_count) >= Number(promo.max_uses)) {
        return { ok: false, error: 'تم استنفاد الحد الأقصى لاستخدام هذا الكود', errorEn: 'Promo code usage limit reached' };
    }
    return { ok: true, promo };
}

function formatPromoOut(p) {
    return {
        id: Number(p.id),
        code: p.code,
        discountType: p.discount_type,
        discountValue: Number(p.discount_value),
        maxUses: p.max_uses != null ? Number(p.max_uses) : null,
        usedCount: Number(p.used_count || 0),
        expiresAt: p.expires_at != null ? Number(p.expires_at) : null,
        active: Boolean(p.active),
        createdAt: Number(p.created_at || 0),
    };
}

function cleanIp(raw) {
    let ip = String(raw || '').trim();
    if (!ip) return '';
    if (ip.includes(',')) ip = ip.split(',')[0].trim();
    if (ip.startsWith('::ffff:')) ip = ip.slice(7);
    return ip.slice(0, 100);
}

function summarizeUserAgent(ua) {
    const s = String(ua || '');
    if (!s) return '';
    let browser = 'Browser';
    if (/Edg\//i.test(s)) browser = 'Edge';
    else if (/OPR\/|Opera/i.test(s)) browser = 'Opera';
    else if (/Chrome\//i.test(s) && !/Chromium/i.test(s)) browser = 'Chrome';
    else if (/Safari\//i.test(s) && !/Chrome\//i.test(s)) browser = 'Safari';
    else if (/Firefox\//i.test(s)) browser = 'Firefox';
    else if (/curl|node/i.test(s)) browser = 'API Client';

    let os = '';
    if (/iPhone|iPad|iPod/i.test(s)) os = 'iOS';
    else if (/Android/i.test(s)) os = 'Android';
    else if (/Windows NT/i.test(s)) os = 'Windows';
    else if (/Mac OS X/i.test(s)) os = 'macOS';
    else if (/Linux/i.test(s)) os = 'Linux';
    return os ? `${browser} / ${os}` : browser;
}

function extractClientInfo(req) {
    const cfIp = req.headers['cf-connecting-ip'];
    const xff = req.headers['x-forwarded-for'];
    const xReal = req.headers['x-real-ip'];
    const ip = cleanIp(cfIp || xff || xReal || req.ip || (req.socket && req.socket.remoteAddress) || '');
    const userAgent = String(req.headers['user-agent'] || '').trim().slice(0, 500);
    const acceptLanguage = String(req.headers['accept-language'] || '').trim().slice(0, 120);
    const referer = String(req.headers.referer || '').trim().slice(0, 250);
    const cm = (req.body && typeof req.body.clientMeta === 'object' && req.body.clientMeta) || {};
    const deviceId = String(cm.deviceId || '').trim().slice(0, 64);
    const timezone = String(cm.timezone || '').trim().slice(0, 64);
    const screen = String(cm.screen || '').trim().slice(0, 40);
    const platform = String(cm.platform || '').trim().slice(0, 64);
    const language = String(cm.language || '').trim().slice(0, 40);
    const cores = cm.cores != null ? String(cm.cores).slice(0, 8) : '';

    const fpSource = [userAgent, screen, timezone, platform, language, cores, deviceId].join('|');
    const deviceFingerprint = crypto.createHash('sha256').update(fpSource).digest('hex').slice(0, 16).toUpperCase();

    return {
        ip,
        forwardedFor: String(xff || '').trim().slice(0, 200),
        userAgent,
        deviceSummary: summarizeUserAgent(userAgent),
        deviceFingerprint,
        deviceId,
        timezone,
        screen,
        platform,
        language: language || acceptLanguage,
        cores,
        referer,
    };
}

function csvCell(v) {
    const s = String(v == null ? '' : v).replace(/"/g, '""');
    return `"${s}"`;
}

function getPublicBaseUrl(req, streamSettings = null) {
    const configured = String((streamSettings && streamSettings.publicBaseUrl) || config.publicBaseUrl || '').trim().replace(/\/+$/, '');
    if (configured && /^https?:\/\//i.test(configured)) return configured;
    const proto = String((req.headers['x-forwarded-proto'] || req.protocol || 'http')).split(',')[0].trim();
    const host = String(req.headers['x-forwarded-host'] || req.get('host') || `localhost:${config.port}`).split(',')[0].trim();
    return `${proto}://${host}`;
}

function maskStreamPaySettings(s, req = null) {
    const baseUrl = req ? getPublicBaseUrl(req, s) : (s.publicBaseUrl || config.publicBaseUrl || `http://localhost:${config.port}`);
    return {
        enabled: Boolean(s.enabled),
        mode: s.mode === 'live' ? 'live' : 'sandbox',
        baseUrl: s.baseUrl,
        apiKey: s.apiKey || '',
        hasApiSecret: Boolean(s.apiSecret),
        hasWebhookSecret: Boolean(s.webhookSecret),
        branchId: s.branchId || '',
        publicBaseUrl: s.publicBaseUrl || '',
        currency: s.currency || 'SAR',
        billingType: s.billingType === 'RECURRING' ? 'RECURRING' : 'ONE_OFF',
        vatExempt: Boolean(s.vatExempt),
        productId: s.productId || '',
        paymentMethods: Array.isArray(s.paymentMethods) ? s.paymentMethods : [],
        configured: streampay.isConfigured(s),
        webhookUrl: `${baseUrl}/api/webhooks/streampay`,
    };
}

function formatPublicOrder(order) {
    if (!order) return null;
    return {
        orderId: order.id,
        display: order.phone,
        name: order.name,
        promoCode: order.promo_code || '',
        basePrice: Number(order.base_price || 0),
        finalPrice: Number(order.final_price || 0),
        currency: order.currency || 'SAR',
        status: order.status,
        paymentUrl: order.stream_payment_url || '',
        failureReason: order.failure_reason || '',
        paidAt: order.paid_at ? Number(order.paid_at) : null,
    };
}

function completePaidOrder(orderId, { streamInvoiceId = '', streamPaymentId = '', via = 'webhook' } = {}) {
    const { changed, order } = db.markPaymentOrderPaid(orderId, { streamInvoiceId, streamPaymentId });
    if (!order) return { ok: false, notFound: true };
    if (!changed) return { ok: true, alreadyCompleted: true, order };

    let promoRow = null;
    if (order.promo_code) {
        const check = validatePromo(order.promo_code);
        if (check.ok) promoRow = check.promo;
    }

    const { existed, calendarToken, expiresAt } = db.upsertContact(order.jid, order.name, true, {
        promoCode: order.promo_code || '',
        finalPrice: Number(order.final_price || 0),
        planTier: 'pro',
        planId: order.plan_id,
        planName: order.plan_name || 'الباقة الاحترافية',
        durationValue: order.duration_value || 1,
        durationUnit: order.duration_unit || 'months',
    });
    if (promoRow) {
        db.incrementPromoUsage(promoRow.id);
    }

    let clientInfo = {};
    try { clientInfo = JSON.parse(order.client_meta || '{}'); } catch {}

    db.addActivityLog({
        action: 'add',
        actor: 'customer',
        source: existed ? 'streampay_resubscribe' : 'streampay_subscribe',
        jid: order.jid,
        phone: order.phone,
        name: order.name,
        ip: clientInfo.ip || '',
        userAgent: clientInfo.userAgent || '',
        deviceFingerprint: clientInfo.deviceFingerprint || '',
        meta: {
            planTier: 'pro',
            planId: order.plan_id,
            planName: order.plan_name || '',
            durationValue: order.duration_value || 1,
            durationUnit: order.duration_unit || 'months',
            expiresAt,
            finalPrice: Number(order.final_price || 0),
            currency: order.currency || 'SAR',
            promoCode: order.promo_code || '',
            acceptedTerms: true,
            acceptedRefundPolicy: true,
            otpVerified: true,
            paymentGateway: 'streampay',
            paymentOrderId: order.id,
            streamPaymentLinkId: order.stream_payment_link_id || '',
            streamInvoiceId: order.stream_invoice_id || '',
            streamPaymentId: order.stream_payment_id || '',
            confirmedVia: via,
            termsVersion: '2026-v2-refund',
            deviceSummary: clientInfo.deviceSummary || '',
            deviceId: clientInfo.deviceId || '',
            timezone: clientInfo.timezone || '',
            screen: clientInfo.screen || '',
            platform: clientInfo.platform || '',
            language: clientInfo.language || '',
            forwardedFor: clientInfo.forwardedFor || '',
            referer: clientInfo.referer || '',
        },
    });

    const importedShares = importPendingSharedAppointments(order.jid);
    const calUrls = calendar.getCalendarUrls(calendarToken);
    const durAr = db.formatDurationAr(order.duration_value || 1, order.duration_unit || 'months');
    const expStr = expiresAt ? dates.formatDateTime(new Date(expiresAt)) : '';
    const welcomeMessage = [
        `✅ أهلًا ${order.name}! تم استلام دفعتك (${order.final_price} ${order.currency || 'SAR'}) وتفعيل *${order.plan_name || 'الباقة الاحترافية'}* لمدة *${durAr}* بنجاح.`,
        expStr ? `📅 يسري اشتراكك حتى: ${expStr}` : null,
        importedShares.length ? `🤝 تمت إضافة ${importedShares.length} موعد مشترك قادم تلقائيًا إلى جدولك وتذكيراتك!` : null,
        '',
        'يمكنك الآن إرسال مواعيدك هنا مباشرة (نصًا أو رسالة صوتية أو صورة أو PDF) وسأتولى تسجيلها وتذكيرك بها تلقائيًا.',
        `🗓 لربط جدول مواعيدك الخاص بتقويم جوالك أو جهازك:\n${calUrls.connectUrl}`,
    ].filter((x) => x !== null).join('\n');
    messenger.send(order.jid, welcomeMessage).catch(() => {});

    return { ok: true, alreadyCompleted: false, alreadyRegistered: existed, order, calendarConnectUrl: calUrls.connectUrl, expiresAt };
}

function createServer() {
    const app = express();
    app.set('trust proxy', true);
    app.disable('x-powered-by');
    app.use((req, res, next) => {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('X-Frame-Options', 'SAMEORIGIN');
        res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
        res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
        next();
    });
    app.use((req, res, next) => {
        try {
            const host = String(req.headers['x-forwarded-host'] || req.get('host') || '').split(',')[0].trim();
            if (host && !/^(localhost|127\.0\.0\.1|0\.0\.0\.0)(:\d+)?$/i.test(host)) {
                const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
                const origin = `${proto}://${host}`;
                if (db.getSetting('detected_public_base_url') !== origin) {
                    db.setSetting('detected_public_base_url', origin);
                }
            }
        } catch {}
        next();
    });
    app.use(express.urlencoded({ extended: false }));
    app.use(express.json({
        verify: (req, res, buf) => {
            req.rawBody = buf;
        },
    }));
    app.use(express.static(PUBLIC_DIR, {
        etag: true,
        setHeaders: (res, filePath) => {
            if (/\.(html|js|css)$/i.test(filePath)) {
                res.setHeader('Cache-Control', 'no-cache, must-revalidate');
            }
        },
    }));

    function resolveSelectedPlan({ planId, planTier } = {}) {
        const activePlans = db.listSubscriptionPlans({ activeOnly: true });
        if (planId != null && planId !== '') {
            const found = activePlans.find((p) => p.id === Number(planId));
            if (found) return found;
        }
        if (planTier === 'free') {
            const freePlan = activePlans.find((p) => p.basePrice <= 0);
            if (freePlan) return freePlan;
        }
        return activePlans.find((p) => p.isFeatured)
            || activePlans.find((p) => p.basePrice > 0)
            || activePlans[0]
            || null;
    }

    app.get('/api/public-info', (req, res) => {
        const wa = bot.getStatus();
        const connectedPhone = wa.account && wa.account.phone ? wa.account.phone : '';
        const savedPhone = db.getSetting('connected_whatsapp_phone') || '';
        const activePlans = db.listSubscriptionPlans({ activeOnly: true }).map((p) => ({
            ...p,
            pricing: computePricing(p, null),
        }));
        const primaryPlan = activePlans.find((p) => p.isFeatured) || activePlans.find((p) => p.basePrice > 0) || activePlans[0] || null;
        const fallbackPlan = db.getPlan();
        const primaryPricing = primaryPlan ? primaryPlan.pricing : computePricing(fallbackPlan, null);
        const streamSettings = db.getStreamPaySettings();
        res.json({
            subscriptionPriceSar: String(primaryPricing.finalPrice),
            plan: primaryPlan || fallbackPlan,
            pricing: primaryPricing,
            plans: activePlans,
            payment: {
                provider: 'streampay',
                enabled: streampay.isConfigured(streamSettings),
                mode: streamSettings.mode,
                currency: streamSettings.currency || 'SAR',
                billingType: streamSettings.billingType,
                methods: streamSettings.paymentMethods || [],
            },
            publicWhatsapp: config.publicWhatsapp || connectedPhone || savedPhone,
            whatsappConnected: wa.connected,
            hasOwner: !!db.getOwner(),
        });
    });

    app.post('/api/promo/validate', (req, res) => {
        const rawCode = String((req.body && req.body.code) || '').trim();
        const check = validatePromo(rawCode);
        if (!check.ok) {
            return res.status(400).json({ error: check.error, errorEn: check.errorEn });
        }
        const selected = resolveSelectedPlan({ planId: req.body && req.body.planId }) || db.getPlan();
        const pricing = computePricing(selected, check.promo);
        res.json({
            ok: true,
            promo: {
                code: check.promo.code,
                discountType: check.promo.discount_type,
                discountValue: Number(check.promo.discount_value),
            },
            pricing,
        });
    });

    app.get('/terms', (req, res) => {
        res.sendFile(path.join(PUBLIC_DIR, 'terms.html'), { dotfiles: 'allow' });
    });

    app.get('/refund-policy', (req, res) => {
        res.redirect(302, '/terms#refund-policy');
    });

    app.get('/privacy', (req, res) => {
        res.sendFile(path.join(PUBLIC_DIR, 'privacy.html'), { dotfiles: 'allow' });
    });

    app.get('/cal/:token.ics', (req, res) => {
        const contact = db.getContactByCalendarToken(req.params.token);
        if (!contact) {
            return res.status(404).type('text/plain; charset=utf-8').send('التقويم غير موجود أو تم إلغاء الاشتراك');
        }
        const rows = db.listActive(contact.jid);
        const isDownload = req.query.download === '1' || req.query.download === 'true';
        const ics = calendar.buildIcsForContact(contact, rows, { ensureNonEmpty: isDownload, isFeed: !isDownload });
        const etag = `"${crypto.createHash('sha1').update(ics).digest('hex')}"`;
        res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
        res.setHeader('Content-Disposition', isDownload
            ? 'attachment; filename="mawaid-calendar.ics"'
            : 'inline; filename="mawaid-calendar.ics"');
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
        res.setHeader('CDN-Cache-Control', 'no-store');
        res.setHeader('Cloudflare-CDN-Cache-Control', 'no-store');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('ETag', etag);
        res.setHeader('Last-Modified', new Date().toUTCString());
        res.send(ics);
    });

    app.get('/cal/:token/download.ics', (req, res) => {
        const contact = db.getContactByCalendarToken(req.params.token);
        if (!contact) {
            return res.status(404).type('text/plain; charset=utf-8').send('التقويم غير موجود أو تم إلغاء الاشتراك');
        }
        const rows = db.listActive(contact.jid);
        const ics = calendar.buildIcsForContact(contact, rows, { ensureNonEmpty: true, isFeed: false });
        res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="mawaid-calendar.ics"');
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
        res.setHeader('CDN-Cache-Control', 'no-store');
        res.setHeader('Cloudflare-CDN-Cache-Control', 'no-store');
        res.send(ics);
    });

    app.get('/cal/:token/event/:eventId.ics', (req, res) => {
        const contact = db.getContactByCalendarToken(req.params.token);
        if (!contact) {
            return res.status(404).type('text/plain; charset=utf-8').send('التقويم غير موجود أو تم إلغاء الاشتراك');
        }
        const eventId = parseInt(req.params.eventId, 10);
        const appt = Number.isFinite(eventId) ? db.getById(eventId) : null;
        if (!appt || appt.chat_jid !== contact.jid || appt.status !== 'active') {
            return res.status(404).type('text/plain; charset=utf-8').send('الموعد غير موجود');
        }
        const ics = calendar.buildIcsForContact(contact, [appt]);
        res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="mawaid-event-${appt.id}.ics"`);
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
        res.setHeader('CDN-Cache-Control', 'no-store');
        res.send(ics);
    });

    app.get('/google-review-demo', (req, res) => {
        const demoJid = 'google-reviewer-demo@c.us';
        let contact = db.getContact(demoJid);
        if (!contact) {
            db.upsertContact(demoJid, 'Google OAuth Reviewer Demo', true, {
                planTier: 'pro',
                planName: 'OAuth Verification Sandbox',
                expiresAt: null,
            });
            contact = db.getContact(demoJid);
        }
        const token = db.ensureCalendarToken(demoJid);
        if (!token) return res.status(500).send('Demo unavailable');
        return res.redirect(`/cal/${encodeURIComponent(token)}/connect`);
    });

    app.get('/cal/:token/connect', (req, res) => {
        const contact = db.getContactByCalendarToken(req.params.token);
        if (!contact) {
            return res.status(404).type('text/plain; charset=utf-8').send('رابط التقويم غير صالح أو تم إلغاء الاشتراك');
        }
        const rows = db.listActive(contact.jid);
        const linkedContacts = db.listLinkedContacts(contact.jid);
        const urls = calendar.getCalendarUrls(contact.calendar_token, req);
        res.setHeader('Cache-Control', 'no-store');
        res.type('text/html; charset=utf-8').send(calendar.renderConnectPage(contact, urls, rows, {
            gcalEnabled: gcal.isConfigured(),
            linkedContacts,
            flashMsg: req.query.msg ? String(req.query.msg) : '',
            flashErr: req.query.err ? String(req.query.err) : '',
        }));
    });

    app.post('/cal/:token/contacts/add', (req, res) => {
        const contact = db.getContactByCalendarToken(req.params.token);
        if (!contact) return res.status(404).send('رابط غير صالح');
        const name = String((req.body && req.body.name) || '').trim();
        const phone = String((req.body && req.body.phone) || '').trim();
        const r = db.upsertLinkedContact(contact.jid, name, phone);
        if (!r.ok) {
            return res.redirect(`/cal/${encodeURIComponent(contact.calendar_token)}/connect?err=${encodeURIComponent(r.error || 'تعذر حفظ الرقم')}`);
        }
        return res.redirect(`/cal/${encodeURIComponent(contact.calendar_token)}/connect?msg=${encodeURIComponent(`تم ربط رقم ${r.contact.contact_name} (+${r.contact.contact_phone}) بنجاح ✓`)}`);
    });

    app.post('/cal/:token/contacts/:contactId/delete', (req, res) => {
        const contact = db.getContactByCalendarToken(req.params.token);
        if (!contact) return res.status(404).send('رابط غير صالح');
        db.deleteLinkedContact(contact.jid, req.params.contactId);
        return res.redirect(`/cal/${encodeURIComponent(contact.calendar_token)}/connect?msg=${encodeURIComponent('تم حذف الرقم من الأرقام المرتبطة')}`);
    });

    app.post('/cal/:token/appointments/create', async (req, res) => {
        const contact = db.getContactByCalendarToken(req.params.token);
        if (!contact) return res.status(404).send('رابط غير صالح');
        const title = String((req.body && req.body.title) || '').trim().slice(0, 200);
        const rawDt = String((req.body && req.body.datetime) || '').trim();
        if (!title) {
            return res.redirect(`/cal/${encodeURIComponent(contact.calendar_token)}/connect?err=${encodeURIComponent('يرجى إدخال عنوان الموعد')}`);
        }
        const parsed = agent.parseRiyadhDate(rawDt) || new Date(Date.now() + 24 * 60 * 60 * 1000);
        const slots = reminders.reminderSlots(parsed);
        const next = slots.find((s) => s.at.getTime() > Date.now()) || null;
        const id = db.addAppointment(
            contact.jid,
            title,
            parsed.getTime(),
            next ? next.stage : 2,
            next ? next.at.getTime() : null,
        );
        const created = db.getById(id);
        const syncRes = await gcal.syncCreateEvent(contact.jid, created).catch(() => null);
        const msg = syncRes && syncRes.synced
            ? `تمت إضافة الموعد «${title}» ومزامنته فوريًا مع Google Calendar ✓ / Created & synced to Google Calendar!`
            : `تمت إضافة الموعد «${title}» بنجاح ✓ (اربط Google Calendar للمزامنة الفورية)`;
        return res.redirect(`/cal/${encodeURIComponent(contact.calendar_token)}/connect?msg=${encodeURIComponent(msg)}`);
    });

    app.post('/cal/:token/appointments/:eventId/edit', async (req, res) => {
        const contact = db.getContactByCalendarToken(req.params.token);
        if (!contact) return res.status(404).send('رابط غير صالح');
        const eventId = parseInt(req.params.eventId, 10);
        const existing = Number.isFinite(eventId) ? db.getById(eventId) : null;
        if (!existing || existing.chat_jid !== contact.jid || existing.status !== 'active') {
            return res.redirect(`/cal/${encodeURIComponent(contact.calendar_token)}/connect?err=${encodeURIComponent('الموعد غير موجود')}`);
        }
        const shiftMin = parseInt((req.body && req.body.shiftMinutes) || '60', 10) || 60;
        const nextEventAt = new Date(Number(existing.event_at) + shiftMin * 60 * 1000);
        const nextTitle = String((req.body && req.body.title) || '').trim().slice(0, 200)
            || (existing.title.includes('(Updated)') ? existing.title : `${existing.title} (Updated)`);
        const slots = reminders.reminderSlots(nextEventAt);
        const next = slots.find((s) => s.at.getTime() > Date.now()) || null;
        const updated = db.updateAppointment(eventId, contact.jid, {
            title: nextTitle,
            eventAtMs: nextEventAt.getTime(),
            stage: next ? next.stage : 2,
            nextReminderAtMs: next ? next.at.getTime() : null,
        });
        const syncRes = updated ? await gcal.syncUpdateEvent(contact.jid, updated).catch(() => null) : null;
        const msg = syncRes && syncRes.synced
            ? `تم تعديل الموعد وتحديثه فوريًا في Google Calendar ✓ / Updated in Google Calendar!`
            : `تم تعديل الموعد بنجاح ✓`;
        return res.redirect(`/cal/${encodeURIComponent(contact.calendar_token)}/connect?msg=${encodeURIComponent(msg)}`);
    });

    app.post('/cal/:token/appointments/:eventId/delete', async (req, res) => {
        const contact = db.getContactByCalendarToken(req.params.token);
        if (!contact) return res.status(404).send('رابط غير صالح');
        const eventId = parseInt(req.params.eventId, 10);
        const existing = Number.isFinite(eventId) ? db.getById(eventId) : null;
        const ok = Number.isFinite(eventId) ? db.cancel(eventId, contact.jid) : false;
        let syncedDel = false;
        if (ok && existing && existing.google_event_id) {
            const dRes = await gcal.syncDeleteEvent(contact.jid, existing.google_event_id).catch(() => null);
            syncedDel = Boolean(dRes && dRes.synced);
        }
        const msg = syncedDel
            ? `تم حذف الموعد وحذفه فوريًا من Google Calendar ✓ / Deleted from Google Calendar!`
            : `تم حذف الموعد بنجاح ✓`;
        return res.redirect(`/cal/${encodeURIComponent(contact.calendar_token)}/connect?msg=${encodeURIComponent(msg)}`);
    });

    app.get('/cal/:token/google/connect', (req, res) => {
        const contact = db.getContactByCalendarToken(req.params.token);
        if (!contact) return res.status(404).send('رابط غير صالح');
        if (!gcal.isConfigured()) {
            return res.redirect(`/cal/${encodeURIComponent(contact.calendar_token)}/connect?err=${encodeURIComponent('المزامنة الفورية مع Google غير مفعّلة حاليًا')}`);
        }
        try {
            const url = gcal.buildAuthUrl(contact.calendar_token, req);
            return res.redirect(url);
        } catch (err) {
            return res.redirect(`/cal/${encodeURIComponent(contact.calendar_token)}/connect?err=${encodeURIComponent(err.message || 'تعذر بدء الربط')}`);
        }
    });

    app.post('/cal/:token/google/sync', async (req, res) => {
        const contact = db.getContactByCalendarToken(req.params.token);
        if (!contact) return res.status(404).send('رابط غير صالح');
        try {
            const r = await gcal.syncAllActiveForContact(contact.jid);
            return res.redirect(`/cal/${encodeURIComponent(contact.calendar_token)}/connect?msg=${encodeURIComponent(`تمت مزامنة ${r.syncedCount} من ${r.total} موعد مع تقويم Google فورًا ✓`)}`);
        } catch (err) {
            return res.redirect(`/cal/${encodeURIComponent(contact.calendar_token)}/connect?err=${encodeURIComponent('تعذرت المزامنة حاليًا')}`);
        }
    });

    app.post('/cal/:token/google/disconnect', (req, res) => {
        const contact = db.getContactByCalendarToken(req.params.token);
        if (!contact) return res.status(404).send('رابط غير صالح');
        db.setContactGoogleCalendar(contact.jid, null, '');
        return res.redirect(`/cal/${encodeURIComponent(contact.calendar_token)}/connect?msg=${encodeURIComponent('تم فصل ربط تقويم Google بنجاح')}`);
    });

    app.get('/api/google-calendar/callback', async (req, res) => {
        const token = String(req.query.state || '').trim();
        const code = String(req.query.code || '').trim();
        const error = String(req.query.error || '').trim();
        const contact = db.getContactByCalendarToken(token);
        if (!contact) return res.status(400).type('text/plain; charset=utf-8').send('رابط الربط غير صالح');
        if (error || !code) {
            return res.redirect(`/cal/${encodeURIComponent(contact.calendar_token)}/connect?err=${encodeURIComponent('تم إلغاء الربط مع Google Calendar')}`);
        }
        try {
            const { tokens, email } = await gcal.exchangeCode(code, req);
            db.setContactGoogleCalendar(contact.jid, tokens, email);
            const sync = await gcal.syncAllActiveForContact(contact.jid);
            return res.redirect(`/cal/${encodeURIComponent(contact.calendar_token)}/connect?msg=${encodeURIComponent(`تم الربط الفوري مع تقويم Google (${email || 'حسابك'}) ومزامنة ${sync.syncedCount} موعد خلال لحظة ⚡`)}`);
        } catch (err) {
            return res.redirect(`/cal/${encodeURIComponent(contact.calendar_token)}/connect?err=${encodeURIComponent('فشل إكمال الربط مع Google: ' + (err && err.message ? err.message : ''))}`);
        }
    });

    app.post('/api/subscribe', (req, res) => {
        return res.status(400).json({
            error: 'يجب تأكيد رقم الجوال عبر رمز التأكيد المرسل على واتساب أولًا',
            errorEn: 'Phone number confirmation via WhatsApp verification code is required',
        });
    });

    app.post('/api/subscribe/request', async (req, res) => {
        const name = String((req.body && req.body.name) || '').trim().slice(0, 120);
        const rawPhone = String((req.body && req.body.phone) || '').trim();
        const rawPromo = String((req.body && req.body.promoCode) || '').trim();
        const rawPlanId = req.body && req.body.planId;
        const legacyTier = req.body && req.body.planTier === 'free' ? 'free' : 'pro';
        const acceptedTerms = Boolean(req.body && req.body.acceptedTerms);
        if (!acceptedTerms) {
            return res.status(400).json({
                error: 'يجب الموافقة على شروط وسياسة الاستخدام قبل الاشتراك',
                errorEn: 'You must agree to the Terms & Usage Policy before subscribing',
            });
        }
        if (name.length < 2) {
            return res.status(400).json({
                error: 'يرجى إدخال الاسم (حرفين على الأقل)',
                errorEn: 'Please enter your name (at least 2 characters)',
            });
        }
        const phone = normalizePhone(rawPhone);
        if (!/^\d{10,15}$/.test(phone)) {
            return res.status(400).json({
                error: 'يرجى إدخال رقم جوال صحيح (مثل 05XXXXXXXX أو 9665XXXXXXXX)',
                errorEn: 'Please enter a valid phone number (e.g. 9665XXXXXXXX)',
            });
        }

        const selectedPlan = resolveSelectedPlan({ planId: rawPlanId, planTier: legacyTier });
        if (!selectedPlan) {
            return res.status(400).json({
                error: 'الباقة المختارة غير متاحة حاليًا',
                errorEn: 'The selected plan is currently unavailable',
            });
        }

        const isFreePlan = selectedPlan.basePrice <= 0;
        const planTier = isFreePlan ? 'free' : 'pro';
        const jid = `${phone}@c.us`;

        if (isFreePlan) {
            const existing = db.getContact(jid);
            if (existing && existing.plan_tier === 'pro') {
                const st = db.checkSubscriptionStatus(jid);
                if (st.active) {
                    return res.status(409).json({
                        error: 'رقمك مشترك بالفعل في باقة مدفوعة نشطة',
                        errorEn: 'Your number already has an active paid subscription',
                    });
                }
            }
            if (db.hasUsedFreeTrial(jid)) {
                return res.status(409).json({
                    error: 'لقد استفدت مسبقًا من الباقة المجانية التجريبية — اختر إحدى الباقات المدفوعة للاستمرار',
                    errorEn: 'You have already used the free trial — please choose a paid plan to continue',
                });
            }
        }

        let promoRow = null;
        if (!isFreePlan && rawPromo) {
            const check = validatePromo(rawPromo);
            if (!check.ok) {
                return res.status(400).json({ error: check.error, errorEn: check.errorEn });
            }
            promoRow = check.promo;
        }

        const wa = bot.getStatus();
        if (!wa.connected && !messenger.isMetaEnabled()) {
            return res.status(503).json({
                error: 'خدمة واتساب غير متصلة حاليًا — يرجى المحاولة بعد قليل',
                errorEn: 'WhatsApp service is currently disconnected — please try again shortly',
            });
        }

        const now = Date.now();
        const prev = subscribeOtps.get(jid);
        if (prev) {
            const sinceLast = now - prev.lastSentAt;
            if (sinceLast < OTP_COOLDOWN_MS) {
                const waitSec = Math.ceil((OTP_COOLDOWN_MS - sinceLast) / 1000);
                return res.status(429).json({
                    error: `تم إرسال رمز تأكيد مؤخرًا — انتظر ${waitSec} ثانية قبل طلب رمز جديد`,
                    errorEn: `A confirmation code was recently sent — wait ${waitSec}s before requesting another`,
                    retryAfterSeconds: waitSec,
                });
            }
            const inSameHour = (now - prev.hourWindowStart) < OTP_HOUR_MS;
            if (inSameHour && prev.hourCount >= OTP_MAX_PER_HOUR) {
                return res.status(429).json({
                    error: 'تجاوزت الحد الأقصى لطلبات رمز التأكيد خلال ساعة — حاول لاحقًا',
                    errorEn: 'Too many confirmation code requests this hour — please try again later',
                });
            }
        }

        const code = String(crypto.randomInt(100000, 1000000));
        const otpMessage = [
            '🔐 رمز تأكيد اشتراكك في منصة مواعيد:',
            `*${code}*`,
            '',
            `الاسم: ${name}`,
            `الباقة: ${selectedPlan.nameAr} (${selectedPlan.durationLabelAr})`,
            'الرمز صالح لمدة 5 دقائق.',
            'إذا لم تطلب الاشتراك، تجاهل هذه الرسالة ولن يتم تسجيل رقمك.',
        ].join('\n');

        try {
            await messenger.send(jid, otpMessage, { allowNonSubscriber: true, reason: 'subscribe_otp' });
        } catch (err) {
            const msg = err && err.message ? err.message : 'تعذر إرسال رمز التأكيد عبر واتساب';
            return res.status(502).json({
                error: `تعذر إرسال رمز التأكيد عبر واتساب: ${msg}`,
                errorEn: `Failed to send confirmation code via WhatsApp: ${msg}`,
            });
        }

        const inSameHour = prev && (now - prev.hourWindowStart) < OTP_HOUR_MS;
        subscribeOtps.set(jid, {
            codeHash: hashOtp(code),
            name,
            phone,
            jid,
            planId: selectedPlan.id,
            planTier,
            promoCode: promoRow ? promoRow.code : '',
            acceptedTerms: true,
            expiresAt: now + OTP_TTL_MS,
            attempts: 0,
            lastSentAt: now,
            hourWindowStart: inSameHour ? prev.hourWindowStart : now,
            hourCount: inSameHour ? prev.hourCount + 1 : 1,
        });

        res.json({
            ok: true,
            display: phone,
            name,
            planId: selectedPlan.id,
            planTier,
            expiresInSeconds: Math.floor(OTP_TTL_MS / 1000),
            cooldownSeconds: Math.floor(OTP_COOLDOWN_MS / 1000),
        });
    });

    app.post('/api/subscribe/confirm', async (req, res) => {
        const rawPhone = String((req.body && req.body.phone) || '').trim();
        const rawCode = String((req.body && req.body.code) || '').trim();
        const phone = normalizePhone(rawPhone);
        const code = normalizeDigits(rawCode).replace(/\D/g, '');

        if (!/^\d{10,15}$/.test(phone)) {
            return res.status(400).json({ error: 'رقم الجوال غير صحيح', errorEn: 'Invalid phone number' });
        }
        if (!/^\d{6}$/.test(code)) {
            return res.status(400).json({
                error: 'أدخل رمز التأكيد المكوّن من 6 أرقام',
                errorEn: 'Enter the 6-digit confirmation code',
            });
        }

        const jid = `${phone}@c.us`;
        const record = subscribeOtps.get(jid);
        if (!record) {
            return res.status(400).json({
                error: 'لا يوجد رمز تأكيد نشط لهذا الرقم — اطلب رمزًا جديدًا',
                errorEn: 'No active confirmation code for this number — please request a new one',
            });
        }
        if (Date.now() > record.expiresAt) {
            subscribeOtps.delete(jid);
            return res.status(400).json({
                error: 'انتهت صلاحية رمز التأكيد — اطلب رمزًا جديدًا',
                errorEn: 'Confirmation code expired — please request a new one',
            });
        }

        const candidate = hashOtp(code);
        const valid = candidate.length === record.codeHash.length
            && crypto.timingSafeEqual(candidate, record.codeHash);

        if (!valid) {
            record.attempts += 1;
            const remaining = OTP_MAX_ATTEMPTS - record.attempts;
            if (remaining <= 0) {
                subscribeOtps.delete(jid);
                return res.status(429).json({
                    error: 'تجاوزت عدد المحاولات المسموحة — اطلب رمز تأكيد جديد',
                    errorEn: 'Too many failed attempts — please request a new confirmation code',
                });
            }
            return res.status(400).json({
                error: `رمز التأكيد غير صحيح (متبقي ${remaining} محاولات)`,
                errorEn: `Incorrect confirmation code (${remaining} attempts remaining)`,
            });
        }

        const selectedPlan = (record.planId ? db.getSubscriptionPlan(record.planId) : null)
            || resolveSelectedPlan({ planTier: record.planTier });
        if (!selectedPlan || !selectedPlan.active) {
            subscribeOtps.delete(jid);
            return res.status(400).json({
                error: 'الباقة المختارة لم تعد متاحة — اختر باقة أخرى',
                errorEn: 'The selected plan is no longer available — please choose another plan',
            });
        }

        const isFreePlan = selectedPlan.basePrice <= 0;
        const planTier = isFreePlan ? 'free' : 'pro';
        let promoRow = null;
        if (!isFreePlan && record.promoCode) {
            const check = validatePromo(record.promoCode);
            if (!check.ok) {
                subscribeOtps.delete(jid);
                return res.status(400).json({ error: check.error, errorEn: check.errorEn });
            }
            promoRow = check.promo;
        }

        const pricing = isFreePlan
            ? { basePrice: 0, directDiscountAmount: 0, afterDirectPrice: 0, promoDiscountAmount: 0, finalPrice: 0 }
            : computePricing(selectedPlan, promoRow);
        const clientInfo = extractClientInfo(req);
        const streamSettings = db.getStreamPaySettings();
        const requiresPayment = !isFreePlan && streampay.isConfigured(streamSettings) && pricing.finalPrice > 0;

        if (requiresPayment) {
            const orderId = crypto.randomUUID();
            const baseUrl = getPublicBaseUrl(req, streamSettings);
            const successUrl = `${baseUrl}/?payment=success&order=${encodeURIComponent(orderId)}`;
            const failureUrl = `${baseUrl}/?payment=failed&order=${encodeURIComponent(orderId)}`;

            let checkout;
            try {
                checkout = await streampay.createCheckoutLink(streamSettings, {
                    orderId,
                    name: record.name,
                    phone,
                    planTitle: `${selectedPlan.nameAr} (${selectedPlan.durationLabelAr})`,
                    amount: pricing.finalPrice,
                    currency: streamSettings.currency || 'SAR',
                    promoCode: promoRow ? promoRow.code : '',
                    successUrl,
                    failureUrl,
                });
            } catch (err) {
                const detail = err && err.message ? err.message : 'تعذر إنشاء رابط الدفع عبر StreamPay';
                return res.status(502).json({
                    error: `تعذر تجهيز بوابة الدفع StreamPay: ${detail}`,
                    errorEn: `Failed to initialize StreamPay checkout: ${detail}`,
                });
            }

            subscribeOtps.delete(jid);
            db.createPaymentOrder({
                id: orderId,
                jid,
                phone,
                name: record.name,
                promoCode: promoRow ? promoRow.code : '',
                basePrice: pricing.basePrice,
                finalPrice: pricing.finalPrice,
                currency: streamSettings.currency || 'SAR',
                streamConsumerId: checkout.consumerId,
                streamProductId: checkout.productId,
                streamPaymentLinkId: checkout.paymentLinkId,
                streamPaymentUrl: checkout.paymentUrl,
                clientMeta: {
                    ...clientInfo,
                    acceptedTerms: true,
                    acceptedRefundPolicy: true,
                    termsVersion: '2026-v2-refund',
                },
                planId: selectedPlan.id,
                planName: selectedPlan.nameAr,
                durationValue: selectedPlan.durationValue,
                durationUnit: selectedPlan.durationUnit,
            });

            return res.json({
                ok: true,
                paymentRequired: true,
                planId: selectedPlan.id,
                planName: selectedPlan.nameAr,
                durationLabelAr: selectedPlan.durationLabelAr,
                durationLabelEn: selectedPlan.durationLabelEn,
                planTier: 'pro',
                orderId,
                paymentUrl: checkout.paymentUrl,
                currency: streamSettings.currency || 'SAR',
                display: phone,
                name: record.name,
                promoCode: promoRow ? promoRow.code : '',
                pricing,
            });
        }

        subscribeOtps.delete(jid);
        const { existed, calendarToken, expiresAt } = db.upsertContact(jid, record.name, true, {
            promoCode: promoRow ? promoRow.code : '',
            finalPrice: pricing.finalPrice,
            planTier,
            planId: selectedPlan.id,
            planName: selectedPlan.nameAr,
            durationValue: selectedPlan.durationValue,
            durationUnit: selectedPlan.durationUnit,
        });
        if (promoRow) {
            db.incrementPromoUsage(promoRow.id);
        }

        const logSource = isFreePlan
            ? (existed ? 'free_resubscribe' : 'free_subscribe')
            : (existed ? 'otp_resubscribe' : 'otp_subscribe');

        db.addActivityLog({
            action: 'add',
            actor: 'customer',
            source: logSource,
            jid,
            phone,
            name: record.name,
            ip: clientInfo.ip,
            userAgent: clientInfo.userAgent,
            deviceFingerprint: clientInfo.deviceFingerprint,
            meta: {
                planTier,
                planId: selectedPlan.id,
                planName: selectedPlan.nameAr,
                durationValue: selectedPlan.durationValue,
                durationUnit: selectedPlan.durationUnit,
                expiresAt,
                finalPrice: pricing.finalPrice,
                promoCode: promoRow ? promoRow.code : '',
                acceptedTerms: true,
                acceptedRefundPolicy: true,
                otpVerified: true,
                termsVersion: '2026-v2-refund',
                deviceSummary: clientInfo.deviceSummary,
                deviceId: clientInfo.deviceId,
                timezone: clientInfo.timezone,
                screen: clientInfo.screen,
                platform: clientInfo.platform,
                language: clientInfo.language,
                forwardedFor: clientInfo.forwardedFor,
                referer: clientInfo.referer,
            },
        });

        const importedShares = importPendingSharedAppointments(jid);
        const calUrls = calendar.getCalendarUrls(calendarToken, req);
        const expLabel = expiresAt ? dates.formatDateTime(new Date(expiresAt)) : '';
        const welcomeMessage = [
            `✅ أهلًا ${record.name}! تم تفعيل *${selectedPlan.nameAr}* لمدة *${selectedPlan.durationLabelAr}* بنجاح.`,
            expLabel ? `📅 يسري اشتراكك حتى: ${expLabel}` : null,
            importedShares.length ? `🤝 تمت إضافة ${importedShares.length} موعد مشترك قادم تلقائيًا إلى جدولك وتذكيراتك!` : null,
            '',
            'ابدأ الآن وأرسل موعدك هنا (نصًا أو رسالة صوتية أو صورة أو PDF) وسيسجّله الوكيل الذكي ويذكّرك به تلقائيًا بدون حد للمواعيد.',
            `🗓 لربط جدول مواعيدك الخاص بتقويم جوالك أو جهازك:\n${calUrls.connectUrl}`,
        ].filter((x) => x !== null).join('\n');
        messenger.send(jid, welcomeMessage).catch(() => {});

        res.json({
            ok: true,
            paymentRequired: false,
            planId: selectedPlan.id,
            planName: selectedPlan.nameAr,
            planNameEn: selectedPlan.nameEn,
            durationLabelAr: selectedPlan.durationLabelAr,
            durationLabelEn: selectedPlan.durationLabelEn,
            planTier,
            expiresAt,
            calendarConnectUrl: calUrls.connectUrl,
            alreadyRegistered: existed,
            jid,
            display: phone,
            name: record.name,
            promoCode: promoRow ? promoRow.code : '',
            pricing,
        });
    });

    app.post('/api/payments/verify', async (req, res) => {
        const orderId = String((req.body && req.body.orderId) || '').trim();
        const invoiceId = String((req.body && req.body.invoiceId) || '').trim();
        const paymentId = String((req.body && req.body.paymentId) || '').trim();
        if (!orderId) {
            return res.status(400).json({ error: 'معرّف الطلب مطلوب', errorEn: 'Order ID is required' });
        }
        const order = db.getPaymentOrder(orderId);
        if (!order) {
            return res.status(404).json({ error: 'لم يتم العثور على طلب الدفع', errorEn: 'Payment order not found' });
        }
        if (order.status === 'paid') {
            const calToken = db.ensureCalendarToken(order.jid);
            const calUrls = calToken ? calendar.getCalendarUrls(calToken, req) : null;
            return res.json({
                ok: true,
                status: 'paid',
                calendarConnectUrl: calUrls ? calUrls.connectUrl : '',
                order: formatPublicOrder(order),
            });
        }

        const streamSettings = db.getStreamPaySettings();
        if (!streampay.isConfigured(streamSettings)) {
            return res.json({ ok: true, status: order.status, order: formatPublicOrder(order) });
        }

        try {
            const check = await streampay.verifyPayment(streamSettings, { order, invoiceId, paymentId });
            if (check.paid) {
                const done = completePaidOrder(order.id, {
                    streamInvoiceId: check.streamInvoiceId,
                    streamPaymentId: check.streamPaymentId,
                    via: 'redirect_verify',
                });
                const calToken = db.ensureCalendarToken(order.jid);
                const calUrls = calToken ? calendar.getCalendarUrls(calToken, req) : null;
                return res.json({
                    ok: true,
                    status: 'paid',
                    alreadyRegistered: Boolean(done.alreadyRegistered),
                    calendarConnectUrl: calUrls ? calUrls.connectUrl : '',
                    order: formatPublicOrder(done.order),
                });
            }
            return res.json({
                ok: true,
                status: order.status,
                gatewayStatus: check.status,
                order: formatPublicOrder(order),
            });
        } catch (err) {
            return res.status(502).json({
                error: `تعذر التحقق من حالة الدفع حاليًا: ${err && err.message ? err.message : ''}`,
                errorEn: `Failed to verify payment status: ${err && err.message ? err.message : ''}`,
            });
        }
    });

    app.post('/api/webhooks/streampay', (req, res) => {
        const streamSettings = db.getStreamPaySettings();
        const sigHeader = req.headers['x-webhook-signature'] || req.headers['X-Webhook-Signature'] || '';
        if (streamSettings.webhookSecret) {
            const okSig = streampay.verifyWebhookSignature(streamSettings.webhookSecret, req.rawBody || '', sigHeader);
            if (!okSig) {
                console.warn('⚠️ توقيع StreamPay Webhook غير صالح');
                return res.status(401).json({ error: 'Invalid webhook signature' });
            }
        }

        const details = streampay.extractWebhookDetails(req.body);
        const order = (details.orderId && db.getPaymentOrder(details.orderId))
            || (details.paymentLinkId && db.getPaymentOrderByLinkId(details.paymentLinkId))
            || (details.invoiceId && db.getPaymentOrderByInvoiceId(details.invoiceId))
            || null;

        if (!order) {
            return res.json({ received: true, matched: false });
        }

        const successEvents = new Set([
            'PAYMENT_SUCCEEDED',
            'PAYMENT_SETTLED',
            'INVOICE_PAID',
            'INVOICE_COMPLETED',
            'PAYMENT_LINK_COMPLETED',
            'SUBSCRIPTION_ACTIVATED',
        ]);
        const failEvents = new Set([
            'PAYMENT_FAILED',
            'PAYMENT_LINK_PAY_ATTEMPT_FAILED',
            'INVOICE_CANCELED',
            'INVOICE_EXPIRED',
        ]);

        if (successEvents.has(details.eventType) || ['SUCCEEDED', 'SETTLED', 'PAID', 'COMPLETED'].includes(details.status)) {
            completePaidOrder(order.id, {
                streamInvoiceId: details.invoiceId,
                streamPaymentId: details.paymentId,
                via: `webhook:${details.eventType || details.status}`,
            });
        } else if (failEvents.has(details.eventType) || details.status === 'FAILED') {
            db.markPaymentOrderFailed(order.id, details.failureReason || details.eventType || 'FAILED');
        }

        return res.json({ received: true, matched: true, orderId: order.id });
    });

    app.post('/api/unsubscribe/request', async (req, res) => {
        const rawPhone = String((req.body && req.body.phone) || '').trim();
        const phone = normalizePhone(rawPhone);
        if (!/^\d{10,15}$/.test(phone)) {
            return res.status(400).json({ error: 'يرجى إدخال رقم جوال صحيح (مثل 05XXXXXXXX أو 9665XXXXXXXX)' });
        }
        const jid = `${phone}@c.us`;
        const contact = db.getContact(jid);
        if (!contact) {
            return res.status(404).json({ error: 'هذا الرقم غير مسجل في قائمة المشتركين' });
        }

        const wa = bot.getStatus();
        if (!wa.connected && !messenger.isMetaEnabled()) {
            return res.status(503).json({ error: 'خدمة واتساب غير متصلة حاليًا — يرجى المحاولة بعد قليل' });
        }

        const now = Date.now();
        const prev = unsubscribeOtps.get(jid);
        if (prev) {
            const sinceLast = now - prev.lastSentAt;
            if (sinceLast < OTP_COOLDOWN_MS) {
                const waitSec = Math.ceil((OTP_COOLDOWN_MS - sinceLast) / 1000);
                return res.status(429).json({
                    error: `تم إرسال رمز تحقق مؤخرًا — انتظر ${waitSec} ثانية قبل طلب رمز جديد`,
                    retryAfterSeconds: waitSec,
                });
            }
            const inSameHour = (now - prev.hourWindowStart) < OTP_HOUR_MS;
            if (inSameHour && prev.hourCount >= OTP_MAX_PER_HOUR) {
                return res.status(429).json({ error: 'تجاوزت الحد الأقصى لطلبات رمز التحقق خلال ساعة — حاول لاحقًا' });
            }
        }

        const code = String(crypto.randomInt(100000, 1000000));
        const otpMessage = [
            '🔐 رمز التحقق لإلغاء اشتراكك في مواعيد:',
            `*${code}*`,
            '',
            'الرمز صالح لمدة 5 دقائق.',
            'إذا لم تطلب إلغاء الاشتراك، تجاهل هذه الرسالة.',
        ].join('\n');

        try {
            await messenger.send(jid, otpMessage);
        } catch (err) {
            const msg = err && err.message ? err.message : 'تعذر إرسال رمز التحقق عبر واتساب';
            return res.status(502).json({ error: `تعذر إرسال رمز التحقق عبر واتساب: ${msg}` });
        }

        const inSameHour = prev && (now - prev.hourWindowStart) < OTP_HOUR_MS;
        unsubscribeOtps.set(jid, {
            codeHash: hashOtp(code),
            expiresAt: now + OTP_TTL_MS,
            attempts: 0,
            lastSentAt: now,
            hourWindowStart: inSameHour ? prev.hourWindowStart : now,
            hourCount: inSameHour ? prev.hourCount + 1 : 1,
        });

        res.json({
            ok: true,
            display: phone,
            expiresInSeconds: Math.floor(OTP_TTL_MS / 1000),
            cooldownSeconds: Math.floor(OTP_COOLDOWN_MS / 1000),
        });
    });

    app.post('/api/unsubscribe/confirm', (req, res) => {
        const rawPhone = String((req.body && req.body.phone) || '').trim();
        const rawCode = String((req.body && req.body.code) || '').trim();
        const phone = normalizePhone(rawPhone);
        const code = normalizeDigits(rawCode).replace(/\D/g, '');

        if (!/^\d{10,15}$/.test(phone)) {
            return res.status(400).json({ error: 'رقم الجوال غير صحيح' });
        }
        if (!/^\d{6}$/.test(code)) {
            return res.status(400).json({ error: 'أدخل رمز التحقق المكوّن من 6 أرقام' });
        }

        const jid = `${phone}@c.us`;
        const record = unsubscribeOtps.get(jid);
        if (!record) {
            return res.status(400).json({ error: 'لا يوجد رمز تحقق نشط لهذا الرقم — اطلب رمزًا جديدًا' });
        }
        if (Date.now() > record.expiresAt) {
            unsubscribeOtps.delete(jid);
            return res.status(400).json({ error: 'انتهت صلاحية رمز التحقق — اطلب رمزًا جديدًا' });
        }

        const candidate = hashOtp(code);
        const valid = candidate.length === record.codeHash.length
            && crypto.timingSafeEqual(candidate, record.codeHash);

        if (!valid) {
            record.attempts += 1;
            const remaining = OTP_MAX_ATTEMPTS - record.attempts;
            if (remaining <= 0) {
                unsubscribeOtps.delete(jid);
                return res.status(429).json({ error: 'تجاوزت عدد المحاولات المسموحة — اطلب رمز تحقق جديد' });
            }
            return res.status(400).json({ error: `رمز التحقق غير صحيح (متبقي ${remaining} محاولات)` });
        }

        unsubscribeOtps.delete(jid);
        const contact = db.getContact(jid);
        db.deleteContact(jid);
        bot.clearPending(jid);
        const cancelledAppointments = db.cancelAllForChat(jid);

        const clientInfo = extractClientInfo(req);
        db.addActivityLog({
            action: 'remove',
            actor: 'customer',
            source: 'otp_unsubscribe',
            jid,
            phone,
            name: contact ? contact.name : '',
            ip: clientInfo.ip,
            userAgent: clientInfo.userAgent,
            deviceFingerprint: clientInfo.deviceFingerprint,
            meta: {
                cancelledAppointments,
                deviceSummary: clientInfo.deviceSummary,
                deviceId: clientInfo.deviceId,
                timezone: clientInfo.timezone,
                screen: clientInfo.screen,
                platform: clientInfo.platform,
                language: clientInfo.language,
                forwardedFor: clientInfo.forwardedFor,
            },
        });

        messenger.send(
            jid,
            '✅ تم إلغاء اشتراكك في مواعيد وحذف رقمك من القائمة وإيقاف التذكيرات القادمة. نسعد بعودتك في أي وقت.',
            { allowNonSubscriber: true, reason: 'unsubscribe_confirmation' },
        ).catch(() => {});

        res.json({
            ok: true,
            display: phone,
            name: contact ? contact.name : '',
            cancelledAppointments,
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
        createSession(res, username, req);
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
        const ip = extractClientInfo(req).ip || 'unknown';
        const now = Date.now();
        const rec = loginAttempts.get(ip);
        if (rec && (now - rec.windowStart) < LOGIN_WINDOW_MS && rec.fails >= LOGIN_MAX_FAILS) {
            return res.redirect('/login?error=' + encodeURIComponent('تم تجاوز عدد محاولات الدخول المسموحة مؤقتًا — حاول بعد 15 دقيقة'));
        }
        const username = String(req.body.username || '').trim();
        const password = String(req.body.password || '');
        if (username === owner.username && verifyPassword(password, owner.password_hash)) {
            loginAttempts.delete(ip);
            createSession(res, username, req);
            return res.redirect('/dashboard');
        }
        const nextFails = (rec && (now - rec.windowStart) < LOGIN_WINDOW_MS) ? rec.fails + 1 : 1;
        loginAttempts.set(ip, { fails: nextFails, windowStart: (rec && (now - rec.windowStart) < LOGIN_WINDOW_MS) ? rec.windowStart : now });
        res.redirect('/login?error=' + encodeURIComponent('اسم المستخدم أو كلمة المرور غير صحيحة'));
    });

    app.post('/logout', (req, res) => {
        const token = parseCookies(req)[SESSION_COOKIE];
        if (token) sessions.delete(token);
        const secureFlag = isHttpsRequest(req) ? '; Secure' : '';
        res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; HttpOnly; Path=/; SameSite=Lax${secureFlag}; Max-Age=0`);
        res.redirect('/login');
    });

    app.get('/dashboard', requireAuth, (req, res) => {
        res.sendFile(path.join(PUBLIC_DIR, 'dashboard.html'), { dotfiles: 'allow' });
    });

    app.get('/appointments', requireAuth, (req, res) => {
        res.sendFile(path.join(PUBLIC_DIR, 'appointments.html'), { dotfiles: 'allow' });
    });

    app.get('/logs', requireAuth, (req, res) => {
        res.sendFile(path.join(PUBLIC_DIR, 'logs.html'), { dotfiles: 'allow' });
    });

    app.get('/api/whatsapp', requireAuth, (req, res) => {
        res.json(bot.getStatus());
    });

    app.get('/api/whatsapp/stream', requireAuth, (req, res) => {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        if (typeof res.flushHeaders === 'function') res.flushHeaders();

        const send = (status) => {
            res.write(`data: ${JSON.stringify(status)}\n\n`);
        };
        send(bot.getStatus());

        const unsubscribe = bot.subscribeStatus(send);
        const heartbeat = setInterval(() => {
            res.write(': ping\n\n');
        }, 25000);

        req.on('close', () => {
            clearInterval(heartbeat);
            unsubscribe();
        });
    });

    app.post('/api/whatsapp/pairing-code', requireAuth, async (req, res) => {
        try {
            const phone = req.body && req.body.phone ? String(req.body.phone) : '';
            const result = await bot.requestPairingCode(phone);
            res.json({ ok: true, ...result, status: bot.getStatus() });
        } catch (err) {
            const code = err && err.statusCode ? err.statusCode : 500;
            res.status(code).json({
                error: err && err.message ? err.message : 'تعذر توليد رمز الربط',
                status: bot.getStatus(),
            });
        }
    });

    app.post('/api/whatsapp/cancel-pairing', requireAuth, async (req, res) => {
        try {
            const status = await bot.switchToQr();
            res.json({ ok: true, status });
        } catch (err) {
            const code = err && err.statusCode ? err.statusCode : 500;
            res.status(code).json({
                error: err && err.message ? err.message : 'تعذر العودة إلى رمز QR',
                status: bot.getStatus(),
            });
        }
    });

    app.post('/api/whatsapp/restart', requireAuth, async (req, res) => {
        try {
            const status = await bot.restartConnection();
            res.json({ ok: true, status });
        } catch (err) {
            res.status(500).json({
                error: err && err.message ? err.message : 'تعذرت إعادة الاتصال',
                status: bot.getStatus(),
            });
        }
    });

    app.post('/api/whatsapp/logout', requireAuth, async (req, res) => {
        try {
            const status = await bot.disconnectAndLogout();
            res.json({ ok: true, status });
        } catch (err) {
            res.status(500).json({
                error: err && err.message ? err.message : 'تعذر فصل الحساب',
                status: bot.getStatus(),
            });
        }
    });

    app.get('/api/contacts', requireAuth, (req, res) => {
        const contacts = db.getContacts();
        const summaries = db.getAppointmentSummary();
        const byJid = new Map(summaries.map((s) => [s.chat_jid, s]));
        const now = Date.now();
        const rows = contacts.map((c) => {
            const s = byJid.get(c.jid) || { total: 0, active: 0, next_at: null };
            const expiresAt = c.subscription_expires_at != null ? Number(c.subscription_expires_at) : null;
            const expired = expiresAt !== null && now > expiresAt;
            const daysLeft = expiresAt === null ? null : (expired ? 0 : Math.max(1, Math.ceil((expiresAt - now) / (24 * 60 * 60 * 1000))));
            return {
                jid: c.jid,
                display: jidToDisplay(c.jid),
                name: c.name || '',
                promoCode: c.promo_code || '',
                finalPrice: c.final_price != null ? Number(c.final_price) : null,
                planTier: c.plan_tier === 'free' ? 'free' : 'pro',
                planId: c.plan_id != null ? Number(c.plan_id) : null,
                planName: c.plan_name || '',
                subscriptionStartedAt: c.subscription_started_at ? Number(c.subscription_started_at) : null,
                subscriptionExpiresAt: expiresAt,
                subscriptionExpired: expired,
                daysLeft,
                total: Number(s.total || 0),
                active: Number(s.active || 0),
                nextAt: s.next_at ? Number(s.next_at) : null,
                updatedAt: Number(c.updated_at || 0),
            };
        });
        rows.sort((a, b) => (b.updatedAt - a.updatedAt) || (b.active - a.active) || a.display.localeCompare(b.display));
        res.json({ owner: req.session.username, rows });
    });

    app.get('/api/admin/plan', requireAuth, (req, res) => {
        const plan = db.getPlan();
        res.json({ plan, pricing: computePricing(plan, null), defaults: db.defaultPlan() });
    });

    function parsePlanPayload(body) {
        const parseLines = (val) => {
            if (Array.isArray(val)) return val.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 14);
            if (typeof val === 'string') return val.split(/\r?\n/).map((x) => x.trim()).filter(Boolean).slice(0, 14);
            return [];
        };
        const nameAr = String(body.nameAr || '').trim().slice(0, 90);
        if (nameAr.length < 2) {
            return { error: 'يرجى إدخال عنوان الباقة بالعربية (حرفين على الأقل)', errorEn: 'Please enter the Arabic plan name' };
        }
        const basePrice = Number(body.basePrice);
        if (!Number.isFinite(basePrice) || basePrice < 0 || basePrice > 1000000) {
            return { error: 'قيمة الباقة غير صحيحة', errorEn: 'Invalid base price' };
        }
        const directDiscountType = ['none', 'percent', 'fixed'].includes(body.directDiscountType) ? body.directDiscountType : 'none';
        let directDiscountValue = Number(body.directDiscountValue || 0);
        if (!Number.isFinite(directDiscountValue) || directDiscountValue < 0) {
            return { error: 'قيمة الخصم المباشر غير صحيحة', errorEn: 'Invalid direct discount value' };
        }
        if (directDiscountType === 'percent' && directDiscountValue > 100) {
            return { error: 'نسبة الخصم يجب ألا تتجاوز 100%', errorEn: 'Percentage discount cannot exceed 100%' };
        }
        if (directDiscountType === 'none' || basePrice <= 0) directDiscountValue = 0;

        const durationValue = parseInt(body.durationValue, 10);
        if (!Number.isFinite(durationValue) || durationValue < 1 || durationValue > 3650) {
            return { error: 'مدة الباقة يجب أن تكون رقمًا صحيحًا أكبر من صفر', errorEn: 'Duration must be a positive integer' };
        }
        const durationUnit = ['days', 'weeks', 'months', 'years'].includes(body.durationUnit) ? body.durationUnit : 'months';

        return {
            ok: true,
            data: {
                nameAr,
                nameEn: String(body.nameEn || '').trim().slice(0, 90),
                taglineAr: String(body.taglineAr || '').trim().slice(0, 240),
                taglineEn: String(body.taglineEn || '').trim().slice(0, 240),
                badgeAr: String(body.badgeAr || '').trim().slice(0, 60),
                badgeEn: String(body.badgeEn || '').trim().slice(0, 60),
                basePrice: roundMoney(basePrice),
                directDiscountType: basePrice <= 0 ? 'none' : directDiscountType,
                directDiscountValue: roundMoney(directDiscountValue),
                directDiscountLabelAr: String(body.directDiscountLabelAr || '').trim().slice(0, 60),
                directDiscountLabelEn: String(body.directDiscountLabelEn || '').trim().slice(0, 60),
                durationValue,
                durationUnit,
                featuresAr: parseLines(body.featuresAr),
                featuresEn: parseLines(body.featuresEn),
                isFeatured: Boolean(body.isFeatured),
                active: body.active !== undefined ? Boolean(body.active) : true,
                sortOrder: Number.isFinite(Number(body.sortOrder)) ? Number(body.sortOrder) : 0,
            },
        };
    }

    app.get('/api/admin/plans', requireAuth, (req, res) => {
        const plans = db.listSubscriptionPlans().map((p) => ({
            ...p,
            pricing: computePricing(p, null),
        }));
        res.json({ plans });
    });

    app.post('/api/admin/plans', requireAuth, (req, res) => {
        const parsed = parsePlanPayload(req.body || {});
        if (!parsed.ok) return res.status(400).json({ error: parsed.error, errorEn: parsed.errorEn });
        const created = db.createSubscriptionPlan(parsed.data);
        res.status(201).json({ ok: true, plan: { ...created, pricing: computePricing(created, null) } });
    });

    app.put('/api/admin/plans/:id', requireAuth, (req, res) => {
        const id = parseInt(req.params.id, 10);
        if (!Number.isFinite(id)) return res.status(400).json({ error: 'معرّف الباقة غير صحيح' });
        const parsed = parsePlanPayload(req.body || {});
        if (!parsed.ok) return res.status(400).json({ error: parsed.error, errorEn: parsed.errorEn });
        const updated = db.updateSubscriptionPlan(id, parsed.data);
        if (!updated) return res.status(404).json({ error: 'الباقة غير موجودة' });
        res.json({ ok: true, plan: { ...updated, pricing: computePricing(updated, null) } });
    });

    app.patch('/api/admin/plans/:id', requireAuth, (req, res) => {
        const id = parseInt(req.params.id, 10);
        if (!Number.isFinite(id)) return res.status(400).json({ error: 'معرّف الباقة غير صحيح' });
        const body = req.body || {};
        const patch = {};
        if (body.active !== undefined) patch.active = Boolean(body.active);
        if (body.isFeatured !== undefined) patch.isFeatured = Boolean(body.isFeatured);
        const updated = db.updateSubscriptionPlan(id, patch);
        if (!updated) return res.status(404).json({ error: 'الباقة غير موجودة' });
        res.json({ ok: true, plan: { ...updated, pricing: computePricing(updated, null) } });
    });

    app.delete('/api/admin/plans/:id', requireAuth, (req, res) => {
        const id = parseInt(req.params.id, 10);
        if (!Number.isFinite(id)) return res.status(400).json({ error: 'معرّف الباقة غير صحيح' });
        const all = db.listSubscriptionPlans();
        if (all.length <= 1) {
            return res.status(400).json({
                error: 'يجب بقاء باقة واحدة على الأقل في النظام',
                errorEn: 'At least one plan must remain in the system',
            });
        }
        db.deleteSubscriptionPlan(id);
        res.json({ ok: true });
    });

    app.get('/api/admin/sender', requireAuth, (req, res) => {
        res.json({ settings: db.getSenderSettings() });
    });

    app.put('/api/admin/sender', requireAuth, async (req, res) => {
        const body = req.body || {};
        const senderName = String(body.senderName || '').trim().slice(0, 40);
        if (senderName.length < 2) {
            return res.status(400).json({
                error: 'اسم المرسل يجب أن يكون حرفين على الأقل',
                errorEn: 'Sender name must be at least 2 characters',
            });
        }
        const syncWhatsappProfileName = Boolean(body.syncWhatsappProfileName);
        const prefixMessages = Boolean(body.prefixMessages);
        const saved = db.saveSenderSettings({
            senderName,
            syncWhatsappProfileName,
            prefixMessages,
        });
        const applied = await bot.applySenderName(saved.senderName, saved.syncWhatsappProfileName);
        res.json({
            ok: true,
            settings: saved,
            whatsappProfileUpdated: applied.whatsappProfileUpdated,
        });
    });

    app.get('/api/admin/agent', requireAuth, (req, res) => {
        const s = db.getAgentSettings();
        res.json({
            settings: {
                enabled: Boolean(s.enabled),
                model: s.model,
                hasApiKey: Boolean(s.apiKey),
                configured: Boolean(s.enabled && s.apiKey),
                customInstructions: s.customInstructions || '',
                maxHistory: s.maxHistory,
                models: db.VALID_GEMINI_MODELS,
            },
        });
    });

    app.put('/api/admin/agent', requireAuth, (req, res) => {
        const body = req.body || {};
        const current = db.getAgentSettings();
        const enabled = Boolean(body.enabled);
        const apiKey = body.clearApiKey
            ? ''
            : (String(body.apiKey || '').trim() || current.apiKey);
        const rawModel = String(body.model || current.model || 'gemini-3.5-flash-lite').trim();
        const model = db.VALID_GEMINI_MODELS.includes(rawModel) ? rawModel : 'gemini-3.5-flash-lite';
        const customInstructions = String(body.customInstructions !== undefined ? body.customInstructions : current.customInstructions)
            .trim()
            .slice(0, 1500);
        const maxHistory = Math.min(24, Math.max(2, parseInt(body.maxHistory || current.maxHistory, 10) || 12));

        if (enabled && !apiKey) {
            return res.status(400).json({
                error: 'يرجى إدخال مفتاح Gemini API لتفعيل الوكيل الذكي',
                errorEn: 'Please enter a Gemini API key to enable the AI agent',
            });
        }

        const saved = db.saveAgentSettings({
            enabled,
            apiKey,
            model,
            customInstructions,
            maxHistory,
        });
        res.json({
            ok: true,
            settings: {
                enabled: Boolean(saved.enabled),
                model: saved.model,
                hasApiKey: Boolean(saved.apiKey),
                configured: Boolean(saved.enabled && saved.apiKey),
                customInstructions: saved.customInstructions || '',
                maxHistory: saved.maxHistory,
                models: db.VALID_GEMINI_MODELS,
            },
        });
    });

    app.post('/api/admin/agent/test', requireAuth, async (req, res) => {
        const body = req.body || {};
        try {
            const result = await agent.testAgent({
                apiKey: String(body.apiKey || '').trim(),
                model: String(body.model || '').trim(),
            });
            res.json(result);
        } catch (err) {
            res.status(502).json({
                error: `فشل اختبار الوكيل الذكي: ${err && err.message ? err.message : 'خطأ غير معروف'}`,
                errorEn: `AI Agent test failed: ${err && err.message ? err.message : 'Unknown error'}`,
            });
        }
    });

    app.get('/api/admin/broadcasts', requireAuth, (req, res) => {
        try { broadcasts.syncReleases(); } catch {}
        const contacts = db.getContacts();
        const now = Date.now();
        const activeCount = contacts.filter((c) => c.subscription_expires_at == null || now <= Number(c.subscription_expires_at)).length;
        res.json({
            settings: db.getBroadcastSettings(),
            processing: broadcasts.isProcessing(),
            whatsappConnected: bot.getStatus().connected || messenger.isMetaEnabled(),
            activeSubscriberCount: activeCount,
            totalSubscriberCount: contacts.length,
            rows: db.listBroadcasts(30),
        });
    });

    app.put('/api/admin/broadcasts/settings', requireAuth, (req, res) => {
        const body = req.body || {};
        const saved = db.saveBroadcastSettings({
            autoAnnounceUpdates: Boolean(body.autoAnnounceUpdates),
        });
        res.json({ ok: true, settings: saved });
    });

    app.post('/api/admin/broadcasts/send', requireAuth, (req, res) => {
        const body = req.body || {};
        const title = String(body.title || '').trim().slice(0, 160);
        const message = String(body.message || '').trim().slice(0, 4000);
        const targetMode = body.targetMode === 'all' ? 'all' : 'active';
        if (title.length < 2) {
            return res.status(400).json({
                error: 'يرجى إدخال عنوان التحديث (حرفين على الأقل)',
                errorEn: 'Please enter an update title (at least 2 characters)',
            });
        }
        if (message.length < 5) {
            return res.status(400).json({
                error: 'يرجى كتابة نص رسالة التحديث (5 أحرف على الأقل)',
                errorEn: 'Please enter the update message (at least 5 characters)',
            });
        }
        const wa = bot.getStatus();
        if (!wa.connected && !messenger.isMetaEnabled()) {
            return res.status(503).json({
                error: 'واتساب غير متصل حاليًا — اربط واتساب أولًا لإرسال التحديث للعملاء',
                errorEn: 'WhatsApp is disconnected — connect WhatsApp first to send updates',
            });
        }
        const { broadcast, pendingCount } = broadcasts.createAndDeliverManual({
            title,
            message,
            targetMode,
            createdBy: req.session.username || 'admin',
        });
        res.status(201).json({
            ok: true,
            broadcastId: Number(broadcast.id),
            pendingCount,
        });
    });

    app.post('/api/admin/broadcasts/:id/retry', requireAuth, (req, res) => {
        const id = parseInt(req.params.id, 10);
        if (!Number.isFinite(id)) return res.status(400).json({ error: 'معرّف التحديث غير صحيح' });
        const b = db.getBroadcastById(id);
        if (!b) return res.status(404).json({ error: 'التحديث غير موجود' });
        const wa = bot.getStatus();
        if (!wa.connected && !messenger.isMetaEnabled()) {
            return res.status(503).json({
                error: 'واتساب غير متصل حاليًا — اربط واتساب أولًا',
                errorEn: 'WhatsApp is disconnected — connect WhatsApp first',
            });
        }
        const pendingCount = db.getPendingRecipientsForBroadcast(b).length;
        if (pendingCount > 0) {
            setImmediate(() => {
                broadcasts.deliverBroadcast(id).catch((err) => {
                    console.error(`❌ تعذر إعادة إرسال التحديث #${id}:`, err && err.message ? err.message : err);
                });
            });
        }
        res.json({ ok: true, broadcastId: id, pendingCount });
    });

    app.get('/api/google-drive/callback', async (req, res) => {
        const state = String(req.query.state || '').trim();
        const code = String(req.query.code || '').trim();
        const error = String(req.query.error || '').trim();
        const stateEntry = backups.consumeOAuthState(state);
        if (!stateEntry) {
            return res.redirect(`/dashboard?tab=backups&backup_err=${encodeURIComponent('انتهت جلسة ربط Google Drive أو الرابط غير صالح — حاول مرة أخرى')}`);
        }
        if (error || !code) {
            return res.redirect(`/dashboard?tab=backups&backup_err=${encodeURIComponent('تم إلغاء الربط مع Google Drive')}`);
        }
        try {
            const { email } = await backups.exchangeCode(code, req);
            const firstRun = await backups.runBackupNow({ reason: 'initial_connect', forceDaily: true });
            const msg = firstRun && firstRun.ok
                ? `تم ربط Google Drive (${email || 'حسابك'}) ورفع أول نسخة احتياطية مضغوطة بنجاح ☁️`
                : `تم ربط Google Drive (${email || 'حسابك'}) — ${firstRun && firstRun.error ? firstRun.error : 'سيتم الرفع تلقائيًا'}`;
            return res.redirect(`/dashboard?tab=backups&backup_msg=${encodeURIComponent(msg)}`);
        } catch (err) {
            return res.redirect(`/dashboard?tab=backups&backup_err=${encodeURIComponent('فشل الربط مع Google Drive: ' + (err && err.message ? err.message : ''))}`);
        }
    });

    app.get('/api/admin/backups', requireAuth, async (req, res) => {
        const status = backups.getRuntimeStatus(req);
        let files = [];
        let filesError = '';
        if (status.connected && req.query.includeFiles !== '0') {
            try {
                files = await backups.listDriveBackups();
            } catch (err) {
                filesError = err && err.message ? err.message : 'تعذر جلب قائمة الملفات من Google Drive';
            }
        }
        res.json({ status, files, filesError });
    });

    app.put('/api/admin/backups/settings', requireAuth, (req, res) => {
        const body = req.body || {};
        const current = db.getBackupSettings();
        const patch = {
            enabled: body.enabled !== undefined ? Boolean(body.enabled) : current.enabled,
            folderName: body.folderName !== undefined
                ? (String(body.folderName || '').trim().slice(0, 80) || 'Mawaid Backups')
                : current.folderName,
            debounceSeconds: body.debounceSeconds !== undefined
                ? Math.min(300, Math.max(5, parseInt(body.debounceSeconds, 10) || current.debounceSeconds))
                : current.debounceSeconds,
            retentionDays: body.retentionDays !== undefined
                ? Math.min(365, Math.max(3, parseInt(body.retentionDays, 10) || current.retentionDays))
                : current.retentionDays,
        };
        if (body.clientId !== undefined) {
            patch.clientId = String(body.clientId || '').trim();
        }
        if (body.clearClientSecret) {
            patch.clientSecret = '';
        } else if (body.clientSecret !== undefined && String(body.clientSecret).trim()) {
            patch.clientSecret = String(body.clientSecret).trim();
        }
        if (patch.folderName !== current.folderName) {
            patch.folderId = '';
            patch.latestFileId = '';
        }
        db.saveBackupSettings(patch);
        res.json({ ok: true, status: backups.getRuntimeStatus(req) });
    });

    app.get('/api/admin/backups/gdrive/connect', requireAuth, (req, res) => {
        try {
            const url = backups.buildAuthUrl(req.session.username, req);
            return res.redirect(url);
        } catch (err) {
            return res.redirect(`/dashboard?tab=backups&backup_err=${encodeURIComponent(err && err.message ? err.message : 'تعذر بدء الربط')}`);
        }
    });

    app.post('/api/admin/backups/gdrive/disconnect', requireAuth, (req, res) => {
        backups.disconnect();
        res.json({ ok: true, status: backups.getRuntimeStatus(req) });
    });

    app.post('/api/admin/backups/run', requireAuth, async (req, res) => {
        const result = await backups.runBackupNow({ reason: 'manual_admin', forceDaily: Boolean(req.body && req.body.forceDaily) });
        if (!result.ok) {
            return res.status(502).json({
                error: result.error || 'تعذر تنفيذ النسخ الاحتياطي',
                status: backups.getRuntimeStatus(req),
            });
        }
        res.json({ ok: true, result, status: backups.getRuntimeStatus(req) });
    });

    app.get('/api/admin/backups/download', requireAuth, (req, res) => {
        try {
            const { gzBuf } = backups.createCompressedSnapshotBuffer();
            const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 16);
            res.setHeader('Content-Type', 'application/gzip');
            res.setHeader('Content-Disposition', `attachment; filename="mawaid-backup-${stamp}.db.gz"`);
            res.setHeader('Cache-Control', 'no-store');
            res.send(gzBuf);
        } catch (err) {
            res.status(500).json({ error: `تعذر تجهيز ملف النسخة الاحتياطية: ${err && err.message ? err.message : ''}` });
        }
    });

    app.post('/api/admin/backups/restore/drive', requireAuth, async (req, res) => {
        const fileId = String((req.body && req.body.fileId) || '').trim();
        if (!fileId) return res.status(400).json({ error: 'معرّف ملف Google Drive مطلوب' });
        try {
            await backups.restoreFromDriveFile(fileId);
            res.json({
                ok: true,
                message: 'تمت استعادة النسخة الاحتياطية من Google Drive بنجاح!',
                status: backups.getRuntimeStatus(req),
            });
        } catch (err) {
            res.status(400).json({
                error: err && err.message ? err.message : 'فشلت استعادة النسخة الاحتياطية',
            });
        }
    });

    app.post('/api/admin/backups/restore/upload', requireAuth, express.json({ limit: '30mb' }), (req, res) => {
        const rawB64 = String((req.body && req.body.dataBase64) || '').trim();
        if (!rawB64) {
            return res.status(400).json({ error: 'يرجى اختيار ملف نسخة احتياطية (.db أو .db.gz)' });
        }
        try {
            const cleaned = rawB64.includes(',') ? rawB64.split(',').pop() : rawB64;
            const buf = Buffer.from(cleaned, 'base64');
            backups.restoreFromUploadedBuffer(buf);
            res.json({
                ok: true,
                message: 'تمت استعادة قاعدة البيانات من الملف بنجاح!',
                status: backups.getRuntimeStatus(req),
            });
        } catch (err) {
            res.status(400).json({
                error: err && err.message ? err.message : 'ملف النسخة الاحتياطية غير صالح',
            });
        }
    });

    app.get('/api/admin/google-calendar', requireAuth, (req, res) => {
        const s = db.getGoogleCalSettings();
        res.json({
            settings: {
                enabled: Boolean(s.enabled),
                clientId: s.clientId || '',
                hasClientSecret: Boolean(s.clientSecret),
                configured: gcal.isConfigured(s),
                redirectUri: gcal.getRedirectUri(req),
                connectedSubscribers: db.countGoogleCalendarConnected(),
            },
        });
    });

    app.put('/api/admin/google-calendar', requireAuth, (req, res) => {
        const body = req.body || {};
        const current = db.getGoogleCalSettings();
        const enabled = Boolean(body.enabled);
        const clientId = body.clientId !== undefined ? String(body.clientId || '').trim() : current.clientId;
        const clientSecret = body.clearClientSecret
            ? ''
            : (String(body.clientSecret || '').trim() || current.clientSecret);
        if (enabled && (!clientId || !clientSecret)) {
            return res.status(400).json({
                error: 'يرجى إدخال Google Client ID وClient Secret قبل تفعيل المزامنة الفورية',
                errorEn: 'Please enter Google Client ID and Client Secret before enabling instant sync',
            });
        }
        const saved = db.saveGoogleCalSettings({ enabled, clientId, clientSecret });
        res.json({
            ok: true,
            settings: {
                enabled: Boolean(saved.enabled),
                clientId: saved.clientId || '',
                hasClientSecret: Boolean(saved.clientSecret),
                configured: gcal.isConfigured(saved),
                redirectUri: gcal.getRedirectUri(req),
                connectedSubscribers: db.countGoogleCalendarConnected(),
            },
        });
    });

    app.get('/api/admin/streampay', requireAuth, (req, res) => {
        const settings = db.getStreamPaySettings();
        res.json({ settings: maskStreamPaySettings(settings, req) });
    });

    app.put('/api/admin/streampay', requireAuth, (req, res) => {
        const body = req.body || {};
        const current = db.getStreamPaySettings();
        const enabled = Boolean(body.enabled);
        const mode = body.mode === 'live' ? 'live' : 'sandbox';
        const baseUrl = String(body.baseUrl || current.baseUrl || streampay.DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
        if (!/^https?:\/\/.+/i.test(baseUrl)) {
            return res.status(400).json({ error: 'رابط StreamPay API غير صحيح', errorEn: 'Invalid StreamPay API base URL' });
        }
        const publicBaseUrl = String(body.publicBaseUrl || '').trim().replace(/\/+$/, '');
        if (publicBaseUrl && !/^https?:\/\/.+/i.test(publicBaseUrl)) {
            return res.status(400).json({ error: 'رابط الموقع العام يجب أن يبدأ بـ http:// أو https://', errorEn: 'Public Site URL must start with http:// or https://' });
        }
        const apiKey = body.apiKey !== undefined ? String(body.apiKey || '').trim() : current.apiKey;
        const apiSecret = body.clearApiSecret
            ? ''
            : (String(body.apiSecret || '').trim() || current.apiSecret);
        const webhookSecret = body.clearWebhookSecret
            ? ''
            : (String(body.webhookSecret || '').trim() || current.webhookSecret);
        const branchId = body.branchId !== undefined ? String(body.branchId || '').trim().slice(0, 80) : current.branchId;
        const allowedCurrencies = ['SAR', 'AED', 'KWD', 'BHD', 'OMR', 'QAR', 'USD', 'EUR', 'GBP'];
        const currency = allowedCurrencies.includes(String(body.currency || '').toUpperCase())
            ? String(body.currency).toUpperCase()
            : current.currency;
        const billingType = body.billingType === 'RECURRING' ? 'RECURRING' : 'ONE_OFF';
        const vatExempt = Boolean(body.vatExempt);
        const productId = body.productId !== undefined ? String(body.productId || '').trim().slice(0, 120) : current.productId;
        const allowedMethods = ['MADA', 'APPLE_PAY', 'VISA', 'MASTERCARD', 'SAMSUNG_PAY', 'AMEX', 'STC_PAY'];
        const paymentMethods = Array.isArray(body.paymentMethods)
            ? body.paymentMethods.map((m) => String(m || '').toUpperCase()).filter((m) => allowedMethods.includes(m))
            : current.paymentMethods;

        if (enabled && !apiKey) {
            return res.status(400).json({
                error: 'يرجى إدخال مفتاح API (API Key) قبل تفعيل بوابة StreamPay',
                errorEn: 'Please enter the API Key before enabling StreamPay',
            });
        }

        const saved = db.saveStreamPaySettings({
            enabled,
            mode,
            baseUrl,
            apiKey,
            apiSecret,
            webhookSecret,
            branchId,
            publicBaseUrl,
            currency,
            billingType,
            vatExempt,
            productId,
            paymentMethods: paymentMethods.length ? paymentMethods : ['MADA', 'APPLE_PAY', 'VISA', 'MASTERCARD'],
        });
        streampay.clearProductCache();
        res.json({ ok: true, settings: maskStreamPaySettings(saved, req) });
    });

    app.post('/api/admin/streampay/test', requireAuth, async (req, res) => {
        const saved = db.getStreamPaySettings();
        const body = req.body || {};
        const candidate = {
            ...saved,
            baseUrl: String(body.baseUrl || saved.baseUrl || streampay.DEFAULT_BASE_URL).trim().replace(/\/+$/, ''),
            apiKey: String(body.apiKey || saved.apiKey || '').trim(),
            apiSecret: String(body.apiSecret || saved.apiSecret || '').trim(),
            branchId: body.branchId !== undefined ? String(body.branchId || '').trim() : saved.branchId,
            mode: body.mode === 'live' ? 'live' : saved.mode,
        };
        if (!streampay.buildAuthToken(candidate)) {
            return res.status(400).json({
                error: 'أدخل مفتاح API والمفتاح السري أولًا لاختبار الاتصال',
                errorEn: 'Enter API Key and API Secret first to test the connection',
            });
        }
        try {
            const result = await streampay.testConnection(candidate);
            res.json({ ok: true, ...result });
        } catch (err) {
            res.status(502).json({
                error: `فشل الاتصال بـ StreamPay: ${err && err.message ? err.message : 'خطأ غير معروف'}`,
                errorEn: `StreamPay connection failed: ${err && err.message ? err.message : 'Unknown error'}`,
            });
        }
    });

    app.get('/api/admin/payments', requireAuth, (req, res) => {
        const rows = db.listPaymentOrders(100).map((r) => ({
            id: r.id,
            phone: r.phone,
            name: r.name,
            promoCode: r.promo_code || '',
            basePrice: Number(r.base_price || 0),
            finalPrice: Number(r.final_price || 0),
            currency: r.currency || 'SAR',
            status: r.status,
            paymentLinkId: r.stream_payment_link_id || '',
            paymentUrl: r.stream_payment_url || '',
            invoiceId: r.stream_invoice_id || '',
            paymentId: r.stream_payment_id || '',
            failureReason: r.failure_reason || '',
            createdAt: Number(r.created_at || 0),
            paidAt: r.paid_at ? Number(r.paid_at) : null,
        }));
        res.json({ rows });
    });

    app.put('/api/admin/plan', requireAuth, (req, res) => {
        const body = req.body || {};
        const current = db.getPlan();
        const basePrice = Number(body.basePrice);
        if (!Number.isFinite(basePrice) || basePrice < 0 || basePrice > 1000000) {
            return res.status(400).json({ error: 'قيمة الباقة غير صحيحة', errorEn: 'Invalid base price' });
        }
        const directDiscountType = ['none', 'percent', 'fixed'].includes(body.directDiscountType)
            ? body.directDiscountType
            : 'none';
        let directDiscountValue = Number(body.directDiscountValue || 0);
        if (!Number.isFinite(directDiscountValue) || directDiscountValue < 0) {
            return res.status(400).json({ error: 'قيمة الخصم المباشر غير صحيحة', errorEn: 'Invalid direct discount value' });
        }
        if (directDiscountType === 'percent' && directDiscountValue > 100) {
            return res.status(400).json({ error: 'نسبة الخصم يجب ألا تتجاوز 100%', errorEn: 'Percentage discount cannot exceed 100%' });
        }
        if (directDiscountType === 'none') {
            directDiscountValue = 0;
        }
        const parseFeatures = (val, fallback) => {
            if (Array.isArray(val)) {
                const clean = val.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 12);
                return clean.length ? clean : fallback;
            }
            if (typeof val === 'string') {
                const clean = val.split(/\r?\n/).map((x) => x.trim()).filter(Boolean).slice(0, 12);
                return clean.length ? clean : fallback;
            }
            return fallback;
        };

        const freeEnabled = body.freeEnabled !== undefined ? Boolean(body.freeEnabled) : current.freeEnabled;
        const freeMaxAppointments = Math.min(
            100,
            Math.max(1, parseInt(body.freeMaxAppointments !== undefined ? body.freeMaxAppointments : current.freeMaxAppointments, 10) || 3),
        );

        const updated = db.savePlan({
            nameAr: String(body.nameAr || current.nameAr).trim().slice(0, 80) || current.nameAr,
            nameEn: String(body.nameEn || current.nameEn).trim().slice(0, 80) || current.nameEn,
            basePrice: roundMoney(basePrice),
            periodAr: String(body.periodAr || current.periodAr).trim().slice(0, 80) || current.periodAr,
            periodEn: String(body.periodEn || current.periodEn).trim().slice(0, 80) || current.periodEn,
            directDiscountType,
            directDiscountValue: roundMoney(directDiscountValue),
            directDiscountLabelAr: String(body.directDiscountLabelAr || '').trim().slice(0, 60),
            directDiscountLabelEn: String(body.directDiscountLabelEn || '').trim().slice(0, 60),
            featuresAr: parseFeatures(body.featuresAr, current.featuresAr),
            featuresEn: parseFeatures(body.featuresEn, current.featuresEn),
            freeEnabled,
            freeMaxAppointments,
            freeNameAr: String(body.freeNameAr || current.freeNameAr).trim().slice(0, 80) || current.freeNameAr,
            freeNameEn: String(body.freeNameEn || current.freeNameEn).trim().slice(0, 80) || current.freeNameEn,
            freeDescAr: String(body.freeDescAr || current.freeDescAr).trim().slice(0, 220) || current.freeDescAr,
            freeDescEn: String(body.freeDescEn || current.freeDescEn).trim().slice(0, 220) || current.freeDescEn,
            freeFeaturesAr: parseFeatures(body.freeFeaturesAr, current.freeFeaturesAr),
            freeFeaturesEn: parseFeatures(body.freeFeaturesEn, current.freeFeaturesEn),
        });
        res.json({ ok: true, plan: updated, pricing: computePricing(updated, null) });
    });

    app.get('/api/admin/promos', requireAuth, (req, res) => {
        res.json({ promos: db.listPromoCodes().map(formatPromoOut) });
    });

    app.post('/api/admin/promos', requireAuth, (req, res) => {
        const body = req.body || {};
        const code = String(body.code || '').trim().toUpperCase();
        if (!/^[A-Z0-9_-]{2,32}$/.test(code)) {
            return res.status(400).json({
                error: 'كود الخصم يجب أن يحتوي على 2–32 حرفًا/رقمًا إنجليزيًا بدون مسافات (مثل SAVE20)',
                errorEn: 'Code must be 2–32 letters/numbers without spaces (e.g. SAVE20)',
            });
        }
        const discountType = body.discountType === 'fixed' ? 'fixed' : 'percent';
        const discountValue = Number(body.discountValue);
        if (!Number.isFinite(discountValue) || discountValue <= 0) {
            return res.status(400).json({ error: 'أدخل قيمة خصم أكبر من صفر', errorEn: 'Discount value must be greater than 0' });
        }
        if (discountType === 'percent' && discountValue > 100) {
            return res.status(400).json({ error: 'نسبة الخصم يجب ألا تتجاوز 100%', errorEn: 'Percentage discount cannot exceed 100%' });
        }
        let maxUses = null;
        if (body.maxUses !== '' && body.maxUses !== null && body.maxUses !== undefined) {
            const parsedMax = parseInt(body.maxUses, 10);
            if (!Number.isFinite(parsedMax) || parsedMax < 1) {
                return res.status(400).json({ error: 'الحد الأقصى للاستخدام يجب أن يكون رقمًا أكبر من صفر', errorEn: 'Max uses must be a positive integer' });
            }
            maxUses = parsedMax;
        }
        let expiresAt = null;
        if (body.expiresAt) {
            const d = new Date(String(body.expiresAt).length === 10 ? `${body.expiresAt}T23:59:59+03:00` : body.expiresAt);
            if (isNaN(d.getTime())) {
                return res.status(400).json({ error: 'تاريخ الانتهاء غير صحيح', errorEn: 'Invalid expiry date' });
            }
            expiresAt = d.getTime();
        }
        if (db.getPromoByCode(code)) {
            return res.status(409).json({ error: 'كود الخصم موجود بالفعل', errorEn: 'Promo code already exists' });
        }
        const created = db.createPromoCode({
            code,
            discountType,
            discountValue: roundMoney(discountValue),
            maxUses,
            expiresAt,
        });
        res.status(201).json({ ok: true, promo: formatPromoOut(created) });
    });

    app.patch('/api/admin/promos/:id', requireAuth, (req, res) => {
        const id = parseInt(req.params.id, 10);
        if (!Number.isFinite(id)) return res.status(400).json({ error: 'معرّف غير صحيح' });
        const active = Boolean(req.body && req.body.active);
        const updated = db.togglePromoCode(id, active);
        if (!updated) return res.status(404).json({ error: 'الكود غير موجود' });
        res.json({ ok: true, promo: formatPromoOut(updated) });
    });

    app.delete('/api/admin/promos/:id', requireAuth, (req, res) => {
        const id = parseInt(req.params.id, 10);
        if (!Number.isFinite(id)) return res.status(400).json({ error: 'معرّف غير صحيح' });
        db.deletePromoCode(id);
        res.json({ ok: true });
    });

    app.delete('/api/contacts', requireAuth, (req, res) => {
        const clientInfo = extractClientInfo(req);
        if (req.body && req.body.all) {
            const allContacts = db.getContacts();
            db.clearContacts();
            for (const c of allContacts) {
                bot.clearPending(c.jid);
                const cancelledAppointments = db.cancelAllForChat(c.jid);
                db.addActivityLog({
                    action: 'remove',
                    actor: 'admin',
                    source: 'admin_clear_all',
                    jid: c.jid,
                    phone: jidToDisplay(c.jid),
                    name: c.name || '',
                    ip: clientInfo.ip,
                    userAgent: clientInfo.userAgent,
                    deviceFingerprint: clientInfo.deviceFingerprint,
                    meta: {
                        by: req.session.username,
                        cancelledAppointments,
                        deviceSummary: clientInfo.deviceSummary,
                    },
                });
            }
            return res.json({ ok: true });
        }
        const jid = String((req.body && req.body.jid) || req.query.jid || '').trim();
        if (!jid) return res.status(400).json({ error: 'jid مطلوب' });
        const existing = db.getContact(jid);
        db.deleteContact(jid);
        bot.clearPending(jid);
        const cancelledAppointments = db.cancelAllForChat(jid);
        if (existing) {
            db.addActivityLog({
                action: 'remove',
                actor: 'admin',
                source: 'admin_delete',
                jid,
                phone: jidToDisplay(jid),
                name: existing.name || '',
                ip: clientInfo.ip,
                userAgent: clientInfo.userAgent,
                deviceFingerprint: clientInfo.deviceFingerprint,
                meta: {
                    by: req.session.username,
                    cancelledAppointments,
                    deviceSummary: clientInfo.deviceSummary,
                },
            });
        }
        res.json({ ok: true });
    });

    app.get('/api/admin/logs', requireAuth, (req, res) => {
        const action = String(req.query.action || 'all').trim();
        const q = String(req.query.q || '').trim();
        const limit = req.query.limit;
        const rows = db.listActivityLogs({ action, q, limit }).map((r) => {
            let meta = {};
            try { meta = JSON.parse(r.meta || '{}'); } catch {}
            return {
                id: Number(r.id),
                action: r.action,
                actor: r.actor,
                source: r.source,
                jid: r.jid,
                phone: r.phone,
                name: r.name || '',
                ip: r.ip || '',
                userAgent: r.user_agent || '',
                deviceFingerprint: r.device_fingerprint || '',
                meta,
                createdAt: Number(r.created_at),
            };
        });
        res.json({
            owner: req.session.username,
            stats: db.getActivityLogStats(),
            rows,
        });
    });

    app.get('/api/admin/logs/export', requireAuth, (req, res) => {
        const action = String(req.query.action || 'all').trim();
        const q = String(req.query.q || '').trim();
        const rows = db.listActivityLogs({ action, q, limit: 500 });
        const headers = [
            'ID', 'Timestamp (ISO)', 'Action', 'Actor', 'Source', 'Phone', 'Name',
            'IP Address', 'Device Fingerprint', 'Device ID', 'Device Summary',
            'Screen', 'Timezone', 'Language', 'Accepted Terms', 'User-Agent',
        ];
        const lines = [headers.map(csvCell).join(',')];
        for (const r of rows) {
            let m = {};
            try { m = JSON.parse(r.meta || '{}'); } catch {}
            lines.push([
                r.id,
                new Date(Number(r.created_at)).toISOString(),
                r.action,
                r.actor,
                r.source,
                '+' + r.phone,
                r.name || '',
                r.ip || '',
                r.device_fingerprint || '',
                m.deviceId || '',
                m.deviceSummary || '',
                m.screen || '',
                m.timezone || '',
                m.language || '',
                m.acceptedTerms ? 'Yes' : '',
                r.user_agent || '',
            ].map(csvCell).join(','));
        }
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="mawaid-number-logs.csv"');
        res.send('\uFEFF' + lines.join('\r\n'));
    });

    app.get('/api/appointments', requireAuth, (req, res) => {
        const jid = String(req.query.jid || '').trim();
        if (!jid) return res.status(400).json({ error: 'jid مطلوب' });
        const allShares = db.getSharesByOwner(jid);
        const sharesByAppt = new Map();
        for (const s of allShares) {
            const list = sharesByAppt.get(Number(s.appointment_id)) || [];
            list.push({
                name: s.recipient_name,
                phone: s.recipient_phone,
                status: s.status,
                isSubscriber: Boolean(s.is_recipient_subscriber),
            });
            sharesByAppt.set(Number(s.appointment_id), list);
        }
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
                sharedWith: sharesByAppt.get(Number(r.id)) || [],
            };
        });
        const linkedContacts = db.listLinkedContacts(jid).map((c) => ({
            id: Number(c.id),
            name: c.contact_name,
            phone: c.contact_phone,
        }));
        res.json({ jid, display: jidToDisplay(jid), rows, linkedContacts });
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