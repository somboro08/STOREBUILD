import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { activate, api, checkout, idem, intent, jobs, login, push, S, settle, snapshot, start, stop, webhook } from './setup.js';

let seller, buyer, buyer2, other, admin;
const bal = async (acc) => Number((await S.db.query('SELECT COALESCE(SUM(amount),0)::bigint AS s FROM ledger_entries WHERE account=$1', [acc])).rows[0].s);
const owedOf = async (acc) => -(await bal(acc));
const reconcile = async () => (await api('GET', '/v1/admin/reconcile', null, admin)).json;
const stockOf = async (post) => Number((await S.db.query('SELECT stock FROM posts WHERE id=$1', [post])).rows[0].stock);
const orderOf = async (ref) => (await S.db.query('SELECT * FROM orders WHERE ref=$1', [ref])).rows[0];
const merchant = async (token = seller) => (await api('GET', '/v1/merchants/pm1', null, token)).json.merchant;

before(async () => {
  await start();
  seller = await login('0197100001', 'Vendeuse');
  buyer = await login('0197100002', 'Client Un');
  buyer2 = await login('0197100003', 'Client Deux');
  other = await login('0197100004', 'Autre Boutique');
  admin = await login('0197000009', 'Admin');
  await push(seller, 'store.create', { entity: { id: 'pm1', name: 'Grande Boutique', category: 'Sacs', delivers: true, deliveryFee: 1000, phone: '0197100001' } });
  const post = (id, title, price, stock) => push(seller, 'post.create', { channelId: 'pm1', postId: id, entity: { id, type: 1, time: '09:00', title, text: title, price, stock, category: 'Sacs' } });
  await post('pp1', 'Sac', 1000, 6);
  await post('pp2', 'Stylo', 500, 100);
  await post('ppl', 'Rare', 300, 2);
  await push(other, 'store.create', { entity: { id: 'pm2', name: 'Boutique Sans Paiement', category: 'Mode', phone: '0197100004' } });
  await push(other, 'post.create', { channelId: 'pm2', postId: 'pq1', entity: { id: 'pq1', type: 1, time: '09:00', title: 'Robe', text: 'Robe', price: 700, stock: 5, category: 'Mode' } });
});
after(stop);

test('activation de la caisse : droits, validation, boutiques sans paiement', async () => {
  assert.equal((await idem('POST', '/v1/merchants/pm1/activate', { legalName: 'Boutique Test SARL' }, other)).status, 403);
  const noKey = await api('POST', '/v1/merchants/pm1/activate', { legalName: 'Boutique Test SARL' }, seller);
  assert.equal(noKey.status, 400);
  assert.equal(noKey.json.code, 'idempotency_key_required');
  assert.equal((await idem('POST', '/v1/merchants/pm1/activate', { legalName: 'ab' }, seller)).status, 400);
  const r = await idem('POST', '/v1/merchants/pm1/activate', { legalName: 'Boutique Test SARL' }, seller);
  assert.equal(r.status, 201);
  assert.equal(r.json.merchant.status, 'active');
  assert.equal((await idem('POST', '/v1/merchants/pm1/activate', { legalName: 'Boutique Test SARL' }, seller)).status, 201); // déjà active : sans effet
  assert.equal((await api('GET', '/v1/merchants/pm1', null, other)).status, 403);
  // la boutique qui n'a pas activé le paiement reste utilisable (commande à régler au retrait) mais ne peut pas encaisser en ligne
  const r2 = await checkout(buyer, { ref: 'NOPAY1', lines: [{ p: 'pq1', q: 1 }] });
  assert.equal(r2.status, 409);
  assert.equal(r2.json.code, 'merchant_payments_disabled');
  assert.equal((await push(buyer, 'order.create', { entity: { ref: 'NOPAY2', lines: [{ c: 'pm2', p: 'pq1', q: 1 }] } })).status, 200);
});

test('idempotence : même clé, requêtes simultanées, double clic, doublon après paiement', async () => {
  const body = { ref: 'PAY1', lines: [{ p: 'pp1', q: 2 }], phone: '0197100010' };
  const r1 = await checkout(buyer, body, 'idem-key-main-0001');
  assert.equal(r1.status, 201);
  assert.equal(r1.json.intent.status, 'processing');
  assert.equal(r1.json.intent.nextAction, 'confirm_on_phone');
  assert.equal(await stockOf('pp1'), 4); // stock réservé pendant le paiement
  assert.equal(S.psp.calls.collect, 1);
  const iid = r1.json.intent.id;

  // même clé + même requête : réponse rejouée, aucun second appel au prestataire
  const r2 = await checkout(buyer, body, 'idem-key-main-0001');
  assert.equal(r2.status, 201);
  assert.equal(r2.headers.get('idempotent-replayed'), 'true');
  assert.equal(r2.json.intent.id, iid);
  assert.equal(S.psp.calls.collect, 1);
  // même clé + requête différente
  const r3 = await checkout(buyer, { ...body, phone: '0197100011' }, 'idem-key-main-0001');
  assert.equal(r3.status, 422);
  assert.equal(r3.json.code, 'idempotency_key_reuse');

  // 5 requêtes simultanées avec la même clé
  const par = { ref: 'PAYP', lines: [{ p: 'pp2', q: 1 }], phone: '0197100012' };
  const before1 = S.psp.calls.collect;
  const res = await Promise.all(Array.from({ length: 5 }, () => checkout(buyer2, par, 'idem-key-par-0001')));
  assert.ok(res.every((x) => [200, 201, 409].includes(x.status)), JSON.stringify(res.map((x) => x.status)));
  assert.ok(res.some((x) => x.status === 201));
  assert.equal(Number((await S.db.query("SELECT count(*)::int AS n FROM payment_intents WHERE order_ref='PAYP'")).rows[0].n), 1);
  assert.equal(S.psp.calls.collect, before1 + 1);

  // double clic : autre clé, autre référence, même panier -> la demande en cours est renvoyée
  const r4 = await checkout(buyer, { ...body, ref: 'PAY1-bis' }, 'idem-key-other-0002');
  assert.equal(r4.status, 200);
  assert.equal(r4.json.reused, true);
  assert.equal(r4.json.intent.id, iid);
  assert.equal(await orderOf('PAY1-bis'), undefined);
  // même référence, nouvelle clé
  assert.equal((await checkout(buyer, body, 'idem-key-third-0003')).json.intent.id, iid);

  // paiement validé : commande payée, grand livre équilibré, commission prélevée
  await settle(iid);
  assert.equal((await intent(iid, buyer)).status, 'succeeded');
  assert.equal((await orderOf('PAY1')).status, 0);
  assert.equal((await orderOf('PAY1')).payment_mode, 'online');
  assert.equal(await bal('psp:clearing') >= 2000, true);
  assert.equal(await owedOf('m:pm1:pending') >= 1900, true);
  assert.equal(await owedOf('platform:revenue') >= 100, true);
  await settle((await S.db.query("SELECT id FROM payment_intents WHERE order_ref='PAYP'")).rows[0].id);

  // webhook rejoué : aucun effet
  const evt = S.psp.event('collect.succeeded', { id: 'evt_dup_1', reference: iid, pspRef: `mock_${iid}`, amount: 2000 });
  const pending = await owedOf('m:pm1:pending');
  assert.equal((await webhook(evt)).json.matched, true);
  assert.equal((await webhook(evt)).json.duplicate, true);
  assert.equal(await owedOf('m:pm1:pending'), pending);

  // le même panier ne peut pas être payé deux fois de suite…
  const dup = await checkout(buyer, { ...body, ref: 'PAY1-again', confirmDuplicate: false });
  assert.equal(dup.status, 409);
  assert.equal(dup.json.code, 'duplicate_payment');
  assert.equal(dup.json.orderRef, 'PAY1');
  // …sauf si le client confirme explicitement un nouvel achat identique
  const again = await checkout(buyer, { ...body, ref: 'PAY1-again', confirmDuplicate: true });
  assert.equal(again.status, 201);
  assert.equal((await idem('POST', `/v1/payment-intents/${again.json.intent.id}/cancel`, {}, buyer)).json.intent.status, 'cancelled');
  assert.equal(await stockOf('pp1'), 4);
  // un autre client ne voit pas ce paiement
  assert.equal((await api('GET', `/v1/payment-intents/${iid}`, null, buyer2)).status, 404);
  assert.equal((await reconcile()).ok, true);
});

test('échecs de paiement : solde, code secret, annulation, relance, limite de tentatives', async () => {
  const stock0 = await stockOf('pp2');
  const fail = async (ref, phone, code) => {
    const r = await checkout(buyer, { ref, lines: [{ p: 'pp2', q: 1 }], phone });
    assert.equal(r.status, 201);
    await settle(r.json.intent.id);
    const it = await intent(r.json.intent.id, buyer);
    assert.equal(it.status, 'failed');
    assert.equal(it.failure.code, code);
    assert.equal(it.failure.retryable, true);
    assert.ok(it.failure.message.length > 5);
    assert.equal((await orderOf(ref)).status, 6);
    assert.equal(await stockOf('pp2'), stock0); // le stock est restitué
    return r.json.intent.id;
  };
  const first = await fail('PAYF1', '0197100001', 'insufficient_funds');
  await fail('PAYF2', '0197100002', 'wrong_pin');
  await fail('PAYF3', '0197100004', 'user_cancelled');
  // le client réessaie avec un autre numéro : même commande, nouvelle tentative
  const retry = await checkout(buyer, { ref: 'PAYF1', lines: [{ p: 'pp2', q: 1 }], phone: '0197100020' });
  assert.equal(retry.status, 201);
  assert.notEqual(retry.json.intent.id, first);
  await settle(retry.json.intent.id);
  assert.equal((await orderOf('PAYF1')).status, 0);
  assert.equal(await stockOf('pp2'), stock0 - 1);
  // panier modifié sur une commande échouée : refusé
  const changed = await checkout(buyer, { ref: 'PAYF2', lines: [{ p: 'pp2', q: 3 }], phone: '0197100021' });
  assert.equal(changed.json.code, 'order_changed');

  // trop d'échecs : blocage temporaire
  const buyer3 = await login('0197100005', 'Client Trois');
  for (let i = 0; i < 5; i++) {
    const r = await checkout(buyer3, { ref: `VEL${i}`, lines: [{ p: 'pp2', q: 1 }], phone: '0197100001' });
    await settle(r.json.intent.id);
  }
  const blocked = await checkout(buyer3, { ref: 'VEL9', lines: [{ p: 'pp2', q: 1 }] });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.json.code, 'too_many_attempts');
  assert.equal((await reconcile()).ok, true);
});

test('expiration, paiement tardif, plus de stock, prestataire en panne', async () => {
  // le client ne valide jamais : expiration, stock restitué
  const stock0 = await stockOf('pp2');
  const e = await checkout(buyer, { ref: 'PAYE1', lines: [{ p: 'pp2', q: 1 }], phone: '0197100003' });
  const eid = e.json.intent.id;
  assert.equal((await settle(eid)).evt, null);
  assert.equal(await stockOf('pp2'), stock0 - 1);
  await S.db.query("UPDATE payment_intents SET expires_at = now() - interval '1 minute' WHERE id=$1", [eid]);
  await jobs();
  const exp = await intent(eid, buyer);
  assert.equal(exp.status, 'expired');
  assert.equal(exp.failure.code, 'expired');
  assert.equal(await stockOf('pp2'), stock0);
  // …puis il valide quand même (paiement tardif) : la commande est rétablie car le stock est là
  await settle(eid, { status: 'succeeded' });
  assert.equal((await intent(eid, buyer)).status, 'succeeded');
  assert.equal((await orderOf('PAYE1')).status, 0);
  assert.equal(await stockOf('pp2'), stock0 - 1);

  // paiement tardif alors que le dernier exemplaire est parti : remboursement automatique
  const l1 = await checkout(buyer, { ref: 'PAYL1', lines: [{ p: 'ppl', q: 2 }], phone: '0197100003' });
  const lid = l1.json.intent.id;
  await S.db.query("UPDATE payment_intents SET expires_at = now() - interval '1 minute' WHERE id=$1", [lid]);
  await jobs();
  assert.equal((await intent(lid, buyer)).status, 'expired');
  const l2 = await checkout(buyer2, { ref: 'PAYL2', lines: [{ p: 'ppl', q: 2 }], phone: '0197100030' });
  await settle(l2.json.intent.id);
  assert.equal(await stockOf('ppl'), 0);
  const refundsBefore = S.psp.calls.refund;
  await settle(lid, { status: 'succeeded' });
  assert.equal((await orderOf('PAYL1')).status, 6);
  const rf = (await S.db.query("SELECT * FROM refunds WHERE intent_id=$1", [lid])).rows[0];
  assert.equal(rf.kind, 'late_payment');
  assert.equal(rf.status, 'succeeded');
  assert.equal(S.psp.calls.refund, refundsBefore + 1);
  assert.equal(await bal('platform:suspense'), 0);

  // prestataire en panne au moment de payer : la demande est reprise par la tâche de fond
  S.psp.fail.collect = 1;
  const d1 = await checkout(buyer, { ref: 'PAYD1', lines: [{ p: 'pp2', q: 1 }], phone: '0197100031' });
  assert.equal(d1.status, 201);
  assert.equal(d1.json.intent.status, 'requires_payment');
  await jobs();
  assert.equal((await intent(d1.json.intent.id, buyer)).status, 'processing');
  await settle(d1.json.intent.id);
  assert.equal((await orderOf('PAYD1')).status, 0);
  // panne durable : après plusieurs essais, échec propre et stock restitué
  const stockD = await stockOf('pp2');
  S.psp.fail.collect = 99;
  const d2 = await checkout(buyer, { ref: 'PAYD2', lines: [{ p: 'pp2', q: 1 }], phone: '0197100032' });
  for (let i = 0; i < 6; i++) await jobs();
  const dead = await intent(d2.json.intent.id, buyer);
  assert.equal(dead.status, 'failed');
  assert.equal(dead.failure.code, 'network_unavailable');
  assert.equal(await stockOf('pp2'), stockD);
  S.psp.fail.collect = 0;
  S.resetBreaker();
  assert.equal((await reconcile()).ok, true);
});

test('webhooks sécurisés, interrogation du prestataire, annulation, montant incohérent', async () => {
  const evt = S.psp.event('collect.succeeded', { id: 'evt_bad_1', reference: 'x', pspRef: 'y', amount: 1 });
  assert.equal((await webhook(evt, { secret: 'mauvais-secret' })).status, 401);
  assert.equal((await webhook(evt, { ts: Date.now() - 3600_000 })).status, 401); // trop ancien : rejeu
  // sans webhook : la page de suivi interroge le prestataire
  const p = await checkout(buyer, { ref: 'PAYPOLL', lines: [{ p: 'pp2', q: 1 }], phone: '0197100040' });
  S.psp.resolve(p.json.intent.id);
  assert.equal((await intent(p.json.intent.id, buyer)).status, 'succeeded');
  // annulation pendant l'attente
  const c1 = await checkout(buyer, { ref: 'PAYC1', lines: [{ p: 'pp2', q: 1 }], phone: '0197100041' });
  const stockC = await stockOf('pp2');
  assert.equal((await idem('POST', `/v1/payment-intents/${c1.json.intent.id}/cancel`, {}, buyer)).json.intent.status, 'cancelled');
  assert.equal(await stockOf('pp2'), stockC + 1);
  assert.equal((await orderOf('PAYC1')).status, 4);
  // annulation alors que le client a déjà payé : refusée, la commande est payée
  const c2 = await checkout(buyer, { ref: 'PAYC2', lines: [{ p: 'pp2', q: 1 }], phone: '0197100042' });
  S.psp.resolve(c2.json.intent.id);
  const cancel = await idem('POST', `/v1/payment-intents/${c2.json.intent.id}/cancel`, {}, buyer);
  assert.equal(cancel.status, 409);
  assert.equal(cancel.json.code, 'already_paid');
  assert.equal((await orderOf('PAYC2')).status, 0);
  // montant différent chez le prestataire : mis en revue, rien n'est crédité
  const m = await checkout(buyer, { ref: 'PAYM1', lines: [{ p: 'pp2', q: 1 }], phone: '0197100043' });
  await settle(m.json.intent.id, { amount: 1 });
  const mi = await intent(m.json.intent.id, buyer);
  assert.equal(mi.status, 'review');
  assert.equal(mi.review, 'amount_mismatch');
  assert.equal(Number((await S.db.query('SELECT count(*)::int AS n FROM ledger_txns WHERE id=$1', [`pay:${m.json.intent.id}`])).rows[0].n), 0);
  assert.equal((await api('GET', '/v1/admin/payments/review', null, admin)).json.intents.length, 1);
  assert.equal((await api('GET', '/v1/admin/reconcile', null, seller)).status, 403);
  assert.equal((await reconcile()).ok, true);
});

test('fonds en attente puis disponibles, comptes de retrait, retraits, doubles clics et pannes', async () => {
  const before = await merchant();
  assert.ok(before.pending > 0);
  assert.equal(before.available, 0);
  // livraison confirmée : l'argent devient disponible (2000 - 5 % = 1900)
  for (const s of [1, 2, 3]) assert.equal((await push(seller, 'order.status', { ref: 'PAY1', status: s })).status, 200);
  assert.equal((await merchant()).available, 1900);
  // 2e commande livrée pour avoir de quoi tester les retraits simultanés (+ 1900)
  const x = await checkout(buyer2, { ref: 'PAYX', lines: [{ p: 'pp2', q: 4 }], phone: '0197100050' });
  await settle(x.json.intent.id);
  for (const s of [1, 2, 3]) await push(seller, 'order.status', { ref: 'PAYX', status: s });
  assert.equal((await merchant()).available, 3800);

  // compte de retrait : vérification par code SMS
  const mk = (phone) => idem('POST', '/v1/merchants/pm1/destinations', { kind: 'mobile_money', network: 'MTN MoMo', phone, holder: 'Vendeuse Test' }, seller);
  const d1 = (await mk('0197100060')).json.destination;
  assert.equal(d1.status, 'pending_verification');
  assert.ok(d1.phone.endsWith('0060') && d1.phone.includes('•'));
  const poReq = (dest, amount, k) => idem('POST', '/v1/merchants/pm1/payouts', { destinationId: dest, amount }, seller, k);
  assert.equal((await poReq(d1.id, 1000)).json.code, 'destination_not_verified');
  assert.equal((await api('POST', `/v1/merchants/pm1/destinations/${d1.id}/verify`, { code: '000000' }, seller)).status, 400);
  assert.equal((await api('POST', `/v1/merchants/pm1/destinations/${d1.id}/verify`, { code: '123456' }, seller)).json.destination.status, 'active');
  assert.equal((await poReq(d1.id, 1000, undefined)).status, 201);
  // valeurs refusées
  assert.equal((await poReq(d1.id, 500)).json.code, 'below_minimum');
  assert.equal((await poReq(d1.id, 99999)).json.code, 'insufficient_balance');
  assert.equal((await idem('POST', '/v1/merchants/pm1/payouts', { destinationId: d1.id, amount: 1000 }, other)).status, 403);
  // le premier retrait est passé : 1000 débités, frais 100, 900 envoyés
  let pos = (await api('GET', '/v1/merchants/pm1/payouts', null, seller)).json.items;
  assert.equal(pos[0].status, 'succeeded');
  assert.equal(pos[0].fee, 100);
  assert.equal(pos[0].net, 900);
  assert.equal((await merchant()).available, 2800);
  // même clé : pas de second retrait
  const kk = 'payout-key-0000001';
  const a1 = await poReq(d1.id, 1000, kk);
  const a2 = await poReq(d1.id, 1000, kk);
  assert.equal(a2.headers.get('idempotent-replayed'), 'true');
  assert.equal(a1.json.payout.id, a2.json.payout.id);
  assert.equal((await merchant()).available, 1800);
  // deux retraits simultanés qui dépassent le solde : un seul passe
  const race = await Promise.all([poReq(d1.id, 1500), poReq(d1.id, 1500)]);
  assert.deepEqual(race.map((r) => r.status).sort(), [201, 400]);
  assert.equal((await merchant()).available, 300);

  // retrait qui reste en attente chez le prestataire (…8888) : double clic refusé, puis échec -> fonds restitués
  await jobs();
  const base = (await merchant()).available;
  await push(seller, 'noop', {}); // opération inconnue : ignorée sans effet
  // remettre de l'argent : annuler le retrait n'est pas possible, on crédite via une 3e commande livrée
  const y = await checkout(buyer2, { ref: 'PAYY', lines: [{ p: 'pp2', q: 4 }], phone: '0197100051' });
  await settle(y.json.intent.id);
  for (const s of [1, 2, 3]) await push(seller, 'order.status', { ref: 'PAYY', status: s });
  const avail = (await merchant()).available;
  assert.equal(avail, base + 1900);
  const d2 = (await mk('0197108888')).json.destination;
  await api('POST', `/v1/merchants/pm1/destinations/${d2.id}/verify`, { code: '123456' }, seller);
  const w1 = await poReq(d2.id, 1000);
  assert.equal(w1.json.payout.status, 'processing');
  assert.equal((await poReq(d2.id, 1000)).json.code, 'duplicate_payout');
  assert.equal((await merchant()).available, avail - 1000);
  await webhook(S.psp.settlePayout(w1.json.payout.id, 'failed', 'declined'));
  assert.equal((await merchant()).available, avail); // fonds restitués
  // retrait en attente qui aboutit
  const w2 = await poReq(d2.id, 1000);
  await webhook(S.psp.settlePayout(w2.json.payout.id, 'succeeded'));
  assert.equal((await merchant()).available, avail - 1000);
  // compte invalide (…9999) : échec immédiat, fonds restitués
  const d3 = (await mk('0197109999')).json.destination;
  await api('POST', `/v1/merchants/pm1/destinations/${d3.id}/verify`, { code: '123456' }, seller);
  const w3 = await poReq(d3.id, 1000);
  assert.equal(w3.json.payout.status, 'failed');
  assert.equal(w3.json.payout.failure.code, 'invalid_number');
  assert.equal((await merchant()).available, avail - 1000);
  // relevé de la caisse
  const st = (await api('GET', '/v1/merchants/pm1/statement', null, seller)).json.items;
  assert.ok(st.some((x) => x.kind === 'payment') && st.some((x) => x.kind === 'release') && st.some((x) => x.kind === 'payout'));
  assert.equal((await reconcile()).ok, true);
});

test('remboursement : commande annulée, relances en cas de panne, idempotence', async () => {
  const r = await checkout(buyer, { ref: 'PAYR1', lines: [{ p: 'pp2', q: 2 }], phone: '0197100070' });
  await settle(r.json.intent.id);
  const pendingBefore = await owedOf('m:pm1:pending');
  const revBefore = await owedOf('platform:revenue');
  assert.equal((await push(buyer, 'order.status', { ref: 'PAYR1', status: 4 })).status, 200);
  assert.equal((await orderOf('PAYR1')).refunded, false);
  const calls = S.psp.calls.refund;
  S.psp.fail.refund = 2; // le prestataire échoue deux fois
  for (let i = 0; i < 5; i++) {
    await S.db.query('UPDATE refunds SET next_attempt_at = now()');
    await jobs();
  }
  const o = await orderOf('PAYR1');
  assert.equal(o.refunded, true);
  assert.equal(o.payment_state, 'refunded');
  assert.equal(S.psp.calls.refund, calls + 1); // un seul vrai remboursement
  assert.equal((await S.db.query("SELECT status FROM refunds WHERE order_ref='PAYR1'")).rows[0].status, 'succeeded');
  assert.equal(await owedOf('m:pm1:pending'), pendingBefore - 950); // 2 × 500 - 5 % de commission rendue au client
  assert.equal(await owedOf('platform:revenue'), revBefore - 50);
  // annuler deux fois ne rembourse pas deux fois
  assert.equal((await push(buyer, 'order.status', { ref: 'PAYR1', status: 4 })).status, 200);
  await jobs();
  assert.equal(S.psp.calls.refund, calls + 1);
  // une commande déjà livrée ne peut plus être annulée
  assert.equal((await push(buyer, 'order.status', { ref: 'PAY1', status: 4 })).status, 409);
  const rec = await reconcile();
  assert.deepEqual(rec.issues, []);
  assert.equal(rec.ok, true);
});

test('administration : suspension de caisse et validation manuelle', async () => {
  assert.equal((await api('POST', '/v1/admin/merchants/pm1/suspend', { reason: 'test' }, seller)).status, 403);
  assert.equal((await api('POST', '/v1/admin/merchants/pm1/suspend', { reason: 'vérification' }, admin)).json.merchant.status, 'suspended');
  const r = await checkout(buyer2, { ref: 'SUSP1', lines: [{ p: 'pp2', q: 1 }] });
  assert.equal(r.json.code, 'merchant_payments_disabled');
  assert.equal((await api('POST', '/v1/admin/merchants/pm1/approve', {}, admin)).json.merchant.status, 'active');
  assert.equal((await reconcile()).ok, true);
});
