import crypto from 'node:crypto';
import { db } from '../db.js';
import { HttpError } from '../util.js';

/**
 * Idempotence des requêtes d'écriture (en-tête Idempotency-Key) :
 *  - même clé + même requête -> on rejoue la réponse enregistrée (aucun second traitement, aucun second débit) ;
 *  - même clé + requête différente -> 422 ; même clé encore en cours -> 409 (le client réessaie) ;
 *  - erreurs serveur (5xx) : la clé est libérée pour permettre un nouvel essai.
 */
export function idempotent(route, fn) {
  return async (req, res, next) => {
    try {
      const key = req.get('Idempotency-Key');
      if (!key || key.length < 8 || key.length > 128) throw new HttpError(400, 'En-tête Idempotency-Key obligatoire (8 à 128 caractères)', 'idempotency_key_required');
      const hash = crypto.createHash('sha256').update(JSON.stringify([route, req.params, req.body ?? {}])).digest('hex');
      const uid = req.user.id;
      const ins = await db.query('INSERT INTO idempotency_keys (user_id, key, route, request_hash) VALUES ($1,$2,$3,$4) ON CONFLICT (user_id, key) DO NOTHING RETURNING key', [uid, key, route, hash]);
      if (!ins.rows.length) {
        const row = (await db.query('SELECT * FROM idempotency_keys WHERE user_id=$1 AND key=$2', [uid, key])).rows[0];
        if (!row) throw new HttpError(409, 'Réessaie dans un instant', 'request_in_progress');
        if (row.request_hash !== hash) throw new HttpError(422, "Cette clé d'idempotence a déjà servi pour une autre requête", 'idempotency_key_reuse');
        if (row.state === 'done') {
          res.set('Idempotent-Replayed', 'true');
          return res.status(row.status_code).json(row.response);
        }
        if (Date.now() - new Date(row.created_at).getTime() < 60_000) throw new HttpError(409, 'Requête identique en cours de traitement', 'request_in_progress');
        await db.query('UPDATE idempotency_keys SET created_at=now() WHERE user_id=$1 AND key=$2', [uid, key]); // traitement précédent interrompu : on reprend
      }
      let status = 200;
      let body;
      try {
        const r = await fn(req);
        status = r.status || 200;
        body = r.body;
      } catch (e) {
        if (e instanceof HttpError && e.status < 500) {
          status = e.status;
          body = { message: e.message, ...(e.code ? { code: e.code } : {}), ...(e.extra || {}) };
        } else {
          await db.query('DELETE FROM idempotency_keys WHERE user_id=$1 AND key=$2', [uid, key]);
          throw e;
        }
      }
      await db.query("UPDATE idempotency_keys SET state='done', status_code=$3, response=$4::jsonb WHERE user_id=$1 AND key=$2", [uid, key, status, JSON.stringify(body)]);
      res.status(status).json(body);
    } catch (e) {
      next(e);
    }
  };
}
