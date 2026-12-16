const db = require('./db');
const bot = require('./bot');
const reminders = require('./reminders');
const messenger = require('./messenger');
const web = require('./web');

process.on('unhandledRejection', (reason) => {
    console.error('Unhandled Rejection:', reason);
});
process.on('uncaughtException', (err) => {
    console.error('Uncaught Exception:', err);
});

db.init();
bot.start();
reminders.start();
web.start();

console.log(messenger.isMetaEnabled()
    ? '🚀 مawaid يعمل — الإرسال عبر Meta WhatsApp Cloud API الرسمي'
    : '🚀 مawaid يعمل — الإرسال عبر جلسة واتساب ويب (أقل تكلفة)');