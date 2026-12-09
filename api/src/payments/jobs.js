import { db, tx } from '../db.js';
import { applyOutcome, pollIntent, startCollect } from './intents.js';
import { releaseDueFunds } from './orders.js';
import { processPayouts } from './payouts.js';
import { pspCall } from './psp.js';
import { processRefunds } from './refunds.js';

/** Tâches de fond : relance des paiements non démarrés, interrogation du prestataire, expiration, remboursements, retraits, libération des fonds. */
export async function runJobsOnce({ force = false } = {}) {
  const wait = force ? '0 seconds' : '15 seconds';
  for (const r of (await db.query("SELECT id FROM payment_intents WHERE status='requires_payment' AND updated_at < now() - $1::interval AND expires_at > now()", [wait])).rows) await startCollect(r.id);
  const poll = force ? '0 seconds' : '5 seconds';
  for (const r of (await db.query("SELECT id FROM payment_intents WHERE status='processing' AND (last_polled_at IS NULL OR last_polled_at < now() - $1::interval) AND expires_at > now()", [poll])).rows) await pollIntent(r.id, true);
  // expiration : on interroge d'abord le prestataire (le client a peut-être payé au dernier moment)
  for (const r of (await db.query("SELECT id FROM payment_intents WHERE status IN ('requires_payment','processing') AND expires_at <= now()")).rows) {
    const it = await pollIntent(r.id, true);
    if (!it || !['requires_payment', 'processing'].includes(it.status)) continue;
    if (it.psp_ref) await pspCall((psp) => psp.cancel(it.psp_ref)).catch(() => {});
    await tx((q) => applyOutcome(q, r.id, { type: 'expired' }));
  }
  await processRefunds();
  await processPayouts();
  await tx((q) => releaseDueFunds(q));
}

let timer;
export function startJobs(ms = 15_000) {
  if (timer) return;
  let running = false;
  timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await runJobsOnce();
    } catch (e) {
      console.error('[jobs]', e.message);
    }
    running = false;
  }, ms);
  timer.unref();
}
export const stopJobs = () => {
  clearInterval(timer);
  timer = undefined;
};
