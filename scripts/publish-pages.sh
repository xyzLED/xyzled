#!/usr/bin/env bash
# Puts a built site into the gh-pages branch, which GitHub Pages serves:
#   scripts/publish-pages.sh <dir> <source dir> <message>
# <dir> is "." for the main site (everything except preview/ is replaced), preview/<name> for a branch preview,
# or "" to change nothing. An empty <source dir> removes <dir>. Every run also removes the previews of branches
# that no longer exist. The branch is rewritten as a single commit each time, so old builds (and their firmware
# files) don't pile up in the repository.
set -euo pipefail
dir=$1 src=$2 msg=$3
repo="${PAGES_REMOTE:-https://x-access-token:${GH_TOKEN}@github.com/${GITHUB_REPOSITORY}.git}"
work=$(mktemp -d)
if git ls-remote --exit-code --heads "$repo" gh-pages >/dev/null; then
  git clone --quiet --depth 1 --branch gh-pages "$repo" "$work"
else
  git init --quiet -b gh-pages "$work"
fi
src=${src:+$(cd "$src" && pwd)}
cd "$work"
if [ "$dir" = . ]; then
  find . -mindepth 1 -maxdepth 1 ! -name .git ! -name preview -exec rm -rf {} +
elif [ -n "$dir" ]; then
  rm -rf "$dir"
fi
if [ -n "$dir" ] && [ -n "$src" ]; then
  mkdir -p "$dir"
  cp -R "$src"/. "$dir"/
fi
# previews of branches that no longer exist (names as the workflow makes them from branch names)
live=$(git ls-remote --heads "$repo" | sed 's#.*refs/heads/##' | tr 'A-Z' 'a-z' | sed 's/[^a-z0-9._-]/-/g')
for p in preview/*/; do
  [ -d "$p" ] || continue
  name=$(basename "$p")
  if ! printf '%s
' "$live" | grep -qxF "$name"; then
    rm -rf "$p"
    echo "Removed the preview of a deleted branch: $name"
  fi
done
touch .nojekyll # serve files as they are
rmdir preview 2>/dev/null || true
git checkout --quiet --orphan next
git add -A
git -c user.name='github-actions[bot]' -c user.email='41898282+github-actions[bot]@users.noreply.github.com' commit --quiet -m "$msg"
git push --quiet --force "$repo" next:gh-pages
echo "gh-pages: $msg"
