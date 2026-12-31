import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Anti-drift guard for the `@mermaid-lint` quarantine in `renovate.json`.
 *
 * The package was first published on 2026-06-16, has a single maintainer, and
 * shipped 26 versions in the 19 days before 2026-12-31. The config-based
 * mitigations in `mermaid-lint-config.test.ts` are properties of the version that
 * was tested, not of the next one, so a new tarball has to soak before Renovate
 * offers it, and every bump has to be a decision rather than a merge.
 *
 * Both halves are policy rather than code: nothing else in the suite notices if the
 * rule loses its soak window or its approval gate. See CHANGELOG, "Mermaid diagrams"
 * under Security, for the config side, and issue #564 upstream for the flag that
 * would let the repository stop depending on config search order.
 */

const RENOVATE_CONFIG = path.join(import.meta.dirname, '..', '..', 'renovate.json');

const QUARANTINED = ['@mermaid-lint/cli', '@mermaid-lint/core'];

/** Package rules that claim to match a package name. */
function rulesFor(packageName: string): Record<string, unknown>[] {
    const parsed: unknown = JSON.parse(readFileSync(RENOVATE_CONFIG, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null) {
        throw new Error('renovate.json must hold a JSON object');
    }
    const rules = (parsed as { packageRules?: unknown }).packageRules;
    if (!Array.isArray(rules)) {
        throw new Error('renovate.json must hold a packageRules array');
    }
    return rules.filter((rule): rule is Record<string, unknown> => {
        if (typeof rule !== 'object' || rule === null) {
            return false;
        }
        const names = (rule as { matchPackageNames?: unknown }).matchPackageNames;
        return Array.isArray(names) && names.includes(packageName);
    });
}

/** The one package rule that claims to match a package name. */
function ruleFor(packageName: string): Record<string, unknown> {
    const rules = rulesFor(packageName);
    const [rule] = rules;
    if (rule === undefined || rules.length > 1) {
        throw new Error(
            `expected exactly one package rule matching ${packageName}, found ${String(rules.length)}`
        );
    }
    return rule;
}

describe('@mermaid-lint quarantine', () => {
    for (const packageName of QUARANTINED) {
        it(`holds ${packageName} back for a week`, () => {
            expect(ruleFor(packageName).minimumReleaseAge).toBe('7 days');
        });

        it(`requires dashboard approval for ${packageName}`, () => {
            expect(ruleFor(packageName).dependencyDashboardApproval).toBe(true);
        });

        it(`never automerges ${packageName}`, () => {
            expect(ruleFor(packageName).automerge).toBeUndefined();
        });
    }

    it('quarantines the core package the CLI pins, not just the CLI', () => {
        // The CLI depends on `@mermaid-lint/core` at an exact version, so a bump of
        // one without the other cannot install; both names must be matched.
        expect(rulesFor('@mermaid-lint/core')).toHaveLength(1);
    });

    it('does not freeze the package', () => {
        // A quarantine is not a freeze: the point is to review slower, not to stop
        // receiving the fixes that a six-month-old tool still needs.
        for (const packageName of QUARANTINED) {
            expect(ruleFor(packageName).enabled).not.toBe(false);
        }
    });
});
