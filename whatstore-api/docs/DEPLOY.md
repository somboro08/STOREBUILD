# Déployer Whatstore sur un VPS

Ce guide met l'API en ligne sur un VPS Ubuntu (22.04 ou 24.04) avec PostgreSQL et HTTPS automatique. Compte environ 30 minutes.

## 0. Ce qu'il te faut
- Un VPS (2 Go de RAM suffisent pour démarrer ; 1 vCPU) avec accès SSH.
- Le nom de domaine `whatstore.store` et la possibilité de modifier ses DNS.
- Un service SMS pour envoyer le code de connexion (voir étape 5).

## 1. DNS
Chez ton registrar, crée deux enregistrements **A** vers l'adresse IP du VPS :
- `whatstore.store` → IP du VPS (liens partagés, fichiers de liens profonds)
- `api.whatstore.store` → IP du VPS (utilisé par l'application)

Attends la propagation (quelques minutes) : `ping api.whatstore.store` doit répondre avec ton IP.

## 2. Préparer le serveur
```bash
ssh root@IP_DU_VPS
# envoie le dossier du projet (depuis ton ordinateur) :
#   scp whatstore-api.zip root@IP_DU_VPS:/root/
apt-get update && apt-get -y install unzip
mkdir -p /opt && cd /opt && unzip /root/whatstore-api.zip
cd /opt/whatstore-api
bash deploy/setup-vps.sh        # Docker, pare-feu (22, 80, 443), fail2ban, mises à jour de sécurité
```

## 3. Configurer
```bash
cp .env.production.example .env
nano .env
```
À remplir obligatoirement :
- `DB_PASSWORD` et `JWT_SECRET` : `openssl rand -hex 32` (un secret différent pour chacun).
- `PSP_WEBHOOK_SECRET` : `openssl rand -hex 32` (le même que celui donné au prestataire de paiement).
- `ADMIN_PHONES` : ton numéro (format `2290197000000`), pour accéder aux fonctions d'administration.
- `APP_DOMAIN`, `API_DOMAIN`, `PUBLIC_URL` si ton domaine est différent.

## 4. Lancer
```bash
./deploy/update.sh
```
Le script vérifie la configuration, sauvegarde, construit, démarre et attend que l'API réponde. Ensuite :
```bash
curl https://api.whatstore.store/health      # {"ok":true}
docker compose logs -f api                   # journaux en direct
```
La base de données se crée toute seule au premier démarrage.

## 5. SMS (code de connexion)
Avec `SMS_PROVIDER=console` aucun SMS n'est envoyé : le code s'affiche seulement dans les journaux. C'est utile pour tester, **pas pour de vrais utilisateurs**.
Pour de vrais SMS : `SMS_PROVIDER=webhook`, `SMS_WEBHOOK_URL` = l'adresse de ton service SMS (il reçoit `{ "to": "...", "message": "..." }` en POST avec `Authorization: Bearer SMS_WEBHOOK_TOKEN`). Adapte `src/sms.js` si ton fournisseur attend un autre format.

## 6. Brancher l'application Flutter
Dans `lib/brand.dart` de l'application :
- `apiBaseUrl = 'https://api.whatstore.store'`
- `demoData = false`
Puis reconstruis l'application (`flutter build apk --release`).

## 7. Sauvegardes (obligatoire)
```bash
crontab -e
# chaque nuit à 2 h :
0 2 * * * cd /opt/whatstore-api && ./deploy/backup.sh >> /var/log/whatstore-backup.log 2>&1
```
Les sauvegardes sont dans `/var/backups/whatstore` (14 jours conservés). **Copie-les aussi hors du serveur** (autre machine, stockage objet) : sinon une panne du disque emporte tout.
Restaurer : `./deploy/restore.sh /var/backups/whatstore/db-AAAAMMJJ-HHMMSS.sql.gz`. **Teste une restauration une fois** avant d'en avoir besoin.

## 8. Mettre à jour
Remplace les fichiers du projet (en gardant `.env`), puis `./deploy/update.sh`. Les migrations de base sont appliquées automatiquement et ne détruisent rien.

## 9. Surveillance minimale
- Un contrôle externe gratuit (UptimeRobot, Better Stack) sur `https://api.whatstore.store/health`.
- Chaque jour, regarde `GET /v1/admin/reconcile` (connecté avec un compte admin) : `{"ok": true}` signifie que la comptabilité est cohérente. Sinon, la liste des anomalies est fournie.
- `GET /v1/admin/payments/review` : paiements à examiner (montant incohérent) et remboursements qui n'ont pas abouti.

## 10. Avant d'accepter de l'argent réel
1. Branche un vrai prestataire de paiement (`docs/PAYMENTS.md`), retire `ALLOW_MOCK_PAYMENTS=true`.
2. Configure le webhook chez le prestataire : `https://api.whatstore.store/v1/webhooks/psp/<nom-de-ton-adaptateur>`.
3. Teste de bout en bout avec le bac à sable du prestataire, puis avec de petits montants réels.
4. Mets `MERCHANT_AUTO_APPROVE=false` : tu valides chaque caisse (`POST /v1/admin/merchants/:id/approve`).
5. Vérifie la situation réglementaire de l'encaissement pour compte de tiers (voir `docs/PAYMENTS.md`).
6. Fais relire les textes légaux de l'application par un juriste.

## Dépannage
| Symptôme | Piste |
|---|---|
| `https` ne marche pas | DNS pas encore propagé, ou ports 80/443 bloqués : `docker compose logs caddy` |
| L'API redémarre en boucle | `.env` incomplet : `docker compose logs api` (le message dit quelle variable manque) |
| Aucun SMS reçu | `SMS_PROVIDER=console` : le code est dans `docker compose logs api` |
| Erreur « PSP_PROVIDER=mock interdit » | mets `ALLOW_MOCK_PAYMENTS=true` (démo uniquement) ou branche un vrai prestataire |
