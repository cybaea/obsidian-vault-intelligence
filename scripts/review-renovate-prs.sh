#!/usr/bin/env bash
# review-renovate-prs.sh - review, audit, and optionally auto-merge Renovate PRs.
#
# Canonical source: scripts/review-renovate-prs.sh in this repository.
# The copy that systemd runs must be refreshed after every change:
#   install -m 0755 scripts/review-renovate-prs.sh ~/.local/bin/review-renovate-prs.sh
#
# Pipeline, one pull request at a time:
#   0. pre-flight        - the token is read from the keyring (no network) and
#                         GitHub is probed separately, so a VPN flap skips the
#                         tick quietly instead of announcing "gh auth expired".
#                         Then one API call confirms the PR is open, unmoved, done
#                         with CI, and mergeable. A PR that fails the gate is
#                         deferred for the cost of that call and nothing else,
#                         so a CI backlog can never turn into a review - and a
#                         review comment - every five minutes.
#   1. review-pr.yaml   - rebase, verify, smoke-test in Obsidian, post a review
#                         comment once per commit, and write
#                         /tmp/goose-verdict-<pr>.json.
#   2. audit-merge.yaml - adversarial second opinion on the diff, the CI state,
#                         and the review comment.
# Every safe PR reaches phase 2, so a manual merge gets a second opinion too.
# Every non-merge outcome is reported on the pull request and labelled, so a
# held PR never looks like a stalled service, and a deferred one says what it
# is waiting for instead of going quiet.
#
# Usage:
#   review-renovate-prs.sh [--retry-held] [--self-test]
#
#   --retry-held  Re-evaluate PRs previously recorded as held, for example after
#                 widening AUTO_MERGE_LEVELS or changing a recipe.
#   --self-test   Run the decision-table assertions and exit.
#
# Environment:
#   AUTO_MERGE_LEVELS  Space- or comma-separated risk tiers eligible for unattended
#                      merge. Default "low". Add low-deps to let reviewed, low-impact
#                      runtime dependency bumps merge themselves:
#                        Environment=AUTO_MERGE_LEVELS=low,low-deps
#                      (a comma needs no quoting in a systemd drop-in).
#   NETWORK_ATTEMPTS   Attempts for the GitHub reachability probe. Default 3.
#   NETWORK_RETRY_DELAY Seconds between those attempts. Default 3.
#   NETWORK_TIMEOUT    Seconds one probe attempt may take. Default 10.
#   AUTH_NOTIFY_AFTER  Consecutive runs with a rejected token before one desktop
#                      alert. Default 3.
#   UNREACHABLE_NOTIFY_AFTER
#                      Consecutive runs that could not reach GitHub before one
#                      desktop alert. Default 6, which is thirty minutes.
set -euo pipefail

REPO="${RENOVATE_REPO:-cybaea/obsidian-vault-intelligence}"
WORKDIR="${RENOVATE_WORKDIR:-/home/allane/Code/GitHub/obsidian-vault-intelligence-bot}"
RECIPE="$WORKDIR/.goose/recipes/review-pr.yaml"
AUDIT_RECIPE="$WORKDIR/.goose/recipes/audit-merge.yaml"

STATE_DIR="${RENOVATE_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/goose-renovate}"
STATE_FILE="$STATE_DIR/reviewed.txt"
NOTIFIED_FILE="$STATE_DIR/notified.txt"
AUTH_FAILURE_FILE="$STATE_DIR/auth-failures"
AUTH_NOTIFIED_FILE="$STATE_DIR/auth-notified"
NETWORK_FAILURE_FILE="$STATE_DIR/network-failures"
NETWORK_NOTIFIED_FILE="$STATE_DIR/network-notified"
# Written by the version before 2027-01-01, which conflated the two questions.
# Removed on sight so an upgraded machine does not keep a stale marker.
LEGACY_AUTH_ALERT_FILE="$STATE_DIR/auth-alerted"
LOCK_FILE="${RENOVATE_LOCK_FILE:-/tmp/goose-renovate.lock}"
HELD_LABEL="goose:held"
AUTO_MERGE_LEVELS="${AUTO_MERGE_LEVELS:-low}"

# A waiting notice is a status about the pull request, not an event about a
# commit: it is posted once per PR, only after the PR has been deferred this many
# consecutive ticks, and refreshed in place afterwards. A normal CI run finishes
# inside three ticks (fifteen minutes) and gets no comment at all.
WAITING_NOTICE_AFTER="${WAITING_NOTICE_AFTER:-3}"
WAITING_MARKER='<!-- goose-decision:waiting -->'

# Pre-flight reachability. `gh auth status` validates the token with an API call
# and reports a transport error as "the token in keyring is invalid", so a VPN
# reconnect looked exactly like a revoked credential: on 2027-01-01 two Mullvad
# reconnects announced "Renovate Automation Paused" while the token was fine.
# Credentials and reachability are separate probes now: the keyring read needs no
# network, and only an HTTP answer counts as an answer. Three attempts about three
# seconds apart ride out a DNS or tunnel flap; anything longer skips the tick
# quietly, because the timer retries in five minutes.
NETWORK_ATTEMPTS="${NETWORK_ATTEMPTS:-3}"
NETWORK_RETRY_DELAY="${NETWORK_RETRY_DELAY:-3}"
# `gh` sets no connect timeout of its own, so a silently dropped connection
# (a firewall DROP, not a refused one) would block an attempt for minutes and
# three of them could outlast the timer. Ten seconds bounds one attempt; the
# three-attempt worst case stays under forty seconds.
NETWORK_TIMEOUT="${NETWORK_TIMEOUT:-10}"
# A rejected token is worth one notification per streak, not one per tick.
AUTH_NOTIFY_AFTER="${AUTH_NOTIFY_AFTER:-3}"
# An outage that spans half an hour is a fact about this machine and worth saying;
# a flap of a few seconds is not. Six ticks is thirty minutes.
UNREACHABLE_NOTIFY_AFTER="${UNREACHABLE_NOTIFY_AFTER:-6}"

SELF_TEST=0
RETRY_HELD=0

# --- Risk tier policy -------------------------------------------------------
# Returns 0 when the tier is eligible for unattended merge.
tier_merge_eligible() {
  local tier="$1"
  local level
  # Accept both "low low-deps" and "low,low-deps"; the comma form needs no quoting
  # in a systemd Environment= line.
  for level in ${AUTO_MERGE_LEVELS//,/ }; do
    if [ "$level" = "$tier" ]; then
      return 0
    fi
  done
  return 1
}

merge_policy_label() {
  if tier_merge_eligible "$1"; then
    printf 'enabled'
  else
    printf 'disabled by policy (`AUTO_MERGE_LEVELS=%s`)' "$AUTO_MERGE_LEVELS"
  fi
}

# Returns 0 when a human must look at the UI before this commit may merge.
ui_blocked() {
  local ui_check="$1"
  local ui_surface_unused="$2"
  if [ "$ui_check" = "true" ] && [ "$ui_surface_unused" != "true" ]; then
    return 0
  fi
  return 1
}

ui_note() {
  local ui_check="$1"
  local ui_surface_unused="$2"
  if [ "$ui_check" != "true" ]; then
    printf 'not required'
  elif [ "$ui_surface_unused" = "true" ]; then
    printf 'recommended, but the changed UI code path is proven unused'
  else
    printf 'required'
  fi
}

# Pre-flight outcome. Prints: defer | review
#
# The gate answers the questions that used to be asked only after a two-minute
# review: are the checks still running, and has GitHub finished computing
# mergeability? Deferring is free, reviewing is not, so anything unsettled is
# deferred here rather than paid for by a full review. A failed check is not
# deferred: the review still runs so that the hold can quote a risk tier.
#
# `total` is the number of registered check runs. Zero means GitHub has not
# registered any yet, which for a repository whose ruleset requires status
# checks is indistinguishable from "still queueing", and a merge attempt would
# only fail with "Required status check is expected".
preflight_stage() {
  local draft="$1"
  local mergeable="$2"
  local pending="$3"
  local total="$4"
  if [ "$draft" = "true" ] || [ "$mergeable" = "UNKNOWN" ] || [ "$pending" -ne 0 ] || [ "$total" -eq 0 ]; then
    printf 'defer'
    return 0
  fi
  printf 'review'
}

# Why a pre-flight deferred, in the order preflight_stage tests the conditions.
deferral_reason() {
  local draft="$1"
  local mergeable="$2"
  local pending="$3"
  local total="$4"
  if [ "$draft" = "true" ]; then
    printf 'still a draft'
  elif [ "$mergeable" = "UNKNOWN" ]; then
    printf 'GitHub is still computing mergeability'
  elif [ "$pending" -ne 0 ]; then
    printf '%s check(s) still queued or running' "$pending"
  elif [ "$total" -eq 0 ]; then
    printf 'GitHub has not registered any check runs yet'
  else
    printf 'not ready to review'
  fi
}

# Phase 1 outcome. Prints: retry | skip | hold | audit
verdict_stage() {
  local safe="$1"
  local risk="$2"
  local env_fail="$3"
  local sha_match="$4"
  if [ "$env_fail" = "true" ]; then
    printf 'retry'
  elif [ "$sha_match" != "yes" ]; then
    printf 'skip'
  elif [ "$safe" != "true" ]; then
    printf 'hold'
  elif [ "$risk" = "high" ]; then
    printf 'hold'
  else
    printf 'audit'
  fi
}

# Phase 2 outcome. Prints: merge | hold-ui | hold-policy | hold-audit
merge_stage() {
  local approved="$1"
  local risk="$2"
  local ui_check="$3"
  local ui_surface_unused="$4"
  if [ "$approved" != "true" ]; then
    printf 'hold-audit'
  elif ui_blocked "$ui_check" "$ui_surface_unused"; then
    printf 'hold-ui'
  elif ! tier_merge_eligible "$risk"; then
    printf 'hold-policy'
  else
    printf 'merge'
  fi
}

# --- Self test --------------------------------------------------------------
SELF_TEST_FAILURES=0

assert_eq() {
  local expected="$1"
  local actual="$2"
  local label="$3"
  if [ "$expected" = "$actual" ]; then
    printf 'ok   %s\n' "$label"
  else
    printf 'FAIL %s (expected %s, got %s)\n' "$label" "$expected" "$actual" >&2
    SELF_TEST_FAILURES=$((SELF_TEST_FAILURES + 1))
  fi
}

run_self_test() {
  local default_levels="$AUTO_MERGE_LEVELS"

  AUTO_MERGE_LEVELS="low"
  assert_eq merge "$(merge_stage true low false false)" "804-style dev patch merges"
  assert_eq hold-ui "$(merge_stage true low true false)" "805-style unverified UI change holds"
  assert_eq hold-ui "$(merge_stage true medium true false)" "medium plus UI check holds on the UI gate"
  assert_eq hold-policy "$(merge_stage true low-deps true true)" "806-style low-deps holds under default policy"
  assert_eq hold-audit "$(merge_stage false low false false)" "rejected audit never merges"
  assert_eq hold-policy "$(merge_stage true medium false false)" "medium tier holds under default policy"

  AUTO_MERGE_LEVELS="low low-deps"
  assert_eq merge "$(merge_stage true low-deps true true)" "low-deps merges once policy widens"
  AUTO_MERGE_LEVELS="low,low-deps"
  assert_eq merge "$(merge_stage true low-deps true true)" "comma-separated policy is accepted"
  assert_eq hold-ui "$(merge_stage true low-deps true false)" "policy widening never bypasses the UI gate"
  assert_eq hold-policy "$(merge_stage true medium false false)" "medium still holds after widening"
  AUTO_MERGE_LEVELS="$default_levels"

  assert_eq retry "$(verdict_stage false medium true yes)" "environment failure retries instead of holding"
  assert_eq skip "$(verdict_stage true low false no)" "moved head skips to the new commit"
  assert_eq hold "$(verdict_stage false medium false yes)" "unsafe verdict holds"
  assert_eq hold "$(verdict_stage true high false yes)" "high tier holds even when marked safe"
  assert_eq audit "$(verdict_stage true low false yes)" "low tier proceeds to the audit"
  assert_eq audit "$(verdict_stage true low-deps false yes)" "low-deps proceeds to the audit"

  assert_eq defer "$(preflight_stage false MERGEABLE 4 4)" "865-style queued checks defer instead of reviewing"
  assert_eq defer "$(preflight_stage false MERGEABLE 1 6)" "one running check defers"
  assert_eq defer "$(preflight_stage false UNKNOWN 0 6)" "uncomputed mergeability defers"
  assert_eq defer "$(preflight_stage true MERGEABLE 0 6)" "a draft defers"
  assert_eq defer "$(preflight_stage false MERGEABLE 0 0)" "an empty check rollup defers"
  assert_eq review "$(preflight_stage false MERGEABLE 0 6)" "green checks proceed to the review"

  assert_eq "4 check(s) still queued or running" "$(deferral_reason false MERGEABLE 4 4)" "deferral names the pending checks"
  assert_eq "still a draft" "$(deferral_reason true MERGEABLE 0 6)" "deferral names the draft state"
  assert_eq "GitHub is still computing mergeability" "$(deferral_reason false UNKNOWN 0 6)" "deferral names the mergeability wait"
  assert_eq "GitHub has not registered any check runs yet" "$(deferral_reason false MERGEABLE 0 0)" "deferral names the empty rollup"

  if [ "$SELF_TEST_FAILURES" -ne 0 ]; then
    printf '%d self-test failure(s)\n' "$SELF_TEST_FAILURES" >&2
    return 1
  fi
  printf 'self-test: all assertions passed\n'
}

# --- State helpers ----------------------------------------------------------
last_outcome() {
  local pr="$1"
  local sha="$2"
  local outcome
  outcome=$(grep -E "^${pr}:${sha}:" "$STATE_FILE" 2>/dev/null | tail -n 1 | cut -d: -f3 || true)
  printf '%s' "$outcome"
}

# Whether an outcome still needs another run. Prints: yes | no
#
# `deferred` is deliberately not settled: the PR has to be re-checked once CI
# reports, and the pre-flight gate makes that re-check a single API call.
# Recording a deferral as `error` was worse than a lie: it bought a full review
# - and a fresh review comment - every five minutes for the same commit.
outcome_settled() {
  local outcome="$1"
  case "$outcome" in
    merged | skipped) printf 'yes' ;;
    deferred) printf 'no' ;;
    held)
      if [ "$RETRY_HELD" -eq 1 ]; then
        printf 'no'
      else
        printf 'yes'
      fi
      ;;
    *) printf 'no' ;;
  esac
}

# A PR is settled when its outcome no longer needs another run. Legacy two-field
# entries predate outcomes and are treated as settled.
is_settled() {
  local pr="$1"
  local sha="$2"
  if grep -qxF "${pr}:${sha}" "$STATE_FILE" 2>/dev/null; then
    return 0
  fi
  if [ "$(outcome_settled "$(last_outcome "$pr" "$sha")")" = "yes" ]; then
    return 0
  fi
  return 1
}

record_outcome() {
  printf '%s:%s:%s\n' "$1" "$2" "$3" >>"$STATE_FILE"
}

# Drop state entries for pull requests that are no longer open. Reviews are cheap,
# so a lost entry costs one re-review; keeping closed pull requests for ever does
# not scale, and an entry can never be correct for a closed PR.
prune_state() {
  local open_numbers line pr before after removed tmp
  if ! open_numbers=$(gh pr list --repo "$REPO" --state open --limit 200 --json number -q '.[].number' 2>/dev/null); then
    echo "WARNING: could not list open pull requests; leaving the review state untouched." >&2
    return 1
  fi
  if [ ! -s "$STATE_FILE" ]; then
    return 0
  fi
  before=$(wc -l <"$STATE_FILE")
  tmp=$(mktemp "${STATE_FILE}.XXXXXX")
  while IFS= read -r line; do
    if [ -z "$line" ]; then
      continue
    fi
    pr="${line%%:*}"
    # Exact line match without a pipeline; keeps legacy two-field lines verbatim.
    case $'\n'"$open_numbers"$'\n' in
      *$'\n'"$pr"$'\n'*) printf '%s\n' "$line" ;;
    esac
  done <"$STATE_FILE" >"$tmp"
  mv "$tmp" "$STATE_FILE"
  after=$(wc -l <"$STATE_FILE")
  removed=$((before - after))
  if [ "$removed" -gt 0 ]; then
    echo "Pruned ${removed} state line(s) for pull requests that are no longer open."
  fi
}

# Pruning costs one API call, so run it at most once a day. The marker is only
# written on success, so a failed listing is retried on the next run.
prune_state_daily() {
  local marker="$STATE_DIR/pruned" today
  today=$(date +%F)
  if [ -f "$marker" ] && [ "$(cat "$marker")" = "$today" ]; then
    return 0
  fi
  if prune_state; then
    printf '%s\n' "$today" >"$marker"
  fi
}

notify_once() {
  local pr="$1"
  local sha="$2"
  local kind="$3"
  local title="$4"
  local body="$5"
  local key="${pr}:${sha}:${kind}"
  if grep -qxF "$key" "$NOTIFIED_FILE" 2>/dev/null; then
    return 0
  fi
  printf '%s\n' "$key" >>"$NOTIFIED_FILE"
  if command -v notify-send >/dev/null 2>&1; then
    notify-send "$title" "$body" >/dev/null 2>&1 || true
  fi
}

# A notification about the run rather than about a commit, so it carries no
# per-PR key of its own. Urgency stays at notify-send's default: these are facts
# about this machine, and one that corrects itself in five minutes must not look
# like an emergency.
notify_run() {
  if command -v notify-send >/dev/null 2>&1; then
    notify-send "$1" "$2" >/dev/null 2>&1 || true
  fi
}

# --- GitHub reporting -------------------------------------------------------
# Whether a marker is already on the pull request. Prints: present | absent | unknown
#
# `unknown` is a third state on purpose. Collapsing "could not read" into
# "absent" fails open: during a partial outage the comment list is unreadable
# while posting still works, so every tick would add another duplicate. An
# unreadable API is not evidence that no comment exists.
comment_state() {
  local pr="$1"
  local marker="$2"
  local bodies
  if ! bodies=$(gh pr view "$pr" --repo "$REPO" --json comments -q '.comments[].body' 2>/dev/null); then
    printf 'unknown'
    return 0
  fi
  case "$bodies" in
    *"$marker"*) printf 'present' ;;
    *) printf 'absent' ;;
  esac
}

# post_decision_comment <pr> <short_sha> <kind> <source> <decision> <reason> [extra bullets]
# Idempotent per (kind, short_sha) via an HTML marker, so repeated runs never spam.
post_decision_comment() {
  local pr="$1"
  local short_sha="$2"
  local kind="$3"
  local source="$4"
  local decision="$5"
  local reason="$6"
  local extra="${7:-}"
  local marker="<!-- goose-decision:${kind}:${short_sha} -->"
  local tmp
  local action=""
  local state

  state=$(comment_state "$pr" "$marker")
  case "$state" in
    present)
      echo "Decision comment ${kind}/${short_sha} already on PR #${pr}; not repeating."
      return 0
      ;;
    unknown)
      echo "WARNING: could not read the comments on PR #${pr}; skipping the ${kind} comment rather than risking a duplicate." >&2
      return 0
      ;;
  esac

  case "$decision" in
    *[Hh]eld*)
      action="**Action required:** merge by hand once you are satisfied, for example \`gh pr merge ${pr} --repo ${REPO} --squash --delete-branch\`."
      ;;
  esac

  tmp=$(mktemp /tmp/goose-decision-comment-XXXXXX.md)
  {
    printf '%s\n' "$marker"
    printf '### Automation decision — commit `%s` (%s)\n\n' "$short_sha" "$source"
    printf -- '- **Decision:** %s\n' "$decision"
    printf -- '- **Reason:** %s\n' "$reason"
    if [ -n "$extra" ]; then
      printf '%s\n' "$extra"
    fi
    printf '\n_Auto-merge tiers: `%s`._' "$AUTO_MERGE_LEVELS"
    if [ -n "$action" ]; then
      printf '\n\n%s' "$action"
    fi
    printf '\n'
  } >"$tmp"

  if gh pr comment "$pr" --repo "$REPO" --body-file "$tmp" >/dev/null 2>&1; then
    echo "Posted ${kind} decision comment on PR #${pr}."
  else
    echo "WARNING: failed to post ${kind} decision comment on PR #${pr}" >&2
  fi
  rm -f "$tmp"
}

# Check-run counts for a `gh pr view --json statusCheckRollup` payload.
pending_check_count() {
  printf '%s' "$1" | jq '[.statusCheckRollup[]? | select(.status == "IN_PROGRESS" or .status == "QUEUED" or .status == "PENDING" or .state == "PENDING")] | length'
}

total_check_count() {
  printf '%s' "$1" | jq '[.statusCheckRollup[]?] | length'
}

# Node id of the waiting notice, so it can be refreshed instead of repeated.
# Fails when the comment is absent or the list cannot be read.
waiting_comment_id() {
  local pr="$1"
  local id
  if ! id=$(gh pr view "$pr" --repo "$REPO" --json comments \
    -q '[.comments[] | select(.body | contains("goose-decision:waiting -->")) | .id][0]' 2>/dev/null); then
    return 1
  fi
  if [ -z "$id" ] || [ "$id" = "null" ]; then
    return 1
  fi
  printf '%s' "$id"
}

# Trailing run of `deferred` outcomes for a pull request, whatever the commit.
# The state file is the only place that remembers how long a PR has been waiting.
consecutive_deferrals() {
  local pr="$1"
  awk -F: -v p="$pr" '$1 == p { if ($3 == "deferred") n++; else n = 0 } END { print n + 0 }' \
    "$STATE_FILE" 2>/dev/null || printf '0'
}

# post_waiting_notice <pr> <reason>
#
# One status comment per pull request, posted once the wait is long enough to be
# worth reporting and refreshed in place afterwards. Keyed by pull request rather
# than by commit, because a status is about the PR: keying it by SHA posted a new
# comment on every Renovate rebase during the wait (PR #867 got two in three
# minutes, the first naming a commit that no longer existed), and posting on the
# first deferral reported normal CI as if something were wrong.
post_waiting_notice() {
  local pr="$1"
  local reason="$2"
  local count state node tmp

  count=$(consecutive_deferrals "$pr")
  if [ "$count" -lt "$WAITING_NOTICE_AFTER" ]; then
    echo "Deferral ${count}/${WAITING_NOTICE_AFTER} for PR #${pr}; no status comment yet."
    return 0
  fi

  state=$(comment_state "$pr" "$WAITING_MARKER")
  if [ "$state" = "unknown" ]; then
    echo "WARNING: could not read the comments on PR #${pr}; leaving the waiting notice alone." >&2
    return 0
  fi

  tmp=$(mktemp /tmp/goose-waiting-comment-XXXXXX.md)
  {
    printf '%s\n' "$WAITING_MARKER"
    printf '### Automation status — pull request #%s\n\n' "$pr"
    printf -- '- **Decision:** waiting for CI — no review spent\n'
    printf -- '- **Reason:** %s\n' "$reason"
    printf -- '- **What happens next:** the automation re-checks every five minutes and reviews, audits, and merges the PR once the checks report. This comment is refreshed in place for as long as the wait lasts.\n'
    printf '\n_Auto-merge tiers: `%s`._\n' "$AUTO_MERGE_LEVELS"
  } >"$tmp"

  if [ "$state" = "present" ]; then
    if node=$(waiting_comment_id "$pr"); then
      if gh api graphql \
        -f query='mutation($id: ID!, $body: String!) { updateIssueComment(input: {id: $id, body: $body}) { issueComment { id } } }' \
        -f id="$node" -f body="$(cat "$tmp")" >/dev/null 2>&1; then
        echo "Refreshed the waiting notice on PR #${pr}."
      else
        echo "WARNING: could not refresh the waiting notice on PR #${pr}" >&2
      fi
    fi
  elif gh pr comment "$pr" --repo "$REPO" --body-file "$tmp" >/dev/null 2>&1; then
    echo "Posted the waiting notice on PR #${pr}."
  else
    echo "WARNING: failed to post the waiting notice on PR #${pr}" >&2
  fi
  rm -f "$tmp"
}

ensure_label() {
  local name="$1"
  local colour="$2"
  local description="$3"
  local names
  names=$(gh label list --repo "$REPO" --limit 200 --json name -q '.[].name' 2>/dev/null || true)
  # Exact line match without a pipeline (grep -q can close the pipe early).
  case $'\n'"$names"$'\n' in
    *$'\n'"$name"$'\n'*) return 0 ;;
  esac
  gh label create "$name" --repo "$REPO" --color "$colour" --description "$description" >/dev/null 2>&1 || true
}

mark_held() {
  local pr="$1"
  ensure_label "$HELD_LABEL" "fbca04" "Held by the Renovate review automation; merge manually"
  gh pr edit "$pr" --repo "$REPO" --add-label "$HELD_LABEL" >/dev/null 2>&1 || \
    echo "WARNING: failed to add ${HELD_LABEL} to PR #${pr}" >&2
}

clear_held() {
  local pr="$1"
  gh pr edit "$pr" --repo "$REPO" --remove-label "$HELD_LABEL" >/dev/null 2>&1 || true
}

# Deterministic guard against package-lock.json losing resolved/integrity metadata.
check_lockfile_integrity() {
  local pr="$1"
  git fetch origin "pull/${pr}/head" --quiet || return 1
  node -e '
    const { execFileSync } = require("child_process");
    function countMissing(ref) {
      const raw = execFileSync("git", ["show", `${ref}:package-lock.json`], { maxBuffer: 50 * 1024 * 1024, encoding: "utf8" });
      const lock = JSON.parse(raw);
      return Object.entries(lock.packages || {})
        .filter(([k, v]) => k !== "" && v && v.version && !v.link && (!v.integrity || !v.resolved))
        .length;
    }
    const baseMissing = countMissing("origin/main");
    const prMissing = countMissing("FETCH_HEAD");
    if (prMissing > baseMissing) {
      console.error(`package-lock.json regression: ${prMissing - baseMissing} package(s) lost resolved/integrity metadata (main=${baseMissing}, pr=${prMissing})`);
      process.exit(1);
    }
  '
}

# --- Per-PR pipeline --------------------------------------------------------
hold_pr() {
  # hold_pr <pr> <sha> <short_sha> <kind> <source> <decision> <reason> <extra>
  local pr="$1"
  local sha="$2"
  local short_sha="$3"
  local kind="$4"
  local source="$5"
  local decision="$6"
  local reason="$7"
  local extra="$8"
  record_outcome "$pr" "$sha" "held"
  echo "Held PR #${pr} for manual merge: ${reason}"
  post_decision_comment "$pr" "$short_sha" "$kind" "$source" "$decision" "$reason" "$extra"
  mark_held "$pr"
  notify_once "$pr" "$sha" "$kind" "Renovate PR #${pr} held" "$reason"
}

process_pr() {
  local pr="$1"
  local sha="$2"
  local short_sha="${sha:0:7}"
  local verdict_file="/tmp/goose-verdict-${pr}.json"
  local log_file="$STATE_DIR/pr-${pr}-${short_sha}.log"
  local review_params=()
  local audit_file="/tmp/goose-audit-${pr}.json"
  local audit_log="$STATE_DIR/audit-${pr}-${short_sha}.log"
  local audit_params=()
  local safe risk ui_check ui_unused env_fail blocking verdict_sha summary
  local sha_match extra
  local live_pr live_state live_draft live_mergeable live_sha failed_checks pending_checks total_checks
  local lockfile_err audit_approved audit_reason audit_ran merged_state preflight reason

  # Pre-flight, one API call, before spending a review.
  #
  # This used to happen after the review, which meant a PR waiting on a queued
  # CI job paid for a full review - npm ci, build, test, lint, docs, and an
  # Obsidian reload - on every timer tick, and the recipe posted a review
  # comment each time because `error` is retried. GitHub PR #865 collected seven
  # identical comments in half an hour that way, all for the same commit.
  #
  # A PR merged by hand, closed by Renovate, or force-pushed between listing and
  # now needs no review either, so the same call answers that too.
  if ! live_pr=$(gh pr view "$pr" --repo "$REPO" \
    --json state,isDraft,mergeable,headRefOid,statusCheckRollup 2>/dev/null); then
    record_outcome "$pr" "$sha" "deferred"
    echo "Deferred PR #${pr}: live state is unreadable; re-checking next run." >&2
    return 0
  fi

  live_state=$(printf '%s' "$live_pr" | jq -r '.state')
  live_draft=$(printf '%s' "$live_pr" | jq -r '.isDraft')
  live_mergeable=$(printf '%s' "$live_pr" | jq -r '.mergeable')
  live_sha=$(printf '%s' "$live_pr" | jq -r '.headRefOid')
  pending_checks=$(pending_check_count "$live_pr")
  total_checks=$(total_check_count "$live_pr")

  if [ "$live_state" != "OPEN" ]; then
    record_outcome "$pr" "$sha" "skipped"
    echo "Skipped PR #${pr}: state is ${live_state}."
    return 0
  fi
  if [ "$live_sha" != "$sha" ]; then
    record_outcome "$pr" "$sha" "skipped"
    echo "Skipped PR #${pr}: head moved to ${live_sha:0:7} before the review started."
    return 0
  fi

  preflight=$(preflight_stage "$live_draft" "$live_mergeable" "$pending_checks" "$total_checks")
  if [ "$preflight" = "defer" ]; then
    reason=$(deferral_reason "$live_draft" "$live_mergeable" "$pending_checks" "$total_checks")
    record_outcome "$pr" "$sha" "deferred"
    echo "Deferred PR #${pr}: ${reason}; re-checking next run without a review."
    post_waiting_notice "$pr" "$reason"
    return 0
  fi

  echo "Reviewing PR #${pr} (${short_sha})..."
  git fetch origin main --quiet
  git checkout --detach origin/main --quiet
  git reset --hard origin/main --quiet

  # Ensure Obsidian is running with Allan-Dev open, detached from this service's
  # cgroup and lock file descriptor.
  if ! pgrep -x obsidian >/dev/null 2>&1; then
    systemd-run --user --scope --quiet -- \
      obsidian "obsidian://open?vault=Allan-Dev" </dev/null >/dev/null 2>&1 9>&- &
    sleep 6
  else
    timeout 10 obsidian "obsidian://open?vault=Allan-Dev" </dev/null >/dev/null 2>&1 9>&- || true
    sleep 3
  fi

  rm -f "$verdict_file"
  if grep -q "key: head_sha" "$RECIPE"; then
    review_params=(--params head_sha="$sha")
  fi

  if ! NO_COLOR=1 timeout 15m goose run \
    --no-profile \
    --with-builtin "developer" \
    --recipe "$RECIPE" \
    --params pr_number="$pr" \
    "${review_params[@]}" \
    --max-turns 30 \
    --max-tool-repetitions 5 >"$log_file" 2>&1 9>&-; then
    record_outcome "$pr" "$sha" "error"
    echo "ERROR: review run failed for PR #${pr}; retrying next run. Inspect ${log_file}" >&2
    post_decision_comment "$pr" "$short_sha" "review-failed" "review-pr / deepseek-v4.1-flash" \
      "Review run failed" "The review run exited non-zero or timed out and produced no verdict. The automation will retry." ""
    notify_once "$pr" "$sha" "review-failed" "Renovate PR #${pr}: review run failed" "See ${log_file}"
    return 0
  fi

  if [ ! -s "$verdict_file" ] || ! jq -e . "$verdict_file" >/dev/null 2>&1; then
    record_outcome "$pr" "$sha" "error"
    echo "ERROR: review run exited 0 for PR #${pr} but ${verdict_file} is missing or invalid; retrying next run." >&2
    post_decision_comment "$pr" "$short_sha" "verdict-missing" "review-pr / deepseek-v4.1-flash" \
      "Review run produced no verdict" "The review finished without a machine-readable verdict. The automation will retry." ""
    notify_once "$pr" "$sha" "verdict-missing" "Renovate PR #${pr}: no verdict" "See ${log_file}"
    return 0
  fi

  safe=$(jq -r '.safe_to_merge // false' "$verdict_file")
  risk=$(jq -r '.risk_level // "high"' "$verdict_file")
  ui_check=$(jq -r '.requires_manual_ui_check // false' "$verdict_file")
  ui_unused=$(jq -r '.ui_surface_unused // false' "$verdict_file")
  env_fail=$(jq -r '.environment_failure // false' "$verdict_file")
  blocking=$(jq -r '.blocking_reason // ""' "$verdict_file")
  verdict_sha=$(jq -r '.head_sha // ""' "$verdict_file")
  summary=$(jq -r '.summary // ""' "$verdict_file")

  sha_match="no"
  if [ -z "$verdict_sha" ] || [ "$verdict_sha" = "$sha" ]; then
    sha_match="yes"
  fi

  extra=$(printf -- '- **Risk tier:** `%s` — auto-merge %s\n- **UI smoke check:** %s' \
    "$risk" "$(merge_policy_label "$risk")" "$(ui_note "$ui_check" "$ui_unused")")

  case "$(verdict_stage "$safe" "$risk" "$env_fail" "$sha_match")" in
    retry)
      record_outcome "$pr" "$sha" "error"
      echo "Review inconclusive for PR #${pr} (environment failure); retrying next run."
      post_decision_comment "$pr" "$short_sha" "inconclusive" "review-pr / deepseek-v4.1-flash" \
        "Review inconclusive — will retry" "${blocking:-$summary}" "$extra"
      notify_once "$pr" "$sha" "inconclusive" "Renovate PR #${pr}: review inconclusive" "${blocking:-$summary}"
      return 0
      ;;
    skip)
      record_outcome "$pr" "$sha" "skipped"
      echo "Skipped PR #${pr}: head moved or PR closed after review."
      return 0
      ;;
    hold)
      hold_pr "$pr" "$sha" "$short_sha" "hold" "review-pr / deepseek-v4.1-flash" \
        "Held for manual merge" "${blocking:-$summary}" "$extra"
      return 0
      ;;
    audit) : ;;
  esac

  if ! live_pr=$(gh pr view "$pr" --repo "$REPO" \
    --json state,isDraft,mergeable,headRefOid,statusCheckRollup 2>/dev/null); then
    record_outcome "$pr" "$sha" "deferred"
    echo "WARNING: could not re-read live state for PR #${pr} after the review; retrying next run." >&2
    return 0
  fi

  live_state=$(printf '%s' "$live_pr" | jq -r '.state')
  live_draft=$(printf '%s' "$live_pr" | jq -r '.isDraft')
  live_mergeable=$(printf '%s' "$live_pr" | jq -r '.mergeable')
  live_sha=$(printf '%s' "$live_pr" | jq -r '.headRefOid')
  failed_checks=$(printf '%s' "$live_pr" | jq '[.statusCheckRollup[]? | select(.conclusion == "FAILURE" or .conclusion == "ERROR" or .conclusion == "TIMED_OUT" or .conclusion == "CANCELLED" or .conclusion == "ACTION_REQUIRED" or .conclusion == "STARTUP_FAILURE")] | length')
  pending_checks=$(pending_check_count "$live_pr")

  if [ "$live_state" != "OPEN" ]; then
    record_outcome "$pr" "$sha" "skipped"
    echo "Skipped PR #${pr}: state=${live_state}."
    return 0
  fi
  if [ "$live_sha" != "$sha" ]; then
    record_outcome "$pr" "$sha" "skipped"
    echo "Skipped PR #${pr}: head moved to ${live_sha:0:7} after review."
    return 0
  fi
  if [ "$live_draft" = "true" ] || [ "$live_mergeable" = "UNKNOWN" ] || [ "$pending_checks" -ne 0 ]; then
    record_outcome "$pr" "$sha" "deferred"
    echo "Deferred PR #${pr}: draft=${live_draft} mergeable=${live_mergeable} pending_checks=${pending_checks}; re-checking next run."
    return 0
  fi
  if [ "$live_mergeable" != "MERGEABLE" ] || [ "$failed_checks" -ne 0 ]; then
    hold_pr "$pr" "$sha" "$short_sha" "hold-checks" "deterministic gate" \
      "Held for manual merge" \
      "Live state is not mergeable: mergeable=${live_mergeable}, failing checks=${failed_checks}." "$extra"
    return 0
  fi

  if ! lockfile_err=$(check_lockfile_integrity "$pr" 2>&1); then
    hold_pr "$pr" "$sha" "$short_sha" "hold-lockfile" "deterministic lockfile guard" \
      "Held for manual merge" "$lockfile_err" "$extra"
    return 0
  fi

  rm -f "$audit_file"
  if grep -q "key: head_sha" "$AUDIT_RECIPE"; then
    audit_params=(--params head_sha="$sha")
  fi

  audit_ran=0
  audit_approved="false"
  audit_reason=""
  if NO_COLOR=1 timeout 5m goose run \
    --no-profile \
    --with-builtin "developer" \
    --recipe "$AUDIT_RECIPE" \
    --params pr_number="$pr" \
    "${audit_params[@]}" \
    --max-turns 8 \
    --max-tool-repetitions 3 >"$audit_log" 2>&1 9>&-; then
    if [ -s "$audit_file" ] && jq -e . "$audit_file" >/dev/null 2>&1; then
      audit_ran=1
      audit_approved=$(jq -r '.approved // false' "$audit_file")
      audit_reason=$(jq -r '.reason // ""' "$audit_file")
    fi
  fi

  if [ "$audit_ran" -eq 0 ]; then
    record_outcome "$pr" "$sha" "error"
    echo "ERROR: audit run failed for PR #${pr}; retrying next run. Inspect ${audit_log}" >&2
    post_decision_comment "$pr" "$short_sha" "audit-failed" "audit-merge / glm-5.3-flash" \
      "Audit run failed" "The adversarial audit run produced no verdict, so the PR was not merged. The automation will retry." "$extra"
    notify_once "$pr" "$sha" "audit-failed" "Renovate PR #${pr}: audit run failed" "See ${audit_log}"
    return 0
  fi

  case "$(merge_stage "$audit_approved" "$risk" "$ui_check" "$ui_unused")" in
    merge)
      echo "Auto-merging PR #${pr} (review, deterministic gate, and audit passed; tier ${risk})."
      post_decision_comment "$pr" "$short_sha" "merge" "audit-merge / glm-5.3-flash" \
        "Approved for auto-merge" "$audit_reason" "$extra"
      if gh pr merge "$pr" --repo "$REPO" --squash --delete-branch --match-head-commit "$sha" ||
        gh pr merge "$pr" --repo "$REPO" --auto --squash --delete-branch --match-head-commit "$sha"; then
        clear_held "$pr"
        merged_state=$(gh pr view "$pr" --repo "$REPO" --json state -q '.state' 2>/dev/null || echo "UNKNOWN")
        if [ "$merged_state" = "MERGED" ]; then
          record_outcome "$pr" "$sha" "merged"
          git fetch origin main --quiet && git checkout --detach origin/main --quiet
          notify_once "$pr" "$sha" "merged" "Auto-merged Renovate PR #${pr}" "$summary"
        else
          # The immediate merge failed and --auto queued the merge instead.
          record_outcome "$pr" "$sha" "error"
          echo "Merge for PR #${pr} is queued (state=${merged_state}); re-checking next run." >&2
          notify_once "$pr" "$sha" "merge-queued" "Merge queued for Renovate PR #${pr}" "GitHub reports state=${merged_state}; the next run re-checks."
        fi
      else
        record_outcome "$pr" "$sha" "error"
        echo "WARNING: gh pr merge failed for PR #${pr}; retrying next run." >&2
        notify_once "$pr" "$sha" "merge-failed" "Merge failed for Renovate PR #${pr}" "gh pr merge returned an error; see the journal."
      fi
      ;;
    hold-ui)
      hold_pr "$pr" "$sha" "$short_sha" "hold-ui" "audit-merge / glm-5.3-flash" \
        "Held for manual UI check" \
        "Audit approved, but the reviewer set a manual UI check and did not prove the changed UI code path is unused. Smoke-test the affected view before merging." "$extra"
      ;;
    hold-policy)
      hold_pr "$pr" "$sha" "$short_sha" "hold-policy" "audit-merge / glm-5.3-flash" \
        "Approved, held for manual merge" \
        "Audit approved, but risk tier \`${risk}\` is outside the auto-merge policy (\`AUTO_MERGE_LEVELS=${AUTO_MERGE_LEVELS}\`). Merge manually, or widen the policy to include it." "$extra"
      ;;
    hold-audit)
      hold_pr "$pr" "$sha" "$short_sha" "hold-audit" "audit-merge / glm-5.3-flash" \
        "Held for manual merge" "${audit_reason:-Audit did not approve}" "$extra"
      ;;
  esac
}

# --- Pre-flight: GitHub reachability ----------------------------------------
# Prints: reachable | unreachable | unauthorized | no-credentials
#
# `gh auth token` only reads the keyring, so it answers the credential question
# with no network at all. `gh api -i user` then answers the reachability question,
# and `-i` matters: it puts the status line in the output, so a transport failure
# (no status line at all) is distinguishable from a rejected token (401).
github_state() {
  local attempt=1
  local reply
  local status
  if ! gh auth token >/dev/null 2>&1; then
    printf 'no-credentials\n'
    return 0
  fi
  while [ "$attempt" -le "$NETWORK_ATTEMPTS" ]; do
    reply=$(timeout "$NETWORK_TIMEOUT" gh api -i user 2>&1) || true
    status=$(printf '%s\n' "$reply" | awk '/^HTTP\// { code = $2 } END { print code }')
    case "$status" in
      '')
        # No HTTP answer: DNS, the tunnel, or the proxy. Not a credential problem,
        # and worth retrying because a flap is measured in seconds.
        ;;
      2*)
        printf 'reachable\n'
        return 0
        ;;
      401)
        printf 'unauthorized\n'
        return 0
        ;;
      *)
        # 403 is usually a rate limit and 5xx is GitHub. Neither says anything
        # about the token, and neither is worth a retry three seconds later: a
        # rate limit clears in minutes and a 5xx outlives the retry window. The
        # tick is skipped and the next one, five minutes away, asks again.
        printf 'unreachable\n'
        return 0
        ;;
    esac
    attempt=$((attempt + 1))
    if [ "$attempt" -le "$NETWORK_ATTEMPTS" ]; then
      sleep "$NETWORK_RETRY_DELAY"
    fi
  done
  printf 'unreachable\n'
}

# Consecutive-run counter in a file. Prints the new count.
bump_streak() {
  local file="$1"
  local count=0
  if [ -f "$file" ]; then
    count=$(cat "$file" 2>/dev/null || printf '0')
  fi
  case "$count" in
    '' | *[!0-9]*) count=0 ;;
  esac
  count=$((count + 1))
  printf '%s\n' "$count" >"$file"
  printf '%s\n' "$count"
}

# Returns 0 to proceed, 1 when the credentials are unusable, 2 to skip this run
# because GitHub cannot be reached. A skip is not a failure: nothing is wrong with
# the pull requests, the token, or the state, and systemd should not report one.
preflight_auth() {
  local state
  local streak
  local reason
  local resumed
  rm -f "$LEGACY_AUTH_ALERT_FILE"
  state=$(github_state)
  case "$state" in
    reachable)
      rm -f "$AUTH_FAILURE_FILE" "$NETWORK_FAILURE_FILE"
      # One notice even when both streaks earned their own alert: to the reader
      # they are one fact, that the loop is running again.
      resumed=""
      if [ -f "$AUTH_NOTIFIED_FILE" ]; then
        resumed="GitHub accepted the stored token"
        rm -f "$AUTH_NOTIFIED_FILE"
      fi
      if [ -f "$NETWORK_NOTIFIED_FILE" ]; then
        if [ -n "$resumed" ]; then
          resumed="$resumed and can be reached again"
        else
          resumed="GitHub is reachable again"
        fi
        rm -f "$NETWORK_NOTIFIED_FILE"
      fi
      if [ -n "$resumed" ]; then
        notify_run "Renovate review automation is running again" \
          "${resumed}; the review loop resumed."
      fi
      return 0
      ;;
    unreachable)
      streak=$(bump_streak "$NETWORK_FAILURE_FILE")
      rm -f "$AUTH_FAILURE_FILE"
      if [ "$streak" -ge "$UNREACHABLE_NOTIFY_AFTER" ] && [ ! -f "$NETWORK_NOTIFIED_FILE" ]; then
        notify_run "Renovate review automation cannot reach GitHub" \
          "Skipped ${streak} consecutive runs: the network or VPN is down. The token is not the problem."
        touch "$NETWORK_NOTIFIED_FILE"
      else
        printf 'GitHub is unreachable; skipping this run (%s consecutive).\n' "$streak" >&2
      fi
      return 2
      ;;
    *)
      streak=$(bump_streak "$AUTH_FAILURE_FILE")
      rm -f "$NETWORK_FAILURE_FILE"
      if [ "$state" = "no-credentials" ]; then
        reason="gh has no token: the keyring is locked or the account is logged out"
      else
        reason="GitHub rejected the stored token"
      fi
      printf 'ERROR: %s.\n' "$reason" >&2
      if [ "$streak" -ge "$AUTH_NOTIFY_AFTER" ] && [ ! -f "$AUTH_NOTIFIED_FILE" ]; then
        notify_run "Renovate review automation is not running" \
          "${reason}; ${streak} consecutive runs skipped. Run: gh auth login"
        touch "$AUTH_NOTIFIED_FILE"
      fi
      return 1
      ;;
  esac
}

# --- Main -------------------------------------------------------------------
# Always leave the bot worktree on a clean detached HEAD.
cleanup() {
  if [ -e "$WORKDIR/.git" ]; then
    git -C "$WORKDIR" checkout --detach origin/main >/dev/null 2>&1 || true
  fi
}

main() {
  local arg
  local PRS
  local ENTRY
  local PR
  local SHA
  local preflight_status

  for arg in "$@"; do
    case "$arg" in
      --self-test) SELF_TEST=1 ;;
      --retry-held) RETRY_HELD=1 ;;
      *)
        echo "Unknown argument: $arg" >&2
        return 2
        ;;
    esac
  done

  if [ "$SELF_TEST" -eq 1 ]; then
    run_self_test
    return 0
  fi

  mkdir -p "$STATE_DIR"
  touch "$STATE_FILE" "$NOTIFIED_FILE"

  # Prune review and audit logs older than 60 days.
  find "$STATE_DIR" -maxdepth 1 -type f \( -name 'pr-*.log' -o -name 'audit-*.log' \) -mtime +60 -delete 2>/dev/null || true

  # Prevent overlapping runs.
  exec 9>"$LOCK_FILE"
  if ! flock -n 9; then
    echo "Lock busy or wedged ($LOCK_FILE); skipping run." >&2
    return 0
  fi

  trap cleanup EXIT

  # Verify GitHub is reachable and the token is accepted before touching anything.
  # A network failure skips the tick with no comment, no label, and no alert; only
  # a rejected token is an error.
  preflight_status=0
  preflight_auth || preflight_status=$?
  case "$preflight_status" in
    0) ;;
    2) return 0 ;;
    *) return 1 ;;
  esac
  prune_state_daily

  PRS=$(gh pr list --repo "$REPO" --author "app/renovate" --state open \
    --json number,headRefOid -q '.[] | "\(.number):\(.headRefOid)"')

  if [ -z "$PRS" ]; then
    echo "No open Renovate pull requests."
    return 0
  fi

  cd "$WORKDIR"

  while IFS= read -r ENTRY; do
    if [ -z "$ENTRY" ]; then
      continue
    fi
    PR="${ENTRY%%:*}"
    SHA="${ENTRY##*:}"
    if is_settled "$PR" "$SHA"; then
      continue
    fi
    process_pr "$PR" "$SHA"
  done <<<"$PRS"
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  main "$@"
fi
