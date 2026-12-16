const path = require('path');

try {
    process.loadEnvFile(path.join(__dirname, '..', '.env'));
} catch {
}

const config = {
    dataDir: path.join(__dirname, '..', 'data'),
    authDir: path.join(__dirname, '..', '.wwebjs_auth'),
    geminiApiKey: (process.env.GEMINI_API_KEY || '').trim(),
    geminiModel: (process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite').trim(),
    reminderCheckMinutes: Math.max(1, parseInt(process.env.REMINDER_CHECK_MINUTES || '5', 10) || 5),
    metaCloudToken: (process.env.META_CLOUD_TOKEN || '').trim(),
    metaPhoneNumberId: (process.env.META_PHONE_NUMBER_ID || '').trim(),
    port: Math.max(1, parseInt(process.env.PORT || '3900', 10) || 3900),
    subscriptionPriceSar: (process.env.SUBSCRIPTION_PRICE_SAR || '29').trim(),
    publicWhatsapp: (process.env.PUBLIC_WHATSAPP || '').trim(),
};

module.exports = { config };