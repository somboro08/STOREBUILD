import { PspError } from './errors.js';

/**
 * MODÈLE d'adaptateur pour un vrai prestataire (FedaPay, Kkiapay, MTN MoMo API, CinetPay...). Copie ce fichier, remplis les méthodes
 * avec les appels HTTP du prestataire, puis enregistre-le dans src/payments/psp.js (case 'moncode').
 *
 * RÈGLES À RESPECTER (c'est ce qui rend le système sûr) :
 *  1. Idempotence : passe toujours `reference` au prestataire comme identifiant de transaction unique. Rappeler collect()/refund()/payout()
 *     avec la même référence ne doit JAMAIS débiter / rembourser / payer deux fois (la plupart des API le garantissent via la référence).
 *  2. Statuts normalisés : 'pending' | 'succeeded' | 'failed'. Un échec porte un failureCode de src/payments/errors.js
 *     (insufficient_funds, wrong_pin, declined, user_cancelled, timeout, invalid_number, limit_exceeded, network_unavailable, psp_error, fraud_suspected).
 *  3. Erreurs : si l'appel n'a pas pu aboutir (réseau, 5xx, délai), lève PspError(..., { retryable: true }) : le système réessaiera.
 *     Pour un refus définitif de la requête, lève PspError(..., { retryable: false }).
 *  4. Webhook : verifyWebhook() doit vérifier la signature du prestataire et renvoyer un évènement normalisé :
 *     { id (unique), type: 'collect.succeeded' | 'collect.failed' | 'payout.succeeded' | 'payout.failed', reference, pspRef, amount, failureCode }.
 *     Lève une erreur si la signature est invalide.
 */
export class TemplatePsp {
  constructor() {
    this.name = 'moncode'; // = valeur de PSP_PROVIDER et fin de l'URL du webhook : POST /v1/webhooks/psp/moncode
  }

  /** Demande au client de valider le paiement sur son téléphone. -> { status: 'pending'|'succeeded'|'failed', pspRef, failureCode? } */
  async collect({ reference, amount, currency, network, phone, description }) {
    throw new PspError('collect non implémenté', { retryable: false });
  }

  /** État d'un encaissement. -> { status, pspRef, amount?, failureCode? } */
  async status(pspRef) {
    throw new PspError('status non implémenté', { retryable: false });
  }

  /** Retrouve un encaissement par notre référence (reprise après une coupure). -> même forme que status(), ou null s'il n'existe pas. */
  async findByReference(reference) {
    throw new PspError('findByReference non implémenté', { retryable: false });
  }

  /** Annule une demande encore en attente (best effort). */
  async cancel(pspRef) {}

  /** Rembourse un encaissement. -> { status: 'succeeded'|'pending'|'failed', refundRef } */
  async refund({ pspRef, amount, reference }) {
    throw new PspError('refund non implémenté', { retryable: false });
  }

  /** Envoie de l'argent à une boutique (mobile money ou banque). destination = { kind, network, phone, bank_name, account_number, holder }. */
  async payout({ reference, amount, destination }) {
    throw new PspError('payout non implémenté', { retryable: false });
  }

  async payoutStatus(pspRef) {
    throw new PspError('payoutStatus non implémenté', { retryable: false });
  }

  async findPayoutByReference(reference) {
    return null;
  }

  verifyWebhook(rawBody, headers) {
    throw new PspError('verifyWebhook non implémenté', { retryable: false });
  }
}
