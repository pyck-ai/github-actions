#!/usr/bin/env bash
# Decides whether this is a pyck runner. Writes `pyck=true|false` and
# `cache-endpoint` (the pool's PYCK_CACHE_ENDPOINT) to $GITHUB_OUTPUT.
#
# It sets no GOPROXY and no GOPRIVATE. The runner pool sets them on the pod
# (GOPRIVATE on every pool, GOPROXY on the pools that have a proxy), and
# anywhere else Go's default proxy is right. A step that wrote them to
# $GITHUB_ENV would only override what the pool chose.
#
# The runner pool sets PYCK_RUNNER=firecracker and PYCK_CACHE_ENDPOINT in the
# runner's environment. The `env` context of a workflow does not hold that
# environment, so only a script can read it.
set -euo pipefail

if [ "${PYCK_RUNNER:-}" = firecracker ]; then
  echo "pyck=true" >>"$GITHUB_OUTPUT"
else
  echo "pyck=false" >>"$GITHUB_OUTPUT"
fi
echo "cache-endpoint=${PYCK_CACHE_ENDPOINT:-}" >>"$GITHUB_OUTPUT"
