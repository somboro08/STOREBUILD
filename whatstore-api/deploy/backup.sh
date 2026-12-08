#!/usr/bin/env bash
# Sauvegarde de la base + des fichiers envoyés. À programmer chaque nuit : voir docs/DEPLOY.md
set -euo pipefail
cd "$(dirname "$0")/.."
DIR=${BACKUP_DIR:-/var/backups/whatstore}
STAMP=$(date +%Y%m%d-%H%M%S)
mkdir -p "$DIR"
docker compose exec -T db pg_dump -U whatstore -d whatstore --no-owner | gzip > "$DIR/db-$STAMP.sql.gz"
docker compose run --rm --no-deps -T -v "$DIR:/backup" --entrypoint sh api -c "tar czf /backup/uploads-$STAMP.tar.gz -C /app uploads" 2>/dev/null || true
find "$DIR" -type f -mtime +14 -delete
echo "✔ Sauvegarde : $DIR/db-$STAMP.sql.gz"
# Conseil : copie aussi $DIR hors du serveur (autre machine, stockage objet) : une sauvegarde sur le même disque ne protège pas d'une panne du disque.
