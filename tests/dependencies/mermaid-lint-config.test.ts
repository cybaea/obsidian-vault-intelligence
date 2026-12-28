import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import {
    findConfigViolations,
    JAVASCRIPT_CONFIGS,
    type MermaidLintRepositoryState,
    resolvedDependencyVersion,
} from '../helpers/mermaid-lint-config';

/**
 * Anti-drift guard for the repository's mermaid-lint configuration.
 *
 * A `.mermaidlintrc.js` or `mermaid-lint.config.js` in the tree is arbitrary code
 * execution inside `npm run lint`, because mermaid-lint imports the config it
 * finds. The repository commits `.mermaidlintrc.json` instead, which wins the
 * search only because of an ordering upstream's documentation states backwards —
 * so the ordering is asserted, not assumed. See `tests/helpers/mermaid-lint-config.ts`
 * for the checks and for why each one exists.
 *
 * The first suite exercises the pure predicates against synthetic fixtures; the
 * second runs them over the real tree, which is what catches a stray config or a
 * pin that has drifted from the lockfile. A pull request can edit this file, so
 * it is drift protection rather than a security boundary — the review workflow
 * screens the same conditions before it installs anything.
 */
const ROOT = path.join(import.meta.dirname, '..', '..');

function readJson(relativePath: string): unknown {
    return JSON.parse(readFileSync(path.join(ROOT, relativePath), 'utf8'));
}

/**
 * The same read for a file whose absence is one of the violations under test.
 * Reading it unconditionally would fail the suite at collection time with ENOENT,
 * which names neither the file's role nor the violation it stands for.
 */
function readJsonIfPresent(relativePath: string): unknown {
    const absolutePath = path.join(ROOT, relativePath);
    return existsSync(absolutePath)
        ? JSON.parse(readFileSync(absolutePath, 'utf8'))
        : undefined;
}

const CONFORMING: MermaidLintRepositoryState = {
    config: { mermaid: 'bundled' },
    lockfileVersion: '0.87.0',
    manifest: { devDependencies: { '@mermaid-lint/cli': '0.87.0' } },
    rootFiles: ['.mermaidlintrc.json', 'package.json'],
};

/** The conforming fixture with one property replaced. */
function withState(
    overrides: Partial<MermaidLintRepositoryState>,
): MermaidLintRepositoryState {
    return { ...CONFORMING, ...overrides };
}

describe('findConfigViolations', () => {
    it('accepts a conforming tree', () => {
        expect(findConfigViolations(CONFORMING)).toEqual([]);
    });

    it.each(JAVASCRIPT_CONFIGS)('rejects the JavaScript config %s', name => {
        const violations = findConfigViolations(
            withState({ rootFiles: ['.mermaidlintrc.json', name, 'package.json'] }),
        );
        expect(violations).toHaveLength(1);
        expect(violations[0]).toContain(name);
        expect(violations[0]).toContain('runs code');
    });

    it('rejects the extensionless config that outranks the JSON', () => {
        const violations = findConfigViolations(
            withState({
                rootFiles: ['.mermaidlintrc', '.mermaidlintrc.json', 'package.json'],
            }),
        );
        expect(violations).toHaveLength(1);
        expect(violations[0]).toContain('outranks');
    });

    it('rejects a tree whose JSON config was deleted', () => {
        const violations = findConfigViolations(
            withState({ config: undefined, rootFiles: ['package.json'] }),
        );
        expect(violations).toHaveLength(1);
        expect(violations[0]).toContain('missing');
    });

    it('rejects a mermaidLint key, which outranks every config file', () => {
        const violations = findConfigViolations(
            withState({
                manifest: {
                    devDependencies: { '@mermaid-lint/cli': '0.87.0' },
                    mermaidLint: { mermaid: 'project' },
                },
            }),
        );
        expect(violations[0]).toContain('mermaidLint');
    });

    it('rejects a range instead of an exact pin', () => {
        const violations = findConfigViolations(
            withState({
                lockfileVersion: '0.87.0',
                manifest: { devDependencies: { '@mermaid-lint/cli': '^0.87.0' } },
            }),
        );
        expect(violations[0]).toContain('exact version');
    });

    it('rejects a lockfile that has drifted from the pin', () => {
        const violations = findConfigViolations(
            withState({ lockfileVersion: '0.86.2' }),
        );
        expect(violations).toHaveLength(1);
        expect(violations[0]).toContain('0.86.2');
    });

    it('rejects a missing lockfile entry', () => {
        const violations = findConfigViolations(
            withState({ lockfileVersion: undefined }),
        );
        expect(violations).toHaveLength(1);
        expect(violations[0]).toContain('nothing');
    });

    it('rejects a config that loads the project mermaid', () => {
        const violations = findConfigViolations(
            withState({ config: { mermaid: 'project' } }),
        );
        expect(violations).toHaveLength(1);
        expect(violations[0]).toContain('"bundled"');
    });

    it('rejects a config that disables a rule', () => {
        const violations = findConfigViolations(
            withState({
                config: { mermaid: 'bundled', rules: { 'prefer-flowchart': 'off' } },
            }),
        );
        expect(violations[0]).toContain('turns rule "prefer-flowchart" off');
    });

    it('rejects a config that is not an object', () => {
        expect(findConfigViolations(withState({ config: [] }))).toEqual([
            '.mermaidlintrc.json must hold a JSON object',
        ]);
    });

    it('rejects a manifest without devDependencies', () => {
        const violations = findConfigViolations(withState({ manifest: {} }));
        expect(violations[0]).toContain('not a devDependency');
    });
});

describe('resolvedDependencyVersion', () => {
    const lockfile = {
        packages: { 'node_modules/@mermaid-lint/cli': { version: '0.87.0' } },
    };

    it('reads the resolved version', () => {
        expect(resolvedDependencyVersion(lockfile, '@mermaid-lint/cli')).toBe(
            '0.87.0',
        );
    });

    it('reports an absent package as undefined', () => {
        expect(resolvedDependencyVersion(lockfile, 'mermaid')).toBeUndefined();
        expect(resolvedDependencyVersion({}, 'mermaid')).toBeUndefined();
        expect(resolvedDependencyVersion([], 'mermaid')).toBeUndefined();
    });
});

describe('repository mermaid-lint configuration', () => {
    const lockfile = readJson('package-lock.json');
    const state: MermaidLintRepositoryState = {
        config: readJsonIfPresent('.mermaidlintrc.json'),
        lockfileVersion: resolvedDependencyVersion(
            lockfile,
            '@mermaid-lint/cli',
        ),
        manifest: readJson('package.json'),
        rootFiles: readdirSync(ROOT),
    };

    it('passes every guard on the committed tree', () => {
        expect(findConfigViolations(state)).toEqual([]);
    });

    it('pins @mermaid-lint/cli to the version the lockfile resolves', () => {
        expect(state.lockfileVersion).toBeDefined();
        expect(state.lockfileVersion).toMatch(/^\d+\.\d+\.\d+/);
    });
});
