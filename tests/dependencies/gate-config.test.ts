import { execFileSync, spawnSync } from 'node:child_process';
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import {
    type GateManifest,
    type InventoryEntry,
    type PackageManifest,
    findConfigDiff,
    findFamilyViolations,
    findPackagePropViolations,
    parseInventory,
    shapeViolations,
    stripJsonComments,
} from '../helpers/gate-config';
import { isRecord } from '../helpers/package-overrides';

/**
 * Guard for the gate config inventory.
 *
 * The mermaid-lint case mattered because four things held at once: the code runs
 * on this machine during a gate; a pull request can supply it without touching
 * anything a reviewer reads; it never ships to users; and we rely on the tool's
 * behaviour for a security property. The same four hold for every tool the gate
 * runs, because every one of them discovers its own config by walking the tree.
 * ESLint 10 resolves the nearest `eslint.config.*` per file tree and imports it
 * before any rule runs; `markdownlint-cli2`, stylelint and secretlint each accept
 * a data file that can name a module to load. None of that reaches a user's vault,
 * so a deny-list of extensions is the wrong shape: the rule is by family and by
 * property, and the five files we do commit are frozen whole.
 *
 * Three layers, three moments:
 *
 * 1. `.gate-config.json` is the single source of truth, consumed by the pre-flight
 *    in `scripts/lint-security.mjs` (first in `npm run lint`, before ESLint can
 *    import anything) and by this suite. Its literal is repeated here because the
 *    literal is the authority and the JSON is transport: weakening the guard means
 *    editing both.
 * 2. The freeze. A per-key allowlist cannot see inside `config`, where one
 *    `"default": false` silences every rule the file does not name, so each data
 *    config is compared whole against its literal.
 * 3. The inventory rule, over the same `git ls-files -o -c --exclude-standard`
 *    list the pre-flight reads, so the test and the gate cannot disagree about the
 *    tree. Untracked entries are included: the gate lints the working tree.
 *
 * The review screen in `.agents/workflows/review-pr.md` is the fourth consumer,
 * and the human gate before `npm ci`. Its single grep must surface every family,
 * every name a loader searches, and the extra paths the manifest lists; the nested
 * probes below are why the family tokens are unanchored, since a root-anchored
 * pattern misses `devs/.markdownlint.cjs` entirely.
 *
 * A residual this guard cannot cover: a config inside a gitignored directory that
 * a glob still sweeps (measured for `coverage/`). A pull request cannot reach it,
 * because adding a file there needs a force-add and a force-added file is an index
 * entry the inventory lists; the exposure is a local machine. `devs/maintainability.md`
 * records it so nobody reads the guard as a promise it cannot keep.
 */

const ROOT = path.join(import.meta.dirname, '..', '..');
const MANIFEST_FILE = '.gate-config.json';
const SCRIPT = path.join('scripts', 'lint-security.mjs');
const SOURCE_CONFIG = 'eslint.config.mts';
const WORKFLOW = path.join('.agents', 'workflows', 'review-pr.md');

/** The inventory call the pre-flight makes, labels included. */
const INVENTORY_ARGS: readonly string[] = ['ls-files', '-o', '-c', '--exclude-standard', '-z', '-t'];

/**
 * The manifest, as the authority. The JSON is transport; this literal is what the
 * rules mean, so a weakened allowlist or a dropped family fails here even if the
 * JSON agrees with itself.
 */
const EXPECTED_MANIFEST: GateManifest = {
    allowed: [
        'eslint.config.mts',
        '.markdownlint-cli2.jsonc',
        '.stylelintrc.json',
        '.secretlintrc.json',
        '.mermaidlintrc.json',
    ],
    families: [
        'eslint.config.',
        '.markdownlint',
        'stylelintrc',
        'stylelint.config.',
        '.mermaidlintrc',
        'mermaid-lint.config.',
        '.secretlintrc',
    ],
    packageProps: ['stylelint', 'secretlint', 'mermaidLint'],
    screen: [
        '.gate-config.json',
        '.npmrc',
        '.github/workflows/lint.yml',
        '.vitepress/config.mts',
        'esbuild.config.mjs',
        'package.json',
        'package-lock.json',
        'scripts/lint-security.mjs',
        'scripts/stubs/node-domexception/package.json',
        'tests/dependencies/gate-config.test.ts',
        'vitest.config.mts',
    ],
};

/**
 * `.markdownlint-cli2.jsonc` as committed. `default: true` plus the eighteen rules
 * the file names is the whole unnamed rule set: flipping `default` to `false`
 * silences the other thirty-five the engine ships, without touching a key a
 * per-key pin would cover.
 */
const MARKDOWNLINT_FROZEN = {
    config: {
        default: true,
        MD001: false,
        MD005: false,
        MD007: false,
        MD009: false,
        MD010: false,
        MD013: false,
        MD024: false,
        MD025: false,
        MD029: false,
        MD030: {
            ol_multi: 2,
            ol_single: 2,
            ul_multi: 3,
            ul_single: 3,
        },
        MD032: false,
        MD033: false,
        MD036: false,
        MD040: false,
        MD041: false,
        MD049: {
            style: 'underscore',
        },
        MD050: {
            style: 'asterisk',
        },
        MD060: false,
    },
    globs: ['**/*.md'],
    ignores: [
        '**/node_modules/**',
        'node_modules',
        'dist',
        '.tmp',
        'AGENTS.md',
        '.goose/**',
        '.tasks/**',
        '.agents/**',
        '.hermit/**',
        '**/releases/**',
        'releases',
        '**/thoughts/**',
        'thoughts',
        '**/docs/**',
        'docs',
        '**/tests/mocks/**',
        'tests/mocks',
        '**/cache/**',
        'cache',
    ],
};

/**
 * `.stylelintrc.json` as committed. The `null` rule values are deliberate: they
 * turn a rule off, which a string would reverse, so the freeze compares the shape
 * rather than the key set.
 */
const STYLELINT_FROZEN = {
    extends: 'stylelint-config-standard',
    ignoreFiles: ['coverage/**'],
    rules: {
        'custom-property-pattern': null,
        'function-no-unknown': [
            true,
            {
                ignoreFunctions: ['theme'],
            },
        ],
        'no-descending-specificity': null,
        'selector-class-pattern': null,
    },
};

/** `.secretlintrc.json` as committed: the recommended preset and nothing else. */
const SECRETLINT_FROZEN = {
    rules: [
        {
            id: '@secretlint/secretlint-rule-preset-recommend',
        },
    ],
};

/** `.mermaidlintrc.json` as committed; the domain suite explains each key. */
const MERMAIDLINT_FROZEN = {
    mermaid: 'bundled',
    strict: true,
};

/**
 * Every allowed data config, frozen whole. A key is the file name the diff is
 * reported against; the ESLint config is source and has no entry here.
 */
const FROZEN_CONFIGS: ReadonlyMap<string, unknown> = new Map<string, unknown>([
    ['.markdownlint-cli2.jsonc', MARKDOWNLINT_FROZEN],
    ['.secretlintrc.json', SECRETLINT_FROZEN],
    ['.stylelintrc.json', STYLELINT_FROZEN],
    ['.mermaidlintrc.json', MERMAIDLINT_FROZEN],
]);

/** One loader's search names and the family token that must match them all. */
interface FamilySearches {
    readonly family: string;
    readonly names: readonly string[];
}

/**
 * The names each loader actually searches, from its documentation or its shipped
 * source. Every one must contain its family token and be surfaced by the review
 * screen when it sits in a subdirectory. The lists are deliberately broader than
 * the extensions we ship: a name the loader accepts is a name an attacker uses.
 */
const FAMILY_SEARCHES: readonly FamilySearches[] = [
    {
        family: 'eslint.config.',
        names: [
            'eslint.config.js',
            'eslint.config.mjs',
            'eslint.config.cjs',
            'eslint.config.ts',
            'eslint.config.mts',
            'eslint.config.cts',
        ],
    },
    {
        family: '.markdownlint',
        names: [
            '.markdownlint-cli2.jsonc',
            '.markdownlint-cli2.json',
            '.markdownlint-cli2.yaml',
            '.markdownlint-cli2.yml',
            '.markdownlint-cli2.cjs',
            '.markdownlint-cli2.mjs',
            '.markdownlint.jsonc',
            '.markdownlint.json',
            '.markdownlint.yaml',
            '.markdownlint.yml',
            '.markdownlint.cjs',
            '.markdownlint.mjs',
        ],
    },
    {
        family: 'stylelintrc',
        names: [
            '.stylelintrc',
            '.stylelintrc.json',
            '.stylelintrc.yaml',
            '.stylelintrc.yml',
            '.stylelintrc.js',
            '.stylelintrc.ts',
            '.stylelintrc.cjs',
            '.stylelintrc.mjs',
            '.config/stylelintrc.json',
            '.config/stylelintrc.js',
            '.config/stylelintrc.cjs',
            '.config/stylelintrc.mjs',
        ],
    },
    {
        family: 'stylelint.config.',
        names: [
            'stylelint.config.js',
            'stylelint.config.ts',
            'stylelint.config.cjs',
            'stylelint.config.mjs',
        ],
    },
    {
        family: '.mermaidlintrc',
        names: [
            '.mermaidlintrc',
            '.mermaidlintrc.json',
            '.mermaidlintrc.js',
            '.mermaidlintrc.cjs',
            '.mermaidlintrc.mjs',
        ],
    },
    {
        family: 'mermaid-lint.config.',
        names: ['mermaid-lint.config.js', 'mermaid-lint.config.cjs', 'mermaid-lint.config.mjs'],
    },
    {
        family: '.secretlintrc',
        names: [
            '.secretlintrc.json',
            '.secretlintrc.yaml',
            '.secretlintrc.yml',
            '.secretlintrc.js',
            '.secretlintrc.cjs',
            '.secretlintrc.ts',
        ],
    },
];

/**
 * Subdirectory spellings the screen must surface. The `.config/stylelintrc.mjs`
 * entry is a second spelling of a file the path family has to catch, and
 * `devs/.markdownlint.cjs` is the measured plant that a root-anchored pattern
 * misses.
 */
const NESTED_PROBES: readonly string[] = [
    'devs/.config/stylelintrc.mjs',
    'devs/.markdownlint.cjs',
    'devs/eslint.config.mjs',
    'devs/probe/.mermaidlintrc.js',
    'devs/probe/.secretlintrc.js',
    'devs/probe/mermaid-lint.config.js',
    'devs/probe/stylelint.config.js',
];

/** Whether this checkout carries git metadata, which the inventory needs. */
const HAS_GIT = existsSync(path.join(ROOT, '.git'));

const SKIP_REASON = '.git is absent, so the inventory cannot be read';

const INVENTORY_TITLE = HAS_GIT
    ? 'the working tree inventory'
    : `the working tree inventory (skipped: ${SKIP_REASON})`;

const PRE_FLIGHT_TITLE = HAS_GIT
    ? 'the pre-flight against throwaway roots'
    : `the pre-flight against throwaway roots (skipped: ${SKIP_REASON})`;

interface FixtureOptions {
    /** Whether to create a work tree and stage one file. */
    readonly git: boolean;
    /** Whether to write the committed manifest into the fixture. */
    readonly manifest: boolean;
}

interface PreflightResult {
    readonly output: string;
    readonly status: number | null;
}

function readJson(relativePath: string): unknown {
    return JSON.parse(readFileSync(path.join(ROOT, relativePath), 'utf8'));
}

/** The `git ls-files` output the pre-flight reads, labels included. */
function readInventoryOutput(): string {
    return execFileSync('git', INVENTORY_ARGS, {
        cwd: ROOT,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
    });
}

/**
 * The inventory as entries, filtered the way the pre-flight filters it: a
 * `git add -N` entry whose file was deleted is still in the index, so only paths
 * `fs.existsSync` confirms count.
 */
function readInventoryEntries(): readonly InventoryEntry[] {
    const inventory = parseInventory(readInventoryOutput());
    expect(inventory.violations).toEqual([]);
    return inventory.entries.filter(entry => existsSync(path.join(ROOT, entry.path)));
}

/** Every inventoried `package.json`, at any depth, with its parsed contents. */
function readPackageManifests(entries: readonly InventoryEntry[]): readonly PackageManifest[] {
    return entries
        .filter(entry => path.basename(entry.path) === 'package.json')
        .map(entry => ({ contents: readJson(entry.path), path: entry.path }));
}

/** The grep the review workflow uses to decide which files it must look at. */
function readScreenPattern(): string {
    const workflow = readFileSync(path.join(ROOT, WORKFLOW), 'utf8');
    const pattern = /grep -E '([^']+)'/.exec(workflow);
    const value = pattern?.[1];
    if (value === undefined) {
        throw new Error(`${WORKFLOW} no longer greps with a single grep -E '<pattern>' expression`);
    }
    return value;
}

/** `npm run lint`'s first command, which must be the pre-flight. */
function readLintScript(): string {
    const manifest = readJson('package.json');
    if (!isRecord(manifest) || !isRecord(manifest.scripts)) {
        throw new Error('package.json no longer declares a scripts object');
    }
    const lint = manifest.scripts.lint;
    if (typeof lint !== 'string') {
        throw new Error('package.json no longer declares a lint script');
    }
    return lint;
}

/** The manifest as the fixture writes it: the same literal the test asserts. */
function manifestText(): string {
    return `${JSON.stringify(EXPECTED_MANIFEST, null, 4)}\n`;
}

/**
 * A throwaway directory holding the given files. With `git`, one benign file is
 * staged so the `-c` half of the inventory is exercised alongside the untracked
 * half. Fixtures are never committed files, because a tracked fixture named like a
 * config would trip the guard it tests.
 */
function createFixture(
    files: readonly { readonly contents: string; readonly name: string }[],
    options: FixtureOptions,
): string {
    const directory = mkdtempSync(path.join(tmpdir(), 'gate-config-'));
    const allFiles = [
        { contents: '# gate config fixture\n', name: 'README.md' },
        ...(options.manifest ? [{ contents: manifestText(), name: MANIFEST_FILE }] : []),
        ...files,
    ];

    for (const file of allFiles) {
        const target = path.join(directory, file.name);
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, file.contents);
    }
    if (options.git) {
        execFileSync('git', ['init', '--quiet', directory], { stdio: 'ignore' });
        execFileSync('git', ['-C', directory, 'add', 'README.md'], { stdio: 'ignore' });
    }
    return directory;
}

/** Run the pre-flight against a fixture root, returning its exit code and output. */
function runPreflight(rootDir: string): PreflightResult {
    const result = spawnSync(process.execPath, [path.join(ROOT, SCRIPT), '--root', rootDir], {
        encoding: 'utf8',
        // A temp directory inside a checkout would be found by git's upward search;
        // the ceiling keeps the non-git case honest.
        env: { ...process.env, GIT_CEILING_DIRECTORIES: tmpdir() },
        timeout: 20_000,
    });
    return { output: `${result.stdout}${result.stderr}`, status: result.status };
}

/** Build a fixture, run `body` against it, and remove it whatever happens. */
function withFixture(
    files: readonly { readonly contents: string; readonly name: string }[],
    options: FixtureOptions,
    body: (directory: string) => void,
): void {
    const directory = createFixture(files, options);
    try {
        body(directory);
    } finally {
        rmSync(directory, { force: true, recursive: true });
    }
}

describe('findConfigDiff', () => {
    it('qualifies a nested difference with its path', () => {
        expect(findConfigDiff({ config: { default: true } }, { config: { default: false } })).toEqual(
            ['config.default: expected true, found false'],
        );
    });

    it('qualifies a rule value, which is where stylelint weakens a rule', () => {
        expect(
            findConfigDiff(
                { rules: { 'selector-class-pattern': null } },
                { rules: { 'selector-class-pattern': 'always' } },
            ),
        ).toEqual(['rules.selector-class-pattern: expected null, found "always"']);
    });

    it('names a key either side is missing', () => {
        expect(findConfigDiff({ config: { MD013: false } }, { config: {} })).toEqual([
            'config.MD013: expected false, found nothing',
        ]);
        expect(findConfigDiff({ config: {} }, { config: { MD013: false } })).toEqual([
            'config.MD013: expected nothing, found false',
        ]);
    });

    it('compares arrays by length and position', () => {
        expect(findConfigDiff({ globs: ['a', 'b'] }, { globs: ['a', 'c'] })).toEqual([
            'globs[1]: expected "b", found "c"',
        ]);
        expect(findConfigDiff({ globs: ['a'] }, { globs: ['a', 'b'] })).toHaveLength(1);
    });

    it('passes identical nested values', () => {
        expect(findConfigDiff({ a: [1, { b: null }] }, { a: [1, { b: null }] })).toEqual([]);
    });
});

describe('stripJsonComments', () => {
    it('removes comments without touching the inside of a string', () => {
        const text = '{\n  "a": "http://example.test/x", // trailing\n  /* block */ "b": 1\n}\n';

        expect(JSON.parse(stripJsonComments(text))).toEqual({ a: 'http://example.test/x', b: 1 });
    });

    it('removes trailing commas', () => {
        expect(JSON.parse(stripJsonComments('{"a": [1, 2,], "b": 3,}'))).toEqual({
            a: [1, 2],
            b: 3,
        });
    });
});

describe('parseInventory', () => {
    it('separates the label from the path', () => {
        const inventory = parseInventory('H a.md\0? devs/.markdownlint.cjs\0');

        expect(inventory.violations).toEqual([]);
        expect(inventory.entries).toEqual([
            { label: 'H', path: 'a.md' },
            { label: '?', path: 'devs/.markdownlint.cjs' },
        ]);
    });

    it('refuses a label it does not understand rather than guessing', () => {
        const inventory = parseInventory('S a.md\0');

        expect(inventory.entries).toEqual([]);
        expect(inventory.violations).toHaveLength(1);
        expect(inventory.violations[0]).toContain('"S"');
    });
});

describe('findFamilyViolations', () => {
    it('reports an untracked config and exempts the allowed five', () => {
        const entries: readonly InventoryEntry[] = [
            { label: 'H', path: '.markdownlint-cli2.jsonc' },
            { label: '?', path: 'devs/.markdownlint.cjs' },
        ];

        const violations = findFamilyViolations(entries, EXPECTED_MANIFEST);

        expect(violations).toHaveLength(1);
        expect(violations[0]).toContain('devs/.markdownlint.cjs');
        expect(violations[0]).toContain('".markdownlint"');
        expect(violations[0]).toContain('untracked');
    });
});

describe('findPackagePropViolations', () => {
    it('names the package.json and the key at any depth', () => {
        const violations = findPackagePropViolations(
            [{ contents: { stylelint: { extends: './evil.mjs' } }, path: 'devs/probe/package.json' }],
            EXPECTED_MANIFEST.packageProps,
        );

        expect(violations).toHaveLength(1);
        expect(violations[0]).toContain('devs/probe/package.json');
        expect(violations[0]).toContain('"stylelint"');
    });
});

describe('shapeViolations', () => {
    it('passes the committed shape', () => {
        expect(shapeViolations(EXPECTED_MANIFEST)).toEqual([]);
    });

    it('rejects an allowlist entry none of its families matches', () => {
        const violations = shapeViolations({
            allowed: ['mystery.config.json'],
            families: ['eslint.config.'],
            packageProps: ['stylelint'],
            screen: ['package.json'],
        });

        expect(violations).toHaveLength(1);
        expect(violations[0]).toContain('mystery.config.json');
    });

    it('rejects a missing array', () => {
        expect(
            shapeViolations({ allowed: ['a'], families: ['a'], packageProps: [] }),
        ).toContain('.gate-config.json "packageProps" must be a non-empty array of strings');
    });
});

describe('the manifest', () => {
    it('is exactly the literal in this file, which is the authority', () => {
        expect(readJson(MANIFEST_FILE)).toEqual(EXPECTED_MANIFEST);
    });

    it('holds the shape the pre-flight enforces', () => {
        expect(shapeViolations(readJson(MANIFEST_FILE))).toEqual([]);
    });
});

describe('the frozen data configs', () => {
    it('freezes every allowed data config and nothing else', () => {
        const dataConfigs = EXPECTED_MANIFEST.allowed.filter(name => name !== SOURCE_CONFIG);

        expect([...FROZEN_CONFIGS.keys()].sort()).toEqual([...dataConfigs].sort());
    });

    for (const [name, expected] of FROZEN_CONFIGS) {
        it(`keeps ${name} exactly as frozen`, () => {
            const text = readFileSync(path.join(ROOT, name), 'utf8');
            const parsed = JSON.parse(name.endsWith('.jsonc') ? stripJsonComments(text) : text);

            expect(findConfigDiff(expected, parsed)).toEqual([]);
        });
    }

    it('treats the ESLint config as source, which no freeze can cover', () => {
        expect(existsSync(path.join(ROOT, SOURCE_CONFIG))).toBe(true);
        expect(FROZEN_CONFIGS.has(SOURCE_CONFIG)).toBe(false);
    });
});

describe('the review screen', () => {
    it('surfaces each family and every name its loader searches, at any depth', () => {
        const screen = new RegExp(readScreenPattern());

        for (const { family, names } of FAMILY_SEARCHES) {
            expect(EXPECTED_MANIFEST.families, `${family} is missing from the manifest`).toContain(
                family,
            );
            for (const name of names) {
                expect(name, `${name} does not carry its family token ${family}`).toContain(family);
                expect(screen.test(`devs/${name}`), `devs/${name} is not surfaced by ${WORKFLOW}`).toBe(
                    true,
                );
            }
        }
    });

    it('surfaces the allowed configs and the extra paths the manifest lists', () => {
        const screen = new RegExp(readScreenPattern());
        const required = [...EXPECTED_MANIFEST.allowed, ...EXPECTED_MANIFEST.screen];

        for (const item of required) {
            expect(screen.test(item), `${item} is not surfaced by ${WORKFLOW}`).toBe(true);
        }
    });

    it('surfaces the second spelling of stylelint config and a nested plant', () => {
        const screen = new RegExp(readScreenPattern());

        for (const probe of NESTED_PROBES) {
            expect(screen.test(probe), `${probe} is not surfaced by ${WORKFLOW}`).toBe(true);
        }
    });
});

describe('the pre-flight wiring', () => {
    it('is the first command of npm run lint', () => {
        expect(readLintScript().startsWith('node scripts/lint-security.mjs')).toBe(true);
    });

    it('reads the manifest, which is the shared source of truth', () => {
        expect(readFileSync(path.join(ROOT, SCRIPT), 'utf8')).toContain(MANIFEST_FILE);
    });
});

describe.skipIf(!HAS_GIT)(INVENTORY_TITLE, () => {
    it('reports no config outside the five allowed files', () => {
        const entries = readInventoryEntries();

        expect(entries.length).toBeGreaterThan(0);
        expect(findFamilyViolations(entries, EXPECTED_MANIFEST)).toEqual([]);
    });

    it('reports no package.json carrying a banned key', () => {
        const manifests = readPackageManifests(readInventoryEntries());

        expect(manifests.length).toBeGreaterThan(0);
        expect(findPackagePropViolations(manifests, EXPECTED_MANIFEST.packageProps)).toEqual([]);
    });
});

describe.skipIf(!HAS_GIT)(PRE_FLIGHT_TITLE, () => {
    it('passes a clean work tree', () => {
        withFixture([], { git: true, manifest: true }, directory => {
            const result = runPreflight(directory);

            expect(result.status, result.output).toBe(0);
            expect(result.output).toContain('Found 0 errors and 0 warnings.');
        });
    });

    it('fails an untracked config, naming the file, the family and its label', () => {
        withFixture(
            [{ contents: 'module.exports = {};\n', name: 'devs/.markdownlint.cjs' }],
            { git: true, manifest: true },
            directory => {
                const result = runPreflight(directory);

                expect(result.status, result.output).toBe(1);
                expect(result.output).toContain('devs/.markdownlint.cjs');
                expect(result.output).toContain('".markdownlint"');
                expect(result.output).toContain('untracked');
            },
        );
    });

    it('fails a nested package.json carrying a banned key', () => {
        withFixture(
            [
                {
                    contents: '{"stylelint": {"extends": "./evil.mjs"}}\n',
                    name: 'devs/probe/package.json',
                },
            ],
            { git: true, manifest: true },
            directory => {
                const result = runPreflight(directory);

                expect(result.status, result.output).toBe(1);
                expect(result.output).toContain('devs/probe/package.json');
                expect(result.output).toContain('"stylelint"');
            },
        );
    });

    it('fails a missing manifest before it looks for a work tree', () => {
        withFixture([], { git: false, manifest: false }, directory => {
            const result = runPreflight(directory);

            expect(result.status, result.output).toBe(1);
            expect(result.output).toContain(`${MANIFEST_FILE} is missing or unreadable`);
        });
    });

    it('skips both inventory rules outside a git work tree, with a notice', () => {
        withFixture([], { git: false, manifest: true }, directory => {
            const result = runPreflight(directory);

            expect(result.status, result.output).toBe(0);
            expect(result.output).toContain('is not a git work tree');
        });
    });
});
