#!/bin/bash
set -Eeuo pipefail
umask 077

live=$(readlink -e /opt/voiddrop/auto/live)
stage=$(cd -- "$(dirname -- "$0")" && pwd -P)
cd "$stage"
exec 9>/opt/voiddrop/deploy.lock
flock -n 9
sha256sum --quiet -c SHA256SUMS
stamp=$(date -u +%Y%m%dT%H%M%SZ)
backup=$(mktemp -d /opt/voiddrop/rollback-web-api-"$stamp"-XXXXXX)
image=voiddrop-backend:web-api-$stamp
candidate=voiddrop-candidate-$stamp
edge=voiddrop-edge
compose=$live/docker-compose.prod.yml
web=$live/frontend/build
conf=$live/Caddyfile.edge
dc=(docker compose --project-directory "$live" -p voiddrop -f "$compose")
files=(init.js service-worker.js manifest.json favicon.png icon-512.png voiddrop.svg robots.txt _app/env.js _app/version.json index.html)

test -f "$stage/frontend/build/index.html"
test -f "$stage/backend/Cargo.lock"
test "$(docker inspect -f '{{.HostConfig.NetworkMode}}' "$edge")" = host
test "$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' voiddrop-backend)" = voiddrop
docker inspect -f '{{.Name}} {{.State.Status}} {{.State.StartedAt}}' amnezia-awg2 amnezia-awg31 voiddrop-turn-vps voiddrop-edge > "$backup/services.before"
cp -a "$conf" "$compose" "$backup/"
cp -al "$web" "$backup/build"
trap 'rm -f "$backup/backend.env"' EXIT
docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' voiddrop-backend > "$backup/backend.env"
grep -q '^TURN_PROXY_TOKEN=[[:alnum:]]\{32,\}$' "$backup/backend.env"
old_image=$(docker inspect -f '{{.Image}}' voiddrop-backend)
docker tag "$old_image" "voiddrop-backend:rollback-$stamp"
printf 'services:\n  backend:\n    image: voiddrop-backend:rollback-%s\n' "$stamp" > "$backup/compose.rollback.yml"

test -d "$live/backend"
for file in "${files[@]}"; do test -s "$stage/frontend/build/$file"; done
activating=0
switching=0
finish() {
  result=$?
  trap - EXIT
  rm -f "$backup/backend.env"
  docker rm -f "$candidate" >/dev/null 2>&1 || true
  if [ "$result" -ne 0 ] && [ "$activating" -eq 1 ]; then
    echo "Activation failed. Restoring $backup" >&2
    set +e
    if [ -d "$backup/backend" ]; then
      if [ -d "$live/backend" ]; then mv "$live/backend" "$backup/backend.rejected"; fi
      mv "$backup/backend" "$live/backend"
    fi
    cp -a "$backup/docker-compose.prod.yml" "$compose"
    if [ "$switching" = 1 ] && ! "${dc[@]}" -f "$backup/compose.rollback.yml" up -d --no-deps --no-build backend; then
      echo "Backend rollback needs attention" >&2
    fi
    for file in "${files[@]}"; do
      if [ -f "$backup/build/$file" ]; then
        install -m 0644 "$backup/build/$file" "$web/$file.rollback"
        mv -f "$web/$file.rollback" "$web/$file"
      else
        rm -f "$web/$file"
      fi
      rm -f "$web/$file.pending"
    done
  fi
  exit "$result"
}
trap finish EXIT

python3 - "$compose" "$backup" "$image" <<'PYCONF'
from pathlib import Path
import re
import sys
compose, backup = map(Path, sys.argv[1:3])
source = compose.read_text()
source, count = re.subn(r"(?m)^(  backend:\n    image: )voiddrop-backend:[^\n]+", lambda m: m[1] + sys.argv[3], source)
if count != 1:
    raise SystemExit("Unexpected live Compose layout")
(backup / "compose.candidate.yml").write_text(source)
PYCONF

echo "Building VoidDrop backend"
docker build -t "$image" "$stage/backend"
docker run -d --name "$candidate" --env-file "$backup/backend.env" -e OFFLINE_DOWNLOAD_DIR= \
  -p 127.0.0.1::3300 "$image" >/dev/null
listen=$(docker port "$candidate" 3300/tcp)
curl --retry 6 --retry-connrefused --retry-delay 1 --max-time 5 -fsS "http://$listen/health" >/dev/null
python3 "$stage/check-turn.py" "$listen" "$backup/backend.env"
cmp --silent "$conf" "$backup/Caddyfile.edge"
cmp --silent "$compose" "$backup/docker-compose.prod.yml"

docker rm -f "$candidate" >/dev/null
docker compose --project-directory "$live" -p voiddrop -f "$backup/compose.candidate.yml" config --quiet
test "$(docker inspect -f '{{.Image}}' voiddrop-backend)" = "$old_image"
for attempt in {1..30}; do
  connections=$(curl --max-time 5 -fsS http://127.0.0.1:3300/metrics | awk '/^voiddrop_ws_connections_total / {print $2}')
  if [ "$connections" = 0 ]; then break; fi
  sleep 4
done
test "$connections" = 0 || { echo "Active connections. Deferred."; exit 75; }
if [[ -n ${VOIDDROP_EXPECTED_SHA:-} ]]; then
  test "$(git ls-remote https://github.com/artemonad/VoidDrop.git refs/heads/main | cut -f1)" = "$VOIDDROP_EXPECTED_SHA"
fi
activating=1
cp -a "$backup/compose.candidate.yml" "$compose"
"${dc[@]}" config --quiet
mv "$live/backend" "$backup/backend"
cp -a "$stage/backend" "$live/backend"
switching=1
"${dc[@]}" up -d --no-deps --no-build backend
curl --retry 6 --retry-connrefused --retry-delay 1 --max-time 5 -fsS http://127.0.0.1:3300/health >/dev/null

python3 "$stage/check-turn.py"
chmod -R u=rwX,go=rX "$stage/frontend/build/_app/immutable"
cp -a --remove-destination "$stage/frontend/build/_app/immutable/." "$web/_app/immutable/"
for file in "${files[@]}"; do
  install -m 0644 "$stage/frontend/build/$file" "$web/$file.pending"
  mv -f "$web/$file.pending" "$web/$file"
done
test "$(curl --max-time 10 -fsS --resolve voiddrop.ru:443:127.0.0.1 https://voiddrop.ru/ | sha256sum | cut -d' ' -f1)" \
  = "$(sha256sum "$web/index.html" | cut -d' ' -f1)"
for asset in voiddrop.svg _app/version.json _app/env.js $(grep -oE '_app/immutable/entry/[A-Za-z0-9_.-]+\.js' "$web/index.html" | sort -u); do
  curl --max-time 10 -fsS --resolve voiddrop.ru:443:127.0.0.1 "https://voiddrop.ru/$asset" | cmp - "$stage/frontend/build/$asset"
done
test "$(docker inspect -f '{{.Config.Image}}' voiddrop-backend)" = "$image"
test "$(curl --max-time 10 -sS -o /dev/null -w '%{http_code}' --resolve api.voiddrop.ru:443:127.0.0.1 https://api.voiddrop.ru/health)" = 403
docker inspect -f '{{.Name}} {{.State.Status}} {{.State.StartedAt}}' amnezia-awg2 amnezia-awg31 voiddrop-turn-vps voiddrop-edge > "$backup/services.after"
diff -u "$backup/services.before" "$backup/services.after"
cat "$web/_app/version.json"
echo " DEPLOYED $image $backup"
