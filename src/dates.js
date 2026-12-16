const MONTHS = {
    'يناير': 0, 'فبراير': 1, 'مارس': 2, 'أبريل': 3, 'مايو': 4, 'يونيو': 5,
    'يوليو': 6, 'أغسطس': 7, 'سبتمبر': 8, 'أكتوبر': 9, 'نوفمبر': 10, 'ديسمبر': 11,
    'جانفي': 0, 'فيفري': 1, 'أفريل': 3, 'ماي': 4, 'جوان': 5,
    'جويلية': 6, 'أوت': 7, 'شتنبر': 8, 'كتوبر': 9, 'نونبر': 10, 'دسمبر': 11,
    'january': 0, 'february': 1, 'march': 2, 'april': 3, 'may': 4, 'june': 5,
    'july': 6, 'august': 7, 'september': 8, 'october': 9, 'november': 10, 'december': 11,
};

const NAME_GUARD = '(?<![A-Za-z\\u0621-\\u064A])__NAME__(?![A-Za-z\\u0621-\\u064A])';

const RELATIVE = [
    { re: /بعد\s+غد|بعد\s+الغد|day\s+after\s+tomorrow/i, days: 2 },
    { re: /غدًا|غدا|بكرة|كرة|tomorrow/i, days: 1 },
    { re: /اليوم|today/i, days: 0 },
];

function addDays(date, days) {
    const d = new Date(date);
    d.setDate(d.getDate() + days);
    return d;
}

function parseDateTime(text, now = new Date()) {
    const spans = [];
    let date = null;

    for (const r of RELATIVE) {
        const m = String(text).match(r.re);
        if (m) {
            date = addDays(now, r.days);
            spans.push(m[0]);
            break;
        }
    }

    if (!date) {
        const m = String(text).match(/\b(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\b/);
        if (m) {
            date = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
            spans.push(m[0]);
        }
    }

    if (!date) {
        const m = String(text).match(/\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})\b/);
        if (m) {
            let year = Number(m[3]);
            if (year < 100) year += 2000;
            date = new Date(year, Number(m[2]) - 1, Number(m[1]));
            spans.push(m[0]);
        }
    }

    if (!date) {
        for (const [name, idx] of Object.entries(MONTHS)) {
            const guard = NAME_GUARD.replace('__NAME__', name);
            const re1 = new RegExp(`(?<!\\d)(\\d{1,2})\\s*(?:شهر\\s+)?${guard}`, 'i');
            const re2 = new RegExp(`${guard}\\s+(\\d{1,2})(?!\\d)`, 'i');
            const m = String(text).match(re1) || String(text).match(re2);
            if (m) {
                const day = Number(m[1]);
                date = new Date(now.getFullYear(), idx, day);
                if (date.getTime() < addDays(now, -2).getTime()) {
                    date = new Date(now.getFullYear() + 1, idx, day);
                }
                spans.push(m[0]);
                break;
            }
        }
    }

    if (!date) return { eventAt: null, spans: [] };

    let hours = 9;
    let minutes = 0;
    const timeMatch =
        String(text).match(/الساعة\s*(\d{1,2})(?::(\d{2}))?\s*(ص|م|am|pm)?/i) ||
        String(text).match(/\b(\d{1,2})[:.](\d{2})\s*(ص|م|am|pm)?\b/);
    if (timeMatch) {
        hours = Number(timeMatch[1]);
        minutes = timeMatch[2] ? Number(timeMatch[2]) : 0;
        const mer = (timeMatch[3] || '').toLowerCase();
        if ((mer === 'م' || mer === 'pm') && hours < 12) hours += 12;
        if ((mer === 'ص' || mer === 'am') && hours === 12) hours = 0;
        if (hours <= 23 && minutes <= 59) {
            spans.push(timeMatch[0]);
        } else {
            hours = 9;
            minutes = 0;
        }
    }

    date.setHours(hours, minutes, 0, 0);
    return { eventAt: date, spans };
}

function cleanTitle(text, spans) {
    let t = String(text || '');
    for (const s of spans) {
        t = t.split(s).join(' ');
    }
    t = t.split(/\s+/).filter((w) => w !== 'في').join(' ')
        .replace(/[،,؛;:]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    t = t.replace(/^[-\s]+|[-\s]+$/g, '');
    return t;
}

function formatTime(d) {
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function formatDateTime(d) {
    const datePart = new Intl.DateTimeFormat('ar', {
        weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
    }).format(d);
    return `${datePart} ${formatTime(d)}`;
}

function formatHijri(d) {
    try {
        return new Intl.DateTimeFormat('ar-SA-u-ca-islamic-umalqura', {
            day: 'numeric', month: 'long', year: 'numeric',
        }).format(d);
    } catch {
        return '';
    }
}

module.exports = { parseDateTime, cleanTitle, formatTime, formatDateTime, formatHijri, addDays };