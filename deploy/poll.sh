#!/bin/bash
set -euo pipefail
umask 077
cd /opt/voiddrop/auto
repo=https://github.com/artemonad/VoidDrop.git
refs=$(git ls-remote "$repo" refs/heads/main refs/heads/web-release)
head_of() { awk -v ref="refs/heads/$1" '$2==ref {print $1}' <<<"$refs"; }
main=$(head_of main)
release=$(head_of web-release)
[[ $main =~ ^[a-f0-9]{40}$ ]]
[[ $release && $release != "$(cat current 2>/dev/null || true)" ]] || exit 0
[[ $release != "$(cat failed 2>/dev/null || true)" ]] || exit 0
curl -fsS -m 5 http://127.0.0.1:3300/metrics | grep -qx 'voiddrop_ws_connections_total 0' || exit 0
[[ $(df -Pm . | awk 'END{print $4}') -gt 4096 ]]
tmp=$(mktemp -d /opt/voiddrop/auto/build.XXXXXXXX)
trap 'rm -rf -- "$tmp"' EXIT
git clone -q --no-checkout --single-branch -b web-release --depth 1 "$repo" "$tmp/repo"
cd "$tmp/repo"
test "$(git rev-parse HEAD)" = "$release"
test "$(git cat-file -p HEAD | sed -n '2s/^parent //p')" = "$main" || exit 0
git ls-tree -r HEAD | awk '$1!="100644" || NF!=4 || $4!~/^(backend\/(Cargo\.(toml|lock)|src\/[a-zA-Z0-9_\/]+\.rs)|frontend\/build\/[a-zA-Z0-9_.\/-]+)$/ || $4~/\/\.\.?\// {exit 1}'
git archive HEAD | tar -x -C "$tmp"
cd "$tmp"
cp ../{deploy.sh,check-turn.py} .
cp ../{Dockerfile,.dockerignore} backend/
grep -Fq "$main" frontend/build/_app/version.json
find frontend backend -type f -exec sha256sum {} + > SHA256SUMS
test "$(git ls-remote "$repo" refs/heads/main | cut -f1)" = "$main"
export VOIDDROP_EXPECTED_SHA="$main"
bash deploy.sh || {
  result=$?
  if [[ $result == 75 ]]; then exit 0; fi
  echo "$release" > ../failed
  echo "Deployment failed. Rerun the GitHub workflow for a fresh release." >&2
  exit "$result"
}
echo "$release" > ../current
echo "Live $main"
