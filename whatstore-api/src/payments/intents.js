import crypto from 'node:crypto';
import { config } from '../config.js';
import { holdStock, notice, resolveCart, uid } from '../core.js';
import { db, tx } from '../db.js';
import { HttpError, str } from '../util.js';
import { failureInfo, PspError } from './errors.js';
import { ACC, post } from './ledger.js';
import { isMerchantActive } from './merchants.js';
import { cancelUnpaidOrder, failOrder } from './orders.js';
import { pspCall } from './psp.js';
import { requestRefund } from './refunds.js';

export const NETWORKS = ['MTN MoMo', 'Moov Money', 'Celtiis Cash'];
const ACTIVE = ['requires_payment', 'processing'];
const evt = (q, id, type, data = {}) => q.query('INSERT INTO payment_events (intent_id, type, data) VALUES ($1,$2,$3::jsonb)', [id, type, JSON.stringify(data)]);
const mask = (p) => (p ? `${'•'.repeat(Math.max(0, p.length - 4))}${p.slice(-4)}` : '');

export function intentJson(it) {
  const f = it.failure_code ? failureInfo(it.failure_code) : null;
  return {
    id: it.id, status: it.status, amount: it.amount, currency: it.currency, orderRef: it.order_ref, network: it.network, phone: mask(it.phone),
    expiresAt: new Date(it.expires_at).toISOString(), failure: f ? { code: f.code, message: it.failure_message || f.message, retryable: f.retryable } : null,
    nextAction: ACTIVE.includes(it.status) ? 'confirm_on_phone' : null, review: it.review_reason || null,
  };
}

/** Empreinte du panier : deux demandes identiques du même client (double clic, nouvelle référence...) sont reconnues. */
const fingerprint = (userId, lines, delivery) =>
  crypto.createHash('sha256').update(JSON.stringify([userId, !!delivery, (lines || []).map((l) => `${l.p}:${l.q}:${l.v ?? ''}`).sort()])).digest('hex');

const toOutcome = (r) =>
  r.status === 'succeeded' ? { type: 'succeeded', amount: r.amount, pspRef: r.pspRef } : r.status === 'failed' ? { type: 'failed', code: r.failureCode } : { type: 'pending', pspRef: r.pspRef };

/** Crée (ou retrouve) la commande en attente de paiement et son intention ; aucun appel au prestataire dans la transaction. */
export async function createCheckout(user, body) {
  const ref = str(body.ref, 64);
  if (!/^[A-Za-z0-9_-]{3,64}$/.test(ref)) throw new HttpError(400, 'Référence invalide', 'invalid_ref');
  const network = str(body.network, 30);
  if (!NETWORKS.includes(network)) throw new HttpError(400, 'Moyen de paiement inconnu', 'invalid_network');
  const phone = String(body.phone ?? '').replace(/\D/g, '');
  if (phone.length < 8 || phone.length > 15) throw new HttpError(400, 'Numéro mobile money invalide', 'invalid_number');
  const delivery = !!body.delivery;
  const address = str(body.address, 300);
  if (delivery && !address.trim()) throw new HttpError(400, 'Adresse de livraison obligatoire', 'address_required');
  const failed = Number((await db.query("SELECT count(*)::int AS n FROM payment_intents WHERE user_id=$1 AND status IN ('failed','expired') AND created_at > now() - interval '1 hour'", [user.id])).rows[0].n);
  if (failed >= config.maxFailedPerHour) throw new HttpError(429, 'Trop de tentatives échouées, réessaie plus tard', 'too_many_attempts');
  const fp = fingerprint(user.id, body.lines, delivery);

  const out = await tx(async (q) => {
    await q.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`checkout:${user.id}`]); // une seule demande à la fois par client
    const lastIntent = async (r) => (await q.query('SELECT * FROM payment_intents WHERE order_ref=$1 ORDER BY created_at DESC LIMIT 1', [r])).rows[0];
    const existing = (await q.query('SELECT * FROM orders WHERE ref=$1 FOR UPDATE', [ref])).rows[0];
    let order = existing;
    if (existing) {
      if (existing.buyer_id !== user.id || existing.payment_mode !== 'online') throw new HttpError(409, 'Cette référence est déjà utilisée', 'ref_taken');
      const li = await lastIntent(ref);
      if (existing.status === 4) throw new HttpError(409, 'Cette commande a été annulée', 'order_cancelled');
      if (existing.status !== 6) return { intent: li, reused: true }; // en cours de paiement ou déjà payée : on renvoie l'existant
      if (li && li.fingerprint !== fp) throw new HttpError(409, 'Le panier a changé : crée une nouvelle commande', 'order_changed');
    } else {
      const dupActive = (await q.query("SELECT * FROM payment_intents WHERE user_id=$1 AND fingerprint=$2 AND status IN ('requires_payment','processing') ORDER BY created_at DESC LIMIT 1", [user.id, fp])).rows[0];
      if (dupActive) return { intent: dupActive, reused: true };
      if (!body.confirmDuplicate) {
        const dupPaid = (await q.query("SELECT * FROM payment_intents WHERE user_id=$1 AND fingerprint=$2 AND status='succeeded' AND completed_at > now() - ($3 || ' minutes')::interval ORDER BY completed_at DESC LIMIT 1", [user.id, fp, String(config.duplicateWindowMinutes)])).rows[0];
        if (dupPaid) throw new HttpError(409, 'Cette commande vient déjà d\'être payée', 'duplicate_payment', { intent: intentJson(dupPaid), orderRef: dupPaid.order_ref });
      }
    }
    const cart = await resolveCart(q, user, body.lines, delivery);
    if (cart.total < config.minPayment || cart.total > config.maxPayment) throw new HttpError(400, `Montant hors limites (${config.minPayment} à ${config.maxPayment} FCFA)`, 'amount_out_of_range');
    const allocations = [];
    for (const [cid, c] of cart.chans) {
      if (!(await isMerchantActive(q, cid))) throw new HttpError(409, `« ${c.name} » n'accepte pas encore le paiement en ligne`, 'merchant_payments_disabled', { channelId: cid });
      const items = cart.resolved.filter((l) => l.channel_id === cid).reduce((a, l) => a + l.unit_price * l.qty, 0);
      allocations.push({ channelId: cid, items, fee: cart.fees[cid] || 0, commission: Math.round(items * config.commissionRate) });
    }
    const day = Number((await q.query("SELECT COALESCE(SUM(amount),0)::bigint AS s FROM payment_intents WHERE user_id=$1 AND status IN ('processing','succeeded') AND created_at > now() - interval '24 hours'", [user.id])).rows[0].s);
    if (day + cart.total > config.dailyUserLimit) throw new HttpError(409, 'Plafond journalier de paiement atteint', 'daily_limit_exceeded');
    await holdStock(q, cart.resolved, user.name);
    if (!existing) {
      await q.query(
        `INSERT INTO orders (ref, buyer_id, provider, phone, buyer_name, address, delivery, status, items_total, fee_total, total, fees, payment_mode, payment_state)
         VALUES ($1,$2,$3,$4,$5,$6,$7,5,$8,$9,$10,$11::jsonb,'online','awaiting')`,
        [ref, user.id, network, phone, user.name, address, delivery, cart.items, cart.feeTotal, cart.total, JSON.stringify(cart.fees)],
      );
      for (const l of cart.resolved) {
        await q.query('INSERT INTO order_lines (order_ref, channel_id, post_id, title, unit_price, qty, variant) VALUES ($1,$2,$3,$4,$5,$6,$7)', [ref, l.channel_id, l.post_id, l.title, l.unit_price, l.qty, l.variant]);
      }
    } else {
      await q.query("UPDATE orders SET status=5, payment_state='awaiting', provider=$2, phone=$3 WHERE ref=$1", [ref, network, phone]);
    }
    const id = uid('pi');
    await q.query(
      `INSERT INTO payment_intents (id, user_id, order_ref, amount, network, phone, fingerprint, allocations, expires_at, psp)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb, now() + ($9 || ' minutes')::interval, $10)`,
      [id, user.id, ref, cart.total, network, phone, fp, JSON.stringify(allocations), String(config.checkoutHoldMinutes), config.pspProvider],
    );
    await evt(q, id, 'created', { amount: cart.total });
    order = null;
    return { intent: (await q.query('SELECT * FROM payment_intents WHERE id=$1', [id])).rows[0], reused: false, start: true };
  });
  let intent = out.intent;
  if (out.start) intent = (await startCollect(intent.id)) || intent;
  return { intent, reused: !!out.reused };
}

/** Demande le paiement au prestataire (idempotent par référence = id de l'intention) ; une panne temporaire laisse l'intention en attente, le worker reprend. */
export async function startCollect(id) {
  const it = (await db.query('SELECT * FROM payment_intents WHERE id=$1', [id])).rows[0];
  if (!it || it.status !== 'requires_payment') return it;
  await db.query('UPDATE payment_intents SET attempts=attempts+1, updated_at=now() WHERE id=$1', [id]);
  try {
    const r = await pspCall((psp) => psp.collect({ reference: it.id, amount: it.amount, currency: 'XOF', network: it.network, phone: it.phone, description: `Commande ${it.order_ref}` }));
    await tx((q) => applyOutcome(q, id, toOutcome(r)));
  } catch (e) {
    const retry = e instanceof PspError ? e.retryable : true;
    if (retry && it.attempts + 1 < 5) {
      await db.query("INSERT INTO payment_events (intent_id, type, data) VALUES ($1,'collect_retry',$2::jsonb)", [id, JSON.stringify({ error: e.message })]);
    } else {
      await tx((q) => applyOutcome(q, id, { type: 'failed', code: e.code && e.code !== 'bad_signature' ? e.code : 'network_unavailable' }));
    }
  }
  return (await db.query('SELECT * FROM payment_intents WHERE id=$1', [id])).rows[0];
}

/** Machine à états : toute évolution (réponse du prestataire, webhook, polling, expiration) passe ici, sous verrou de ligne. */
export async function applyOutcome(q, intentId, o) {
  const it = (await q.query('SELECT * FROM payment_intents WHERE id=$1 FOR UPDATE', [intentId])).rows[0];
  if (!it) return null;
  if (o.type === 'pending') {
    if (it.status === 'requires_payment') {
      await q.query("UPDATE payment_intents SET status='processing', psp_ref=COALESCE($2, psp_ref), updated_at=now() WHERE id=$1", [it.id, o.pspRef || null]);
      await evt(q, it.id, 'processing', { pspRef: o.pspRef });
    } else if (!it.psp_ref && o.pspRef) {
      await q.query('UPDATE payment_intents SET psp_ref=$2 WHERE id=$1', [it.id, o.pspRef]);
    }
    return;
  }
  if (o.type === 'failed' || o.type === 'expired') {
    const code = o.type === 'expired' ? 'expired' : o.code;
    const info = failureInfo(code);
    if (!ACTIVE.includes(it.status)) return void (await evt(q, it.id, 'late_failure_ignored', { status: it.status, code })); // un échec ne défait jamais un état final
    await q.query('UPDATE payment_intents SET status=$2, failure_code=$3, failure_message=$4, completed_at=now(), updated_at=now() WHERE id=$1', [it.id, o.type === 'expired' ? 'expired' : 'failed', info.code, info.message]);
    const order = (await q.query('SELECT * FROM orders WHERE ref=$1 FOR UPDATE', [it.order_ref])).rows[0];
    if (order) await failOrder(q, order, o.type === 'expired' ? 'expired' : 'failed');
    await notice(q, it.user_id, 'Paiement non abouti', info.message);
    return void (await evt(q, it.id, o.type, { code: info.code }));
  }
  if (o.type === 'succeeded') return onSucceeded(q, it, o);
}

async function onSucceeded(q, it, o) {
  const pspRef = o.pspRef || it.psp_ref;
  if (['succeeded', 'refunded', 'review'].includes(it.status)) {
    if (pspRef && it.psp_ref && pspRef !== it.psp_ref) {
      await requestRefund(q, { intent: it, orderRef: it.order_ref, kind: 'duplicate_charge', amount: o.amount ?? it.amount, reason: 'Double débit', pspRef }); // le client a été débité deux fois
      await evt(q, it.id, 'duplicate_charge', { pspRef });
    }
    return;
  }
  if (o.amount != null && o.amount !== it.amount) {
    await q.query("UPDATE payment_intents SET status='review', review_reason='amount_mismatch', psp_ref=COALESCE(psp_ref,$2), updated_at=now() WHERE id=$1", [it.id, pspRef || null]);
    return void (await evt(q, it.id, 'amount_mismatch', { expected: it.amount, received: o.amount }));
  }
  const order = (await q.query('SELECT * FROM orders WHERE ref=$1 FOR UPDATE', [it.order_ref])).rows[0];
  if (order && order.status === 5) return creditOrder(q, it, order, pspRef);
  if (order && order.status === 6 && ['failed', 'expired'].includes(order.payment_state)) {
    // paiement arrivé après échec / expiration : on rétablit la commande si le stock est encore disponible
    const lines = (await q.query('SELECT * FROM order_lines WHERE order_ref=$1', [order.ref])).rows;
    await q.query('SAVEPOINT late_pay');
    try {
      await holdStock(q, lines.map((l) => ({ post_id: l.post_id, qty: l.qty, title: l.title })), 'paiement tardif');
      await q.query('RELEASE SAVEPOINT late_pay');
      await q.query('UPDATE orders SET status=5 WHERE ref=$1', [order.ref]);
      await evt(q, it.id, 'late_success_reinstated');
      return creditOrder(q, it, { ...order, status: 5 }, pspRef);
    } catch (e) {
      await q.query('ROLLBACK TO SAVEPOINT late_pay');
      if (!(e instanceof HttpError)) throw e;
    }
  }
  // commande indisponible (annulée, stock épuisé) : l'argent reçu est remboursé automatiquement
  await q.query("UPDATE payment_intents SET status='succeeded', psp_ref=COALESCE(psp_ref,$2), review_reason='late_payment_refunded', completed_at=now(), updated_at=now() WHERE id=$1", [it.id, pspRef || null]);
  await requestRefund(q, { intent: it, orderRef: it.order_ref, kind: 'late_payment', amount: it.amount, reason: 'Paiement tardif : commande indisponible', pspRef });
  await notice(q, it.user_id, 'Paiement remboursé', 'Ta commande n\'était plus disponible : tu seras remboursé(e).');
  await evt(q, it.id, 'late_success_refunded');
}

async function creditOrder(q, it, order, pspRef) {
  const net = (a) => a.items + a.fee - a.commission;
  const entries = [{ account: ACC.psp, amount: it.amount }];
  let commission = 0;
  for (const a of it.allocations) {
    entries.push({ account: ACC.pending(a.channelId), amount: -net(a) });
    commission += a.commission;
  }
  entries.push({ account: ACC.revenue, amount: -commission });
  await post(q, { id: `pay:${it.id}`, kind: 'payment', ref: it.order_ref, entries });
  for (const a of it.allocations) {
    await q.query("INSERT INTO settlements (order_ref, channel_id, amount, commission, release_at) VALUES ($1,$2,$3,$4, now() + ($5 || ' hours')::interval) ON CONFLICT DO NOTHING", [it.order_ref, a.channelId, net(a), a.commission, String(config.fundsHoldHours)]);
    const ch = (await q.query('SELECT owner_id FROM channels WHERE id=$1', [a.channelId])).rows[0];
    if (ch) await notice(q, ch.owner_id, `Nouvelle commande payée ${it.order_ref}`, `${net(a)} FCFA (après commission) en attente de livraison`);
  }
  await q.query("UPDATE payment_intents SET status='succeeded', psp_ref=COALESCE($2, psp_ref), failure_code=NULL, failure_message=NULL, completed_at=now(), updated_at=now() WHERE id=$1", [it.id, pspRef || null]);
  await q.query("UPDATE orders SET status=0, payment_state='paid', intent_id=$2 WHERE ref=$1", [it.order_ref, it.id]);
  await notice(q, it.user_id, `Commande ${it.order_ref} payée`, `${it.amount} FCFA via ${it.network}`);
  await evt(q, it.id, 'succeeded', { pspRef });
}

/** Interroge le prestataire (si le webhook n'est pas arrivé). Limité à une interrogation toutes les 3 s par intention. */
export async function pollIntent(id, force = false) {
  const it = (await db.query('SELECT * FROM payment_intents WHERE id=$1', [id])).rows[0];
  if (!it || !ACTIVE.includes(it.status)) return it;
  if (!force && it.last_polled_at && Date.now() - new Date(it.last_polled_at).getTime() < 3000) return it;
  await db.query('UPDATE payment_intents SET last_polled_at=now() WHERE id=$1', [id]);
  try {
    const r = await pspCall((psp) => (it.psp_ref ? psp.status(it.psp_ref) : psp.findByReference(it.id)));
    if (r) await tx((q) => applyOutcome(q, id, toOutcome(r)));
  } catch (e) {
    if (!(e instanceof PspError)) throw e;
    await db.query("INSERT INTO payment_events (intent_id, type, data) VALUES ($1,'poll_failed',$2::jsonb)", [id, JSON.stringify({ error: e.message })]);
  }
  return (await db.query('SELECT * FROM payment_intents WHERE id=$1', [id])).rows[0];
}

/** L'acheteur abandonne : on vérifie d'abord auprès du prestataire qu'il n'a pas déjà payé. */
export async function cancelIntent(user, id) {
  const it = (await db.query('SELECT * FROM payment_intents WHERE id=$1', [id])).rows[0];
  if (!it || it.user_id !== user.id) throw new HttpError(404, 'Paiement introuvable', 'intent_not_found');
  if (!ACTIVE.includes(it.status)) {
    if (it.status === 'succeeded') throw new HttpError(409, 'Ce paiement a déjà abouti', 'already_paid');
    return it;
  }
  const polled = await pollIntent(id, true);
  if (polled.status === 'succeeded') throw new HttpError(409, 'Ce paiement a déjà abouti', 'already_paid');
  if (polled.psp_ref) await pspCall((psp) => psp.cancel(polled.psp_ref)).catch(() => {});
  await tx(async (q) => {
    const order = (await q.query('SELECT * FROM orders WHERE ref=$1 FOR UPDATE', [it.order_ref])).rows[0];
    const lines = (await q.query('SELECT * FROM order_lines WHERE order_ref=$1', [it.order_ref])).rows;
    if (order && [5, 6].includes(order.status)) await cancelUnpaidOrder(q, order, lines);
  });
  return (await db.query('SELECT * FROM payment_intents WHERE id=$1', [id])).rows[0];
}

export { toOutcome };
