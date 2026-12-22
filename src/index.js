const db = require('./db');
const bot = require('./bot');
const reminders = require('./reminders');
const messenger = require('./messenger');
const broadcasts = require('./broadcasts');
const backups = require('./backups');
const web = require('./web');

process.on('unhandledRejection', (reason) => {
    console.error('Unhandled Rejection:', reason);
});
process.on('uncaughtException', (err) => {
    console.error('Uncaught Exception:', err);
});

db.init();
try { broadcasts.syncReleases(); } catch {}
backups.start();
bot.start();
reminders.start();
web.start();

if (messenger.isMetaEnabled()) {
    setTimeout(() => {
        broadcasts.processPendingReleaseBroadcasts().catch((err) => {
            console.error('تعذر إرسال إشعارات التحديثات التلقائية:', err && err.message ? err.message : err);
        });
    }, 4000);
}

console.log(messenger.isMetaEnabled()
    ? '🚀 مواعيد يعمل — الإرسال عبر Meta WhatsApp Cloud API الرسمي'
    : '🚀 مواعيد يعمل — الإرسال عبر جلسة واتساب ويب (أقل تكلفة)');