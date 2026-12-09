#!/usr/bin/env bash
# Restaure une sauvegarde de base : ./deploy/restore.sh /var/backups/whatstore/db-AAAAMMJJ-HHMMSS.sql.gz
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f "${1:-}" ] || { echo "Usage : $0 fichier.sql.gz"; exit 1; }
read -r -p "⚠ Ceci REMPLACE la base actuelle. Taper OUI pour continuer : " ok
[ "$ok" = "OUI" ] || exit 1
docker compose stop api
docker compose exec -T db psql -U whatstore -d postgres -c "DROP DATABASE IF EXISTS whatstore" -c "CREATE DATABASE whatstore OWNER whatstore"
gunzip -c "$1" | docker compose exec -T db psql -U whatstore -d whatstore
docker compose start api
echo "✔ Base restaurée"
