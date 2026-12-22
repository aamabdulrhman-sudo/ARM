const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const db = require('./db');
const calendar = require('./calendar');
const { config } = require('./config');

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_USERINFO_URL = 'https://www.googleapis.com/oauth2/v2/userinfo';
const GOOGLE_DRIVE_API = 'https://www.googleapis.com/drive/v3';
const GOOGLE_DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3';
const SCOPES = [
    'https://www.googleapis.com/auth/drive.file',
    'https://www.googleapis.com/auth/userinfo.email',
].join(' ');

const LATEST_FILENAME = 'mawaid-latest.db.gz';
const MAX_WAIT_MS = 60 * 1000;
const SAFETY_SWEEP_MS = 6 * 60 * 60 * 1000;
const OAUTH_STATE_TTL_MS = 15 * 60 * 1000;
const LOCAL_KEEP_COUNT = 5;

const oauthStates = new Map();
let debounceTimer = null;
let maxWaitTimer = null;
let safetyTimer = null;
let syncInFlight = false;
let pendingAfterFlight = false;
let pendingReason = '';
let initialized = false;

function getEffectiveOAuthCredentials(settings = null) {
    const b = settings || db.getBackupSettings();
    const gcal = db.getGoogleCalSettings();
    const clientId = (b.clientId || gcal.clientId || '').trim();
    const clientSecret = (b.clientSecret || gcal.clientSecret || '').trim();
    const usingSharedGcal = Boolean(!b.clientId && gcal.clientId);
    return { clientId, clientSecret, usingSharedGcal };
}

function isOAuthConfigured(settings = null) {
    const creds = getEffectiveOAuthCredentials(settings);
    return Boolean(creds.clientId && creds.clientSecret);
}

function isConnected(settings = null) {
    const b = settings || db.getBackupSettings();
    return Boolean(b && b.tokens && (b.tokens.refresh_token || b.tokens.access_token));
}

function getRedirectUri(req = null) {
    return `${calendar.getEffectiveBaseUrl(req)}/api/google-drive/callback`;
}

function createOAuthState(username) {
    const state = crypto.randomBytes(24).toString('hex');
    const now = Date.now();
    for (const [k, v] of oauthStates.entries()) {
        if (now > v.expiresAt) oauthStates.delete(k);
    }
    oauthStates.set(state, { username: String(username || 'admin'), expiresAt: now + OAUTH_STATE_TTL_MS });
    return state;
}

function consumeOAuthState(state) {
    const key = String(state || '').trim();
    if (!key) return null;
    const entry = oauthStates.get(key);
    if (!entry) return null;
    oauthStates.delete(key);
    if (Date.now() > entry.expiresAt) return null;
    return entry;
}

function buildAuthUrl(username, req = null) {
    const creds = getEffectiveOAuthCredentials();
    if (!creds.clientId || !creds.clientSecret) {
        throw new Error('يرجى إدخال Google Client ID وClient Secret أولًا (في إعدادات مزامنة Google Calendar أو هنا)');
    }
    const state = createOAuthState(username);
    const params = new URLSearchParams({
        client_id: creds.clientId,
        redirect_uri: getRedirectUri(req),
        response_type: 'code',
        scope: SCOPES,
        access_type: 'offline',
        prompt: 'consent',
        state,
    });
    return `${GOOGLE_AUTH_URL}?${params.toString()}`;
}

async function exchangeCode(code, req = null) {
    const creds = getEffectiveOAuthCredentials();
    if (!creds.clientId || !creds.clientSecret) {
        throw new Error('بيانات Google OAuth غير مكتملة');
    }
    const body = new URLSearchParams({
        code: String(code || ''),
        client_id: creds.clientId,
        client_secret: creds.clientSecret,
        redirect_uri: getRedirectUri(req),
        grant_type: 'authorization_code',
    });
    const res = await fetch(GOOGLE_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.access_token) {
        throw new Error(`Google OAuth error ${res.status}: ${data.error_description || data.error || 'failed'}`);
    }
    const grantedScopes = String(data.scope || '');
    if (grantedScopes && !grantedScopes.includes('drive.file') && !grantedScopes.includes('auth/drive')) {
        throw new Error('لم يتم منح صلاحية Google Drive — يرجى إعادة الضغط على «ربط Google Drive الآن» وتحديد مربع صلاحية Google Drive (أو «تحديد الكل») في شاشة موافقة Google ثم الضغط على «متابعة».');
    }
    const expiresAt = Date.now() + Math.max(60, Number(data.expires_in || 3600) - 60) * 1000;
    let email = '';
    try {
        const uRes = await fetch(GOOGLE_USERINFO_URL, {
            headers: { Authorization: `Bearer ${data.access_token}` },
        });
        if (uRes.ok) {
            const u = await uRes.json();
            if (u && u.email) email = String(u.email);
        }
    } catch {}

    const prev = db.getBackupSettings();
    const tokens = {
        access_token: data.access_token,
        refresh_token: data.refresh_token || (prev.tokens && prev.tokens.refresh_token) || '',
        expires_at: expiresAt,
    };
    db.saveBackupSettings({
        tokens,
        email: email || prev.email || '',
        lastBackupError: '',
    });
    return { tokens, email };
}

async function getValidAccessToken() {
    const b = db.getBackupSettings();
    if (!b.tokens) return null;
    if (b.tokens.access_token && b.tokens.expires_at && Date.now() < Number(b.tokens.expires_at)) {
        return b.tokens.access_token;
    }
    if (!b.tokens.refresh_token) return null;

    const creds = getEffectiveOAuthCredentials(b);
    if (!creds.clientId || !creds.clientSecret) return null;

    const body = new URLSearchParams({
        client_id: creds.clientId,
        client_secret: creds.clientSecret,
        refresh_token: b.tokens.refresh_token,
        grant_type: 'refresh_token',
    });
    const res = await fetch(GOOGLE_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.access_token) {
        if (data.error === 'invalid_grant') {
            db.saveBackupSettings({
                tokens: null,
                lastBackupError: 'انتهت صلاحية ربط Google Drive — يرجى إعادة الربط من لوحة المشرف',
            });
        }
        return null;
    }
    const updatedTokens = {
        access_token: data.access_token,
        refresh_token: data.refresh_token || b.tokens.refresh_token,
        expires_at: Date.now() + Math.max(60, Number(data.expires_in || 3600) - 60) * 1000,
    };
    db.saveBackupSettings({ tokens: updatedTokens });
    return updatedTokens.access_token;
}

function riyadhDateKey(now = new Date()) {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Riyadh' }).format(now);
}

function createCompressedSnapshotBuffer() {
    const backupsDir = path.join(config.dataDir, 'backups');
    fs.mkdirSync(backupsDir, { recursive: true });
    const tmpSnap = path.join(backupsDir, `snap-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.db`);
    try {
        db.createConsistentSnapshot(tmpSnap);
        const rawBuf = fs.readFileSync(tmpSnap);
        const gzBuf = zlib.gzipSync(rawBuf, { level: 9 });
        return { gzBuf, rawSize: rawBuf.length, gzSize: gzBuf.length };
    } finally {
        try { fs.unlinkSync(tmpSnap); } catch {}
    }
}

function saveLocalRollingCopy(gzBuf) {
    try {
        const backupsDir = path.join(config.dataDir, 'backups');
        fs.mkdirSync(backupsDir, { recursive: true });
        fs.writeFileSync(path.join(backupsDir, LATEST_FILENAME), gzBuf);

        const dailyName = `mawaid-${riyadhDateKey()}.db.gz`;
        const dailyPath = path.join(backupsDir, dailyName);
        if (!fs.existsSync(dailyPath)) {
            fs.writeFileSync(dailyPath, gzBuf);
        }

        // Prune old local daily copies beyond LOCAL_KEEP_COUNT
        const files = fs.readdirSync(backupsDir)
            .filter((f) => /^mawaid-\d{4}-\d{2}-\d{2}\.db\.gz$/.test(f))
            .sort()
            .reverse();
        for (const old of files.slice(LOCAL_KEEP_COUNT)) {
            try { fs.unlinkSync(path.join(backupsDir, old)); } catch {}
        }
    } catch {}
}

async function ensureDriveFolder(accessToken, settings) {
    const folderName = settings.folderName || 'Mawaid Backups';
    if (settings.folderId) {
        try {
            const checkRes = await fetch(
                `${GOOGLE_DRIVE_API}/files/${encodeURIComponent(settings.folderId)}?fields=id,name,trashed`,
                { headers: { Authorization: `Bearer ${accessToken}` } },
            );
            if (checkRes.ok) {
                const info = await checkRes.json();
                if (info && info.id && !info.trashed) return info.id;
            }
        } catch {}
    }

    // Search for an existing folder created by this app
    const q = `mimeType='application/vnd.google-apps.folder' and name='${folderName.replace(/'/g, "\\'")}' and trashed=false`;
    const listRes = await fetch(
        `${GOOGLE_DRIVE_API}/files?q=${encodeURIComponent(q)}&fields=files(id,name)&pageSize=5`,
        { headers: { Authorization: `Bearer ${accessToken}` } },
    );
    if (listRes.ok) {
        const data = await listRes.json().catch(() => ({}));
        if (Array.isArray(data.files) && data.files.length && data.files[0].id) {
            const foundId = String(data.files[0].id);
            db.saveBackupSettings({ folderId: foundId });
            return foundId;
        }
    }

    // Create the folder
    const createRes = await fetch(`${GOOGLE_DRIVE_API}/files?fields=id,name`, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({
            name: folderName,
            mimeType: 'application/vnd.google-apps.folder',
        }),
    });
    const created = await createRes.json().catch(() => ({}));
    if (!createRes.ok || !created.id) {
        const msg = (created && created.error && created.error.message) || `Drive HTTP ${createRes.status}`;
        throw new Error(`تعذر إنشاء مجلد النسخ الاحتياطي في Google Drive: ${msg}`);
    }
    const newId = String(created.id);
    db.saveBackupSettings({ folderId: newId });
    return newId;
}

function buildMultipartUploadBody(metadataObj, contentBuf, mimeType = 'application/gzip') {
    const boundary = `mawaid_${crypto.randomBytes(12).toString('hex')}`;
    const part1 = Buffer.from(
        `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadataObj)}\r\n`
        + `--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`,
        'utf8',
    );
    const part3 = Buffer.from(`\r\n--${boundary}--`, 'utf8');
    return {
        boundary,
        body: Buffer.concat([part1, contentBuf, part3]),
    };
}

async function uploadOrUpdateDriveFile(accessToken, { fileId = '', folderId, name, buffer, description = '' }) {
    if (fileId) {
        const patchRes = await fetch(
            `${GOOGLE_DRIVE_UPLOAD_API}/files/${encodeURIComponent(fileId)}?uploadType=media&fields=id,name,size,modifiedTime`,
            {
                method: 'PATCH',
                headers: {
                    Authorization: `Bearer ${accessToken}`,
                    'Content-Type': 'application/gzip',
                },
                body: buffer,
            },
        );
        if (patchRes.ok) {
            return patchRes.json();
        }
        if (patchRes.status !== 404) {
            const errData = await patchRes.json().catch(() => ({}));
            const msg = (errData && errData.error && errData.error.message) || `Drive HTTP ${patchRes.status}`;
            throw new Error(`فشل تحديث النسخة على Google Drive: ${msg}`);
        }
    }

    const { boundary, body } = buildMultipartUploadBody({
        name,
        parents: [folderId],
        description,
    }, buffer, 'application/gzip');

    const postRes = await fetch(
        `${GOOGLE_DRIVE_UPLOAD_API}/files?uploadType=multipart&fields=id,name,size,modifiedTime`,
        {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${accessToken}`,
                'Content-Type': `multipart/related; boundary=${boundary}`,
            },
            body,
        },
    );
    const data = await postRes.json().catch(() => ({}));
    if (!postRes.ok || !data.id) {
        const msg = (data && data.error && data.error.message) || `Drive HTTP ${postRes.status}`;
        throw new Error(`فشل رفع النسخة إلى Google Drive: ${msg}`);
    }
    return data;
}

async function listDriveFilesInternal(accessToken, folderId) {
    const q = `'${folderId.replace(/'/g, "\\'")}' in parents and trashed=false`;
    const res = await fetch(
        `${GOOGLE_DRIVE_API}/files?q=${encodeURIComponent(q)}&orderBy=modifiedTime desc&pageSize=60&fields=files(id,name,size,modifiedTime,webViewLink)`,
        { headers: { Authorization: `Bearer ${accessToken}` } },
    );
    if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        const msg = (errData && errData.error && errData.error.message) || `Drive HTTP ${res.status}`;
        throw new Error(`تعذر قراءة ملفات Google Drive: ${msg}`);
    }
    const data = await res.json().catch(() => ({}));
    return Array.isArray(data.files) ? data.files : [];
}

async function pruneOldDailyDriveFiles(accessToken, folderId, retentionDays) {
    try {
        const files = await listDriveFilesInternal(accessToken, folderId);
        const dailyFiles = files
            .filter((f) => /^mawaid-\d{4}-\d{2}-\d{2}\.db\.gz$/.test(String(f.name || '')))
            .sort((a, b) => String(b.name).localeCompare(String(a.name)));
        const cutoff = Math.max(3, Number(retentionDays) || 30);
        for (const old of dailyFiles.slice(cutoff)) {
            await fetch(`${GOOGLE_DRIVE_API}/files/${encodeURIComponent(old.id)}`, {
                method: 'DELETE',
                headers: { Authorization: `Bearer ${accessToken}` },
            }).catch(() => {});
        }
    } catch {}
}

async function runBackupNow({ reason = 'manual', forceDaily = false } = {}) {
    if (syncInFlight) {
        pendingAfterFlight = true;
        pendingReason = reason;
        return { ok: true, queued: true };
    }

    syncInFlight = true;
    clearScheduledTimers();

    try {
        const settings = db.getBackupSettings();
        const { gzBuf, rawSize, gzSize } = createCompressedSnapshotBuffer();
        saveLocalRollingCopy(gzBuf);

        if (!isConnected(settings)) {
            return {
                ok: true,
                localOnly: true,
                rawSize,
                gzSize,
                message: 'تم حفظ نسخة مضغوطة محليًا (Google Drive غير مربوط بعد)',
            };
        }

        const accessToken = await getValidAccessToken();
        if (!accessToken) {
            throw new Error('تعذر الحصول على رمز دخول صالح لـ Google Drive — يرجى إعادة الربط');
        }

        const folderId = await ensureDriveFolder(accessToken, settings);
        let latestFileId = settings.latestFileId || '';
        if (!latestFileId) {
            const existingFiles = await listDriveFilesInternal(accessToken, folderId).catch(() => []);
            const foundLatest = existingFiles.find((f) => f.name === LATEST_FILENAME);
            if (foundLatest && foundLatest.id) latestFileId = String(foundLatest.id);
        }

        const uploaded = await uploadOrUpdateDriveFile(accessToken, {
            fileId: latestFileId,
            folderId,
            name: LATEST_FILENAME,
            buffer: gzBuf,
            description: `Mawaid live backup (${reason})`,
        });

        const todayKey = riyadhDateKey();
        let nextDailyKey = settings.lastDailyKey || '';
        if (forceDaily || nextDailyKey !== todayKey) {
            const dailyName = `mawaid-${todayKey}.db.gz`;
            const existingFiles = await listDriveFilesInternal(accessToken, folderId).catch(() => []);
            const foundDaily = existingFiles.find((f) => f.name === dailyName);
            await uploadOrUpdateDriveFile(accessToken, {
                fileId: foundDaily ? String(foundDaily.id) : '',
                folderId,
                name: dailyName,
                buffer: gzBuf,
                description: `Mawaid daily archive ${todayKey}`,
            });
            nextDailyKey = todayKey;
            await pruneOldDailyDriveFiles(accessToken, folderId, settings.retentionDays);
        }

        const now = Date.now();
        db.saveBackupSettings({
            folderId,
            latestFileId: String(uploaded.id || latestFileId),
            lastBackupAt: now,
            lastBackupReason: String(reason || 'auto'),
            lastBackupSizeBytes: gzSize,
            lastBackupError: '',
            lastDailyKey: nextDailyKey,
            totalBackupsCount: Number(settings.totalBackupsCount || 0) + 1,
        });

        console.log(`☁️ تم رفع النسخة الاحتياطية المضغوطة إلى Google Drive (${(gzSize / 1024).toFixed(1)} KB — السبب: ${reason})`);
        return {
            ok: true,
            fileId: String(uploaded.id || latestFileId),
            folderId,
            rawSize,
            gzSize,
            backedUpAt: now,
            reason,
        };
    } catch (err) {
        const msg = err && err.message ? err.message : 'فشل النسخ الاحتياطي';
        console.error('❌ فشل النسخ الاحتياطي التلقائي إلى Google Drive:', msg);
        try {
            db.saveBackupSettings({ lastBackupError: msg });
        } catch {}
        return { ok: false, error: msg };
    } finally {
        syncInFlight = false;
        if (pendingAfterFlight) {
            const nextReason = pendingReason || 'queued_change';
            pendingAfterFlight = false;
            pendingReason = '';
            notifyChange(nextReason);
        }
    }
}

function clearScheduledTimers() {
    if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
    }
    if (maxWaitTimer) {
        clearTimeout(maxWaitTimer);
        maxWaitTimer = null;
    }
}

function notifyChange(reason = 'data_change') {
    let settings;
    try {
        settings = db.getBackupSettings();
    } catch {
        return;
    }
    if (!settings || !settings.enabled || !isConnected(settings)) return;

    if (syncInFlight) {
        pendingAfterFlight = true;
        pendingReason = reason;
        return;
    }

    pendingReason = reason;
    const delayMs = Math.max(5000, (Number(settings.debounceSeconds) || 15) * 1000);
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
        const r = pendingReason || 'auto_change';
        pendingReason = '';
        runBackupNow({ reason: r }).catch(() => {});
    }, delayMs);

    if (!maxWaitTimer) {
        maxWaitTimer = setTimeout(() => {
            const r = pendingReason || 'auto_change';
            pendingReason = '';
            runBackupNow({ reason: r }).catch(() => {});
        }, Math.max(delayMs, MAX_WAIT_MS));
    }
}

async function listDriveBackups() {
    const settings = db.getBackupSettings();
    if (!isConnected(settings)) return [];
    const accessToken = await getValidAccessToken();
    if (!accessToken) return [];
    const folderId = await ensureDriveFolder(accessToken, settings);
    const files = await listDriveFilesInternal(accessToken, folderId);
    return files
        .filter((f) => /\.(db|db\.gz)$/i.test(String(f.name || '')))
        .map((f) => ({
            id: String(f.id),
            name: String(f.name || ''),
            size: Number(f.size || 0),
            modifiedTime: f.modifiedTime || '',
            webViewLink: f.webViewLink || '',
            isLatest: f.name === LATEST_FILENAME,
        }));
}

function decompressIfGzip(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 2) {
        throw new Error('ملف النسخة الاحتياطية غير صالح');
    }
    // Gzip magic bytes 0x1f 0x8b
    if (buf[0] === 0x1f && buf[1] === 0x8b) {
        return zlib.gunzipSync(buf);
    }
    return buf;
}

async function restoreFromDriveFile(fileId) {
    const cleanId = String(fileId || '').trim();
    if (!cleanId) throw new Error('معرّف ملف النسخة الاحتياطية مطلوب');
    const accessToken = await getValidAccessToken();
    if (!accessToken) throw new Error('Google Drive غير مربوط أو انتهت الجلسة');

    const res = await fetch(
        `${GOOGLE_DRIVE_API}/files/${encodeURIComponent(cleanId)}?alt=media`,
        { headers: { Authorization: `Bearer ${accessToken}` } },
    );
    if (!res.ok) {
        throw new Error(`تعذر تنزيل النسخة من Google Drive (HTTP ${res.status})`);
    }
    const arrBuf = await res.arrayBuffer();
    const rawDb = decompressIfGzip(Buffer.from(arrBuf));
    return db.restoreFromSqliteBuffer(rawDb);
}

function restoreFromUploadedBuffer(fileBuffer) {
    const rawDb = decompressIfGzip(fileBuffer);
    return db.restoreFromSqliteBuffer(rawDb);
}

function getRuntimeStatus(req = null) {
    const s = db.getBackupSettings();
    const creds = getEffectiveOAuthCredentials(s);
    return {
        enabled: Boolean(s.enabled),
        connected: isConnected(s),
        oauthReady: Boolean(creds.clientId && creds.clientSecret),
        usingSharedGcal: creds.usingSharedGcal,
        clientId: s.clientId || '',
        hasClientSecret: Boolean(s.clientSecret),
        redirectUri: getRedirectUri(req),
        email: s.email || '',
        folderName: s.folderName || 'Mawaid Backups',
        folderId: s.folderId || '',
        folderUrl: s.folderId ? `https://drive.google.com/drive/folders/${encodeURIComponent(s.folderId)}` : '',
        debounceSeconds: s.debounceSeconds,
        retentionDays: s.retentionDays,
        lastBackupAt: s.lastBackupAt,
        lastBackupReason: s.lastBackupReason || '',
        lastBackupSizeBytes: Number(s.lastBackupSizeBytes || 0),
        lastBackupError: s.lastBackupError || '',
        totalBackupsCount: Number(s.totalBackupsCount || 0),
        syncing: syncInFlight,
        pendingSync: Boolean(debounceTimer || pendingAfterFlight),
    };
}

function start() {
    if (initialized) return;
    initialized = true;
    db.onDataChanged((reason) => {
        notifyChange(reason);
    });
    safetyTimer = setInterval(() => {
        const s = db.getBackupSettings();
        if (!s.enabled || !isConnected(s)) return;
        const todayKey = riyadhDateKey();
        if (s.lastDailyKey !== todayKey) {
            runBackupNow({ reason: 'daily_archive' }).catch(() => {});
        }
    }, SAFETY_SWEEP_MS);
}

function disconnect() {
    clearScheduledTimers();
    pendingAfterFlight = false;
    db.saveBackupSettings({
        tokens: null,
        email: '',
        latestFileId: '',
        lastBackupError: '',
    });
}

module.exports = {
    start,
    isOAuthConfigured,
    isConnected,
    getRedirectUri,
    buildAuthUrl,
    consumeOAuthState,
    exchangeCode,
    notifyChange,
    runBackupNow,
    listDriveBackups,
    restoreFromDriveFile,
    restoreFromUploadedBuffer,
    createCompressedSnapshotBuffer,
    decompressIfGzip,
    getRuntimeStatus,
    disconnect,
    LATEST_FILENAME,
};
