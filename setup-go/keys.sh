#!/usr/bin/env bash
# Builds the cache keys of setup-go and writes them to $GITHUB_OUTPUT:
#   build-key, build-restore-keys   the GOCACHE entry
#   mod-key, mod-restore-keys       the shared GOMODCACHE entry
# Restore keys are one prefix per line, in the order they are tried.
#
# Key shape: go-<module>@<ref>:<rest>, which scripts/go-cache-prune.sh in
# the pyck monorepo parses: the module ends at the first '@', the ref at the last
# ':' (git forbids ':' in ref names).
#   GOCACHE   go-<cache-key-prefix>/<variant>@<ref>:<go.sum hash>-<commit sha>
#   GOMODCACHE go-modcache/<scope>@<ref>:<dependency hash>
# The variant sits in the module segment on purpose: the prune script groups
# entries by [hash, module, ref], so a suffix after ':' would merge variants.
# The commit sha makes every push a new GOCACHE key, because the cache saves
# only when its exact key is missing. The modcache key has none: module files
# depend on the dependency set only.
#
# Inputs, as env vars: KEY_PREFIX (empty: the repository name), KEY_VARIANT,
# KEY_SCOPE, MODCACHE (restore-save, restore or save), REF_NAME,
# DEFAULT_BRANCH, COMMIT_SHA, BUILD_HASH, MOD_HASH.
set -euo pipefail

fail() {
  echo "::error::setup-go: $1" >&2
  exit 1
}

prefix=${KEY_PREFIX:-}
[ -n "$prefix" ] || prefix=${GITHUB_REPOSITORY#*/}
variant=${KEY_VARIANT:-}
scope=${KEY_SCOPE:-}

# '@' and ':' end the module and the ref in the prune script, ',' is rejected
# by runs-on/cache, and the rest keeps the key one safe line.
safe='^[A-Za-z0-9._/-]+$'
for pair in "cache-key-prefix=$prefix" "variant=$variant" "modcache-scope=$scope"; do
  [[ ${pair#*=} =~ $safe ]] || fail "${pair%%=*} must match $safe, got '${pair#*=}'"
done

case "${MODCACHE:-}" in
  restore-save | restore | save) ;;
  *) fail "modcache must be restore-save, restore or save, got '${MODCACHE:-}'" ;;
esac

# runs-on/cache rejects ',' in a key; replace it in the branch name. The same
# replacement is in the prune script.
ref=${REF_NAME//,/_}
default=${DEFAULT_BRANCH//,/_}
[ -n "$ref" ] || fail "REF_NAME must not be empty"
# No default branch in the event (it always has one on GitHub): look at the own ref only.
[ -n "$default" ] || default=$ref

# Prints the arguments, one per line, without repeating a line: on the default
# branch the own-ref and default-branch prefixes are the same.
unique() {
  awk '!seen[$0]++' < <(printf '%s\n' "$@")
}

build="go-$prefix/$variant"
mod="go-modcache/$scope"

{
  echo "build-key=$build@$ref:${BUILD_HASH:-}-${COMMIT_SHA:?}"
  echo "build-restore-keys<<KEYS_EOF"
  unique "$build@$ref:${BUILD_HASH:-}-" "$build@$ref:" "$build@$default:${BUILD_HASH:-}-" "$build@$default:"
  echo "KEYS_EOF"
  echo "mod-key=$mod@$ref:${MOD_HASH:-}"
  echo "mod-restore-keys<<KEYS_EOF"
  unique "$mod@$default:${MOD_HASH:-}" "$mod@$ref:" "$mod@$default:"
  echo "KEYS_EOF"
} >>"$GITHUB_OUTPUT"
