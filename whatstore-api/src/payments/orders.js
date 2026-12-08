import { notice, releaseStock } from '../core.js';
import { ACC, post } from './ledger.js';
import { requestRefund } from './refunds.js';

/** Paiement échoué ou expiré : la commande passe en « paiement échoué » et le stock réservé est restitué. */
export async function failOrder(q, order, reason = 'failed') {
  if (order.status !== 5) return;
  const lines = (await q.query('SELECT * FROM order_lines WHERE order_ref=$1', [order.ref])).rows;
  await releaseStock(q, lines);
  await q.query('UPDATE orders SET status=6, payment_state=$2 WHERE ref=$1', [order.ref, reason]);
}

/** L'acheteur abandonne une commande non payée : intention annulée, stock restitué. */
export async function cancelUnpaidOrder(q, order, lines) {
  if (order.status === 5) await releaseStock(q, lines);
  await q.query("UPDATE orders SET status=4, payment_state='cancelled' WHERE ref=$1", [order.ref]);
  await q.query("INSERT INTO payment_events (intent_id, type) SELECT id, 'cancelled_by_user' FROM payment_intents WHERE order_ref=$1 AND status IN ('requires_payment','processing')", [order.ref]);
  await q.query("UPDATE payment_intents SET status='cancelled', failure_code='user_cancelled', updated_at=now(), completed_at=now() WHERE order_ref=$1 AND status IN ('requires_payment','processing')", [order.ref]);
}

/** Commande annulée avant livraison : stock restitué ; si payée en ligne, remboursement demandé. */
export async function cancelPaidOrder(q, order, lines) {
  await releaseStock(q, lines);
  if (order.payment_mode === 'online') {
    await q.query("UPDATE orders SET status=4, payment_state='refund_pending' WHERE ref=$1", [order.ref]);
    const it = (await q.query("SELECT * FROM payment_intents WHERE order_ref=$1 AND status='succeeded' ORDER BY created_at DESC LIMIT 1", [order.ref])).rows[0];
    if (it) await requestRefund(q, { intent: it, orderRef: order.ref, kind: 'order_cancel', amount: it.amount, reason: 'Commande annulée' });
  } else {
    await q.query('UPDATE orders SET status=4 WHERE ref=$1', [order.ref]);
  }
}

/** Livraison confirmée (ou délai écoulé) : les fonds de chaque boutique passent de « en attente » à « disponibles ». */
export async function releaseOrderFunds(q, ref) {
  const rows = (await q.query("SELECT * FROM settlements WHERE order_ref=$1 AND status='held'", [ref])).rows;
  for (const s of rows) {
    await post(q, { id: `release:${ref}:${s.channel_id}`, kind: 'release', ref, entries: [{ account: ACC.pending(s.channel_id), amount: s.amount }, { account: ACC.available(s.channel_id), amount: -s.amount }] });
    await q.query("UPDATE settlements SET status='released', released_at=now() WHERE order_ref=$1 AND channel_id=$2", [ref, s.channel_id]);
    const ch = (await q.query('SELECT owner_id FROM channels WHERE id=$1', [s.channel_id])).rows[0];
    if (ch) await notice(q, ch.owner_id, 'Fonds disponibles', `${s.amount} FCFA de la commande ${ref} peuvent être retirés.`);
  }
}

/** Libère automatiquement les fonds des commandes payées dont le délai de garde est écoulé. */
export async function releaseDueFunds(q) {
  const due = (await q.query("SELECT DISTINCT s.order_ref FROM settlements s JOIN orders o ON o.ref=s.order_ref WHERE s.status='held' AND s.release_at < now() AND o.status IN (0,1,2,3)")).rows;
  for (const d of due) await releaseOrderFunds(q, d.order_ref);
  return due.length;
}
