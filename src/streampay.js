const crypto = require('crypto');
const db = require('./db');

const DEFAULT_BASE_URL = 'https://stream-app-service.streampay.sa/api/v2';
const productCache = new Map();

function buildAuthToken(settings) {
    const apiKey = String((settings && settings.apiKey) || '').trim();
    const apiSecret = String((settings && settings.apiSecret) || '').trim();
    if (!apiKey) return '';
    if (!apiSecret) {
        // Support pasting a pre-encoded Base64 token into apiKey if apiSecret is empty
        return apiKey;
    }
    return Buffer.from(`${apiKey}:${apiSecret}`, 'utf8').toString('base64');
}

function isConfigured(settings = null) {
    const s = settings || db.getStreamPaySettings();
    return Boolean(s && s.enabled && buildAuthToken(s));
}

function getHeaders(settings) {
    const token = buildAuthToken(settings);
    if (!token) {
        throw new Error('مفاتيح StreamPay API غير مضبوطة — يرجى إضافتها من لوحة المشرف');
    }
    const headers = {
        'x-api-key': token,
        Accept: 'application/json',
        'Content-Type': 'application/json',
    };
    if (settings.branchId) {
        headers['x-branch-id'] = String(settings.branchId).trim();
    }
    return headers;
}

async function apiRequest(settings, method, endpointPath, body = null) {
    const baseUrl = String((settings && settings.baseUrl) || DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
    const url = `${baseUrl}${endpointPath.startsWith('/') ? endpointPath : '/' + endpointPath}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
        const opts = {
            method,
            headers: getHeaders(settings),
            signal: controller.signal,
        };
        if (body !== null && method !== 'GET' && method !== 'HEAD') {
            opts.body = JSON.stringify(body);
        }
        const res = await fetch(url, opts);
        const text = await res.text().catch(() => '');
        let data = null;
        try {
            data = text ? JSON.parse(text) : null;
        } catch {
            data = { raw: text };
        }
        if (!res.ok) {
            const detail = (data && (data.message || data.detail || data.error))
                || (typeof text === 'string' ? text.slice(0, 260) : '');
            const err = new Error(`StreamPay API ${res.status}${detail ? ': ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : ''}`);
            err.statusCode = res.status;
            err.responseData = data;
            throw err;
        }
        return data;
    } finally {
        clearTimeout(timer);
    }
}

async function testConnection(settings = null) {
    const s = settings || db.getStreamPaySettings();
    const data = await apiRequest(s, 'GET', '/products?limit=1');
    return { ok: true, mode: s.mode, baseUrl: s.baseUrl, sampleCount: Array.isArray(data && data.data) ? data.data.length : 0 };
}

async function ensureConsumer(settings, { name, phone }) {
    const e164 = `+${String(phone || '').replace(/^\+/, '')}`;
    try {
        const created = await apiRequest(settings, 'POST', '/consumers', {
            name: String(name || 'Subscriber').trim().slice(0, 120),
            phone_number: e164,
            communication_methods: ['WHATSAPP'],
            preferred_language: 'AR',
        });
        const id = created && (created.id || (created.data && created.data.id));
        if (id) return String(id);
    } catch (err) {
        // Consumer might already exist; attempt lookup by phone before falling back gracefully
        try {
            const list = await apiRequest(settings, 'GET', `/consumers?search=${encodeURIComponent(e164)}&limit=5`);
            const items = Array.isArray(list) ? list : (Array.isArray(list && list.data) ? list.data : []);
            const match = items.find((c) => c && String(c.phone_number || '').replace(/\D/g, '') === String(phone || '').replace(/\D/g, ''));
            if (match && match.id) return String(match.id);
        } catch {
        }
    }
    return '';
}

async function ensureProduct(settings, { name, description, amount, currency, billingType, vatExempt, promoCode }) {
    // Use fixed StreamPay productId only if configured AND no promo code altered the price
    if (settings.productId && !promoCode) {
        return String(settings.productId).trim();
    }

    const numericAmount = Number(amount);
    const key = [
        settings.mode,
        settings.baseUrl,
        settings.branchId || '',
        billingType,
        vatExempt ? '1' : '0',
        currency,
        numericAmount.toFixed(2),
        name,
    ].join('|');

    const cached = productCache.get(key);
    if (cached) return cached;

    const payload = {
        name: String(name || 'اشتراك مواعيد').trim().slice(0, 120),
        description: String(description || 'اشتراك خدمة تذكيرات مواعيد عبر واتساب').trim().slice(0, 250),
        type: billingType === 'RECURRING' ? 'RECURRING' : 'ONE_OFF',
        prices: [
            {
                currency: String(currency || 'SAR').toUpperCase(),
                amount: numericAmount,
                is_price_exempt_from_vat: Boolean(vatExempt),
            },
        ],
    };
    if (payload.type === 'RECURRING') {
        payload.recurring_interval = 'MONTH';
        payload.recurring_interval_count = 1;
    }

    const created = await apiRequest(settings, 'POST', '/products', payload);
    const id = created && (created.id || (created.data && created.data.id));
    if (!id) {
        throw new Error('لم يُعد StreamPay معرّف المنتج بعد الإنشاء');
    }
    productCache.set(key, String(id));
    return String(id);
}

async function createCheckoutLink(settings, {
    orderId,
    name,
    phone,
    planTitle,
    amount,
    currency,
    promoCode,
    successUrl,
    failureUrl,
}) {
    const s = settings || db.getStreamPaySettings();
    const cur = String(currency || s.currency || 'SAR').toUpperCase();
    const billingType = s.billingType === 'RECURRING' ? 'RECURRING' : 'ONE_OFF';

    const productId = await ensureProduct(s, {
        name: `${planTitle || 'اشتراك مواعيد'} (${amount} ${cur})`,
        description: `اشتراك خدمة تذكيرات المواعيد عبر واتساب${promoCode ? ` — كود ${promoCode}` : ''}`,
        amount,
        currency: cur,
        billingType,
        vatExempt: s.vatExempt,
        promoCode,
    });

    const consumerId = await ensureConsumer(s, { name, phone });

    const payload = {
        name: `اشتراك مواعيد — ${name}`.slice(0, 120),
        description: `${planTitle || 'اشتراك مواعيد'} (+${phone})`.slice(0, 250),
        items: [
            {
                product_id: productId,
                quantity: 1,
            },
        ],
        currency: cur,
        max_number_of_payments: 1,
        success_redirect_url: successUrl,
        failure_redirect_url: failureUrl,
        custom_metadata: {
            mawaid_order_id: String(orderId),
            phone: String(phone),
            name: String(name),
            promo_code: String(promoCode || ''),
        },
    };
    if (consumerId) {
        payload.organization_consumer_id = consumerId;
    }

    const res = await apiRequest(s, 'POST', '/payment_links', payload);
    const linkData = (res && res.data && typeof res.data === 'object' && !Array.isArray(res.data)) ? res.data : res;
    const paymentLinkId = String((linkData && linkData.id) || '');
    const paymentUrl = String((linkData && (linkData.url || linkData.payment_url || linkData.link)) || '');

    if (!paymentLinkId || !paymentUrl) {
        throw new Error('لم يُعد StreamPay رابط الدفع بنجاح');
    }

    return {
        consumerId,
        productId,
        paymentLinkId,
        paymentUrl,
    };
}

function isSuccessStatus(status) {
    const s = String(status || '').trim().toUpperCase();
    return ['SUCCEEDED', 'SETTLED', 'PAID', 'COMPLETED', 'ACTIVE'].includes(s);
}

async function verifyPayment(settings, { order, invoiceId = '', paymentId = '' }) {
    const s = settings || db.getStreamPaySettings();
    let streamInvoiceId = String(invoiceId || (order && order.stream_invoice_id) || '').trim();
    let streamPaymentId = String(paymentId || (order && order.stream_payment_id) || '').trim();

    if (streamInvoiceId) {
        try {
            const inv = await apiRequest(s, 'GET', `/invoices/${encodeURIComponent(streamInvoiceId)}`);
            const obj = (inv && inv.data && typeof inv.data === 'object') ? inv.data : inv;
            const status = String((obj && obj.status) || '').toUpperCase();
            const linkMatches = !order.stream_payment_link_id
                || !obj.payment_link_id
                || String(obj.payment_link_id) === String(order.stream_payment_link_id);
            if (linkMatches && ['COMPLETED', 'PAID', 'SUCCEEDED'].includes(status)) {
                return {
                    paid: true,
                    status,
                    streamInvoiceId: String(obj.id || streamInvoiceId),
                    streamPaymentId,
                };
            }
        } catch {
        }
    }

    if (streamPaymentId) {
        try {
            const pay = await apiRequest(s, 'GET', `/payments/${encodeURIComponent(streamPaymentId)}`);
            const obj = (pay && pay.data && typeof pay.data === 'object') ? pay.data : pay;
            const status = String((obj && obj.status) || '').toUpperCase();
            if (['SUCCEEDED', 'SETTLED', 'PAID', 'COMPLETED'].includes(status)) {
                return {
                    paid: true,
                    status,
                    streamInvoiceId: String((obj && obj.invoice_id) || streamInvoiceId),
                    streamPaymentId: String((obj && obj.id) || streamPaymentId),
                };
            }
        } catch {
        }
    }

    if (order && order.stream_payment_link_id) {
        const pl = await apiRequest(s, 'GET', `/payment_links/${encodeURIComponent(order.stream_payment_link_id)}`);
        const obj = (pl && pl.data && typeof pl.data === 'object') ? pl.data : pl;
        const status = String((obj && obj.status) || '').toUpperCase();
        const numPayments = Number((obj && (obj.number_of_payments ?? obj.payments_count)) || 0);
        const paymentsArr = Array.isArray(obj && obj.payments) ? obj.payments : [];
        const succeededPayment = paymentsArr.find((p) => p && ['SUCCEEDED', 'SETTLED', 'PAID', 'COMPLETED'].includes(String(p.status || '').toUpperCase()));

        if (status === 'COMPLETED' || numPayments >= 1 || succeededPayment) {
            return {
                paid: true,
                status: succeededPayment ? String(succeededPayment.status).toUpperCase() : status,
                streamInvoiceId: String((succeededPayment && succeededPayment.invoice_id) || streamInvoiceId),
                streamPaymentId: String((succeededPayment && succeededPayment.id) || streamPaymentId),
            };
        }
        return {
            paid: false,
            status: status || 'PENDING',
            streamInvoiceId,
            streamPaymentId,
        };
    }

    return { paid: false, status: 'PENDING', streamInvoiceId, streamPaymentId };
}

function verifyWebhookSignature(secret, rawBody, signatureHeader) {
    const cleanSecret = String(secret || '').trim();
    const header = String(signatureHeader || '').trim();
    if (!cleanSecret || !header) return false;

    const parts = {};
    for (const segment of header.split(',')) {
        const idx = segment.indexOf('=');
        if (idx > -1) {
            const k = segment.slice(0, idx).trim();
            const v = segment.slice(idx + 1).trim();
            if (k) parts[k] = v;
        }
    }
    const timestamp = parts.t;
    const signature = parts.v1;
    if (!timestamp || !signature) return false;

    const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody || '');
    const message = `${timestamp}.${bodyStr}`;
    const computed = crypto.createHmac('sha256', cleanSecret).update(message, 'utf8').digest('hex');

    const a = Buffer.from(computed, 'utf8');
    const b = Buffer.from(signature.toLowerCase(), 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function extractWebhookDetails(payload) {
    const p = payload && typeof payload === 'object' ? payload : {};
    const data = (p.data && typeof p.data === 'object') ? p.data : {};
    const meta = (data.custom_metadata && typeof data.custom_metadata === 'object' && data.custom_metadata)
        || (p.custom_metadata && typeof p.custom_metadata === 'object' && p.custom_metadata)
        || (data.payment_link && data.payment_link.custom_metadata)
        || (data.invoice && data.invoice.custom_metadata)
        || {};

    const eventType = String(p.event_type || p.type || '').trim().toUpperCase();
    const status = String(p.status || data.status || '').trim().toUpperCase();
    const entityType = String(p.entity_type || '').trim().toUpperCase();
    const entityId = String(p.entity_id || data.id || '').trim();

    const orderId = String(meta.mawaid_order_id || '').trim();
    const paymentLinkId = String(
        data.payment_link_id
        || (data.payment_link && data.payment_link.id)
        || (entityType === 'PAYMENT_LINK' ? entityId : '')
        || '',
    ).trim();
    const invoiceId = String(
        data.invoice_id
        || (data.invoice && data.invoice.id)
        || (entityType === 'INVOICE' ? entityId : '')
        || '',
    ).trim();
    const paymentId = String(
        data.payment_id
        || (entityType === 'PAYMENT' ? entityId : '')
        || '',
    ).trim();
    const failureReason = String(data.failure_reason || data.message || p.message || '').trim();

    return {
        eventType,
        status,
        entityType,
        entityId,
        orderId,
        paymentLinkId,
        invoiceId,
        paymentId,
        failureReason,
    };
}

function clearProductCache() {
    productCache.clear();
}

module.exports = {
    DEFAULT_BASE_URL,
    buildAuthToken,
    isConfigured,
    testConnection,
    createCheckoutLink,
    verifyPayment,
    verifyWebhookSignature,
    extractWebhookDetails,
    isSuccessStatus,
    clearProductCache,
};
