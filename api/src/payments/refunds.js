import { notice } from '../core.js';
import { failureInfo, PspError } from './errors.js';
import { ACC, post } from './ledger.js';
import { pspCall } from './psp.js';
import { tx, db } from '../db.js';

/**
 * Demande de remboursement (idempotente : un seul remboursement par intention et par motif).
 * kind : order_cancel (commande annulée) | late_payment (paiement tardif, commande indisponible) | duplicate_charge (double débit).
 * Le remboursement est exécuté par le worker (processRefunds) avec relances ; le grand livre n'est écrit qu'une fois le prestataire confirmé.
 */
export async function requestRefund(q, { intent, orderRef = '', kind, amount, reason = '', pspRef = null }) {
  const id = `rf:${intent.id}:${kind}${kind === 'duplicate_charge' ? `:${pspRef}` : ''}`;
  const ins = await q.query(
    'INSERT INTO refunds (id, intent_id, order_ref, kind, amount, psp_ref, reason) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (id) DO NOTHING RETURNING id',
    [id, intent.id, orderRef, kind, amount, pspRef || intent.psp_ref, reason],
  );
  if (ins.rows.length && kind !== 'order_cancel') {
    // argent reçu mais jamais crédité à une boutique : mis en suspens jusqu'au remboursement
    await post(q, { id: `rcv:${id}`, kind: 'unallocated_receipt', ref: intent.id, entries: [{ account: ACC.psp, amount }, { account: ACC.suspense, amount: -amount }] });
  }
  return id;
}

async function completeRefund(q, r) {
  const it = (await q.query('SELECT * FROM payment_intents WHERE id=$1', [r.intent_id])).rows[0];
  if (r.kind === 'order_cancel') {
    const sets = (await q.query('SELECT * FROM settlements WHERE order_ref=$1', [r.order_ref])).rows;
    const entries = [{ account: ACC.psp, amount: -r.amount }];
    let commission = 0;
    for (const s of sets) {
      entries.push({ account: s.status === 'released' ? ACC.available(s.channel_id) : ACC.pending(s.channel_id), amount: s.amount });
      commission += s.commission;
    }
    entries.push({ account: ACC.revenue, amount: commission });
    await post(q, { id: `refund:${r.id}`, kind: 'refund', ref: r.order_ref, entries });
    await q.query("UPDATE settlements SET status='refunded' WHERE order_ref=$1", [r.order_ref]);
    await q.query("UPDATE orders SET refunded=true, payment_state='refunded' WHERE ref=$1", [r.order_ref]);
    await q.query("UPDATE payment_intents SET status='refunded', updated_at=now() WHERE id=$1", [r.intent_id]);
  } else {
    await post(q, { id: `refund:${r.id}`, kind: 'refund', ref: r.intent_id, entries: [{ account: ACC.suspense, amount: r.amount }, { account: ACC.psp, amount: -r.amount }] });
  }
  await q.query("UPDATE refunds SET status='succeeded', completed_at=now() WHERE id=$1", [r.id]);
  if (it) await notice(q, it.user_id, 'Remboursement effectué', `${r.amount} FCFA remboursés sur ton compte mobile money.`);
}

/** Exécute les remboursements en attente (appelé par le worker). Relances avec attente croissante, abandon signalé après 8 essais. */
export async function processRefunds() {
  const due = (await db.query("SELECT id FROM refunds WHERE status IN ('pending','processing') AND next_attempt_at <= now() ORDER BY created_at LIMIT 50")).rows;
  for (const d of due) {
    const r = (await db.query('SELECT * FROM refunds WHERE id=$1', [d.id])).rows[0];
    if (!r || !['pending', 'processing'].includes(r.status)) continue;
    await db.query("UPDATE refunds SET status='processing', attempts=attempts+1, next_attempt_at = now() + interval '5 minutes' WHERE id=$1", [r.id]);
    try {
      const res = await pspCall((psp) => psp.refund({ pspRef: r.psp_ref, amount: r.amount, reference: r.id }));
      if (res.status === 'succeeded') {
        await tx((q) => completeRefund(q, r));
      } else if (res.status === 'failed') {
        await fail(r, res.failureCode);
      }
    } catch (e) {
      const retry = !(e instanceof PspError) || e.retryable;
      if (!retry || r.attempts + 1 >= 8) await fail(r, e.code || 'psp_error');
      else await db.query("UPDATE refunds SET next_attempt_at = now() + (($2 || ' seconds')::interval), failure_code=$3 WHERE id=$1", [r.id, String(Math.min(3600, 2 ** (r.attempts + 1) * 30)), e.code || 'psp_error']);
    }
  }
  return due.length;
}

async function fail(r, code) {
  await db.query("UPDATE refunds SET status='failed', failure_code=$2, completed_at=now() WHERE id=$1", [r.id, code]);
  await db.query("INSERT INTO payment_events (intent_id, type, data) VALUES ($1,'refund_failed',$2::jsonb)", [r.intent_id, JSON.stringify({ refund: r.id, ...failureInfo(code) })]);
}
