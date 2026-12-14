#!/usr/bin/env bash
# Build and run the deck server in Docker.
# Usage: ./run.sh [port]      Env: PRESENTER_TOKEN (random if unset), NAME, DETACH=1
set -euo pipefail
cd "$(dirname "$0")"

PORT="${1:-${PORT:-3000}}"
NAME="${NAME:-deck}"
IMAGE="${NAME}:local"
TOKEN="${PRESENTER_TOKEN:-$(openssl rand -hex 16 2>/dev/null || head -c16 /dev/urandom | od -An -tx1 | tr -d ' \n')}"

command -v docker >/dev/null || { echo "docker not found in PATH" >&2; exit 1; }
[[ -f public/index.html ]] || { echo "public/index.html missing: copy the public/ folder next to this script" >&2; exit 1; }

docker build -t "$IMAGE" .
docker rm -f "$NAME" >/dev/null 2>&1 || true   # replace a previous run

echo
echo "viewer:    http://localhost:${PORT}/"
echo "presenter: http://localhost:${PORT}/?token=${TOKEN}"
echo "remote:    curl -X POST -H 'x-token: ${TOKEN}' -d '{\"cmd\":\"next\"}' http://localhost:${PORT}/cmd"
echo

# Slides are bind-mounted read-only: edit public/slides.md, reload the browser, no rebuild.
# Container runs as USER node (UID 1000); ensure bind-mounted files are readable on any host UID.
chmod -R a+rX "$PWD/public" 2>/dev/null || true
ARGS=(--name "$NAME" --rm -p "${PORT}:3000" -e "PRESENTER_TOKEN=${TOKEN}"
      --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges   # /tmp: Chromium scratch space
      -v "$PWD/public:/app/public:ro,z")   # ,z = SELinux relabel (Fedora/RHEL); harmless elsewhere
if [[ "${DETACH:-0}" == 1 ]]; then
  docker run -d "${ARGS[@]}" "$IMAGE" >/dev/null && echo "running detached; stop with: docker stop $NAME"
else
  exec docker run -it "${ARGS[@]}" "$IMAGE"   # Ctrl+C stops it
fi
