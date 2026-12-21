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
    const downloadUrl = `${baseUrl}/cal/${encodeURIComponent(cleanToken)}/download.ics`;
    const connectUrl = `${baseUrl}/cal/${encodeURIComponent(cleanToken)}/connect`;
    const webcalUrl = icsUrl.replace(/^https?:\/\//i, 'webcal://');
    const googleUrl = `https://calendar.google.com/calendar/r/settings/addbyurl`;
    return {
        baseUrl,
        connectUrl,
        icsUrl,
        downloadUrl,
        webcalUrl,
        googleUrl,
    };
}

function buildGoogleEventUrl(appt, brandName) {
    const start = new Date(appt.event_at);
    const end = new Date(start.getTime() + 60 * 60 * 1000);
    const hijri = dates.formatHijri(start) || '';
    const details = [
        `موعد مسجّل عبر منصة ${brandName}`,
        hijri ? `التاريخ الهجري: ${hijri}` : '',
        `رقم الموعد: #${appt.id}`,
    ].filter(Boolean).join('\n');
    const params = new URLSearchParams({
        action: 'TEMPLATE',
        text: appt.title || 'موعد',
        dates: `${formatIcsUtc(start)}/${formatIcsUtc(end)}`,
        details,
    });
    return `https://calendar.google.com/calendar/render?${params.toString()}`;
}

function buildEventLines(appt, tokenPrefix, brandName, nowStamp) {
    const start = new Date(appt.event_at);
    if (isNaN(start.getTime())) return [];
    const end = new Date(start.getTime() + 60 * 60 * 1000);
    const createdStamp = appt.created_at ? formatIcsUtc(new Date(appt.created_at)) : nowStamp;
    const hijri = dates.formatHijri(start) || '';
    const descParts = [
        `موعد مسجّل عبر منصة ${brandName}`,
        hijri ? `التاريخ الهجري: ${hijri}` : null,
        appt.id ? `رقم الموعد: #${appt.id}` : null,
    ].filter(Boolean);

    const uid = `mawaid-${appt.id || 'welcome'}-${tokenPrefix}@mawaid.app`;
    return [
        'BEGIN:VEVENT',
        `UID:${uid}`,
        `DTSTAMP:${nowStamp}`,
        `CREATED:${createdStamp}`,
        `LAST-MODIFIED:${nowStamp}`,
        `DTSTART:${formatIcsUtc(start)}`,
        `DTEND:${formatIcsUtc(end)}`,
        `SUMMARY:${escapeIcsText(appt.title || 'موعد')}`,
        `DESCRIPTION:${escapeIcsText(descParts.join('\n'))}`,
        'STATUS:CONFIRMED',
        'TRANSP:OPAQUE',
        'SEQUENCE:0',
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        'TRIGGER:-PT1440M',
        `DESCRIPTION:${escapeIcsText(appt.title || 'تذكير بالموعد')}`,
        'END:VALARM',
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        'TRIGGER:-PT60M',
        `DESCRIPTION:${escapeIcsText(appt.title || 'تذكير بالموعد')}`,
        'END:VALARM',
        'END:VEVENT',
    ];
}

// Strict RFC 5545 generator compatible with Honor/Huawei/Samsung/Android, Google, Apple, and Outlook
function buildIcsForContact(contact, appointments, { ensureNonEmpty = false, isFeed = false } = {}) {
    let brandName = config.siteName || 'مواعيد';
    try { brandName = db.getSenderSettings().senderName || brandName; } catch {}

    const calName = contact && contact.name
        ? `${brandName} - ${contact.name}`
        : `${brandName} - جدولي الخاص`;

    const tokenPrefix = String((contact && contact.calendar_token) || 'user').slice(0, 10).replace(/[^a-zA-Z0-9]/g, '');
    const nowStamp = formatIcsUtc(new Date());

    const lines = [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//Mawaid//Calendar//EN',
        'CALSCALE:GREGORIAN',
        `X-WR-CALNAME:${escapeIcsText(calName)}`,
        'X-WR-TIMEZONE:Asia/Riyadh',
    ];
    if (isFeed) {
        lines.push('X-PUBLISHED-TTL:PT5M');
    }

    const list = Array.isArray(appointments) ? appointments : [];
    for (const appt of list) {
        lines.push(...buildEventLines(appt, tokenPrefix, brandName, nowStamp));
    }

    // Honor / Android native calendar rejects .ics imports with 0 VEVENTs; add a helpful confirmation event on direct download if empty
    if (ensureNonEmpty && list.length === 0) {
        const soon = new Date(Date.now() + 30 * 60 * 1000);
        lines.push(...buildEventLines({
            id: 'welcome',
            title: `تم ربط تقويم ${brandName} بنجاح`,
            event_at: soon.getTime(),
            created_at: Date.now(),
        }, tokenPrefix, brandName, nowStamp));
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

function renderConnectPage(contact, urls, activeAppointments, options = {}) {
    let brandName = config.siteName || 'مواعيد';
    try { brandName = db.getSenderSettings().senderName || brandName; } catch {}
    const safeBrand = escapeHtml(brandName);
    const safeName = escapeHtml(contact.name || '');
    const safeWebcal = escapeHtml(urls.webcalUrl);
    const safeIcs = escapeHtml(urls.icsUrl);
    const safeDownload = escapeHtml(urls.downloadUrl);
    const appts = Array.isArray(activeAppointments) ? activeAppointments : [];
    const gcalEnabled = Boolean(options.gcalEnabled);
    const gcalConnected = Boolean(contact.google_cal_connected);
    const gcalEmail = escapeHtml(contact.google_cal_email || '');
    const flashMsg = options.flashMsg ? escapeHtml(options.flashMsg) : '';
    const flashErr = options.flashErr ? escapeHtml(options.flashErr) : '';
    const gcalConnectUrl = escapeHtml(`${urls.baseUrl}/cal/${encodeURIComponent(contact.calendar_token)}/google/connect`);
    const gcalSyncNowUrl = escapeHtml(`${urls.baseUrl}/cal/${encodeURIComponent(contact.calendar_token)}/google/sync`);
    const gcalDisconnectUrl = escapeHtml(`${urls.baseUrl}/cal/${encodeURIComponent(contact.calendar_token)}/google/disconnect`);

    const gcalBlockHtml = gcalEnabled
        ? (gcalConnected
            ? `<div class="sp-section" style="border-color:var(--brand); background:var(--brand-soft);">
                <div class="sp-section-head">
                    <span class="sp-step-num">⚡</span>
                    <div>
                        <div class="sp-section-title">المزامنة الفورية مع تقويم Google مفعّلة ✓</div>
                        <div class="sp-section-sub">متصل بحساب <strong>${gcalEmail || 'Google'}</strong> — أي موعد تضيفه أو تعدّله أو تحذفه في واتساب يظهر على جوالك خلال ثانية واحدة تلقائيًا!</div>
                    </div>
                </div>
                <div class="wa-actions">
                    <form method="POST" action="${gcalSyncNowUrl}" style="display:inline;">
                        <button type="submit" class="btn btn-sm">مزامنة جميع المواعيد الآن</button>
                    </form>
                    <form method="POST" action="${gcalDisconnectUrl}" style="display:inline;">
                        <button type="submit" class="btn btn-sm btn-danger">فصل تقويم Google</button>
                    </form>
                </div>
            </div>`
            : `<div class="sp-section" style="border-color:var(--brand); background:var(--brand-soft);">
                <div class="sp-section-head">
                    <span class="sp-step-num">⚡</span>
                    <div>
                        <div class="sp-section-title">ربط فوري وتلقائي مع تقويم Google (مزامنة خلال ثانية!)</div>
                        <div class="sp-section-sub">الأسرع لجوالات أندرويد وهونر وآيفون — يضيف ويعدّل ويحذف مواعيدك تلقائيًا في تقويمك خلال ثانية واحدة فور إرسالها على واتساب.</div>
                    </div>
                </div>
                <a class="btn" style="margin-top:0;" href="${gcalConnectUrl}">ربط حساب Google للمزامنة الفورية الآن</a>
            </div>`)
        : '';

    const apptRowsHtml = appts.length
        ? appts.slice(0, 20).map((a) => {
            const d = new Date(a.event_at);
            const dt = escapeHtml(dates.formatDateTime(d));
            const hj = escapeHtml(dates.formatHijri(d) || '');
            const gUrl = escapeHtml(buildGoogleEventUrl(a, brandName));
            const singleIcsUrl = escapeHtml(`${urls.baseUrl}/cal/${encodeURIComponent(contact.calendar_token)}/event/${a.id}.ics`);
            return `<div class="appt-item" style="flex-wrap:wrap;">
                <div>
                    <div class="t">${escapeHtml(a.title)}</div>
                    <div class="d">${dt}${hj ? ` — ${hj}` : ''}</div>
                </div>
                <div class="wa-actions" style="gap:6px;">
                    <a class="btn btn-sm" style="padding:6px 12px; font-size:12.5px;" href="${gUrl}" target="_blank" rel="noopener">+ تقويم Google</a>
                    <a class="btn btn-sm btn-outline" style="padding:6px 12px; font-size:12.5px;" href="${singleIcsUrl}">ملف .ics</a>
                </div>
            </div>`;
        }).join('')
        : '<div class="empty" style="padding:18px 10px;">لا توجد مواعيد نشطة بعد — أرسل أول موعد للوكيل الذكي على واتساب وسيظهر هنا تلقائيًا.</div>';

    return `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>ربط التقويم الخاص — ${safeBrand}</title>
    <link rel="stylesheet" href="/style.css?v=20261221f">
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
                مرحبًا <strong>${safeName || 'بك'}</strong> — هذا التقويم خاص بمواعيدك وحدك فقط (${appts.length} موعد نشط) ولا يتداخل مع أي مشترك آخر.
            </p>
            ${flashMsg ? `<div class="success-box" style="margin:0 0 16px;">${flashMsg}</div>` : ''}
            ${flashErr ? `<div class="error-box" style="margin:0 0 16px;">${flashErr}</div>` : ''}
            ${gcalBlockHtml}

            <!-- 1. أندرويد / هونر / سامسونج -->
            <div class="sp-section">
                <div class="sp-section-head">
                    <span class="sp-step-num">1</span>
                    <div>
                        <div class="sp-section-title">جوالات أندرويد (هونر Honor / سامسونج / Google)</div>
                        <div class="sp-section-sub">استيراد فوري لملف المواعيد متوافق مع تقويم هونر وسامسونج وتقويم جوجل بدون أخطاء.</div>
                    </div>
                </div>
                <div style="display:flex; flex-direction:column; gap:8px;">
                    <a class="btn" style="margin-top:0;" href="${safeDownload}">تنزيل وإضافة جميع المواعيد للتقويم (.ics)</a>
                </div>
                <div class="secret-hint" style="margin-top:10px;">
                    <strong>ملاحظة عن سرعة المزامنة عبر رابط URL:</strong><br>
                    • تقويم Google عند الإضافة «من عنوان URL» يحدّث الرابط كل 12–24 ساعة من طرف Google نفسها (وهذا سبب تأخر ظهور المواعيد الجديدة فيه).<br>
                    • للمزامنة السريعة على أندرويد وهونر: استخدم <strong>الربط الفوري مع Google</strong> أعلاه (مزامنة خلال ثانية واحدة)، أو تطبيق <strong>ICSx⁵</strong> المجاني لمزامنة رابط .ics كل 15 دقيقة، أو زر <strong>«+ تقويم Google»</strong> بجانب كل موعد بالأسفل للإضافة الفورية بضغطة واحدة.
                </div>
            </div>

            <!-- 2. آيفون وآيباد وMac -->
            <div class="sp-section">
                <div class="sp-section-head">
                    <span class="sp-step-num">2</span>
                    <div>
                        <div class="sp-section-title">أجهزة آيفون وآيباد وMac (Apple Calendar)</div>
                        <div class="sp-section-sub">اشتراك مباشر بضغطة واحدة يتحدّث تلقائيًا مع كل موعد جديد في واتساب.</div>
                    </div>
                </div>
                <a class="btn btn-outline" style="margin-top:0;" href="${safeWebcal}">إضافة مباشرة إلى تقويم آيفون / Mac</a>
            </div>

            <!-- 3. رابط الاشتراك اليدوي -->
            <div class="sp-section">
                <div class="sp-section-head">
                    <span class="sp-step-num">3</span>
                    <div>
                        <div class="sp-section-title">رابط الاشتراك التلقائي (Google Web / Outlook / أي تقويم)</div>
                        <div class="sp-section-sub">حافظ على سرّية هذا الرابط؛ فهو مخصص لمواعيدك الخاصة فقط.</div>
                    </div>
                </div>
                <div class="webhook-url-box" style="margin-bottom:0;">
                    <code id="calUrlCode">${safeIcs}</code>
                    <button type="button" class="btn btn-sm btn-outline" id="copyCalBtn">نسخ الرابط</button>
                </div>
            </div>

            <!-- مواعيدك القادمة للإضافة الفورية بضغطة واحدة -->
            <div class="sp-orders-divider">
                <h2 style="margin:0 0 12px; font-size:17px;">مواعيدك القادمة (إضافة سريعة لتقويم Google أو .ics)</h2>
                ${apptRowsHtml}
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
    buildGoogleEventUrl,
    buildIcsForContact,
    renderConnectPage,
};
