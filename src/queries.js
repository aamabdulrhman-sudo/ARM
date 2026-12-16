function startOfDay(d) {
    const x = new Date(d);
    x.setHours(0, 0, 0, 0);
    return x;
}

function addDays(d, days) {
    const x = new Date(d);
    x.setDate(x.getDate() + days);
    return x;
}

function atTime(d, hours) {
    const x = new Date(d);
    x.setHours(hours, 0, 0, 0);
    return x;
}

function weekBounds(d) {
    const day = d.getDay();
    const start = startOfDay(d);
    start.setDate(start.getDate() - day);
    const end = new Date(start);
    end.setDate(end.getDate() + 7);
    return { start, end };
}

function rangeWindow(range, now = new Date()) {
    const today = startOfDay(now);
    switch (range) {
        case 'today':
            return { start: today, end: addDays(today, 1) };
        case 'tomorrow': {
            const t = addDays(today, 1);
            return { start: t, end: addDays(t, 1) };
        }
        case 'this_week': {
            const w = weekBounds(now);
            return { start: w.start < today ? today : w.start, end: w.end };
        }
        case 'next_week': {
            const w = weekBounds(now);
            const s = addDays(w.start, 7);
            return { start: s, end: addDays(s, 7) };
        }
        case 'this_month': {
            const s = new Date(now.getFullYear(), now.getMonth(), 1);
            const e = new Date(now.getFullYear(), now.getMonth() + 1, 1);
            return { start: s < today ? today : s, end: e };
        }
        case 'next_month': {
            const s = new Date(now.getFullYear(), now.getMonth() + 1, 1);
            const e = new Date(now.getFullYear(), now.getMonth() + 2, 1);
            return { start: s, end: e };
        }
        default:
            return null;
    }
}

function defaultDateForRange(range, now = new Date()) {
    const today = startOfDay(now);
    switch (range) {
        case 'today': {
            const morning = atTime(today, 9);
            if (morning > now) return morning;
            const evening = atTime(today, 18);
            if (evening > now) return evening;
            return atTime(addDays(today, 1), 9);
        }
        case 'tomorrow':
            return atTime(addDays(today, 1), 9);
        case 'this_week': {
            const w = weekBounds(now);
            for (let i = 1; i <= 7; i++) {
                const d = addDays(today, i);
                if (d < w.end) {
                    const t = atTime(d, 9);
                    if (t > now) return t;
                }
            }
            return atTime(addDays(w.start, 7), 9);
        }
        case 'next_week': {
            const w = weekBounds(now);
            return atTime(addDays(w.start, 7), 9);
        }
        case 'this_month':
            return atTime(addDays(today, 1), 9);
        case 'next_month':
            return atTime(new Date(now.getFullYear(), now.getMonth() + 1, 1), 9);
        default:
            return null;
    }
}

function localRangeGuess(text) {
    const t = String(text || '');
    if (/الاسبوع القادم|الأسبوع القادم|الاسبوع الجاي|الأسبوع الجاي|الاسبوع المستقبل|الأسبوع المستقبل/.test(t)) return 'next_week';
    if (/هذا الاسبوع|هذا الأسبوع|الاسبوع هذا|الأسبوع هذا|خلال الاسبوع|خلال الأسبوع/.test(t)) return 'this_week';
    if (/الشهر القادم|الشهر الجاي/.test(t)) return 'next_month';
    if (/هذا الشهر|الشهر هذا/.test(t)) return 'this_month';
    return null;
}

const RANGE_LABELS = {
    today: 'اليوم',
    tomorrow: 'غدًا',
    this_week: 'هذا الأسبوع',
    next_week: 'الأسبوع القادم',
    this_month: 'هذا الشهر',
    next_month: 'الشهر القادم',
};

function titleMatches(title, query) {
    const q = String(query || '').toLowerCase().trim();
    if (!q) return false;
    return String(title || '').toLowerCase().includes(q);
}

module.exports = {
    startOfDay, addDays, atTime, weekBounds,
    rangeWindow, defaultDateForRange, localRangeGuess,
    RANGE_LABELS, titleMatches,
};