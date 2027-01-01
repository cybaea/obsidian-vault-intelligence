#!/usr/bin/env bash
# Tests for the reporting and state layers of scripts/review-renovate-prs.sh.
#
# These cover the regression behind Renovate PRs 805 and 806: a held pull request
# must be reported on GitHub, must tell the maintainer to merge by hand, and must
# not be silently skipped for ever.
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO_ROOT=$(cd "$SCRIPT_DIR/../.." && pwd)

WORK=$(mktemp -d /tmp/goose-renovate-test-XXXXXX)
trap 'rm -rf "$WORK"' EXIT

STUB_DIR="$WORK/stub"
mkdir -p "$STUB_DIR/bin"
export STUB_DIR

# --- gh and notify-send stubs ----------------------------------------------
cat > "$STUB_DIR/bin/gh" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
state="$STUB_DIR"

case "${1:-} ${2:-}" in
  "pr view")
    case "$*" in
      *"--json comments"*)
        if [ -f "$state/fail-comments" ]; then
          exit 1
        fi
        if [ -s "$state/bodies" ]; then
          cat "$state/bodies"
        fi
        ;;
    esac
    exit 0
    ;;
  "pr comment")
    count=$(cat "$state/comment-count" 2>/dev/null || echo 0)
    count=$((count + 1))
    printf '%s\n' "$count" > "$state/comment-count"
    shift 3
    while [ $# -gt 0 ]; do
      case "$1" in
        --body-file)
          cp "$2" "$state/comment-$count.md"
          cat "$2" >> "$state/bodies"
          printf '\n' >> "$state/bodies"
          shift 2
          ;;
        *) shift ;;
      esac
    done
    exit 0
    ;;
  "pr edit")
    printf '%s\n' "$*" >> "$state/edits"
    exit 0
    ;;
  "pr list")
    if [ -f "$state/fail-list" ]; then
      exit 1
    fi
    if [ -s "$state/open-prs" ]; then cat "$state/open-prs"; fi
    exit 0
    ;;
  "auth token")
    if [ -f "$state/fail-auth-token" ]; then
      printf 'no oauth token found for github.com\n' >&2
      exit 1
    fi
    printf 'gho_stub\n'
    exit 0
    ;;
  "api -i")
    case "${3:-}" in
      user)
        # Count attempts so a test can tell a retried transport failure from a
        # status answer, which is not retried.
        calls=$(cat "$state/api-calls" 2>/dev/null || echo 0)
        printf '%s\n' "$((calls + 1))" > "$state/api-calls"
        if [ -f "$state/api-401" ]; then
          printf 'HTTP/2.0 401 Unauthorized\n\n{"message":"Bad credentials"}\n'
          exit 1
        fi
        if [ -f "$state/api-403" ]; then
          printf 'HTTP/2.0 403 Forbidden\n\n{"message":"API rate limit exceeded"}\n'
          exit 1
        fi
        if [ -f "$state/api-500" ]; then
          printf 'HTTP/2.0 500 Internal Server Error\n\n{"message":"Server Error"}\n'
          exit 1
        fi
        if [ -f "$state/api-down" ]; then
          printf 'Get "https://api.github.com/user": dial tcp: lookup api.github.com: Temporary failure in name resolution\n' >&2
          exit 1
        fi
        printf 'HTTP/2.0 200 OK\n\n{"login":"tester"}\n'
        exit 0
        ;;
    esac
    exit 1
    ;;
esac
exit 0
STUB

cat > "$STUB_DIR/bin/notify-send" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$STUB_DIR/notifications"
STUB

chmod +x "$STUB_DIR/bin/gh" "$STUB_DIR/bin/notify-send"
export PATH="$STUB_DIR/bin:$PATH"

export RENOVATE_REPO="test/repo"
export RENOVATE_STATE_DIR="$WORK/state"
export RENOVATE_WORKDIR="$WORK/worktree"
export RENOVATE_LOCK_FILE="$WORK/lock"
mkdir -p "$RENOVATE_STATE_DIR"
: > "$RENOVATE_STATE_DIR/reviewed.txt"
: > "$RENOVATE_STATE_DIR/notified.txt"

# shellcheck source=../../scripts/review-renovate-prs.sh
source "$REPO_ROOT/scripts/review-renovate-prs.sh"

FAILURES=0

check() {
  local expected="$1"
  local actual="$2"
  local label="$3"
  if [ "$expected" = "$actual" ]; then
    printf 'ok   %s\n' "$label"
  else
    printf 'FAIL %s (expected %s, got %s)\n' "$label" "$expected" "$actual" >&2
    FAILURES=$((FAILURES + 1))
  fi
}

expect_status() {
  local expected="$1"
  local label="$2"
  shift 2
  local status=0
  "$@" || status=$?
  check "$expected" "$status" "$label"
}

contains() {
  local file="$1"
  local needle="$2"
  local label="$3"
  if grep -qF -- "$needle" "$file" 2>/dev/null; then
    printf 'ok   %s\n' "$label"
  else
    printf 'FAIL %s (missing %s in %s)\n' "$label" "$needle" "$file" >&2
    FAILURES=$((FAILURES + 1))
  fi
}

lacks() {
  local file="$1"
  local needle="$2"
  local label="$3"
  if grep -qF -- "$needle" "$file" 2>/dev/null; then
    printf 'FAIL %s (unexpected %s in %s)\n' "$label" "$needle" "$file" >&2
    FAILURES=$((FAILURES + 1))
  else
    printf 'ok   %s\n' "$label"
  fi
}

comment_count() {
  cat "$STUB_DIR/comment-count" 2>/dev/null || echo 0
}

# --- A held PR is reported, with an instruction to merge by hand -------------
post_decision_comment 806 f510647 hold "review-pr / test-model" \
  "Held for manual merge" "Tier low-deps is outside the auto-merge policy." \
  "$(printf -- '- **Risk tier:** `low-deps`')"

check 1 "$(comment_count)" "hold posts exactly one comment"
contains "$STUB_DIR/comment-1.md" "goose-decision:hold:f510647" "hold comment carries an idempotency marker"
contains "$STUB_DIR/comment-1.md" "Held for manual merge" "hold comment states the decision"
contains "$STUB_DIR/comment-1.md" "Risk tier" "hold comment repeats the risk tier"
contains "$STUB_DIR/comment-1.md" "Action required" "hold comment tells the maintainer to act"
contains "$STUB_DIR/comment-1.md" "gh pr merge 806" "hold comment includes the merge command"

mark_held 806
contains "$STUB_DIR/edits" "--add-label goose:held" "hold labels the pull request"

# --- Re-running does not spam the pull request ------------------------------
post_decision_comment 806 f510647 hold "review-pr / test-model" \
  "Held for manual merge" "Tier low-deps is outside the auto-merge policy." ""
check 1 "$(comment_count)" "repeated hold does not repost"

# --- An approved merge needs no manual action -------------------------------
post_decision_comment 804 abc1234 merge "audit-merge / test-model" \
  "Approved for auto-merge" "All gates passed." ""
check 2 "$(comment_count)" "merge decision posts a comment"
lacks "$STUB_DIR/comment-2.md" "Action required" "merge comment omits the manual action"

# --- State machine ----------------------------------------------------------
record_outcome 806 f510647 held
expect_status 0 "held PR is settled for a normal run" is_settled 806 f510647

RETRY_HELD=1
expect_status 1 "held PR is re-evaluated with --retry-held" is_settled 806 f510647

record_outcome 808 cafebabe skipped
expect_status 0 "skipped PR stays settled even with --retry-held" is_settled 808 cafebabe
RETRY_HELD=0

record_outcome 807 deadbee error
expect_status 1 "error outcome is retried on the next run" is_settled 807 deadbee

# A deferral is re-checked, but only through the pre-flight gate: it must never be
# recorded as an error, which is what bought PR #865 a review every five minutes.
record_outcome 865 0bb7a33 deferred
expect_status 1 "deferred outcome is re-checked on the next run" is_settled 865 0bb7a33

check yes "$(outcome_settled merged)" "merged outcome is settled"
check yes "$(outcome_settled skipped)" "skipped outcome is settled"
check no "$(outcome_settled deferred)" "deferred outcome is not settled"
check no "$(outcome_settled error)" "error outcome is not settled"

record_outcome 804 abc1234 merged
RETRY_HELD=1
expect_status 0 "merged PR is never re-evaluated" is_settled 804 abc1234
RETRY_HELD=0

printf '805:c5825a5\n' >> "$RENOVATE_STATE_DIR/reviewed.txt"
expect_status 0 "legacy two-field state entries stay settled" is_settled 805 c5825a5

# --- Desktop notifications are deduplicated --------------------------------
notify_once 806 f510647 hold "Renovate PR #806 held" "because"
notify_once 806 f510647 hold "Renovate PR #806 held" "because"
check 1 "$(wc -l < "$STUB_DIR/notifications")" "hold notifies the desktop once"

# --- Environment failures are reported as inconclusive, not as a hold ------
post_decision_comment 809 baddcafe inconclusive "review-pr / test-model" \
  "Review inconclusive — will retry" "DNS was unavailable." ""
check 3 "$(comment_count)" "inconclusive review posts a comment"
lacks "$STUB_DIR/comment-3.md" "Action required" "inconclusive review asks for no manual merge"

# --- An unreadable comment list never turns into a second comment ----------
# GitHub PR #867 taught this the hard way: `gh` read failures used to be read as
# "no comment yet", so a partial outage posted one duplicate per tick.
check present "$(comment_state 806 "<!-- goose-decision:hold:f510647 -->")" \
  "a marker on the PR reads as present"
check absent "$(comment_state 806 "<!-- goose-decision:hold:deadbee -->")" \
  "a missing marker reads as absent"
touch "$STUB_DIR/fail-comments"
check unknown "$(comment_state 806 "<!-- goose-decision:hold:f510647 -->")" \
  "an unreadable comment list reads as unknown"
post_decision_comment 806 f510647 hold "review-pr / test-model" \
  "Held for manual merge" "Tier low-deps is outside the auto-merge policy." ""
check 3 "$(comment_count)" "an unreadable comment list suppresses the comment instead of duplicating it"
notify_once 811 f00dbab hold "Renovate PR #811 held" "because"
check 2 "$(wc -l < "$STUB_DIR/notifications")" "a new outcome still notifies despite the unreadable list"
rm -f "$STUB_DIR/fail-comments"

# --- The pre-flight tells "cannot reach GitHub" from "token rejected"
# On 2027-01-01 a Mullvad reconnect made `gh auth status` report "the token in
# keyring is invalid", and the automation announced "Renovate Automation Paused"
# twice in ten minutes while the token was fine. The keyring read needs no
# network; only an HTTP answer counts as an answer.
NETWORK_RETRY_DELAY=0
NETWORK_ATTEMPTS=2

check reachable "$(github_state)" "a 200 from the API reads as reachable"
touch "$STUB_DIR/api-down"
check unreachable "$(github_state)" "a transport error reads as unreachable, not as a bad token"
rm -f "$STUB_DIR/api-down"
touch "$STUB_DIR/api-401"
check unauthorized "$(github_state)" "a 401 reads as unauthorized"
rm -f "$STUB_DIR/api-401"
touch "$STUB_DIR/fail-auth-token"
check no-credentials "$(github_state)" "an unreadable keyring reads as no credentials"
rm -f "$STUB_DIR/fail-auth-token"
check reachable "$(github_state)" "the probe recovers when the network does"

# A transport failure is retried; an HTTP status answer is not, because a rate
# limit clears in minutes and the next tick is five minutes away.
rm -f "$STUB_DIR/api-calls"
touch "$STUB_DIR/api-down"
check unreachable "$(github_state)" "a blackholed connection reads as unreachable"
check 2 "$(cat "$STUB_DIR/api-calls")" "a missing status line is retried up to the attempt limit"
rm -f "$STUB_DIR/api-down" "$STUB_DIR/api-calls"
touch "$STUB_DIR/api-500"
check unreachable "$(github_state)" "a 5xx reads as unreachable"
check 1 "$(cat "$STUB_DIR/api-calls")" "a 5xx is not retried three seconds later"
rm -f "$STUB_DIR/api-500" "$STUB_DIR/api-calls"
touch "$STUB_DIR/api-403"
check unreachable "$(github_state)" "a rate limit reads as unreachable"
check 1 "$(cat "$STUB_DIR/api-calls")" "a rate limit is never retried, which would deepen it"
rm -f "$STUB_DIR/api-403" "$STUB_DIR/api-calls"

UNREACHABLE_NOTIFY_AFTER=2
AUTH_NOTIFY_AFTER=2
base=$(wc -l < "$STUB_DIR/notifications")

touch "$STUB_DIR/api-down"
expect_status 2 "a network blip skips the run instead of failing it" preflight_auth
check "$base" "$(wc -l < "$STUB_DIR/notifications")" "a single blip notifies nothing"
expect_status 2 "a second unreachable run also skips" preflight_auth
check "$((base + 1))" "$(wc -l < "$STUB_DIR/notifications")" "a sustained outage notifies once"
contains "$STUB_DIR/notifications" "cannot reach GitHub" "the outage notice names the real problem"
lacks "$STUB_DIR/notifications" "Run: gh auth login" "the outage notice never sends the maintainer to gh auth login"
expect_status 2 "a third unreachable run still skips" preflight_auth
check "$((base + 1))" "$(wc -l < "$STUB_DIR/notifications")" "the outage notice is not repeated"
rm -f "$STUB_DIR/api-down"
expect_status 0 "the run proceeds once GitHub answers" preflight_auth
check "$((base + 2))" "$(wc -l < "$STUB_DIR/notifications")" "recovery is announced once"
contains "$STUB_DIR/notifications" "running again" "recovery says the loop resumed"
check 0 "$(ls "$RENOVATE_STATE_DIR"/network-failures 2>/dev/null | wc -l)" "recovery clears the network streak"
expect_status 0 "a second reachable run proceeds too" preflight_auth
check "$((base + 2))" "$(wc -l < "$STUB_DIR/notifications")" "recovery is not repeated"

touch "$STUB_DIR/api-401"
base=$((base + 2))
expect_status 1 "a rejected token is a failure, not a skip" preflight_auth
check "$base" "$(wc -l < "$STUB_DIR/notifications")" "one rejection is not yet an alert"
expect_status 1 "a second rejection is still a failure" preflight_auth
check "$((base + 1))" "$(wc -l < "$STUB_DIR/notifications")" "the threshold sends exactly one alert"
contains "$STUB_DIR/notifications" "Run: gh auth login" "the credential alert names the command that helps"
expect_status 1 "a third rejection keeps failing" preflight_auth
check "$((base + 1))" "$(wc -l < "$STUB_DIR/notifications")" "the credential alert is not repeated"
rm -f "$STUB_DIR/api-401"
expect_status 0 "a token that works again resumes the loop" preflight_auth
check "$((base + 2))" "$(wc -l < "$STUB_DIR/notifications")" "credential recovery is announced"
check 0 "$(ls "$RENOVATE_STATE_DIR"/auth-failures 2>/dev/null | wc -l)" "recovery clears the credential streak"
touch "$STUB_DIR/fail-auth-token"
expect_status 1 "a locked keyring is a failure, not a skip" preflight_auth
preflight_auth 2>"$WORK/keyring.err" || true
contains "$WORK/keyring.err" "keyring is locked" "the keyring failure names the keyring"
contains "$STUB_DIR/notifications" "keyring is locked" "a keyring that stays locked sends the alert"
rm -f "$STUB_DIR/fail-auth-token"
expect_status 0 "the loop resumes when the keyring unlocks" preflight_auth

# Both streaks can hold an alert at once. One run that gets through is one fact to
# the reader, so it reads as one notice rather than two in the same second.
touch "$RENOVATE_STATE_DIR/auth-notified" "$RENOVATE_STATE_DIR/network-notified"
before=$(wc -l < "$STUB_DIR/notifications")
expect_status 0 "a run with both alerts pending proceeds" preflight_auth
check "$((before + 1))" "$(wc -l < "$STUB_DIR/notifications")" "both streaks recover with one notice, not two"
contains "$STUB_DIR/notifications" "accepted the stored token and can be reached again" \
  "the combined recovery names both halves"
check 0 "$(ls "$RENOVATE_STATE_DIR"/auth-notified "$RENOVATE_STATE_DIR"/network-notified 2>/dev/null | wc -l)" \
  "recovery clears both alert markers"

# The marker the pre-2027-01-01 version wrote is removed rather than left behind.
touch "$RENOVATE_STATE_DIR/auth-alerted"
expect_status 0 "a run with the legacy marker proceeds" preflight_auth
check 0 "$(ls "$RENOVATE_STATE_DIR"/auth-alerted 2>/dev/null | wc -l)" \
  "the legacy auth-alerted marker is removed"

# --- Consecutive deferrals drive the waiting notice threshold --------------
STATE_FILE="$WORK/deferrals.txt"
printf '867:aaa:deferred\n867:bbb:deferred\n' > "$STATE_FILE"
check 2 "$(consecutive_deferrals 867)" "a moving head keeps counting deferrals"
printf '867:bbb:deferred\n867:ccc:merged\n' > "$STATE_FILE"
check 0 "$(consecutive_deferrals 867)" "any other outcome resets the deferral count"
printf '867:ccc:merged\n867:ddd:deferred\n' > "$STATE_FILE"
check 1 "$(consecutive_deferrals 867)" "a deferral after a merge counts from one"
check 0 "$(consecutive_deferrals 999)" "an unknown pull request counts no deferrals"

# --- Recipe contracts -------------------------------------------------------
# The script reads the verdict with defaults, so a key the recipe never writes
# would fail silently. Keep the two in step.
REVIEW_RECIPE="$REPO_ROOT/.goose/recipes/review-pr.yaml"
AUDIT_RECIPE="$REPO_ROOT/.goose/recipes/audit-merge.yaml"

for key in pr_number head_sha safe_to_merge risk_level requires_manual_ui_check \
  ui_surface_unused environment_failure blocking_reason security_advisory summary; do
  contains "$REVIEW_RECIPE" "\`$key\`" "review recipe documents ${key}"
done

req_line=$(grep -F 'const req = [' "$REVIEW_RECIPE" || true)
for key in safe_to_merge risk_level requires_manual_ui_check ui_surface_unused \
  environment_failure blocking_reason; do
  case "$req_line" in
    *"\"$key\""*) printf 'ok   validator requires %s\n' "$key" ;;
    *)
      printf 'FAIL validator does not require %s\n' "$key" >&2
      FAILURES=$((FAILURES + 1))
      ;;
  esac
done

for tier in low low-deps medium high; do
  contains "$REVIEW_RECIPE" "\`\"$tier\"\`" "review recipe names the ${tier} tier"
done

contains "$AUDIT_RECIPE" 'startswith("## PR #")' "audit selects the review comment explicitly"
lacks "$AUDIT_RECIPE" '.comments[-1]' "audit does not audit the last comment blindly"
contains "$AUDIT_RECIPE" 'low-deps' "audit knows the low-deps tier"

# The review comment must be idempotent per commit: the recipe appends a marker as
# the last line and checks for it before posting, which is why the `## PR #` heading
# stays first for the audit selector above.
contains "$REVIEW_RECIPE" 'goose-review:' "review recipe marks its comment per commit"
contains "$REVIEW_RECIPE" 'Semver-zero' "review recipe treats a semver-zero bump as major"
contains "$REVIEW_RECIPE" 'including any bump of a semver-zero package' "the medium tier claims semver-zero bumps"
contains "$REVIEW_RECIPE" '0.89.0' "review recipe names the bump that was misclassified twice"
contains "$REVIEW_RECIPE" 'already on PR' "review recipe skips a duplicate comment"
contains "$REVIEW_RECIPE" 'as the final line of' "review recipe puts the marker last"
heading_line=$(grep -n 'Start the comment with this exact heading' "$REVIEW_RECIPE" | cut -d: -f1)
marker_line=$(grep -n 'goose-review:' "$REVIEW_RECIPE" | head -n 1 | cut -d: -f1)
if [ -n "$heading_line" ] && [ -n "$marker_line" ] && [ "$heading_line" -lt "$marker_line" ]; then
  printf 'ok   review recipe keeps the ## PR # heading first\n'
else
  printf 'FAIL review recipe must state the heading before the trailing marker\n' >&2
  FAILURES=$((FAILURES + 1))
fi

# --- State pruning ----------------------------------------------------------
STATE_FILE="$WORK/prune.txt"
printf '990:deadbee:merged\n991:c5825a5\n991:abc1234:held\n' > "$STATE_FILE"
printf '991\n' > "$STUB_DIR/open-prs"

prune_state
check "991:c5825a5
991:abc1234:held" "$(cat "$STATE_FILE")" "pruning drops only the closed pull request"

printf '991:c5825a5\n' > "$STATE_FILE"
touch "$STUB_DIR/fail-list"
if prune_state; then
  check "fail" "ok" "pruning reports a failed listing"
else
  check "fail" "fail" "pruning reports a failed listing"
fi
check "991:c5825a5" "$(cat "$STATE_FILE")" "a failed listing leaves the state untouched"
rm -f "$STUB_DIR/fail-list"

if [ "$FAILURES" -ne 0 ]; then
  printf '%d test failure(s)\n' "$FAILURES" >&2
  exit 1
fi
printf 'automation tests: all assertions passed\n'
