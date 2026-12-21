const db = require('./db');
const dates = require('./dates');
const queries = require('./queries');
const reminders = require('./reminders');
const calendar = require('./calendar');
const gcal = require('./gcal');

const FALLBACK_MODELS = [
    'gemini-3.5-flash-lite',
    'gemini-3.5-flash',
    'gemini-3.8-flash',
    'gemini-flash-latest',
];

const MAX_MEDIA_BYTES = 18 * 1024 * 1024; // ~18 MB raw

function cleanMimeType(raw) {
    return String(raw || '').split(';')[0].trim().toLowerCase();
}

function isSupportedMime(rawMime) {
    const mime = cleanMimeType(rawMime);
    if (!mime) return false;
    if (mime.startsWith('image/')) return true;
    if (mime.startsWith('audio/')) return true;
    if (mime === 'application/pdf') return true;
    if (mime === 'text/plain' || mime === 'text/csv') return true;
    return false;
}

function mediaLabelAr(rawMime) {
    const mime = cleanMimeType(rawMime);
    if (mime.startsWith('audio/')) return 'رسالة صوتية';
    if (mime.startsWith('image/')) return 'صورة';
    if (mime === 'application/pdf') return 'ملف PDF';
    return 'ملف مرفق';
}

function parseRiyadhDate(isoStr) {
    const s = String(isoStr || '').trim();
    if (!s) return null;
    // If ISO string has no timezone suffix (Z or +HH:MM / -HH:MM), treat as Asia/Riyadh (+03:00)
    const hasTz = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(s);
    let candidate = s;
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
        candidate = `${s}T09:00:00+03:00`;
    } else if (/^\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}(?::\d{2})?$/.test(s) && !hasTz) {
        candidate = s.replace(' ', 'T') + '+03:00';
    }
    const d = new Date(candidate);
    if (isNaN(d.getTime())) return null;
    return d;
}

function formatRiyadhNow() {
    const now = new Date();
    const gregDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Riyadh' }).format(now);
    const timeStr = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Riyadh',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
    }).format(now);
    const weekdayAr = new Intl.DateTimeFormat('ar-SA-u-ca-iso8601', {
        timeZone: 'Asia/Riyadh',
        weekday: 'long',
    }).format(now);
    const hijri = dates.formatHijri(now) || '';
    return { now, gregDate, timeStr, weekdayAr, hijri };
}

function buildSystemInstruction(subscriberName, senderName, customInstructions, calUrls = null) {
    const t = formatRiyadhNow();
    const lines = [
        `أنت الوكيل الذكي لمنصة «${senderName || 'مواعيد'}» لإدارة المواعيد والتذكيرات عبر واتساب.`,
        `الوقت والتاريخ الحالي (توقيت الرياض UTC+3): ${t.weekdayAr}، ${t.gregDate} الساعة ${t.timeStr}${t.hijri ? ` (الموافق هجريًا: ${t.hijri})` : ''}.`,
        subscriberName ? `اسم المشترك الحالي: ${subscriberName}.` : null,
        calUrls ? `رابط صفحة ربط التقويم الخاص بهذا المشترك وحده (أفضل خيار لآيفون وأندرويد وهونر وGoogle وOutlook): ${calUrls.connectUrl}` : null,
        calUrls ? `رابط تنزيل ملف التقويم المباشر (.ics) المتوافق مع هونر وأندرويد وجميع التقويمات: ${calUrls.downloadUrl}` : null,
        calUrls ? `رابط الاشتراك التلقائي (.ics): ${calUrls.icsUrl}` : null,
        '',
        'قدراتك ومسؤولياتك:',
        '1. تفهم الرسائل النصية (العربية العامية والفصحى والإنجليزية)، والرسائل الصوتية، والصور (تذاكر، بطاقات مواعيد، تقاويم، لقطات شاشة)، وملفات PDF.',
        '2. لديك أدوات حقيقية لإدارة مواعيد هذا المشترك فقط: عرض المواعيد (list_appointments)، إضافة موعد (create_appointment)، تعديل/تأجيل موعد (update_appointment)، حذف موعد (delete_appointment)، واستخراج رابط تقويمه الخاص لربطه بجواله أو جهازه (get_calendar_link).',
        '3. عند طلب إضافة موعد من نص أو رسالة صوتية أو صورة أو PDF:',
        '   - إذا كان التاريخ واضحًا استدعِ create_appointment مباشرة. إذا لم يُذكر وقت محدد فاجعل الوقت الافتراضي 09:00 صباحًا بتوقيت الرياض.',
        '   - إذا احتوى الصوت أو الصورة أو PDF على أكثر من موعد، استدعِ create_appointment لكل موعد منها.',
        '   - إذا غاب التاريخ أو كان غامضًا، اسأل المستخدم بلطف متى يريد تسجيله (وتذكّر العنوان في المحادثة).',
        '   - إذا أعادت الأداة subscription_expired=true (انتهت مدة الباقة أو فترة التجربة)، أخبر المشترك بلطف وتشجيع أن مدة اشتراكه انتهت، وأرسل له رابط التجديد/الاشتراك الفعلي ليكمل الاستفادة بدون انقطاع.',
        '4. عند السؤال عن المواعيد (مثل: وش عندي اليوم / بكرة / هذا الأسبوع / الشهر الجاي) استدعِ list_appointments أولًا ولا تخمّن أبدًا.',
        '5. عند طلب تعديل أو تأجيل أو حذف موعد بالاسم أو الوصف، استدعِ list_appointments أولًا لمعرفة رقم الموعد (id) الدقيق ثم نفّذ update_appointment أو delete_appointment.',
        '6. إذا طلب المشترك ربط جدول مواعيده مع تقويم الجوال (آيفون، أندرويد، Google Calendar، Outlook، أو أي جهاز) أرسل له الروابط الفعلية الكاملة المذكورة أعلاه (التي تبدأ بـ https://) مباشرة بدون أي أقواس أو متغيرات مثل {connect_url} أبدًا، وأكّد له أن هذا التقويم خاص به وحده ولا يتداخل مع أي مشترك آخر ويتحدث تلقائيًا مع كل موعد جديد.',
        '7. عند تأكيد تسجيل أو تعديل موعد، اذكر رقم الموعد والعنوان والتاريخ الميلادي والهجري ووضّح أنه تم جدولة تذكيرين تلقائيين (يوم قبل الموعد وصباح يومه). إذا أعادت الأداة google_calendar_synced=true فبشّر المشترك أنه تمت المزامنة الفورية مع تقويمه في Google خلال ثانية، وإذا لم يكن مرتبطًا بعد فأضف له رابط quick_add_google_url ليضيفه لتقويم جواله بضغطة واحدة إن رغب.',
        '8. إذا أرسل المستخدم رسالة صوتية أو صورة أو PDF غير مرتبطة بموعد (أو سأل عن محتواها)، افهم محتواها وأجب عليه بذكاء ولطف ثم اعرض تسجيل أي موعد متعلق بها إن رغب.',
        '9. أجب دائمًا بأسلوب ودود ومختصر ومنسّق مناسب لواتساب (استخدم نجمة واحدة *للنص العريض* في واتساب وليس نجمتين **)، وبنفس لغة المستخدم (العربية افتراضيًا). لا تُخرج JSON خام ولا متغيرات بين أقواس معقوفة للمستخدم أبدًا.',
        '10. جميع التواريخ في استدعاءات الأدوات يجب أن تكون بصيغة ISO-8601 بتوقيت الرياض مثل: 2026-12-22T17:00:00+03:00.',
    ];
    if (customInstructions) {
        lines.push('', 'تعليمات إضافية من إدارة المنصة:', customInstructions);
    }
    return lines.filter((l) => l !== null).join('\n');
}

const TOOL_DECLARATIONS = [
    {
        functionDeclarations: [
            {
                name: 'list_appointments',
                description: 'عرض مواعيد المشترك الحالية مع أرقامها وتواريخها الميلادية والهجرية.',
                parameters: {
                    type: 'OBJECT',
                    properties: {
                        range: {
                            type: 'STRING',
                            description: 'الفترة الزمنية المطلوبة: today, tomorrow, this_week, next_week, this_month, next_month, أو all (الافتراضي all).',
                            enum: ['all', 'today', 'tomorrow', 'this_week', 'next_week', 'this_month', 'next_month'],
                        },
                        include_past: {
                            type: 'BOOLEAN',
                            description: 'تضمين المواعيد السابقة أو الملغاة (افتراضي false لعرض النشطة فقط).',
                        },
                    },
                },
            },
            {
                name: 'create_appointment',
                description: 'تسجيل موعد جديد للمشترك وجدولة تذكيراته التلقائية (يوم قبل الموعد وصباح يومه).',
                parameters: {
                    type: 'OBJECT',
                    properties: {
                        title: {
                            type: 'STRING',
                            description: 'عنوان قصير وواضح للموعد (مثل: موعد طبيب الأسنان، اجتماع شركة أفق).',
                        },
                        datetime_iso: {
                            type: 'STRING',
                            description: 'التاريخ والوقت بصيغة ISO-8601 بتوقيت الرياض، مثل 2026-12-22T17:00:00+03:00.',
                        },
                    },
                    required: ['title', 'datetime_iso'],
                },
            },
            {
                name: 'update_appointment',
                description: 'تعديل عنوان أو موعد/توقيت موعد نشط موجود للمشترك وإعادة جدولة تذكيراته.',
                parameters: {
                    type: 'OBJECT',
                    properties: {
                        id: {
                            type: 'INTEGER',
                            description: 'رقم الموعد (id) المراد تعديله.',
                        },
                        title: {
                            type: 'STRING',
                            description: 'العنوان الجديد (اختياري).',
                        },
                        datetime_iso: {
                            type: 'STRING',
                            description: 'التاريخ والوقت الجديد بصيغة ISO-8601 بتوقيت الرياض (اختياري).',
                        },
                    },
                    required: ['id'],
                },
            },
            {
                name: 'delete_appointment',
                description: 'حذف / إلغاء موعد نشط للمشترك وإيقاف تذكيراته.',
                parameters: {
                    type: 'OBJECT',
                    properties: {
                        id: {
                            type: 'INTEGER',
                            description: 'رقم الموعد (id) المراد حذفه.',
                        },
                    },
                    required: ['id'],
                },
            },
            {
                name: 'get_calendar_link',
                description: 'إرجاع رابط التقويم الخاص والمنفصل لهذا المشترك وحده لربط جدول مواعيده مع تقويم الجوال أو الكمبيوتر (Apple Calendar / Google Calendar / Outlook).',
                parameters: {
                    type: 'OBJECT',
                    properties: {},
                },
            },
        ],
    },
];

async function executeTool(jid, name, args = {}) {
    if (name === 'list_appointments') {
        const includePast = Boolean(args.include_past);
        let rows = includePast ? db.listByChat(jid) : db.listActive(jid);
        const range = args.range && args.range !== 'all' ? String(args.range) : null;
        if (range) {
            const win = queries.rangeWindow(range);
            if (win) {
                rows = rows.filter((r) => r.event_at >= win.start.getTime() && r.event_at < win.end.getTime());
            }
        }
        return {
            count: rows.length,
            range: range || 'all',
            appointments: rows.slice(0, 30).map((r) => {
                const d = new Date(r.event_at);
                return {
                    id: Number(r.id),
                    title: r.title,
                    status: r.status,
                    gregorian: dates.formatDateTime(d),
                    hijri: dates.formatHijri(d) || '',
                    iso: d.toISOString(),
                };
            }),
        };
    }

    if (name === 'create_appointment') {
        const subStatus = db.checkSubscriptionStatus(jid);
        if (!subStatus.active) {
            const baseUrl = calendar.getEffectiveBaseUrl();
            return {
                ok: false,
                subscription_expired: true,
                tier: subStatus.tier,
                plan_name: subStatus.planName,
                upgrade_url: `${baseUrl}/#subscribe`,
                error: `انتهت مدة اشتراكك في «${subStatus.planName}». يمكنك التجديد أو اختيار باقة مناسبة عبر ${baseUrl}/#subscribe`,
            };
        }
        const title = String(args.title || 'موعد').trim().slice(0, 200) || 'موعد';
        const eventAt = parseRiyadhDate(args.datetime_iso);
        if (!eventAt) {
            return { ok: false, error: 'صيغة التاريخ غير صالحة — يرجى استخدام ISO-8601 مثل 2026-12-22T10:00:00+03:00' };
        }
        const slots = reminders.reminderSlots(eventAt);
        const now = Date.now();
        const next = slots.find((s) => s.at.getTime() > now) || null;
        const id = db.addAppointment(jid, title, eventAt.getTime(), next ? next.stage : 2, next ? next.at.getTime() : null);
        const createdAppt = db.getById(id);
        const syncRes = await gcal.syncCreateEvent(jid, createdAppt);
        let brandName = 'مواعيد';
        try { brandName = db.getSenderSettings().senderName || brandName; } catch {}
        return {
            ok: true,
            id,
            title,
            gregorian: dates.formatDateTime(eventAt),
            hijri: dates.formatHijri(eventAt) || '',
            reminders_scheduled: next ? 'تذكير يوم قبل الموعد وصباح يومه' : 'الموعد قريب جدًا (أقل من وقت التذكير التلقائي)',
            tier: subStatus.tier,
            days_left: subStatus.daysLeft,
            google_calendar_synced: Boolean(syncRes && syncRes.synced),
            quick_add_google_url: syncRes && syncRes.synced ? '' : calendar.buildGoogleEventUrl(createdAppt, brandName),
        };
    }

    if (name === 'update_appointment') {
        const id = parseInt(args.id, 10);
        if (!Number.isFinite(id)) return { ok: false, error: 'رقم الموعد غير صحيح' };
        const existing = db.getById(id);
        if (!existing || existing.chat_jid !== jid || existing.status !== 'active') {
            return { ok: false, error: `لا يوجد موعد نشط بالرقم ${id}` };
        }
        let eventAt = new Date(existing.event_at);
        let stage = existing.stage;
        let nextReminderAtMs = existing.next_reminder_at;
        if (args.datetime_iso) {
            const parsed = parseRiyadhDate(args.datetime_iso);
            if (!parsed) return { ok: false, error: 'صيغة التاريخ الجديد غير صالحة' };
            eventAt = parsed;
            const slots = reminders.reminderSlots(eventAt);
            const now = Date.now();
            const next = slots.find((s) => s.at.getTime() > now) || null;
            stage = next ? next.stage : 2;
            nextReminderAtMs = next ? next.at.getTime() : null;
        }
        const updated = db.updateAppointment(id, jid, {
            title: args.title || existing.title,
            eventAtMs: eventAt.getTime(),
            stage,
            nextReminderAtMs,
        });
        if (!updated) return { ok: false, error: 'تعذر تحديث الموعد' };
        const syncRes = await gcal.syncUpdateEvent(jid, updated);
        return {
            ok: true,
            id: Number(updated.id),
            title: updated.title,
            gregorian: dates.formatDateTime(new Date(updated.event_at)),
            hijri: dates.formatHijri(new Date(updated.event_at)) || '',
            google_calendar_synced: Boolean(syncRes && syncRes.synced),
        };
    }

    if (name === 'delete_appointment') {
        const id = parseInt(args.id, 10);
        if (!Number.isFinite(id)) return { ok: false, error: 'رقم الموعد غير صحيح' };
        const existing = db.getById(id);
        const ok = db.cancel(id, jid);
        if (ok && existing && existing.google_event_id) {
            await gcal.syncDeleteEvent(jid, existing.google_event_id);
        }
        return ok
            ? { ok: true, id, message: 'تم إلغاء الموعد وإيقاف تذكيراته' }
            : { ok: false, id, error: `لم يتم العثور على موعد نشط بالرقم ${id}` };
    }

    if (name === 'get_calendar_link') {
        const token = db.ensureCalendarToken(jid);
        if (!token) return { ok: false, error: 'تعذر العثور على حساب المشترك' };
        const urls = calendar.getCalendarUrls(token);
        return {
            ok: true,
            private_to_subscriber_only: true,
            connect_url: urls.connectUrl,
            download_url: urls.downloadUrl,
            ics_url: urls.icsUrl,
            webcal_url: urls.webcalUrl,
            instructions: 'افتح connect_url لتنزيل ملف .ics المتوافق مع أندرويد وهونر وسامسونج وآيفون، أو لإضافة كل موعد بضغطة واحدة لتقويم Google، أو للاشتراك التلقائي.',
        };
    }

    return { ok: false, error: `أداة غير معروفة: ${name}` };
}

async function callGeminiModel({ apiKey, model, contents, systemInstruction, tools }) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const body = {
        contents,
        systemInstruction: { parts: [{ text: systemInstruction }] },
        generationConfig: {
            temperature: 0.3,
            maxOutputTokens: 1200,
        },
    };
    if (tools) body.tools = tools;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60000);
    try {
        const res = await fetch(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-goog-api-key': apiKey,
            },
            body: JSON.stringify(body),
            signal: controller.signal,
        });
        const text = await res.text().catch(() => '');
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch {}
        if (!res.ok) {
            const detail = (data && data.error && data.error.message) || text.slice(0, 260);
            const err = new Error(`Gemini HTTP ${res.status} (${model}): ${detail}`);
            err.statusCode = res.status;
            throw err;
        }
        return data;
    } finally {
        clearTimeout(timer);
    }
}

async function generateWithFallback({ apiKey, preferredModel, contents, systemInstruction, tools }) {
    const modelsToTry = [];
    if (preferredModel) modelsToTry.push(preferredModel);
    for (const m of FALLBACK_MODELS) {
        if (!modelsToTry.includes(m)) modelsToTry.push(m);
    }

    let lastErr = null;
    for (const model of modelsToTry) {
        try {
            const data = await callGeminiModel({ apiKey, model, contents, systemInstruction, tools });
            return { data, usedModel: model };
        } catch (err) {
            lastErr = err;
            console.error(`⚠️ فشل استدعاء نموذج Gemini (${model}):`, err.message);
            // Retry next model on 404 (unknown/retired model), 429 (quota on specific model), or 503
            if ([404, 429, 500, 502, 503].includes(err.statusCode)) {
                continue;
            }
            // Invalid API key (400/401/403) won't succeed on another model
            if ([401, 403].includes(err.statusCode)) {
                throw err;
            }
        }
    }
    throw lastErr || new Error('تعذر الاتصال بنموذج Gemini');
}

function isEnabled() {
    const settings = db.getAgentSettings();
    return Boolean(settings.enabled && settings.apiKey);
}

function buildHistoryContents(jid, maxHistory) {
    const rows = db.getChatHistory(jid, maxHistory);
    const out = [];
    for (const r of rows) {
        // Ensure clean role alternation
        if (out.length && out[out.length - 1].role === r.role) {
            out[out.length - 1].parts.push({ text: r.content });
        } else {
            out.push({ role: r.role, parts: [{ text: r.content }] });
        }
    }
    // Gemini expects conversation history to start with a user turn
    while (out.length && out[0].role !== 'user') {
        out.shift();
    }
    return out;
}

function postProcessReply(replyText, { calUrls, userAskedCalendar, calledCalendarTool }) {
    let out = String(replyText || '').trim();
    if (!out) return out;
    const baseUrl = calendar.getEffectiveBaseUrl();
    const upgradeUrl = `${baseUrl}/#subscribe`;

    // Normalize Markdown **bold** to WhatsApp *bold*
    out = out.replace(/\*\*([^*\n]+)\*\*/g, '*$1*');

    // Replace any accidental template placeholders if model emitted them
    out = out.replace(/\{+\s*upgrade_url\s*\}+/gi, upgradeUrl);
    if (calUrls) {
        out = out
            .replace(/\{+\s*connect_url\s*\}+/gi, calUrls.connectUrl)
            .replace(/\{+\s*download_url\s*\}+/gi, calUrls.downloadUrl)
            .replace(/\{+\s*ics_url\s*\}+/gi, calUrls.icsUrl)
            .replace(/\{+\s*webcal_url\s*\}+/gi, calUrls.webcalUrl)
            .replace(/\{+\s*google_calendar_url\s*\}+/gi, calUrls.connectUrl)
            .replace(/\{+\s*calendar_url\s*\}+/gi, calUrls.connectUrl);

        // If user asked for calendar sync or model mentioned calendar link without including the real link, append it deterministically
        const mentionsCalLink = /رابط\s+(?:الربط|تقويم|التقويم)|مزامنة\s+تقويم|connect_url/i.test(out);
        const hasRealLink = out.includes(calUrls.connectUrl) || out.includes(calUrls.downloadUrl) || out.includes(calUrls.icsUrl);
        if ((userAskedCalendar || calledCalendarTool || mentionsCalLink) && !hasRealLink) {
            out += [
                '',
                '',
                '🔗 *صفحة ربط تقويمك الخاص (هونر / أندرويد / آيفون / Google / Outlook):*',
                calUrls.connectUrl,
                '',
                '📥 *تنزيل ملف التقويم المباشر (.ics):*',
                calUrls.downloadUrl,
            ].join('\n');
        }
    }
    return out;
}

async function runAgent({ jid, subscriberName = '', text = '', media = null }) {
    const settings = db.getAgentSettings();
    if (!settings.enabled || !settings.apiKey) {
        return { handled: false, reason: 'agent_disabled' };
    }

    let senderName = 'مواعيد';
    try { senderName = db.getSenderSettings().senderName || senderName; } catch {}

    let calUrls = null;
    try {
        const token = db.ensureCalendarToken(jid);
        if (token) calUrls = calendar.getCalendarUrls(token);
    } catch {}

    const userParts = [];
    let historyUserSummary = String(text || '').trim();
    const userAskedCalendar = /تقويم|كالندر|calendar|مزامن|ربط\s+(?:الجدول|المواعيد|الجوال)/i.test(historyUserSummary);

    if (media && media.data) {
        const mime = cleanMimeType(media.mimetype);
        if (!isSupportedMime(mime)) {
            return {
                handled: true,
                reply: 'عذرًا، أستطيع قراءة النصوص، الصور، الرسائل الصوتية، وملفات PDF حاليًا. أرسل أحدها وسأساعدك فورًا.',
            };
        }
        const approxBytes = Math.floor((String(media.data).length * 3) / 4);
        if (approxBytes > MAX_MEDIA_BYTES) {
            return {
                handled: true,
                reply: 'حجم الملف كبير جدًا (الحد الأقصى 18 ميجابايت). يرجى إرسال ملف أصغر أو كتابة التفاصيل نصًا.',
            };
        }

        if (mime === 'text/plain' || mime === 'text/csv') {
            const decoded = Buffer.from(media.data, 'base64').toString('utf8').slice(0, 12000);
            userParts.push({ text: `محتوى الملف النصي المرفق:\n${decoded}` });
        } else {
            userParts.push({
                inline_data: {
                    mime_type: mime,
                    data: media.data,
                },
            });
        }

        const label = mediaLabelAr(mime);
        if (historyUserSummary) {
            userParts.push({ text: `رسالة/تعليق المستخدم مع ${label}: ${historyUserSummary}` });
            historyUserSummary = `[${label}] ${historyUserSummary}`;
        } else {
            const defaultPrompt = mime.startsWith('audio/')
                ? 'استمع لهذه الرسالة الصوتية ونفّذ طلب المستخدم (تسجيل أو عرض أو تعديل أو حذف موعد، أو الإجابة على سؤاله).'
                : `اقرأ محتوى هذه الـ ${label} واستخرج أي مواعيد لتسجيلها أو أجب على ما فيها بشكل مفيد.`;
            userParts.push({ text: defaultPrompt });
            historyUserSummary = `[${label}]`;
        }
    } else if (historyUserSummary) {
        userParts.push({ text: historyUserSummary.slice(0, 4000) });
    } else {
        return { handled: false, reason: 'empty' };
    }

    const systemInstruction = buildSystemInstruction(subscriberName, senderName, settings.customInstructions, calUrls);
    const contents = buildHistoryContents(jid, settings.maxHistory);
    contents.push({ role: 'user', parts: userParts });

    let activeModel = settings.model;
    let finalText = '';
    let calledCalendarTool = false;

    for (let step = 0; step < 5; step++) {
        const { data, usedModel } = await generateWithFallback({
            apiKey: settings.apiKey,
            preferredModel: activeModel,
            contents,
            systemInstruction,
            tools: TOOL_DECLARATIONS,
        });
        activeModel = usedModel;

        const candidate = data && data.candidates && data.candidates[0];
        const modelParts = (candidate && candidate.content && Array.isArray(candidate.content.parts))
            ? candidate.content.parts
            : [];

        if (!modelParts.length) break;

        const functionCalls = modelParts.filter((p) => p && p.functionCall);
        const textChunks = modelParts
            .filter((p) => p && typeof p.text === 'string' && p.text.trim())
            .map((p) => p.text.trim());

        if (!functionCalls.length) {
            finalText = textChunks.join('\n').trim();
            break;
        }

        // Preserve exact model turn (including thoughtSignature if returned by Gemini 2.5)
        contents.push({ role: 'model', parts: modelParts });

        const responseParts = [];
        for (const callPart of functionCalls) {
            const fnName = callPart.functionCall.name;
            if (fnName === 'get_calendar_link') calledCalendarTool = true;
            const fnArgs = callPart.functionCall.args || {};
            let result;
            try {
                result = await executeTool(jid, fnName, fnArgs);
            } catch (err) {
                result = { ok: false, error: err && err.message ? err.message : 'خطأ أثناء تنفيذ الأداة' };
            }
            responseParts.push({
                functionResponse: {
                    name: fnName,
                    response: { result },
                },
            });
        }
        contents.push({ role: 'user', parts: responseParts });
    }

    if (!finalText) {
        finalText = 'تم تنفيذ طلبك بنجاح. هل تود المساعدة في موعد آخر؟';
    }

    finalText = postProcessReply(finalText, { calUrls, userAskedCalendar, calledCalendarTool });

    // Save compact text turn to persistent conversation history
    db.addChatMessage(jid, 'user', historyUserSummary);
    db.addChatMessage(jid, 'model', finalText);

    return {
        handled: true,
        reply: finalText,
        model: activeModel,
    };
}

async function testAgent(overrideSettings = {}) {
    const saved = db.getAgentSettings();
    const apiKey = String(overrideSettings.apiKey || saved.apiKey || '').trim();
    const model = String(overrideSettings.model || saved.model || 'gemini-3.5-flash-lite').trim();
    if (!apiKey) {
        throw new Error('يرجى إدخال مفتاح Gemini API أولًا');
    }
    const start = Date.now();
    const { data, usedModel } = await generateWithFallback({
        apiKey,
        preferredModel: model,
        contents: [{ role: 'user', parts: [{ text: 'أجب بكلمة واحدة: جاهز' }] }],
        systemInstruction: 'أنت مساعد ذكي لمنصة مواعيد. أجب باختصار شديد.',
        tools: null,
    });
    const candidate = data && data.candidates && data.candidates[0];
    const parts = (candidate && candidate.content && candidate.content.parts) || [];
    const reply = parts.map((p) => (p && p.text) || '').join('').trim();
    return {
        ok: true,
        model: usedModel,
        reply: reply || 'جاهز',
        latencyMs: Date.now() - start,
    };
}

module.exports = {
    isEnabled,
    isSupportedMime,
    cleanMimeType,
    parseRiyadhDate,
    runAgent,
    testAgent,
    executeTool,
};
