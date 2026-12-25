// FILE PATH: lib/dbHealth.js
// 🗄 Database Health (admin bot): shows how full the free MongoDB (512 MB) is and PROVES whether the TTL auto-delete works.
// "Overdue" = documents that should already have been deleted by their TTL index. If that number is not 0 the TTL is NOT working.
// 🔧 Fix = repairs the TTL indexes only (never touches your data directly). Keep TTL_SPECS in sync with api/ops.js (index setup).
const DAY = 86400;
export const FREE_LIMIT_MB = 512;

const spec = (col, key, secs, partial) => ({ col, key, secs, partial, lazy: true,
  label: `${col}.${key}`, overdue: (t) => ({ ...partial, [key]: { $lt: t(secs) } }) });
export const TTL_SPECS = [
  spec('users', 'bannedAt', 5184000, {isBanned:true}),
  spec('withdrawals', 'processedAt', 7776000, {status:'rejected'}),
  spec('fingerprints', 'lastSeenAt', 15552000),
  spec('ipRegistry', 'lastSeenAt', 10368000),
  spec('promos', 'expiresAt', 0),
  spec('gifts', 'claimedAt', 2592000, {status:'claimed'}),
  spec('gifts', 'createdAt', 15552000, {status:'pending'}),
  spec('tasks', 'completedAt', 432000, {isUserCreated:true}),
  spec('taskCreateOrders', 'expiresAt', 3600, {status:'pending'}),
  spec('taskCreateOrders', 'expiredAt', 2592000, {status:'expired'}),
  spec('broadcastJobs', 'finishedAt', 2592000, {status:'done'}),
  spec('adminState', 'updatedAt', 3600),
  spec('spinLogs', 'createdAt', 2592000),
  spec('adCompletions', 'createdAt', 259200),
  spec('suspiciousLog', 'createdAt', 5184000),
  spec('gigaDailyLogs', 'createdAt', 2592000),
  spec('adMissionLogs', 'createdAt', 2592000),
  spec('dailyClaims', 'createdAt', 5184000),
  spec('miniBotLogs', 'createdAt', 2592000),
  spec('miniBotAdProofs', 'at', 604800),
  spec('arrowAdProofs', 'at', 604800),
  spec('miniBotRewards', 'at', 2592000),
  spec('arrowRewards', 'at', 2592000),
  spec('referralRewardLog', 'at', 5184000),
  spec('rateLimits', 'expireAt', 0),
  spec('rateBlocks', 'expireAt', 0),
  spec('botUpdates', 'expireAt', 0),
  spec('botLocks', 'expireAt', 0),
  spec('botVelocity', 'expireAt', 0),
  spec('socialBonuses', 'purgeAt', 0),
  spec('socialBonusSeen', 'purgeAt', 0),
  spec('socialBonusKeys', 'purgeAt', 0),
];
// models/schema.js gives promos a 24h grace, api/ops.js gives 0: both are valid, so Fix never shortens it.
TTL_SPECS.find((s) => s.col === 'promos').alsoOk = DAY;

const same = (a, b) => JSON.stringify(a || null) === JSON.stringify(b || null);

// pure: what is the state of ONE TTL index?  → 'ok' | 'missing' | 'no_ttl' | 'wrong'
export function judgeIndex(spec, indexes) {
  const ix = (indexes || []).find((i) => Object.keys(i.key || {}).length === 1 && i.key[spec.key] === 1);
  if (!ix) return { state: 'missing' };
  if (ix.expireAfterSeconds == null) return { state: 'no_ttl', name: ix.name };
  if ((ix.expireAfterSeconds !== spec.secs && ix.expireAfterSeconds !== spec.alsoOk) || !same(ix.partialFilterExpression, spec.partial)) return { state: 'wrong', name: ix.name, has: ix.expireAfterSeconds };
  return { state: 'ok', name: ix.name };
}

const mb = (n) => (n / 1048576);
const fmtMb = (n) => (mb(n) >= 10 ? mb(n).toFixed(0) : mb(n).toFixed(1)) + ' MB';

export async function dbHealthReport(db) {
  const now = Date.now();
  const t = (secs) => new Date(now - secs * 1000 - 2 * 3600 * 1000);   // 2 hours of grace for MongoDB's 60-second TTL sweeper
  const lines = [];
  let bad = 0;

  // storage
  let used = 0;
  try {
    const st = await db.command({ dbStats: 1 });
    used = (st.storageSize || 0) + (st.indexSize || 0);
    const pct = Math.round((100 * mb(used)) / FREE_LIMIT_MB);
    lines.push(`💾 <b>Storage:</b> ${fmtMb(used)} of ${FREE_LIMIT_MB} MB (<b>${pct}%</b>) ${pct >= 80 ? '🔴' : pct >= 50 ? '🟡' : '🟢'}\n<i>data ${fmtMb(st.storageSize || 0)} · indexes ${fmtMb(st.indexSize || 0)}</i>`);
  } catch (e) { lines.push('💾 Storage: could not read (' + String(e.message).slice(0, 60) + ')'); }

  // biggest collections
  const names = [...new Set(['users', 'withdrawals', ...TTL_SPECS.map((s) => s.col)])];
  const sizes = [];
  for (const n of names) {
    try { const s = await db.command({ collStats: n }); sizes.push({ n, size: (s.storageSize || 0) + (s.totalIndexSize || 0), count: s.count || 0 }); } catch { /* collection does not exist yet */ }
  }
  sizes.sort((a, b) => b.size - a.size);
  if (sizes.length) lines.push('📚 <b>Biggest:</b>\n' + sizes.slice(0, 5).map((s) => `• ${s.n}: ${fmtMb(s.size)} · ${s.count.toLocaleString('en')} docs`).join('\n'));

  // TTL health
  const ttl = [];
  for (const sp of TTL_SPECS) {
    let st = { state: 'missing' }, over = 0, note = '';
    try {
      const idx = await db.collection(sp.col).listIndexes().toArray();
      st = judgeIndex(sp, idx);
    } catch { st = { state: sp.lazy ? 'lazy' : 'missing' }; }
    try { over = await db.collection(sp.col).countDocuments(sp.overdue(t)); } catch { /* ignore */ }
    let icon = '✅';
    if (st.state === 'lazy') { icon = '⚪'; note = 'not created yet (made on first use)'; }
    else if (st.state === 'missing') { icon = '❌'; note = sp.lazy ? 'missing (made on first use)' : 'index missing'; if (!sp.lazy) bad++; }
    else if (st.state === 'no_ttl') { icon = '❌'; note = 'index exists but has NO auto-delete'; bad++; }
    else if (st.state === 'wrong') { icon = '⚠️'; note = `wrong time (${Math.round((st.has || 0) / DAY)}d)`; bad++; }
    if (over > 0) { icon = '🔴'; note = `${over.toLocaleString('en')} overdue, should already be deleted` + (note ? ' · ' + note : ''); bad++; }
    ttl.push(`${icon} ${sp.label}${note ? ' — ' + note : ''}`);
  }
  lines.push('🧹 <b>TTL auto-delete</b>\n' + ttl.join('\n'));
  lines.push(bad === 0
    ? '🟢 <b>TTL is working.</b> Nothing overdue, every index is correct.'
    : `🔴 <b>${bad} problem(s).</b> Tap 🔧 Fix TTL indexes, then 🔄 Refresh after a few minutes.`);
  return { text: '🗄 <b>Database Health</b>\n\n' + lines.join('\n\n'), bad, usedMb: mb(used) };
}

// repair: create / retime / recreate the TTL indexes. Only indexes are touched.
export async function repairTtl(db) {
  const out = [];
  for (const sp of TTL_SPECS) {
    try {
      const col = db.collection(sp.col);
      let idx = [];
      try { idx = await col.listIndexes().toArray(); } catch { if (sp.lazy) { out.push(`⚪ ${sp.col}.${sp.key}: skipped (no collection yet)`); continue; } }
      const j = judgeIndex(sp, idx);
      const opts = { expireAfterSeconds: sp.secs, ...(sp.partial ? { partialFilterExpression: sp.partial } : {}) };
      if (j.state === 'ok') { out.push(`✅ ${sp.col}.${sp.key}: already correct`); continue; }
      if (j.state === 'wrong' && same(idx.find((i) => i.name === j.name)?.partialFilterExpression, sp.partial)) {
        await db.command({ collMod: sp.col, index: { name: j.name, expireAfterSeconds: sp.secs } });
        out.push(`🔧 ${sp.col}.${sp.key}: time corrected`); continue;
      }
      if (j.state === 'wrong' || j.state === 'no_ttl') await col.dropIndex(j.name);
      await col.createIndex({ [sp.key]: 1 }, opts);
      out.push(`🔧 ${sp.col}.${sp.key}: ${j.state === 'missing' ? 'created' : 'recreated'}`);
    } catch (e) { out.push(`❌ ${sp.col}.${sp.key}: ${String(e.message).slice(0, 80)}`); }
  }
  return out;
}

// ctx: { db, chatId, msgId, send, edit, backKb }  → true = handled
export async function handleDbHealthCallback(data, ctx) {
  const { db, chatId, msgId, edit, backKb } = ctx;
  const kb = (bad) => ({ inline_keyboard: [
    ...(bad ? [[{ text: '🔧 Fix TTL indexes', callback_data: 'dbh_fix' }]] : []),
    [{ text: '🔄 Refresh', callback_data: 'a_dbh' }],
    ...backKb.inline_keyboard,
  ] });
  if (data === 'a_dbh') {
    await edit(chatId, msgId, '🗄 Checking the database...');
    const r = await dbHealthReport(db);
    await edit(chatId, msgId, r.text, { reply_markup: kb(r.bad) });
    return true;
  }
  if (data === 'dbh_fix') {
    await edit(chatId, msgId, '🔧 Repairing TTL indexes...');
    const out = await repairTtl(db);
    await edit(chatId, msgId, `🔧 <b>TTL repair</b>\n\n${out.join('\n')}\n\n<i>MongoDB deletes old data within a few minutes after this. Tap Refresh later.</i>`, { reply_markup: kb(false) });
    return true;
  }
  return false;
    }
