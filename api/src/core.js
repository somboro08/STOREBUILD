import crypto from 'node:crypto';
import { config } from './config.js';
import { HttpError, int, str } from './util.js';

export const uid = (p) => `${p}_${crypto.randomUUID()}`;

export const notice = (q, userId, title, body = '') =>
  q.query('INSERT INTO notices (id,user_id,title,body) VALUES ($1,$2,$3,$4)', [uid('n'), userId, title, body]);

export const freshItem = async (q, id) => (await q.query('SELECT * FROM catalog_items WHERE id=$1', [id])).rows[0];

/** Mouvement de stock unique : produit, historique, publication en ligne liée, alertes « de retour en stock ». */
export async function applyStock(q, it, delta, kind, note = '', by = '', id = null) {
  const before = Number(it.stock);
  const after = Math.max(0, before + delta);
  await q.query('UPDATE catalog_items SET stock=$2 WHERE id=$1', [it.id, after]);
  await q.query(
    'INSERT INTO stock_movements (id, item_id, channel_id, delta, kind, note, by_name, balance_after) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO NOTHING',
    [id || uid('m'), it.id, it.channel_id, after - before, kind, note, by, after],
  );
  if (it.post_id) await q.query('UPDATE posts SET stock=$2, sold=($2<=0) WHERE id=$1', [it.post_id, after]);
  if (before <= 0 && after > 0) {
    const subs = (await q.query('SELECT user_id FROM stock_alerts WHERE item_id=$1', [it.id])).rows;
    for (const sub of subs) await notice(q, sub.user_id, `De retour : ${it.name}`, 'Ce produit est de nouveau disponible.');
    await q.query('DELETE FROM stock_alerts WHERE item_id=$1', [it.id]);
  }
  it.stock = after;
  return after;
}

/** Répercute un mouvement de stock d'une publication en ligne sur le produit de catalogue lié. */
export async function mirrorToCatalog(q, postId, delta, kind, by = '') {
  const it = (await q.query('SELECT * FROM catalog_items WHERE post_id=$1 AND active', [postId])).rows[0];
  if (it) await applyStock(q, it, delta, kind, '', by);
}

/** Lit un panier et recalcule tout côté serveur (prix, frais de livraison, boutiques). Aucun effet sur le stock : voir holdStock. */
export async function resolveCart(q, user, lines, delivery) {
  if (!Array.isArray(lines) || !lines.length || lines.length > 50) throw new HttpError(400, 'Panier invalide', 'invalid_cart');
  let items = 0;
  const resolved = [];
  const chans = new Map();
  for (const l of lines) {
    const qty = int(l.q, 1, 99);
    const post = (
      await q.query(
        `SELECT p.*, c.delivers, c.delivery_fee, c.owner_id, c.name AS channel_name FROM posts p JOIN channels c ON c.id=p.channel_id WHERE p.id=$1`,
        [str(l.p, 80)],
      )
    ).rows[0];
    if (!post || post.price == null) throw new HttpError(404, 'Produit introuvable', 'product_not_found');
    if (post.sold) throw new HttpError(409, `« ${post.title} » est terminé`, 'sold_out');
    if (post.owner_id === user.id && !config.allowSelfPurchase) throw new HttpError(403, 'Tu ne peux pas acheter dans ta propre boutique', 'own_store');
    const variant = str(l.v ?? '', 50);
    if ((post.variants || []).length && !post.variants.includes(variant)) throw new HttpError(400, `Choisis une option pour « ${post.title} »`, 'variant_required');
    if (post.stock != null && post.stock < qty) throw new HttpError(409, `Stock insuffisant pour « ${post.title} »`, 'insufficient_stock');
    items += post.price * qty;
    chans.set(post.channel_id, { fee: post.delivery_fee, delivers: post.delivers, owner: post.owner_id, name: post.channel_name });
    resolved.push({ channel_id: post.channel_id, post_id: post.id, title: post.title, unit_price: post.price, qty, variant });
  }
  const fees = {};
  let feeTotal = 0;
  if (delivery) {
    for (const [cid, c] of chans) {
      if (!c.delivers) throw new HttpError(400, `« ${c.name} » ne propose pas la livraison`, 'delivery_unavailable');
      fees[cid] = c.fee;
      feeTotal += c.fee;
    }
  }
  return { resolved, items, fees, feeTotal, total: items + feeTotal, chans };
}

/** Réserve le stock d'un panier (décrément atomique, échoue si le stock a changé entre-temps). */
export async function holdStock(q, resolved, by = '') {
  for (const l of resolved) {
    const r = await q.query('UPDATE posts SET stock = stock - $2, sold = (stock - $2) <= 0 WHERE id=$1 AND stock IS NOT NULL AND stock >= $2 RETURNING id', [l.post_id, l.qty]);
    if (r.rows.length) {
      await mirrorToCatalog(q, l.post_id, -l.qty, 'vente_en_ligne', by);
    } else {
      const p = (await q.query('SELECT stock FROM posts WHERE id=$1', [l.post_id])).rows[0];
      if (!p) throw new HttpError(404, 'Produit introuvable', 'product_not_found');
      if (p.stock != null) throw new HttpError(409, `Stock insuffisant pour « ${l.title} »`, 'insufficient_stock');
    }
  }
}

/** Restitue le stock réservé (commande annulée, paiement échoué ou expiré). */
export async function releaseStock(q, lines) {
  for (const l of lines) {
    const r = await q.query('UPDATE posts SET stock = stock + $2, sold = false WHERE id=$1 AND stock IS NOT NULL RETURNING id', [l.post_id, l.qty]);
    if (r.rows.length) await mirrorToCatalog(q, l.post_id, l.qty, 'retour');
  }
}
