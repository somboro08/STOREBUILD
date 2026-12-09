#!/usr/bin/env bash
# Préparation d'un VPS Ubuntu 22.04 / 24.04 vierge (à lancer en root : sudo bash deploy/setup-vps.sh)
set -euo pipefail
apt-get update && apt-get -y upgrade
apt-get -y install ca-certificates curl ufw fail2ban unattended-upgrades
if ! command -v docker >/dev/null; then curl -fsSL https://get.docker.com | sh; fi
systemctl enable --now docker fail2ban
ufw default deny incoming && ufw default allow outgoing
ufw allow OpenSSH && ufw allow 80/tcp && ufw allow 443/tcp
ufw --force enable
# mémoire d'appoint (utile sur les petits VPS)
if [ ! -f /swapfile ] && [ "$(free -m | awk '/Mem:/{print $2}')" -lt 3000 ]; then
  fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile && echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi
mkdir -p /var/backups/whatstore
echo "✔ Serveur prêt. Étape suivante : copie le projet dans /opt/whatstore-api, crée .env puis lance deploy/update.sh"
