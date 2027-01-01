# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

New features are added in the "[Unreleased]" section.

Security fixes should be added to a `### Security` section and include the CVE assignment or similar, where available.

## [Unreleased]

### User features

### Developer features

-   Review automation: a network failure is no longer reported as an expired credential. The pre-flight used to ask `gh auth status`, which validates the token with an API call and reports a transport error as "the token in keyring is invalid", so on 2027-01-01 two Mullvad reconnects of about a minute each made the automation announce "Renovate Automation Paused" twice in ten minutes while the token was fine — and `rclone` and `syncthing` logged the same DNS failures in those exact seconds, with no incident on GitHub's status page. The check is now two probes: `gh auth token` reads the keyring and needs no network, and `gh api -i user` asks GitHub, where `-i` makes a 401 distinguishable from no answer at all, retried three times about three seconds apart so a DNS or tunnel flap does not even cost a tick. Only a missing status line is retried: a 403 or 5xx answer skips the tick, because a rate limit clears in minutes rather than seconds and a retry would deepen it, and each attempt is bounded by `timeout` (ten seconds) so a connection that is dropped rather than refused cannot outlast the timer. A run that cannot reach GitHub skips quietly with a zero exit and touches no pull request; only a missing or rejected token fails the run. Desktop alerts are per streak rather than per tick: one after the third consecutive rejection, one after the sixth consecutive unreachable run (half an hour), and one recovery notice when the loop resumes, with urgency left at the default so a blip that corrects itself does not read as an emergency. A run that recovers from both streaks at once sends one notice rather than two, and the `auth-alerted` marker the previous version wrote is removed on sight. The old message is gone: `Renovate Automation Paused` no longer exists, because nothing was paused.

-   Mermaid lint quarantine: `renovate.json` now holds `@mermaid-lint/cli` and `@mermaid-lint/core` back for seven days (`minimumReleaseAge`) and requires dashboard approval for every bump (`dependencyDashboardApproval`), so a freshly published tarball is never installed unseen and no new version arrives as a merge. The package was first published on 2026-06-16, has a single maintainer, and shipped 26 versions in the 19 days to 2026-12-31; the config-based mitigations listed under Security in 9.10.4 are properties of the version that was tested, not of the next one, so a week of soak and a deliberate decision are the only cheap checks left. It is a quarantine, not a freeze: nothing sets `enabled: false`, and the soak runs in parallel with the bump that Renovate would otherwise have opened straight away. `tests/dependencies/renovate-config.test.ts` fails when either half of the rule is dropped, when only the CLI is matched, or when the rule is turned into a freeze.
-   PR review automation: a semver-zero bump is now counted as major. The rubric in `.goose/recipes/review-pr.yaml` puts `"medium"` at "a major version bump, including any bump of a semver-zero package where the minor component changes (`0.89.0` → `0.90.0`)", because below `1.0.0` the minor component is where breaking changes land. Two `@mermaid-lint/cli` bumps in PRs #865 and #867 were classified `"low"` by the old wording and only the post-merge audit caught them, which is one line of defence too few; the recipe now says so in as many words, and `tests/automation/review-renovate-prs.test.sh` asserts the rule, the example, and the tier sentence that carries it.
-   Lint workflow: `lint.yml` now runs `npm audit signatures` after `npm run lint`, so a tarball in the tree that lost its registry signature, or a package that publishes a provenance attestation but arrived without one, fails CI. The offline half of the same gate is `tests/dependencies/lockfile-integrity.test.ts`, which pins the tarball hosts, the integrity hashes, and the three packages allowed to run an install script; the new step covers what only the registry can answer. A provenance regression on a `@mermaid-lint/cli` release now fails on the pull request that brings it rather than being noticed on a later bump.

## [9.10.4] - 2026-12-29

### User features

-   Researcher, Gemini: a connection that drops before the first token is now retried, up to four attempts over roughly 7 to 14 seconds, and **Stop** cancels the pending attempt. A failure reports Google's own status and message, so an invalid key or an exhausted quota reads as such rather than as a bare `Failed to fetch`. Rate limits are not retried, and a drop after the answer has started still ends the turn. The Ollama and OpenAI-compatible connections cancel on **Stop** but do not retry a dropped connection.

### Security

-   Mermaid diagrams: mermaid-lint can no longer be made to execute JavaScript from a pull request. A committed `.mermaidlintrc.json` outranks the JavaScript configs mermaid-lint would otherwise import, the CLI is pinned to an exact version, and `.mermaidlintcache` is gitignored so a forged cache cannot silence the linter. `tests/dependencies/mermaid-lint-config.test.ts` fails on a JavaScript config, an extensionless `.mermaidlintrc`, a `mermaidLint` key or an inexact pin, and the PR review workflow screens a diff for the same four. Nothing changes for users.
-   Gate toolchain: `.gate-config.json` now names the only config files `npm run lint` may load, and `scripts/lint-security.mjs` runs first and fails on any other, and on a `stylelint`, `secretlint` or `mermaidLint` key in any `package.json`, because each loads code during lint that a pull request can add without touching a file a reviewer reads. `tests/dependencies/gate-config.test.ts` freezes the four data configs whole, and `tests/dependencies/lockfile-integrity.test.ts` pins the install side: three packages may run an install script, every tarball must come from `registry.npmjs.org` with an integrity hash, and `.npmrc` may carry only its two reviewed settings. `npm run lint` can therefore fail where it previously passed: on a config file it used to accept, and on a finding its own scanner printed as `[ERROR]` and then exited 0 on, so the security scan had never once failed the gate. Nothing changes for users.

### Developer features

-   Lint gate: `npm run lint` now runs ESLint with `--max-warnings 0` through a `lint:js` script, so a warning fails locally and in CI. The old `npm run lint -- --max-warnings 0` never reached ESLint: npm appends extra arguments to the last command of a chained script, so the flag only reached `markdownlint-cli2`, which read it as a glob that matched nothing.
-   Workflows: every job declares an explicit `timeout-minutes` rather than inheriting GitHub's 360-minute default, and `tests/workflows/workflow-hygiene.test.ts` fails when a job omits one.
-   Mermaid diagrams: the lint step now fails on semantic warnings, so a diagram that parses but misleads fails `npm run lint`; `.mermaidlintrc.json` sets `"strict": true`, three diagrams use `flowchart` rather than `graph`, and the duplicated `Note A` edge in the shadow-graph explanation is gone. `--quiet` now silences only per-file progress.
-   Mermaid lint guard: `tests/dependencies/mermaid-lint-behavior.test.ts` runs the installed CLI in throwaway directories and fails if a JavaScript config added behind `.mermaidlintrc.json` ever executes, with a positive control that proves the harness can see execution at all; a canary over the shipped `searchPlaces` array fails, naming the entry, on any insertion, removal, reorder or extension change, including a non-JavaScript name such as `.mermaidlintrc.yaml`. Both mermaid suites skip, naming the missing path, when `npm ci` has not run, and every failure names the installed version.

## [9.10.3] - 2026-12-27

### User features

### Developer features

-   Release pipeline: `release.yml` is now four jobs — `build` (`contents: read`), `attest` (`id-token: write`, `attestations: write`), `guard` (no signing; its repository scope exists only so it can see draft releases, and it issues no writes — a test asserts that), and `publish` (`contents: write` only) — so `npm ci` and the build scripts never run with a token that can mint attestations or write to the repository, and the job that decides whether to publish issues no writes, which the same test asserts. Provenance is generated before the release exists, and the bundle is published as `vault-intelligence.intoto.jsonl`, the name OpenSSF Scorecard's provenance probe matches and the file `gh attestation verify --bundle` expects. Publishing is a single `gh release create` that refuses to run when the tag already has a release, when the tag does not point at the built commit, or when `manifest.json` disagrees with the tag. Published releases are immutable from now on: their assets and git tag are locked, and GitHub issues a release attestation that `gh release verify` and `gh release verify-asset` can check. Two Vitest suites assert workflow pinning, the `GH_REPO` requirement for checkout-less `gh` steps, and the release workflow's permission contract, and a shell suite exercises the publish guard against a stubbed `gh`. Released file names and contents are unchanged, so nothing changes for users.

## [9.10.2] - 2026-12-27

### User features

-   Settings polish: the local model quantization description now capitalizes `GPU` (previously lowercase `gpu`), per the Obsidian sentence-case initialism guidelines enforced by `eslint-plugin-obsidianmd` 0.6.0; wording and behavior are otherwise unchanged.

### Security

-   Resolve the minimatch advisories in development tooling (GHSA-cf2h-pxjq-68xw, quadratic compile time for long wildcard patterns, plus the medium GHSA-c859-jr93-m5j4 and GHSA-hqmv-qgp3-jx75; all patched upstream in 11.0.8) by raising the `overrides` entry to `^11.0.8`. The affected chains are dev-only (eslint, eslint-plugin-n, eslint-plugin-import), so nothing ships in the plugin bundle and there is no user-facing runtime exposure.
-   Close the low-severity `glob` advisory in development tooling (GHSA-qxr8-q827-836c / CVE-2026-118764: `ignore` patterns skipped the `braceExpandMax` cap, quadratic compile time for very large brace expansions; patched upstream in 14.0.6) by raising the `overrides` entry to `^14.0.6`. The pin is only hardening: no dependency chain installs `glob`, so nothing ships in the plugin bundle and there is no runtime exposure. _The pin has since been retired as unused; see the dependency-hygiene entry under Developer features._

### Developer features

-   Release provenance: `release.yml` now attaches the `actions/attest-build-provenance` bundle to the draft release as `vault-intelligence.intoto.jsonl` before publishing. GitHub artifact attestations are stored in the attestations API, which OpenSSF Scorecard's `Signed-Releases` check does not read: it only credits release assets whose name ends in `.intoto.jsonl`, so the check reported zero despite attestations being generated since 9.3.2. The released files keep their existing `gh attestation verify` support, and Obsidian still requires nothing beyond `main.js`, `manifest.json`, and `styles.css`.
-   Development tooling: drop the deprecated `@secretlint/secretlint-rule-preset-recommend` devDependency, which printed a deprecation warning on every `npm ci`. secretlint 14 resolves the same rule id from the 28 recommended rules bundled in `@secretlint/core`, so `.secretlintrc.json` and the `lint:secrets` gate are unchanged and still flag secrets.
-   Dependency hygiene: retire three `overrides` entries whose target no longer appears in any dependency chain — `glob` (orphaned when `gaxios` dropped `rimraf`), `lodash-es` (orphaned when mermaid 13 dropped it), and `uuid` (orphaned when mermaid 12.3.0 dropped it) — and add `tests/dependencies/package-overrides.test.ts`, which fails when an `overrides` key names a package that nothing in `package-lock.json` requests, so a dead pin cannot accumulate Renovate bumps unnoticed. The allowlist ships empty; an allowlisted entry that becomes live again also fails the check.

## [9.10.1] - 2026-11-10

### User features

-   Mobile compatibility: the @mention parser no longer uses a regex lookbehind, which iOS versions before 16.4 cannot evaluate (the pattern is built at plugin load, so earlier releases failed on those devices); the boundary is now matched with a consumed non-capturing prefix, and the captured mentions are identical.
-   Settings polish: the embedding option labels follow sentence case (`512 (standard / CJK max)`, `1024 (high context / code max)`, and the Explorer dimension labels), per the Obsidian style guidelines, with initialisms (SSRF, DNS, IP, URL, CJK) kept capitalized for readability. Dropdown values are unchanged, so existing settings keep working.

### Security

-   Resolve the `npm audit` critical for `dompurify` (GHSA-cg2g-xh64-v4q7, GHSA-mrv2-3pqr-j5jr, and GHSA-c6gr-qvv4-5v3f; all fixed upstream in 3.4.17) with an in-range lockfile update to 3.4.17; the affected chain is dev-only (mermaid documentation tooling), so no override entry is needed. The remaining high-severity `braces` chain is dev-only with no upstream patch and stays tracked in issue #627.

-   Resolve the remaining `npm audit` findings: `@hono/node-server` (GHSA-rmxm-3fg6-px4f, moderate) via a lockfile-only update to 2.1.5, and `re2js` (GHSA-gg6h-894w-4m9c, high) via an `overrides` entry at 2.8.8, because markdownlint pins the vulnerable version exactly and the override avoids downgrading `markdownlint-cli2`. Neither chain ships in the plugin bundle; retire the override if markdownlint un-pins.

### Developer features

-   Add a Renovate `packageRules` entry grouping the stylelint stack (`/stylelint/`) under one group, so co-released lockstep majors (stylelint 18, PR #738; stylelint-config-standard 41, PR #740) form a single update PR instead of two mutually broken ones: each config major pins the matching core major as a peer dependency, so the split branches each fail CI alone.

## [9.10.0] - 2026-10-21

### User features

-   **Code-fence chunking**: The RAG chunker no longer splits inside fenced code blocks, so retrieved excerpts and embeddings keep code intact.
-   **Balanced code excerpts**: Retrieved code excerpts are now self-balanced: synthetic fence lines close fences the source note leaves open, so clipped or unterminated excerpts can no longer swallow later documents in the assembled context.
-   **Balanced tool results**: Agent tool results that carry raw vault or web text (note reads, URL reads, and Google search answers) are now self-balanced: a result whose source leaves a code fence unclosed gains a synthetic closing line, so one result can no longer swallow later turns of the conversation as code.
-   **Balanced Gardener prompts**: The Gardener now balances code fences in ontology folder descriptions and user instructions before assembling its system prompt, so an unclosed fence can no longer swallow the rest of the instructions that govern the whole batch analysis.
-   Documentation: The Research Engine explanation page now describes how notes become excerpts — fence-aware chunking, splitting of oversized code blocks, and balanced code excerpts.

### Developer features

-   Chunking: `src/utils/indexer-utils.ts` now scans fenced code spans (backtick and tilde fences, including unclosed fences, indented fence markers, and CRLF files) and `recursiveCharacterSplitter` gained an offset-returning core (`splitWithOffsets`) that keeps every chunk a byte-exact slice of the source document, preserving hydration anchors and highlight offsets.
-   Chunking: `getFenceAugmentation` and `applyFenceAugmentation` wrap excerpts with balanced synthetic fence lines, and the indexer worker now anchors hydration (`anchorHash`) to the raw file slice so fenced excerpts stay correct on devices restored from the slim sync index.
-   Regression tests: fence-aware splitting coverage, including comments inside fences, unclosed and tilde fences, nested four-backtick fences, oversized-fence line splitting, literal-slice offset invariants, carry-overlap offsets, and byte-identical splitter output for fenceless text.
-   Regression tests: the hydration anchor-hash contract test now also covers CRLF documents (frontmatter split and oversized fence joined with Windows line endings).
-   Documentation: `devs/ARCHITECTURE.md` records the fence-aware chunking contract — byte-exact chunk offsets, synthetic fence augmentation, and hydration anchors — plus the default chunk-budget constant.
-   Regression tests: fence-balancing coverage for the `read_note`, `read_url`, and `google_search` tool results and the `OntologyService` Gardener context, including full-source marker-run derivation at truncation cuts, plus a safe-path guard that the Analyst re-rank payload stays JSON-escaped.

## [9.9.1] - 2026-10-20

### User features

-   **Spotlight scores**: The Researcher's "Spotlight candidates" list now shows the relevance score as a plain number without a "%" sign, since the hybrid score is a relative composite that can legitimately exceed 1.0 rather than a bounded percentage.
-   Documentation: The Research Engine explanation page describes the "Spotlight candidates" scores and their ordering semantics.

### Developer features

-   Regression tests: lock the hybrid search ranking semantics (hybrid preference, vector trust, BM25 sigmoid calibration, minimum similarity filter) and the Researcher spotlight presentation (relative scores without a "%" unit) into the suite.

## [9.9.0] - 2026-10-20

### User features

-   **Anthropic preset** for the OpenAI-compatible connection: one-click endpoint setup plus a keychain-backed "Anthropic API key" field; Claude models appear in the model dropdowns (Anthropic offers no embeddings).
-   Documentation updates: refreshed the Getting Started, Uninstall, Solver, computing model, Gardener, settings reference, and research-engine pages to match the shipped UI and provider options.

### Developer features

-   Changelog discipline: `devs/documentation-standards.md` gains a release-communication rule (one entry, one lead sentence; caveats and walkthroughs live in the how-to guide, not the bullet).

## [9.8.0] - 2026-10-20

### User features

-   Fixed version number (9.7.5 should have been a minor release, not a patch) and clean changelog.

### Developer features

## [9.7.5] - 2026-10-19

### User features

#### Main new functionality

-   **OpenAI-compatible connections added**: connection for any server speaking the OpenAI Chat Completions protocol (Kilo Gateway, LM Studio, llama.cpp, vLLM, OpenRouter, the OpenAI API): Connections settings gain an endpoint, headers, a test button, and models in the `openai-compat/` namespace; it supports chat (SSE streaming, tool calling, structured output) and Explorer embeddings where the server offers `/embeddings` (the Kilo Gateway does not). Both connections can be active at once. See the new "Using OpenAI-compatible endpoints" guide. (PR #695)
-   **Ollama Cloud connections added**. Multiple connections can be active at once.
-   Update the README and documentation landing page to describe the OpenAI-compatible connection and Ollama Cloud support. (PR #695)

#### Enhancements and fixes

-   Add connection presets for one-click setup: Ollama (local), Ollama Cloud (`https://ollama.com`), and Kilo.ai (`https://ai-gateway.kilo.ai/api/v1`); the Ollama Cloud and Kilo presets add an API key field stored in the device keychain, delivering native Ollama Cloud support through the existing Ollama connection. The Ollama guide gains a "Using Ollama Cloud (hosted)" section. (PR #695)
-   Enable the "Refresh model list" button without a Google API key: it now works whenever any connection is configured (Google Gemini, Ollama, or an OpenAI-compatible endpoint), and its description lists all three sources. (PR #695)
-   Fix header secrets stored through the settings editors never resolving: editors wrote the storage namespace inside `vi-secret:` references while resolvers prepend it again at lookup time, silently dropping headers such as Ollama Cloud or MCP server authentication (missing-secret or 401 errors). Editors now write resolver-compatible bare references, and a load-time migration normalises the historical references; MCP servers whose configuration changed may ask for trust confirmation once more. (PR #695)
-   Fix clearing the Google and Voyage AI API key fields on Obsidian 1.14+, where the secret input emits `null` when cleared; the change handler now treats `null` as empty and clears the stored key and secret reference instead of leaving the old key active. (PR #695)
-   Fix the Ollama and OpenAI-compatible headers editors and the storage shards list not rendering on Obsidian 1.13+: the declarative renderer rebuilds each group during the pass and detaches anything a render callback appended to the group container. The inline editors now render inside their setting row and return the renderer's cleanup hook, so refreshed settings do not stack copies. (PR #695)
-   Fix Ollama embedding failures losing their HTTP status: the `/api/embed` calls now pass `throw: false` to `requestUrl`, so 4xx and 5xx responses surface as crafted provider errors carrying the status (as the OpenAI-compatible path does) instead of a generic wrapped rejection. (PR #695)

### Security

-   Resolve `npm audit` vulnerabilities for `moment` (CVE-2026-17495) with an npm override to `^2.31.0`; affected chain is dev-only and the upstream fix (2.31.0) cannot flow in because `obsidian` pins `moment@2.29.4`. The remaining `braces` finding (CVE-2026-93687) is dev-only with no patched version and is tracked in issue #627. Do not run `npm audit fix --force`.

### Developer features

-   Add `OpenAICompatProvider` implementing `IReasoningClient`, `IModelProvider`, and `IEmbeddingClient` for the OpenAI Chat Completions dialect: `requestUrl` plus desktop-node and mobile-fetch SSE streaming (abort and buffer guards), tool-call accumulation, structured output via `response_format: json_object` with a schema-in-prompt fallback, `GET /models` discovery into the `openai-compat/` namespace, and `/embeddings` with Matryoshka dimension slicing. Routing via `ProviderRegistry` and `RoutingEmbeddingService`; `ModelRegistry.fetchModels` gains an OpenAI-compatible branch (own cache slot, raw-response debug getter, safe local context-budget fallback); `main.ts` heuristics and the embedding model prefix migration learn the namespace. Settings gain `openaiCompatEndpoint`, `openaiCompatHeaders` (secret prefix `openai-compat-headers-`), and presets in `CONNECTION_PRESETS`; tests cover the provider, presets, probes, and field wiring. (PR #695)
-   Add settings helpers from the connection review: `refreshModelList` (one canonical forced `ModelRegistry.fetchModels` call with optional missing-secret tolerance, shared by the button and preset flows), a `legacyRebuild` option on `refreshVisibility` so blur-time refreshes skip the legacy rebuild-tab fallback (which can swallow a following mouse click), and a shared tolerant header-resolution helper for the probes, so a planted Authorization reference with an empty keychain probes unauthenticated and surfaces its 401 as "Unauthorized (check your API key)". (PR #695)
-   Fix intermittent CI `npm ci` failures (`ETIMEDOUT`) by setting the documented `onnxruntime-node-install=skip` opt-out in `.npmrc`, eliminating install-time downloads of unneeded CUDA/TensorRT binaries for the plugin's build-time onnxruntime-node dependency; contributors can opt back in with `ONNXRUNTIME_NODE_INSTALL=cuda12` (see `CONTRIBUTING.md`).
-   Migrate `SemanticGraphView` off the sigma v3 APIs removed in v4: node and edge reducers become constructor options with the `(key, data, attrs, …)` signature, reading custom attributes (`nodeType`, `topics`, `edgeType`, `score`) from `attrs`; flat display options move into `settings` (with `itemSizesReference: "screen"` preserving the v3 screen-space sizing); label font, size, and colour become per-item display data from the reducers (`--font-interface` resolved via computed style, since SDF WebGL labels cannot use CSS variables); `labelVisibility` replaces clearing `label`; the `defaultDrawNodeHover` canvas hook is replaced by v4 built-in per-node backdrops; `camera.animatedReset` becomes `camera.reset`; and reducers now apply from the first render (in v3 they were only registered when the theme first changed). Tests extend the sigma mock and add reducer and event-handler coverage. (PR #687)

## [9.7.4] - 2026-09-29

### User features

-   Update plugin descriptions in `package.json` and `manifest.json` to reflect current multi-provider support (Google Gemini, Ollama, Voyage AI, local embeddings) and headline features (dual-loop search, graph-augmented relevance, semantic galaxy view, AI gardener, MCP tool integration).

### Developer features

-   Add a Renovate `packageRules` entry applying `rangeStrategy: "bump"` to dependency overrides, because the default `update-lockfile` strategy regenerates `package-lock.json` with `npm install <package>@<version>`, which npm rejects with `EOVERRIDE` for override-covered packages, blocking lockfile generation on PRs #652, #653, and #658.

## [9.7.3] - 2026-08-19

### User features

### Security

-   chore(deps): resolve `npm audit` vulnerabilities for `brace-expansion` (GHSA-mh99-v99m-4gvg) and `js-yaml` (GHSA-pm4m-ph32-ghv5) with npm `overrides` forcing `brace-expansion@^5.0.8` and `js-yaml@^5.2.2`, reducing the audit report from 9 to 6 vulnerabilities. The remaining `adm-zip`, `sharp`, and `@hono/node-server` findings are tracked in issue #627 and require upstream fixes.

### Developer features

-   chore(deps): update dependency typescript-eslint to v8.65.0 --PR [#626](https://github.com/cybaea/obsidian-vault-intelligence/pull/626). Bind `self.fetch` reference in `embedding.worker.ts` to resolve a new `@typescript-eslint/unbound-method` lint error surfaced by the updated rule analysis.

## [9.7.2] - 2026-07-10

### User features

-   Fix local embedding model download failing with CORS errors on restricted or corporate networks; the CORS-bypass proxy now covers the Transformers.js `env.fetch` path used for model and tokenizer downloads.

### Developer features

## [9.7.1] - 2026-07-09

### User features

-   Fix plugin failing to load on Obsidian 1.12.x by lazily instantiating the `McpSettingPage` class inside the version guard, instead of defining it eagerly at module level. (Issue #607)

### Developer features

-   chore(deps-dev): bump js-yaml from 4.1.1 to 4.3.0 in the npm_and_yarn group across 1 directory --PR [#599](https://github.com/cybaea/obsidian-vault-intelligence/pull/599).

## [9.7.0] - 2026-07-05

### User features

-   Add settings search compatibility for Obsidian v1.13.0+ users. Plugin settings are now indexed and searchable in Obsidian's global settings search. The existing settings tab UI is preserved for users on older versions. (Issue #595)
-   Add configurable "Token estimation ratio" setting (Advanced > Performance) so users with non-English (CJK) or code-heavy vaults can fine-tune character-to-token budgeting. Previously hardcoded at 4 chars/token. (Issue #386)
-   **Note** that you may need to rebuild the index after upgrade. You can find the button for this at the bottom of the Explorer tab in the plugin settings.
-   Display summary values (model name, provider status, shard info) and warning indicators on settings page entries for Obsidian v1.13.1+, making it easier to see current configuration at a glance. (Issue #595)
-   Fix input focus loss when toggling visibility-dependent settings on Obsidian v1.13+: text fields retain focus while conditional fields update around them. (Issue #595)
-   Fix Ollama connection status badge rendering detached from its setting row on Obsidian v1.13+: the Online/Offline indicator now appears inline with the endpoint field. (Issue #595)
-   Fix unnecessary re-embedding of indexed notes on every plugin restart, caused by linked-before-indexed graph nodes being stuck with `type: 'topic'` and incorrectly typed frontmatter tag nodes; persistence saves now serialize through the mutation queue.

### Developer features

-   Implement declarative settings API (`getSettingDefinitions`) via Hybrid Bridge pattern: 7 `SettingDefinitionPage` entries with fine-grained per-field `SettingDefinitionRender` closures delegating to existing imperative section building blocks. Override `setControlValue` as comprehensive type-safe catch-all with deferred-commit flag interception. Activate previously-dead `requiresWorkerRestartOnExit` flag for chat model changes. (Issue #595)
-   Add npm package override for `global-agent` to eliminate the deprecated `boolean` dependency warning from `@huggingface/transformers`/`onnxruntime-node`.
-   Migrate ESLint config to typed linting: replace deprecated `tseslint.config()` with `defineConfig()` from `eslint/config`, fix unsafe plugin assignment with `TSESLint.FlatConfig.Plugin` casts, and add a tests-scoped override block relaxing type-safety and eslint-comments rules for mock-based test patterns. Exclude `vitest.config.mts` from linting (build-time only). Add `varsIgnorePattern`/`caughtErrorsIgnorePattern` to `@typescript-eslint/no-unused-vars` for underscore-prefixed names.
-   Remove redundant `eslint-disable` comments from test files now covered by the tests-scoped config overrides.

## [9.6.3] - 2026-06-24

### User features

### Developer features

## [9.6.2] - 2026-06-24

### User features

-   Fix broken Obsidian version requirements.

### Developer features

-   To handle the upcoming `ButtonComponent.prototype.setDestructive()` while resolving the linting errors without hiding them behind `eslint-disable` overrides, we created a type-safe member-sorted interface called `FlexibleButton`.

## [9.6.1] - 2026-06-24

### User features

-   This one was supposed to fix the broken Obsidian version requirement.

### Developer features

## [9.6.0] - 2026-06-24

### Developer features

-   Migrated local tokenization and embedding engine to `@huggingface/transformers` (v4.2.0), enabling dynamic WebGPU acceleration and clean fallback capabilities. 
    -   Changed quantization setting for default embedding model (Xenova/multilingual-e5-small) which now consumes 60% of the developer's GPU during re-embedding, confirming the WebGPU is working.
-   Added a "Quantize local model" toggle setting for local (Transformers.js) embedding models, enabling power users to disable 8-bit quantization and run unquantized (fp32) models fully on the GPU (WebGPU) instead of falling back to CPU/WASM.
-   Removed `sharp` graphics engine dependency and package overrides to reduce security surface area and minimize plugin distribution footprint.
-   Removed `@nolebase/vitepress-plugin-og-image` and clean up Open Graph image build step to eliminate the abandoned `gray-matter` dependency and cut documentation build times in half.
-   Avoided a security vulnerability in `markdown-it` (versions `<= 14.1.1`) by overriding it to `^14.2.0` in package dependencies.

## [9.5.8] - 2026-06-15

### User features

-   Added WASM disclosures to `README` document.

### Developer features

-   Reverting some battles with the Obsidian community scanner.
    -   False positives from [linter](https://github.com/obsidianmd/eslint-plugin/issues/150) and [scanner](https://discord.com/channels/686053708261228577/1515318265415733348/1515487925293551676) are outstanding bugs for Obsidian to fix.
-   Updated upstream dependencies ([#565](https://github.com/cybaea/obsidian-vault-intelligence/pull/565))
-   Updated `CHANGELOG.md` with missing entries.

## [9.5.7] - 2026-06-13

### User features

### Developer features

-   Battling the false positives from the Obsidian community scanner.

## [9.5.6] - 2026-06-13

### User features

### Developer features

-   Battling the false positives from the Obsidian community scanner.

## [9.5.5] - 2026-06-13

### User features

### Developer features

-   Battling the false positives from the Obsidian community scanner.

## [9.5.4] - 2026-06-12

### User features

### Developer features

-   Battling the false positives from the Obsidian community scanner.

## [9.5.3] - 2026-06-12

### Security

-   Battling the false positives from the Obsidian community scanner: adjusting transitive dependency declarations of `protobufjs` to `^8.6.3` in `package-lock.json` to eliminate spurious warnings from Obsidian's community plugin scanner regarding vulnerability [GHSA-xq3m-2v4x-88gg](https://github.com/advisories/GHSA-xq3m-2v4x-88gg).
-   Update linting to v10.5.0. ([#552](https://github.com/cybaea/obsidian-vault-intelligence/pull/552)

### User features

### Developer features

## [9.5.2] - 2026-06-12

### User features

### Developer features

## [9.5.1] - 2026-06-12

### User features

### Developer features

-   Fixed Obsidian plugin validator warnings in indexer worker by replacing dot-access to `.document` property with bracket notation (`["document"]`) for popout window compatibility, and added proper error handling for embedding failures with `unknown` type in catch blocks.
-   Bumped `protobufjs` development dependency to `^8.6.3` to address security advisory [GHSA-xq3m-2v4x-88gg](https://github.com/advisories/GHSA-xq3m-2v4x-88gg).

### Security

### User features

-   Added support for `gemini-embedding-2` model with inline task specifiers, supporting Matryoshka dimension scaling.
-   Introduced an embedding maximum title length configuration (`embeddingMaxTitleLength`) with user control to protect text chunking from starvation during document embedding.

### Developer features

-   Promoted `protobufjs` to a development dependency and leveraged pointer reference syntax in overrides to resolve Renovate artifact generation (`EOVERRIDE`) failures.
-   Updated `minAppVersion` to `1.13.0` in `manifest.json` to support modern Obsidian APIs.
-   Replaced deprecated `ButtonComponent.setWarning()` call with `ButtonComponent.setDestructive()` across the codebase to resolve linting failures.
-   Fixed build-time test failures by updating `tests/services/OllamaProvider.test.ts` to mock the new `SecretStorage` interface structure correctly and removed redundant type casting.

### Security

-   Updated `esbuild` to `0.28.1`, addressing security vulnerabilities _in the development/build environment only_ with no impact on the application. Address [GHSA-g7r4-m6w7-qqqr](https://github.com/evanw/esbuild/security/advisories/GHSA-g7r4-m6w7-qqqr) (directory traversal vulnerability in the development server on Windows) and [GHSA-gv7w-rqvm-qjhr](https://github.com/evanw/esbuild/security/advisories/GHSA-gv7w-rqvm-qjhr) (integrity checks in Deno API).

## [9.4.12] - 2026-05-21

### User features

### Developer features

-   chore(deps): update all non-major dependencies [#511](https://github.com/cybaea/obsidian-vault-intelligence/pull/511).

## [9.4.11] - 2026-05-19

### User features

### Developer features

-   Update dependency protobufjs from 8.0.3 to 8.4.0 ([#505](https://github.com/cybaea/obsidian-vault-intelligence/pull/505)).
-   Update all non-major dependencies ([#508](https://github.com/cybaea/obsidian-vault-intelligence/pull/508))

### Security

-   Updated dependency brace-expansion 5.0.2 - 5.0.5 to address [GHSA-jxxr-4gwj-5jf2](https://github.com/advisories/GHSA-jxxr-4gwj-5jf2).
-   Updated dependency ws 8.0.0 - 8.20.0 to address [GHSA-58qx-3vcg-4xpx](https://github.com/advisories/GHSA-58qx-3vcg-4xpx).

## [9.4.10] - 2026-05-16

### User features

### Developer features

-   Updated dependencies:

| Package                  | Version Change           |
|--------------------------|--------------------------|
| `@google/genai`          | `2.0.0` → `2.3.0`        |
| `secretlint` (+ preset)  | `13.0.0` → `13.0.2`      |
| `@types/node`            | `24.10.13` → `24.12.4`   |
| `vitest` (+ coverage/ui) | `4.0.17/4.1.5` → `4.1.6` |
| `stylelint`              | `17.0.0` → `17.11.1`     |
| `vite`                   | `8.0.11` → `8.0.13`      |

## [9.4.9] - 2026-05-15

### User features

### Developer features

-   Update the stale types from the Orama v2 -> v3 transition, second try.

## [9.4.8] - 2026-05-15

### User features

### Developer features

-   Update the stale types from the Orama v2 -> v3 transition.

## [9.4.7] - 2026-05-15

### User features

### Developer features

-   Remove `eslint-disable` directive to get a better score on the Obsidian community site. See also [issue 150](https://github.com/obsidianmd/eslint-plugin/issues/150) on the Obsidian eslint-plugin project.

## [9.4.6] - 2026-05-14

### User features

-   Speed up embeddings when using Voyage AI as the provider.

### Developer features

-   Refactor: Move hardcoded retry delays and backoff limits to centralized `RETRY_CONSTANTS` in `src/constants.ts`.
-   Optimization: Removed redundant 500ms fixed delay between Voyage AI embedding batches, relying instead on centralized exponential backoff.
-   Fix: Applied missing backoff cap to `GeminiProvider` to prevent unbounded delay growth during retries.
-   Fix: Improved `Retry-After` header parsing in `VoyageAIProvider` to be case-insensitive and support HTTP-date formats.
-   Refactor: Harmonized transient error detection and added jittered backoff to `GeminiProvider` for better reliability.
-   Refactor: Extracted `retryOperation` into a centralized utility in `src/utils/retry.ts` to unify exponential backoff logic across providers.

## [9.4.5] - 2026-05-14

### User features

### Developer features

-   chore: added linter directives to try to satisfy community site; see issue [150](https://github.com/obsidianmd/eslint-plugin/issues/150) on `eslint-plugin-obsidianmd`.
-   fix: Resolved a linter warning regarding "Unsafe return of a value of type error" in the indexing worker by explicitly typing the MessagePack encoding result. This ensures compatibility with the strict linter used by the Obsidian community plugin review process.

## [9.4.4] - 2026-05-14

### User features

### Developer features

-   chore(deps): update all non-major dependencies [#483](https://github.com/cybaea/obsidian-vault-intelligence/pull/483)

## [9.4.3] - 2026-05-14

### User features

### Developer features

-   Cleaned up `styles.css` by removing `!important` declarations and replacing hard-coded values with Obsidian CSS variables for better theme compatibility.

## [9.4.2] - 2026-05-13

### User features

### Developer features

## [9.4.0] - 2026-05-12

### User features

-   Implemented support for Voyage AI as an embedding provider.
-   Improved similarity score thresholding to correctly handle zero values in the Explorer settings.

### Developer features

-   Addressed the "no-alert" and "no-console" errors identified by the Obsidian Community review process.
-   Replaced browser confirmation dialogs with custom Obsidian modals for better UX consistency and platform compatibility. (Obsidian community plugin error.)
-   Refactored the embedding pipeline to correctly handle batch arrays across the worker boundary, preventing partial index corruption.
-   Added explicit persistence triggers after full vault scans to ensure index state is immediately saved to disk.
-   Implemented robust per-chunk timeouts and extended safety windows in the worker manager to support indexing of very large documents.
-   Added extensive diagnostic logging to the background worker to help troubleshoot indexing and connection issues.
-   Fixed a data loss issue where similarity connections would disappear after switching notes during background indexing.
-   Improved embedding accuracy by removing redundant title prefixes that were distorting similarity results.
-   Updates upstream dependencies.
-   Renamed the `document` property in `OramaHit` to `doc` in the indexer worker to prevent collisions with the global `document` object (Obsidian community plugin quality warning).
-   Strictly typed the return paths in the indexer worker to prevent unsafe return of error objects (Obsidian community plugin quality warning).

### Security

-   Updated mermaid (a build dependency only) addressing security issues:
    -   CVE-2026-41148 / GHSA-xcj9-5m2h-648r: Improper sanitization of in diagrams leads to CSS injection.
    -   CVE-2026-41159 / GHSA-87f9-hvmw-gh4p: Improper sanitization of configuration leads to CSS injection via options like .
    -   CVE-2026-41149 / GHSA-ghcm-xqfw-q4vr: Improper sanitization of in state diagrams leads to HTML injection.

## [9.3.8] - 2026-05-09

### User features

### Developer features

### Security

-   Updated `fast-uri` to 3.1.2 to address security vulnerabilities [GHSA-v39h-62p7-jpjc](https://github.com/fastify/fast-uri/security/advisories/GHSA-v39h-62p7-jpjc) and [GHSA-q3j6-qgpj-74h6](https://github.com/fastify/fast-uri/security/advisories/GHSA-q3j6-qgpj-74h6).

## [9.3.7] - 2026-05-08

### User features

### Developer features

### Security

-   Upgraded `@google/genai` to 2.0.0 to incorporate the latest SDK improvements and security patches.
-   Upgraded `hono` from 4.12.14 to 4.12.18, fixing GHSA-p77w-8qqv-26rm, GHSA-qp7p-654g-cw7p, GHSA-hm8q-7f3q-5f36, GHSA-69xw-7hcm-h432 and including improvements.

## [9.3.6] - 2026-05-06

### User features

### Developer features

### Security

-   Fixed [CVE-2026-42338](https://github.com/advisories/GHSA-v2v4-37r5-5v8g) (Medium severity) by overriding transitive dependency `ip-address` to `v10.2.0`.

## [9.3.5] - 2026-05-03

### User features

### Developer features

-   Fix release provenance workflow.

## [9.3.4] - 2026-05-03

### User features

### Developer features

-   Preserved secure Google API key references across plugin upgrades by introducing a dedicated `googleApiKeySecret` setting and migrating raw keys into `SecretStorage` automatically, preventing repeated secret re-linking after updates.

### Security

-   Strengthened input validation in API key settings to prevent potential spoofing where secret IDs resembling raw Google API keys could be stored in plain text. Now checks for exact 39-character alphanumeric format starting with 'AIza' and warns users for ambiguous inputs.

## [9.3.3] - 2026-05-03

### User features

-   Fixed an issue where the Agent chat would generate errors in the console log.

### Developer features

-   Fixed a local embedding worker initialization failure in `LocalEmbeddingService` caused by `activeWindow` being undefined in worker context.
-   Updated documentation workflow to use `npm ci` for deterministic builds.
-   Added a local security linter (`scripts/lint-security.mjs`) to detect dangerous patterns, including direct `process.env` usage in `execSync` and unsanitized command strings.
-   Consolidated and improved TypeScript definitions for inline workers.
-   Removed unused `lsOutput` variable in `scripts/validate-dependencies.cjs`.

### Security

-   Hardened script security against Log Injection and SSRF in `scripts/upgrade-transformers.cjs`, `scripts/capture-logs.mjs`, `scripts/debug-to-file.mjs`, and `scripts/debug-worker.mjs`.
-   Improved input validation and taint-tracking in automation scripts.
-   Implemented command injection protection in build and release scripts. Hardened `version-bump.mjs`, `release-prep.mjs`, and `upgrade-transformers.cjs` by migrating from `execSync` to `execFileSync` to prevent environment variable and argument injection (CWE-078, CWE-088).
-   Added log injection sanitization in debug and logging scripts (CWE-117).
-   Implemented origin verification for worker message handlers (CWE-940, CWE-020).
-   Added input validation for dependency and upgrade scripts, including strict origin checks for CDN URLs (CWE-434, CWE-912, CWE-200).

## [9.3.2] - 2026-05-02

### User features

### Developer features

-   Switched to annotated tags in `auto-tag.yml` for better compatibility with supply chain security tools.
-   Upgraded to `actions/attest-build-provenance` in release workflow to generate SLSA provenance.

## [9.3.1] - 2026-05-02

### User features

### Developer features

-   **CI/CD Optimization**: Fixed duplicate CI triggers in GitHub Actions by restricting `push` events to the `main` branch.
-   **Script Enhancement**: Updated `publish-pr.sh` to support `--auto` and `--admin` flags, allowing merges to bypass or schedule according to hardened branch protection policies.
-   **Security Hardening & OpenSSF Scorecard**: Significantly improved the project's security posture to satisfy OpenSSF Scorecard benchmarks.
    -   Implemented a formal **Security Policy** (`SECURITY.md`) and **CODEOWNERS**.
    -   Hardened GitHub Actions workflows with top-level `permissions: read-all` to adhere to the principle of least privilege.
    -   Remediated a moderate-severity vulnerability (GHSA-w5hq-g745-h8pq) in `uuid` via dependency overrides in `package.json`.
    -   Integrated automated testing (`npm run test`) into the CI pipeline as a mandatory status check for branch protection.
    -   Updated documentation and the VitePress site to include security transparency sections and supply chain integrity details (SLSA).
    -   Implemented signed commits using SSH keys and integrated GPG signing into the release pipeline.

## [9.3.0] - 2026-05-02

### User features

-   **Custom Headers for Ollama:** Users can now configure custom HTTP headers (e.g., authentication tokens, proxy headers) for Ollama requests. 

### Developer features

-   **Typescript v6 Upgrade**: Successfully upgraded the Typescript compiler to version 6.
-   **ESLint v10 Upgrade**: Successfully upgraded the linting engine and related packages to version 10, ensuring compatibility with modern Node.js environments (v22.22.0) and fully adopting the mandatory flat configuration system.
-   **Obsidian Linter**: Updated to latest version and resolved linting errors.

## [9.2.8] - 2026-04-20

### User features

### Developer features

-   **Vite 8 Upgrade**: Successfully upgraded the documentation and test toolchain to Vite 8 (Rolldown).
-   **VitePress Modernization**: Upgraded VitePress to `2.0.0-alpha.17` to ensure compatibility with Vite 8 and the new Rust-based bundler.
-   **Build Resilience**: Integrated `oxc-minify` for high-performance documentation builds and explicitly added `graphology-types` to resolve peer dependency conflicts during the major toolchain upgrade.
-   **Dependency hardening**: Added a `sharp` override in `package.json` to force a single, correctly-installed version across all dependencies, resolving native binding issues with `@xenova/transformers`.
-   **Updated packages**: Security enhancements by updating dependencies.

## [9.2.7] - 2026-04-14

### User features

-   **Fixed**: Minimum similarity score setting now properly filters results in the Similar Notes view.

### Developer features

## [9.2.6] - 2026-04-14

### User features

-   **Gardener-only exclusions**: `gardenerExcludedFolders` now isolates folder exclusions to the Gardener workflow only. Indexing and Researcher operations no longer apply these folder exclusions.

### Developer features

-   **Settings migration**: Added migration logic to copy legacy `excludedFolders` into `gardenerExcludedFolders` during plugin startup.
-   **Gardener exclusion cleanup**: Updated `GardenerService` to build its excluded path list from `gardenerExcludedFolders` rather than the shared legacy setting.
-   **Indexing cleanup**: Updated `EventDebouncer` so only internal `.vault-intelligence` paths are blocked from indexing, removing legacy folder exclusion logic.
-   **Tool security alignment**: Updated `ToolRegistry` path validation to continue protecting `.vault-intelligence` while decoupling legacy excluded-folder behaviour from agent write tool security.
-   **Security**: Updated dependencies to latest versions.

## [9.2.5] - 2026-04-10

### User features

### Developer features

-   **Fixed upstream changes**: Fixed a know interoperability issue when Obsidian's bundler (esbuild) encounters `@modelcontextprotocol/sdk`. See Issue [389](https://github.com/cybaea/obsidian-vault-intelligence/issues/389).
-   **Gardener Budgeting Hardening**: Implemented a 20% safety margin (`CONTEXT_SAFETY_MARGIN`) and adopted a more conservative token estimation ratio (3.0 chars/token) for Gardener payloads to prevent API truncation or failures. See Issue [388](https://github.com/cybaea/obsidian-vault-intelligence/pull/388) and [387](https://github.com/cybaea/obsidian-vault-intelligence/issues/387).
-   **Realistic Overhead Estimation**: Improved base prompt overhead calculation for Gardener to account for system instructions and complex JSON schemas.

## [9.2.4] - 2026-04-10

### User features

-   **Gardener Context Enrichment**: The Gardener service now again reads the full text of your notes to provide more accurate and context-aware ontology suggestions.
-   **Improved Hygiene Analysis**: Increased the default note limit for gardening analysis from 10 to 50 notes, allowing for better discovery of vault-wide patterns.

### Developer features

-   **Accurate Token Budgeting**: Implemented precise token estimation for Gardener by stringifying individual note objects to account for JSON overhead.
-   **Security Updates**:Updated packages and applied security fixes.

## [9.2.3] - 2026-04-07

### User features

### Developer features

### Fixed

-   **Gardener path nesting**: Resolved an issue where new topics were created in redundant nested folders (eg `Work/Ontology/Ontology/...`) by implementing a robust path-merging algorithm that correctly handles custom nested ontology roots.

## [9.2.2] - 2026-04-07

-   _No changes_.

## [9.2.1] - 2026-04-01

### User features

-   **Mobile compatibility**: Resolved critical startup crashes on Obsidian Mobile, ensuring the plugin initializes correctly in restricted WebView environments.

### Developer features

-   **Environment-aware bundling**: Hardened the _esbuild_ configuration to apply Node.js mocks and environment definitions (_process.release.name_) to the main process, preventing runtime errors on mobile devices.
-   **ModelRegistry architectural refactoring**: De-coupled _ModelRegistry.fetchModels_ from the global Obsidian app registry. It now accepts explicit settings and directory paths, eliminating a startup race condition and improving initialization reliability.
-   **Type safety enforcement**: Extended the _IVaultIntelligencePlugin_ interface to include the _manifest.dir_ property, eliminating the need for unsafe _any_ casts and improving project-wide linting compliance.

### Fixed

-   **EventEmitter crash**: Fixed a _TypeError_ where the plugin failed to resolve the Node.js _events_ module on mobile by force-bundling a browser-compatible polyfill.

## [9.2.0] - 2026-03-31

### User features

-   **NOTE** that this release will trigger a full re-indexing of your vault on the next workspace load, potentially costing you AI tokens.
-   **Gardener semantic merging**: The Gardener agent can now intelligently detect identical and duplicate topics in your ontology and automatically propose to merge them.
    -   **Human-in-the-loop UX**: Discovered merges are presented in an interactive card, giving you full oversight before any files are modified.
    -   **Safe link rewiring**: Merging topics uses Obsidian's intelligent parsing to surgically and non-destructively rewrite links throughout your vault.
    -   **Tri-force detection**: Uses lexical, structural, and semantic (vector) checks to identify conceptual duplicates.
-   **Gardener orphan pruning**: The Gardener mathematically detects abandoned topic notes that have no incoming links (via wikilinks or frontmatter), proposing them for archive or deletion to keep your vault cleanly structured.
-   **Settings expansion**: Exposed previously hidden powerful settings including Dual-Loop Search controls, Orphan Management (Archive folder and grace period), and Search Centrality logic.
-   **Configuration documentation**: Completely overhauled the configuration documentation with outcome-oriented explanations, deep troubleshooting links, and standardized terminology.

### Developer features

-   **GraphSyncOrchestrator refactoring**: Decomposed the monolithic `GraphSyncOrchestrator` God Object into specialized `EventDebouncer` and `WorkerLifecycleManager` services to improve maintainability and strictly enforce the Single Responsibility Principle.
-   **McpClientManager Strategy Refactoring**: Modularised the `McpClientManager` by implementing the Strategy Pattern for MCP transports (`stdio`, `sse`, `streamable_http`). Transport-specific connection and termination logic is now delegated to dedicated strategy classes, significantly reducing cyclomatic complexity.
-   **Memory leak mitigation**: Resolved multiple memory leaks in `LocalEmbeddingService`, `McpClientManager`, and `ToolRegistry` by ensuring `setTimeout` handles are captured and cleared within `finally` blocks during `Promise.race()` operations.
-   **Centralised secret resolution**: Consolidated `vi-secret:` resolution logic into a reusable `resolveMcpSecrets` utility, replacing duplicated resolution blocks with a unified, testable function yielding enhanced error handling and resilience.
-   **Worker backpressure handling**: Implemented a robust `pause`/`resume` mechanic in the indexing pipeline to safely buffer vault events during worker restarts, ensuring zero data loss during configuration changes.
-   **Unified file batching**: Centralized all file-chunking logic (50-file/5mb limits) within the `EventDebouncer`, eliminating duplicated processing loops and ensuring consistent I/O patterns across real-time events and full vault scans.
-   **Robust stdio termination**: Transferred OS-specific `pkill` and `taskkill` teardown workflows from the core manager directly into the cohesive `StdioTransportStrategy`, yielding a much cleaner termination loop.
-   **Strict PID handling**: Eliminated unsafe TypeScript `any` type casting when reading process IDs from the `@modelcontextprotocol/sdk` output by adopting the official `.pid` getter, allowing robust validation of process tree management for `stdio` connections.
-   **MetadataManager expansion**: Refactored link rewiring to natively support Obsidian `parseLinktext` and `frontmatterLinks`. This eliminated regex-based parsing and ensured robust support for URL-encoded paths and mixed link formats.
-   **GraphService facade integration**: GraphService safely exposes `getOntologySynonyms` for the Gardener Service.
-   **IndexerWorker expansion**: Expanded the IndexerWorker API with the `findOntologySynonyms` logic.
-   **Link parsing modularisation**: Refactored the character-walker in `src/utils/link-parsing.ts` to eliminate deep nesting. Extracted modular logic for code-block skipping and link type identification, significantly improving maintainability without introducing ReDoS-vulnerable regex.
-   **Mutation queue hardening**: Refactored `WorkerManager.executeMutation` to use a robust `async/await` serialization pattern, resolving execution order ambiguity and improving the reliability of background worker tasks.
-   **Type safety enforcement**: Eliminated unsafe non-null assertion ("bang") operators in `src/utils/indexer-utils.ts` and enhanced array indexing types to satisfy strict TypeScript boundaries.
-   **Magic numbers**: Centralized all hardcoded logic multipliers and constraints into `src/constants.ts` (eg `SEARCH_CONSTANTS.HYBRID_VECTOR_DIVIDER`, `OLLAMA_CONSTANTS.MAX_BUFFER_SIZE`) to improve maintainability.
-   **Test coverage**: Expanded the automated test framework to rigorously cover complex edge cases in `OllamaProvider` NDJSON string boundary buffering and `SemanticGraphView` WebGL lifecycle observer recovery.
-   **Forced index migration**: Bumped the local layout state `indexVersion` (to version 7) to automatically invalidate stale shadow graphs and unconditionally reconstruct cross-file edges on the next workspace load.

### Fixed

-   **Ollama streaming reliability**: Fixed a critical bug where native Ollama tool calls spanning across NDJSON socket chunk boundaries would fail to parse, by properly tracking buffering context state.
-   **Regex ReDoS prevention**: Hardened the `@mention` extraction regex against catastrophic backtracking vulnerabilities by using standard negative lookbehinds.
-   **Fall-back hallucination resilience**: Added case-insensitivity flags to structural markdown JSON and XML Tool Call string parsing regexes to safely handle varying LLM format hallucinations.
-   **MCP command injection**: Fixed a critical vulnerability in the MCP client manager where shell-based process execution could lead to command injection. Replaced with safe argument-array process spawning.
-   **Electron sandbox enforcement**: Removed unsecure `globalThis` patching for Node.js modules, explicitly enabling safe dynamic resolution of native modules only on desktop environments to prevent mobile crashes and adhere to Electron security bounderies.
-   **SSRF DNS rebinding**: Hardened the URL utility against SSRF attacks leveraging DNS rebinding. All external network endpoints are now strictly enforced over HTTPS (when local access is denied) to utilize native TLS/SNI certificate validation as a security boundary against loopback targeting.
-   **Gardener path normalization**: Fixed a "File not found" warning during merge actions caused by leading slashes in AI-generated topic paths. All paths are now automatically normalized to root-relative before vault operations.
-   **Unsafe operator mitigation**: Removed redundant non-null assertions in vector calculation loops to prevent potential runtime boundary errors.

## [9.1.1] - 2026-03-30

### Fixed

-   **MCP search compatibility**: Resolved an `INVALID_ARGUMENT` (HTTP 400) error that occurred when using Gemini Web Search Grounding alongside active MCP explicit tools. This was fixed by bypassing an SDK serialization bug and explicitly injecting the required `include_server_side_tool_invocations` (snake_case) configuration flag.
-   **Error message readability**: Fixed an issue where error messages in the Researcher tab were rendered as unreadable red text on a solid red background in some themes.

### Developer features

-   **Native UI scaling**: Refactored hard-coded pixel values in chat error callouts to native Obsidian CSS variables (eg `var(--size-4-2)`, `var(--radius-s)`), ensuring robust scaling and theme consistency.
-   **Updated dependency**: Updated `@modelcontextprotocol/sdk` to `v1.28.0`.

## [9.1.0] - 2026-03-24

### User features

-   **Folders as semantic information**: The Researcher and Explorer now automatically understand that notes organized in physical folders (e.g. `Projects/Apollo`) are structurally related to those topics. This allows powerful structural relationships to emerge organically without requiring explicit wikilinks on every page. This behaviour is highly configurable in Explorer settings.
-   **Gardener Cost Optimizer**: Added a new command `"Gardener: organize vault concepts (new files only)"`. This allows you to aggressively filter out and skip notes that are already well-managed, drastically reducing the token costs and processing time of large vault hygiene runs. Detailed token savings are displayed in the generated Gardener plan summary.
-   **Graceful streaming cancellation**: Clicking the stop button during a complex agent response now cleanly unlocks the chat input and displays an "Agent explicitly stopped" message, instead of leaving the UI in a frozen or error state.
-   **Inline error reporting**: Tool execution errors or model failures are now rendered as beautifully styled, persistent inline warnings directly within the chat history, allowing you to easily review and adjust your prompt.
-   **Robust Agent Write Access**: Hardened the system prompt and added strict programmatic validation to eliminate a hallucination bug where the agent would successfully execute the "update note" action but mistakenly dump your AI-generated text into the chat interface instead of saving it to your physical file.
-   **Foolproof Context Injection**: Fixed an issue where explicitly linking external notes using the `@` symbol in your prompt would cause the agent to lose track of your currently open document, leading it to mistakenly overwrite your referenced documents instead of the active one. The active file is now permanently locked into the context payload with a dedicated `[SYSTEM NOTE]`.
-   **Native link reading**: The Researcher agent can now natively read and analyse URLs you provide in the chat, powered by Google's highly optimised internal retrieval system. This is available for Gemini 3.1+ models and can be toggled via the new "Enable link context" setting.

### Developer features

-   **Implicit graph edges**: Implemented a tri-state graph injection module (`implicitFolderSemantics`) that creates virtual structural nodes during indexing based on physical file paths, maintaining rigorous protective boundaries for Orama embedding limits.
-   **State Batching**: Added `GardenerStateService.recordCheckBatch` to prevent I/O bottleneck freezes when processing thousands of filtered notes.
-   **Agent execution refactoring**: Dramatically reduced the cyclomatic complexity of `AgentService.chatStream` by isolating the recursive tool-calling loop into a dedicated `processToolLoop` generator yielding cleanly.
-   **Explicit pipeline abortion**: `AgentService` now leverages `AbortSignal` gracefully, returning a structured `{ isCancelled: true }` metadata frame when an execution loop is interrupted, guaranteeing robust UI unlocking.
-   **Indexer optimisation**: Extracted 10 heavy pure algorithmic functions (like `semanticSplit` and `parseYaml`) out of the `IndexerWorker` into a globally accessible `src/utils/indexer-utils.ts` module, completely eliminating duplicated parsing logic across the main thread.
-   **URL context tool**: Injected the `urlContext` capability into the `GeminiProvider` for models 3.1 and above.

## [9.0.0] - 2026-03-18

### User features

-   **Local model support (Ollama)**: Full production-ready support for local models via Ollama, including token-by-token streaming and high-reliability JSON mode.
-   **Model Context Protocol (MCP)**: Extend the Researcher agent with custom tools using MCP. Connect to any standard MCP server via local execution (`stdio`) or remote URLs (using the modern `streamable_http` transport), unlocking capabilities like local filesystem access, database querying, or API interactions.
-   **Secure MCP authentication**: You can now provide custom HTTP headers (eg `Authorization: Bearer token`) for remote MCP servers, enabling secure connections to private infrastructure.
-   **Security-first execution**: The MCP integration features a built-in "Trust but Verify" modal and mathematical trust hashing. Remote code execution is strictly gated, ensuring that potentially destructive tools cannot run without your explicit approval, effectively eliminating zero-click RCE vulnerabilities.
-   **MCP Resource integration**: The Researcher agent can now dynamically query connected MCP servers for live resources on-demand via explicit tools, injecting relevant database schemas, wikis, or external documentation into its memory context without stalling your vault searches.
-   **Gemini 3.1 Native Grounding**: The Researcher now natively utilizes `google_search` tools within the Gemini 3.1 architecture. Web search grounding and embedded citations are processed directly by the main agent rather than requiring a secondary sub-agent workflow, resulting in significantly faster and more fluid responses.
-   **Streaming chat responses**: Responses in the Research Chat are now streamed token-by-token with live Markdown formatting (bold, lists, headers) and a flicker-free rendering strategy.
-   **High-performance UI streaming**: Completely refactored the chat rendering engine. The Researcher chat now streams characters directly onto the screen with zero frame drops or layout thrashing, reserving heavy Markdown formatting exclusively for the final completed response.
-   **Enhanced embedding configuration**: For local Ollama embedding models (eg `nomic-embed-text`), you can now dynamically select the desired embedding dimension (Matryoshka representation) with improved visual labels.
-   **Real-time tool status**: The chat interface now displays live status updates (eg "Thinking...", "Searching...") when the agent is performing background tasks.
-   **Stop button**: Added a "Stop" button to cancel long-running agent responses or recursive tool loops instantly.
-   **Instant tool abortion**: Clicking "Stop" during a complex background task now instantly propagates a cancellation signal down to the active tools (and MCP servers), forcefully halting background scripts to save resources and API loops.
-   **Interactive researcher links**: Internal wikilinks (e.g. `[[Note Name]]`) generated by the AI in the Researcher chat are now fully clickable and instantly open the corresponding note in your vault. Native modifier keys (like `Ctrl`+click to open in a new tab) are also supported.
-   **Model selection improvements**: Model selection dropdowns now group models by provider, display tooltips with internal model IDs, and disable unconfigured providers. You can also hide specific models from all dropdown menus via the new **Model Filtering** section in Advanced settings.
-   **Context management refinements**: Context window budgets are now configured per model rather than globally. Engineered a balanced context assembler that structurally guarantees single large documents cannot dominate the context window budget during assembly.
-   **Dynamic system prompts**: The default system instructions are now dynamically trimmed to remove references to `google_search` when the active model provider does not support web grounding, preventing unfulfillable tool hallucinations.
-   **Granular web search control**: Added an "Enable web search" toggle giving you the ability to completely disable Google search integration, creating a cleaner offline experience.

### Developer features

-   **Ollama integration (Phase 3)**: Finalised the local model provider with strict type safety, NDJSON streaming, and high-fidelity JSON mode support.
-   **Provider registry architecture**: Introduced a central `ProviderRegistry` to dynamically manage multiple AI model providers (Gemini, Ollama), decoupling model capability discovery from the `AgentService`.
-   **Robust JSON Lexer parsing**: Implemented a lightweight, state-machine JSON lexer to power the `OllamaProvider`. This deeply improves the reliability of local model tool execution by flawlessly extracting partial structured data from streams, even when complex nested brackets or string escape characters (`\"`) are generated by the model.
-   **Ollama memory management**: Added explicit `keep_alive` logic for active chat models to avoid memory locks and cold start penalties.
-   **McpClientManager**: Engineered a robust service to negotiate the Model Context Protocol, featuring `child_process` tree killing to prevent zombie processes, trust hash generation, and environmental variable merging.
-   **Enterprise-Grade MCP Security**: Designed a robust defense-in-depth architecture within `McpClientManager`. The plugin now natively leverages Obsidian's OS-encrypted `SecretStorage` for all MCP environment variables and connection headers. Furthermore, the execution environment automatically scrubs sensitive host environment variables from child processes—exposing only a strict whitelist of safe variables like `PATH` and `DISPLAY`—and enforces mandatory Trust Hash verification across all transports to structurally prevent zero-click RCE vulnerabilities.
-   **Tool namespace collision resistance**: Designed a secure `mcp__serverId__toolName` namespacing strategy that automatically hashes excessively long tool names to comply with the 64-character Gemini SDK restriction limit.
-   **Intelligent Logging Heuristic**: Automatically parses and routes raw `stderr` streams from external MCP servers, correctly classifying logs into INFO, WARN, DEBUG, or ERROR categories for the Obsidian console.
-   **MCP tool output preservation**: Engineered intelligent JSON context truncation for MCP tool outputs, guaranteeing structure preservation while strictly adhering to model context limits, alongside centralized execution timeouts.
-   **Recursive tool loop streaming**: Implemented a streaming orchestrator in `AgentService.chatStream` that allows for interleaving text tokens with tool status updates and recursive calls without breaking the stream.
-   **Cancellation support**: Integrated `AbortController` and `AbortSignal` across all layers (UI -> Agent -> Provider), enabling clean interruption of active network requests and background loops.
-   **Rabin-Karp algorithmic upgrade**: Implemented a true Rabin-Karp Modulo-Polynomial rolling hash for $O(N)$ link parsing and context hydration, completely eliminating main-thread blocking across large documents.
-   **Capability-driven tools**: Implemented dynamic tool registration based on provider capability flags (`supportsWebGrounding`, `supportsCodeExecution`, etc.).
-   **Exact history preservation**: Modified `GeminiProvider` to be stateful during streaming, capturing and aggregating `thought_signature` metadata across partial chunks for perfect conversation reconstruction.
-   **Interface hardening**: Introduced a dedicated `tool` role and `toolResults` property to `UnifiedMessage`, ensuring provider-agnostic tool response handling.
-   **Progressive UI rendering**: Updated `ResearchChatView` to use single-pass Markdown rendering only after stream completion, preventing layout thrashing and partial-HTML artifacts while maintaining high performance for raw text accumulation.
-   **Interface segregation**: Split `IModelProvider` into reasoning and embedding capability interfaces, adhering to SOLID principles and reducing redundant flags in service implementations.
-   **API normalization**: Standardised Gemini API interactions to pass `systemInstruction` and `tools` at the top level for better SDK unification.
-   **Template variable injection**: Hardened `AgentService` system prompts by replacing destructive regex replacement methods with formal `{{VERIFICATION_RULES}}` template variables, preventing layout breakage when tools are dynamically added or stripped.
-   **Settings debouncing**: Deferred worker restarts for embedding model and dimension changes until the settings tab is closed, preventing performance thrashing during configuration.

## [8.0.1] - 2026-02-24

### User features

-   **Gardener settings refinement**: Standardised the "Re-check cooldown" setting to use **days** instead of hours, ensuring consistency with other retention settings.
-   **Decimal precision**: Added support for floating-point values (eg `0.1` days) across all Gardener time-based settings. Includes automatic rounding to 3 decimal places to maintain a clean configuration file.

### Developer features

-   **Settings migration**: Implemented a background migration in `main.ts` to convert legacy `gardenerRecheckHours` to `gardenerRecheckDays`.

## [8.0.0] - 2026-02-20

### Breaking changes

-   **API key synchronization**: To improve security, your Google Gemini API key is now stored in your device's secure OS keychain (eg macOS Keychain or Windows Credential Manager) rather than in plain text.
    -   Existing keys will be automatically migrated to secure storage on your primary device.
    -   Because the OS keychain does not sync, API keys will no longer roam across devices via Obsidian Sync or iCloud. You will need to manually enter your API key once on each secondary device.
-   **Minimum Obsidian version**: The minimum required version of Obsidian has been bumped to **v1.11.4** to support the native `SecretStorage` API. Users on older versions will not be able to install or update to this version.

### User features

-   **Semantic Galaxy View**: Augmented the static relationship list with a high-performance, interactive 3D-like graph view. The "Semantic Galaxy" visualises your vault's relationships in real-time, centring on your active note.
    -   **Visual RAG**: The graph now reacts to the Researcher agent. When the AI mentions files in its response, those notes are automatically highlighted in the galaxy, providing instant spatial context for the agent's reasoning.
    -   **Structural & Semantic Discovery**: The view blends structural Wikilinks (BFS) with semantic vector similarities, allowing you to discover both explicit and hidden connections in your knowledge base.
    -   **Fluid Interaction**: Supports smart-panning, node-hover previews (native Obsidian hover), and click-to-navigate functionality.
    -   **Interactive Layout Controls**: Added a real-time "Attraction" slider to the graph view. Note clustering is driven by mathematical semantic scores; highly-related concepts will physically pull together, and the slider lets you tune this gravity. Includes a "Reshuffle" button to instantly regenerate the layout from scratch if it gets tangled.
    -   **Adaptive Rendering**: Edge labels dynamically scale and shift colouring to support high contrast modes like Obsidian Dark Mode natively.
    -   **Physics Stability**: Resolved an issue where high attraction could collapse the graph into a 1D line by dynamically scaling repulsive forces to maintain 2D dispersion.
-   **Improved Security**: Upgraded the plugin to use Obsidian's native Secure Storage. Your API keys are now encrypted and stored safely in your operating system's keychain rather than sitting in plain text in your vault folder. 
-   **Linux Compatibility**: Added an intelligent fallback mechanism for Linux users. If your system (e.g., Flatpak or minimal distros) does not have a reachable keychain, the plugin will gracefully fall back to the legacy plain-text storage rather than crashing or nagging you.

### Fixed

-   **Researcher UI**: Fixed a bug where the model selection dropdown would fail to display newly available models (like Gemini 3.1 Pro) after a fresh API fetch. The dropdown now dynamically updates across all views in real-time.

### Developer features

-   **Secure API key storage**: Migrated Google Gemini API keys from plain text `data.json` to Obsidian's native `SecretStorage` API (v1.11.4+).
    -   **JIT initialization**: Refactored `GeminiService` to use asynchronous just-in-time client instantiation, preventing "Async Constructor" race conditions during plugin load.
    -   **Stable secret IDs**: Mandated a persistent secret ID (`vault-intelligence-api-key`) to prevent sync-induced "ping-pong" conflicts between multiple devices.
    -   **Robust Linux fallback**: Implemented a fail-safe migration handler that automatically detects and suppresses repeated keyring failures on minimal Linux environments, falling back to secure-ish plain text only when necessary.
    -   **Improved UI security**: Replaced the standard text input with Obsidian's `SecretComponent`, providing clear visual feedback on encryption status and better UX for managing credentials.
    -   **Worker Security Isolation**: Removed the API key from the `WorkerConfig` interface and all Web Worker memory spaces. The background indexer now relies entirely on the main thread for all authenticated API proxying, adhering to the principle of least privilege.
-   **High-performance WebGL Graphing**: Integrated Sigma.js and Graphology into the Obsidian UI. Implemented a Singleton-like Sigma managed instance with `IntersectionObserver` to ensure zero CPU/GPU overhead when the view is not visible.
-   **Yielding Worker Layout**: Refactored the ForceAtlas2 layout engine to run in the background worker with a yielding strategy (via `setTimeout(0)`), ensuring the main thread stays 100% responsive during complex graph calculations.
-   **BFS Subgraph Extraction**: Implemented a "Quota-limited BFS" algorithm in the indexer worker to extract local subgraphs (max 250 nodes) centered on active files, ensuring consistent performance regardless of vault size.
-   **Semantic Injection**: Added logic to inject top-K semantic neighbors into the structural graph, bridging the gap between vector search and graph theory.
-   **Smart Layout Seeding**: Implemented positional seeding to prevent graph "jumping" during updates by reusing previous node coordinates where available.
-   **Internal Event Bus**: Leveraged `GraphService` as a centralized, type-safe internal event bus for Visual RAG orchestration, eliminating `any` casts and collisions on `app.workspace`.
-   **Strict Typing & Linting**: Eliminated `any` typings and ESLint bypasses around the `GeminiService` by utilizing `import type` to resolve circular dependencies, ensuring 100% strict type safety.

## [7.0.0] - 2026-02-15

### Breaking changes

-   Legacy database migration (v5.x and earlier) has been removed to improve performance and code health. Users upgrading from older versions must re-index their vault manually via **Settings > Explorer > Re-index vault**.

### User features

-   **Explorer stability fix**: Resolved a race condition that prevented the "Similar notes" view from loading results automatically after a plugin reload. Added a helpful "Open a note" message when no file is active to improve onboarding.
-   **SSRF opt-in security**: Implemented an explicit "Allow Local Network Access" toggle in Advanced settings. This allows power users to grant the agent access to local services (eg Ollama or internal dashboards) while maintaining perfect protection for everyone else. Found and fixed a critical vulnerability where the live agent was bypassing existing SSRF checks.

### Developer features

-   **Service-Oriented Architecture (SOA) Refactor**: Major architectural overhaul of the graph indexing system.
    -   Introduced `GraphSyncOrchestrator` to handle all background maintenance, vault event debouncing, and model lifecycle management.
    -   Refactored `GraphService` into a specialized, read-only facade that proxies queries to the worker, improving separation of concerns and testability.
    -   Consolidated model state persistence and worker configuration into the orchestrator.
-   **Red Team Repairs**: Addressed critical race conditions in `GraphSyncOrchestrator`, including event listener leaks, premature scan completion, and dropped mutations during config changes.
-   **Event Hygiene**: Namespaced all graph events (`graph:index-ready`) to prevent collisions and implemented strict event registration gating.
-   **Orphan Pruning**: Restored `pruneOrphans` logic to `scanAll` to ensure deleted files are removed from the index during full scans.
-   **Error Masking**: Implemented defensive `try/catch` facades in `GraphService` to gracefully handle worker restarts without throwing uncaught errors to the UI.
-   **SSRF protection**: Implemented strict URL validation in `UrlReaderTool` to prevent server-side request forgery (SSRF). The new `isExternalUrl` utility strictly blocks requests to local, private, and loopback IP addresses (ie `localhost`, `127.x`, `0.0.0.0`, `[::1]`) and cloud metadata services by default. Always blocks metadata services even when opt-in is enabled. Verified with a new comprehensive URL security test suite.
-   **Prompt injection hardening**: Replaced the `MarkdownRenderer` in the `ToolConfirmationModal` with a raw `<pre><code>` block. This prevents malicious content from hiding instructions using CSS (the "confused deputy" attack) by ensuring all markdown and HTML tags are visibly exposed to the user before confirmation. Removed associated `Component` lifecycle management to simplify the modal and prevent dead code.
-   **Worker promise leak fix**: Implemented a context-aware "Smart Timeout" for the embedding worker fetch proxy. It allows up to 15 minutes for large model asset downloads while maintaining a strict 30-second limit for standard API calls, preventing permanent memory leaks from hung requests without impacting operation on slow connections.
-   **Storage leak fix**: Resolved a hidden storage leak in `PersistenceManager` by removing the unused `wipeState` method.
-   **Atomic frontmatter preservation**: Refactored `FileTools.updateNote` to use a single, atomic `vault.process` operation. This fixes a critical race condition where frontmatter could be erased due to a stale `MetadataCache` and eliminates an inefficient "double-write" pattern. Verified with a new comprehensive atomic-consistency test suite.
-   **Path security hardening**: Implemented a robust path normalization and exclusion check in `ToolRegistry.ts`. This fixes a critical vulnerability where path traversal (ie `../`), extension bypasses, and rename operations could be used to access or modify files in excluded folders. Verified with a new comprehensive security test suite.
-   **Persistence Manager resilience**: Isolated volatile IndexedDB ("Hot Store") operations in `saveState`, `loadState`, `deleteState`, and `purgeAllData` with dedicated try/catch blocks. This prevents IndexedDB failures (eg QuotaExceeded or Private Browsing restrictions) from blocking critical file system operations or causing infinite re-index loops. Verified with a new resilience test suite.
-   Improved type safety in `PersistenceManager.loadState`.

## [6.0.2] - 2026-02-14

### User features

-   **Regex performance optimization**: Completely rewrote the `semanticSplit` function in the Indexer Worker to use index-scanning instead of a lazy-lookahead Regex. This eliminates a CPU-bound loop that caused the worker to freeze when indexing massively large markdown files (5MB+) lacking headers.
-   **Ghost node prevention**: Fixed a bug where file renames could result in "ghost nodes" and indexing drifts. The `onRename` handler now explicitly deletes the old path before enqueuing a re-index for the new path.
-   **Indexer schema hardening**: Resolved a schema leak in the Orama worker where undefined properties were being passed to the index, potentially causing hydration failures.

-   **Chunked batch updates**: Refactored `GraphService` to batch background file updates and `scanAll` indexing into chunks of 50 files or 5MB. This significantly reduces IPC overhead and prevents memory spikes.
-   **Active-file prioritisation**: Implemented a dual-timer strategy (30s for active, batched for background) to prioritise the current note while ensuring background syncs are efficient.
-   **Atomic tab switching**: Added safeguards to ensure pending active updates are downgraded to background batches during tab transitions, eliminating data loss.
-   **Ghost node prevention**: Fixed a critical edge case where renaming a file without altering its contents permanently dropped its text from the semantic index. File renames now automatically trigger a targeted background re-embed.

## [6.0.1] - 2026-02-13

### User features

-   **Explorer stability**: Fixed an issue where the "Similar notes" view would get stuck in a "Content drifted" display immediately after restarting Obsidian.

### Developer features

-   **Hot Store hydration fix**: Fixed a regression in `IndexerWorker.loadIndex` where the "slim" vault index was loaded instead of the full IndexedDB "Hot Store" index on startup, which caused all search results to return empty text excerpts.
-   **Drift recovery accuracy**: Corrected the `ResultHydrator.anchoredAlignment` sliding window algorithm to use exact chunk-length hashing rather than line-by-line hashing, allowing it to successfully recover drifted text.
-   **Repaint debouncing**: Added a 1-second debounce to the `index-updated` event listener in `SimilarNotesView` to efficiently batch UI repaints and prevent layout thrashing.

## [6.0.0] - 2026-02-12

### User features

-   **Large-vault power-up**: We've overhauled the engine to handle 10,000+ notes with ease. By eliminating memory spikes, the plugin is now rock-stable and responsive even in massive knowledge bases.
-   **Intelligent model switching**: You can now switch embedding models (eg between Local and Gemini) without losing your previous index. Each model maintains its own secure, isolated storage "shard", allowing for seamless transitions.
-   **Precise context awareness**: The Researcher assistant now uses exact token tracking for its "memory" across all Gemini and local models. This ensures more reliable answers and prevents unexpected cut-offs in long conversations.
-   **Mobile-ready semantic index ("Slim-Sync")**: Our new "Slim-Sync" strategy is a game-changer for mobile users. Your searchable index is now up to 90% smaller on disk, ensuring lightning-fast syncing across devices via Obsidian Sync or iCloud without devouring your storage.
-   **Amnesia-proof AI reasoning**: The Researcher assistant is now remarkably more reliable. Even after a plugin restart or on a newly synced device, it always maintains a deep "memory" of your vault for perfect context-aware answers.
-   **Advanced storage management**: A new "Storage" tab in Advanced settings lets you see which model indices are taking up space and allows you to prune inactive shards or fully reset your plugin data with one click.
-   **Unstoppable persistence**: The plugin now ensures your graph data is safely saved even when you exit Obsidian unexpectedly or during a heavy re-index, preventing data loss.
-   **Clearer model selection**: Updated model labels in settings to make it easier to distinguish between different Gemini versions and local models.
-   **Crisp relationship insights**: Discovering connections is now much cleaner. The "Similar notes" view now separates graph relationship metadata (eg "Sibling via Topic") from the note snippets, making it easier to see exactly why notes are linked.
-   **Instant startup stability**: Fixed a critical "startup crash" flaw, ensuring the plugin is ready to use the moment you open Obsidian.

### Developer features

-   **Model-specific sharding**: Implemented sharded storage in `PersistenceManager` to namespace graph and vector state by model hash and dimension, preventing cross-model data corruption.
-   **Native token tracking**: Refactored `ContextAssembler` and `SearchOrchestrator` to aggregate `tokenCount` directly from API usage metadata and worker outputs, replacing character-count heuristics.
-   **Precise RAG context**: Augmented file metadata with `tokenCount`, allowing the Researcher to estimate context relevance with perfect accuracy before reading files.
-   **IDB isolation (Split-brain fix)**: Separated IndexedDB namespacing for the Main-thread buffer (`orama_index_buffer_`) and Worker-thread hot store (`orama_index_`), eliminating split-brain collisions during background sync.
-   **Hybrid Slim-Sync architecture**: Implemented a "Hot/Cold" storage strategy. The full index is stored in IndexedDB for performance, while a "slim" (content-stripped) copy is synced to the vault for cross-device compatibility.
-   **Main-thread hydration**: Refactored `GraphService` to perform note content hydration on the main thread, overcoming worker memory limits and enabling RAG for stripped indices.
-   **Robust MessagePack decoding**: Implemented `decodeMulti` in persistence logic to handle multi-stage decoding for complex state objects.
-   **Memory-efficient serialization**: Eliminated memory spikes during index saving by replacing deep cloning with typed, iterative state hollowing.
-   **Standardized token estimation**: Replaced hardcoded math with `SEARCH_CONSTANTS.CHARS_PER_TOKEN_ESTIMATE` across all services, ensuring perfectly consistent context budgeting.
-   **Sharded storage integrity**: Fixed an IDB key collision in the indexing worker that was causing "split-brain" state issues during background sync.
-   **Markdown rendering fix**: Resolved the "Plugin is not passing Component in renderMarkdown" error by implementing internal `Component` lifecycles in modals.
-   **Automatic state migration**: Added logic to detect legacy `graph-state.msgpack` files and migrate them to the new sharded format.
-   **Updated dependency**: Updated `@google/genai` to `v1.41.0`.
-   **Enhanced test suite**: Added comprehensive integration tests for `GraphService` lifecycle and `PersistenceManager` storage sharding.

## [5.2.1] - 2026-02-11

### User features

### Developer features

## [5.2.0] - 2026-02-11

### User features

-   **Search performance overhaul**: Reduced agent response times by up to 50% by bypassing redundant reranking loops during tool execution.
-   **Local embedding stability**: Resolved CORS errors that occurred when using local models by ensuring correct service routing.
-   **Persistence stability**: Hardened state persistence using atomic-like binary operations in the `.vault-intelligence` folder, preventing data corruption during crashes or background synchronization conflicts.
-   **UI refinements**: Standardized visual highlighting for similarity scores and aligned action buttons with native Obsidian design tokens.
-   **Cleanup guide**: Added an [Uninstall and Cleanup](docs/how-to/uninstall-and-cleanup.md) guide for managing the plugin's data footprint.
-   **Redundant embedding prevention**: Reduced API usage by verifying file changes (via `mtime` and `size`) before requesting new embeddings.
-   **Indexing debounce**: Added per-file indexing delays (30s for active notes, 5s for background files) to optimize resource usage.
-   **Purge and reset**: Introduced a "Danger Zone" in Advanced settings with a button to fully reset or purge plugin data.
-   **Customizable chunk sizes**: Control how your notes are split for indexing. Added presets ranging from 256 for local models to 2048 for cloud-only English vaults.
-   **Robust stopword support**: Added intelligent stopword mapping for 30+ languages, including specific support for Chinese (Mandarin), Hindi (Indian), and Japanese.
-   **Deferred re-indexing**: Re-embeddings now wait until you close the settings dialog, allowing for multiple changes without redundant re-scans.
-   **Idempotent re-index queuing**: Reverting a setting back to its original value before closing the dialog now correctly cancels any pending re-index.
-   **High-visibility warnings**: Added prominent "yellow box" warnings for settings that require a full vault re-index, ensuring no surprises.
-   **Similar notes fix**: Resolved a race condition causing duplicate entries in the "Similar notes" view.
-   **Enhanced similarity intelligence**: The "Similar Notes" view now utilises a more robust hybrid scoring engine that prioritises conceptually linked topic siblings (Graph Neighbors) over pure text similarity (Vector matches) when the connection is strong.

### Developer features

-   **Deep search toggling**: Added a `deep` option to the `SearchOrchestrator.search` method to allow manual control over the "Analyst Loop" (Loop 2).
-   **Dynamic latency sizing**: Refactored `LATENCY_BUDGET_TOKENS` into a dynamic value calculated from a multiplier of the chunk size.
-   **Persistence hardening**: Fixed "Folder already exists" errors during startup by improving existence checks for the `.vault-intelligence` directory.
-   **Version baseline**: Set minimum required Obsidian version to `v1.5.0`.
-   **Standards codification**: Created `devs/ARCHITECTURE_AND_STANDARDS.md` and `devs/REFERENCE_LINKS.md` to formalize project architecture.
-   **Agent guardrails**: Configured `.gemini/GEMINI.md` to enforce architectural alignment across agent sessions.
-   **Documentation improvements**: Updated technical documentation to fix diagrams and ensure consistency with 2026 standards.
-   **Worker API enhancement**: Added a `getFileState` method to the background worker for efficient metadata retrieval.
-   **Robust scan logic**: Integrated file size and modification time checks into the `GraphService` scanner.
-   **Constants consolidation**: Centralized indexing delay constants in `GRAPH_CONSTANTS` and refactored settings to use them.
-   **Settings UI decoupling**: Refactored the Explorer settings to use local DOM refreshes instead of full tab reloads, preventing premature `hide()` hook execution.
-   **Synchronous re-index flags**: Optimized `GraphService` to update re-index state synchronously before configuration propagation, eliminating race conditions during modal closure.
-   **SOA Refactoring phase 1**: Decomposed monolithic logic in `ResearchChatView` and `SimilarNotesView` by delegating business operations to `AgentService` and `GraphService` respectively, following the "Humble View" pattern.
-   **Service Facade extension**: Expanded `GraphService` with `getGraphEnhancedSimilar` and `AgentService` with `reflexSearch` to provide high-level APIs for views and tool registries.
-   **Loop 1 search delegation**: Formally separated the "Reflex" (Loop 1) search from the reasoning loop by moving orchestrator interaction into `AgentService`.
-   **UI Architecture cleanup**: Removed tight coupling between `SimilarNotesView` and the embedding/vault management layers, resulting in a cleaner, more testable view component.

## [5.1.1] - 2026-02-06

### User features

-   **Fast Startup**: Optimized the plugin initialization process to load the application faster, even with large vaults.

## [5.1.0] - 2026-02-06

### User features

-   **Simplified advanced settings**: Removed obsolete GARS tuning and search expansion sliders that are no longer supported by the version 5 search architecture.
-   **Improved configuration documentation**: Added detailed descriptions for context tuning parameters (primary, supporting, and structural thresholds) in the documentation.
-   **Refined settings UI**: Improved spacing and layout in the Advanced settings tab for better readability.

### Developer features

-   **Scoring engine cleanup**: Removed unused GARS weight parameters and search expansion seeds/thresholds from settings and types to resolve scoring ambiguity.

## [5.0.0] - 2026-02-05

### User features

-   **Deep semantic intelligence**: The Researcher now understands the "hidden threads" between your notes. By automatically treating frontmatter properties like `topics`, `tags`, and `author` as semantic bridges, the agent can discover relevant context across your vault even when you haven't used explicit Wikilinks.
-   **Zero-noise Excalidraw integration**: Visual thinkers will notice a massive improvement in search quality. We've overhauled how drawing files are indexed, stripping away megabytes of internal JSON metadata while preserving actual text labels. This makes the index up to 99% smaller and eliminates "false positive" search results from drawing files.
-   **Precision similarity intelligence**: Ghost documents and empty tags no longer clutter your "Similar Notes" view. We've refined the similarity engine to strictly only show real, indexed notes with actual content, ensuring your connections are always meaningful.
-   **Intelligent auto-reindexing**: Changing your embedding model or search dimension now automatically triggers a vault re-scan. You no longer need to manually click "Re-index vault" to align your settings—the plugin ensures your semantic index is always consistent with your configuration.
-   **Deep-dive search recall**: Drastically increased the search re-ranking pool, enabling the Researcher to find complex "hidden threads" and nuanced narratives across even the largest vaults.
-   **Keyword match calibration**: Added a "Keyword match weight" slider to the Explorer settings. This allows you to fine-tune how aggressively the plugin normalises and weights keyword (BM25) results when blending them with vector similarity.
-   **Tuning control**: Added granular reset buttons to the Advanced Settings panel. You can now restore individual Search and Context thresholds to their default values or reset the entire section with a single click.

### Developer features

-   **Accurate similarity scoring**: Fixed an issue where keyword matches could produce impossible similarity percentages (like 3333%). Scoring is now properly normalized using a sigmoidal calibration function in `SearchOrchestrator` for a reliable 0-100% scale.
-   **Search Score Fix**: Fixed a critical bug in `SearchOrchestrator` where graph neighbor scores were being zeroed out. Neighbors now correctly retain their spread activation score.
-   **Graph Math Tuning**: Increased default `ACTIVATION` weight to 0.5 and optimized threshold defaults to ensure semantic siblings are reliably included in the researcher's context window.
-   **Architectural Refactoring**: Decomposed `AgentService` by delegating tool logic to a dedicated `ToolRegistry` and context preparation to `AgentService.prepareContext`.
-   **Humble View Pattern**: Refactored `ResearchChatView` to separate UI logic from business logic, improving testability and code organization.
-   **Magic Number Elimination**: Extracted indexing and search constants into `src/constants.ts` and moved calibration constants to user settings for better maintainability.

-   **Fixed index rebuild loop**: Resolved a persistent "Delete-after-Add" race condition where mismatching paths caused the index to rebuild on every startup.
-   **Strict path normalization**: Enforced consistent path canonicalization across all worker operations (`deleteFile`, `renameFile`, `pruneOrphans`).
-   **Orphan node pruning**: Automatically cleans up stale graph nodes during scans to match the vault state precisely.
-   **Alias map casing resolution**: Fixed a critical bug in alias resolution by ensuring case-insensitive mapping between topics and files.
-   **MessagePack serialization safety**: Hardened index persistence with a circularity-aware diagnostic suite and increased recursion depth for complex Orama trees.
-   **Chunking performance**: Implemented `maxPoolResults` and `recursiveCharacterSplitter` to improve semantic search granularity without polluting results with redundant fragments.
-   **Systemic Path Resolution**: Implemented global basename aliasing in `GraphService` to resolve "Ghost Nodes". Short-form file links (e.g. `[[Note]]`) now correctly resolve to their canonical full paths across the entire vault graph.
-   **Hybrid Explorer Search**: Updated the "Similar Notes" view to merge Vector Similarity (Content) with Graph Neighbors (Topics). This ensures conceptually related notes are displayed even if they don't share similar text.
-   **BM25 Score Normalization**: Implemented normalization for keyword results in `SearchOrchestrator` to prevent impossible high-similarity scores (>100%).
-   **Strict Neighbor Filtering**: Enhanced `getNeighbors` to filter nodes by `mtime > 0` and `size > 0`, ensuring only valid, non-empty indexed notes appear in similarity results.
-   **Forced Re-scan Logic**: Added automatic `scanAll(true)` trigger in `GraphService` upon critical settings changes (model/dimension) to ensure index consistency.
-   **Robust Path Resolution**: Refined wikilink resolution to correctly handle multi-extension files and prevent accidental `.md` suffixing on non-markdown assets.
-   **Property Sanitization**: Strip surrounding quotes from YAML/frontmatter values to prevent duplicate node creation for identical topics.
-   **Search Logic Overhaul**:
    -   **Asymmetric Embedding**: Implemented query-specific embedding headers (distinguishing `Query` vs `Document`) to strictly align with the embedding model's training objective. This significantly improves vector retrieval accuracy.
    -   **Fuzzy Search Integration**: Enabled Levenshtein distance matching (`tolerance: 2`) for keyword searches. The agent can now find notes even with typos (eg "storis" finds "stories") or morphological variations.
    -   **Deep Vector Recall**: Modified the vector search pipeline to bypass Orama's default strict cut-off. We now request _all_ semantic candidates (`similarity: 0.001`) and let our GARS re-ranker handle the filtering. This solves "empty result" issues for broad conceptual queries.
    -   **Permissive Hybrid Merging**: Configured keyword search to use a permissive recall threshold (`1.0`) combined with local score normalization. This ensures that a strong keyword match for one term (eg "cats") isn't discarded just because other terms in the query are missing.

## [4.3.1] - 2026-01-31

### User features

-   **Active tab context prioritisation**: The Researcher assistant now correctly identifies and prioritizes the document you are currently focused on. It also excludes "hidden" background tabs from its context, ensuring it only sees what you see.

### Developer features

## [4.3.0] - 2026-01-31

### User features

-   **Agentic file modification**: The Researcher is no longer read-only! It can now create notes, update existing files, and organize folders upon request (e.g., "Create a summary of this chat in a new note").
-   **Human-in-the-loop security**: All write operations trigger a "Trust but Verify" confirmation modal, showing you exactly what the agent wants to change (including diffs for updates) before any data is touched.
-   **Granular write control**: A global "Enable agent write access" setting (default: off) plus a per-chat toggle gives you precise control over when the agent is allowed to modify your vault.
-   **Language support**: The Research Assistant now speaks your language! Choose from a list of presets or enter any custom IETF BCP 47 language code (eg `fr-FR`). The `{{LANGUAGE}}` placeholder in system prompts is automatically replaced with your choice.
-   **Transient model switching**: Added a model selection dropdown to the Research Chat header, allowing you to temporarily switch models for specific queries without changing global settings.
-   **On-the-fly capability toggling**: Added a toggle to the Research Chat header to enable or disable the computational solver for the current session.
-   **Improved UI stability**: Fixed a race condition in the chat interface that caused duplicated messages during rapid "Thinking" updates. The "Thinking" indicator now appears instantly for better feedback.
-   **"What's New" splash screen**: A beautiful new walkthrough modal that automatically displays release notes after a plugin update, keeping you informed of the latest capabilities.
-   **Auto-updating prompts**: System instructions now default to a "managed" state, allowing you to automatically receive improvements to the default persona while still retaining the ability to override them with custom prompts.
-   **"Other" language input**: Selecting "Other" in the language dropdown now immediately reveals a text input for custom language codes, ensuring you can use any language supported by the model.
-   **System prompt reset**: Added a specific "Reset" button for system instructions to easily revert to the default managed prompt.
-   **"Fetch or Fallback" release notes**: Implemented a resilient fetching system that retrieves rich release notes (including images) directly from the GitHub API, with a graceful fallback to a manual link if you are offline.
-   **Integrated documentation**: Added direct links to the official VitePress documentation across all settings sections. Each tab now includes section-specific anchors to help users find relevant help articles instantly.
-   **Responsive chat header**: The Research Chat controls now wrap gracefully to ensure usability even in narrow sidebars.
-   **"Show release notes" command**: A new command to manually open the release notes modal at any time if you want to revisit the latest changes.
-   **Stable model aliases**: Updated all default model IDs to use the newest latest aliases (ie gemini-flash-latest), ensuring the plugin always points to the frontier versions.
-   **Session reset**: New reset button in the Research Chat header to quickly revert session settings to your global defaults.
-   **Sponsor button**: Added a prominent Sponsor button to the release notes modal, styled with GitHub's signature pink outline and dynamically linked to the project's funding configuration.
-   **Improved settings visibility**: Refined the placement of documentation links, moving them into subheadings and under section headers for better accessibility and a cleaner UI.
-   **Improved documentation clarity**: Clarified API key storage security and ensured consistent British English usage throughout the configuration guide.

### Developer features

-   **FileTools architecture**: Implemented a dedicated FileTools class to encapsulate safe filesystem operations (createNote, updateNote, renameNote) with recursive folder creation and path normalization.
-   **Strict content sanitization**: Added a robust sanitization pipeline that aggressively strips YAML frontmatter from agent-generated content to prevent metadata corruption.
-   **Link-aware renaming**: The rename_note tool utilizes app.fileManager.renameFile, ensuring Obsidian automatically updates all wikilinks pointing to the moved file.
-   **Promise-based modal pattern**: Refactored ToolConfirmationModal to use a static async open() pattern, allowing the Agent's execution loop to pause and await user interaction naturally without complex event listeners.
-   **Dynamic funding resolution**: Implemented a runtime parser for `.github/FUNDING.yml` that automatically synchronizes the sponsor link without requiring manual code updates.
-   **Per-request agent overrides**: Refactored the AgentService and GeminiService to support optional overrides for model selection and tool enablement inside the Research Chat.
-   **Interactive model ID tooltips**: Restored tooltips in the Research Chat model selection dropdown to match the behaviour in the main settings.
-   **Version upgrade tracking**: Added a previousVersion field to the plugin settings to reliably detect and trigger update-specific UI workflows.
-   **Responsive walkthrough UI**: Developed a dedicated `ReleaseNotesModal` using Obsidian's `MarkdownRenderer` and future-proofed it with responsive sizing units and native design tokens.
-   **Centralized documentation URLs**: Introduced a structured `DOCUMENTATION_URLS` object in `constants.ts` to manage all external documentation links and anchors in one place. Refactored to follow DRY principles by using hierarchical constants for base and configuration paths.
-   **Centralized UI strings**: Refactored the core plugin to use a centralized `UI_STRINGS` constant for all human-readable labels, icons, and tooltips, improving maintainability and consistency.
-   **Enhanced API documentation**: Fully synchronized the internal `WorkerAPI` developer documentation with the current implementation and corrected architectural diagrams.
-   **Improved JSDoc coverage**: Added detailed inline documentation for core lifecycle methods and service orchestrators to improve developer experience and code readability.
-   **Expanded linting suite**: Integrated `stylelint`, `secretlint`, and `markdownlint-cli2` into the CI workflow to ensure high standards for CSS, security, and documentation.
-   **Code organization enforcement**: Added `eslint-plugin-perfectionist` to maintain consistent import sorting and object key ordering.
-   **Robust utility refactoring**: Improved the `isSafeUrl` utility with stricter domain validation to prevent potential security regressions in external requests.

## [4.2.0] - 2026-01-27

### User features

-   **High-performance graph storage**: Migrated graph and search index storage to MessagePack binary format. This results in up to 80% reduction in file size for large vaults and significantly faster plugin startup times.
-   **Improved disk longevity**: Increased auto-save debounce to 30 seconds and implemented a smart "force-save" on plugin shutdown, drastically reducing unnecessary disk writes without risking data loss.
-   **Automated privacy protection**: The plugin now automatically manages a nested `.gitignore` for its generated data directory, ensuring large binary index files are never accidentally committed to your repository.
-   **Semantic icons**: Updated the ribbon and menu icons to be more descriptive. The researcher now uses a "Message Circle", the Explorer uses a "Grid", and the main ribbon uses a "Brain Circuit".
-   **Thinking indicator**: Added a visual pulsing indicator to the chat interface so you know when the agent is "thinking" about your request.

### Developer features

-   **Worker-side serialization**: Offloaded MessagePack encoding and vector optimization to a background worker to eliminate UI thread latency during state persistence.
-   **Vector packing optimization**: Implemented in-memory casting of embedding arrays to `Float32Array` before serialization, leveraging MessagePack's native binary encoding for near-ideal size efficiency.
-   **Defensive binary I/O**: Added buffer-aware slicing to ensure strictly-sized binary writes, preventing file corruption from encoder over-allocation.

## [4.1.1] - 2026-01-27

### Developer features

-   Service routing delegation: Fixed an issue where the "force re-download" button was inactive by implementing proper method delegation in the `RoutingEmbeddingService` wrapper, allowing the UI to access the underlying local service instance.

## [4.1.0] - 2026-01-26

### User features

-   **Configurable context engine**: Introduced a new "Search and context tuning" section in Advanced Settings, allowing users to fine-tune the GARS algorithm and context assembly.
-   **Structural context pruning**: Implemented intelligent filtering that automatically skips low-relevance results. This restores a clean "3-5 relevant notes" context feel even when search finds dozens of matches.
-   **Adjustable relevance thresholds**: Users can now tune the Supporting (snippets) and Structural (headers) thresholds to balance detail vs prompt noise.
-   **Search expansion control**: Added a slider to control how many top results trigger graph neighbor expansion, preventing worker congestion on vague queries.
-   **Expansion score floor**: Implemented an absolute score safety guard that prevents expanding neighbors for weak/low-confidence search matches.

### Developer features

-   **Precision-tuned GARS**: Refined the Graph-Augmented Relevance Score with better spreading activation weights (0.25) and dynamic decay controls.
-   **Batch metadata optimization**: Context assembly now uses a single high-efficiency worker call to fetch headers and titles for all results, reducing latency by 95% in large vaults.
-   **Context structural cap**: Implemented a hard safety cap for structural (header-only) documents to ensure the agent is never overwhelmed by peripheral metadata.
-   **Zero-latency I/O**: Migrated all context file reading to `app.vault.cachedRead` for near-instant assembly from memory.
-   **Magic number elimination**: Centralized all internal search and context constants into `src/constants.ts` and exposed them via settings.
-   **Domination prevention**: Reduced the single-document soft limit to 10% of total budget to ensure a more diverse context window.

## [4.0.1] - 2026-01-26

### User features

### Developer features

## [4.0.0] - 2026-01-25

### User features

-   **GARS tuning**: Users can now precisely adjust the similarity, centrality, and activation weights in settings to fine-tune how the Research Assistant ranks notes.
-   **Graph & ontology awareness**: The Research Assistant now understands vault hierarchy through a new topic sibling traversal algorithm, finding related notes even if they are not directly linked.
-   **Improved hybrid search**: Combined vector and graph analysis into a unified scoring system (GARS) for more relevant search results.
-   **Adaptive context assembler**: Implemented an "Accordion" strategy that packs more context into the AI memory by intelligently switching between full text, snippets, and metadata based on relevance.
-   **Comprehensive documentation**: Added a new user guide for the Researcher and a deep technical specification for developers.
-   **Improved error feedback**: The Research Assistant and settings now provide friendly, actionable messages for authentication issues (eg "Invalid API key") instead of technical status codes or generic apologies.
-   **Reliable indexing alerts**: Background vault indexing now correctly reports critical failures (like expired API keys) to the user interface, preventing silent failures during re-indexing.
-   **Context transparency**: The Research Assistant now displays a collapsible list of all "Context Documents" used to generate the answer (Resolves #59).
-   **Interactive references**: Context documents in the chat reference list are clickable (to open the note) and draggable (to insert a link into other notes).
-   **Dynamic model fetching**: The plugin now dynamically retrieves available Gemini models from the Google API, ensuring support for the latest model versions without plugin updates.
-   **Smart model caching**: Added configurable caching for the Gemini model list to ensure a snappy settings experience while keeping the list fresh.
-   **Instant connection**: Providing a valid Gemini API key now immediately triggers a model fetch and enables model dropdowns without needing a plugin restart.
-   **Model tooltips**: Added hover tooltips to all model dropdowns showing the raw Gemini model ID for advanced users.
-   **Improved model sorting**: Model lists are now intelligently sorted to prioritize the latest Gemini versions (eg Gemini 3.0 and 2.5 families).
-   **Refined model lists**: Cleaned up dropdown menus by excluding experimental and device-bound (Nano) models by default.
-   **Grounding optimization**: Specifically restricted grounding models to Flash and Lite variants for the best balance of speed and cost during web search workflows.
-   **Model list debugging**: Added a "Log items" utility in the Developer section to print the raw Gemini API response to the console, with automatic fresh fetch if data is missing.
-   **Dynamic budget scaling**: Context budgets now automatically adjust when switching models to maintain a consistent capacity ratio.
-   **Tabbed settings interface**: Refactored the settings UI into a clean, tabbed layout (Connection, Researcher, Explorer, Gardener, and Advanced).
-   **Improved settings architecture**: Centralized tab rendering logic and standardized agent sections using a unified `SettingsTabContext`.
-   **Proportional reset buttons**: Added "Reset to default ratio" buttons to context budgets, restoring them to sensible baselines (20% for chat, 10% for gardener) based on the current model's limit.
-   **Persistent debugging**: Updated the model registry to persist raw API responses in local storage for a more reliable troubleshooting experience across restarts.
-   **UI layout optimization**: Moved the Gardener model selection to sit directly above its corresponding budget setting for a more intuitive configuration flow.

### Developer features

-   **GARS mathematical model**: Formalized the graph-augmented relevance score calculation in `ScoringStrategy.ts`.
-   **Dynamic ontology config**: Propagated `ontologyPath` settings to the background worker to ensure traversal logic respects custom folder structures.
-   **Shadow graph specification**: Created a deep technical document (`devs/shadow-graph-technical.md`) covering architecture, pipelines, and algorithms.
-   **UI standardization**: Refined settings labels and messages to strictly follow sentence case for a more native feel.
-   **Critical error propagation**: Updated the Indexer Web Worker to explicitly re-throw authentication and API errors back to the main thread.
-   **Throwing model discovery**: Enhanced `ModelRegistry.fetchModels` with an optional `throwOnError` flag to allow UI-driven error handling during model refreshes.
-   **Security hardening**: Removed a leaked API key from the test suite and replaced it with a safe dummy string.
-   **UI compliance**: Standardized interactive notices to use strict sentence case in accordance with Obsidian UI guidelines.
-   **Lazy loading implementation**: High-performance settings rendering that only loads section content when its tab is first activated.
-   **Ontology robustness**: Fixed a console error that occurred at startup if ontology folders or files already existed. The plugin now handles existing structures silently and gracefully.
-   **Internal storage migration**: Refactored the `ModelRegistry` to use Obsidian's vault-specific `loadLocalStorage` and `saveLocalStorage` for persistent model caching.
-   **Robust storage interfaces**: Defined the `InternalApp` and `InternalPlugin` interfaces to eliminate `any` casts and ensure strict type safety when accessing internal Obsidian settings.
-   **UI auto-refresh**: Implemented a reactive settings refresh mechanism that updates the UI automatically when background model discovery completes.
-   **Standardized logging**: Refactored model registry and settings logic to use the project's central `logger` utility, removing direct `console` calls.
-   **Concurrency protection**: Added fetching locks to prevent redundant API calls during rapid UI refreshes or plugin re-initialization.
-   **Settings sanitization**: Implemented a boot-time sanitization pass that validates and caps saved context budgets against model-specific limits to prevent configuration corruption.
-   **UI architecture**: Decoupled developer-focused controls into a dedicated `Developer` settings section.
-   **Constant centralization**: Refactored view types, sanitization limits, and model ranking scores into `src/constants.ts` to improve maintainability and eliminate magic numbers.
-   **Architectural documentation**: Enhanced `devs/ARCHITECTURE.md` with detailed Mermaid.js diagrams for Agent control flows and Model selection logic.
-   **Service safety**: Replaced unsafe non-null assertions in `LocalEmbeddingService` with defensive checks to ensure stable task dequeuing.
-   **Service documentation**: Improved JSDoc coverage for core services including `OntologyService`, `GardenerService`, and `SearchOrchestrator` to improve maintainability.
-   **Security masking**: Implemented a recursive masking utility to prevent plaintext API keys from being leaked in developer console debug logs (eg when updating worker configurations).

## [2.2.0] - 2026-01-22

### User features

-   **Multilingual @ Mentions**: Full support for Unicode characters (Korean, Japanese, e.g. Korean `가`) in the `@` mention suggestion box (Resolves #60).
-   **Improved @ Search**: The suggestion box now remains open during selection even when typing spaces or punctuation, allowing easier multi-word file matching.
-   **Recursive Directory Context**: Mentioning a folder with `@` now recursively includes all Markdown files within that directory, ranked by semantic similarity to your query (Resolves #48).
-   **Context-Aware Chat**: The Researcher now automatically includes all visible Markdown files as context when asking questions like "What's this about?". You can now chat with your open notes without needing explicit `@` mentions.
-   **Prioritized @ Suggestions**: The suggestion box now ranks currently visible files at the top of the list, ensuring your active workspace is always easy to reference.
-   **Native Suggestion UI**: Restored native Obsidian icons and improved the suggestion layout for a more premium, integrated feel.
-   **Helpful Chat Guidance**: Added a helpful hint to the chat input and updated system instructions to guide users on using `@` mentions and implicit context.

### Developer features

-   **Robust Context Resolution**: Updated `ResearchChatView` to use `getAbstractFileByPath` for reliable file and folder resolution.
-   **Context Safety**: Implemented explicit context budgeting for recursive folder expansions. The agent now prioritizes relevant files using similarity-based ranking and respects the user's `contextWindowTokens` setting.
-   **Constant Centralization**: Refactored context budget calculations to use centralized `SEARCH_CONSTANTS` for better maintainability.

## [2.1.0] - 2026-01-22

### User features

-   **Folder suggestion in settings**: Introduced an autocomplete folder selector for "Ontology path", "Gardener plans path", and "Excluded folders", making it easier to configure the plugin without manual typing.
-   **Improved excluded folders management**: Redesigned the "Excluded folders" setting into a dynamic list view. You can now easily search for folders to ignore and remove them with a single click.
-   **System instruction reset**: Added a "Reset" button to the advanced settings to easily restore the default agent behaviour and persona.

### Developer features

-   **Reusable folder suggest component**: Implemented `FolderSuggest` (extending `AbstractInputSuggest`) for consistent folder selection across the plugin UI.
-   **Settings refresh utility**: Added a helper to programmatically refresh the Obsidian settings tab, ensuring the UI stays in sync after automated updates.

## [2.0.1] - 2026-01-20

### User features

-   **Unified agentic terminology**: Standardized all major features under a role-based naming convention: **Researcher** for chat and reasoning, **Gardener** for vault hygiene and ontology management, and **Explorer** for similarity search and graph discovery.
-   **Gardener agent for vault hygiene**: Introduced a proactive agent that analyses note metadata and suggests improvements based on a shared ontology. It operates on a "plan-review-apply" model to ensure user oversight and safety.
-   **Centralized ontology management**: Established a formal directory structure (`Concepts`, `Entities`, `MOCs`) and an `Instructions.md` file to guide AI classification, ensuring consistent naming and tagging across the vault.
-   **Interactive hygiene plans**: Refactored the Gardener's output into an interactive markdown interface. Users can now review, select, and apply specific metadata changes directly from the plan note.
-   **Background indexing**: All vector indexing and graph relationship analysis has been offloaded to a dedicated web worker, ensuring the main thread remains responsive even during large vault operations.
-   **High-recall similarity search**: Significantly improved the "similar notes" recall by bypassing Orama's default 80% similarity threshold. You can now see notes with lower similarity scores (down to 1% or whatever your settings specify).
-   **Seamless provider switching**: Fixed a bug where switching between local and Gemini embedding providers would cause "unauthorized access" errors. The plugin now dynamically routes requests to the correct engine instantly.
-   **Model selector dropdowns**: Replaced manual text fields with intuitive dropdown menus for chat, grounding, and code models, pre-populated with the latest Gemini models.
-   **Custom model support**: Added "custom" options for all model categories, providing full control for power users to use specialized or experimental model IDs.
-   **Local model management**: Standardized selection for local embedding models with automatic dimension validation and a new "force re-download" utility for easier troubleshooting.
-   **Improved synchronization**: Refined the indexing engine to detect changes in file size and modification time, ensuring search results are always accurate.
-   **Default code execution**: Changed the default setting for "enable code execution" from **off** to **on**, enabling the computational solver (Python execution) by default for all new installations.

### Developers

-   **Agent service refactoring**: Decomposed the monolithic `AgentService` into specialized `SearchOrchestrator` and `ContextAssembler` components to improve maintainability and allow for independent unit testing.
-   **Safe metadata management**: Implemented a `MetadataManager` service to centralize frontmatter updates, using atomic file operations to prevent race conditions during automated vault maintenance.
-   **Shadow graph infrastructure**: Integrated `graphology` within the indexer worker to track note relationships and wikilinks alongside vector embeddings.
-   **Async indexer worker**: Implemented a Comlink-powered background indexer that manages an Orama vector store and a relationship graph concurrently.
-   **Dynamic routing service**: Implemented `RoutingEmbeddingService` to handle multi-provider delegation, decoupling the graph indexing logic from specific embedding implementations.
-   **Index safety and model tracking**: Enhanced index persistence to track specific embedding model IDs. The plugin now automatically triggers a full re-index if the model is changed, even if dimensions are the same, preventing data corruption.
-   **Strict type safety**: Fully refactored the background worker to eliminate all `any` casts and `eslint-disable` comments, using Orama's native `RawData` types for robust state handling.
-   **Worker robustness**: Implemented a 4-stage stability fallback (Threads -> 1 thread -> No SIMD -> Circuit Breaker) and improved lifecycle management with `fullReset` capabilities.
-   **Boot grace period**: Added a proactive detector that triggers stable modes immediately if the worker crashes within 10 seconds of startup.
-   **Enhanced diagnostics**: Improved worker-side logging for "empty file" scenarios and Orama state migration to help diagnose indexing coverage.
-   **Model hygiene**: Added a `quantized` flag to the `ModelRegistry` to support loading unquantized models (like Potion-8M) and implemented worker-side event loop yielding to prevent 60s timeouts on large files.
-   **Stable mode persistence**: Automatically updates and saves plugin settings when stable modes are triggered to prevent repeat crashes in future sessions.

## [1.5.0] - 2026-01-10

### User features

#### Sovereign intelligence (local + offline)

-   **Zero data leakage:** You can now switch the embedding provider to `Local` in settings. This downloads an open-source model (like _Nomic-Embed_ or _Potion-8M_) to your device, allowing you to index and search your vault without data ever leaving your machine.
-   **Cost savings:** "Similar Notes" and search now work completely free, without consuming your Gemini API quota.

#### Efficiency

-   **Smart indexing:** The plugin now intelligently waits 5 seconds after you stop typing before active re-indexing. This prevents "spamming" the Gemini API with partial edits, significantly reducing your token usage and billing costs.

### Developers

-   **Transformers.js Integration:** Implemented a dedicated Web Worker using `@xenova/transformers` to run ONNX models inside the plugin environment.
-   **Fetch Proxy:** Created a message-passing proxy to route worker network requests through the main process, bypassing strict CORS/CSP policies and sanitizing headers to prevent 401 errors from Hugging Face.
-   **Debounce Refactor:** Consolidated all indexing triggers into a single `VectorStore.requestIndex` method with a `Map<FilePath, Timer>` registry. This prevents race conditions and eliminates redundant "double-debouncing".
-   **Type Safety:** Fixed critical `Float32Array` buffer detachment issues (`copyWithin` errors) during vector storage resizing.
-   **Fine-Tuning:** Added dedicated settings for `queueDelayMs` and `embeddingThreads` to fine-tune performance on different hardware.
-   **Fixed InteliSense errors** in Visual Studio Code. No user impact, but it makes the developer happy. [PR44](https://github.com/cybaea/obsidian-vault-intelligence/pull/44)

## [1.4.0] - 2026-01-03

### Added

-   **Computational solver:** The agent can now write and execute Python code to analyse data from your vault (e.g., _"Read @Monthly Expenses and forecast next month's spend"_).
-   **Settings:** New **Enable code execution** toggle for the Computational Solver above(Default: Off) and corresponding **Code model** selector in the Models tab.
-   **Settings:** New **Context window budget** setting (Default: 200,000 tokens). This allows users to control how much "memory" the agent uses per request, balancing deep context against API rate limits.

### Changed

-   **Settings restructure**:
    -   Settings restructured into logical functional groups (Researcher, Explorer, Gardener).
    -   Models selection moved directly into relevant agent sections.
    -   "Researcher" section now includes chat model, system instructions, and grounding settings.
    -   "Explorer" section consolidates embedding provider, model, and similarity settings.
    -   "Gardener" section (formerly Ontology) now groups hygiene and maintenance settings.
    -   "Advanced" section focused on system performance and technical tuning.
    -   Re-index vault and Refresh model list buttons moved to more contextual locations.
-   **Context engine:** Replaced the static 50,000-character limit per note with a "Greedy Packing" strategy. The agent now reads entire documents whenever the token budget allows, **significantly improving** its ability to understand long reports and avoiding arbitrary cut-offs.

### Developers

-   **Dynamic tools:** Updated `AgentService` to dynamically construct the `tools` array at runtime. This resolves an issue where conditional tools (like the solver) were defined but not correctly passed to the model if disabled.
-   **Response Parsing:** Refactored `GeminiService` to manually parse multi-part responses (`text`, `executableCode`, `codeExecutionResult`), resolving SDK warnings about mixed content types.
-   **Context Limits:** Removed hardcoded `MAX_TOTAL_CONTEXT` constants. Context limits are now calculated dynamically based on the user's `contextWindowTokens` setting.
-   **System Prompt:** Updated the default system prompt to include specific instructions on when and how to utilize the `computational_solver` tool.

## Older versions

Older changes can be found in the repository's [GitHub releases](https://github.com/cybaea/obsidian-vault-intelligence/releases).
