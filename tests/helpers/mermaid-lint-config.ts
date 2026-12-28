import { isRecord } from './package-overrides';

/**
 * Pure guard for the repository's mermaid-lint configuration.
 *
 * mermaid-lint imports a JavaScript config when it finds one, so a
 * `.mermaidlintrc.js` or `mermaid-lint.config.js` in the tree is arbitrary code
 * execution inside `npm run lint`. The search order is
 * `package.json#mermaidLint`, `.mermaidlintrc`, `.mermaidlintrc.json`, then the
 * JavaScript names, then `mermaid-lint.config.*`
 * (`packages/core/src/config.ts` in the upstream package). A committed JSON
 * config therefore shadows a JavaScript one that a pull request merely adds —
 * the property this suite exists to keep true. Upstream's
 * `docs/configuration.md` lists that order inverted, so the precedence is
 * asserted here rather than trusted to prose.
 *
 * The guard covers the search places, not only the JavaScript files:
 *
 * - a JavaScript config anywhere in the list is executed;
 * - the extensionless `.mermaidlintrc` outranks the JSON and overrides it
 *   silently (measured on 0.87.0: no error, exit 0), so it can flip `strict`,
 *   add `ignore`, or switch `mermaid` to `project`;
 * - a `mermaidLint` key in `package.json` outranks everything;
 * - deleting `.mermaidlintrc.json` re-enables a JavaScript config on the next
 *   run, which the "missing" check catches;
 * - an inexact pin, or a lockfile that has drifted from the pin, puts
 *   unreviewed code in the lint step: `node_modules` was once 0.86.2 against a
 *   0.87.0 lockfile, which is how this suite came to be.
 *
 * Pure by design, mirroring `package-overrides.ts`: no filesystem access, no
 * console, no `any`, so every branch is exercisable with synthetic fixtures.
 */

/** JavaScript config names mermaid-lint would import, in its search order. */
export const JAVASCRIPT_CONFIGS: readonly string[] = [
    '.mermaidlintrc.js',
    '.mermaidlintrc.cjs',
    '.mermaidlintrc.mjs',
    'mermaid-lint.config.js',
    'mermaid-lint.config.cjs',
    'mermaid-lint.config.mjs',
];

/** The config this repository commits, and the file name that outranks it. */
const CONFIG = '.mermaidlintrc.json';
const BARE_CONFIG = '.mermaidlintrc';

const PACKAGE = '@mermaid-lint/cli';

/** An exact version, including a prerelease or build suffix. */
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

export interface MermaidLintRepositoryState {
    /** Parsed contents of `.mermaidlintrc.json`, or undefined when it is absent. */
    readonly config: unknown;
    /** Version of `@mermaid-lint/cli` resolved in `package-lock.json`. */
    readonly lockfileVersion: string | undefined;
    /** Parsed `package.json`. */
    readonly manifest: unknown;
    /** File names present at the repository root. */
    readonly rootFiles: readonly string[];
}

/**
 * Report every way the checked-out tree's mermaid-lint setup could run code or
 * drift from its pin. An empty array means the guard passes.
 */
export function findConfigViolations(
    state: MermaidLintRepositoryState,
): readonly string[] {
    const violations: string[] = [];

    for (const name of JAVASCRIPT_CONFIGS) {
        if (state.rootFiles.includes(name)) {
            violations.push(
                `${name} is a JavaScript config: mermaid-lint imports it, which runs code inside the lint step`,
            );
        }
    }
    if (state.rootFiles.includes(BARE_CONFIG)) {
        violations.push(
            `${BARE_CONFIG} outranks ${CONFIG} and overrides it silently; keep the settings in ${CONFIG}`,
        );
    }
    if (!state.rootFiles.includes(CONFIG)) {
        violations.push(
            `${CONFIG} is missing; without it a JavaScript config found later would execute`,
        );
    }

    violations.push(...configViolations(state.config));
    violations.push(...manifestViolations(state.manifest, state.lockfileVersion));
    return violations;
}

/**
 * Version of `name` that `package-lock.json` resolves, or undefined when the
 * lockfile is unreadable or does not carry the package.
 */
export function resolvedDependencyVersion(
    lockfile: unknown,
    name: string,
): string | undefined {
    if (!isRecord(lockfile) || !isRecord(lockfile.packages)) return undefined;
    const entry = lockfile.packages[`node_modules/${name}`];
    if (!isRecord(entry)) return undefined;
    return typeof entry.version === 'string' ? entry.version : undefined;
}

/**
 * The config's own settings. Only keys that change what runs or what is
 * enforced are checked; the tool's remaining knobs are left to the config.
 */
function configViolations(config: unknown): readonly string[] {
    if (config === undefined) return [];
    if (!isRecord(config)) return [`${CONFIG} must hold a JSON object`];

    const violations: string[] = [];
    if (config.mermaid !== 'bundled') {
        violations.push(
            `${CONFIG} must set "mermaid": "bundled" so the verdict uses the pinned engine; "project" loads whatever the tree installs`,
        );
    }
    if (config.rules !== undefined) {
        if (!isRecord(config.rules)) {
            violations.push(`${CONFIG} "rules" must hold an object`);
        } else {
            for (const [rule, severity] of Object.entries(config.rules)) {
                if (severity === 'off') {
                    violations.push(
                        `${CONFIG} turns rule "${rule}" off; a disabled rule cannot fail the step`,
                    );
                }
            }
        }
    }
    return violations;
}

/** The pin, its lockfile agreement, and the key that outranks the config file. */
function manifestViolations(
    manifest: unknown,
    lockfileVersion: string | undefined,
): readonly string[] {
    if (!isRecord(manifest)) return ['package.json is not a JSON object'];

    const violations: string[] = [];
    if (Object.hasOwn(manifest, 'mermaidLint')) {
        violations.push(
            `package.json declares "mermaidLint", which outranks ${CONFIG} in the search order`,
        );
    }
    const devDependencies = manifest.devDependencies;
    const pin = isRecord(devDependencies) ? devDependencies[PACKAGE] : undefined;
    if (typeof pin !== 'string') {
        return [...violations, `${PACKAGE} is not a devDependency`];
    }
    if (!EXACT_VERSION.test(pin)) {
        violations.push(
            `${PACKAGE} must be pinned to an exact version (found "${pin}"), because a range lets unreviewed code into the lint step`,
        );
    }
    if (lockfileVersion !== pin) {
        violations.push(
            `package-lock.json resolves ${PACKAGE} at ${lockfileVersion ?? 'nothing'} but package.json pins ${pin}`,
        );
    }
    return violations;
}
