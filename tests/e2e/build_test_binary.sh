#!/bin/bash
# Builds the program for the general test on Linux: the same code, except the "Windows only" check in main().
# The version is fixed at 1.6.0 so the update/rollback scenario has a known starting point.
set -euo pipefail
cd "$(dirname "$0")/../.."
cp main.go /tmp/main.go.orig
trap 'cp /tmp/main.go.orig main.go' EXIT # always put the original back, even if the build fails
sed -i '/if runtime.GOOS != "windows" {/,/^\t}/c\\t_ = runtime.GOOS' main.go
go build -ldflags "-X main.version=1.6.0" -o tests/e2e/hookah_linux .
echo "built tests/e2e/hookah_linux"
