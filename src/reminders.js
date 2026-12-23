const { config } = require('./config');
const db = require('./db');
const messenger = require('./messenger');
const dates = require('./dates');

function reminderSlots(eventAt) {
    const dayBefore = new Date(eventAt);
    dayBefore.setDate(dayBefore.getDate() - 1);
    dayBefore.setHours(9, 0, 0, 0);
    const dayOf = new Date(eventAt);
    dayOf.setHours(8, 0, 0, 0);
    return [
        { stage: 0, at: dayBefore },
        { stage: 1, at: dayOf },
    ];
}

function nextReminderFor(eventAt, afterStage) {
    const now = Date.now();
    for (const slot of reminderSlots(eventAt)) {
        if (slot.stage > afterStage && slot.at.getTime() > now) return slot;
    }
    return null;
}

function reminderText(appt, stage) {
    const d = new Date(appt.event_at);
    const time = dates.formatTime(d);
    if (stage === 0) return `⏰ تذكير: موعدك غدًا ${time} — ${appt.title}`;
    return `🔔 موعدك اليوم ${time} — ${appt.title}`;
}

async function processDue() {
    const now = Date.now();
    const due = db.dueReminders(now);
    for (const appt of due) {
        if (appt.chat_jid === 'google-reviewer-demo@c.us') {
            db.updateReminder(appt.id, 2, null, 'active');
            continue;
        }
        const subStatus = db.checkSubscriptionStatus(appt.chat_jid, now);
        if (!subStatus.subscribed) {
            console.log(`🚫 تخطي تذكير الموعد ${appt.id} — الرقم غير موجود في قائمة المشتركين: ${appt.chat_jid}`);
            db.cancelAllForChat(appt.chat_jid);
            continue;
        }
        if (subStatus.expired) {
            console.log(`⏰ تخطي تذكير الموعد ${appt.id} — انتهت مدة اشتراك الرقم: ${appt.chat_jid}`);
            continue;
        }
        try {
            const sent = await messenger.send(appt.chat_jid, reminderText(appt, appt.stage));
            if (!sent) {
                db.cancelAllForChat(appt.chat_jid);
                continue;
            }
            const next = nextReminderFor(new Date(appt.event_at), appt.stage);
            db.updateReminder(appt.id, appt.stage + 1, next ? next.at.getTime() : null, 'active');
        } catch (err) {
            console.error(`فشل إرسال تذكير للموعد ${appt.id}:`, err.message);
        }
    }
    db.markPast(now);
}

function start() {
    const intervalMs = config.reminderCheckMinutes * 60 * 1000;
    setInterval(() => {
        processDue().catch((err) => console.error('حلقة التذكيرات:', err));
    }, intervalMs);
    processDue().catch(() => {});
}

module.exports = { start, processDue, reminderSlots, nextReminderFor };