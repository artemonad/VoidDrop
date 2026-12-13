#!/bin/bash
set -euo pipefail

# Build an independent tree without changing the source checkout.
test "$GITHUB_REF" = refs/heads/main
test "$(git rev-parse HEAD)" = "$GITHUB_SHA"
test "$(git ls-remote origin refs/heads/main | cut -f1)" = "$GITHUB_SHA"
grep -Fq "$GITHUB_SHA" frontend/build/_app/version.json
test -s frontend/build/index.html
test -s frontend/build/voiddrop.svg

parents=(-p "$GITHUB_SHA")
if [[ -n $(git ls-remote origin refs/heads/web-release) ]]; then
  git fetch --no-tags --depth=1 origin refs/heads/web-release
  parents+=(-p "$(git rev-parse FETCH_HEAD)")
fi
export GIT_INDEX_FILE="$RUNNER_TEMP/voiddrop.index"
git read-tree --empty
git add -f -- frontend/build backend/Cargo.toml backend/Cargo.lock backend/src
git config user.name 'github-actions[bot]'
git config user.email '41898282+github-actions[bot]@users.noreply.github.com'
commit=$(git commit-tree "$(git write-tree)" "${parents[@]}" -m "Deploy $GITHUB_SHA")
git push origin "$commit:refs/heads/web-release"
