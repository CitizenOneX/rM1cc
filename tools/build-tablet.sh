#!/bin/sh
# Cross-compile the tablet binaries (static ARMv7 musl).
# Usage: tools/build-tablet.sh [extra cargo build args]
set -eu
RUST_ENV="${RM1CC_RUST_ENV:-/Volumes/Projects/Tools/rust/env.sh}"
[ -f "$RUST_ENV" ] && . "$RUST_ENV"
cd "$(dirname "$0")/../tablet"
cargo build --release "$@"
ls -l target/armv7-unknown-linux-musleabihf/release/ | grep -E '^-rwx' || true
