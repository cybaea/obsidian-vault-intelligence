# Automated release workflow

This project uses a "Zero Memory" release workflow, automating version bumps, changelog generation (future), tagging, and GitHub Release creation.

## Overview

The process involves two key parts:

1.  **Local Preparation**: You run one command to prep, test, and push the release branch.
2.  **GitHub Automation**: Merging the PR triggers an auto-tagger, which recursively triggers the release build.

## Step-by-step guide

### 1. Preparation (local)

When you are ready to prepare a release (e.g., merging features into `main`), run:

```bash
npm run release:prep <patch|minor|major>
```

*Defaults to `patch` if no argument is provided._

**What this script does:**

1.  **Safety Checks**: Ensures your working directory is clean.
2.  **Sync**: Pulls the latest `main`.
3.  **Version Bump**:
    -   Runs `npm run lint` and `npm run build` (via `preversion`).
    -   Updates `package.json`, `manifest.json`, and `versions.json` (via `version` scripts).
    -   **Updates `CHANGELOG.md`**: Moves the `[Unreleased]` section to `[x.y.z]` and creates a new empty `[Unreleased]` section.
    -   **Does NOT** create a git tag locally (uses `--no-git-tag-version`).
4.  **Branch Creation**: Creates a branch named `release/x.y.z`.
5.  **Commit & Push**: Commits the version bump and pushes to GitHub.

### 2. Review and merge (GitHub)

The script provides a link to open a Pull Request.

1.  Open the PR.
2.  Review the changes (ensure version numbers is correct in all files, and `CHANGELOG.md` is updated).
3.  **Merge** the PR into `main`.

### 3. Automation (CI/CD)

Once merged:

1.  **Auto-Tag Workflow** (`auto-tag.yml`) wakes up.
    -   It detects the version change in `package.json`.
    -   It creates and pushes a git tag (e.g., `2.0.2`).
    -   **Crucial**: It uses a **PAT (Personal Access Token)**, not the default `GITHUB_TOKEN`.
2.  **Release Workflow** (`release.yml`) wakes up.
    -   Triggered by the new tag pushed by the PAT, or by a `workflow_dispatch` that names an existing tag.
    -   Builds the plugin, attests it, checks the publish preconditions, and publishes the release.
    -   Publishing is one `gh release create` with four assets: `main.js`, `manifest.json`, `styles.css`, and `vault-intelligence.intoto.jsonl`.

#### The four jobs

`release.yml` splits the release into four jobs, so no single job holds more capability than its task needs: the job that runs `npm ci` cannot write to the repository, and the job that writes cannot mint an attestation.

| Job | Permissions | What it does | What it deliberately cannot do |
| --- | --- | --- | --- |
| `build` | `contents: read` | Checks out the repository, runs `npm ci` and `npm run build`, and uploads the three release files as the `release-assets` artifact | Write to the repository, or mint an attestation |
| `attest` | `contents: read`, `id-token: write`, `attestations: write` | Downloads the assets, attests them, renames the bundle, and uploads it as `provenance-bundle` | Write to the repository |
| `guard` | `contents: write` | Checks out `scripts/` only, runs `scripts/publish-guard.sh`, and publishes the resolved tag as the `tag` output | Publish, mint an attestation, or change any release |
| `publish` | `contents: write` | Downloads both artifacts, re-asserts that the four files are present, and publishes with one `gh release create` | Branch, retry, or mint an attestation |

`attest` runs once `build` finishes, `guard` waits for `attest`, and `publish` waits for `guard`. The guard waits rather than running in parallel because it verifies that all four assets are present, and the provenance bundle is one of them. If the attestation fails, no release object is ever created.

The `guard` job's write scope is for visibility, not for action. GitHub returns draft releases in the releases listing only to a token with push access, and a leftover draft from a failed upload is the case the guard detects and hands a recovery command for. The script issues `GET` requests only, which `tests/workflows/release-workflow-contract.test.ts` asserts, so the scope cannot quietly turn into a capability: the guard mints no attestation and runs no build tooling.

The guard refuses to publish when:

-   the tag is not a semver version, which also keeps a tag starting with `-` away from `gh`'s flag parser;
-   the tag does not point at the commit this run built, which is what makes a manual dispatch safe;
-   `manifest.json` disagrees with the tag;
-   any of the four assets is missing;
-   a release for the tag already exists, whether draft, published, or published and immutable.

One identity detail matters when re-running an old release: the job's checkout resolves to the run's ref, so re-running an old tag's release run executes that tag's `publish-guard.sh`, not the one on `main`. That is the correct behaviour — the guard a release was cut with is the one that should judge it — but it surprises anyone who expects `main`.

#### Build provenance

The `attest` job records a build provenance statement for `main.js`, `manifest.json`, and `styles.css`, and the bundle is published as `vault-intelligence.intoto.jsonl`.

The statement proves that this repository, this workflow run, and these file digests belong together. It does not record the npm inputs that `npm ci` resolved in `build`: the statement binds to the workflow run (same `GITHUB_SHA`, `GITHUB_REF`, and run id), not to the individual job. That is the deliberate price of keeping `npm` out of the job that holds `id-token: write`.

The bundle name matters twice over: `.intoto.jsonl` is the suffix OpenSSF Scorecard's provenance probe matches, and the file is what `gh attestation verify --bundle` consumes.

To verify a published release locally:

```bash
gh release download 9.10.3 --pattern main.js --pattern manifest.json \
  --pattern styles.css --pattern vault-intelligence.intoto.jsonl
gh attestation verify main.js --bundle vault-intelligence.intoto.jsonl \
  --repo cybaea/obsidian-vault-intelligence \
  --signer-workflow cybaea/obsidian-vault-intelligence/.github/workflows/release.yml
```

Repeat for `manifest.json` and `styles.css`. Immutability, not the bundle, is what keeps the Scorecard `Signed-Releases` score at 10. The bundle still ships because it is the portable provenance record: it survives the immutability setting being turned off, and it supports offline verification.

The score is an average over the last five releases, so a release that carries provenance moves it by two points at a time: `2`, `4`, `6`, `8`, `10`. A reading of `2` right after a release is correct, not a regression.

#### Immutable releases

Immutable releases are enabled on this repository, so every release cut from now on is frozen when it is published:

-   Assets and the git tag are locked.
-   The title, the release notes, and the latest flag stay editable.
-   The protection is not retroactive: releases published before enablement stay mutable.
-   Deleting the release frees its tag for deletion, but the tag name can never be reused.
-   Turning the setting off does not unlock releases that were already published.

GitHub also issues a release attestation for an immutable release, which `gh release verify` and `gh release verify-asset` check. Because `gh release create` uploads every asset before it publishes, the protections apply to the complete set.

## Troubleshooting

### "Working directory is not clean"

The script will abort if you have uncommitted changes. Please commit or stash them before running the release prep.

### The release action didn't run

If the tag was created but the Release Action didn't start:

-   Check `auto-tag.yml` logs. Did it use the default `GITHUB_TOKEN`? Pushes by the default token do **not** trigger downstream workflows.
-   Ensure the `PAT` secret is correctly configured in the repo settings.

### "Tag already exists"

If you merge a PR that doesn't bump the version (or if you re-run the job), the `auto-tag` workflow detects the existing tag and exits gracefully without error.

### A draft release for the tag already exists

This is rare. `gh release create` creates a draft, uploads the assets, then publishes, and it deletes the draft it created when an upload or the publish call fails. A draft therefore remains only when that cleanup also failed, when older tooling used a different sequence, or when someone created one by hand. The guard finds it in the releases listing and names it, instead of letting the publish step fail with a raw API error:

```bash
gh release delete <tag> --yes
```

Then re-run the release. A draft is unpublished and therefore mutable, so deleting it loses nothing.

### The tag already has a published release

Releases are never overwritten, so the guard stops before `gh release create` touches anything. Cut a new patch version through `npm run release:prep`.

### A published release is immutable

An immutable release cannot be replaced: its tag and assets are locked, and the tag name can never be reused. Delete the release, delete its tag, and cut a new patch version:

```bash
gh release delete <tag> --yes
git push origin --delete <tag>
npm run release:prep patch
```

### A manual dispatch fails at the tag/commit check

A dispatch builds the dispatch ref but publishes `inputs.tag`, so the guard requires the named tag to point at the commit this run built. Dispatch from the tag itself, or cut a new version. The annotation names both commits.

### Community store trust scanner (status as of October 2026)

Obsidian's automated trust scanner previously reported vulnerable npm dependencies. The plugin reviewers confirmed in October 2026 that the deployed scanner update resolves those transitive-dependency findings, and a fresh scan no longer reports them.

The current scanner warnings are spurious `globalThis` reports tied to `src/workers/shims.ts` ("Avoid using 'globalThis'. Use 'window' or 'activeWindow' for popout window compatibility."). That file polyfills `window` inside Web Worker scopes, where `window` does not exist, so the repo lint config already disables `obsidianmd/no-global-this` for `src/workers/**` with the rationale that workers need `globalThis`. Reference threads: ([1](https://github.com/obsidianmd/eslint-plugin/issues/150), [2](https://discord.com/channels/686053708261228577/1515318265415733348/1515487925293551676)). No code change is planned; these warnings are intentionally kept out of user-facing documents.
