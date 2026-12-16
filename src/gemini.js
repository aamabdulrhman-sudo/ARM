const { config } = require('./config');

function todayLine() {
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Riyadh' }).format(new Date());
    return `تاريخ اليوم الآن: ${today} (Asia/Riyadh). اعتمد عليه في حساب السنوات والتواريخ النسبية.`;
}

const UNDERSTAND_SYSTEM = [
    'أنت محرّك فهم لبوت مواعيد عربي. صنف رسالة المستخدم وأعد JSON فقط بهذا الشكل:',
    '{"intent":"list"|"add"|"delete"|"help"|"other","range":"today"|"tomorrow"|"this_week"|"next_week"|"this_month"|"next_month"|null,"title":"عنوان قصير للموعد أو null","date":"YYYY-MM-DDTHH:mm:ss أو null","query":"كلمة دالة من العنوان للحذف أو null"}',
    'القواعد:',
    '- list: سؤال عن المواعيد الموجودة (مثل: وش مواعيدي هذا الاسبوع؟). حدد range إن ذُكرت فترة.',
    '- add: طلب إضافة موعد (ضيف/سجل/ذكرني/ابغى موعد). استخرج title دائمًا، وdate إن ذُكر تاريخ محدد.',
    '- delete: طلب حذف موعد. استخرج query من عنوان الموعد المذكور.',
    '- help: سؤال عن قدرات البوت.',
    '- other: لا علاقة له بالمواعيد.',
    '- التاريخ المحلي Asia/Riyadh. لا تضف أي نص خارج JSON.',
].join('\n');

const MEDIA_SYSTEM = [
    'استخرج المواعيد من المرفق (صورة أو PDF). أعد JSON فقط:',
    '{"found":true,"items":[{"title":"عنوان قصير","date":"YYYY-MM-DDTHH:mm:ss"}]}',
    'وإن لم يوجد موعد واضح: {"found":false,"items":[]}',
    'التاريخ المحلي Asia/Riyadh، والوقت الافتراضي إن غاب هو 09:00.',
].join('\n');

function pendingSystem(title) {
    return [
        `يوجد موعد معلّق بانتظار تاريخ عنوانه: "${title}"`,
        'هل تحدد المستخدم تاريخًا أو فترة في رسالته؟ أعد JSON فقط:',
        '{"found":true,"date":"YYYY-MM-DDTHH:mm:ss"} أو {"found":true,"range":"this_week"|"next_week"|"this_month"|"next_month"|"today"|"tomorrow"} أو {"found":false}',
        'التاريخ المحلي Asia/Riyadh.',
    ].join('\n');
}

async function callGeminiOnce(parts, systemText) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${config.geminiModel}:generateContent`;
    const body = {
        contents: [{ parts }],
        systemInstruction: { parts: [{ text: systemText }] },
        generationConfig: { responseMimeType: 'application/json', temperature: 0 },
    };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60000);
    try {
        const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': config.geminiApiKey },
            body: JSON.stringify(body),
            signal: controller.signal,
        });
        if (!res.ok) return null;
        const data = await res.json();
        const partsOut = data && data.candidates && data.candidates[0]
            && data.candidates[0].content && data.candidates[0].content.parts;
        if (!Array.isArray(partsOut)) return null;
        const out = partsOut.map((p) => (p && typeof p.text === 'string' ? p.text : '')).join('');
        if (!out) return null;
        return JSON.parse(out);
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

async function callGemini(parts, systemText) {
    if (!config.geminiApiKey) return null;
    let result = await callGeminiOnce(parts, systemText);
    if (result === null) {
        await new Promise((r) => setTimeout(r, 2000));
        result = await callGeminiOnce(parts, systemText);
    }
    return result;
}

async function understand(text) {
    return callGemini([{ text: String(text).slice(0, 2000) }], `${UNDERSTAND_SYSTEM}\n${todayLine()}`);
}

async function extractFromMedia(base64Data, mimeType, hint) {
    const parts = [
        { inline_data: { mime_type: mimeType, data: base64Data } },
        { text: hint ? `تعليمات إضافية من المستخدم: ${String(hint).slice(0, 500)}` : 'استخرج المواعيد من هذا المرفق.' },
    ];
    const result = await callGemini(parts, `${MEDIA_SYSTEM}\n${todayLine()}`);
    if (!result || !Array.isArray(result.items)) return null;
    const items = [];
    for (const it of result.items) {
        if (!it || !it.title) continue;
        let eventAt = null;
        if (it.date) {
            const d = new Date(it.date);
            if (!isNaN(d.getTime())) eventAt = d;
        }
        items.push({ title: String(it.title).trim().slice(0, 200), eventAt });
    }
    return items.length ? items : null;
}

async function resolvePending(text, pendingTitle) {
    return callGemini([{ text: String(text).slice(0, 1000) }], `${pendingSystem(pendingTitle)}\n${todayLine()}`);
}

module.exports = { understand, extractFromMedia, resolvePending };