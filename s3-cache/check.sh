#!/usr/bin/env bash
# Resolves the s3-cache settings, which arrive as S3_CACHE_* env vars (the
# inputs), and writes them to $GITHUB_OUTPUT for the later steps:
# `enabled=true|false`, `endpoint`, `bucket`, `access-key-id` and
# `secret-access-key`. The later steps run only when enabled is true.
#
# - An input that is empty falls back to the runner pool's PYCK_CACHE_* env
#   var. The `env` context of a workflow does not hold the runner's own
#   environment, so only a script can read it.
# - The endpoint is S3_CACHE_READ_ENDPOINT (or PYCK_CACHE_READ_ENDPOINT) for a
#   downloading restore (mode `restore`, no lookup-only) when one is set, and
#   the endpoint of the pool otherwise. See the README for why.
# - An unknown mode is a caller mistake: exit 1.
# - A missing credential, bucket or endpoint is not: a job that has no secret
#   (a fork's pull request) must still run, so warn and write enabled=false.
set -euo pipefail

case "${S3_CACHE_MODE:-}" in
  restore-save | restore | save) ;;
  *)
    echo "::error::s3-cache: mode must be restore-save, restore or save, got '${S3_CACHE_MODE:-}'" >&2
    exit 1
    ;;
esac

endpoint=${S3_CACHE_ENDPOINT:-${PYCK_CACHE_ENDPOINT:-}}
read_endpoint=${S3_CACHE_READ_ENDPOINT:-${PYCK_CACHE_READ_ENDPOINT:-}}
bucket=${S3_CACHE_BUCKET:-${PYCK_CACHE_BUCKET:-}}
access_key_id=${S3_CACHE_ACCESS_KEY_ID:-${PYCK_CACHE_ACCESS_KEY_ID:-}}
secret_access_key=${S3_CACHE_SECRET_ACCESS_KEY:-${PYCK_CACHE_SECRET_ACCESS_KEY:-}}

if [ "${S3_CACHE_MODE}" = restore ] && [ "${S3_CACHE_LOOKUP_ONLY:-false}" != true ] && [ -n "$read_endpoint" ]; then
  endpoint=$read_endpoint
fi

missing=()
[ -n "$access_key_id" ] || missing+=("access-key-id")
[ -n "$secret_access_key" ] || missing+=("secret-access-key")
[ -n "$bucket" ] || missing+=("bucket")
[ -n "$endpoint" ] || missing+=("endpoint")

if [ "${#missing[@]}" -gt 0 ]; then
  echo "::warning::s3-cache: ${missing[*]} empty (no input, and no PYCK_CACHE_* variable from the runner pool), so the cache is skipped and the job runs without it"
  echo "enabled=false" >>"$GITHUB_OUTPUT"
  exit 0
fi

# No ::add-mask:: here: a key passed from a secret is masked by the runner
# already, and the pool's key sits in the runner's own env, readable by every
# step of the job.
{
  echo "enabled=true"
  echo "endpoint=$endpoint"
  echo "bucket=$bucket"
  echo "access-key-id=$access_key_id"
  echo "secret-access-key=$secret_access_key"
} >>"$GITHUB_OUTPUT"
