#!/usr/bin/env bash
# Decides whether the Go on the runner is new enough for the project. Reads the
# file in GO_VERSION_FILE (a go.mod or go.work) and writes to $GITHUB_OUTPUT:
#   required       the version the file asks for
#   needs-install  true when the runner's go is missing, older or not a
#                  release, false when it satisfies the file
#
# The `toolchain` line wins over the `go` line: with GOTOOLCHAIN=auto the go
# command switches to a toolchain newer than itself for either. An unreadable
# version or a pre-release (1.27rc1, on either side) counts as not satisfied,
# so that actions/setup-go, which understands both, decides.
set -euo pipefail
export LC_ALL=C

file=${GO_VERSION_FILE:-}
if [ ! -f "$file" ]; then
  echo "::error::setup-go: go-version-file '$file' does not exist" >&2
  exit 1
fi

required=$(awk '
  $1 == "toolchain" && $2 != "default" { t = $2 }
  $1 == "go" { g = $2 }
  END { if (t != "") print t; else print g }
' "$file")
required=${required#go}
if [ -z "$required" ]; then
  echo "::error::setup-go: '$file' has no go or toolchain line" >&2
  exit 1
fi
echo "required=$required" >>"$GITHUB_OUTPUT"

# Outside the project, with GOTOOLCHAIN=local, so that go reports its own
# version and downloads nothing.
local_version=$(cd "${RUNNER_TEMP:-/tmp}" && GOTOOLCHAIN=local go env GOVERSION 2>/dev/null || true)
local_version=${local_version#go}

release='^[0-9]+\.[0-9]+(\.[0-9]+)?'
needs_install=true
# The runner's version may carry experiments after '-' (1.27.4-X:nodwarf5).
if [[ $required =~ $release$ ]] && [[ $local_version =~ ($release)(-.*)?$ ]]; then
  base=${BASH_REMATCH[1]}
  lowest=$(printf '%s\n%s\n' "$required" "$base" | sort -V | head -n 1)
  [ "$lowest" = "$required" ] && needs_install=false
fi

echo "needs-install=$needs_install" >>"$GITHUB_OUTPUT"
echo "setup-go: $file asks for go $required, the runner has '${local_version:-none}', install: $needs_install"
