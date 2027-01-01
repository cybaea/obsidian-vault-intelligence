# Renovate review pipeline

The `renovate-review` systemd user timer runs `scripts/review-renovate-prs.sh` every
five minutes. The script reviews open Renovate pull requests in two phases, records the
outcome of each commit, and reports every outcome back on the pull request.

## Phases

0. The pre-flight gate first asks two separate questions: whether `gh` holds a token
   (a keyring read, no network) and whether GitHub answers (`gh api -i user`, where the
   status line distinguishes 401 from no answer at all). It then makes one `gh pr view`
   call. A PR that is closed, moved, a draft, still waiting for GitHub to compute
   mergeability, or still waiting on CI is deferred for the cost of that call and nothing
   more.
1. `review-pr.yaml` (`deepseek-v4.1-flash`) rebases the PR locally, runs `npm ci`, build,
   test, lint and docs, reloads the plugin in the `Allan-Dev` vault, posts a review
   comment once per commit, and writes `/tmp/goose-verdict-<pr>.json`.
2. `audit-merge.yaml` (`glm-5.3-flash`) tries to disprove the review: it compares the
   diff, the CI checks, and the most recent `## PR #` comment, then writes
   `/tmp/goose-audit-<pr>.json`.

The second phase runs for every PR that the review considers safe, not only for the ones
eligible for auto-merge, so a manual merge also gets a second opinion.

## Risk tiers

The reviewer picks the first matching rule in `review-pr.yaml`.

| Tier | Meaning | Auto-merge by default |
|---|---|---|
| `low` | patch/minor, no runtime `dependencies` change | yes |
| `low-deps` | patch/minor, includes a runtime `dependencies` change judged harmless | no |
| `medium` | major bump, or a runtime change that reaches code in `src/` | no |
| `high` | failed check, Obsidian error, broken API usage | no |

`low-deps` exists so that honest, low-impact runtime refreshes are not inflated to
`medium`: they are reviewed, audited, and reported like any other PR, and they merge
themselves once the tier is enabled. Breadth alone (many dev-only transitive updates) is
still `low`.

Before spending a review the script re-reads the PR state, so a pull request merged by
hand, closed by Renovate, or force-pushed between listing and now is skipped instead of
reviewed. The same call decides whether the checks have finished: a PR with queued,
running, or not-yet-registered checks is deferred, not reviewed, because a review cannot
change the outcome while CI is unsettled. Deferring costs one API call; a merge that
`gh pr merge --auto` only queues is recorded as retryable rather than as merged, so the
next run re-checks it.

Deferral is a state of its own, not an error. GitHub PR #865 showed why that matters:
its checks stayed queued during an Actions backlog, every run recorded the wait as
`error`, and `error` is retried, so the pipeline bought a full review and posted a
fresh review comment every five minutes for one unchanged commit. A deferred PR now
gets one idempotent "waiting for CI" comment, and the review runs when the checks
report.

The script merges only when the review says `safe_to_merge`, the head commit has not
moved, the live PR is mergeable with green checks, the lock file keeps its
`resolved`/`integrity` metadata, the audit approves, the tier is listed in
`AUTO_MERGE_LEVELS`, and either no UI check is required or the reviewer proved the
changed UI code path is unused.

## Reporting

Every outcome other than a merge posts one idempotent decision comment on the pull
request and labels it `goose:held`. The comment carries an HTML marker
(`<!-- goose-decision:<kind>:<sha> -->`) so repeated runs never duplicate it, states the
risk tier and the UI requirement, and for a hold includes the manual merge command.
A merge clears the label.

A deferral posts one **waiting notice** instead: a status about the pull request, marked
`<!-- goose-decision:waiting -->` with no commit in the key. It is posted only after the
pull request has been deferred on `WAITING_NOTICE_AFTER` consecutive ticks (default three,
fifteen minutes), so a normal CI run that finishes inside that window produces no comment
at all, and it is refreshed in place afterwards. Two earlier versions of this were wrong in
ways GitHub PR #867 and #865 exposed: keying it by commit posted a new notice on every
Renovate rebase during the wait (#867 collected two in three minutes, the first naming a
commit that no longer existed), and posting it on the first deferral reported routine CI as
if something had gone wrong.

Comment reads fail closed. If the comment list cannot be read, the script treats the marker
as `unknown` and posts nothing, rather than reading "unreadable" as "absent". The first
version did the latter, which meant a partial outage — reads broken, writes working —
posted one duplicate per tick for as long as it lasted.

The review comment is idempotent by commit as well: `review-pr.yaml` appends
`<!-- goose-review:<sha> -->` as its last line and greps the PR for that marker before
posting, so a re-run reports the existing review instead of adding a second one for the
same commit.

## State

`~/.local/state/goose-renovate/` holds:

- `reviewed.txt`: `pr:sha:outcome`, where the outcome is `merged`, `held`, `skipped`,
  `deferred`, or `error`. `error` is retried on the next run; `deferred` is re-checked
  on the next run through the pre-flight gate, which costs one API call and no review.
  Two-field `pr:sha` entries from older
  versions are treated as settled. Once a day the script drops entries for pull requests
  that are no longer open, so the file tracks the live queue rather than everything ever
  reviewed; a dropped entry costs at most one re-review.
- `notified.txt`: `pr:sha:kind`, so desktop notifications are sent once per outcome.
- `pruned`: the date of the last state prune, so the extra listing call runs once a day.
- `auth-failures` and `network-failures`: consecutive-run counters for the pre-flight.
  `auth-failures` counts runs where the token was missing or rejected; the third in a row
  sends one desktop notification, and a run that gets through sends a recovery notice and
  clears the counter. `network-failures` counts runs that could not reach GitHub at all;
  those are silent for five of them, because the timer retries in five minutes, and the
  sixth (thirty minutes) sends one notice that names the network rather than the token.
  The matching `*-notified` markers keep each notice to one per streak.
- `pr-*.log` and `audit-*.log`: goose transcripts, pruned after 60 days.

`--retry-held` re-evaluates PRs recorded as `held`, which is useful after widening the
policy or changing a recipe.

## Operating it

Enable `low-deps` auto-merge without touching the script:

```bash
systemctl --user edit renovate-review.service
# [Service]
# Environment=AUTO_MERGE_LEVELS=low,low-deps
```

Both `low,low-deps` and `"low low-deps"` are accepted; prefer the comma form because a
space needs quoting in a systemd `Environment=` line.

Verify the policy without running a review:

```bash
npm run test:automation
```

The systemd unit runs the deployed copy. After changing the script in the repository,
refresh it:

```bash
install -m 0755 scripts/review-renovate-prs.sh ~/.local/bin/review-renovate-prs.sh
```

## Tests

`tests/automation/review-renovate-prs.test.sh` covers the reporting and state helpers.
`tests/automation/review-renovate-prs.pipeline.test.sh` rehearses the whole ladder with
stubbed `goose`, `gh`, and `git`, including the 805 and 806 cases and the deferral that
PR #865 exposed. Both run as part of `npm test`.

## When GitHub cannot be reached

2027-01-01: two Mullvad reconnects of about a minute each made `gh auth status` exit
non-zero, and that check reports a transport error as "the token in keyring is invalid".
The automation announced "Renovate Automation Paused", exited 1, and did so twice in ten
minutes while the token was fine; `rclone` and `syncthing` logged the same DNS failure in
those seconds, and GitHub's status API recorded no incident. The lesson is that
`gh auth status` answers two questions with one verdict, and one of them needs no network:

- `gh auth token` reads the keyring. It fails only when the keyring is locked or the
  account is logged out, and it works with the tunnel down.
- `gh api -i user` asks GitHub. `-i` prints the status line, so a 401 is a rejected token
  and no status line at all is a network failure. Only the missing-status case is retried,
  three times about three seconds apart, because a DNS or tunnel flap is measured in
  seconds; a 403 or 5xx answer skips the tick instead, since a rate limit clears in minutes
  and retrying it would deepen it. Each attempt is bounded by `timeout` (ten seconds), so a
  connection that is dropped rather than refused cannot outlast the five-minute timer.

`preflight_auth` returns 0 to proceed, 1 when the credentials are unusable, and 2 to skip
the tick. A skip exits zero and says nothing on the pull request, because nothing is wrong
with the pull request.
