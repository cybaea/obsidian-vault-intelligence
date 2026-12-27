#!/usr/bin/env bash
# Tests for scripts/publish-guard.sh, the last thing between a tag and an
# irreversible release.
#
# The Vitest workflow suites assert the shape of the YAML. They cannot see inside a
# shell script, which is exactly where the draft branch of an earlier inline guard
# lived when it was broken: it asked the tags endpoint, which returns published
# releases only, so a leftover draft came back as 404 and was reported as "no
# release exists" before failing on `gh release create`.
#
# This suite runs the script directly against a stub `gh`. No network, no
# repository contact: the stub answers from fixture files and records every call,
# so a refusal can also be checked for having attempted no write.
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO_ROOT=$(cd "$SCRIPT_DIR/../.." && pwd)
GUARD="$REPO_ROOT/scripts/publish-guard.sh"

WORK=$(mktemp -d /tmp/goose-publish-guard-test-XXXXXX)
trap 'rm -rf "$WORK"' EXIT

# --- Static analysis ---------------------------------------------------------
# scripts/** is in ESLint's globalIgnores, so this is the only static analysis the
# guard receives. Severity is pinned at warning: it is the level worth failing a
# release pipeline over, while info and style notes drift between shellcheck
# releases. shellcheck is not a repository dependency and is absent from some
# workstations, so its absence skips rather than fails; the container run before
# the PR covers that gap.
bash -n "$GUARD"
printf 'bash -n: %s is syntactically valid\n' "${GUARD#"$REPO_ROOT"/}"
if command -v shellcheck >/dev/null 2>&1; then
  printf 'shellcheck %s\n' "$(shellcheck --version | awk '/version:/ {print $2}')"
  shellcheck -S warning "$GUARD"
else
  printf 'shellcheck not installed; skipping (bash -n already ran)\n'
fi

# --- Stub gh -----------------------------------------------------------------
STUB_DIR="$WORK/stub"
mkdir -p "$STUB_DIR"
cat > "$STUB_DIR/gh" <<'STUB'
#!/usr/bin/env bash
# Answers from fixture files and records every invocation. The guard writes its
# own listing to $RUNNER_TEMP/releases.json, so the fixture is deliberately named
# releases-page.json: a fixture called releases.json would be truncated by the
# run under test and every case would look like "no release exists".
set -euo pipefail
state="$STUB_STATE"
printf '%s\n' "$*" >> "$state/calls"

case "$*" in
  *"/releases?per_page=100"*)
    if [ -f "$state/list-fail" ]; then
      echo "HTTP 403: Resource not accessible by integration (https://api.github.com/repos/x/y/releases)" >&2
      exit 1
    fi
    cat "$state/releases-page.json"
    ;;
  *"/commits/"*)
    if [ -f "$state/commits-fail" ]; then
      echo "gh: Not Found (HTTP 404)" >&2
      exit 1
    fi
    cat "$state/tag_sha"
    ;;
esac
exit 0
STUB
chmod +x "$STUB_DIR/gh"
export PATH="$STUB_DIR:$PATH"

# --- Harness -----------------------------------------------------------------
failures=0

ok() { printf 'ok   %s\n' "$1"; }
fail() {
  printf 'FAIL %s\n' "$1" >&2
  failures=$((failures + 1))
}

expect_status() {
  local expected="$1" label="$2"
  if [ "$STATUS" -eq "$expected" ]; then
    ok "$label"
  else
    fail "$label (expected status ${expected}, got ${STATUS})"
  fi
}

expect_stdout() {
  local expected="$1" label="$2" actual
  actual="$(cat "$STDOUT_FILE")"
  if [ "$actual" = "$expected" ]; then
    ok "$label"
  else
    fail "$label (expected '${expected}' on stdout, got '${actual}')"
  fi
}

expect_stderr_contains() {
  local needle="$1" label="$2"
  if grep -qF -- "$needle" "$STDERR_FILE"; then
    ok "$label"
  else
    fail "$label (stderr does not name '${needle}')"
  fi
}

expect_stderr_lacks() {
  local needle="$1" label="$2"
  if grep -qF -- "$needle" "$STDERR_FILE"; then
    fail "$label (stderr unexpectedly contains '${needle}')"
  else
    ok "$label"
  fi
}

expect_no_release_create() {
  local label="$1"
  if [ -s "$CASE_DIR/state/calls" ] && grep -q "release create" "$CASE_DIR/state/calls"; then
    fail "$label (a release create was attempted)"
  else
    ok "$label"
  fi
}

expect_no_gh_calls() {
  local label="$1"
  if [ -s "$CASE_DIR/state/calls" ]; then
    fail "$label (gh was invoked: $(tr '\n' ' ' < "$CASE_DIR/state/calls"))"
  else
    ok "$label"
  fi
}

SHA=0123456789abcdef0123456789abcdef01234567
OTHER_SHA=fedcba9876543210fedcba9876543210fedcba98
STDOUT_FILE="$WORK/stdout"
STDERR_FILE="$WORK/stderr"

case_setup() {
  local name="$1" version="${2:-9.10.3}"
  CASE_DIR="$WORK/$name"
  mkdir -p "$CASE_DIR/assets" "$CASE_DIR/runner-temp" "$CASE_DIR/state" "$CASE_DIR/tmp"
  printf '{"version":"%s"}\n' "$version" > "$CASE_DIR/assets/manifest.json"
  : > "$CASE_DIR/assets/main.js"
  : > "$CASE_DIR/assets/styles.css"
  : > "$CASE_DIR/assets/vault-intelligence.intoto.jsonl"
  printf '%s\n' "$SHA" > "$CASE_DIR/state/tag_sha"
  printf '[[]]\n' > "$CASE_DIR/state/releases-page.json"
  SHA_UNDER_TEST="$SHA"
  REF_UNDER_TEST="refs/tags/9.10.3"
  REF_TYPE_UNDER_TEST="tag"
  INPUT_TAG_UNDER_TEST=""
}

release_page() {
  printf '[[%s]]\n' "$1" > "$CASE_DIR/state/releases-page.json"
}

invoke_guard() {
  STATUS=0
  (
    cd "$CASE_DIR/assets"
    GH_REPO="cybaea/obsidian-vault-intelligence" \
      GH_TOKEN="stub-token" \
      GITHUB_SHA="$SHA_UNDER_TEST" \
      GITHUB_REF="$REF_UNDER_TEST" \
      GITHUB_REF_TYPE="$REF_TYPE_UNDER_TEST" \
      INPUT_TAG="$INPUT_TAG_UNDER_TEST" \
      RUNNER_TEMP="$CASE_DIR/runner-temp" \
      STUB_STATE="$CASE_DIR/state" \
      "$GUARD"
  ) >"$STDOUT_FILE" 2>"$STDERR_FILE" || STATUS=$?
}

# Same, with RUNNER_TEMP unset, to exercise the script's mktemp fallback. TMPDIR
# points inside the case directory so the directory the fallback creates is
# removed with the rest of the work tree.
invoke_guard_without_runner_temp() {
  STATUS=0
  (
    unset RUNNER_TEMP
    cd "$CASE_DIR/assets"
    GH_REPO="cybaea/obsidian-vault-intelligence" \
      GH_TOKEN="stub-token" \
      GITHUB_SHA="$SHA_UNDER_TEST" \
      GITHUB_REF="$REF_UNDER_TEST" \
      GITHUB_REF_TYPE="$REF_TYPE_UNDER_TEST" \
      INPUT_TAG="$INPUT_TAG_UNDER_TEST" \
      STUB_STATE="$CASE_DIR/state" \
      TMPDIR="$CASE_DIR/tmp" \
      "$GUARD"
  ) >"$STDOUT_FILE" 2>"$STDERR_FILE" || STATUS=$?
}

# --- Nominal tag push --------------------------------------------------------
case_setup nominal
invoke_guard
expect_status 0 "nominal tag push is allowed"
expect_stdout "9.10.3" "nominal run prints exactly the tag"
expect_stderr_contains "No release exists for 9.10.3 yet" "nominal run explains itself on stderr"
expect_no_release_create "nominal run creates nothing"

# --- An unrelated release does not block ------------------------------------
case_setup unrelated
release_page '{"tag_name":"9.9.9","draft":false,"immutable":true}'
invoke_guard
expect_status 0 "a different tag's release does not block the publish"
expect_stdout "9.10.3" "unrelated release still prints the resolved tag"

# --- A run without RUNNER_TEMP still works ----------------------------------
# The guard writes its listing under RUNNER_TEMP and falls back to mktemp -d when
# it is absent, which is the path a human running the script by hand takes.
case_setup fallback
invoke_guard_without_runner_temp
expect_status 0 "a run without RUNNER_TEMP falls back to a temporary directory"
expect_stdout "9.10.3" "fallback run still prints the resolved tag"
if find "$CASE_DIR/tmp" -name releases.json -print -quit | grep -q .; then
  ok "fallback run wrote its listing into the temporary directory"
else
  fail "fallback run wrote no listing under TMPDIR"
fi

# --- A prerelease tag with build metadata is accepted -----------------------
# The semver pattern allows -prerelease and +build as separate groups; only the
# rejection side is otherwise covered, which would let a tightened pattern keep
# passing while refusing a legitimate release candidate.
case_setup prerelease "1.2.3-rc.1+build.5"
REF_UNDER_TEST="refs/heads/main"
REF_TYPE_UNDER_TEST="branch"
INPUT_TAG_UNDER_TEST="1.2.3-rc.1+build.5"
invoke_guard
expect_status 0 "a prerelease tag with build metadata is accepted"
expect_stdout "1.2.3-rc.1+build.5" "prerelease tag is printed verbatim"

# --- Leftover draft ---------------------------------------------------------
case_setup draft
release_page '{"tag_name":"9.10.3","draft":true,"immutable":false}'
invoke_guard
expect_status 1 "a leftover draft is refused"
expect_stderr_contains "gh release delete 9.10.3 --yes" "draft refusal names the delete command"
expect_no_release_create "draft refusal makes no write call"

# --- Already published ------------------------------------------------------
case_setup published
release_page '{"tag_name":"9.10.3","draft":false,"immutable":false}'
invoke_guard
expect_status 1 "an existing published release is refused"
expect_stderr_contains "already published" "published refusal says so"

# --- Published and immutable ------------------------------------------------
case_setup immutable
release_page '{"tag_name":"9.10.3","draft":false,"immutable":true}'
invoke_guard
expect_status 1 "an immutable release is refused"
expect_stderr_contains "immutable" "immutable refusal says so"
expect_stderr_contains "Cut a new patch version" "immutable refusal names the recovery"

# --- Two pages of releases --------------------------------------------------
case_setup paginate
printf '[[{"tag_name":"9.10.1","draft":false,"immutable":true}],[{"tag_name":"9.10.3","draft":false,"immutable":false}]]\n' \
  > "$CASE_DIR/state/releases-page.json"
invoke_guard
expect_status 1 "a match on the second listing page is found"
expect_stderr_contains "already published" "second-page match is reported as published"

# --- The listing fails ------------------------------------------------------
case_setup list-fail
touch "$CASE_DIR/state/list-fail"
invoke_guard
expect_status 1 "a failed listing is a refusal"
expect_stderr_contains "HTTP 403" "failed listing surfaces the raw error"
expect_stderr_lacks "No release exists" "failed listing is never reported as no release"
expect_no_release_create "failed listing makes no write call"

# --- Tag and commit disagree -------------------------------------------------
case_setup mismatch
printf '%s\n' "$OTHER_SHA" > "$CASE_DIR/state/tag_sha"
invoke_guard
expect_status 1 "a tag pointing at another commit is refused"
expect_stderr_contains "$OTHER_SHA" "mismatch names the tag's commit"
expect_stderr_contains "$SHA" "mismatch names the built commit"

# --- Commits lookup fails ----------------------------------------------------
case_setup commits-fail
touch "$CASE_DIR/state/commits-fail"
invoke_guard
expect_status 1 "an unreadable tag is refused"
expect_stderr_contains "does not exist, or the token cannot read it" "unreadable tag is annotated"

# --- Manifest disagrees with the tag ---------------------------------------
case_setup manifest-mismatch 9.10.2
invoke_guard
expect_status 1 "a manifest version that disagrees with the tag is refused"
expect_stderr_contains "manifest.json declares 9.10.2 but the tag is 9.10.3" "mismatch names both versions"

# --- Manifest without a version --------------------------------------------
case_setup manifest-no-version
printf '{}\n' > "$CASE_DIR/assets/manifest.json"
invoke_guard
expect_status 1 "a manifest without a version is refused"
expect_stderr_contains "::error::manifest.json has no string .version field." "missing version is annotated"

# --- Missing asset ----------------------------------------------------------
case_setup missing-asset
rm "$CASE_DIR/assets/styles.css"
invoke_guard
expect_status 1 "a missing asset is refused"
expect_stderr_contains "styles.css" "missing asset is named"

# --- Non-semver tag ---------------------------------------------------------
case_setup non-semver
REF_UNDER_TEST="refs/tags/release-9"
invoke_guard
expect_status 1 "a non-semver tag is refused"
expect_stderr_contains "not a semver tag" "non-semver refusal says so"
expect_no_gh_calls "non-semver tag is rejected before any gh call"

# --- Dash-prefixed tag ------------------------------------------------------
case_setup dash
REF_UNDER_TEST="refs/heads/main"
REF_TYPE_UNDER_TEST="branch"
INPUT_TAG_UNDER_TEST="--help"
invoke_guard
expect_status 1 "a dash-prefixed tag is refused before it reaches gh"
expect_stderr_contains "not a semver tag" "dash-prefixed tag is refused as non-semver"
expect_no_gh_calls "dash-prefixed tag never reaches gh's flag parser"

# --- Dispatch with an input tag --------------------------------------------
case_setup dispatch
REF_UNDER_TEST="refs/heads/main"
REF_TYPE_UNDER_TEST="branch"
INPUT_TAG_UNDER_TEST="9.10.3"
invoke_guard
expect_status 0 "a dispatch with an input tag resolves it"
expect_stdout "9.10.3" "dispatch prints the input tag"
if grep -q "commits/9.10.3" "$CASE_DIR/state/calls"; then
  ok "dispatch checks the input tag's commit"
else
  fail "dispatch did not check the input tag's commit"
fi

# --- Branch with no input falls back to the manifest -----------------------
case_setup manifest-fallback
REF_UNDER_TEST="refs/heads/main"
REF_TYPE_UNDER_TEST="branch"
invoke_guard
expect_status 0 "a branch run with no input tag falls back to manifest.json"
expect_stdout "9.10.3" "manifest fallback prints the manifest version"

if [ "$failures" -ne 0 ]; then
  printf '%d test failure(s)\n' "$failures" >&2
  exit 1
fi
printf 'publish guard tests: all assertions passed\n'
