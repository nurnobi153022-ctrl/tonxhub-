// api/withdraw.js — single-step withdraw.
//
// The user types a TXH COIN amount (min MIN_WITHDRAW_WTC), picks a method
// (Binance UID / Tonkeeper) and submits.
//
// Fees (lib/constants.js): WITHDRAW_FEE_PERCENT, then WITHDRAW_SECOND_FEE_PERCENT
// on the remainder (currently 15% and 0%, so the user nets 85% of face value).
// See calcNetUsd().
//
// Requirements, all from lib/constants.js:
//   • WITHDRAW_ADS_REQUIRED ads in today's window
//   • account age gate on the first withdrawal (WITHDRAW_MIN_ACCOUNT_AGE_HOURS, 0 = off)
//   • accepted Terms & Conditions
//   • the 3 eligibility requirements (lib/withdrawRequirements.js): verified ads in a rolling 24h (currently off),
//     10 tasks (one time), and games: the 1st withdrawal needs the same Earn game played 4 times; EVERY later withdrawal
//     (2nd, 3rd, 4th, 5th …) needs Spin Wheel 4/4 AND Arrow Puzzle 4/4 played since the previous withdrawal —
//     verified here on every status read and submit
//
// Referral gate: the first FREE_WITHDRAWALS_BEFORE_REFERRAL_GATE withdrawals need
// no valid referral but are capped at FREE_WITHDRAW_MAX_USD each. After that,
// valid referrals are required (1 per WITHDRAW_USD_PER_VALID_REFERRAL).
// See lib/referral.js for how a referral becomes valid.
//
// Saved withdrawal details (per method): the Binance UID / Tonkeeper address used in a
// method's first withdrawal is saved (users.withdrawDetails.<method>). Later requests for that
// method ignore whatever the client sends and use the saved value. Each method's details can be
// changed at most MAX_WITHDRAW_DETAIL_CHANGES (2) times — counted separately for Binance and
// Tonkeeper, stored in the database and enforced atomically (lib/withdrawDetails.js); after that
// they are permanently locked. Binance accepts a numeric UID only (no wallet addresses).
//
//   GET  /api/withdraw?action=status&initData=...   → balance + full eligibility snapshot
//   GET  /api/withdraw?action=history&initData=...
//   POST /api/withdraw   body: { initData, method, details, wtcAmount }
//   POST /api/withdraw   body: { initData, action: 'change_details', method, details }   → change saved details (2 max / method)

import { getWdSettings } from '../lib/adminExtras.js';
import { wdNo, nextWithdrawSerial } from '../lib/wdSerial.js';
import { checkWithdrawBurst } from '../lib/wdBurst.js';
import { resetGameStats, gameStatsText } from '../lib/gameStats.js';
import { connectToDatabase } from '../lib/mongodb.js';
import { tgSend, escHtml } from '../lib/telegram.js';
import { ensureDailyReset } from '../lib/dailyReset.js';
import { verifyTelegramInitData } from '../lib/telegramAuth.js';
import { guard } from '../lib/guard.js';
import { pageParams, pageResult } from '../lib/paginate.js';
import { validateWithdrawDetails, isWithdrawMethod, getSavedDetails, detailsForClient, migrateLegacyDetails, changeWithdrawDetails } from '../lib/withdrawDetails.js';
import { getWithdrawRequirements, stampTasksRequirement, stampGamesBaseline } from '../lib/withdrawRequirements.js';
import {
    WITHDRAW_METHODS, WITHDRAW_FEE_PERCENT, WITHDRAW_SECOND_FEE_PERCENT, MIN_WITHDRAW_WTC,
    FREE_WITHDRAW_MAX_WTC, FREE_WITHDRAW_MAX_USD, FREE_WITHDRAWALS_BEFORE_REFERRAL_GATE,
    WITHDRAW_ADS_REQUIRED, requiredReferralsForUsd, WITHDRAW_USD_PER_VALID_REFERRAL,
    WITHDRAW_MIN_ACCOUNT_AGE_HOURS,
    WITHDRAW_PROCESS_MIN_HOURS, WITHDRAW_PROCESS_MAX_HOURS, TERMS_VERSION, MAX_WITHDRAW_DETAIL_CHANGES,
    todayBD, fmtBDDateTime, WTC_PER_USD, WITHDRAWALS_OPEN,
} from '../lib/constants.js';

const MIN_ACCOUNT_AGE_MS = WITHDRAW_MIN_ACCOUNT_AGE_HOURS * 60 * 60 * 1000;

// Hours remaining until user.createdAt + WITHDRAW_MIN_ACCOUNT_AGE_HOURS. 0 once eligible.
function accountAgeHoursRemaining(user) {
    const createdAt = user.createdAt ? new Date(user.createdAt).getTime() : 0;
    const eligibleAt = createdAt + MIN_ACCOUNT_AGE_MS;
    return Math.max(0, Math.ceil((eligibleAt - Date.now()) / (60 * 60 * 1000)));
}

const ADMIN_ID = (process.env.ADMIN_ID || process.env.ADMIN_TELEGRAM_ID);

// Per-method validation (Binance UID digits-only, Tonkeeper address format) lives in lib/withdrawDetails.js.

// one wallet / Binance UID = one account
async function walletTaken(db, id, method, value) {
    const v = String(value || '').trim();
    if (!v) return false;
    return !!(await db.collection('users').findOne({ _id: { $ne: id }, [`withdrawDetails.${method}.value`]: v }, { projection: { _id: 1 } })
        || await db.collection('withdrawals').findOne({ userId: { $ne: id }, method, details: v }, { projection: { _id: 1 } }));
}
const WALLET_IN_USE = { ok: false, error: 'wallet_in_use', message: 'This wallet is already linked to another account.' };
const USDT_MASTER = process.env.TON_USDT_MASTER || 'EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs';

// wtcAmount → net USDT the user actually receives, after both fees are applied
// one after the other (second fee is taken on what is left after the first).
function calcNetUsd(wtcAmount, wd) {
    const grossUsd = wtcAmount / WTC_PER_USD;
    const afterFirstFee = grossUsd * (1 - wd.fee / 100);
    const netUsd = afterFirstFee * (1 - WITHDRAW_SECOND_FEE_PERCENT / 100);
    return { grossUsd, netUsd };
}

// ── GET ?action=status — everything the withdraw screen needs in one call ──
async function handleStatus(req, res, db) {
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    const verified = verifyTelegramInitData(req.query.initData);
    if (!verified.ok) return res.status(401).json({ ok: false, error: 'unauthorized', reason: verified.error });
    const id = String(verified.user.id);
    const wd = await getWdSettings(db);

    const users = db.collection('users');
    const today = await ensureDailyReset(users, id);
    let user = await users.findOne({ _id: id });
    if (user) user = await recoverOrphanedGate(db, user); // F-15
    if (!user) return res.status(404).json({ ok: false, error: 'user_not_found' });
    user = await migrateLegacyDetails(users, user);

    const adsToday = user.lastResetDate === today ? (user.adsWatchedToday || 0) : 0;
    const isFirstWithdraw = (user.withdrawalCount || 0) === 0;
    // the first N withdrawals are referral-free (capped); the gate activates after that.
    const withdrawalsDone = user.withdrawalCount || 0;
    const isFreePhase = withdrawalsDone < FREE_WITHDRAWALS_BEFORE_REFERRAL_GATE;
    const validAvailable = Math.max(0, (user.validReferralCount || 0) - (user.usedValidReferrals || 0));
    // account-age gate only applies to the first withdrawal ever (see
    // WITHDRAW_MIN_ACCOUNT_AGE_HOURS in lib/constants.js for why).
    const hoursRemaining = isFirstWithdraw ? accountAgeHoursRemaining(user) : 0;

    // 3 eligibility requirements, computed from server data only (never from anything the client sends)
    const requirements = await getWithdrawRequirements(db, user);
    if (requirements.tasks.met && !user.withdrawTasksReqMet) await stampTasksRequirement(users, id);
    if (requirements.baselineMissing) await stampGamesBaseline(users, id, requirements.gamesTotals); // 2nd+ withdrawal, first time seen: games progress starts at 0/4

    return res.status(200).json({
        ok: true,
        wtcBalance: user.wtcBalance || 0,
        minWithdrawWtc: wd.min,
        feePercent: wd.fee,
        secondFeePercent: WITHDRAW_SECOND_FEE_PERCENT,
        withdrawalsOpen: WITHDRAWALS_OPEN,
        // Promised payout window (display only) and Terms & Conditions status.
        processingHours: { min: WITHDRAW_PROCESS_MIN_HOURS, max: WITHDRAW_PROCESS_MAX_HOURS },
        termsAccepted: true,
        // Wallet lock (see WALLET_CHANGE_PENALTY_PERCENT, lib/constants.js).
        // null = no withdrawal yet; the form is shown and the wallet locks on first submit.
        withdrawPending: !!user.withdrawPending,
        lockedWallet: (user.lockedWalletMethod && user.lockedWalletAddress)
            ? { method: user.lockedWalletMethod, address: user.lockedWalletAddress }
            : null,
        // Saved details + change attempts per method, straight from the database (never from the client).
        withdrawDetails: detailsForClient(user),
        maxDetailChanges: MAX_WITHDRAW_DETAIL_CHANGES,
        requirements, // { ads, tasks, games, allMet, missing } — see lib/withdrawRequirements.js
        withdrawRequirements: {
            adsRequired: WITHDRAW_ADS_REQUIRED, adsWatchedToday: adsToday, adsMet: adsToday >= WITHDRAW_ADS_REQUIRED,
            accountAgeRequiredHours: isFirstWithdraw ? WITHDRAW_MIN_ACCOUNT_AGE_HOURS : 0,
            accountAgeHoursRemaining: hoursRemaining,
            accountAgeMet: hoursRemaining === 0,
        },
        referralRequirement: {
            isFirstWithdrawFree: isFirstWithdraw, // kept for older clients
            isFreePhase,
            freeWithdrawalsTotal: FREE_WITHDRAWALS_BEFORE_REFERRAL_GATE,
            freeWithdrawalsLeft: Math.max(0, FREE_WITHDRAWALS_BEFORE_REFERRAL_GATE - withdrawalsDone),
            freeWithdrawMaxUsd: FREE_WITHDRAW_MAX_USD,
            freeWithdrawMaxWtc: FREE_WITHDRAW_MAX_WTC,
            // frontend can show this cap upfront instead of letting
            // the user submit and only then find out their free first
            // withdrawal is capped.
            firstWithdrawMaxWtc: isFreePhase ? FREE_WITHDRAW_MAX_WTC : null,
            // replaces the old flat `perWithdraw: 1`. Referrals
            // needed now scale with the withdrawal amount (see
            // requiredReferralsForUsd, lib/constants.js) — not known until
            // the user types an amount, so the RATE is reported instead;
            // frontend computes Math.ceil(enteredUsd / usdPerReferral) live.
            usdPerReferral: WITHDRAW_USD_PER_VALID_REFERRAL,
            validReferralsAvailable: validAvailable,
            needsReferral: !isFreePhase,
            // Baseline-only — "do they have at least 1", not the final
            // check for whatever amount they end up entering. handleCreate
            // re-verifies the real, amount-based requirement at submit time.
            met: isFreePhase || validAvailable >= 1,
        },
    });
}

// ── GET ?action=history ──
async function handleHistory(req, res, db) {
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    const verified = verifyTelegramInitData(req.query.initData);
    if (!verified.ok) return res.status(401).json({ ok: false, error: 'unauthorized', reason: verified.error });
    const id = String(verified.user.id);

    const withdrawals = db.collection('withdrawals');
    // Pagination: ?page=1&limit=20 (max 50). Without them → old behaviour (newest 30).
    const wantsPaging = req.query.page !== undefined || req.query.limit !== undefined;
    const { page, limit, skip } = wantsPaging ? pageParams(req.query, { defLimit: 20, maxLimit: 50 }) : { page: 1, limit: 30, skip: 0 };
    const rows = await withdrawals
        .find({ userId: id, status: { $in: ['pending', 'paying', 'approved'] } })
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit + 1)
        .project({ userId: 0, username: 0 })
        .toArray();
    const { items: list, meta } = pageResult(rows, { page, limit });

    return res.status(200).json({ ok: true, history: list.map(w => w.status === 'paying' ? { ...w, status: 'pending' } : w), meta });
}

// ── POST — single-step withdraw create ──
async function handleCreate(req, res, db) {
    if (!WITHDRAWALS_OPEN) {
        return res.status(403).json({ ok: false, error: 'withdrawals_closed', message: 'Withdrawals are currently closed. Any previously submitted request will still be processed.' });
    }

    const verified = verifyTelegramInitData(req.body?.initData);
    if (!verified.ok) return res.status(401).json({ ok: false, error: 'unauthorized', reason: verified.error });
    const id = String(verified.user.id);

    // Changing saved details is a separate, counted operation (never combined with a withdrawal).
    if (req.body?.action === 'change_details') return handleChangeDetails(req, res, db, id);

    let { method, details } = req.body || {};
    const wtcAmount = Math.floor(Number(req.body?.wtcAmount));

    const wd = await getWdSettings(db);
    if (!Number.isFinite(wtcAmount) || wtcAmount <= 0) return res.status(400).json({ ok: false, error: 'invalid_amount' });
    if (wtcAmount < wd.min) {
        return res.status(400).json({
            ok: false, error: 'below_minimum',
            message: `Minimum ${wd.min.toLocaleString()} TXH COIN required to withdraw.`,
        });
    }

    const users = db.collection('users');
    const today = await ensureDailyReset(users, id);
    let user = await users.findOne({ _id: id });
    if (user) user = await recoverOrphanedGate(db, user); // F-15
    if (!user) return res.status(404).json({ ok: false, error: 'user_not_found' });
    if (user.isBanned) return res.status(403).json({ ok: false, error: 'banned' });
    // must have accepted the Terms & Conditions first.

    // ── saved details (per method; see lib/withdrawDetails.js) ──
    user = await migrateLegacyDetails(users, user);
    // hasOwn: plain WITHDRAW_METHODS[method] would also accept "__proto__" / "constructor".
    if (!isWithdrawMethod(method)) {
        return res.status(400).json({ ok: false, error: 'invalid_method' });
    }
    const methodConfig = WITHDRAW_METHODS[method];
    const savedEntry = getSavedDetails(user)[method];
    const hasSavedDetails = !!savedEntry;
    if (hasSavedDetails) {
        // Ignore whatever the client sent — always use the saved value for this method, so a
        // tampered/stale client can't redirect a payout to another address. (Changing it is only
        // possible through action=change_details, which enforces the 2-change limit.)
        details = savedEntry.value;
    } else {
        // First withdrawal with this method: the details come from the client this one time and get
        // saved below once the request succeeds. Binance accepts a numeric UID only.
        if (!details) return res.status(400).json({ ok: false, error: 'missing_fields' });
        const v = validateWithdrawDetails(method, details);
        if (!v.ok) return res.status(400).json({ ok: false, error: v.error, message: v.message });
        details = v.value;
    }
    if (await walletTaken(db, id, method, details)) return res.status(403).json(WALLET_IN_USE);
    // Referral-velocity auto-lock (lib/constants.js REFERRAL_VELOCITY_*, set in
    // api/user.js): softer than a ban — balance stays, withdrawals are held
    // until an admin reviews and either unlocks or bans.
    if (user.accountLocked) {
        return res.status(403).json({
            ok: false, error: 'account_locked',
            message: 'Your account is temporarily locked for review. Please contact support.',
        });
    }

    // ── account-age requirement (first withdrawal only; 0 hours = disabled) ──
    // Blocks "join → script farms tasks/ads in minutes → instant withdraw".
    // See WITHDRAW_MIN_ACCOUNT_AGE_HOURS in lib/constants.js.
    const isFirstWithdrawForAgeCheck = (user.withdrawalCount || 0) === 0;
    if (isFirstWithdrawForAgeCheck) {
        const hoursRemaining = accountAgeHoursRemaining(user);
        if (hoursRemaining > 0) {
            return res.status(400).json({
                ok: false, error: 'account_too_new',
                accountAgeRequiredHours: WITHDRAW_MIN_ACCOUNT_AGE_HOURS, accountAgeHoursRemaining: hoursRemaining,
                message: `Your account must be at least ${WITHDRAW_MIN_ACCOUNT_AGE_HOURS} hours old before your first withdrawal. Please wait ${hoursRemaining} more hour${hoursRemaining === 1 ? '' : 's'}.`,
            });
        }
    }

    // ── eligibility requirements (ads · 10 tasks · games: same game 4× for the 1st withdrawal, Spin 4/4 + Arrow 4/4 for every later one) ──
    // Re-computed from the database on EVERY submit, so refreshing, replaying the request or calling this
    // endpoint directly cannot skip them. Nothing from the request body is used here.
    const requirements = await getWithdrawRequirements(db, user);
    if (requirements.tasks.met && !user.withdrawTasksReqMet) await stampTasksRequirement(users, id);
    if (requirements.baselineMissing) await stampGamesBaseline(users, id, requirements.gamesTotals);
    if (!requirements.allMet) {
        return res.status(403).json({
            ok: false, error: 'requirements_not_met', requirements, missing: requirements.missing,
            message: 'Complete all withdrawal requirements first: ' + requirements.missing.map(k => ({
                ads: `watch ${requirements.ads.required} ads in the last ${requirements.ads.windowHours} hours (${requirements.ads.current}/${requirements.ads.required})`,
                tasks: `complete ${requirements.tasks.required} tasks (${requirements.tasks.current}/${requirements.tasks.required})`,
                games: requirements.games.mode === 'both'
                    ? `play Spin Wheel ${requirements.games.required} times (${requirements.games.spin}/${requirements.games.required}) and Arrow Puzzle ${requirements.games.required} times (${requirements.games.arrow}/${requirements.games.required}) since your last withdrawal`
                    : `play the same Earn game ${requirements.games.required} times (${requirements.games.current}/${requirements.games.required})`,
            }[k])).join('; ') + '.',
        });
    }

    // ── balance ──
    if ((user.wtcBalance || 0) < wtcAmount) {
        return res.status(400).json({ ok: false, error: 'insufficient_balance', message: `You need ${wtcAmount.toLocaleString()} TXH COIN to withdraw this amount.` });
    }

    // ── referral gate ──
    // The first FREE_WITHDRAWALS_BEFORE_REFERRAL_GATE withdrawals need no valid
    // referral but are capped at FREE_WITHDRAW_MAX_WTC (gross, before fees).
    // After that, valid referrals are required in proportion to the amount.
    const isFirstWithdraw = (user.withdrawalCount || 0) === 0;
    const isFreePhase = (user.withdrawalCount || 0) < FREE_WITHDRAWALS_BEFORE_REFERRAL_GATE;
    const willConsumeReferral = !isFreePhase;
    if (isFreePhase && wtcAmount > FREE_WITHDRAW_MAX_WTC) {
        return res.status(400).json({
            ok: false, error: 'first_withdraw_cap',
            firstWithdrawMaxWtc: FREE_WITHDRAW_MAX_WTC, firstWithdrawMaxUsd: FREE_WITHDRAW_MAX_USD,
            message: `Maximum withdrawal is ${FREE_WITHDRAW_MAX_WTC.toLocaleString()} TXH COIN ($${FREE_WITHDRAW_MAX_USD}) per withdrawal for your first ${FREE_WITHDRAWALS_BEFORE_REFERRAL_GATE} withdrawals. Lower the amount.`,
        });
    }
    const { grossUsd, netUsd } = calcNetUsd(wtcAmount, await getWdSettings(db));
    const referralsNeeded = willConsumeReferral ? requiredReferralsForUsd(grossUsd) : 0;
    const validAvailable = Math.max(0, (user.validReferralCount || 0) - (user.usedValidReferrals || 0));
    if (willConsumeReferral && validAvailable < referralsNeeded) {
        return res.status(400).json({
            ok: false, error: 'referral_required',
            validReferralsAvailable: validAvailable, validReferralsNeeded: referralsNeeded,
            message: `After ${FREE_WITHDRAWALS_BEFORE_REFERRAL_GATE} withdrawals, valid referrals are required: 1 per every $${WITHDRAW_USD_PER_VALID_REFERRAL} withdrawn. This withdrawal needs ${referralsNeeded}, you have ${validAvailable}. Invite friends and wait for them to complete all referral steps.`,
        });
    }

    // Used to undo the gate update below if saving the request fails afterwards.
    const undoOps = {
        $inc: { wtcBalance: wtcAmount, withdrawalCount: -1 },
        $set: { withdrawPending: false },
    };
    if (willConsumeReferral) undoOps.$inc.usedValidReferrals = -referralsNeeded;
    undoOps.$unset = { withdrawGate: '' };
    // games baseline: the plays this withdrawal consumed are handed back if the request is never saved
    const gamesBasePrev = requirements.baselineMissing
        ? { spin: requirements.gamesTotals.spin, arrow: requirements.gamesTotals.arrow }
        : (user.withdrawGamesBase ? { spin: Number(user.withdrawGamesBase.spin) || 0, arrow: Number(user.withdrawGamesBase.arrow) || 0 } : { spin: 0, arrow: 0 });
    undoOps.$set.withdrawGamesBase = gamesBasePrev;
    // legacy single-wallet fields are only written when the user has none yet (kept for older code paths)
    const setLegacyLock = !hasSavedDetails && !user.lockedWalletMethod;
    if (!hasSavedDetails) undoOps.$unset[`withdrawDetails.${method}`] = '';
    if (setLegacyLock) { undoOps.$unset.lockedWalletMethod = ''; undoOps.$unset.lockedWalletAddress = ''; }

    const updateOps = {
        $inc: { wtcBalance: -wtcAmount, withdrawalCount: 1 },
        // FIX F-15: written in the SAME atomic update as the deduction. If the function is killed (timeout / crash)
        // before the withdrawal document is saved, recoverOrphanedGate() can refund exactly this deduction.
        $set: {
            withdrawPending: true,
            withdrawGate: { at: new Date(), amount: wtcAmount, referralUsed: willConsumeReferral ? referralsNeeded : 0, walletLocked: setLegacyLock, detailsSavedMethod: hasSavedDetails ? null : method, gamesBasePrev },
            // the next withdrawal's game requirement (Spin 4/4 + Arrow 4/4) counts only plays made AFTER this one
            withdrawGamesBase: { spin: requirements.gamesTotals.spin, arrow: requirements.gamesTotals.arrow, at: new Date() },
        },
    };
    if (willConsumeReferral) updateOps.$inc.usedValidReferrals = referralsNeeded;
    // Save this method's details on its first successful withdrawal (not a "change": changesUsed starts at 0).
    if (!hasSavedDetails) {
        updateOps.$set[`withdrawDetails.${method}`] = { value: details, changesUsed: 0, savedAt: new Date() };
        if (setLegacyLock) {
            updateOps.$set.lockedWalletMethod = method;
            updateOps.$set.lockedWalletAddress = details;
        }
    }

    // ── ATOMIC GATE ──
    // Balance, today's-reset boundary, pending flag and
    // referral availability are all re-verified in this single update, so a
    // double-tap or a Bangladesh-midnight reset between the reads above and
    // this write cannot slip a withdrawal through.
    const detailsKey = `withdrawDetails.${method}.value`;
    const gate = await users.findOneAndUpdate(
        {
            _id: id,
            // the details we validated above must still be the stored ones (a change_details running in parallel can't slip in between)
            ...(hasSavedDetails ? { [detailsKey]: details } : { [detailsKey]: { $exists: false } }),
            isBanned: { $ne: true },
            wtcBalance: { $gte: wtcAmount },
            lastResetDate: today,
            withdrawPending: { $ne: true },
            $expr: {
                $and: [
                    ...(willConsumeReferral ? [{
                        $gte: [
                            { $subtract: [{ $ifNull: ['$validReferralCount', 0] }, { $ifNull: ['$usedValidReferrals', 0] }] },
                            referralsNeeded,
                        ],
                    }] : []),
                    // account-age gate: first withdrawal only (re-verified atomically)
                    ...(isFirstWithdraw ? [{ $lte: [{ $toLong: '$createdAt' }, Date.now() - MIN_ACCOUNT_AGE_MS] }] : []),
                ],
            },
        },
        updateOps,
        { returnDocument: 'after' }
    );

    if (!gate) {
        const stillPending = await users.findOne({ _id: id }, { projection: { withdrawPending: 1 } });
        if (stillPending?.withdrawPending) {
            return res.status(409).json({
                ok: false, error: 'withdraw_already_pending',
                message: 'You already have a withdrawal request being processed. Please wait for it to be approved or rejected before submitting another.',
            });
        }
        return res.status(409).json({
            ok: false, error: 'gate_failed',
            message: 'Could not process the withdrawal — your balance, ad/task progress, or referral status may have changed. Please refresh and try again.',
        });
    }

    const withdrawals = db.collection('withdrawals');
    const withdrawDoc = {
        userId: id,
        username: verified.user.username || null,
        method,
        details,
        wtcAmount,
        grossUsd,
        cashAmount: netUsd,          // api/bot.js reads this name in the admin/approve/reject messages
        currency: methodConfig.currency,
        // How many valid referrals this withdrawal used (0 = none). Refunded on reject.
        referralConsumed: willConsumeReferral ? referralsNeeded : 0,
        gamesBasePrev, // returned to the user (users.withdrawGamesBase) if this request is rejected — see api/bot.js
        status: 'pending',
        createdAt: new Date(),
        // Recorded now for the audit trail; the commission itself is only paid
        // on approval (see finalizeWithdrawal in api/bot.js).
        referrerId: user.referredBy || null,
        referrerCommissionPaid: 0,
    };
    // Previous withdrawal (looked up BEFORE inserting this one) for the admin message.
    const prevWithdraw = await withdrawals.find({ userId: id }).sort({ createdAt: -1 }).limit(1).next();
    try { withdrawDoc.serial = await nextWithdrawSerial(db); } catch { /* cosmetic only */ }
    let inserted;
    try {
        inserted = await withdrawals.insertOne(withdrawDoc);
    } catch (e) {
        // The balance was already deducted by the gate above — put everything back
        // so the user is not charged for a request that was never saved.
        console.error('withdraw insert failed, rolling back:', e.message);
        await users.updateOne({ _id: id }, undoOps).catch(err => console.error('withdraw rollback failed:', err.message));
        return res.status(500).json({ ok: false, error: 'withdraw_save_failed', message: 'Could not save your withdrawal request. Your balance was not charged — please try again.' });
    }

    await users.updateOne({ _id: id }, { $unset: { withdrawGate: '' } }).catch(() => {}); // saved → nothing to recover
    // 🎮 admin Game Stats: this request is saved → the previous window is shown below (2nd+ request) and then deleted; a fresh one starts.
    const prevGameStats = (user.withdrawalCount || 0) >= 1 ? user.gameStats : null;
    await resetGameStats(db, id);

    if (ADMIN_ID) {
        const [paid] = await withdrawals.aggregate([
            { $match: { userId: id, status: 'approved' } },
            { $group: { _id: null, n: { $sum: 1 }, usd: { $sum: '$cashAmount' } } },
        ]).toArray().catch(() => []);
        const adminText =
            `💸 <b>New Withdraw Request ${wdNo(withdrawDoc)}</b>\n\n` +
            `📆 Joined: <b>${user.createdAt ? fmtBDDateTime(user.createdAt) : 'unknown'}</b>\n` +
            `💸 Total paid: <b>${paid ? `${paid.n}× · $${paid.usd.toFixed(2)}` : 'none yet'}</b>\n` +
            `👤 User: <code>${id}</code>${verified.user.username ? ' (@' + escHtml(verified.user.username) + ')' : ''}\n` +
            `🪙 TXH COIN: <b>${wtcAmount.toLocaleString()}</b>\n` +
            `💰 Amount: <b>$${netUsd.toFixed(4)} ${methodConfig.currency}</b>\n` +
            `📤 Method: <b>${methodConfig.label}</b>\n` +
            `📍 Address: <code>${escHtml(details)}</code>\n` +
            `📊 Total withdrawals so far: <b>${user.withdrawalCount || 0}</b>\n` +
            `🕒 Last withdraw: <b>${prevWithdraw ? `${fmtBDDateTime(prevWithdraw.createdAt)} — ${(prevWithdraw.wtcAmount || 0).toLocaleString()} TXH COIN (${prevWithdraw.status})` : 'Never (first withdrawal)'}</b>\n` +
            `👥 Total referrals: <b>${user.referralCount || 0}</b>\n` +
            ((user.withdrawalCount || 0) >= 1 ? `\n🎮 <b>Games since previous withdraw</b>\n${gameStatsText(prevGameStats)}\n\n` : '') +
            (user.suspicious ? `⚠️ <b>SUSPICIOUS</b> — ${escHtml(user.suspiciousReason || 'ad reward without a valid 7 s watch')} (${user.suspiciousCount || 1}×)\n` : '') +
            `📅 ${fmtBDDateTime(withdrawDoc.createdAt)}\n` +
            `🆔 Request: <code>${inserted.insertedId}</code>`;
        // The message_id is stored on the withdrawal so the wrong-address flow can edit
        // this admin message later, from the user's chat.
        try {
            const sent = await tgSend(ADMIN_ID, adminText, { reply_markup: { inline_keyboard: [
                [{ text: '✅ Approve', callback_data: `wd_approve_${inserted.insertedId}` },
                 { text: '❌ Reject', callback_data: `wd_reject_${inserted.insertedId}` }],
                ...(method === 'tonkeeper' ? [[{ text: '💎 Pay in Tonkeeper', url: `https://app.tonkeeper.com/transfer/${encodeURIComponent(details)}?jetton=${USDT_MASTER}&amount=${Math.round(netUsd * 1e6)}` }]] : []),
                [{ text: '⚠️ Wrong Address', callback_data: `wd_wrongaddr_${inserted.insertedId}` }],
                // For scripted withdraw spam: bans the user and wipes their whole
                // balance (wd_banscam_ handler in api/bot.js).
                [{ text: '🚫 Ban & Wipe (Scam)', callback_data: `wd_banscam_${inserted.insertedId}` }],
            ] } });
            if (sent?.ok && sent.result?.message_id) {
                await withdrawals.updateOne(
                    { _id: inserted.insertedId },
                    { $set: { adminMsgChatId: ADMIN_ID, adminMsgId: sent.result.message_id } }
                );
            }
        } catch { /* non-blocking — the request is still saved even if this notification fails */ }
    }

    await checkWithdrawBurst(db);
    return res.status(200).json({
        ok: true,
        withdrawId: inserted.insertedId,
        wtcAmount, netUsd,
        newWtcBalance: gate.wtcBalance,
        status: 'pending',
    });
}

// ── POST action=change_details — change a saved Binance UID / Tonkeeper address ──
// Max MAX_WITHDRAW_DETAIL_CHANGES per method, counted in the database (see lib/withdrawDetails.js).
async function handleChangeDetails(req, res, db, id) {
    if (await walletTaken(db, id, String(req.body?.method), req.body?.details)) return res.status(403).json(WALLET_IN_USE);
    const r = await changeWithdrawDetails(db, id, req.body?.method, req.body?.details);
    if (!r.ok) {
        const { status, ...body } = r;
        return res.status(status || 400).json({ ok: false, ...body });
    }
    const { ok, ...rest } = r;
    return res.status(200).json({ ok: true, ...rest, method: req.body.method });
}

// FIX F-15: a withdrawal is "balance deducted + flag set" (one atomic update) followed by "save the request".
// If the server dies between the two, the user would be stuck with withdrawPending=true, a deducted balance and
// no request for the admin to act on. After a grace period this puts back exactly what the gate took. It is
// idempotent (the filter pins withdrawGate.at) and it never refunds when a request was in fact saved.
const ORPHAN_GRACE_MS = 2 * 60 * 1000;
export async function recoverOrphanedGate(db, user) {
    const g = user?.withdrawGate;
    if (!user?.withdrawPending || !g?.at || Date.now() - new Date(g.at).getTime() < ORPHAN_GRACE_MS) return user;
    const users = db.collection('users');
    const saved = await db.collection('withdrawals').findOne({ userId: String(user._id), createdAt: { $gte: new Date(g.at) } }, { projection: { _id: 1 } });
    if (saved) { await users.updateOne({ _id: user._id }, { $unset: { withdrawGate: '' } }); return { ...user, withdrawGate: undefined }; }
    const undo = { $inc: { wtcBalance: g.amount, withdrawalCount: -1 }, $set: { withdrawPending: false }, $unset: { withdrawGate: '' } };
    if (g.referralUsed) undo.$inc.usedValidReferrals = -g.referralUsed;
    if (g.walletLocked) { undo.$unset.lockedWalletMethod = ''; undo.$unset.lockedWalletAddress = ''; }
    if (isWithdrawMethod(g.detailsSavedMethod)) undo.$unset[`withdrawDetails.${g.detailsSavedMethod}`] = '';
    if (g.gamesBasePrev) undo.$set.withdrawGamesBase = g.gamesBasePrev;
    const r = await users.updateOne({ _id: user._id, withdrawPending: true, 'withdrawGate.at': g.at }, undo);
    if (r.modifiedCount) console.warn(`withdraw: recovered orphaned gate for user ${user._id} (${g.amount} refunded)`);
    return await users.findOne({ _id: user._id }) || user;
}

async function handlerImpl(req, res) {
    // 🛡️ Server Guard (3 layers) — runs BEFORE any DB connection
    if (await guard(req, res)) return;

    const { db } = await connectToDatabase();

    if (req.method === 'GET') {
        const { action } = req.query;
        if (action === 'status') return handleStatus(req, res, db);
        if (action === 'history') return handleHistory(req, res, db);
        return res.status(400).json({ ok: false, error: 'unknown_action' });
    }

    if (req.method === 'POST') {
        return handleCreate(req, res, db);
    }

    return res.status(405).json({ ok: false, error: 'method_not_allowed' });
        }

// FIX F-16: safety net — an unexpected error (e.g. the database being unreachable on the free tier) now returns a
// clean JSON 500 instead of a platform crash page; nothing internal is sent to the client.
export default async function handler(req, res) {
    try {
        return await handlerImpl(req, res);
    } catch (e) {
        console.error('withdraw handler error:', e?.message);
        if (!res.headersSent) return res.status(500).json({ ok: false, error: 'server_error' });
    }
}
