#!/bin/sh
# Run from the private checkout after committing one collected snapshot.
set -eu

fail() {
  printf '%s\n' "$1" >&2
  exit 1
}

snapshot=$(git rev-parse HEAD)
base=$(git rev-parse HEAD^)
if git push --quiet origin HEAD:refs/heads/main; then
  exit 0
fi

# A rejected push can also be auth or network failure. Only retry when
# origin advanced independently of the files this collector owns.
# The checkout is shallow; bound the extra history and require ancestry.
if [ "$(git rev-parse --is-shallow-repository)" = true ]; then
  git fetch --quiet --no-tags --deepen=32 origin refs/heads/main
else
  git fetch --quiet --no-tags origin refs/heads/main
fi
remote=$(git rev-parse FETCH_HEAD)
# A push may have reached the server even if the client lost its response.
[ "$remote" != "$snapshot" ] || exit 0
[ "$remote" != "$base" ] || fail 'Private report branch did not advance; not retrying.'
git merge-base --is-ancestor "$base" "$remote" ||
  fail 'Cannot prove the private report branch advanced safely; not retrying.'
git diff --quiet --no-ext-diff "$base" "$remote" -- \
  reports/status.json reports/pvuv.json reports/gsc.json reports/bing.json ||
  fail 'Concurrent collector report files changed; not overwriting the latest reports.'

git checkout --quiet --detach "$remote"
git cherry-pick "$snapshot" >/dev/null
# Another writer may have won since fetch. A normal push fails safely.
git push --quiet origin HEAD:refs/heads/main ||
  fail 'The one safe retry did not save the private report snapshot.'
