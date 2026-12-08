import { uid } from '../core.js';

/**
 * Grand livre en partie double. Montants en FCFA (entiers). Convention : débit > 0, crédit < 0 ; chaque transaction somme à 0.
 * Comptes : psp:clearing (argent détenu chez le prestataire), platform:revenue (commissions), platform:suspense (argent reçu
 * à rembourser), payout:clearing (retraits en cours), m:<boutique>:pending (ventes en attente de livraison),
 * m:<boutique>:available (retirable). Ce que la plateforme doit à une boutique = -somme du compte.
 */
export const ACC = {
  psp: 'psp:clearing',
  revenue: 'platform:revenue',
  suspense: 'platform:suspense',
  payout: 'payout:clearing',
  pending: (c) => `m:${c}:pending`,
  available: (c) => `m:${c}:available`,
};

/** Écrit une transaction équilibrée. id déterministe = idempotent : la rejouer ne fait rien (retourne false). */
export async function post(q, { id, kind, ref = '', memo = '', entries }) {
  const list = entries.filter((e) => e.amount !== 0);
  if (!list.every((e) => Number.isInteger(e.amount))) throw new Error('ledger: montant non entier');
  if (list.reduce((a, e) => a + e.amount, 0) !== 0) throw new Error(`ledger: transaction déséquilibrée (${kind})`);
  const txn = id || uid('lt');
  const ins = await q.query('INSERT INTO ledger_txns (id, kind, ref, memo) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING RETURNING id', [txn, kind, ref, memo]);
  if (!ins.rows.length) return false;
  for (const e of list) await q.query('INSERT INTO ledger_entries (txn_id, account, amount) VALUES ($1,$2,$3)', [txn, e.account, e.amount]);
  return true;
}

export async function balance(q, account) {
  const r = await q.query('SELECT COALESCE(SUM(amount),0)::bigint AS s FROM ledger_entries WHERE account=$1', [account]);
  return Number(r.rows[0].s);
}

/** Montant dû à la boutique (positif = la plateforme lui doit de l'argent). */
export const owed = async (q, account) => -(await balance(q, account));

const num = async (q, sql) => Number((await q.query(sql)).rows[0].s);

/** Contrôles d'intégrité comptable : endpoint admin et tests. */
export async function checkInvariants(q) {
  const issues = [];
  for (const b of (await q.query('SELECT txn_id, SUM(amount)::bigint AS s FROM ledger_entries GROUP BY txn_id HAVING SUM(amount) <> 0')).rows) issues.push({ type: 'unbalanced_txn', txn: b.txn_id, sum: Number(b.s) });
  for (const n of (await q.query("SELECT account, SUM(amount)::bigint AS s FROM ledger_entries WHERE account LIKE 'm:%:available' GROUP BY account HAVING SUM(amount) > 0")).rows) issues.push({ type: 'negative_merchant_balance', account: n.account, amount: -Number(n.s) });
  for (const o of (await q.query("SELECT i.id FROM payment_intents i WHERE i.status IN ('succeeded','refunded') AND NOT EXISTS (SELECT 1 FROM ledger_txns t WHERE t.id = 'pay:' || i.id OR t.id LIKE 'rcv:rf:' || i.id || ':%')")).rows) issues.push({ type: 'intent_without_ledger', intent: o.id });
  // argent chez le prestataire = encaissements - remboursements - retraits versés (recalculé depuis les tables opérationnelles)
  const rec = (await num(q, "SELECT COALESCE(SUM(amount),0)::bigint AS s FROM payment_intents WHERE status IN ('succeeded','refunded')")) + (await num(q, "SELECT COALESCE(SUM(amount),0)::bigint AS s FROM refunds WHERE kind='duplicate_charge'"));
  const ref = await num(q, "SELECT COALESCE(SUM(amount),0)::bigint AS s FROM refunds WHERE status='succeeded'");
  const out = await num(q, "SELECT COALESCE(SUM(net),0)::bigint AS s FROM merchant_payouts WHERE status='succeeded'");
  const psp = await balance(q, ACC.psp);
  if (psp !== rec - ref - out) issues.push({ type: 'psp_clearing_mismatch', ledger: psp, expected: rec - ref - out });
  const flight = await num(q, "SELECT COALESCE(SUM(net),0)::bigint AS s FROM merchant_payouts WHERE status IN ('requested','processing')");
  const pc = -(await balance(q, ACC.payout));
  if (pc !== flight) issues.push({ type: 'payout_clearing_mismatch', ledger: pc, expected: flight });
  return { ok: issues.length === 0, issues };
}
