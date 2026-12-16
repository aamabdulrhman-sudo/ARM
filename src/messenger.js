const { config } = require('./config');

let clientRef = null;

function init(client) {
    clientRef = client;
}

function isMetaEnabled() {
    return Boolean(config.metaCloudToken && config.metaPhoneNumberId);
}

async function send(jid, text) {
    if (isMetaEnabled()) {
        const phone = String(jid).split('@')[0];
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
                text: { body: text },
            }),
        });
        if (!res.ok) {
            const errText = await res.text().catch(() => '');
            throw new Error(`Meta Cloud API ${res.status}: ${errText.slice(0, 300)}`);
        }
        return;
    }
    if (!clientRef) throw new Error('messenger غير مهيأ');
    let target = jid;
    if (String(jid).endsWith('@c.us') && typeof clientRef.getNumberId === 'function') {
        const resolved = await clientRef.getNumberId(String(jid)).catch(() => undefined);
        if (resolved === null) {
            throw new Error('هذا الرقم غير مسجل في واتساب');
        }
        if (resolved && resolved._serialized) {
            target = resolved._serialized;
        }
    }
    await clientRef.sendMessage(target, text);
}

module.exports = { init, send, isMetaEnabled };