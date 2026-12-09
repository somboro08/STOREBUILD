import crypto from 'node:crypto';
import { config } from '../config.js';
import { PspError } from './errors.js';

/**
 * Prestataire de paiement SIMULÉ (bac à sable). Comportement selon les 4 derniers chiffres du numéro :
 *   0001 solde insuffisant · 0002 mauvais code secret · 0003 le client ne valide jamais · 0004 le client annule · autre : succès.
 * Les résultats sont asynchrones comme en vrai : collect() renvoie "pending", puis resolve() (tests), status() ou un webhook donnent le résultat.
 * Pour un vrai prestataire, écris une classe avec les mêmes méthodes (voir docs/PAYMENTS.md).
 */
export class MockPsp {
  constructor() {
    this.name = 'mock';
    this.reset();
  }

  reset() {
    this.calls = { collect: 0, refund: 0, payout: 0 };
    this.charges = new Map();
    this.refunds = new Map();
    this.payouts = new Map();
    this.fail = { collect: 0, refund: 0, payout: 0, status: 0 };
  }

  plan(phone) {
    const s = String(phone).slice(-4);
    return { '0001': { s: 'failed', c: 'insufficient_funds' }, '0002': { s: 'failed', c: 'wrong_pin' }, '0003': { s: 'never' }, '0004': { s: 'failed', c: 'user_cancelled' } }[s] || { s: 'succeeded' };
  }

  _maybeFail(kind) {
    if (this.fail[kind] > 0) {
      this.fail[kind]--;
      throw new PspError('Prestataire indisponible', { retryable: true, code: 'network_unavailable' });
    }
  }

  async collect({ reference, amount, network, phone }) {
    this._maybeFail('collect');
    const ex = this.charges.get(reference);
    if (ex) return { status: 'pending', pspRef: ex.pspRef }; // idempotent par référence
    this.calls.collect++;
    const c = { reference, amount, network, phone, pspRef: `mock_${reference}`, state: 'pending', plan: this.plan(phone) };
    this.charges.set(reference, c);
    return { status: 'pending', pspRef: c.pspRef };
  }

  _byPspRef(pspRef) {
    return [...this.charges.values()].find((c) => c.pspRef === pspRef);
  }

  _view(c) {
    if (!c) return { status: 'failed', failureCode: 'declined' };
    if (c.state === 'succeeded') return { status: 'succeeded', amount: c.amount, pspRef: c.pspRef };
    if (c.state === 'failed' || c.state === 'cancelled') return { status: 'failed', failureCode: c.failureCode || 'user_cancelled', pspRef: c.pspRef };
    return { status: 'pending', pspRef: c.pspRef };
  }

  async status(pspRef) {
    this._maybeFail('status');
    return this._view(this._byPspRef(pspRef));
  }

  async findByReference(reference) {
    const c = this.charges.get(reference);
    return c ? this._view(c) : null;
  }

  async cancel(pspRef) {
    const c = this._byPspRef(pspRef);
    if (c && c.state === 'pending') c.state = 'cancelled';
  }

  /** (tests) Le client valide / refuse sur son téléphone. override = { status, failureCode, amount }. Renvoie l'évènement webhook. */
  resolve(reference, override = {}) {
    const c = this.charges.get(reference);
    if (!c) throw new Error(`charge inconnue : ${reference}`);
    const plan = override.status ? { s: override.status, c: override.failureCode } : c.plan;
    if (plan.s === 'never') return null;
    if (plan.s === 'succeeded') c.state = 'succeeded';
    else {
      c.state = 'failed';
      c.failureCode = plan.c;
    }
    return this.event(c.state === 'succeeded' ? 'collect.succeeded' : 'collect.failed', { reference, pspRef: c.pspRef, amount: override.amount ?? c.amount, failureCode: c.failureCode });
  }

  event(type, data = {}) {
    return { id: data.id || `evt_${crypto.randomUUID()}`, type, timestamp: Date.now(), ...data };
  }

  /** Signe un évènement comme le ferait le prestataire : { body, headers }. */
  signed(evt, secret = config.pspWebhookSecret, ts = Date.now()) {
    const body = JSON.stringify(evt);
    const sig = crypto.createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');
    return { body, headers: { 'content-type': 'application/json', 'x-psp-timestamp': String(ts), 'x-psp-signature': `sha256=${sig}` } };
  }

  verifyWebhook(rawBody, headers) {
    const ts = Number(headers['x-psp-timestamp']);
    const sig = String(headers['x-psp-signature'] || '').replace(/^sha256=/, '');
    if (!ts || Math.abs(Date.now() - ts) > 5 * 60 * 1000) throw new PspError('horodatage invalide ou trop ancien', { retryable: false, code: 'bad_signature' });
    const expected = crypto.createHmac('sha256', config.pspWebhookSecret).update(`${ts}.${rawBody}`).digest('hex');
    if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) throw new PspError('signature invalide', { retryable: false, code: 'bad_signature' });
    return JSON.parse(rawBody);
  }

  async refund({ reference, amount }) {
    this._maybeFail('refund');
    if (!this.refunds.has(reference)) {
      this.calls.refund++;
      this.refunds.set(reference, { amount, refundRef: `mock_rf_${reference}` });
    }
    return { status: 'succeeded', refundRef: this.refunds.get(reference).refundRef };
  }

  async payout({ reference, amount, destination }) {
    this._maybeFail('payout');
    const ex = this.payouts.get(reference);
    if (ex) return this._payoutView(ex);
    this.calls.payout++;
    const last = String(destination.phone || destination.account_number || '').slice(-4);
    const p = { reference, amount, pspRef: `mock_po_${reference}`, state: last === '9999' ? 'failed' : last === '8888' ? 'pending' : 'succeeded', failureCode: last === '9999' ? 'invalid_number' : undefined };
    this.payouts.set(reference, p);
    return this._payoutView(p);
  }

  _payoutView(p) {
    return { status: p.state, pspRef: p.pspRef, failureCode: p.failureCode };
  }

  async findPayoutByReference(reference) {
    const p = this.payouts.get(reference);
    return p ? this._payoutView(p) : null;
  }

  async payoutStatus(pspRef) {
    const p = [...this.payouts.values()].find((x) => x.pspRef === pspRef);
    return p ? this._payoutView(p) : { status: 'failed', failureCode: 'psp_error' };
  }

  /** (tests) Termine un retrait resté en attente. */
  settlePayout(reference, status = 'succeeded', failureCode) {
    const p = this.payouts.get(reference);
    p.state = status;
    p.failureCode = failureCode;
    return this.event(status === 'succeeded' ? 'payout.succeeded' : 'payout.failed', { reference, pspRef: p.pspRef, failureCode });
  }
}
