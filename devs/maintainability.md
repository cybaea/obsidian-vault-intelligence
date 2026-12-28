# Best Practices for Maintainable Obsidian Plugins

This document outlines key strategies and patterns to ensure the long-term maintainability of Obsidian plugins. It focuses on reducing technical debt, managing complexity, and ensuring the plugin remains robust as the Obsidian API and user requirements evolve.

## 1. Code Structure & Organization

### Separation of Concerns

*   **Services vs. UI:** Keep business logic (e.g., embedding generation, vector storage) completely separate from UI code (Views, Modals). Services should not import UI components.
*   **Workers:** Offload heavy computational tasks (like embedding generation) to Web Workers to prevent freezing the Obsidian UI.
*   **Dependency Injection:** Pass dependencies (like `App`, `Settings`, or `IReasoningClient`) into classes via their constructor rather than relying on global state. This makes unit testing easier.
*   **Provider Abstraction:** Never couple business logic to a specific AI SDK (eg `@google/genai`). Use the `IModelProvider`, `IReasoningClient`, and `IEmbeddingClient` interfaces to ensure the system can support new LLM backends without refactoring orchestrators.

### Constants & Configuration

*   **No Magic Numbers:** Never use hardcoded numbers or strings in logic code.
    *   **Bad:** `if (score > 0.85) ...`
    *   **Good:** `if (score > CONSTANTS.SEARCH.STRICT_MATCH_THRESHOLD) ...`
*   **User Configurable:** If a value might change based on user preference or hardware capability (e.g., timeout durations, cache sizes, model parameters), expose it in `Settings`.
*   **Centralized Constants:** For values that are not user-configurable but might need tuning (e.g., internal buffer sizes), store them in a dedicated `constants.ts` file.

## 2. State & Data Management

### File System Interaction

*   **Robust Change Detection:** relying solely on `mtime` (modified time) can be risky with sync tools (Git, Obsidian Sync) that might preserve timestamps.
    *   **Recommendation:** Use `mtime` AND `size` for quick checks. For critical data integrity, consider storing a content hash (CRC32 or simple hash) in your index.
*   **Deboucing:** When listening to `vault.on('modify')`, always debounce updates. Users often save frequently or plugins auto-save, triggering multiple events.
*   **Atomic Writes:** When saving data (like a vector index), write to a temporary file first and then rename it to the target filename to prevent corruption during crashes.

### API & Network

*   **Typed Responses:** Always type API responses. Do not rely on `any`.
*   **Status Codes:** Check HTTP status codes as numbers (e.g., `res.status === 429`), not by parsing error strings.
*   **Backoff & Retry:** Implement exponential backoff for all network requests.
*   **Centralized Fetching:** Wrap `requestUrl` or `fetch` in a unified service to handle headers, timeouts, and error logging consistently.

## 3. Future Proofing

### Model & API Independence

*   **Model Agnostic:** Design your system to handle multiple models. File extensions, context window sizes, and dimension capabilities should be dynamic properties of a `Model` object, not hardcoded in the logic.
*   **Dynamic Resources:** Avoid hardcoding versions or URLs for external scripts (like CDNs). Define these in a configuration object that can be updated easily or even fetched from a remote "latest versions" file if appropriate.

### Clean Code

*   **Linting:** Enforce strict TypeScript rules (no `any`). Use ESLint with specific rules for Obsidian (e.g., `no-process-env`).
*   **Comments:** Comment _why_ a complex logic exists, not just what it does.
*   **Logging:** Use a logger wrapper that can be toggled to different verbosity levels by the user.

## 4. Specific Patterns for This Plugin

### Search Logic & Scoring Strategy

Complex heuristic scoring is isolated in the `ScoringStrategy.ts` class.

*   **Modular Heuristics:** Match types (Title, Exact Body, Fuzzy Bag-of-Words) are calculated via dedicated methods.
*   **Tuning:** Weights and thresholds for these heuristics are stored in `src/constants.ts` under `SEARCH_CONSTANTS`.
*   **Hybrid Boosting:** Merging vector and keyword results uses `ScoringStrategy.boostHybridResult()` to ensure consistent logic across the search pipeline.

### Embeddings & Vector Storage

*   **Robust Change Detection:** `VectorStore.ts` checks both `mtime` and `size` to detect file modifications, ensuring parity with sync tools.
*   **Dimensions:** Always read `dimensions` from the `IEmbeddingClient` or the `VectorIndex`, never hardcode.
*   **Backoff:** Network failures (especially HTTP 429) trigger a centralized backoff in `VectorStore.ts` using `EMBEDDING_CONSTANTS.BACKOFF_DELAY_MS`.

### Centralized Configuration

*   **`src/constants.ts`:** Holds all internal "magic numbers" (timeouts, character budgets, scoring weights).
*   **`src/services/ModelRegistry.ts`:** Acts as the single source of truth for supported AI models and their capabilities (dimensions, provider).
*   **Worker Injection:** CDN URLs and versions for Web Workers are injected from `WORKER_CONSTANTS` at runtime, avoiding hardcoded strings in the worker scripts.

### Dependency Locking & Version Synchronization

Special care must be taken with hybrid dependencies like `@xenova/transformers`, which require local NPM packages to be in sync with remote WASM/CDN assets.

*   **Pinned Versions:** Always use exact versions (no `^` or `~`) in `package.json` for libraries that fetch remote assets for specialized environments (e.g., workers).
*   **Three-Way Validation:** We use `scripts/validate-dependencies.cjs` to ensure:
    1.  `package.json` matches the installed `node_modules`.
    2.  `src/constants.ts` (`WASM_VERSION` and `WASM_CDN_URL`) matches `package.json`.
    3.  The remote CDN assets are reachable and correctly versioned.
*   **No orphaned overrides:** every `overrides` key must name a package that some dependency chain requests (`npm run test` enforces this via `tests/dependencies/package-overrides.test.ts`). Retire a pin when its parent un-pins, because an override with no installed target protects nothing while still reading as a security pin.
*   **Known peer drift, docs toolchain:** `vitepress-plugin-mermaid` 2.0.17, unchanged since September 2024, declares `mermaid: "10 || 11"` while the root and the lint engine both use 13.0.0, so `npm ls mermaid` exits 1 with `ELSPROBLEMS`. It is dev-only and the two calls the plugin makes still exist in 13, so leave it loud: a mermaid override would assert untested compatibility and hide the release that fixes it. Clear it by taking the grouped Renovate bump once a plugin release admits 13; `npm ls mermaid` exiting 0 is the test.
*   **Config discovery is per directory, and the name decides the merge model:** every tool in `npm run lint` finds its own configuration by walking the tree, so a config committed in a subdirectory is code the gate imports. ESLint 10 resolves the nearest `eslint.config.*` per file tree before any rule runs, and the eslintrc names are gone. `markdownlint-cli2` accepts `.markdownlint-cli2.*` and `.markdownlint.*` in `jsonc`, `json`, `yaml`, `yml`, `cjs` and `mjs`, including a prefixed name such as `example.markdownlint-cli2.jsonc`, and never reads `package.json`. stylelint searches with cosmiconfig and takes `package.json` first, then `.stylelintrc*`, then `.config/stylelintrc*` (the basename without the dot), then `stylelint.config.*`, in each of `json`, `yaml`, `yml`, `js`, `ts`, `cjs` and `mjs`. mermaid-lint reads `package.json`'s `mermaidLint`, then `.mermaidlintrc`, then `.mermaidlintrc.json`, then the JavaScript names. secretlint searches upward from the working directory but not above the repository root, so a `$HOME/.secretlintrc.js` is outside the guard's reach. Precedence matters twice over for markdownlint: a nearer `.markdownlint-cli2.jsonc` merges with the root config, so an explicit ancestor value survives a nested `default` flip and a nearer `MD013: true` re-enables a rule the root disabled, while a nearer `.markdownlint.json` replaces the root's rule values with engine defaults. The same one-line edit means two different things in two names, which is why the guard freezes whole files rather than reasoning about precedence.
*   **What the gate config guard enforces, and when:** `.gate-config.json` is the single source of truth for three consumers. `scripts/lint-security.mjs` runs first in `npm run lint`, before ESLint can import a nested config, and fails on any path in the `git ls-files -o -c --exclude-standard` inventory whose name belongs to one of the seven config families outside the five committed files (`.gate-config.json` lists both), and on any `package.json` at any depth carrying a `stylelint`, `secretlint` or `mermaidLint` key. That is the pre-execution half. `tests/dependencies/gate-config.test.ts` is the post-execution half: it reads the same inventory and freezes `.markdownlint-cli2.jsonc`, `.stylelintrc.json`, `.secretlintrc.json` and `.mermaidlintrc.json` whole against literals in the test, because a per-key pin cannot see inside `config`, where one `"default": false` silences every rule the file does not name. An intentional rule change edits the literal, the cost the `ignores` pin already pays. `eslint.config.mts` is source, not data: it is one of the five allowed paths and cannot be frozen. The review screen is the human gate and it runs before `npm ci`: `.agents/workflows/review-pr.md` greps the diff for every family token unanchored, so a nested `devs/.markdownlint.cjs` or `.config/stylelintrc.mjs` is surfaced.
*   **The residual the guard cannot cover:** a config inside a gitignored directory that the globs still sweep executes today — measured for `coverage/.markdownlint-cli2.cjs` and `coverage/.stylelintrc.json`, and stylelint's `ignoreFiles: ["coverage/**"]` does not stop the load. A pull request cannot reach it, because adding a file there needs a force-add and a force-added file is an index entry the inventory lists, so the exposure is a local machine. Do not read the guard as a promise it cannot keep.
*   **Update Flow:** To upgrade `@xenova/transformers`:
    1.  Simply run `npm run upgrade-transformers`. This script will:
        *   Fetch the latest version from NPM.
        *   Update `package.json` and `src/constants.ts` automatically.
        *   Run `npm install`.
        *   Verify CDN reachability and code sync.
    2.  Review the changes and commit.

## 5. Maintenance Checklist (Annual/Per-Update)

*   [ ] Run `node scripts/validate-dependencies.cjs` to ensure version parity.
*   [ ] Review `manifest.json` `minAppVersion`.
*   [ ] Audit dependencies (npm audit).
*   [ ] Check for deprecated Obsidian API usage.
*   [ ] Review all `TODO` and `FIXME` comments.
