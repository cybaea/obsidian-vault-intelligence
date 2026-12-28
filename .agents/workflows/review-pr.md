---
name: review-pr
description: Carefully review, research, and verify a Renovate dependency pull request.
---

1. Check for uncommitted changes and switch to the PR branch

   > [!IMPORTANT]
   > Replace `<PR_NUMBER>` in the command below with the actual number provided by the user (e.g., if user types `/review-pr 101`, replace `<PR_NUMBER>` with `101`).
   > Ensure your workspace is clean before running this workflow.

   // turbo
   `if [ -n "$(git status --porcelain)" ]; then echo "❌ Error: You have uncommitted changes. Please stash or commit them before running this workflow."; exit 1; fi && gh pr checkout <PR_NUMBER> && git pull origin $(git branch --show-current)`

1. Screen the diff for code this machine would run

   > [!WARNING]
   > `npm ci` runs the install scripts of every package in the PR's dependency tree, and `npm run lint` imports any config file it discovers: ESLint resolves the nearest `eslint.config.*` per file tree, and mermaid-lint, markdownlint, stylelint and secretlint each accept a config that can name a module to load. All of it runs on this machine, with your `gh` credentials and your vault open, so look before you install.

   // turbo
   `git diff --name-only $(git merge-base HEAD origin/main)...HEAD | grep -E '^\.mermaidlintrc(\.(js|cjs|mjs|json))?$|^mermaid-lint\.config\.(js|cjs|mjs)$|^package(-lock)?\.json$|eslint\.config\.|\.markdownlint|stylelintrc|stylelint\.config\.|\.mermaidlintrc|mermaid-lint\.config\.|\.secretlintrc|^\.npmrc$|^\.gate-config\.json$|^scripts/|^tests/dependencies/|^\.github/workflows/|vitest\.config\.|esbuild\.config\.|^\.vitepress/|package(-lock)?\.json' || true`

   The family tokens are unanchored on purpose: a root-anchored pattern misses `devs/.markdownlint.cjs` and `.config/stylelintrc.mjs`, which the gate still imports. Stop and report, rather than continuing, if the PR:

   - adds or edits a JavaScript config for any tool the gate runs: `eslint.config.js`, `.cjs`, `.mjs`, `.ts`, `.mts` or `.cts`; `.markdownlint.cjs` or `.mjs`; `.markdownlint-cli2.cjs` or `.mjs`; `.stylelintrc.js`, `.cjs`, `.mjs` or `.ts`; `.config/stylelintrc.js`, `.cjs`, `.mjs` or `.ts`; `stylelint.config.js`, `.cjs`, `.mjs` or `.ts`; `.mermaidlintrc.js`, `.cjs` or `.mjs`; `mermaid-lint.config.js`, `.cjs` or `.mjs`;
   - adds a data config that still loads code: a nested `.markdownlint-cli2.jsonc` with `customRules`, a nested `.stylelintrc.json` with `extends`, or `outputFormatters` in the root `.markdownlint-cli2.jsonc`;
   - adds the extensionless `.mermaidlintrc`, which overrides the committed `.mermaidlintrc.json` silently (no error, exit 0);
   - deletes or renames `.mermaidlintrc.json`, or adds a `mermaidLint`, `stylelint` or `secretlint` key to any `package.json` — the committed files shadow the JavaScript forms, the stylelint field outranks `.stylelintrc.json`, and a field rides around a rule that only looks at paths;
   - changes `.gate-config.json`, or a value inside one of the four frozen data configs (`.markdownlint-cli2.jsonc`, `.stylelintrc.json`, `.secretlintrc.json`, `.mermaidlintrc.json`), which is how the guard is intentionally updated;
   - changes `.npmrc`: `registry=` there redirects what `npm ci` fetches, and the file carries only `legacy-peer-deps` and `onnxruntime-node-install`;
   - changes a `resolved` host, a `link` entry or a `hasInstallScript` flag in the `package-lock.json` diff;
   - adds packages to `package-lock.json` that the `package.json` diff does not declare.

   `tests/dependencies/gate-config.test.ts` asserts the tree state and freezes the committed configs, but it runs with the test suite, after `npm ci` has already executed install scripts. This screen comes first.

1. Rebase on main (Local verification only)

   > [!WARNING]
   > This rebase is for local verification only. **DO NOT PUSH** the rebased branch to origin unless you intend to "take over" the PR and stop Renovate updates.
   > If rebase fails due to conflicts, we abort immediately to keep the workspace clean.
   > [!TIP]
   > If this step fails with a "_Merge Conflict detected!_", you should go to the Renovate Dependency Dashboard in GitHub and tick the checkbox to rebase/retry the PR.

   // turbo
   `git fetch origin main && (git rebase origin/main || (echo "❌ Merge Conflict detected! Aborting rebase to clean up..." && git rebase --abort && exit 1))`

1. Identify changed dependencies

- Parse the PR body or `package.json` diff to identify exactly which packages are being upgraded.

1. Research release notes and breaking changes

- Use `search_web` to find changelogs. Look for "breaking changes", "migration guide", or security fixes.

1. Codebase impact analysis

- Use `grep_search` to find usage of affected APIs if breaking changes are suspected.

1. Automated Verification Suite

   > [!TIP]
   > Use `npm ci` to respect the lockfile and avoid unnecessary changes.

   // turbo
   `npm ci && npm run build && npm test && npm run lint`

1. Report Findings

- **Do NOT create artifacts** in the repository.
- Summarize your research and verification results explicitly in the chat.
- Post the summary as a comment on the PR using `gh pr comment`.

   > [!IMPORTANT]
   > Do NOT use shell variables for the PR number (e.g., $PR_NUMBER) as they do not persist between steps. Use the explicit number provided by the user (e.g., `101`).
   > To avoid shell quoting errors, write the summary to a temporary file first using the `write_to_file` tool (NOT echo), then use `--body-file`.

   1. Call `write_to_file` to create `pr_summary.txt` with your detailed finding.
      -   Include a section: "**Manual Verification**: Please manually load the plugin in Obsidian to check for UI regressions, as automated tests cannot cover this."
   // turbo
   2. `gh pr comment <PR_NUMBER> --body-file pr_summary.txt && rm pr_summary.txt`

   8. Cleanup (Optional)

- If the review is successful and you are NOT merging immediately, switch back to main.
- `git checkout main && git branch -D @{-1}`
