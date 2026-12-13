#!/usr/bin/env bash
# Decides whether this is a pyck runner and exports the Go proxy settings to
# the later steps of the job. Writes `pyck=true|false` and `cache-endpoint`
# (the pool's PYCK_CACHE_ENDPOINT) to $GITHUB_OUTPUT and GOPROXY and GOPRIVATE
# to $GITHUB_ENV.
#
# The runner pool sets PYCK_RUNNER=firecracker, PYCK_GOPROXY and
# PYCK_GOPRIVATE in the runner's environment. The `env` context of a workflow
# does not hold that environment, so only a script can read it.
#
# - GOPROXY: a value the workflow already set wins. Otherwise PYCK_GOPROXY, and
#   without that the pyck proxy, on every runner.
# - GOPRIVATE: pyck runners only, from PYCK_GOPRIVATE, and again a value the
#   workflow set wins. GOPRIVATE alone is enough: `go help private` says
#   "GONOPROXY and GONOSUMDB ... override GOPRIVATE for the specific decision",
#   so by default a module that matches GOPRIVATE skips both the proxy and the
#   checksum database. Go has no GONOSUMCHECK.
set -euo pipefail

if [ "${PYCK_RUNNER:-}" = firecracker ]; then
  echo "pyck=true" >>"$GITHUB_OUTPUT"
else
  echo "pyck=false" >>"$GITHUB_OUTPUT"
fi
echo "cache-endpoint=${PYCK_CACHE_ENDPOINT:-}" >>"$GITHUB_OUTPUT"

if [ -z "${GOPROXY:-}" ]; then
  echo "GOPROXY=${PYCK_GOPROXY:-https://proxy.golang.org,direct}" >>"$GITHUB_ENV"
fi

if [ "${PYCK_RUNNER:-}" = firecracker ] && [ -z "${GOPRIVATE:-}" ] && [ -n "${PYCK_GOPRIVATE:-}" ]; then
  echo "GOPRIVATE=$PYCK_GOPRIVATE" >>"$GITHUB_ENV"
fi
