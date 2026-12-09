# Système de paiement Whatstore

## Principe
- **Le paiement en ligne est facultatif, boutique par boutique.** Une boutique qui ne l'active pas continue de vendre normalement (commandes à régler au retrait ou à la livraison, contact, catalogue, caisse physique).
- **Activer le paiement** crée la **caisse** de la boutique : tout l'argent encaissé en ligne y arrive, puis elle le **retire** vers son compte Mobile Money ou bancaire.
- L'argent circule ainsi : client → prestataire de paiement (PSP) → caisse de la boutique (« en attente » jusqu'à la livraison, puis « disponible ») → retrait vers le compte de la boutique. La commission (5 %) est prélevée à l'encaissement, les frais de retrait (1 %, minimum 100 FCFA) au retrait.

## Garanties (toutes testées : `test/payments.test.js`)
| Risque | Protection |
|---|---|
| Clic multiple, requête rejouée | Clé d'idempotence obligatoire (`Idempotency-Key`) : même clé = même réponse, aucun second traitement ; requêtes simultanées = un seul traitement |
| Même panier payé deux fois | Empreinte du panier : une demande identique en cours est renvoyée ; déjà payée dans les 30 min = refusée (`duplicate_payment`) sauf confirmation explicite |
| Appel au prestataire répété | La référence envoyée au prestataire est l'identifiant unique de l'intention : un rappel ne double pas le débit |
| Webhook falsifié ou rejoué | Signature HMAC + horodatage (anti-rejeu) ; évènement dédupliqué par identifiant |
| Webhook en retard, en double, dans le désordre | Machine à états : un état final n'est jamais défait ; un succès tardif rétablit la commande si le stock existe, sinon **remboursement automatique** |
| Webhook perdu | Interrogation du prestataire (page de suivi + tâche de fond toutes les 15 s) |
| Prestataire en panne | Nouvelles tentatives, disjoncteur (30 s), puis échec propre avec stock restitué |
| Client qui ne valide pas | Expiration (10 min) après vérification auprès du prestataire ; stock restitué |
| Montant différent de celui attendu | Paiement mis en « revue », rien n'est crédité, visible par l'admin |
| Double débit chez le prestataire | Remboursement automatique du second encaissement |
| Annulation d'une commande payée | Remboursement idempotent avec relances ; le grand livre n'est écrit qu'une fois le prestataire confirmé |
| Double retrait / retraits simultanés | Caisse verrouillée pendant la vérification du solde ; retraits identiques rapprochés refusés |
| Retrait en panne ou incertain | Jamais annulé sans vérification chez le prestataire ; échec confirmé = fonds restitués |
| Fraude sur les retraits | Compte de retrait vérifié (SMS), délai de sécurité avant le 1er retrait, plafonds journaliers |
| Erreur comptable | Grand livre en partie double (chaque opération est équilibrée) + contrôle `GET /v1/admin/reconcile` |
| Abus | Plafonds par paiement et par jour, blocage après 5 échecs en 1 h |

## Parcours d'un paiement
1. L'application appelle `POST /v1/checkout` (panier, numéro, opérateur) avec une `Idempotency-Key`. Le serveur **recalcule les prix**, réserve le stock, crée la commande « en attente de paiement » et demande le paiement au prestataire.
2. Le client valide sur son téléphone. L'application interroge `GET /v1/payment-intents/:id` toutes les ~3 s.
3. Le prestataire envoie le webhook : la commande passe à « payée », le grand livre est écrit, la boutique est prévenue.
4. Livraison confirmée par la boutique (ou 72 h écoulées) : les fonds passent de « en attente » à « disponibles ».
5. La boutique demande un retrait : `POST /v1/merchants/:id/payouts`.

## Points d'accès (`/v1`)
| Méthode et chemin | Rôle |
|---|---|
| `POST /checkout` | Paiement d'une commande (idempotent) |
| `GET /payment-intents/:id` · `POST /payment-intents/:id/cancel` | Suivi · abandon |
| `POST /merchants/:channelId/activate` | Activer le paiement (propriétaire) |
| `GET /merchants/:channelId` · `/statement` | Solde (disponible, en attente) · relevé |
| `GET·POST /merchants/:channelId/destinations` · `POST …/:id/verify` · `DELETE …/:id` | Comptes de retrait |
| `POST·GET /merchants/:channelId/payouts` | Retraits |
| `POST /webhooks/psp/:provider` | Webhook du prestataire |
| `POST /admin/merchants/:channelId/approve\|suspend` · `POST /admin/destinations/:id/approve` | Validation (admin) |
| `GET /admin/reconcile` · `GET /admin/payments/review` · `POST /admin/jobs/run` | Contrôle comptable, anomalies, tâches de fond |

Codes d'erreur renvoyés (champ `code`) : `idempotency_key_required`, `idempotency_key_reuse`, `request_in_progress`, `merchant_payments_disabled`, `duplicate_payment`, `insufficient_stock`, `order_changed`, `too_many_attempts`, `amount_out_of_range`, `daily_limit_exceeded`, `destination_not_verified`, `destination_cooldown`, `below_minimum`, `insufficient_balance`, `duplicate_payout`, `already_paid`.
Échecs de paiement (champ `failure.code`) : `insufficient_funds`, `wrong_pin`, `declined`, `user_cancelled`, `timeout`, `invalid_number`, `limit_exceeded`, `network_unavailable`, `psp_error`, `expired`, `fraud_suspected`.

## Brancher un vrai prestataire
Aujourd'hui seul le **prestataire simulé** (`mock`) existe : il ne déplace aucun argent. Pour l'argent réel :
1. Choisis un prestataire qui propose à la fois l'**encaissement** Mobile Money et le **décaissement** (retraits) via API.
2. Copie `src/payments/psp-template.js`, implémente les méthodes (le fichier détaille les règles), enregistre l'adaptateur dans `src/payments/psp.js`.
3. Teste avec le bac à sable du prestataire : le simulateur (`mock-psp.js`) montre tous les comportements à couvrir (succès, refus, attente, panne, webhook).
4. Configure l'URL du webhook chez le prestataire et mets `PSP_PROVIDER` et `PSP_WEBHOOK_SECRET`.

Simulateur : le comportement dépend des 4 derniers chiffres du numéro : `0001` solde insuffisant · `0002` mauvais code · `0003` ne valide jamais · `0004` annule · autre : succès. Pour les retraits : `…9999` échec, `…8888` reste en attente.

## ⚠ Aspects réglementaires (à vérifier avant l'argent réel)
Encaisser de l'argent pour le compte de boutiques puis le leur reverser est une activité réglementée dans l'espace UEMOA (BCEAO : établissement de paiement, agrégateur, monnaie électronique). Deux voies habituelles : disposer toi-même de l'agrément, ou t'appuyer sur un prestataire agréé qui détient les fonds et gère les sous-comptes / répartitions, Whatstore tenant seulement la comptabilité et l'interface. Demande conseil à un juriste ou à ton prestataire avant le lancement. Ce logiciel ne remplace pas cette vérification.

## Limites actuelles
- Une seule instance de l'API (les tâches de fond ne sont pas coordonnées entre plusieurs serveurs).
- Un remboursement après libération automatique des fonds peut rendre la caisse d'une boutique négative : le contrôle `reconcile` le signale.
- Vérification d'identité (KYC) minimale : nom légal et numéro vérifié par SMS ; à renforcer selon l'exigence du prestataire.
