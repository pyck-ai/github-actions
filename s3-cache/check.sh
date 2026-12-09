#!/usr/bin/env bash
# Validates the s3-cache inputs, which arrive as S3_CACHE_* env vars, and
# writes `enabled=true|false` to $GITHUB_OUTPUT. The later steps run only when
# it is true.
#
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

missing=()
[ -n "${S3_CACHE_ACCESS_KEY_ID:-}" ] || missing+=("access-key-id")
[ -n "${S3_CACHE_SECRET_ACCESS_KEY:-}" ] || missing+=("secret-access-key")
[ -n "${S3_CACHE_BUCKET:-}" ] || missing+=("bucket")
[ -n "${S3_CACHE_ENDPOINT:-}" ] || missing+=("endpoint")

if [ "${#missing[@]}" -gt 0 ]; then
  echo "::warning::s3-cache: ${missing[*]} empty, so the cache is skipped and the job runs without it"
  echo "enabled=false" >>"$GITHUB_OUTPUT"
else
  echo "enabled=true" >>"$GITHUB_OUTPUT"
fi
