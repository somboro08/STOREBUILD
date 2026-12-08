import { db, tx } from '../db.js';
import { HttpError } from '../util.js';
import { applyOutcome } from './intents.js';
import { applyPayoutWebhook } from './payouts.js';
import { getPsp } from './psp.js';

/**
 * Webhook du prestataire : signature vérifiée (HMAC + horodatage anti-rejeu), évènement dédupliqué par identifiant, traitement
 * idempotent. Une erreur interne répond 500 : le prestataire réessaiera, et l'évènement sera retraité.
 */
export async function handleWebhook(provider, rawBody, headers) {
  const psp = getPsp();
  if (psp.name !== provider) throw new HttpError(404, 'Prestataire inconnu', 'unknown_provider');
  let evt;
  try {
    evt = psp.verifyWebhook(Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody), headers);
  } catch {
    throw new HttpError(401, 'Signature invalide', 'bad_signature');
  }
  if (!evt?.id || !evt?.type) throw new HttpError(400, 'Évènement invalide', 'invalid_event');
  const ins = await db.query('INSERT INTO webhook_events (id, provider, type, payload) VALUES ($1,$2,$3,$4::jsonb) ON CONFLICT (id) DO NOTHING RETURNING id', [evt.id, provider, evt.type, JSON.stringify(evt)]);
  if (!ins.rows.length) {
    const ex = (await db.query('SELECT status FROM webhook_events WHERE id=$1', [evt.id])).rows[0];
    if (ex.status !== 'error') return { duplicate: true };
  }
  try {
    const matched = await tx(async (q) => {
      if (evt.type.startsWith('collect.')) {
        const it = (await q.query('SELECT id FROM payment_intents WHERE id=$1 OR psp_ref=$2', [evt.reference || '', evt.pspRef || ''])).rows[0];
        if (!it) return false;
        await applyOutcome(q, it.id, evt.type === 'collect.succeeded' ? { type: 'succeeded', amount: evt.amount, pspRef: evt.pspRef } : { type: 'failed', code: evt.failureCode });
        return true;
      }
      if (evt.type.startsWith('payout.')) return applyPayoutWebhook(q, evt);
      return false;
    });
    await db.query("UPDATE webhook_events SET status=$2, processed_at=now(), error=NULL WHERE id=$1", [evt.id, matched ? 'processed' : 'unmatched']);
    return { ok: true, matched };
  } catch (e) {
    await db.query("UPDATE webhook_events SET status='error', error=$2 WHERE id=$1", [evt.id, String(e.message).slice(0, 500)]);
    throw e;
  }
}
