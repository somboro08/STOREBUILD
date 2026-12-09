import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';

process.env.DB_DRIVER = 'pglite';
process.env.OTP_FIXED = '123456';
process.env.RATE_LIMIT_DISABLED = 'true';
process.env.UPLOAD_DIR = path.join(os.tmpdir(), `ws-uploads-${process.pid}`);
process.env.ADMIN_PHONES = '0197000009';
process.env.MERCHANT_AUTO_APPROVE = 'true';
process.env.DESTINATION_COOLDOWN_HOURS = '0';

export const S = {};

export async function start() {
  const { initDb } = await import('../src/db.js');
  const { createApp } = await import('../src/app.js');
  const { getPsp } = await import('../src/payments/psp.js');
  const { runJobsOnce } = await import('../src/payments/jobs.js');
  S.db = (await import('../src/db.js')).db;
  S.psp = getPsp();
  S.runJobsOnce = runJobsOnce;
  S.resetBreaker = (await import('../src/payments/psp.js')).resetBreaker;
  await initDb();
  S.server = createApp().listen(0);
  S.base = `http://127.0.0.1:${S.server.address().port}`;
}

export async function stop() {
  S.server.close();
  await (await import('../src/db.js')).closeDb();
}

export async function api(method, p, body, token, headers = {}) {
  const res = await fetch(S.base + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, json, headers: res.headers };
}

export async function login(phone, name) {
  assert.equal((await api('POST', '/auth/request-code', { phone })).status, 200);
  const r = await api('POST', '/auth/verify', { phone, code: '123456', name });
  assert.equal(r.status, 200);
  return r.json.token;
}

let n = 0;
export const op = (type, payload) => ({ id: `op${++n}`, type, payload, date: new Date().toISOString() });
export const push = (t, type, payload) => api('POST', '/sync/ops', op(type, payload), t);
export const key = () => `key-${++n}-${Math.random().toString(36).slice(2, 10)}`;

export const checkout = (token, body, k = key()) => api('POST', '/v1/checkout', { network: 'MTN MoMo', phone: '0197000099', delivery: false, confirmDuplicate: true, ...body }, token, { 'Idempotency-Key': k });
export const idem = (method, p, body, token, k = key()) => api(method, p, body, token, { 'Idempotency-Key': k });
export const jobs = () => S.runJobsOnce({ force: true });

export async function webhook(evt, opts = {}) {
  const { body, headers } = S.psp.signed(evt, opts.secret, opts.ts);
  const res = await fetch(`${S.base}/v1/webhooks/psp/mock`, { method: 'POST', headers, body });
  return { status: res.status, json: await res.json() };
}

/** Le client valide (ou refuse) sur son téléphone : webhook du prestataire + tâches de fond. */
export async function settle(intentId, override = {}, { hook = true } = {}) {
  const evt = S.psp.resolve(intentId, override);
  let w = null;
  if (evt && hook) w = await webhook(evt);
  await jobs();
  return { evt, w };
}

export async function activate(token, channelId) {
  const r = await idem('POST', `/v1/merchants/${channelId}/activate`, { legalName: 'Entreprise Test SARL' }, token);
  assert.ok([200, 201].includes(r.status), JSON.stringify(r.json));
  return r.json;
}

export async function buyOnline(token, body) {
  const r = await checkout(token, body);
  assert.ok([200, 201].includes(r.status), JSON.stringify(r.json));
  await settle(r.json.intent.id);
  return r.json.intent.id;
}

export const snapshot = async (token) => (await api('GET', '/sync/snapshot', null, token)).json;
export const intent = async (id, token) => (await api('GET', `/v1/payment-intents/${id}`, null, token)).json.intent;
