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
    await clientRef.sendMessage(jid, text);
}

module.exports = { init, send, isMetaEnabled };