const path = require('path');

try {
    process.loadEnvFile(path.join(__dirname, '..', '.env'));
} catch {
}

const config = {
    dataDir: path.join(__dirname, '..', 'data'),
    authDir: path.join(__dirname, '..', '.wwebjs_auth'),
    geminiApiKey: (process.env.GEMINI_API_KEY || '').trim(),
    geminiModel: (process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite').trim() || 'gemini-3.5-flash-lite',
    reminderCheckMinutes: Math.max(1, parseInt(process.env.REMINDER_CHECK_MINUTES || '5', 10) || 5),
    metaCloudToken: (process.env.META_CLOUD_TOKEN || '').trim(),
    metaPhoneNumberId: (process.env.META_PHONE_NUMBER_ID || '').trim(),
    port: Math.max(1, parseInt(process.env.PORT || '3900', 10) || 3900),
    siteName: (process.env.SITE_NAME || 'مواعيد').trim() || 'مواعيد',
    subscriptionPriceSar: (process.env.SUBSCRIPTION_PRICE_SAR || '29').trim(),
    publicWhatsapp: (process.env.PUBLIC_WHATSAPP || '').trim(),
    publicBaseUrl: (process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, ''),
    streamPayEnabled: /^(1|true|yes)$/i.test((process.env.STREAMPAY_ENABLED || '').trim()),
    streamPayMode: (process.env.STREAMPAY_MODE || 'sandbox').trim().toLowerCase() === 'live' ? 'live' : 'sandbox',
    streamPayBaseUrl: (process.env.STREAMPAY_BASE_URL || 'https://stream-app-service.streampay.sa/api/v2').trim().replace(/\/+$/, ''),
    streamPayApiKey: (process.env.STREAMPAY_API_KEY || '').trim(),
    streamPayApiSecret: (process.env.STREAMPAY_API_SECRET || '').trim(),
    streamPayWebhookSecret: (process.env.STREAMPAY_WEBHOOK_SECRET || '').trim(),
    streamPayBranchId: (process.env.STREAMPAY_BRANCH_ID || '').trim(),
    streamPayCurrency: (process.env.STREAMPAY_CURRENCY || 'SAR').trim().toUpperCase() || 'SAR',
    googleCalClientId: (process.env.GOOGLE_CAL_CLIENT_ID || '').trim(),
    googleCalClientSecret: (process.env.GOOGLE_CAL_CLIENT_SECRET || '').trim(),
};

module.exports = { config };