/**
 * Anti-drift helpers for the `overrides` block in `package.json`.
 *
 * An `overrides` entry only takes effect when some package in the dependency
 * tree requests that name. When a parent package drops the dependency, the
 * override silently becomes dead weight: it protects nothing, it still shows up
 * as a security-looking pin, and Renovate keeps opening bump PRs for a package
 * that is not installed. Three such pins accumulated in this repository
 * (`glob`, `lodash-es`, `uuid`) before this guard existed.
 *
 * The check is deliberately reachability-based rather than version-based: a
 * live override may pin a `file:` stub (see `node-domexception`), so comparing
 * the override value with an installed version would produce false alarms.
 *
 * Pure by design: no filesystem access, no console, no `any`. The test file
 * supplies already-parsed documents so every branch is exercisable with
 * synthetic fixtures.
 */

/** Dependency fields that make a package "requested" by the tree. */
const DEPENDENCY_FIELDS: readonly string[] = [
    'dependencies',
    'devDependencies',
    'optionalDependencies',
    'peerDependencies',
];

export interface OverrideEvaluation {
    /** Human-readable paths of override keys that nothing requests. */
    readonly orphans: readonly string[];
}

export interface OverrideInputs {
    /** Parsed `package-lock.json`. */
    readonly lockfile: unknown;
    /** Parsed `package.json`. */
    readonly manifest: unknown;
}

/**
 * Collect every package name that some entry in the lockfile declares as a
 * dependency, devDependency, optionalDependency, or peerDependency.
 *
 * Counting `peerDependencies` biases the result toward calling a pin live,
 * which is the safe direction: it can never falsely block a legitimate pin.
 *
 * @throws If the lockfile is not an object or carries no `packages` map. The
 * message names the map rather than a lockfile version because npm lockfile v2
 * and newer both carry it, and the walk works on both.
 */
export function collectRequestedNames(lockfile: unknown): ReadonlySet<string> {
    if (!isRecord(lockfile)) {
        throw new Error('package-lock.json is not a JSON object; the overrides guard cannot evaluate this tree');
    }
    const packages = lockfile['packages'];
    if (!isRecord(packages)) {
        throw new Error('package-lock.json has no "packages" map (npm lockfile v2 or newer); the overrides guard cannot evaluate this tree');
    }

    const requested = new Set<string>();
    for (const entry of Object.values(packages)) {
        if (!isRecord(entry)) continue;
        for (const field of DEPENDENCY_FIELDS) {
            const declared = entry[field];
            if (!isRecord(declared)) continue;
            for (const name of Object.keys(declared)) {
                requested.add(name);
            }
        }
    }
    return requested;
}

/**
 * Report every `overrides` key that no package in the lockfile requests.
 *
 * Nested overrides (`{ "parent": { "child": "1.2.3" } }`) are walked
 * recursively and reported as `parent > child`. That is a liveness
 * approximation with one known blind spot: a dead parent is always caught, but
 * a dead child nested under a live parent can false-pass when some unrelated
 * package elsewhere in the tree requests the same name. The repository uses
 * only the flat form today, so the blind spot has no impact yet; it is recorded
 * here so whoever first introduces a nested override knows this check does not
 * fully verify it.
 */
export function evaluateOverrides(inputs: OverrideInputs): OverrideEvaluation {
    const requested = collectRequestedNames(inputs.lockfile);

    if (!isRecord(inputs.manifest)) {
        throw new Error('package.json is not a JSON object; the overrides guard cannot evaluate this tree');
    }
    const overrides = inputs.manifest['overrides'];
    if (overrides === undefined) return { orphans: [] };
    if (!isRecord(overrides)) {
        throw new Error('package.json "overrides" is not an object; the overrides guard cannot evaluate this tree');
    }

    const orphans: string[] = [];
    collectOrphans(overrides, [], requested, orphans);
    return { orphans };
}

/**
 * Report allowlist entries that no longer justify themselves, so the allowlist
 * cannot rot into the very cruft this guard exists to remove. An entry is stale
 * when the package it names is no longer an orphan (it became live again, or the
 * override was removed) or when its reason is blank.
 */
export function findStaleAllowlistEntries(
    orphans: readonly string[],
    allowlist: ReadonlyMap<string, string>,
): readonly string[] {
    const orphaned = new Set<string>(orphans);
    return [...allowlist.keys()].filter(name => !orphaned.has(name) || (allowlist.get(name) ?? '').trim() === '');
}

/** Narrow an `unknown` to a plain JSON object (not an array, not `null`). */
export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Strip a trailing version range so an override key can be compared with a bare
 * package name: `glob@^10` and `@scope/pkg@>=1` become `glob` and `@scope/pkg`.
 * The leading `@` of a scope is preserved by searching from index 1.
 */
export function normaliseOverrideKey(key: string): string {
    const rangeSeparator = key.indexOf('@', 1);
    return rangeSeparator === -1 ? key : key.slice(0, rangeSeparator);
}

function collectOrphans(
    overrides: Record<string, unknown>,
    prefix: readonly string[],
    requested: ReadonlySet<string>,
    orphans: string[],
): void {
    for (const [key, value] of Object.entries(overrides)) {
        const name = normaliseOverrideKey(key);
        if (!requested.has(name)) {
            orphans.push([...prefix, name].join(' > '));
            // A dead parent subsumes its children: reporting both would duplicate
            // the same finding under two names.
            continue;
        }
        if (isRecord(value)) {
            collectOrphans(value, [...prefix, name], requested, orphans);
        }
    }
}
