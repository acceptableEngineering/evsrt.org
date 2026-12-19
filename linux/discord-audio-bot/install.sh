#!/usr/bin/env bash
# Install or update discord-audio-bot as a systemd service on Debian 13 (trixie), headless.
#
#   sudo ./install.sh            first install, and again after every `git pull`
#
# Idempotent: installs packages, the service user, the Airspy udev rule and the systemd unit,
# then (re)starts the service. Run it from the checkout, which must live outside /home
# (e.g. /opt/evsrt.org): the service can't read home directories.
set -euo pipefail

SERVICE=discord-audio-bot
SVC_USER=discord-audio-bot
NODE_MAJOR=24          # NodeSource line; Debian's own nodejs (20.x) is too old (need 22.12+)
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

say() { printf '\n==> %s\n' "$*"; }
die() { printf '\nERROR: %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "run with sudo: sudo $0"
case "$DIR" in /home/*|/root/*) die "$DIR is under a home directory; clone to /opt instead (see README)";; esac
# shellcheck source=/dev/null
. /etc/os-release
[ "${ID:-}" = debian ] || echo "warning: written for Debian 13; this is ${PRETTY_NAME:-unknown}"

say "Packages (ffmpeg, Python + numpy/scipy, SoapySDR + Airspy driver)"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq --no-install-recommends \
  ffmpeg python3 python3-numpy python3-scipy python3-soapysdr \
  soapysdr-module-airspy soapysdr-tools airspy \
  ca-certificates curl gnupg >/dev/null

node_ok() {
  command -v node >/dev/null || return 1
  node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=12)?0:1)'
}
if ! node_ok; then
  say "Node.js ${NODE_MAJOR}.x from NodeSource"
  install -d -m 0755 /etc/apt/keyrings
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key \
    | gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
  echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_${NODE_MAJOR}.x nodistro main" \
    > /etc/apt/sources.list.d/nodesource.list
  # Prefer NodeSource's nodejs over Debian's older one.
  printf 'Package: nodejs\nPin: origin deb.nodesource.com\nPin-Priority: 600\n' > /etc/apt/preferences.d/nodesource
  apt-get update -qq
  apt-get install -y -qq nodejs >/dev/null
  node_ok || die "node $(node -v 2>/dev/null) is still older than 22.12"
fi
NODE="$(command -v node)"
echo "node $(node -v) at $NODE"

say "Service user $SVC_USER (plugdev = access to the SDR)"
if ! id "$SVC_USER" >/dev/null 2>&1; then
  useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "$SVC_USER"
fi
usermod -aG plugdev "$SVC_USER"

say "Airspy udev rule (group access, USB autosuspend off)"
install -m 0644 "$DIR/deploy/60-airspy-discord-audio-bot.rules" /etc/udev/rules.d/
udevadm control --reload
udevadm trigger --subsystem-match=usb --attr-match=idVendor=1d50 || true

say "Node dependencies"
(cd "$DIR" && npm ci --omit=dev --no-audit --no-fund)

say "Config"
if [ ! -f "$DIR/config.yaml" ] || [ ! -f "$DIR/.env" ]; then
  [ -f "$DIR/config.yaml" ] || cp "$DIR/config.example.yaml" "$DIR/config.yaml"
  [ -f "$DIR/.env" ] || cp "$DIR/.env.example" "$DIR/.env"
  chown "root:$SVC_USER" "$DIR/config.yaml" "$DIR/.env"
  chmod 0640 "$DIR/config.yaml" "$DIR/.env"
  echo "Created config.yaml and .env from the examples. Fill them in, then run: sudo $0"
  exit 0
fi
# The service reads these; nobody else needs to (.env holds the bot tokens).
chown "root:$SVC_USER" "$DIR/config.yaml" "$DIR/.env"
chmod 0640 "$DIR/config.yaml" "$DIR/.env"

say "Checking the SDR is visible to $SVC_USER"
if systemctl is-active --quiet "$SERVICE"; then
  echo "(skipped: the running service holds the SDR)"
elif ! runuser -u "$SVC_USER" -- python3 "$DIR/receiver.py" --probe; then
  echo "warning: no SDR found. Is the Airspy plugged in? (the service will keep retrying)"
fi

say "systemd unit"
sed -e "s|@DIR@|$DIR|g" -e "s|@NODE@|$NODE|g" "$DIR/deploy/$SERVICE.service" > "/etc/systemd/system/$SERVICE.service"
systemctl daemon-reload
systemctl enable "$SERVICE" >/dev/null
systemctl restart "$SERVICE"
sleep 5
systemctl --no-pager --lines=15 status "$SERVICE" || true

say "Done. Logs: journalctl -u $SERVICE -f"
