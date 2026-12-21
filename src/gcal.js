const db = require('./db');
const dates = require('./dates');
const calendar = require('./calendar');

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_CAL_API = 'https://www.googleapis.com/calendar/v3';
const GOOGLE_USERINFO_URL = 'https://www.googleapis.com/oauth2/v2/userinfo';
const SCOPES = [
    'https://www.googleapis.com/auth/calendar.events',
    'https://www.googleapis.com/auth/userinfo.email',
].join(' ');

function isConfigured(settings = null) {
    const s = settings || db.getGoogleCalSettings();
    return Boolean(s && s.enabled && s.clientId && s.clientSecret);
}

function getRedirectUri(req = null) {
    return `${calendar.getEffectiveBaseUrl(req)}/api/google-calendar/callback`;
}

function buildAuthUrl(calendarToken, req = null) {
    const s = db.getGoogleCalSettings();
    if (!isConfigured(s)) {
        throw new Error('المزامنة الفورية مع Google Calendar غير مفعّلة بعد في لوحة المشرف');
    }
    const params = new URLSearchParams({
        client_id: s.clientId,
        redirect_uri: getRedirectUri(req),
        response_type: 'code',
        scope: SCOPES,
        access_type: 'offline',
        prompt: 'consent',
        include_granted_scopes: 'true',
        state: String(calendarToken || ''),
    });
    return `${GOOGLE_AUTH_URL}?${params.toString()}`;
}

async function exchangeCode(code, req = null) {
    const s = db.getGoogleCalSettings();
    if (!isConfigured(s)) throw new Error('Google Calendar OAuth غير مهيأ');
    const body = new URLSearchParams({
        code: String(code || ''),
        client_id: s.clientId,
        client_secret: s.clientSecret,
        redirect_uri: getRedirectUri(req),
        grant_type: 'authorization_code',
    });
    const res = await fetch(GOOGLE_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.access_token) {
        throw new Error(`Google OAuth error ${res.status}: ${data.error_description || data.error || 'failed'}`);
    }
    const expiresAt = Date.now() + Math.max(60, Number(data.expires_in || 3600) - 60) * 1000;
    let email = '';
    try {
        const uRes = await fetch(GOOGLE_USERINFO_URL, {
            headers: { Authorization: `Bearer ${data.access_token}` },
        });
        if (uRes.ok) {
            const u = await uRes.json();
            if (u && u.email) email = String(u.email);
        }
    } catch {}

    return {
        tokens: {
            access_token: data.access_token,
            refresh_token: data.refresh_token || '',
            expires_at: expiresAt,
        },
        email,
    };
}

async function getValidAccessToken(jid) {
    const s = db.getGoogleCalSettings();
    if (!isConfigured(s)) return null;
    const saved = db.getContactGoogleCalendar(jid);
    if (!saved || !saved.tokens) return null;

    const { tokens, email } = saved;
    if (tokens.access_token && tokens.expires_at && Date.now() < Number(tokens.expires_at)) {
        return tokens.access_token;
    }
    if (!tokens.refresh_token) return null;

    const body = new URLSearchParams({
        client_id: s.clientId,
        client_secret: s.clientSecret,
        refresh_token: tokens.refresh_token,
        grant_type: 'refresh_token',
    });
    const res = await fetch(GOOGLE_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.access_token) {
        if (data.error === 'invalid_grant') {
            db.setContactGoogleCalendar(jid, null, '');
        }
        return null;
    }

    const updated = {
        access_token: data.access_token,
        refresh_token: data.refresh_token || tokens.refresh_token,
        expires_at: Date.now() + Math.max(60, Number(data.expires_in || 3600) - 60) * 1000,
    };
    db.setContactGoogleCalendar(jid, updated, email);
    return updated.access_token;
}

function buildGoogleEventPayload(appt) {
    let brandName = 'مواعيد';
    try { brandName = db.getSenderSettings().senderName || brandName; } catch {}
    const start = new Date(appt.event_at);
    const end = new Date(start.getTime() + 60 * 60 * 1000);
    const hijri = dates.formatHijri(start) || '';
    const desc = [
        `موعد مسجّل عبر منصة ${brandName}`,
        hijri ? `التاريخ الهجري: ${hijri}` : '',
        `رقم الموعد: #${appt.id}`,
    ].filter(Boolean).join('\n');

    return {
        summary: appt.title || 'موعد',
        description: desc,
        start: { dateTime: start.toISOString(), timeZone: 'Asia/Riyadh' },
        end: { dateTime: end.toISOString(), timeZone: 'Asia/Riyadh' },
        reminders: {
            useDefault: false,
            overrides: [
                { method: 'popup', minutes: 1440 },
                { method: 'popup', minutes: 60 },
            ],
        },
    };
}

async function syncCreateEvent(jid, appt) {
    if (!appt || !appt.id) return { synced: false };
    try {
        const accessToken = await getValidAccessToken(jid);
        if (!accessToken) return { synced: false };

        const res = await fetch(`${GOOGLE_CAL_API}/calendars/primary/events`, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${accessToken}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify(buildGoogleEventPayload(appt)),
        });
        if (!res.ok) {
            const errText = await res.text().catch(() => '');
            console.error(`⚠️ فشل مزامنة إنشاء موعد #${appt.id} مع Google Calendar (${res.status}):`, errText.slice(0, 200));
            return { synced: false };
        }
        const data = await res.json();
        if (data && data.id) {
            db.setAppointmentGoogleEventId(appt.id, data.id);
            return { synced: true, googleEventId: data.id, htmlLink: data.htmlLink || '' };
        }
        return { synced: false };
    } catch (err) {
        console.error('⚠️ خطأ مزامنة Google Calendar (إنشاء):', err && err.message ? err.message : err);
        return { synced: false };
    }
}

async function syncUpdateEvent(jid, appt) {
    if (!appt || !appt.id) return { synced: false };
    try {
        const accessToken = await getValidAccessToken(jid);
        if (!accessToken) return { synced: false };

        if (!appt.google_event_id) {
            return syncCreateEvent(jid, appt);
        }

        const res = await fetch(
            `${GOOGLE_CAL_API}/calendars/primary/events/${encodeURIComponent(appt.google_event_id)}`,
            {
                method: 'PATCH',
                headers: {
                    Authorization: `Bearer ${accessToken}`,
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify(buildGoogleEventPayload(appt)),
            },
        );
        if (res.status === 404 || res.status === 410) {
            return syncCreateEvent(jid, appt);
        }
        if (!res.ok) return { synced: false };
        return { synced: true, googleEventId: appt.google_event_id };
    } catch (err) {
        console.error('⚠️ خطأ مزامنة Google Calendar (تحديث):', err && err.message ? err.message : err);
        return { synced: false };
    }
}

async function syncDeleteEvent(jid, googleEventId) {
    if (!googleEventId) return { synced: false };
    try {
        const accessToken = await getValidAccessToken(jid);
        if (!accessToken) return { synced: false };

        const res = await fetch(
            `${GOOGLE_CAL_API}/calendars/primary/events/${encodeURIComponent(googleEventId)}`,
            {
                method: 'DELETE',
                headers: { Authorization: `Bearer ${accessToken}` },
            },
        );
        return { synced: res.ok || res.status === 404 || res.status === 410 };
    } catch (err) {
        console.error('⚠️ خطأ مزامنة Google Calendar (حذف):', err && err.message ? err.message : err);
        return { synced: false };
    }
}

async function syncAllActiveForContact(jid) {
    const active = db.listActive(jid);
    let syncedCount = 0;
    for (const appt of active) {
        const r = appt.google_event_id
            ? await syncUpdateEvent(jid, appt)
            : await syncCreateEvent(jid, appt);
        if (r.synced) syncedCount += 1;
    }
    return { total: active.length, syncedCount };
}

module.exports = {
    isConfigured,
    getRedirectUri,
    buildAuthUrl,
    exchangeCode,
    syncCreateEvent,
    syncUpdateEvent,
    syncDeleteEvent,
    syncAllActiveForContact,
};
