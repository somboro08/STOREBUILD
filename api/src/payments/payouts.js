import { checkCode, requestCode } from '../auth.js';
import { config } from '../config.js';
import { notice, uid } from '../core.js';
import { db, tx } from '../db.js';
import { HttpError, int, normalizePhone, str } from '../util.js';
import { failureInfo, PspError } from './errors.js';
import { ACC, owed, post } from './ledger.js';
import { ownedChannel } from './merchants.js';
import { pspCall } from './psp.js';
import { NETWORKS } from './intents.js';

const mask = (s) => (s ? `${'•'.repeat(Math.max(0, String(s).length - 4))}${String(s).slice(-4)}` : '');

export const destinationJson = (d) => ({
  id: d.id, channelId: d.channel_id, kind: d.kind, network: d.network, holder: d.holder, status: d.status,
  phone: d.kind === 'mobile_money' ? mask(d.phone) : null, bankName: d.bank_name, account: d.kind === 'bank' ? mask(d.account_number) : null,
});
export const payoutJson = (p) => ({ id: p.id, channelId: p.channel_id, destinationId: p.destination_id, amount: p.amount, fee: p.fee, net: p.net, status: p.status, failure: p.failure_code ? failureInfo(p.failure_code) : null, date: new Date(p.created_at).toISOString() });

/** Ajoute un compte de retrait. Mobile money : code de vérification envoyé par SMS au numéro. Banque : validation par l'administration. */
export async function addDestination(user, channelId, b) {
  let smsTo = null;
  const out = await tx(async (q) => {
    const c = await ownedChannel(q, channelId, user);
    if (!(await q.query("SELECT 1 FROM merchant_accounts WHERE channel_id=$1 AND status='active'", [c.id])).rows.length) throw new HttpError(409, "Active d'abord le paiement pour cette boutique", 'merchant_inactive');
    if (Number((await q.query("SELECT count(*)::int AS n FROM payout_destinations WHERE channel_id=$1 AND status <> 'disabled'", [c.id])).rows[0].n) >= 5) throw new HttpError(409, 'Maximum 5 comptes de retrait', 'too_many_destinations');
    const holder = str(b.holder, 120).trim();
    if (holder.length < 3) throw new HttpError(400, 'Nom du titulaire obligatoire', 'holder_required');
    const id = uid('dest');
    if (b.kind === 'mobile_money') {
      const network = str(b.network, 30);
      const phone = normalizePhone(b.phone);
      if (!NETWORKS.includes(network) || phone.length < 8) throw new HttpError(400, 'Numéro ou opérateur invalide', 'invalid_destination');
      await q.query("INSERT INTO payout_destinations (id, channel_id, kind, network, phone, holder) VALUES ($1,$2,'mobile_money',$3,$4,$5)", [id, c.id, network, phone, holder]);
      smsTo = phone; // SMS envoyé après la transaction (pas d'appel à la base pendant qu'elle est ouverte)
    } else if (b.kind === 'bank') {
      const account = str(b.accountNumber, 40).replace(/\s/g, '');
      if (account.length < 8) throw new HttpError(400, 'Numéro de compte invalide', 'invalid_destination');
      await q.query("INSERT INTO payout_destinations (id, channel_id, kind, bank_name, account_number, holder, status, verified_at) VALUES ($1,$2,'bank',$3,$4,$5,$6, CASE WHEN $6='active' THEN now() ELSE NULL END)", [id, c.id, str(b.bankName, 80), account, holder, config.merchantAutoApprove ? 'active' : 'pending_review']);
    } else throw new HttpError(400, 'Type de compte inconnu', 'invalid_destination');
    return destinationJson((await q.query('SELECT * FROM payout_destinations WHERE id=$1', [id])).rows[0]);
  });
  if (smsTo) await requestCode(smsTo);
  return out;
}

export async function verifyDestination(user, channelId, destId, code) {
  const c = await ownedChannel(db, channelId, user);
  const d = (await db.query('SELECT * FROM payout_destinations WHERE id=$1 AND channel_id=$2', [destId, c.id])).rows[0];
  if (!d) throw new HttpError(404, 'Compte introuvable', 'destination_not_found');
  if (d.status === 'active') return destinationJson(d);
  if (d.kind !== 'mobile_money' || d.status !== 'pending_verification') throw new HttpError(409, 'Vérification impossible', 'invalid_state');
  await checkCode(d.phone, code);
  await db.query("UPDATE payout_destinations SET status='active', verified_at=now() WHERE id=$1", [d.id]);
  return destinationJson((await db.query('SELECT * FROM payout_destinations WHERE id=$1', [d.id])).rows[0]);
}

/** Demande de retrait : la caisse est verrouillée pendant la vérification du solde (pas de double retrait), fonds réservés immédiatement. */
export async function requestPayout(user, channelId, { destinationId, amount }) {
  const amt = int(amount, 1, 1_000_000_000);
  const created = await tx(async (q) => {
    const c = await ownedChannel(q, channelId, user);
    const m = (await q.query('SELECT * FROM merchant_accounts WHERE channel_id=$1 FOR UPDATE', [c.id])).rows[0];
    if (!m || m.status !== 'active') throw new HttpError(409, "La caisse n'est pas active", 'merchant_inactive');
    const d = (await q.query('SELECT * FROM payout_destinations WHERE id=$1 AND channel_id=$2', [str(destinationId, 80), c.id])).rows[0];
    if (!d || d.status !== 'active') throw new HttpError(403, 'Compte de retrait non vérifié', 'destination_not_verified');
    if (config.destinationCooldownHours > 0 && Date.now() - new Date(d.verified_at).getTime() < config.destinationCooldownHours * 3600_000) throw new HttpError(403, 'Compte récent : retrait possible après le délai de sécurité', 'destination_cooldown');
    if (amt < config.minPayout) throw new HttpError(400, `Retrait minimum : ${config.minPayout} FCFA`, 'below_minimum');
    const today = Number((await q.query("SELECT COALESCE(SUM(amount),0)::bigint AS s FROM merchant_payouts WHERE channel_id=$1 AND status IN ('requested','processing','succeeded') AND created_at > now() - interval '24 hours'", [c.id])).rows[0].s);
    if (today + amt > config.payoutDailyLimit) throw new HttpError(409, 'Plafond journalier de retrait atteint', 'daily_limit_exceeded');
    const dup = (await q.query("SELECT id FROM merchant_payouts WHERE channel_id=$1 AND destination_id=$2 AND amount=$3 AND status IN ('requested','processing') AND created_at > now() - interval '60 seconds'", [c.id, d.id, amt])).rows[0];
    if (dup) throw new HttpError(409, 'Un retrait identique vient d\'être demandé', 'duplicate_payout', { payoutId: dup.id });
    const available = await owed(q, ACC.available(c.id));
    if (amt > available) throw new HttpError(400, 'Solde disponible insuffisant', 'insufficient_balance', { available });
    const fee = Math.max(config.payoutFeeMin, Math.round(amt * config.payoutFeeRate));
    const net = amt - fee;
    if (net <= 0) throw new HttpError(400, 'Montant trop faible après frais', 'below_minimum');
    const id = uid('po');
    await q.query('INSERT INTO merchant_payouts (id, channel_id, destination_id, amount, fee, net, requested_by) VALUES ($1,$2,$3,$4,$5,$6,$7)', [id, c.id, d.id, amt, fee, net, user.id]);
    await post(q, { id: `payout:${id}`, kind: 'payout', ref: id, entries: [{ account: ACC.available(c.id), amount: amt }, { account: ACC.payout, amount: -net }, { account: ACC.revenue, amount: -fee }] });
    await notice(q, user.id, 'Retrait demandé', `${net} FCFA (frais ${fee} FCFA)`);
    return id;
  });
  await processPayout(created).catch(() => {});
  return (await db.query('SELECT * FROM merchant_payouts WHERE id=$1', [created])).rows[0];
}

async function applyPayoutOutcome(q, p, o) {
  if (['succeeded', 'failed'].includes(p.status)) return; // état final : jamais modifié
  if (o.status === 'succeeded') {
    await post(q, { id: `payout_ok:${p.id}`, kind: 'payout_ok', ref: p.id, entries: [{ account: ACC.payout, amount: p.net }, { account: ACC.psp, amount: -p.net }] });
    await q.query("UPDATE merchant_payouts SET status='succeeded', psp_ref=COALESCE($2,psp_ref), completed_at=now() WHERE id=$1", [p.id, o.pspRef || null]);
    const ch = (await q.query('SELECT owner_id FROM channels WHERE id=$1', [p.channel_id])).rows[0];
    if (ch) await notice(q, ch.owner_id, 'Retrait effectué', `${p.net} FCFA envoyés.`);
  } else if (o.status === 'failed') {
    // échec confirmé par le prestataire : les fonds retournent dans la caisse
    await post(q, { id: `payout_fail:${p.id}`, kind: 'payout_failed', ref: p.id, entries: [{ account: ACC.available(p.channel_id), amount: -p.amount }, { account: ACC.payout, amount: p.net }, { account: ACC.revenue, amount: p.fee }] });
    await q.query("UPDATE merchant_payouts SET status='failed', failure_code=$2, completed_at=now() WHERE id=$1", [p.id, failureInfo(o.failureCode).code]);
    const ch = (await q.query('SELECT owner_id FROM channels WHERE id=$1', [p.channel_id])).rows[0];
    if (ch) await notice(q, ch.owner_id, 'Retrait échoué', `${failureInfo(o.failureCode).message} Les fonds sont revenus dans ta caisse.`);
  } else {
    await q.query("UPDATE merchant_payouts SET status='processing', psp_ref=COALESCE($2,psp_ref) WHERE id=$1", [p.id, o.pspRef || null]);
  }
}

export async function applyPayoutWebhook(q, evt) {
  const p = (await q.query('SELECT * FROM merchant_payouts WHERE id=$1 FOR UPDATE', [evt.reference])).rows[0];
  if (!p) return false;
  await applyPayoutOutcome(q, p, { status: evt.type === 'payout.succeeded' ? 'succeeded' : 'failed', failureCode: evt.failureCode, pspRef: evt.pspRef });
  return true;
}

/** Envoie un retrait au prestataire (idempotent par référence). Une panne n'annule JAMAIS le retrait sans avoir vérifié chez le prestataire. */
export async function processPayout(id) {
  const p = (await db.query('SELECT * FROM merchant_payouts WHERE id=$1', [id])).rows[0];
  if (!p || !['requested', 'processing'].includes(p.status)) return;
  const d = (await db.query('SELECT * FROM payout_destinations WHERE id=$1', [p.destination_id])).rows[0];
  await db.query("UPDATE merchant_payouts SET attempts=attempts+1, next_attempt_at = now() + interval '2 minutes' WHERE id=$1", [id]);
  try {
    const r = p.psp_ref
      ? await pspCall((psp) => psp.payoutStatus(p.psp_ref))
      : await pspCall((psp) => psp.payout({ reference: p.id, amount: p.net, destination: { kind: d.kind, network: d.network, phone: d.phone, bank_name: d.bank_name, account_number: d.account_number, holder: d.holder } }));
    await tx((q) => applyPayoutOutcome(q, p, r));
  } catch (e) {
    if (e instanceof PspError && e.retryable && p.attempts + 1 < 8) return; // on réessaie plus tard
    const known = await pspCall((psp) => psp.findPayoutByReference?.(p.id)).catch(() => null);
    if (known) await tx((q) => applyPayoutOutcome(q, p, known));
    else if (!(e instanceof PspError) || p.attempts + 1 >= 8) await tx((q) => applyPayoutOutcome(q, p, { status: 'failed', failureCode: 'psp_error' })); // jamais parti : fonds restitués
  }
}

export async function processPayouts() {
  const due = (await db.query("SELECT id FROM merchant_payouts WHERE status IN ('requested','processing') AND next_attempt_at <= now() ORDER BY created_at LIMIT 50")).rows;
  for (const d of due) await processPayout(d.id);
  return due.length;
}
