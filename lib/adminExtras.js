// Ton Edge থেকে আনা অতিরিক্ত অ্যাডমিন টুল
import { getAdminState, setAdminState, clearAdminState } from './adminState.js';
import { getPayoutWalletInfo, payoutEnabled, payoutMaxUsd } from './tonPayout.js';
import { MIN_WITHDRAW_WTC, WITHDRAW_FEE_PERCENT } from './constants.js';

export async function getWdSettings(db) {
    const d = await db.collection('appSettings').findOne({ _id: 'withdraw' });
    return { min: d?.min ?? MIN_WITHDRAW_WTC, fee: d?.fee ?? WITHDRAW_FEE_PERCENT };
}

export const extraMenuRows = [
    [{ text: '⚙️ Settings', callback_data: 'x_cfg' }, { text: '💳 Payout Wallet', callback_data: 'x_wallet' }],
    [{ text: '🧾 Manual Approvals', callback_data: 'x_manual' }, { text: '🆕 Signup Bursts', callback_data: 'x_bursts' }],
];

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const btn = (text, callback_data) => ({ text, callback_data });
const kb = (...rows) => ({ reply_markup: { inline_keyboard: [...rows, [btn('◀️ Back to Menu', 'a_menu')]] } });
const day = (d) => (d ? new Date(d).toISOString().slice(0, 10) : '?');

export async function handleExtraCallback({ data, db, chatId, msgId, fromId, edit }) {
    if (!data.startsWith('x_')) return false;
    const users = db.collection('users'), wds = db.collection('withdrawals');
    const [, cmd, id] = data.match(/^x_([a-z]+)(?:_(.+))?$/) || [];
    const show = (text, ...rows) => edit(chatId, msgId, text, kb(...rows));
    const back = (uid) => [btn('👤 View User', `lookup_${uid}`)];

    if (cmd === 'cfg') {
        await clearAdminState(fromId);
        const s = await getWdSettings(db);
        await show(`⚙️ <b>Withdraw Settings</b>\n\nMinimum: <b>${s.min} TXH COIN</b>\nFee: <b>${s.fee}%</b>`,
            [btn('⬇️ Minimum', 'x_set_min'), btn('✂️ Fee %', 'x_set_fee')]);
    } else if (cmd === 'set') {
        await setAdminState(fromId, { step: 'x_set', field: id });
        await show(`নতুন ${id === 'min' ? 'minimum (TXH COIN)' : 'fee (%)'} সংখ্যাটা পাঠান:`, [btn('◀️ Cancel', 'x_cfg')]);
    } else if (cmd === 'wallet') {
        let text;
        try {
            const w = await getPayoutWalletInfo();
            text = `💳 <b>Payout Wallet</b>\n\n<code>${w.address}</code>\nTON: <b>${w.ton.toFixed(3)}</b>\nUSDT: <b>${w.usdt.toFixed(2)}</b>\n\nAuto payout: <b>${payoutEnabled() ? 'ON' : 'OFF'}</b> · max $${payoutMaxUsd()}`;
        } catch (e) { text = `⚠️ Wallet পড়া যায়নি: ${esc(e.message).slice(0, 200)}`; }
        await show(text, [btn('🔄 Refresh', 'x_wallet')]);
    } else if (cmd === 'manual') {
        // TX hash ছাড়া approve হওয়া withdrawal: টাকা গেছে কিনা মিলিয়ে দেখার তালিকা
        const list = await wds.find({ status: 'approved', txHash: null, paidChecked: { $ne: true } }).sort({ processedAt: -1 }).limit(10).toArray();
        await show(list.length
            ? `🧾 <b>TX hash ছাড়া approved</b>\n\n` + list.map((w, i) => `${i + 1}. <code>${w.userId}</code> · ${w.wtcAmount} TXH · ${esc(w.method)}\n<code>${esc(w.details)}</code> · ${day(w.processedAt)}`).join('\n\n')
            : '🧾 চেক করার মতো কিছু নেই।',
            ...list.map((w, i) => [btn(`✅ ${i + 1} paid`, `x_paid_${w._id}`), ...back(w.userId)]));
    } else if (cmd === 'paid') {
        const { ObjectId } = await import('mongodb');
        await wds.updateOne({ _id: new ObjectId(id) }, { $set: { paidChecked: true } });
        await show('✅ Paid হিসেবে মার্ক করা হলো।', [btn('🧾 তালিকায় ফিরুন', 'x_manual')]);
    } else if (cmd === 'bursts') {
        const rows = await users.aggregate([
            { $match: { createdAt: { $gte: new Date(Date.now() - 86400000) }, referredBy: { $nin: [null, ''] } } },
            { $group: { _id: '$referredBy', n: { $sum: 1 } } },
            { $match: { n: { $gte: 5 } } }, { $sort: { n: -1 } }, { $limit: 10 },
        ]).toArray();
        await show(rows.length ? '🆕 <b>Signup Bursts</b> (২৪ ঘণ্টায় ৫+ রেফার)\n\nUser খুলে যাচাই করুন:' : '🆕 গত ২৪ ঘণ্টায় কোনো burst নেই।',
            ...rows.map((r) => [btn(`${r._id} — ${r.n} জন`, `lookup_${r._id}`)]));
    } else if (cmd === 'hist') {
        const list = await wds.find({ userId: id }).sort({ createdAt: -1 }).limit(15).toArray();
        await show(`💸 <b>Withdraw History</b> <code>${id}</code>\n\n` + (list.map((w) => `${day(w.createdAt)} · ${w.wtcAmount} TXH · ${esc(w.method)} · <b>${w.status}</b>`).join('\n') || 'কিছু নেই।'), back(id));
    } else if (cmd === 'wreset') {
        await show(`💳 <code>${id}</code> এর সেভ করা wallet/Binance তথ্য মুছবেন?`, [btn('✅ হ্যাঁ, রিসেট', `x_wyes_${id}`)], back(id));
    } else if (cmd === 'wyes') {
        const r = await users.updateOne({ _id: id, withdrawPending: { $ne: true } },
            { $unset: { withdrawDetails: '', lockedWalletMethod: '', lockedWalletAddress: '', walletChangeUsed: '' } });
        await show(r.matchedCount ? '✅ Wallet রিসেট হয়েছে।' : '⏳ হয়নি: withdrawal pending আছে, অথবা user পাওয়া যায়নি।', back(id));
    }
    return true;
}

export async function handleExtraText({ db, fromId, chatId, text, send }) {
    const s = await getAdminState(fromId);
    if (s?.step !== 'x_set') return false;
    if (text.startsWith('/')) { await clearAdminState(fromId); return false; }
    const n = Number(text);
    const ok = s.field === 'min' ? Number.isInteger(n) && n > 0 : n >= 0 && n < 100;
    if (!ok || text === '') { await send(chatId, '❌ সঠিক সংখ্যা পাঠান।', kb()); return true; }
    await db.collection('appSettings').updateOne({ _id: 'withdraw' }, { $set: { [s.field]: n } }, { upsert: true });
    await clearAdminState(fromId);
    await send(chatId, '✅ সেভ হয়েছে।', kb([btn('⚙️ Settings', 'x_cfg')]));
    return true;
}
