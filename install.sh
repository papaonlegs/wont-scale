#!/bin/sh
# wont-scale installer (plan U8, KTD6/KTD8).
#
# The hero command:  curl -fsSL <release-url>/install.sh | sh
# Two-step, verifiable:  curl -fsSL <url>/install.sh -o install.sh && less install.sh && sh install.sh
#
# POSIX sh (not bash), set -eu (no pipefail — not portable to dash). The whole
# body is inside main() called on the last line, so a truncated download fails
# to parse the closing brace and executes NOTHING rather than a partial prefix.
#
# The payload is a pinned GitHub Release tarball verified against the SHA-256
# EMBEDDED IN THIS SCRIPT — never fetched from the release, so whoever can
# publish an asset cannot also publish its checksum. A cached kit is re-verified
# against that digest on every run, not just first fetch.

set -eu

# --- pinned release + embedded integrity anchor (KTD6) ----------------------
WONT_SCALE_VERSION="v0.1.2"
WONT_SCALE_TARBALL_URL="https://github.com/papaonlegs/wont-scale/releases/download/${WONT_SCALE_VERSION}/wont-scale-${WONT_SCALE_VERSION}.tar.gz"
# The expected tarball digest is written here at release time by scripts/release.ts.
# A literal placeholder means an unreleased checkout; the script refuses to run.
WONT_SCALE_SHA256="__WONT_SCALE_SHA256__"

SERIES="https://papa.onle.gs/writing/index.html"
KIT_URL="https://github.com/papaonlegs/wont-scale"

say() { printf '%s\n' "$*" >&2; }
die() { say "wont-scale: $*"; exit 1; }

sha256_of() {
  if command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | awk '{print $1}';
  elif command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}';
  else die "no shasum/sha256sum available to verify the download"; fi
}

node_ok() {
  command -v node >/dev/null 2>&1 || return 1
  node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 18 ? 0 : 1)' >/dev/null 2>&1
}

install_hint() {
  if command -v brew >/dev/null 2>&1; then echo "brew install node";
  elif command -v apt-get >/dev/null 2>&1; then echo "sudo apt-get install -y nodejs";
  else echo "install Node 18+ from https://nodejs.org"; fi
}

main() {
  # Reject an unreleased script rather than fetching an unpinned payload.
  case "$WONT_SCALE_SHA256" in
    __WONT_SCALE_SHA256__|"") die "this install.sh has no pinned digest — build a release with scripts/release.ts first" ;;
  esac

  # Target directory: `sh -s -- /path/to/app`, else the current directory.
  TARGET="${1:-$PWD}"

  # Node is required for the session; no silent runtime install (parallel to the
  # no-silent-paid-tool-install rule). Fetch+unpack first so we can still hand
  # the reader front door one.
  CACHE_ROOT="${TMPDIR:-/tmp}/wont-scale-kit-$(id -u 2>/dev/null || echo 0)"
  # KTD6/#15: refuse a symlinked or foreign-owned cache root — do not exec code
  # from a directory someone else could have planted.
  if [ -L "$CACHE_ROOT" ]; then die "cache root is a symlink; refusing: $CACHE_ROOT"; fi
  # The ownership test is deliberately not `[ -O ... ]`. POSIX does not define
  # -O (ShellCheck SC3067); dash, bash and busybox all happen to implement it,
  # but a shell that did not would make the test evaluate false and skip the
  # check in silence — a guard that fails open is worse than no guard, because
  # it reads as present. POSIX find does define -user, and treats a decimal
  # operand as a uid when no such user exists, so this works with a numeric id.
  # -prune keeps it to the directory itself; find does not follow symlinks
  # without -H/-L, and a symlinked root is already refused above.
  self_uid="$(id -u 2>/dev/null)"
  [ -n "$self_uid" ] || die "cannot determine your user id; refusing to unpack into $CACHE_ROOT"
  if [ -e "$CACHE_ROOT" ] && [ -z "$(find "$CACHE_ROOT" -prune -user "$self_uid" 2>/dev/null)" ]; then
    die "cache root not owned by you; refusing: $CACHE_ROOT"
  fi
  mkdir -p "$CACHE_ROOT" 2>/dev/null || true
  chmod 700 "$CACHE_ROOT" 2>/dev/null || true
  KIT_DIR="$CACHE_ROOT/${WONT_SCALE_VERSION}"
  # Keep the verified tarball so reuse can re-hash the ACTUAL bytes (KTD6/#5),
  # not a self-written marker string that proves nothing about the unpacked tree.
  CACHED_TAR="$CACHE_ROOT/wont-scale-${WONT_SCALE_VERSION}.tar.gz"

  reuse=0
  if [ -d "$KIT_DIR" ] && [ -f "$CACHED_TAR" ]; then
    cached_got="$(sha256_of "$CACHED_TAR")"
    if [ "$cached_got" = "$WONT_SCALE_SHA256" ]; then reuse=1; else say "cached kit failed re-verification — refetching"; rm -rf "$KIT_DIR" "$CACHED_TAR"; fi
  fi

  if [ "$reuse" -eq 0 ]; then
    command -v curl >/dev/null 2>&1 || die "curl is required"
    tmptar="$(mktemp "${TMPDIR:-/tmp}/wont-scale-XXXXXX.tar.gz")"
    say "Fetching wont-scale ${WONT_SCALE_VERSION}…"
    curl -fsSL "$WONT_SCALE_TARBALL_URL" -o "$tmptar" || die "download failed"
    got="$(sha256_of "$tmptar")"
    [ "$got" = "$WONT_SCALE_SHA256" ] || { rm -f "$tmptar"; die "integrity check failed (expected $WONT_SCALE_SHA256, got $got) — refusing to run"; }
    rm -rf "$KIT_DIR"; mkdir -p "$KIT_DIR"
    tar -xzf "$tmptar" -C "$KIT_DIR" --strip-components=1 || { rm -f "$tmptar"; die "unpack failed"; }
    mv "$tmptar" "$CACHED_TAR"
  fi

  say "Kit ${WONT_SCALE_VERSION} ready at $KIT_DIR"

  if ! node_ok; then
    say ""
    say "Node 18+ is not available, so the interactive session can't run."
    say "You still have the kit itself:"
    say "  - the ten reasons: $SERIES"
    say "  - the checklist:   $KIT_DIR/audit/CHECKLIST.md"
    say "  - install Node with: $(install_hint)"
    exit 1
  fi

  # Interactive under a pipe: curl | sh consumes stdin, so re-attach the terminal
  # for the session's prompts (the rustup pattern).
  #
  # With no terminal at all this installer will NOT answer for you. The session's
  # prompts are not formalities: one of them consents to sending your source to
  # an AI provider, and another lets that provider rewrite your working tree.
  # Passing --yes on your behalf would mean a plain `curl ... | sh > log 2>&1`,
  # a CI step, or a nohup silently agreeing to both. Consent you did not give is
  # not consent, so this stops and tells you how to give it deliberately.
  say ""
  if [ ! -t 0 ] && [ -t 1 ]; then
    exec node "$KIT_DIR/dist/audit-session.js" --target "$TARGET" < /dev/tty
  elif [ -t 0 ]; then
    exec node "$KIT_DIR/dist/audit-session.js" --target "$TARGET"
  elif [ "${WONT_SCALE_YES:-}" = "1" ]; then
    # A deliberate opt-in for automation. Set by you, in your pipeline, where
    # you can read what it means --- not inferred from the shape of your shell.
    say "WONT_SCALE_YES=1 is set: running non-interactively with every prompt"
    say "pre-answered yes. That includes sending your code to the AI provider"
    say "you have a CLI for, and letting it modify this working tree."
    exec node "$KIT_DIR/dist/audit-session.js" --target "$TARGET" --yes
  else
    say "No terminal is attached, so the session cannot ask you anything, and"
    say "this installer will not answer on your behalf."
    say ""
    say "The prompts matter. One of them sends your source code to whichever AI"
    say "provider you have a CLI for. Another lets it edit your working tree."
    say ""
    say "Pick one:"
    say ""
    say "  # Answer them yourself (works under curl | sh, re-attaches your terminal):"
    say "  sh -c \"\$(curl -fsSL $KIT_URL/releases/download/$WONT_SCALE_VERSION/install.sh)\""
    say ""
    say "  # The local mechanical report only --- sends nothing, asks nothing:"
    say "  node $KIT_DIR/dist/audit-session.js --target \"$TARGET\" --no-drive"
    say ""
    say "  # Unattended, having decided you are happy with the above:"
    say "  WONT_SCALE_YES=1 <your command>"
    exit 2
  fi
}

main "$@"
