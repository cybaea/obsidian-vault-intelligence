#!/usr/bin/env bash
# End-to-end rehearsal of scripts/review-renovate-prs.sh with stubbed goose/gh/git.
#
# Verifies the behaviour that was missing for Renovate PRs 805 and 806: a PR the
# review holds must be labelled, recorded as held, and reported on GitHub with the
# manual merge command, and a second run must not repeat any of it.
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO_ROOT=$(cd "$SCRIPT_DIR/../.." && pwd)
RUNNER="$REPO_ROOT/scripts/review-renovate-prs.sh"

WORK=$(mktemp -d /tmp/goose-renovate-pipeline-XXXXXX)
trap 'rm -rf "$WORK" /tmp/goose-verdict-99*.json /tmp/goose-audit-99*.json' EXIT

BIN="$WORK/bin"
mkdir -p "$BIN"
export STUB_DIR="$WORK/stub"
mkdir -p "$STUB_DIR"

cat > "$BIN/gh" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
state="$STUB_DIR"
fields=""
prev=""
for a in "$@"; do
  if [ "$prev" = "--json" ]; then fields="$a"; fi
  prev="$a"
done

case "${1:-} ${2:-}" in
  "pr list")
    case "$*" in
      *"--author"*) cat "$state/prs" ;;
      *) if [ -f "$state/open-prs" ]; then cat "$state/open-prs"; fi ;;
    esac
    ;;
  "pr view")
    case "$fields" in
      comments)
        if [ -f "$state/fail-comments" ]; then exit 1; fi
        if [ -s "$state/bodies" ]; then cat "$state/bodies"; fi
        ;;
      state)
        jq -r '.state' "$state/live.json"
        ;;
      *)
        cat "$state/live.json"
        ;;
    esac
    ;;
  "pr comment")
    count=$(cat "$state/comment-count" 2>/dev/null || echo 0)
    count=$((count + 1))
    printf '%s\n' "$count" > "$state/comment-count"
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
    ;;
  "pr edit")
    printf '%s\n' "$*" >> "$state/edits"
    ;;
  "api graphql")
    # Refreshing the waiting notice in place. Not a new comment.
    printf '%s\n' "$*" >> "$state/graphql-edits"
    ;;
  "auth token")
    # Keyring read: no network, so this works while the tunnel is down.
    if [ -f "$state/fail-auth-token" ]; then
      printf 'no oauth token found for github.com\n' >&2
      exit 1
    fi
    printf 'gho_stub\n'
    ;;
  "api -i")
    if [ -f "$state/api-401" ]; then
      printf 'HTTP/2.0 401 Unauthorized\n\n{"message":"Bad credentials"}\n'
      exit 1
    fi
    if [ -f "$state/api-down" ]; then
      printf 'Get "https://api.github.com/user": dial tcp: lookup api.github.com: Temporary failure in name resolution\n' >&2
      exit 1
    fi
    printf 'HTTP/2.0 200 OK\n\n{"login":"tester"}\n'
    ;;
  "pr merge")
    printf '%s\n' "$*" >> "$state/merges"
    # NO_MERGE=1 simulates gh pr merge --auto queueing without merging.
    if [ "${NO_MERGE:-0}" != "1" ]; then
      jq '.state = "MERGED"' "$state/live.json" > "$state/live.tmp"
      mv "$state/live.tmp" "$state/live.json"
    fi
    ;;
esac
exit 0
STUB

# goose writes the verdict or audit JSON that the fixture points at.
cat > "$BIN/goose" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
pr=""
recipe=""
while [ $# -gt 0 ]; do
  case "$1" in
    --params)
      case "$2" in
        pr_number=*) pr="${2#pr_number=}" ;;
      esac
      shift 2
      ;;
    --recipe)
      recipe="$2"
      shift 2
      ;;
    *) shift ;;
  esac
done
printf 'goose %s %s\n' "$(basename "$recipe")" "$pr" >> "$STUB_DIR/goose-runs"
case "$recipe" in
  *review-pr.yaml) cp "$STUB_DIR/verdict.json" "/tmp/goose-verdict-${pr}.json" ;;
  *audit-merge.yaml) cp "$STUB_DIR/audit.json" "/tmp/goose-audit-${pr}.json" ;;
esac
exit 0
STUB

for stub in obsidian pgrep sleep git; do
  printf '#!/usr/bin/env bash\nexit 0\n' > "$BIN/$stub"
done

printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$*" >> "$STUB_DIR/notifications"\n' > "$BIN/notify-send"

# Passthrough timeout so the rehearsal does not depend on coreutils (macOS ships gtimeout).
printf '#!/usr/bin/env bash\nshift\nexec "$@"\n' > "$BIN/timeout"

# git show must return a lockfile without metadata regressions.
cat > "$BIN/git" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
if [ "${1:-}" = "show" ]; then
  printf '%s\n' '{"packages":{"":{"name":"fixture"},"node_modules/a":{"version":"1.0.0","integrity":"sha512-a","resolved":"https://example.invalid/a"}}}'
  exit 0
fi
exit 0
STUB

chmod +x "$BIN"/*

export PATH="$BIN:$PATH"
export RENOVATE_REPO="test/repo"
export RENOVATE_WORKDIR="$WORK/worktree"
export RENOVATE_LOCK_FILE="$WORK/lock"
mkdir -p "$RENOVATE_WORKDIR"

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

# Lines in a file that may not exist yet, without a redirection error.
count_lines() {
  if [ -f "$1" ]; then
    wc -l <"$1"
  else
    printf '0\n'
  fi
}

reset_stub() {
  local pr="$1"
  local sha="$2"
  local verdict="$3"
  local audit="$4"
  local live="${5:-}"
  rm -rf "$STUB_DIR"
  mkdir -p "$STUB_DIR"
  printf '%s:%s\n' "$pr" "$sha" > "$STUB_DIR/prs"
  printf '%s\n' "$pr" > "$STUB_DIR/open-prs"
  printf '%s\n' "$verdict" > "$STUB_DIR/verdict.json"
  printf '%s\n' "$audit" > "$STUB_DIR/audit.json"
  if [ -z "$live" ]; then
    live=$(printf '{"state":"OPEN","isDraft":false,"mergeable":"MERGEABLE","headRefOid":"%s","statusCheckRollup":[{"name":"test","status":"COMPLETED","conclusion":"SUCCESS"}]}' "$sha")
  fi
  printf '%s\n' "$live" > "$STUB_DIR/live.json"
}

GOOD_AUDIT='{"pr_number":991,"approved":true,"reason":"Lockfile-only refresh, tier low-deps confirmed."}'
LOW_DEPS_VERDICT='{"pr_number":991,"head_sha":"1111111111111111111111111111111111111111","safe_to_merge":true,"risk_level":"low-deps","requires_manual_ui_check":true,"ui_surface_unused":true,"environment_failure":false,"blocking_reason":"","security_advisory":"","summary":"Lockfile refresh with sigma 4.1.0."}'
BAD_AUDIT='{"pr_number":991,"approved":false,"reason":"Review comment does not match the diff."}'

# --- Scenario 1: the 806 case holds under policy and says so -----------------
PR=991
SHA=1111111111111111111111111111111111111111
reset_stub "$PR" "$SHA" \
  "$LOW_DEPS_VERDICT" \
  "$GOOD_AUDIT"
export RENOVATE_STATE_DIR="$WORK/state1"

AUTO_MERGE_LEVELS="low" "$RUNNER" > "$WORK/run1.log" 2>&1
check 0 "$?" "pipeline exits successfully"
contains "$WORK/state1/reviewed.txt" "$PR:$SHA:held" "held outcome is recorded"
contains "$STUB_DIR/goose-runs" "audit-merge.yaml" "a held low-deps PR still gets the adversarial audit"
contains "$STUB_DIR/comment-1.md" "Approved, held for manual merge" "hold states that the audit approved"
contains "$STUB_DIR/comment-1.md" "Action required" "hold tells the maintainer to merge"
contains "$STUB_DIR/comment-1.md" "gh pr merge 991" "hold includes the merge command"
contains "$STUB_DIR/comment-1.md" "low-deps" "hold repeats the risk tier"
contains "$STUB_DIR/edits" "--add-label goose:held" "hold labels the pull request"

runs_before=$(wc -l < "$STUB_DIR/goose-runs")
AUTO_MERGE_LEVELS="low" "$RUNNER" > "$WORK/run1b.log" 2>&1
check "$runs_before" "$(wc -l < "$STUB_DIR/goose-runs")" "second run does not review the same commit again"
check 1 "$(cat "$STUB_DIR/comment-count")" "second run does not repeat the decision comment"

# --- Scenario 2: widening the policy lets low-deps merge ---------------------
reset_stub "$PR" "$SHA" \
  "$LOW_DEPS_VERDICT" \
  "$GOOD_AUDIT"
export RENOVATE_STATE_DIR="$WORK/state2"

AUTO_MERGE_LEVELS="low low-deps" "$RUNNER" > "$WORK/run2.log" 2>&1
check 0 "$?" "widened policy exits successfully"
contains "$STUB_DIR/merges" "pr merge 991" "widened policy merges the PR"
contains "$WORK/state2/reviewed.txt" "$PR:$SHA:merged" "merged outcome is recorded"
contains "$STUB_DIR/edits" "--remove-label goose:held" "merge clears the held label"

# --- Scenario 3: an unverified UI change holds on the UI gate ----------------
reset_stub "$PR" "$SHA" \
  '{"pr_number":991,"head_sha":"1111111111111111111111111111111111111111","safe_to_merge":true,"risk_level":"low","requires_manual_ui_check":true,"ui_surface_unused":false,"environment_failure":false,"blocking_reason":"","security_advisory":"","summary":"sigma styles behaviour change."}' \
  "$GOOD_AUDIT"
export RENOVATE_STATE_DIR="$WORK/state3"

AUTO_MERGE_LEVELS="low low-deps" "$RUNNER" > "$WORK/run3.log" 2>&1
check 0 "$?" "UI gate exits successfully"
if [ -f "$STUB_DIR/merges" ]; then
  check "no merge" "merged $(wc -l < "$STUB_DIR/merges") PRs" "unverified UI change is never merged"
else
  check "no merge" "no merge" "unverified UI change is never merged"
fi
contains "$STUB_DIR/comment-1.md" "Held for manual UI check" "UI hold names the reason"

# --- Scenario 4: an environment failure retries instead of holding -----------
reset_stub "$PR" "$SHA" \
  '{"pr_number":991,"head_sha":"1111111111111111111111111111111111111111","safe_to_merge":false,"risk_level":"medium","requires_manual_ui_check":true,"ui_surface_unused":false,"environment_failure":true,"blocking_reason":"npm ci could not reach the registry because DNS failed.","security_advisory":"","summary":"Verification could not complete."}' \
  "$GOOD_AUDIT"
export RENOVATE_STATE_DIR="$WORK/state4"

AUTO_MERGE_LEVELS="low" "$RUNNER" > "$WORK/run4.log" 2>&1
check 0 "$?" "environment failure exits successfully"
contains "$WORK/state4/reviewed.txt" "$PR:$SHA:error" "environment failure is recorded as retryable"
contains "$STUB_DIR/comment-1.md" "Review inconclusive" "environment failure is reported as inconclusive"
if [ -f "$STUB_DIR/edits" ]; then
  check "no label" "labelled $(wc -l < "$STUB_DIR/edits") times" "environment failure does not label the PR as held"
else
  check "no label" "no label" "environment failure does not label the PR as held"
fi

# --- Scenario 5: a rejected audit holds --------------------------------------
reset_stub "$PR" "$SHA" \
  '{"pr_number":991,"head_sha":"1111111111111111111111111111111111111111","safe_to_merge":true,"risk_level":"low","requires_manual_ui_check":false,"ui_surface_unused":false,"environment_failure":false,"blocking_reason":"","security_advisory":"","summary":"Dev-only patch."}' \
  "$BAD_AUDIT"
export RENOVATE_STATE_DIR="$WORK/state5"

AUTO_MERGE_LEVELS="low" "$RUNNER" > "$WORK/run5.log" 2>&1
check 0 "$?" "rejected audit exits successfully"
contains "$STUB_DIR/comment-1.md" "Held for manual merge" "rejected audit holds the PR"
contains "$STUB_DIR/comment-1.md" "Review comment does not match the diff." "rejected audit quotes the audit reason"
if [ -f "$STUB_DIR/merges" ]; then
  check "no merge" "merged $(wc -l < "$STUB_DIR/merges") PRs" "rejected audit never merges"
else
  check "no merge" "no merge" "rejected audit never merges"
fi

# --- Scenario 6: an unsafe verdict holds without spending an audit -----------
reset_stub "$PR" "$SHA" \
  '{"pr_number":991,"head_sha":"1111111111111111111111111111111111111111","safe_to_merge":false,"risk_level":"medium","requires_manual_ui_check":true,"ui_surface_unused":false,"environment_failure":false,"blocking_reason":"The Obsidian console check reported a plugin error.","security_advisory":"","summary":"Console error after reload."}' \
  "$GOOD_AUDIT"
export RENOVATE_STATE_DIR="$WORK/state6"

AUTO_MERGE_LEVELS="low" "$RUNNER" > "$WORK/run6.log" 2>&1
check 0 "$?" "unsafe verdict exits successfully"
contains "$WORK/state6/reviewed.txt" "$PR:$SHA:held" "unsafe verdict is recorded as held"
contains "$STUB_DIR/comment-1.md" "Held for manual merge" "unsafe verdict is reported on GitHub"
contains "$STUB_DIR/comment-1.md" "Obsidian console check reported a plugin error" "hold quotes the blocking reason"
contains "$STUB_DIR/edits" "--add-label goose:held" "unsafe verdict labels the pull request"
if grep -qF "audit-merge.yaml" "$STUB_DIR/goose-runs" 2>/dev/null; then
  check "no audit" "audit ran" "unsafe verdict skips the audit"
else
  check "no audit" "no audit" "unsafe verdict skips the audit"
fi

# --- Scenario 7: a PR merged by hand before the run costs no review ----------
reset_stub "$PR" "$SHA" \
  "$LOW_DEPS_VERDICT" \
  "$GOOD_AUDIT" \
  '{"state":"MERGED","isDraft":false,"mergeable":"UNKNOWN","headRefOid":"1111111111111111111111111111111111111111","statusCheckRollup":[]}'
export RENOVATE_STATE_DIR="$WORK/state7"

AUTO_MERGE_LEVELS="low" "$RUNNER" > "$WORK/run7.log" 2>&1
check 0 "$?" "already-merged PR exits successfully"
contains "$WORK/state7/reviewed.txt" "$PR:$SHA:skipped" "already-merged PR is recorded as skipped"
if [ -s "$STUB_DIR/goose-runs" ]; then
  check "no review" "review ran" "already-merged PR spends no review"
else
  check "no review" "no review" "already-merged PR spends no review"
fi
if [ -s "$STUB_DIR/bodies" ]; then
  check "no comment" "comment posted" "already-merged PR gets no decision comment"
else
  check "no comment" "no comment" "already-merged PR gets no decision comment"
fi

# --- Scenario 8: a queued --auto merge is retried, not recorded as merged ----
reset_stub "$PR" "$SHA" \
  "$LOW_DEPS_VERDICT" \
  "$GOOD_AUDIT"
export RENOVATE_STATE_DIR="$WORK/state8"

NO_MERGE=1 AUTO_MERGE_LEVELS="low low-deps" "$RUNNER" > "$WORK/run8.log" 2>&1
check 0 "$?" "queued merge exits successfully"
contains "$WORK/state8/reviewed.txt" "$PR:$SHA:error" "queued merge stays retryable"
contains "$STUB_DIR/notifications" "Merge queued" "queued merge tells the desktop"

# --- Scenario 9: state for closed pull requests is pruned --------------------
reset_stub "$PR" "$SHA" \
  "$LOW_DEPS_VERDICT" \
  "$GOOD_AUDIT"
export RENOVATE_STATE_DIR="$WORK/state9"
mkdir -p "$RENOVATE_STATE_DIR"
printf '990:deadbee:merged\n991:%s:held\n991:c5825a5\n' "$SHA" > "$RENOVATE_STATE_DIR/reviewed.txt"

AUTO_MERGE_LEVELS="low" "$RUNNER" > "$WORK/run9.log" 2>&1
check 0 "$?" "pruning exits successfully"
if grep -q '^990:' "$RENOVATE_STATE_DIR/reviewed.txt"; then
  check "pruned" "kept" "state for a closed pull request is pruned"
else
  check "pruned" "pruned" "state for a closed pull request is pruned"
fi
contains "$RENOVATE_STATE_DIR/reviewed.txt" "991:$SHA:held" "state for an open pull request is kept"
contains "$RENOVATE_STATE_DIR/reviewed.txt" "991:c5825a5" "legacy two-field state is kept verbatim"
contains "$RENOVATE_STATE_DIR/pruned" "$(date +%F)" "pruning runs at most once per day"

# --- Scenario 10: a PR waiting on CI is deferred, never re-reviewed ----------
# The 865 regression: checks stayed queued during an Actions backlog, the wait was
# recorded as an error, and each retry bought a full review plus a fresh comment.
reset_stub "$PR" "$SHA" \
  "$LOW_DEPS_VERDICT" \
  "$GOOD_AUDIT" \
  '{"state":"OPEN","isDraft":false,"mergeable":"MERGEABLE","headRefOid":"1111111111111111111111111111111111111111","statusCheckRollup":[{"name":"lint","status":"QUEUED"},{"name":"build","status":"QUEUED"},{"name":"test","status":"QUEUED"},{"name":"Analyze","status":"QUEUED"}]}'
export RENOVATE_STATE_DIR="$WORK/state10"

AUTO_MERGE_LEVELS="low low-deps" "$RUNNER" > "$WORK/run10.log" 2>&1
check 0 "$?" "deferred run exits successfully"
contains "$WORK/state10/reviewed.txt" "$PR:$SHA:deferred" "queued checks are recorded as deferred, not as an error"
if [ -s "$STUB_DIR/goose-runs" ]; then
  check "no review" "review ran" "a PR waiting on CI spends no review"
else
  check "no review" "no review" "a PR waiting on CI spends no review"
fi
check 0 "$(cat "$STUB_DIR/comment-count" 2>/dev/null || echo 0)" "the first deferral of a normal CI run posts nothing"

# The waiting notice is a status about the PR, so it appears only once the wait is
# long enough to be worth reporting: three ticks, fifteen minutes.
AUTO_MERGE_LEVELS="low low-deps" "$RUNNER" > "$WORK/run10b.log" 2>&1
check 0 "$?" "second deferred run exits successfully"
check 0 "$(cat "$STUB_DIR/comment-count" 2>/dev/null || echo 0)" "the second deferral posts nothing either"

AUTO_MERGE_LEVELS="low low-deps" "$RUNNER" > "$WORK/run10c.log" 2>&1
check 0 "$?" "third deferred run exits successfully"
check 1 "$(cat "$STUB_DIR/comment-count")" "the third deferral posts the waiting notice"
contains "$STUB_DIR/comment-1.md" "<!-- goose-decision:waiting -->" "the notice is keyed by pull request, not by commit"
contains "$STUB_DIR/comment-1.md" "Automation status" "the notice reads as a status"
contains "$STUB_DIR/comment-1.md" "4 check(s) still queued or running" "the notice names the pending checks"
if grep -qF "Action required" "$STUB_DIR/comment-1.md" 2>/dev/null; then
  check "no action" "action" "the notice asks for no manual merge"
else
  check "no action" "no action" "the notice asks for no manual merge"
fi

# A Renovate rebase mid-wait changes the commit. It must refresh the one notice,
# not add a second: #867 collected two notices in three minutes that way.
NEW_SHA=3333333333333333333333333333333333333333
printf '{"state":"OPEN","isDraft":false,"mergeable":"MERGEABLE","headRefOid":"%s","statusCheckRollup":[{"name":"lint","status":"QUEUED"},{"name":"build","status":"QUEUED"},{"name":"test","status":"QUEUED"},{"name":"Analyze","status":"QUEUED"}]}\n' "$NEW_SHA" > "$STUB_DIR/live.json"
printf '%s:%s\n' "$PR" "$NEW_SHA" > "$STUB_DIR/prs"
contains "$STUB_DIR/bodies" "<!-- goose-decision:waiting -->" "the notice body is on the PR for the refresh to find"
AUTO_MERGE_LEVELS="low low-deps" "$RUNNER" > "$WORK/run10d.log" 2>&1
check 0 "$?" "rebased deferred run exits successfully"
check 1 "$(cat "$STUB_DIR/comment-count")" "a rebase during the wait adds no second notice"
contains "$STUB_DIR/graphql-edits" "updateIssueComment" "the notice is refreshed in place"
contains "$WORK/state10/reviewed.txt" "$PR:$NEW_SHA:deferred" "the new commit is recorded as deferred"

# Once the checks report, the same commit is reviewed and merged on that tick.
printf '{"state":"OPEN","isDraft":false,"mergeable":"MERGEABLE","headRefOid":"%s","statusCheckRollup":[{"name":"lint","status":"COMPLETED","conclusion":"SUCCESS"},{"name":"build","status":"COMPLETED","conclusion":"SUCCESS"},{"name":"test","status":"COMPLETED","conclusion":"SUCCESS"},{"name":"Analyze","status":"COMPLETED","conclusion":"SUCCESS"}]}\n' "$NEW_SHA" > "$STUB_DIR/live.json"
# The reviewer always reports the commit it reviewed; here that is the rebased head.
printf '%s\n' "${LOW_DEPS_VERDICT/$SHA/$NEW_SHA}" > "$STUB_DIR/verdict.json"
AUTO_MERGE_LEVELS="low low-deps" "$RUNNER" > "$WORK/run10e.log" 2>&1
check 0 "$?" "resumed run exits successfully"
contains "$STUB_DIR/goose-runs" "review-pr.yaml" "the review runs once the checks report"
contains "$STUB_DIR/merges" "pr merge $PR" "the PR merges once the checks report"
contains "$WORK/state10/reviewed.txt" "$PR:$NEW_SHA:merged" "the resumed run is recorded as merged"

# --- Scenario 11: a rollup GitHub has not filled in yet also defers -----------
# Between a push and the first check run the rollup is empty, which is "not ready",
# not "green": a merge would fail on the required status checks of the ruleset.
reset_stub "$PR" "$SHA" \
  "$LOW_DEPS_VERDICT" \
  "$GOOD_AUDIT" \
  '{"state":"OPEN","isDraft":false,"mergeable":"MERGEABLE","headRefOid":"1111111111111111111111111111111111111111","statusCheckRollup":[]}'
export RENOVATE_STATE_DIR="$WORK/state11"

WAITING_NOTICE_AFTER=1 AUTO_MERGE_LEVELS="low low-deps" "$RUNNER" > "$WORK/run11.log" 2>&1
check 0 "$?" "empty-rollup run exits successfully"
contains "$WORK/state11/reviewed.txt" "$PR:$SHA:deferred" "an empty rollup defers instead of merging"
contains "$STUB_DIR/comment-1.md" "has not registered any check runs yet" "the deferral explains the empty rollup"
if [ -f "$STUB_DIR/merges" ]; then
  check "no merge" "merged $(wc -l < "$STUB_DIR/merges") PRs" "an empty rollup never merges"
else
  check "no merge" "no merge" "an empty rollup never merges"
fi

# --- Scenario 12: an unreadable comment list never duplicates a comment -------
# Partial outage: reads of the comment list fail while posting still works. Before
# this was fail-closed the script posted one duplicate per tick, indefinitely.
reset_stub "$PR" "$SHA" \
  "$LOW_DEPS_VERDICT" \
  "$GOOD_AUDIT" \
  '{"state":"OPEN","isDraft":false,"mergeable":"MERGEABLE","headRefOid":"1111111111111111111111111111111111111111","statusCheckRollup":[{"name":"lint","status":"QUEUED"}]}'
export RENOVATE_STATE_DIR="$WORK/state12"
touch "$STUB_DIR/fail-comments"

for tick in 1 2 3 4; do
  WAITING_NOTICE_AFTER=1 AUTO_MERGE_LEVELS="low low-deps" "$RUNNER" > "$WORK/run12-$tick.log" 2>&1
  check 0 "$?" "outage tick $tick exits successfully"
done
check 0 "$(cat "$STUB_DIR/comment-count" 2>/dev/null || echo 0)" "an unreadable comment list posts nothing, however long the outage lasts"
contains "$WORK/run12-1.log" "could not read the comments" "the outage is reported in the log instead"
rm -f "$STUB_DIR/fail-comments"

# --- Scenario 13: an unreachable GitHub skips the tick, a rejected token fails -
# On 2027-01-01 two Mullvad reconnects made `gh auth status` fail with "the token
# in keyring is invalid", so the automation announced "Renovate Automation Paused"
# and exited 1 while the token was fine. Now a network failure is a skip and only
# HTTP 401 is an error.
reset_stub "$PR" "$SHA" \
  "$LOW_DEPS_VERDICT" \
  "$GOOD_AUDIT" \
  '{"state":"OPEN","isDraft":false,"mergeable":"MERGEABLE","headRefOid":"1111111111111111111111111111111111111111","statusCheckRollup":[{"name":"lint","status":"COMPLETED","conclusion":"SUCCESS"}]}'
export RENOVATE_STATE_DIR="$WORK/state13"
touch "$STUB_DIR/api-down"

status=0
NETWORK_RETRY_DELAY=0 AUTO_MERGE_LEVELS="low low-deps" "$RUNNER" > "$WORK/run13a.log" 2>&1 || status=$?
check 0 "$status" "an unreachable GitHub skips the tick with a zero exit"
check 0 "$(count_lines "$STUB_DIR/goose-runs")" "an unreachable GitHub runs no review"
check 0 "$(cat "$STUB_DIR/comment-count" 2>/dev/null || echo 0)" "an unreachable GitHub posts nothing"
check 0 "$(count_lines "$STUB_DIR/notifications")" "a short outage notifies nothing"
contains "$WORK/run13a.log" "GitHub is unreachable" "the skip says why in the log"
check 0 "$(count_lines "$RENOVATE_STATE_DIR/reviewed.txt")" "an unreachable GitHub records no outcome for the commit"

rm -f "$STUB_DIR/api-down"
touch "$STUB_DIR/api-401"
status=0
AUTH_NOTIFY_AFTER=1 NETWORK_RETRY_DELAY=0 AUTO_MERGE_LEVELS="low low-deps" "$RUNNER" > "$WORK/run13b.log" 2>&1 || status=$?
check 1 "$status" "a rejected token fails the run"
check 0 "$(count_lines "$STUB_DIR/goose-runs")" "a rejected token runs no review"
contains "$WORK/run13b.log" "GitHub rejected the stored token" "the failure names the token, not the keyring"
contains "$STUB_DIR/notifications" "is not running" "the credential alert is sent after the threshold"
rm -f "$STUB_DIR/api-401"

if [ "$FAILURES" -ne 0 ]; then
  printf '%d pipeline test failure(s)\n' "$FAILURES" >&2
  exit 1
fi
printf 'pipeline tests: all assertions passed\n'
