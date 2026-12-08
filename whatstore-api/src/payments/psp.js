import { config } from '../config.js';
import { MockPsp } from './mock-psp.js';
import { PspError } from './errors.js';

let psp;
export function getPsp() {
  if (psp) return psp;
  switch (config.pspProvider) {
    case 'mock':
      return (psp = new MockPsp());
    default:
      // Ajoute ton prestataire ici (docs/PAYMENTS.md) : classe avec collect, status, findByReference, cancel, refund, payout, payoutStatus, verifyWebhook.
      throw new Error(`PSP_PROVIDER inconnu : ${config.pspProvider}`);
  }
}
export const setPsp = (p) => (psp = p);

// Disjoncteur : après 5 échecs consécutifs, on n'appelle plus le prestataire pendant 30 s (évite de l'écraser et de bloquer les clients).
const breaker = { fails: 0, openUntil: 0 };
export const resetBreaker = () => Object.assign(breaker, { fails: 0, openUntil: 0 });

const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new PspError('Délai dépassé chez le prestataire', { retryable: true, code: 'timeout' })), ms))]);

export async function pspCall(fn, ms = 20_000) {
  if (Date.now() < breaker.openUntil) throw new PspError('Prestataire momentanément indisponible', { retryable: true, code: 'network_unavailable' });
  try {
    const r = await withTimeout(fn(getPsp()), ms);
    breaker.fails = 0;
    return r;
  } catch (e) {
    const err = e instanceof PspError ? e : new PspError(e.message || 'Erreur prestataire', { retryable: true, code: 'psp_error' });
    if (err.retryable && ++breaker.fails >= 5) breaker.openUntil = Date.now() + 30_000;
    throw err;
  }
}
