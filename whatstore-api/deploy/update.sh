#!/usr/bin/env bash
# Déploie / met à jour l'API (depuis le dossier du projet) : construit, redémarre, vérifie.
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f .env ] || { echo "❌ .env manquant (copie .env.production.example)"; exit 1; }
for v in DB_PASSWORD JWT_SECRET PSP_WEBHOOK_SECRET APP_DOMAIN API_DOMAIN; do
  grep -Eq "^$v=.+" .env || { echo "❌ $v n'est pas rempli dans .env"; exit 1; }
done
./deploy/backup.sh || echo "(pas de sauvegarde : première installation ?)"
docker compose build
docker compose up -d
echo "Attente de l'API..."
for i in $(seq 1 40); do
  if docker compose exec -T api wget -qO- http://127.0.0.1:3000/health >/dev/null 2>&1; then echo "✔ API en ligne"; docker compose ps; exit 0; fi
  sleep 3
done
echo "❌ L'API ne répond pas : docker compose logs --tail=100 api"; exit 1
