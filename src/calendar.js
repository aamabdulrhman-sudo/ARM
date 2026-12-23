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
    const linkedContacts = Array.isArray(options.linkedContacts) ? options.linkedContacts : [];
    const gcalConnectUrl = escapeHtml(`${urls.baseUrl}/cal/${encodeURIComponent(contact.calendar_token)}/google/connect`);
    const gcalSyncNowUrl = escapeHtml(`${urls.baseUrl}/cal/${encodeURIComponent(contact.calendar_token)}/google/sync`);
    const gcalDisconnectUrl = escapeHtml(`${urls.baseUrl}/cal/${encodeURIComponent(contact.calendar_token)}/google/disconnect`);
    const addLinkedUrl = escapeHtml(`${urls.baseUrl}/cal/${encodeURIComponent(contact.calendar_token)}/contacts/add`);
    const createApptUrl = escapeHtml(`${urls.baseUrl}/cal/${encodeURIComponent(contact.calendar_token)}/appointments/create`);
    const isReviewerDemo = contact && contact.jid === 'google-reviewer-demo@c.us';

    // Default datetime-local value: tomorrow 15:00 Riyadh time
    const defDt = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const riyadhDateStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Riyadh' }).format(defDt);
    const defaultDateTimeLocal = `${riyadhDateStr}T15:00`;

    const linkedContactsRowsHtml = linkedContacts.length
        ? linkedContacts.map((c) => {
            const delUrl = escapeHtml(`${urls.baseUrl}/cal/${encodeURIComponent(contact.calendar_token)}/contacts/${c.id}/delete`);
            return `<div class="appt-item" style="flex-wrap:wrap;">
                <div>
                    <div class="t">${escapeHtml(c.contact_name)}</div>
                    <div class="d" dir="ltr" style="text-align:right;">+${escapeHtml(c.contact_phone)}</div>
                </div>
                <form method="POST" action="${delUrl}" style="display:inline;">
                    <button type="submit" class="btn btn-sm btn-danger" style="padding:5px 11px; font-size:12px;">حذف</button>
                </form>
            </div>`;
        }).join('')
        : '<div class="empty" style="padding:14px 10px;">لا توجد أرقام مرتبطة بعد — يمكنك إضافتها هنا أو عبر الوكيل الذكي في واتساب (مثل: «اربط رقم عبدالله 05XXXXXXXX»).</div>';

    const gcalBlockHtml = gcalEnabled
        ? (gcalConnected
            ? `<div class="sp-section" style="border-color:var(--brand); background:var(--brand-soft);">
                <div class="sp-section-head">
                    <span class="sp-step-num">✓</span>
                    <div>
                        <div class="sp-section-title">المزامنة الفورية مع تقويمك مفعّلة ✓</div>
                        <div class="sp-section-sub">متصل بحساب <strong>${gcalEmail || 'Google'}</strong> — أي موعد تضيفه أو تعدّله أو تحذفه في واتساب يتحدّث تلقائيًا على جوالك خلال ثانية واحدة بدون أي تدخل منك.</div>
                    </div>
                </div>
                <div class="wa-actions">
                    <form method="POST" action="${gcalSyncNowUrl}" style="display:inline;">
                        <button type="submit" class="btn btn-sm">مزامنة المواعيد الآن / Sync Now</button>
                    </form>
                    <a class="btn btn-sm btn-outline" href="https://calendar.google.com" target="_blank" rel="noopener">فتح Google Calendar ↗</a>
                    <form method="POST" action="${gcalDisconnectUrl}" style="display:inline;">
                        <button type="submit" class="btn btn-sm btn-danger">فصل الربط / Disconnect</button>
                    </form>
                </div>
            </div>`
            : `<div class="sp-section" style="border-color:var(--brand); background:var(--brand-soft); padding:20px;">
                <div class="sp-section-head" style="margin-bottom:14px;">
                    <span class="sp-step-num">⚡</span>
                    <div>
                        <div class="sp-section-title" style="font-size:17px;">تفعيل التحديث التلقائي لتقويم جوالك بضغطة واحدة / Connect Google Calendar</div>
                        <div class="sp-section-sub" style="margin-top:4px;">اضغط الزر بالأسفل ثم اضغط <strong>«سماح / Allow»</strong> مرة واحدة فقط، وبعدها كل موعد تضيفه أو تعدّله أو تحذفه ينعكس في تقويم Google تلقائيًا خلال ثانية واحدة.</div>
                    </div>
                </div>
                <a class="btn" style="margin-top:0; width:100%; text-align:center; padding:13px 18px; font-size:15.5px;" href="${gcalConnectUrl}">ربط تقويم جوالك الآن (Connect Google Calendar)</a>
            </div>`)
        : '';

    const manualSectionsHtml = `
            <!-- 1. أندرويد / هونر / سامسونج -->
            <div class="sp-section">
                <div class="sp-section-head">
                    <span class="sp-step-num">1</span>
                    <div>
                        <div class="sp-section-title">تحميل ملف المواعيد المباشر (.ics)</div>
                        <div class="sp-section-sub">استيراد فوري متوافق مع تقويم هونر وسامسونج وأندرويد وآيفون بدون أخطاء.</div>
                    </div>
                </div>
                <div style="display:flex; flex-direction:column; gap:8px;">
                    <a class="btn ${gcalEnabled ? 'btn-outline' : ''}" style="margin-top:0;" href="${safeDownload}">تنزيل وإضافة جميع المواعيد للتقويم (.ics)</a>
                </div>
            </div>

            <!-- 2. آيفون وآيباد وMac -->
            <div class="sp-section">
                <div class="sp-section-head">
                    <span class="sp-step-num">2</span>
                    <div>
                        <div class="sp-section-title">أجهزة آيفون وآيباد وMac (Apple Calendar)</div>
                        <div class="sp-section-sub">اشتراك مباشر بضغطة واحدة في تقويم Apple.</div>
                    </div>
                </div>
                <a class="btn btn-outline" style="margin-top:0;" href="${safeWebcal}">إضافة مباشرة إلى تقويم آيفون / Mac</a>
            </div>

            <!-- 3. رابط الاشتراك اليدوي -->
            <div class="sp-section">
                <div class="sp-section-head">
                    <span class="sp-step-num">3</span>
                    <div>
                        <div class="sp-section-title">رابط الاشتراك اليدوي (Outlook / تطبيقات التقويم الأخرى)</div>
                        <div class="sp-section-sub">حافظ على سرّية هذا الرابط؛ فهو مخصص لمواعيدك الخاصة فقط.</div>
                    </div>
                </div>
                <div class="webhook-url-box" style="margin-bottom:0;">
                    <code id="calUrlCode">${safeIcs}</code>
                    <button type="button" class="btn btn-sm btn-outline" id="copyCalBtn">نسخ الرابط</button>
                </div>
            </div>`;

    const fallbackWrapperHtml = gcalEnabled
        ? `<details style="margin:14px 0 6px;">
                <summary style="cursor:pointer; font-weight:700; color:var(--text-muted); padding:10px 4px; font-size:14px;">خيارات أخرى (آيفون Apple Calendar / Outlook / تحميل يدوي)</summary>
                <div style="margin-top:10px;">${manualSectionsHtml}</div>
            </details>`
        : manualSectionsHtml;

    const apptRowsHtml = appts.length
        ? appts.slice(0, 20).map((a) => {
            const d = new Date(a.event_at);
            const dt = escapeHtml(dates.formatDateTime(d));
            const hj = escapeHtml(dates.formatHijri(d) || '');
            const gUrl = escapeHtml(buildGoogleEventUrl(a, brandName));
            const singleIcsUrl = escapeHtml(`${urls.baseUrl}/cal/${encodeURIComponent(contact.calendar_token)}/event/${a.id}.ics`);
            const editApptUrl = escapeHtml(`${urls.baseUrl}/cal/${encodeURIComponent(contact.calendar_token)}/appointments/${a.id}/edit`);
            const deleteApptUrl = escapeHtml(`${urls.baseUrl}/cal/${encodeURIComponent(contact.calendar_token)}/appointments/${a.id}/delete`);
            const syncedBadge = a.google_event_id
                ? '<span class="badge active" style="font-size:11px; margin-inline-start:6px;">Google Synced ✓</span>'
                : '';
            return `<div class="appt-item" style="flex-wrap:wrap; gap:10px;">
                <div style="flex:1; min-width:200px;">
                    <div class="t">${escapeHtml(a.title)}${syncedBadge}</div>
                    <div class="d">${dt}${hj ? ` — ${hj}` : ''}</div>
                </div>
                <div class="wa-actions" style="gap:6px; flex-wrap:wrap;">
                    <form method="POST" action="${editApptUrl}" style="display:inline;">
                        <input type="hidden" name="shiftMinutes" value="60">
                        <button type="submit" class="btn btn-sm btn-outline" style="padding:6px 10px; font-size:12px;">تعديل (+1 ساعة) / Edit +1h</button>
                    </form>
                    <form method="POST" action="${deleteApptUrl}" style="display:inline;">
                        <button type="submit" class="btn btn-sm btn-danger" style="padding:6px 10px; font-size:12px;">حذف / Delete</button>
                    </form>
                    <a class="btn btn-sm btn-outline" style="padding:6px 10px; font-size:12px;" href="${gUrl}" target="_blank" rel="noopener">+ Google</a>
                    <a class="btn btn-sm btn-outline" style="padding:6px 10px; font-size:12px;" href="${singleIcsUrl}">.ics</a>
                </div>
            </div>`;
        }).join('')
        : '<div class="empty" style="padding:18px 10px;">لا توجد مواعيد نشطة بعد — أضف موعدًا من النموذج أعلاه أو عبر واتساب وسيظهر هنا وفي تقويم Google فورًا.</div>';

    const quickCreateHtml = `
            <div class="sp-section" style="margin-top:14px;">
                <div class="sp-section-head">
                    <span class="sp-step-num">+</span>
                    <div>
                        <div class="sp-section-title">إضافة موعد ومزامنته فوريًا مع Google Calendar / Add Appointment</div>
                        <div class="sp-section-sub">أي موعد تضيفه أو تعدّله أو تحذفه هنا ينعكس فورًا في تقويم Google المرتبط خلال ثانية واحدة.</div>
                    </div>
                </div>
                <form method="POST" action="${createApptUrl}">
                    <div class="sp-grid-2">
                        <div>
                            <label for="apptTitleInput" style="margin-top:0;">عنوان الموعد / Appointment Title</label>
                            <input type="text" id="apptTitleInput" name="title" maxlength="200" value="${isReviewerDemo ? 'Google OAuth Verification Meeting' : ''}" placeholder="مثال: موعد اجتماع / Meeting" required>
                        </div>
                        <div>
                            <label for="apptDateTimeInput" style="margin-top:0;">التاريخ والوقت (توقيت الرياض) / Date &amp; Time</label>
                            <input type="datetime-local" id="apptDateTimeInput" name="datetime" value="${escapeHtml(defaultDateTimeLocal)}" required>
                        </div>
                    </div>
                    <button type="submit" class="btn btn-sm" style="margin-top:10px;">+ إضافة ومزامنة الآن / Add &amp; Sync to Google Calendar</button>
                </form>
            </div>`;

    const reviewerBannerHtml = isReviewerDemo
        ? `<div class="info-box" style="margin:0 0 16px; direction:ltr; text-align:left; font-size:13.5px; line-height:1.6;">
                <strong>Google OAuth Reviewer Sandbox (No OTP / No Credit Card Required):</strong><br>
                1. Click <strong>Connect Google Calendar</strong> below and approve the <code>calendar.events</code> permission.<br>
                2. Click <strong>Add &amp; Sync to Google Calendar</strong> to create a new event and verify it appears in your <a href="https://calendar.google.com" target="_blank" rel="noopener">Google Calendar</a>.<br>
                3. Click <strong>Edit +1h</strong> on the event and verify the updated time in Google Calendar.<br>
                4. Click <strong>Delete</strong> on the event and verify it is removed from Google Calendar.<br>
                5. Click <strong>Disconnect</strong> to remove stored OAuth tokens.
            </div>`
        : '';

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
            ${reviewerBannerHtml}
            ${gcalBlockHtml}
            ${quickCreateHtml}
            ${fallbackWrapperHtml}

            <!-- مواعيدك القادمة للإضافة الفورية بضغطة واحدة -->
            <div class="sp-orders-divider">
                <h2 style="margin:0 0 12px; font-size:17px;">مواعيدك القادمة / Upcoming Appointments (${appts.length})</h2>
                ${apptRowsHtml}
            </div>

            <!-- الأرقام المرتبطة لمشاركة المواعيد عبر واتساب -->
            <div class="sp-orders-divider">
                <h2 style="margin:0 0 6px; font-size:17px;">الأرقام المرتبطة لمشاركة المواعيد (${linkedContacts.length})</h2>
                <p class="muted" style="margin:0 0 12px; font-size:13.5px;">اربط أرقام أصدقائك أو زملائك لتسهيل مشاركة المواعيد معهم مباشرة من محادثة واتساب.</p>
                <form method="POST" action="${addLinkedUrl}" style="margin-bottom:14px;">
                    <div class="sp-grid-2">
                        <div>
                            <label for="lcName" style="margin-top:0;">الاسم (مثل: عبدالله)</label>
                            <input type="text" id="lcName" name="name" maxlength="80" placeholder="اسم الشخص" required>
                        </div>
                        <div>
                            <label for="lcPhone" style="margin-top:0;">رقم الجوال (واتساب)</label>
                            <input type="tel" id="lcPhone" name="phone" placeholder="05XXXXXXXX أو 9665XXXXXXXX" required>
                        </div>
                    </div>
                    <button type="submit" class="btn btn-sm" style="margin-top:10px;">+ ربط وحفظ الرقم</button>
                </form>
                ${linkedContactsRowsHtml}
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
