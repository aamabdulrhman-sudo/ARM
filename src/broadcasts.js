const db = require('./db');
const messenger = require('./messenger');
const { RELEASES } = require('./releases');

const DEFAULT_DELAY_MS = 1800;
const RELEASE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const runningBroadcasts = new Set();

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function isProcessing() {
    return runningBroadcasts.size > 0;
}

function syncReleases() {
    const synced = [];
    for (const rel of RELEASES) {
        if (!rel || !rel.version || !rel.message) continue;
        const res = db.ensureReleaseBroadcast({
            releaseKey: rel.version,
            title: rel.title || `تحديث ${rel.version}`,
            message: rel.message,
        });
        synced.push(res);
    }
    return synced;
}

async function deliverBroadcast(broadcastId, options = {}) {
    const id = Number(broadcastId);
    if (!Number.isFinite(id)) return { ok: false, error: 'معرّف الإشعار غير صحيح' };
    if (runningBroadcasts.has(id)) {
        return { ok: true, alreadyRunning: true, sent: 0, failed: 0, total: 0 };
    }

    const broadcast = db.getBroadcastById(id);
    if (!broadcast) return { ok: false, error: 'لم يتم العثور على الإشعار' };

    const settings = db.getBroadcastSettings();
    const delayMs = options.delayMs !== undefined
        ? Math.max(0, Number(options.delayMs) || 0)
        : Math.max(0, Number(settings.delayMs) || DEFAULT_DELAY_MS);

    const recipients = db.getPendingRecipientsForBroadcast(broadcast);
    if (!recipients.length) {
        return { ok: true, sent: 0, failed: 0, total: 0 };
    }

    runningBroadcasts.add(id);
    let sent = 0;
    let failed = 0;

    try {
        for (let i = 0; i < recipients.length; i += 1) {
            const contact = recipients[i];
            try {
                const ok = await messenger.send(contact.jid, broadcast.message);
                if (ok) {
                    db.recordBroadcastDelivery(id, contact.jid, 'sent', '');
                    sent += 1;
                } else {
                    db.recordBroadcastDelivery(id, contact.jid, 'failed', 'blocked_non_subscriber');
                    failed += 1;
                }
            } catch (err) {
                const msg = err && err.message ? err.message : 'send_error';
                db.recordBroadcastDelivery(id, contact.jid, 'failed', msg);
                failed += 1;
            }
            if (delayMs > 0 && i < recipients.length - 1) {
                await sleep(delayMs);
            }
        }
        console.log(`📢 إشعار التحديث #${id} (${broadcast.title}): تم الإرسال إلى ${sent} مشترك${failed ? ` (فشل ${failed})` : ''}`);
        return { ok: true, sent, failed, total: recipients.length };
    } finally {
        runningBroadcasts.delete(id);
    }
}

async function processPendingReleaseBroadcasts(options = {}) {
    const settings = db.getBroadcastSettings();
    syncReleases();
    if (!settings.autoAnnounceUpdates && !options.force) {
        return { skipped: true, reason: 'disabled', results: [] };
    }

    const now = Date.now();
    const recent = db.listBroadcasts(20).filter((b) => (
        b.releaseKey
        && (now - b.createdAt) <= RELEASE_WINDOW_MS
    ));

    // Only auto-deliver the latest active release(s) to avoid flooding multiple historical updates
    const latest = recent.length ? [recent[0]] : [];
    const results = [];
    for (const b of latest) {
        const pending = db.getPendingRecipientsForBroadcast(db.getBroadcastById(b.id));
        if (!pending.length) continue;
        const r = await deliverBroadcast(b.id, options);
        results.push({ broadcastId: b.id, releaseKey: b.releaseKey, ...r });
    }
    return { skipped: false, results };
}

function createAndDeliverManual({ title, message, targetMode = 'active', createdBy = 'admin', delayMs }) {
    const broadcast = db.createManualBroadcast({
        title,
        message,
        targetMode: targetMode === 'all' ? 'all' : 'active',
        createdBy,
    });
    const pendingCount = db.getPendingRecipientsForBroadcast(broadcast).length;
    if (pendingCount > 0) {
        setImmediate(() => {
            deliverBroadcast(broadcast.id, { delayMs }).catch((err) => {
                console.error(`❌ تعذر إرسال التحديث #${broadcast.id}:`, err && err.message ? err.message : err);
            });
        });
    }
    return { broadcast, pendingCount };
}

module.exports = {
    syncReleases,
    deliverBroadcast,
    processPendingReleaseBroadcasts,
    createAndDeliverManual,
    isProcessing,
};
