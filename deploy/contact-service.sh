#!/usr/bin/env bash
set -euo pipefail

if [[ $EUID -ne 0 ]]; then
  echo "Run as root: sudo $0" >&2
  exit 1
fi

DEPLOY_USER=deploy
SITE_ROOT=/var/www/brinu
ENV_FILE=/etc/brinu-contact.env
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

export DEBIAN_FRONTEND=noninteractive
if [[ ! -f /usr/share/keyrings/nodesource.gpg ]]; then
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource.gpg.key \
    | gpg --dearmor -o /usr/share/keyrings/nodesource.gpg
fi
echo "deb [signed-by=/usr/share/keyrings/nodesource.gpg] https://deb.nodesource.com/node_24.x nodistro main" \
  > /etc/apt/sources.list.d/nodesource.list
cat > /etc/apt/apt.conf.d/52unattended-upgrades-nodesource <<'EOF'
Unattended-Upgrade::Origins-Pattern:: "origin=. nodistro";
EOF
apt-get update
apt-get install -y nodejs

install -d -m 755 -o "$DEPLOY_USER" -g "$DEPLOY_USER" "$SITE_ROOT/contact"
install -m 755 -o "$DEPLOY_USER" -g "$DEPLOY_USER" "$SCRIPT_DIR/rollback.sh" "$SITE_ROOT/rollback.sh"

if [[ ! -f "$ENV_FILE" ]]; then
  install -m 600 /dev/null "$ENV_FILE"
  printf 'RESEND_API_KEY=\nOWNER_EMAIL=\n' > "$ENV_FILE"
fi
chown root:root "$ENV_FILE"
chmod 600 "$ENV_FILE"

cat > /etc/systemd/system/brinu-contact.service <<'EOF'
[Unit]
Description=brinu.xyz contact form
After=network.target
ConditionPathExists=/var/www/brinu/contact/current.mjs
StartLimitIntervalSec=0

[Service]
ExecStart=/usr/bin/node /var/www/brinu/contact/current.mjs
EnvironmentFile=/etc/brinu-contact.env
DynamicUser=yes
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF

SUDOERS_DRAFT="$(mktemp)"
trap 'rm -f "$SUDOERS_DRAFT"' EXIT
echo "$DEPLOY_USER ALL=(root) NOPASSWD: /usr/bin/systemctl restart brinu-contact" > "$SUDOERS_DRAFT"
visudo -cf "$SUDOERS_DRAFT"
install -m 440 "$SUDOERS_DRAFT" /etc/sudoers.d/brinu-contact

systemctl daemon-reload
systemctl enable brinu-contact
systemctl restart brinu-contact

echo "Contact service installed. Fill $ENV_FILE and run: sudo systemctl restart brinu-contact"
