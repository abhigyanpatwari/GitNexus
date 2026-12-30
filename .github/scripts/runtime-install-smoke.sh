#!/usr/bin/env bash
# Exercise the published package on hosts where a node-gyp fallback must fail.
set -euo pipefail
tarballs=(gitnexus/gitnexus-*.tgz)
if [[ ${#tarballs[@]} != 1 || ! -f ${tarballs[0]} ]]; then
  echo "Expected exactly one gitnexus tarball" >&2
  exit 1
fi
# Check both prebuilds before postinstall has a chance to repair stale bytes.
bundle=gitnexus/prebuilds/bundled
version=$(jq -er '.version' "$bundle/runtime-manifest.json")
for arch in x64 arm64; do
  file="linux-$arch/tree-sitter.node"
  tar -xOzf "${tarballs[0]}" "package/node_modules/tree-sitter/prebuilds/$file" |
    cmp - "$bundle/tree-sitter@$version/$file"
done
node_dir=$(dirname "$(dirname "$(command -v node)")")
ubuntu=$(jq -er '.build.image' "$bundle/runtime-manifest.json")
debian=node:22.23.1-bookworm-slim@sha256:6c74791e557ce11fc957704f6d4fe134a7bc8d6f5ca4403205b2966bd488f6b3
for image in "$ubuntu" "$debian"; do
  echo "Installing on $image"
  docker run --rm -i -e SCARF_ANALYTICS=false \
    -v "$PWD/${tarballs[0]}:/gitnexus.tgz:ro" -v "$node_dir:/opt/node:ro" \
    "$image" bash -seu <<'SMOKE'
set -o pipefail
export PATH=/opt/node/bin:$PATH
for tool in cc gcc g++ make python3; do
  if command -v "$tool"; then echo "Unexpected toolchain: $tool" >&2; exit 1; fi
done
lib=$(find /usr/lib -name 'libstdc++.so.6' -print -quit)
grep -Fq GLIBCXX_3.4.30 "$lib"
if grep -Fq GLIBCXX_3.4.31 "$lib"; then echo "libstdc++ is too new" >&2; exit 1; fi
mkdir /consumer && cd /consumer
cp /gitnexus.tgz gitnexus.tgz
echo '{"private":true,"dependencies":{"gitnexus":"file:./gitnexus.tgz"}}' > package.json
npm install --no-audit --no-fund
node node_modules/gitnexus/dist/cli/index.js --version
node node_modules/gitnexus/scripts/assert-native-parsers.mjs node_modules/gitnexus
SMOKE
done
