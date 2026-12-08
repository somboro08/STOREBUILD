import { config } from '../config.js';
import { notice } from '../core.js';
import { HttpError, str } from '../util.js';
import { ACC, owed } from './ledger.js';

export const getMerchant = async (q, channelId) => (await q.query('SELECT * FROM merchant_accounts WHERE channel_id=$1', [channelId])).rows[0];

export async function isMerchantActive(q, channelId) {
  const m = await getMerchant(q, channelId);
  return !!m && m.status === 'active';
}

export async function ownedChannel(q, channelId, user) {
  const c = (await q.query('SELECT * FROM channels WHERE id=$1', [str(channelId, 80)])).rows[0];
  if (!c) throw new HttpError(404, 'Boutique introuvable', 'channel_not_found');
  if (c.owner_id !== user.id) throw new HttpError(403, "Ce n'est pas ta boutique", 'forbidden');
  return c;
}

/** Activation (facultative) du paiement en ligne pour une boutique : crée sa caisse. */
export async function activateMerchant(q, user, { channelId, legalName }) {
  const c = await ownedChannel(q, channelId, user);
  const name = str(legalName, 120).trim();
  if (name.length < 3) throw new HttpError(400, "Indique le nom légal de l'activité ou du titulaire", 'legal_name_required');
  const ex = await getMerchant(q, c.id);
  if (ex) return ex;
  const status = config.merchantAutoApprove ? 'active' : 'pending_review';
  await q.query("INSERT INTO merchant_accounts (channel_id, status, legal_name, kyc_level, approved_at) VALUES ($1,$2,$3,1, CASE WHEN $2='active' THEN now() ELSE NULL END)", [c.id, status, name]);
  await notice(q, user.id, `Paiement activé pour ${c.name}`, status === 'active' ? 'Ta caisse est prête.' : 'Ta demande est en cours de vérification.');
  return getMerchant(q, c.id);
}

export async function merchantSummary(q, channelId) {
  const m = await getMerchant(q, channelId);
  if (!m) return { channelId, status: 'inactive', available: 0, pending: 0, totalReceived: 0, totalPaidOut: 0 };
  const received = Number((await q.query("SELECT COALESCE(SUM(amount),0)::bigint AS s FROM settlements WHERE channel_id=$1 AND status <> 'refunded'", [channelId])).rows[0].s);
  const paid = Number((await q.query("SELECT COALESCE(SUM(amount),0)::bigint AS s FROM merchant_payouts WHERE channel_id=$1 AND status IN ('requested','processing','succeeded')", [channelId])).rows[0].s);
  return {
    channelId, status: m.status, legalName: m.legal_name, kycLevel: m.kyc_level, suspendedReason: m.suspended_reason,
    available: await owed(q, ACC.available(channelId)), pending: await owed(q, ACC.pending(channelId)), totalReceived: received, totalPaidOut: paid,
    limits: { minPayout: config.minPayout, payoutFeeRate: config.payoutFeeRate, payoutFeeMin: config.payoutFeeMin, dailyPayoutLimit: config.payoutDailyLimit, fundsHoldHours: config.fundsHoldHours },
  };
}

const LABELS = { payment: 'Paiement reçu', release: 'Fonds disponibles', refund: 'Remboursement client', payout: 'Retrait', payout_failed: 'Retrait échoué : fonds restitués' };

/** Relevé de la caisse (le plus récent d'abord). */
export async function statement(q, channelId, limit = 100) {
  const rows = (
    await q.query(
      `SELECT e.account, e.amount, t.kind, t.ref, t.created_at, t.id AS txn FROM ledger_entries e JOIN ledger_txns t ON t.id=e.txn_id
       WHERE e.account IN ($1,$2) ORDER BY e.id DESC LIMIT $3`,
      [ACC.available(channelId), ACC.pending(channelId), limit],
    )
  ).rows;
  return rows.map((r) => ({
    id: `${r.txn}:${r.account.endsWith('pending') ? 'p' : 'a'}`, kind: r.kind, label: LABELS[r.kind] || r.kind, ref: r.ref,
    bucket: r.account.endsWith('pending') ? 'pending' : 'available', amount: -Number(r.amount), date: new Date(r.created_at).toISOString(),
  }));
}
