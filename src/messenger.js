const { config } = require('./config');
const db = require('./db');

let clientRef = null;

function init(client) {
    clientRef = client;
}

function isMetaEnabled() {
    return Boolean(config.metaCloudToken && config.metaPhoneNumberId);
}

function formatOutgoingText(text) {
    const raw = String(text || '');
    if (!raw) return raw;
    let sender;
    try {
        sender = db.getSenderSettings();
    } catch {
        return raw;
    }
    if (!sender || !sender.prefixMessages) return raw;
    const name = String(sender.senderName || '').trim();
    if (!name) return raw;
    const header = `*${name}*`;
    if (raw.startsWith(header)) return raw;
    return `${header}\n${raw}`;
}

async function send(jid, text, options = {}) {
    const allowNonSubscriber = Boolean(options && options.allowNonSubscriber);
    let sendJid = String(jid || '').trim();
    const finalText = formatOutgoingText(text);

    if (!allowNonSubscriber) {
        const contact = db.getContactByJidOrPhone(sendJid);
        if (!contact) {
            console.log(`🚫 تم حجب رسالة لرقم غير مسجل في قائمة المشتركين: ${sendJid}`);
            return false;
        }
        sendJid = contact.jid;
    }

    if (isMetaEnabled()) {
        const phone = String(sendJid).split('@')[0];
        const url = `https://graph.facebook.com/v21.0/${config.metaPhoneNumberId}/messages`;
        const res = await fetch(url, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${config.metaCloudToken}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                messaging_product: 'whatsapp',
                to: phone,
                type: 'text',
                text: { body: finalText },
            }),
        });
        if (!res.ok) {
            const errText = await res.text().catch(() => '');
            throw new Error(`Meta Cloud API ${res.status}: ${errText.slice(0, 300)}`);
        }
        return true;
    }
    if (!clientRef) throw new Error('messenger غير مهيأ');
    let target = sendJid;
    if (String(sendJid).endsWith('@c.us') && typeof clientRef.getNumberId === 'function') {
        const resolved = await clientRef.getNumberId(String(sendJid)).catch(() => undefined);
        if (resolved === null) {
            throw new Error('هذا الرقم غير مسجل في واتساب');
        }
        if (resolved && resolved._serialized) {
            target = resolved._serialized;
        }
    }
    await clientRef.sendMessage(target, finalText);
    return true;
}

module.exports = { init, send, isMetaEnabled };