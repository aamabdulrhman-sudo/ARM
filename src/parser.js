const ADD_RE = /^(موعد|سجل|سجّل|record|add)(?![A-Za-z\u0621-\u064A])[:\s،,]*/i;
const LIST_RE = /^(موعودي|مواعيدي|قائمتي|قائمة\s+مواعيد|المواعيد|list)\s*$/i;
const DELETE_RE = /^(حذف|الغ|إلغاء|الغي|delete|cancel)\s+(\d+)\s*$/i;
const HELP_RE = /^(مساعدة|help|ايش\s+تقدر|وش\s+تسوي|ما\s+هي\s+قدراتك)\s*$/i;

function parseMessage(text) {
    const t = String(text || '').trim();
    if (!t) return { type: 'empty' };
    if (LIST_RE.test(t)) return { type: 'list' };
    const del = t.match(DELETE_RE);
    if (del) return { type: 'delete', id: parseInt(del[2], 10) };
    if (HELP_RE.test(t)) return { type: 'help' };
    const add = t.match(ADD_RE);
    if (add) {
        const raw = t.slice(add[0].length).trim();
        return { type: 'add-candidate', raw };
    }
    return { type: 'freeform', raw: t };
}

module.exports = { parseMessage };