#!/usr/bin/env bash
set -euo pipefail

echo "=== 1. Checking Git, Curl & Docker ==="
if ! command -v git >/dev/null 2>&1 || ! command -v curl >/dev/null 2>&1; then
  sudo apt-get update
  sudo apt-get install -y git curl
fi
if ! command -v docker >/dev/null 2>&1; then
  curl -fsSL https://get.docker.com | sh
fi
sudo systemctl enable --now docker
sudo usermod -aG docker "$USER" || true

echo "=== 1b. Disabling Sleep / Suspend on Debian ==="
sudo systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target

echo "=== 2. Creating Bare Git Repo & App Directory ==="
mkdir -p "$HOME/trading-agents.git" "$HOME/trading-agents/data"
if [ ! -d "$HOME/trading-agents.git/objects" ]; then
  git init --bare "$HOME/trading-agents.git"
fi

echo "=== 3. Installing post-receive Auto-Docker Hook ==="
cat << 'EOF' > "$HOME/trading-agents.git/hooks/post-receive"
#!/usr/bin/env bash
set -e
GIT_WORK_TREE="$HOME/trading-agents" git --git-dir="$HOME/trading-agents.git" checkout -f main
cd "$HOME/trading-agents"
if docker info >/dev/null 2>&1; then
  docker compose up -d --build --remove-orphans
else
  sudo docker compose up -d --build --remove-orphans
fi
echo "✅ Docker deployed trading-agent at $(date)"
EOF
chmod +x "$HOME/trading-agents.git/hooks/post-receive"

echo ""
echo "✅ Debian setup complete!"
echo "   Username : $(whoami)"
echo "   LAN IP   : $(hostname -I | awk '{print $1}')"
echo "   Note: If docker asks for sudo, run: newgrp docker"
