import express from 'express';
import { requireAuth } from '../auth.js';
import { db, tx } from '../db.js';
import { HttpError } from '../util.js';
import { idempotent } from './idempotency.js';
import { cancelIntent, createCheckout, intentJson, pollIntent } from './intents.js';
import { checkInvariants } from './ledger.js';
import { activateMerchant, merchantSummary, ownedChannel, statement } from './merchants.js';
import { addDestination, destinationJson, payoutJson, requestPayout, verifyDestination } from './payouts.js';
import { handleWebhook } from './webhooks.js';
import { runJobsOnce } from './jobs.js';

const H = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const admin = (req, res, next) => (req.user.isAdmin ? next() : next(new HttpError(403, 'Réservé aux administrateurs', 'forbidden')));

export function paymentsRouter() {
  const r = express.Router();

  // ---- Paiement d'une commande (client)
  r.post('/checkout', requireAuth, idempotent('checkout', async (req) => {
    const { intent, reused } = await createCheckout(req.user, req.body || {});
    return { status: reused ? 200 : 201, body: { intent: intentJson(intent), reused } };
  }));
  r.get('/payment-intents/:id', requireAuth, H(async (req, res) => {
    const it = await pollIntent(req.params.id);
    if (!it || it.user_id !== req.user.id) throw new HttpError(404, 'Paiement introuvable', 'intent_not_found');
    res.json({ intent: intentJson(it) });
  }));
  r.post('/payment-intents/:id/cancel', requireAuth, idempotent('cancel', async (req) => ({ body: { intent: intentJson(await cancelIntent(req.user, req.params.id)) } })));

  // ---- Caisse marchande (propriétaire de la boutique)
  r.post('/merchants/:channelId/activate', requireAuth, idempotent('activate', async (req) => {
    await tx((q) => activateMerchant(q, req.user, { channelId: req.params.channelId, legalName: req.body?.legalName }));
    return { status: 201, body: { merchant: await merchantSummary(db, req.params.channelId) } };
  }));
  r.get('/merchants/:channelId', requireAuth, H(async (req, res) => {
    await ownedChannel(db, req.params.channelId, req.user);
    res.json({ merchant: await merchantSummary(db, req.params.channelId) });
  }));
  r.get('/merchants/:channelId/statement', requireAuth, H(async (req, res) => {
    await ownedChannel(db, req.params.channelId, req.user);
    res.json({ items: await statement(db, req.params.channelId) });
  }));
  r.get('/merchants/:channelId/destinations', requireAuth, H(async (req, res) => {
    await ownedChannel(db, req.params.channelId, req.user);
    res.json({ items: (await db.query("SELECT * FROM payout_destinations WHERE channel_id=$1 AND status <> 'disabled' ORDER BY created_at", [req.params.channelId])).rows.map(destinationJson) });
  }));
  r.post('/merchants/:channelId/destinations', requireAuth, idempotent('dest', async (req) => ({ status: 201, body: { destination: await addDestination(req.user, req.params.channelId, req.body || {}) } })));
  r.post('/merchants/:channelId/destinations/:id/verify', requireAuth, H(async (req, res) => res.json({ destination: await verifyDestination(req.user, req.params.channelId, req.params.id, req.body?.code) })));
  r.delete('/merchants/:channelId/destinations/:id', requireAuth, H(async (req, res) => {
    await ownedChannel(db, req.params.channelId, req.user);
    await db.query("UPDATE payout_destinations SET status='disabled' WHERE id=$1 AND channel_id=$2", [req.params.id, req.params.channelId]);
    res.json({ ok: true });
  }));
  r.post('/merchants/:channelId/payouts', requireAuth, idempotent('payout', async (req) => ({ status: 201, body: { payout: payoutJson(await requestPayout(req.user, req.params.channelId, req.body || {})) } })));
  r.get('/merchants/:channelId/payouts', requireAuth, H(async (req, res) => {
    await ownedChannel(db, req.params.channelId, req.user);
    res.json({ items: (await db.query('SELECT * FROM merchant_payouts WHERE channel_id=$1 ORDER BY created_at DESC LIMIT 100', [req.params.channelId])).rows.map(payoutJson) });
  }));

  // ---- Webhook du prestataire (corps brut conservé par express.json pour la signature)
  r.post('/webhooks/psp/:provider', H(async (req, res) => res.json(await handleWebhook(req.params.provider, req.rawBody || Buffer.from(''), req.headers))));

  // ---- Administration
  r.post('/admin/merchants/:channelId/:action(approve|suspend)', requireAuth, admin, H(async (req, res) => {
    const status = req.params.action === 'approve' ? 'active' : 'suspended';
    await db.query('UPDATE merchant_accounts SET status=$2, suspended_reason=$3, approved_at=CASE WHEN $2=\'active\' THEN now() ELSE approved_at END WHERE channel_id=$1', [req.params.channelId, status, status === 'suspended' ? String(req.body?.reason || '').slice(0, 200) : null]);
    res.json({ merchant: await merchantSummary(db, req.params.channelId) });
  }));
  r.post('/admin/destinations/:id/approve', requireAuth, admin, H(async (req, res) => {
    await db.query("UPDATE payout_destinations SET status='active', verified_at=now() WHERE id=$1 AND status='pending_review'", [req.params.id]);
    res.json({ ok: true });
  }));
  r.get('/admin/reconcile', requireAuth, admin, H(async (req, res) => res.json(await checkInvariants(db))));
  r.post('/admin/jobs/run', requireAuth, admin, H(async (req, res) => {
    await runJobsOnce({ force: true });
    res.json({ ok: true });
  }));
  r.get('/admin/payments/review', requireAuth, admin, H(async (req, res) => {
    res.json({
      intents: (await db.query("SELECT * FROM payment_intents WHERE status='review' ORDER BY created_at DESC LIMIT 100")).rows.map(intentJson),
      failedRefunds: (await db.query("SELECT id, intent_id, kind, amount, failure_code FROM refunds WHERE status='failed'")).rows,
    });
  }));
  return r;
}
