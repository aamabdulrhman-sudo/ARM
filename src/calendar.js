const db = require('./db');
const dates = require('./dates');
const { config } = require('./config');

function escapeIcsText(raw) {
    return String(raw || '')
        .replace(/\\/g, '\\\\')
        .replace(/\r?\n/g, '\\n')
        .replace(/,/g, '\\,')
        .replace(/;/g, '\\;');
}

function foldIcsLine(line) {
    const str = String(line || '');
    if (Buffer.byteLength(str, 'utf8') <= 74) return str;
    const parts = [];
    let current = '';
    for (const ch of str) {
        if (Buffer.byteLength(current + ch, 'utf8') > 73) {
            parts.push(current);
            current = ' ' + ch;
        } else {
            current += ch;
        }
    }
    if (current) parts.push(current);
    return parts.join('\r\n');
}

function formatIcsUtc(date) {
    const d = new Date(date);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
}

function getEffectiveBaseUrl(req = null) {
    try {
        const sp = db.getStreamPaySettings();
        if (sp && sp.publicBaseUrl && /^https?:\/\//i.test(sp.publicBaseUrl)) {
            return sp.publicBaseUrl.replace(/\/+$/, '');
        }
    } catch {
    }
    if (config.publicBaseUrl && /^https?:\/\//i.test(config.publicBaseUrl)) {
        return config.publicBaseUrl.replace(/\/+$/, '');
    }
    if (req) {
        const proto = String((req.headers['x-forwarded-proto'] || req.protocol || 'http')).split(',')[0].trim();
        const host = String(req.headers['x-forwarded-host'] || req.get('host') || `localhost:${config.port}`).split(',')[0].trim();
        return `${proto}://${host}`;
    }
    try {
        const detected = db.getSetting('detected_public_base_url');
        if (detected && /^https?:\/\//i.test(detected)) {
            return detected.replace(/\/+$/, '');
        }
    } catch {
    }
    return `http://localhost:${config.port}`;
}

function getCalendarUrls(token, req = null) {
    const baseUrl = getEffectiveBaseUrl(req);
    const cleanToken = String(token || '').trim();
    const icsUrl = `${baseUrl}/cal/${encodeURIComponent(cleanToken)}.ics`;
    const connectUrl = `${baseUrl}/cal/${encodeURIComponent(cleanToken)}/connect`;
    const webcalUrl = icsUrl.replace(/^https?:\/\//i, 'webcal://');
    const googleUrl = `https://calendar.google.com/calendar/render?cid=${encodeURIComponent(webcalUrl)}`;
    return {
        baseUrl,
        connectUrl,
        icsUrl,
        webcalUrl,
        googleUrl,
    };
}

function buildIcsForContact(contact, appointments) {
    let brandName = config.siteName || 'مواعيد';
    try { brandName = db.getSenderSettings().senderName || brandName; } catch {}

    const calName = contact && contact.name
        ? `${brandName} — ${contact.name}`
        : `${brandName} — جدولي الخاص`;

    const nowStamp = formatIcsUtc(new Date());
    const lines = [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//Mawaid//Private Subscriber Calendar//AR',
        'CALSCALE:GREGORIAN',
        'METHOD:PUBLISH',
        `X-WR-CALNAME:${escapeIcsText(calName)}`,
        `NAME:${escapeIcsText(calName)}`,
        'X-WR-TIMEZONE:Asia/Riyadh',
        'REFRESH-INTERVAL;VALUE=DURATION:PT15M',
        'X-PUBLISHED-TTL:PT15M',
    ];

    for (const appt of appointments || []) {
        const start = new Date(appt.event_at);
        if (isNaN(start.getTime())) continue;
        const end = new Date(start.getTime() + 60 * 60 * 1000); // default 1-hour slot
        const hijri = dates.formatHijri(start) || '';
        const descParts = [
            `موعد مسجّل عبر منصة ${brandName}`,
            hijri ? `التاريخ الهجري: ${hijri}` : null,
            `رقم الموعد: #${appt.id}`,
        ].filter(Boolean);

        lines.push(
            'BEGIN:VEVENT',
            `UID:mawaid-appt-${appt.id}-${contact.calendar_token.slice(0, 8)}@mawaid`,
            `DTSTAMP:${nowStamp}`,
            `DTSTART:${formatIcsUtc(start)}`,
            `DTEND:${formatIcsUtc(end)}`,
            `SUMMARY:${escapeIcsText(appt.title || 'موعد')}`,
            `DESCRIPTION:${escapeIcsText(descParts.join('\n'))}`,
            'STATUS:CONFIRMED',
            'BEGIN:VALARM',
            'TRIGGER:-P1D',
            'ACTION:DISPLAY',
            `DESCRIPTION:${escapeIcsText(`تذكير غدًا: ${appt.title || 'موعد'}`)}`,
            'END:VALARM',
            'BEGIN:VALARM',
            'TRIGGER:-PT1H',
            'ACTION:DISPLAY',
            `DESCRIPTION:${escapeIcsText(`تذكير بعد ساعة: ${appt.title || 'موعد'}`)}`,
            'END:VALARM',
            'END:VEVENT',
        );
    }

    lines.push('END:VCALENDAR');
    return lines.map(foldIcsLine).join('\r\n') + '\r\n';
}

function escapeHtml(s) {
    return String(s || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function renderConnectPage(contact, urls, activeCount) {
    let brandName = config.siteName || 'مواعيد';
    try { brandName = db.getSenderSettings().senderName || brandName; } catch {}
    const safeBrand = escapeHtml(brandName);
    const safeName = escapeHtml(contact.name || '');
    const safeWebcal = escapeHtml(urls.webcalUrl);
    const safeIcs = escapeHtml(urls.icsUrl);
    const safeGoogle = escapeHtml(urls.googleUrl);

    return `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>ربط التقويم الخاص — ${safeBrand}</title>
    <link rel="stylesheet" href="/style.css?v=20261221d">
</head>
<body>
    <header class="topbar">
        <div class="topbar-inner">
            <a class="brand" href="/">
                <span class="brand-mark">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="3"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/><path d="M9 16l2 2 4-4"/></svg>
                </span>
                <span>${safeBrand}</span>
            </a>
            <nav><a href="/">الرئيسية</a></nav>
        </div>
    </header>
    <main class="container-narrow">
        <div class="card">
            <div class="eyebrow">تقويم خاص ومستقل 100%</div>
            <h1 style="margin:0 0 8px; font-size:24px;">ربط جدول مواعيدك بتقويم جهازك</h1>
            <p class="muted" style="margin:0 0 18px;">
                مرحبًا <strong>${safeName || 'بك'}</strong> — هذا الرابط خاص بمواعيدك وحدك فقط (${Number(activeCount || 0)} موعد نشط حاليًا) ولا يتداخل مع أي مستخدم آخر. أي موعد تضيفه أو تعدّله أو تحذفه عبر واتساب سيتحدّث تلقائيًا في تقويم جهازك.
            </p>

            <div style="display:flex; flex-direction:column; gap:10px; margin-bottom:18px;">
                <a class="btn" style="margin-top:0;" href="${safeWebcal}">إضافة مباشرة إلى تقويم آيفون / آيباد / Mac (Apple Calendar)</a>
                <a class="btn btn-outline" style="margin-top:0;" href="${safeGoogle}" target="_blank" rel="noopener">إضافة مباشرة إلى تقويم Google (أندرويد والويب)</a>
                <a class="btn btn-outline" style="margin-top:0;" href="${safeIcs}" download="mawaid-calendar.ics">تنزيل ملف التقويم (.ics) لـ Outlook أو أي جهاز</a>
            </div>

            <div class="sp-section" style="margin-bottom:0;">
                <div class="sp-section-title" style="margin-bottom:6px;">رابط الاشتراك اليدوي (iCalendar / Outlook / Samsung)</div>
                <div class="webhook-url-box" style="margin-bottom:8px;">
                    <code id="calUrlCode">${safeIcs}</code>
                    <button type="button" class="btn btn-sm btn-outline" id="copyCalBtn">نسخ الرابط</button>
                </div>
                <div class="secret-hint">
                    حافظ على سرّية هذا الرابط؛ فهو مخصص لعرض مواعيدك الخاصة فقط.
                    في Outlook أو تقويم Google اختر «إضافة تقويم ← من عنوان URL» ثم الصق الرابط أعلاه.
                </div>
            </div>
        </div>
    </main>
    <script>
        document.getElementById('copyCalBtn').addEventListener('click', async function () {
            const btn = this;
            const txt = document.getElementById('calUrlCode').textContent.trim();
            try {
                await navigator.clipboard.writeText(txt);
                btn.textContent = 'تم النسخ ✓';
                setTimeout(() => { btn.textContent = 'نسخ الرابط'; }, 2000);
            } catch {
                btn.textContent = 'انسخ يدويًا';
            }
        });
    </script>
</body>
</html>`;
}

module.exports = {
    getEffectiveBaseUrl,
    getCalendarUrls,
    buildIcsForContact,
    renderConnectPage,
};
