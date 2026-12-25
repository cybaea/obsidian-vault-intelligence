import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import {
    collectRequestedNames,
    evaluateOverrides,
    findStaleAllowlistEntries,
    isRecord,
    normaliseOverrideKey,
} from '../helpers/package-overrides';

/**
 * Anti-drift guard for the `overrides` block in `package.json`.
 *
 * An `overrides` key that no package in `package-lock.json` requests is dead
 * weight: it protects nothing, but it still reads as a security pin and Renovate
 * keeps proposing bumps for it. `glob` outlived its consumer (`gaxios` dropped
 * `rimraf`) by nine months and six merge-candidate PRs before anyone noticed, and
 * `lodash-es` and `uuid` had drifted the same way.
 *
 * Policy: pins are retired when their parent lets go of them, which is the rule
 * already stated for `re2js` in the 9.10.1 release notes. The allowlist below
 * exists so a deliberately preventive pin can be kept, but it must carry a
 * written reason and it is itself asserted: an entry that becomes live again, or
 * whose override disappears, fails this suite.
 */
const ALLOWED_ORPHANS: ReadonlyMap<string, string> = new Map<string, string>();

interface Fixture {
    readonly lockfile: unknown;
    readonly manifest: unknown;
}

function buildLockfile(packages: Record<string, readonly string[]>): unknown {
    const entries = Object.entries(packages).map(([key, declared]) => [
        key,
        { dependencies: Object.fromEntries(declared.map(name => [name, '^1.0.0'])) },
    ]);
    return { lockfileVersion: 3, packages: Object.fromEntries(entries) };
}

function buildManifest(overrides: Record<string, unknown>): unknown {
    return { overrides };
}

function unallowlistedOrphans(
    orphans: readonly string[],
    allowlist: ReadonlyMap<string, string>,
): readonly string[] {
    return orphans.filter(name => !allowlist.has(name));
}

describe('evaluateOverrides', () => {
    it('reports an override that nothing requests', () => {
        const fixture: Fixture = {
            lockfile: buildLockfile({ 'node_modules/left-pad': [] }),
            manifest: buildManifest({ glob: '^15.0.12' }),
        };

        expect(evaluateOverrides(fixture).orphans).toEqual(['glob']);
    });

    it('accepts an override that a transitive package requests', () => {
        const fixture: Fixture = {
            lockfile: buildLockfile({
                'node_modules/gaxios': ['rimraf'],
                'node_modules/rimraf': [],
            }),
            manifest: buildManifest({ rimraf: '^6.0.0' }),
        };

        expect(evaluateOverrides(fixture).orphans).toEqual([]);
    });

    it('accepts a direct dependency pinned through an alias value', () => {
        const fixture: Fixture = {
            lockfile: buildLockfile({ '': ['vite'], 'node_modules/vite': [] }),
            manifest: buildManifest({ vite: '$vite' }),
        };

        expect(evaluateOverrides(fixture).orphans).toEqual([]);
    });

    it('matches scoped and versioned override keys against bare names', () => {
        const fixture: Fixture = {
            lockfile: buildLockfile({
                'node_modules/@scope/pkg': [],
                'node_modules/parent': ['@scope/pkg', 'glob'],
            }),
            manifest: buildManifest({
                '@scope/pkg@^1.2.3': '^1.2.3',
                'glob@>=10': '^15.0.12',
            }),
        };

        expect(evaluateOverrides(fixture).orphans).toEqual([]);
    });

    it('reports a dead child of a live parent as a nested path', () => {
        const fixture: Fixture = {
            lockfile: buildLockfile({ '': ['parent'], 'node_modules/parent': [] }),
            manifest: buildManifest({ parent: { child: '1.0.0' } }),
        };

        expect(evaluateOverrides(fixture).orphans).toEqual(['parent > child']);
    });

    it('reports a dead parent once, without descending into its children', () => {
        const fixture: Fixture = {
            lockfile: buildLockfile({ 'node_modules/left-pad': [] }),
            manifest: buildManifest({ orphan: { child: '1.0.0' } }),
        };

        expect(evaluateOverrides(fixture).orphans).toEqual(['orphan']);
    });

    it('returns no orphans when overrides are absent', () => {
        const fixture: Fixture = {
            lockfile: buildLockfile({ 'node_modules/left-pad': [] }),
            manifest: {},
        };

        expect(evaluateOverrides(fixture).orphans).toEqual([]);
    });

    it('throws an actionable error when overrides is not an object', () => {
        const fixture: Fixture = {
            lockfile: buildLockfile({ 'node_modules/left-pad': [] }),
            manifest: { overrides: 'glob' },
        };

        expect(() => evaluateOverrides(fixture)).toThrow(/"overrides" is not an object/);
    });

    it('throws an actionable error when the lockfile has no packages map', () => {
        const fixture: Fixture = {
            lockfile: { lockfileVersion: 1 },
            manifest: buildManifest({ glob: '^15.0.12' }),
        };

        expect(() => collectRequestedNames(fixture.lockfile)).toThrow(/no "packages" map/);
        expect(() => evaluateOverrides(fixture)).toThrow(/no "packages" map/);
    });
});

describe('findStaleAllowlistEntries', () => {
    it('accepts an allowlist entry that still matches an orphan', () => {
        const allowlist = new Map<string, string>([['glob', 'pinned ahead of an upstream advisory']]);

        expect(findStaleAllowlistEntries(['glob'], allowlist)).toEqual([]);
    });

    it('reports an entry whose package became requested again', () => {
        const allowlist = new Map<string, string>([['glob', 'pinned ahead of an upstream advisory']]);

        expect(findStaleAllowlistEntries([], allowlist)).toEqual(['glob']);
    });

    it('reports an entry whose override was removed', () => {
        const allowlist = new Map<string, string>([['uuid', 'was pinned for GHSA-w5hq-g745-h8pq']]);

        expect(findStaleAllowlistEntries(['glob'], allowlist)).toEqual(['uuid']);
    });

    it('reports an entry with a blank reason', () => {
        const allowlist = new Map<string, string>([['glob', '   ']]);

        expect(findStaleAllowlistEntries(['glob'], allowlist)).toEqual(['glob']);
    });
});

describe('isRecord', () => {
    it('accepts a plain object and rejects null, arrays, and primitives', () => {
        expect(isRecord({})).toBe(true);
        expect(isRecord({ overrides: {} })).toBe(true);
        expect(isRecord(null)).toBe(false);
        expect(isRecord([])).toBe(false);
        expect(isRecord('glob')).toBe(false);
        expect(isRecord(1)).toBe(false);
        expect(isRecord(undefined)).toBe(false);
    });
});

describe('normaliseOverrideKey', () => {
    it('strips ranges while preserving scopes', () => {
        expect(normaliseOverrideKey('glob')).toBe('glob');
        expect(normaliseOverrideKey('glob@^15.0.12')).toBe('glob');
        expect(normaliseOverrideKey('@scope/pkg')).toBe('@scope/pkg');
        expect(normaliseOverrideKey('@scope/pkg@>=1')).toBe('@scope/pkg');
    });
});

describe('repository overrides', () => {
    const repositoryRoot = path.join(import.meta.dirname, '..', '..');
    const manifest: unknown = JSON.parse(readFileSync(path.join(repositoryRoot, 'package.json'), 'utf8'));
    const lockfile: unknown = JSON.parse(readFileSync(path.join(repositoryRoot, 'package-lock.json'), 'utf8'));

    it('has no orphaned overrides', () => {
        const { orphans } = evaluateOverrides({ lockfile, manifest });

        expect(unallowlistedOrphans(orphans, ALLOWED_ORPHANS)).toEqual([]);
    });

    it('has no stale allowlist entries', () => {
        const { orphans } = evaluateOverrides({ lockfile, manifest });

        expect(findStaleAllowlistEntries(orphans, ALLOWED_ORPHANS)).toEqual([]);
    });
});
