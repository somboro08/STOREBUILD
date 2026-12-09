/** Codes d'échec normalisés (quel que soit le prestataire) + message affichable + possibilité de réessayer. */
export const FAILURES = {
  insufficient_funds: { message: 'Solde insuffisant sur ton compte mobile money.', retryable: true },
  wrong_pin: { message: 'Code secret incorrect.', retryable: true },
  declined: { message: 'Paiement refusé par ton opérateur.', retryable: true },
  user_cancelled: { message: 'Tu as annulé la demande de paiement.', retryable: true },
  timeout: { message: "Tu n'as pas validé la demande à temps.", retryable: true },
  invalid_number: { message: 'Numéro mobile money invalide.', retryable: true },
  limit_exceeded: { message: 'Plafond de ton compte mobile money atteint.', retryable: true },
  network_unavailable: { message: "L'opérateur est indisponible, réessaie dans un instant.", retryable: true },
  psp_error: { message: 'Erreur du service de paiement, réessaie.', retryable: true },
  expired: { message: 'La demande de paiement a expiré.', retryable: true },
  fraud_suspected: { message: 'Paiement bloqué par mesure de sécurité.', retryable: false },
};

export const failureInfo = (code) => {
  const c = FAILURES[code] ? code : 'declined';
  return { code: c, ...FAILURES[c] };
};

/** Erreur d'appel au prestataire. retryable : on peut réessayer sans risque de double débit (appel idempotent par référence). */
export class PspError extends Error {
  constructor(message, { retryable = true, code = 'psp_error' } = {}) {
    super(message);
    this.retryable = retryable;
    this.code = code;
  }
}
