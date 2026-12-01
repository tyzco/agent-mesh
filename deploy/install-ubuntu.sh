#!/usr/bin/env bash
set -euo pipefail

# One-command deployment script for Ubuntu (e.g. Tencent Cloud Lighthouse)
# Usage inside server (OrcaTerm or SSH):
#   bash deploy/install-ubuntu.sh [--safe-demo] [--port 4310]

PORT="4310"
SAFE_DEMO="0"
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --port) PORT="$2"; shift 2 ;;
    --safe-demo) SAFE_DEMO="1"; shift ;;
    *) shift ;;
  esac
done

echo "==> Checking Node.js >= 20..."
if ! command -v node >/dev/null 2>&1 || [[ "$(node -v | sed 's/v//' | cut -d. -f1)" -lt 20 ]]; then
  echo "Installing Node.js 22 LTS..."
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi

echo "==> Installing dependencies & building agent-mesh in ${APP_DIR}..."
cd "${APP_DIR}"
npm install
npm run build

ENV_FILE="/etc/agent-mesh.env"
if [[ ! -f "${ENV_FILE}" ]]; then
  TOKEN="$(node -e "console.log(require('crypto').randomBytes(20).toString('hex'))")"
  sudo tee "${ENV_FILE}" >/dev/null <<EOF
AGENT_MESH_TOKEN=${TOKEN}
AGENT_MESH_SAFE_DEMO=${SAFE_DEMO}
EOF
  sudo chmod 600 "${ENV_FILE}"
  echo "==> Generated secure access token in ${ENV_FILE}"
else
  echo "==> Reusing existing ${ENV_FILE}"
  TOKEN="$(sudo grep '^AGENT_MESH_TOKEN=' "${ENV_FILE}" | cut -d= -f2-)"
fi

NODE_BIN="$(command -v node)"
SERVICE_FILE="/etc/systemd/system/agent-mesh.service"
sudo tee "${SERVICE_FILE}" >/dev/null <<EOF
[Unit]
Description=agent-mesh Multi-Agent Control Plane
After=network.target

[Service]
Type=simple
User=${USER}
WorkingDirectory=${APP_DIR}
EnvironmentFile=${ENV_FILE}
ExecStart=${NODE_BIN} ${APP_DIR}/dist/cli.js ui --host 0.0.0.0 --port ${PORT} --project ${APP_DIR}
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now agent-mesh.service
sudo systemctl status agent-mesh.service --no-pager -l | head -n 15

PUBLIC_IP="$(curl -fsSL https://ifconfig.me 2>/dev/null || echo "<YOUR_SERVER_IP>")"
echo ""
echo "============================================================"
echo "agent-mesh is live!"
echo "  URL   : http://${PUBLIC_IP}:${PORT}"
echo "  Token : ${TOKEN}"
echo "  Note  : Open TCP port ${PORT} in your cloud firewall rules."
echo "============================================================"
