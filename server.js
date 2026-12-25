// server.js — Render-এ সব /api/*.js চালানোর Express সার্ভার
// Anti-flood সুরক্ষা lib/guard.js-এ আছে (প্রতিটা api ফাইল সেটা ডাকে)।
import net from 'node:net';
import dns from 'node:dns';
import express from 'express';
import cors from 'cors';
import compression from 'compression';
import { APP_URL } from './lib/urls.js';
import bot from './api/bot.js';
import data from './api/data.js';
import earn from './api/earn.js';
import gift from './api/gift.js';
import ops from './api/ops.js';
import payments from './api/payments.js';
import user from './api/user.js';
import withdraw from './api/withdraw.js';

const HANDLERS = { bot, data, earn, gift, ops, payments, user, withdraw };

// আগে vercel.json-এর rewrites যা করতো
const ALIASES = {
    '/api/adsgram/reward': 'adsgramReward',
    '/api/broadcastWorker': 'broadcastWorker',
    '/api/broadcastStatus': 'broadcastStatus',
    '/api/broadcastTick': 'broadcastTick',
    '/api/admin/check-chats': 'check-chats',
    '/api/admin/set-webhook': 'set-webhook',
    '/api/admin/setup-indexes': 'setup-indexes',
    '/api/cron/weeklyReferral': 'weeklyReferral',
    '/api/cron/tick': 'tick',
};

// অচেনা লোকের scan ধরার ফাঁদ: আসল অ্যাপ এগুলো কখনো ডাকে না
const HONEYPOTS = new Set(['admin', 'debug', 'grant', 'giveBalance', 'setBalance', 'config', 'export', 'backup', 'wallet', 'reward']);

// শুধু আপনার ফ্রন্টএন্ড (আর Telegram, যে Origin header পাঠায় না) API ডাকতে পারবে
const allowed = (process.env.ALLOWED_ORIGIN || APP_URL)
    .split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);

// কোনো একটা request-এর bug যেন পুরো সার্ভার বন্ধ না করে
process.on('unhandledRejection', (e) => console.error('unhandledRejection:', e));
process.on('uncaughtException', (e) => console.error('uncaughtException:', e));

// Render Cloudflare-এর পেছনে চলে। Client নিজে IP header পাঠিয়ে rate-limit ফাঁকি
// দিতে না পারে, তাই header গুলো বিশ্বস্ত মান দিয়ে বদলে দেওয়া হয়।
function fixClientIp(req, _res, next) {
    const h = req.headers;
    const ip = String(h['cf-connecting-ip'] || String(h['x-forwarded-for'] || '').split(',')[0]
        || req.socket.remoteAddress || 'unknown').trim();
    delete h['x-vercel-forwarded-for'];
    h['x-real-ip'] = ip;
    h['x-forwarded-for'] = ip;
    next();
}

// "fetch failed" কমাতে: IPv4 আগে, আর দূরের সার্ভারে (Telegram) সংযোগের জন্য বেশি সময়
dns.setDefaultResultOrder('ipv4first');
net.setDefaultAutoSelectFamilyAttemptTimeout(3000);

// বাইরের কোনো request ব্যর্থ হলে আসল কারণ log-এ লেখে (শুধু host, token নয়)
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
    try {
        return await realFetch(input, init);
    } catch (e) {
        let host = 'unknown';
        try { host = new URL(input?.url || input).host; } catch { /* ignore */ }
        console.error(`fetch failed: ${host} ${e?.cause?.code || e?.name}`);
        throw e;
    }
};

const app = express();
app.disable('x-powered-by');
app.set('etag', false);
app.set('trust proxy', true);
app.use(compression({ level: 4, threshold: 512 }));   // bandwidth বাঁচায়
app.use((_req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Referrer-Policy', 'no-referrer');
    next();
});

app.get(['/', '/health'], (_req, res) => res.json({ ok: true, t: Date.now() }));

// ব্রাউজারে খুলে MongoDB পরীক্ষা: /health/db  (password বা লিংক কখনো দেখায় না)
let lastDbCheck = { at: 0, body: null };
app.get('/health/db', async (_req, res) => {
    if (Date.now() - lastDbCheck.at > 10_000) {
        lastDbCheck.at = Date.now();
        try {
            const { connectToDatabase } = await import('./lib/mongodb.js');
            const { db } = await connectToDatabase();
            const users = await db.collection('users').estimatedDocumentCount();
            lastDbCheck.body = { ok: true, database: db.databaseName, users };
        } catch (e) {
            const m = String(e?.message || e);
            const reason = /auth/i.test(m) ? 'wrong_username_or_password'
                : /ENOTFOUND|querySrv|Invalid scheme|parse|URI/i.test(m) ? 'wrong_connection_string'
                : /selection|timed out|whitelist|ECONN/i.test(m) ? 'network_access_blocked_or_cluster_paused'
                : 'other_see_render_logs';
            console.error('health/db:', e?.name, e?.code || '');
            lastDbCheck.body = { ok: false, reason };
        }
    }
    res.set('Cache-Control', 'no-store');
    res.json(lastDbCheck.body || { ok: false, reason: 'checking_try_again' });
});

app.use(fixClientIp);
app.use(cors({
    origin: (origin, cb) => cb(null, !origin || allowed.includes(origin) ? true : false),
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
    maxAge: 86400,
}));
app.use(express.json({ limit: '64kb' }));
app.use(express.urlencoded({ extended: false, limit: '64kb' }));

async function run(name, req, res) {
    try {
        await HANDLERS[name](req, res);
    } catch (e) {
        console.error(`[${name}]`, e);
        // webhook-এ 500 দিলে Telegram একই update বারবার পাঠায়
        if (!res.headersSent) res.status(name === 'bot' ? 200 : 500).json({ ok: name === 'bot' });
    }
}

for (const [path, op] of Object.entries(ALIASES)) {
    app.all(path, (req, res) => { req.query.op = op; return run('ops', req, res); });
}

app.all('/api/:name', (req, res) => {
    const { name } = req.params;
    if (Object.hasOwn(HANDLERS, name)) return run(name, req, res);
    if (HONEYPOTS.has(name)) console.warn(`honeypot: /api/${name} ip=${req.headers['x-real-ip']}`);
    return res.status(404).json({ ok: false, error: 'not_found' });
});

app.use((_req, res) => res.status(404).json({ ok: false, error: 'not_found' }));
app.use((err, _req, res, _next) => {
    if (err?.type === 'entity.too.large') return res.status(413).json({ ok: false, error: 'payload_too_large' });
    if (err?.type === 'entity.parse.failed') return res.status(400).json({ ok: false, error: 'invalid_json' });
    console.error(err);
    if (!res.headersSent) res.status(500).json({ ok: false, error: 'server_error' });
});

const port = process.env.PORT || 3000;
const server = app.listen(port, () => console.log(`API server listening on ${port}`));
server.requestTimeout = 30_000;     // slow-loris আটকায়
server.headersTimeout = 35_000;
server.keepAliveTimeout = 65_000;
process.on('SIGTERM', () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 8000).unref();
});
