import { spawnSync } from 'node:child_process';
import {
    existsSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { JAVASCRIPT_CONFIGS } from '../helpers/mermaid-lint-config';
import { isRecord } from '../helpers/package-overrides';

/**
 * Behavioural guard for the mermaid-lint config shadow.
 *
 * `tests/dependencies/mermaid-lint-config.test.ts` asserts the state of the tree:
 * no JavaScript config exists, `.mermaidlintrc.json` is committed, the pin is
 * exact. What it cannot assert is that the JSON still *wins* — that is a property
 * of mermaid-lint's search, not of our files. So this suite runs the installed
 * binary in throwaway directories and watches what happens.
 *
 * Two layers, because they fail differently:
 *
 * 1. Spawn cases. A marker file written by a JavaScript config is the signal: if
 *    it appears behind our JSON, the shadow is gone. A positive control proves the
 *    harness can see execution at all, so "no marker" is evidence rather than a
 *    broken fixture. Every fixture config is a verbatim copy of the committed
 *    `.mermaidlintrc.json`, so the same runs also prove the installed version still
 *    accepts our real config, and that `strict` still fails a warning.
 * 2. A canary over the shipped `searchPlaces` array. Behaviour cases only exercise
 *    names we already know; the canary compares the whole list, in order, so an
 *    insertion (a `.mermaidlintrc.yaml` ahead of ours), a removal, a reorder or an
 *    extension change fails with the entry named. It also keeps that list, the
 *    `JAVASCRIPT_CONFIGS` constant and the review workflow's grep in agreement.
 *
 * Upgrading mermaid-lint is expected to be silent here. Any failing assertion names
 * the installed version, so the response is to read the release notes and update the
 * expectation deliberately — never to loosen the assertion. Both suites skip, naming
 * the missing path, when `npm ci` has not run; but an installed package whose list cannot
 * be read fails, naming the file and version, because that is the drift the canary exists
 * to catch and a skip would be a silent pass.
 */

const ROOT = path.join(import.meta.dirname, '..', '..');
const CLI_PACKAGE = '@mermaid-lint/cli';
const CORE_PACKAGE = '@mermaid-lint/core';
const CONFIG_FILE = '.mermaidlintrc.json';
const MARKER_FILE = 'mermaid-lint-config-executed';
const WORKFLOW = path.join('.agents', 'workflows', 'review-pr.md');

/** A diagram with no findings: `strict` lets it through. */
const CLEAN_DIAGRAM = ['```mermaid', 'flowchart LR', '    A --> B', '```', ''].join('\n');

/** `graph` is legacy syntax, so `prefer-flowchart` warns and `strict` fails it. */
const WARNING_DIAGRAM = ['```mermaid', 'graph TD', '    A --> B', '```', ''].join('\n');

/**
 * What a config file does when it runs: leave a marker, then hand back a config the
 * tool would accept. CommonJS matches what a contributor would add as `.js`.
 */
const COMMONJS_CONFIG = `const { writeFileSync } = require('node:fs');
const path = require('node:path');
writeFileSync(path.join(__dirname, '${MARKER_FILE}'), 'executed');
module.exports = { mermaid: 'bundled' };
`;

/**
 * The same for `.mjs`. It has to be real ESM: a CommonJS body in an ESM config is a
 * config error (measured: exit 2, marker never written), which would let the shadow
 * cases pass for the wrong reason.
 */
const ESM_CONFIG = `import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
writeFileSync(path.join(here, '${MARKER_FILE}'), 'executed');
export default { mermaid: 'bundled' };
`;

/**
 * The search order the shadow depends on, as shipped in 0.87.0
 * (`node_modules/@mermaid-lint/core/dist/src/config.js`). Asserted exactly: the
 * committed `.mermaidlintrc.json` is effective only while it precedes every other
 * config name, JavaScript or not.
 */
const EXPECTED_SEARCH_PLACES: readonly string[] = [
    'package.json',
    '.mermaidlintrc',
    '.mermaidlintrc.json',
    '.mermaidlintrc.js',
    '.mermaidlintrc.cjs',
    '.mermaidlintrc.mjs',
    'mermaid-lint.config.js',
    'mermaid-lint.config.cjs',
    'mermaid-lint.config.mjs',
];

/** `package.json` key that outranks every config file in the search. */
const EXPECTED_PACKAGE_PROP = 'mermaidLint';

interface CliInstallation {
    /** Absolute path to the CLI entry point, resolved from the package's `bin`. */
    readonly entry: string;
    /** Version of the installed package, for failure messages. */
    readonly version: string;
}

interface CaseResult {
    readonly exitCode: number | null;
    /** Whether the JavaScript config in the case left its marker. */
    readonly marker: boolean;
    readonly output: string;
}

interface ShippedSearch {
    readonly packageProp: string;
    readonly searchPlaces: readonly string[];
    /** File the list was read from, relative to the repository root. */
    readonly source: string;
}

/**
 * What reading the shipped list found. `absent` means `npm ci` has not run, so the
 * canary skips. `unreadable` means the package is installed but its list could not be
 * read — a moved literal, a changed dist layout, an unparseable manifest — which is
 * the drift the canary exists to catch, so it fails rather than skips.
 */
type ShippedSearchResult =
    | { readonly kind: 'absent' }
    | { readonly kind: 'found'; readonly search: ShippedSearch }
    | { readonly kind: 'unreadable'; readonly reason: string };

type Fixtures = readonly (readonly [string, string])[];

/**
 * Every JavaScript name mermaid-lint would import, paired with a fixture that
 * writes the marker. Each one is tried behind the committed config, where it must
 * never run.
 */
const SHADOW_CASES: Fixtures = [
    ['.mermaidlintrc.js', COMMONJS_CONFIG],
    ['.mermaidlintrc.cjs', COMMONJS_CONFIG],
    ['.mermaidlintrc.mjs', ESM_CONFIG],
    ['mermaid-lint.config.js', COMMONJS_CONFIG],
    ['mermaid-lint.config.cjs', COMMONJS_CONFIG],
    ['mermaid-lint.config.mjs', ESM_CONFIG],
];

/**
 * The installed CLI, or undefined when `npm ci` has not run. Resolved from the
 * package's own `bin` map rather than the `node_modules/.bin` shim, whose symlink
 * does not exist on Windows.
 */
function readCliInstallation(): CliInstallation | undefined {
    const packageDir = path.join(ROOT, 'node_modules', ...CLI_PACKAGE.split('/'));
    const manifestPath = path.join(packageDir, 'package.json');
    if (!existsSync(manifestPath)) return undefined;

    const manifest: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'));
    if (!isRecord(manifest)) return undefined;

    const fromString = typeof manifest.bin === 'string' ? manifest.bin : undefined;
    const fromMap = isRecord(manifest.bin) ? manifest.bin['mermaid-lint'] : undefined;
    const entry = fromString ?? fromMap;
    if (typeof entry !== 'string') return undefined;

    return {
        entry: path.resolve(packageDir, entry),
        version: typeof manifest.version === 'string' ? manifest.version : 'unknown',
    };
}

/**
 * The committed config's text, so every case runs against the object we ship rather
 * than a paraphrase of it. Undefined when the file is missing, which is itself a
 * violation the state guard reports: the cases then run without a config, the
 * JavaScript fixtures execute, and this suite fails too.
 */
function readCommittedConfig(): string | undefined {
    const file = path.join(ROOT, CONFIG_FILE);
    return existsSync(file) ? readFileSync(file, 'utf8') : undefined;
}

/** The config the case writes: the committed JSON first, then the extra files. */
function withCommittedConfig(extra: Fixtures): Fixtures {
    const committed = readCommittedConfig();
    if (committed === undefined) return extra;
    return [[CONFIG_FILE, committed], ...extra];
}

function requireCli(): CliInstallation {
    const cli = readCliInstallation();
    if (cli === undefined) {
        throw new Error(
            `node_modules/${CLI_PACKAGE}/package.json is absent or declares no bin entry`,
        );
    }
    return cli;
}

/**
 * Run one case in a directory of its own. The search walks up from `cwd`, so the
 * spawn must happen *inside* the temporary directory; running from the repository
 * root would silently test the repository's own config instead.
 */
function runCase(fixtures: Fixtures, document: string): CaseResult {
    const cli = requireCli();
    const directory = mkdtempSync(path.join(tmpdir(), 'mermaid-lint-'));
    try {
        for (const [name, contents] of fixtures) {
            writeFileSync(path.join(directory, name), contents);
        }
        writeFileSync(path.join(directory, 'diagram.md'), document);

        const result = spawnSync(process.execPath, [cli.entry, 'diagram.md'], {
            cwd: directory,
            encoding: 'utf8',
            // The search reads any package.json it meets on the way up. Keeping the
            // home and temp directories inside the case keeps a machine's own files
            // out of the result.
            env: {
                ...process.env,
                APPDATA: directory,
                HOME: directory,
                TEMP: directory,
                TMPDIR: directory,
                USERPROFILE: directory,
            },
            timeout: 20_000,
        });

        return {
            exitCode: result.status,
            marker: existsSync(path.join(directory, MARKER_FILE)),
            output: `${result.stdout}${result.stderr}`,
        };
    } finally {
        rmSync(directory, { force: true, recursive: true });
    }
}

/** Failure message carrying the version, exit code and output of the run. */
function describeRun(label: string, result: CaseResult): string {
    const version = requireCli().version;
    return `${label} under mermaid-lint ${version} exited ${String(result.exitCode)}: ${result.output.trim()}`;
}

/**
 * The shipped `searchPlaces` array and `packageProp`, read out of the package's own
 * source. Neither is exported from `@mermaid-lint/core`, so the literal is the only
 * route; if it moves, the failure names the file that was searched.
 */
function readShippedSearch(): ShippedSearchResult {
    const packageDir = path.join(ROOT, 'node_modules', ...CORE_PACKAGE.split('/'));
    const manifestPath = path.join(packageDir, 'package.json');
    if (!existsSync(manifestPath)) return { kind: 'absent' };

    const version = readPackageVersion(manifestPath);
    const distPath = path.join(packageDir, 'dist', 'src', 'config.js');
    const srcPath = path.join(packageDir, 'src', 'config.ts');
    const source = existsSync(distPath) ? distPath : existsSync(srcPath) ? srcPath : undefined;
    if (source === undefined) {
        return {
            kind: 'unreadable',
            reason: `${CORE_PACKAGE} ${version} ships neither ${path.relative(ROOT, distPath)} nor ${path.relative(ROOT, srcPath)}`,
        };
    }

    const text = readFileSync(source, 'utf8');
    const places = /searchPlaces:\s*\[([^\]]*)\]/.exec(text);
    const prop = /packageProp:\s*'([^']+)'/.exec(text);
    const list = places?.[1];
    const packageProp = prop?.[1];
    if (list === undefined || packageProp === undefined) {
        return {
            kind: 'unreadable',
            reason: `${path.relative(ROOT, source)} (${CORE_PACKAGE} ${version}) carries no searchPlaces and packageProp literal`,
        };
    }

    return {
        kind: 'found',
        search: {
            packageProp,
            searchPlaces: list
                .split(',')
                .map(entry => entry.trim().replace(/^['"]|['"]$/g, ''))
                .filter(entry => entry.length > 0),
            source: path.relative(ROOT, source),
        },
    };
}

/** Version the installed package declares, or `unknown` when its manifest is unusable. */
function readPackageVersion(manifestPath: string): string {
    try {
        const manifest: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'));
        return isRecord(manifest) && typeof manifest.version === 'string'
            ? manifest.version
            : 'unknown';
    } catch {
        return 'unknown';
    }
}

function requireShipped(): ShippedSearch {
    switch (SHIPPED.kind) {
        case 'found':
            return SHIPPED.search;
        case 'unreadable':
            throw new Error(SHIPPED.reason);
        default:
            throw new Error(`node_modules/${CORE_PACKAGE} is not installed; run npm ci`);
    }
}

/** Suite title: the file it read, or why it is skipping or failing. */
function searchTitle(shipped: ShippedSearchResult): string {
    switch (shipped.kind) {
        case 'found':
            return `the installed search order, read from ${shipped.search.source}`;
        case 'unreadable':
            return `the installed search order (unreadable: ${shipped.reason})`;
        default:
            return `the installed search order (skipped: node_modules/${CORE_PACKAGE}/package.json is absent)`;
    }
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

const CLI = readCliInstallation();
const SHIPPED = readShippedSearch();

const BEHAVIOUR_TITLE = CLI === undefined
    ? `mermaid-lint behaviour (skipped: node_modules/${CLI_PACKAGE}/package.json is absent or has no bin entry)`
    : `mermaid-lint ${CLI.version} resolves the committed config ahead of a JavaScript one`;

const SEARCH_TITLE = searchTitle(SHIPPED);

describe.skipIf(CLI === undefined)(BEHAVIOUR_TITLE, () => {
    it('accepts the committed config on a diagram with no findings', () => {
        const result = runCase(withCommittedConfig([]), CLEAN_DIAGRAM);

        expect(result.exitCode, describeRun('the clean diagram', result)).toBe(0);
    }, 20_000);

    for (const [name, contents] of SHADOW_CASES) {
        it(`does not run ${name} added behind the committed config`, () => {
            const result = runCase(withCommittedConfig([[name, contents]]), CLEAN_DIAGRAM);

            expect(result.exitCode, describeRun(name, result)).toBe(0);
            expect(result.marker, `${name} ran instead of being shadowed`).toBe(false);
        }, 20_000);
    }

    it('runs a JavaScript config when the committed JSON is absent (control)', () => {
        const commonjs = runCase([['.mermaidlintrc.js', COMMONJS_CONFIG]], CLEAN_DIAGRAM);
        expect(commonjs.exitCode, describeRun('the CommonJS control', commonjs)).toBe(0);
        expect(
            commonjs.marker,
            'the CommonJS fixture did not run, so the cases above proved nothing',
        ).toBe(true);

        const esm = runCase([['mermaid-lint.config.mjs', ESM_CONFIG]], CLEAN_DIAGRAM);
        expect(esm.exitCode, describeRun('the ESM control', esm)).toBe(0);
        expect(esm.marker, 'the ESM fixture did not run, so the cases above proved nothing').toBe(
            true,
        );
    }, 20_000);

    it('fails a warning under the committed config', () => {
        const result = runCase(withCommittedConfig([]), WARNING_DIAGRAM);

        expect(result.exitCode, describeRun('the legacy-syntax diagram', result)).toBe(1);
        expect(result.output).toContain('prefer-flowchart');
    }, 20_000);
});

describe.skipIf(SHIPPED.kind === 'absent')(SEARCH_TITLE, () => {
    it('is exactly the list the shadow depends on, in order', () => {
        const shipped = requireShipped();

        expect(shipped.searchPlaces).toEqual([...EXPECTED_SEARCH_PLACES]);
        expect(shipped.packageProp).toBe(EXPECTED_PACKAGE_PROP);
    });

    it('lists exactly the JavaScript names the guard forbids', () => {
        const executable = requireShipped().searchPlaces.filter(name => /\.(?:c|m)?js$/.test(name));

        expect([...executable].sort()).toEqual([...JAVASCRIPT_CONFIGS].sort());
    });

    it('lists only names the review workflow would surface', () => {
        const screen = new RegExp(readScreenPattern());

        for (const name of requireShipped().searchPlaces) {
            expect(screen.test(name), `${name} is not listed by ${WORKFLOW}`).toBe(true);
        }
    });
});
