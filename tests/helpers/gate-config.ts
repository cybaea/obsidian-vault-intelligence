import { isRecord } from './package-overrides';

/**
 * Pure predicates for the gate config inventory.
 *
 * Every tool in `npm run lint` discovers its configuration by walking the tree:
 * ESLint resolves the nearest `eslint.config.*` per file, `markdownlint-cli2`
 * accepts `.markdownlint-cli2.*` and `.markdownlint.*`, stylelint searches through
 * cosmiconfig with `package.json` first, then `.stylelintrc*`, then
 * `.config/stylelintrc*`, then `stylelint.config.*`, and secretlint reads
 * `.secretlintrc*` or its `package.json` field from the working directory upward.
 * The JavaScript forms are imported, and the data forms can load code too — a
 * `customRules` entry, an `extends` target, an `outputFormatters` module, a plugin
 * path — so any such file in the tree is code execution inside the lint step.
 *
 * `.gate-config.json` carries the rules: the family substrings that are refused,
 * the five committed files they are refused everywhere except, the `package.json`
 * keys banned at any depth, and the extra paths the review screen must list. This
 * module evaluates them; `scripts/lint-security.mjs` runs the same rules before
 * ESLint can import anything, and both read the one manifest so they cannot drift.
 *
 * The freeze (`findConfigDiff`) is separate: a per-key allowlist cannot see inside
 * `config`, where a single `"default": false` silences every rule the file does not
 * name, so the four data configs are compared whole against literal expectations in
 * `tests/dependencies/gate-config.test.ts`.
 *
 * Pure by design, mirroring `package-overrides.ts`: no filesystem access, no
 * console, no `any`, so every branch is exercisable with synthetic fixtures.
 */

/** The four arrays `.gate-config.json` must carry, in the shipped order. */
export const MANIFEST_KEYS: readonly string[] = ['allowed', 'families', 'packageProps', 'screen'];

/** `git ls-files -t` label for an index entry. */
const INDEX_LABEL = 'H';

/** `git ls-files -t` label for an untracked file. */
const UNTRACKED_LABEL = '?';

/** Length of the `H ` / `? ` prefix `git ls-files -t` writes before each path. */
const LABEL_PREFIX_LENGTH = 2;

/** What the diff reports for a key one side does not carry. */
const ABSENT = 'nothing';

export interface GateManifest {
    /** Root-relative config files the family rule exempts, exactly. */
    readonly allowed: readonly string[];
    /** Substrings that mark a path as a gate config, at any depth. */
    readonly families: readonly string[];
    /** `package.json` keys a loader reads ahead of the committed config file. */
    readonly packageProps: readonly string[];
    /** Extra paths the pull request review screen must surface. */
    readonly screen: readonly string[];
}

/** One `git ls-files` record, after the label has been separated from its path. */
export interface InventoryEntry {
    /** `H` for an index entry, `?` for an untracked file. */
    readonly label: string;
    readonly path: string;
}

export interface Inventory {
    readonly entries: readonly InventoryEntry[];
    /** Records whose label is not `H` or `?`, which the guard refuses to guess at. */
    readonly violations: readonly string[];
}

/** A `package.json` read from the inventory, with its path for the message. */
export interface PackageManifest {
    readonly contents: unknown;
    readonly path: string;
}

/** Whether `value` is a non-empty string. */
function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0;
}

/**
 * The string members of an array. Callers run {@link shapeViolations} first, so
 * anything dropped here has already been reported; an empty result is not a pass.
 */
function stringArray(value: unknown): readonly string[] {
    if (!Array.isArray(value)) return [];

    const strings: string[] = [];
    for (const entry of value) {
        if (isNonEmptyString(entry)) strings.push(entry);
    }
    return strings;
}

/**
 * Split `git ls-files -t -z` output into labelled entries. A record whose second
 * character is not a space, or whose label is neither `H` nor `?`, is reported
 * instead of being treated as tracked or untracked by inference.
 */
export function parseInventory(output: string): Inventory {
    const entries: InventoryEntry[] = [];
    const violations: string[] = [];

    for (const record of output.split('\0')) {
        if (record.length === 0) continue;

        const label = record.slice(0, 1);
        const recordPath = record.slice(LABEL_PREFIX_LENGTH);
        if (record.charAt(1) !== ' ' || recordPath.length === 0) {
            violations.push(
                `git ls-files returned ${JSON.stringify(record)}, which carries neither an "H " nor a "? " label`,
            );
            continue;
        }
        if (label !== INDEX_LABEL && label !== UNTRACKED_LABEL) {
            violations.push(
                `${recordPath} carries the git index label "${label}"; the guard understands only H (in the index) and ? (untracked)`,
            );
            continue;
        }
        entries.push({ label, path: recordPath });
    }

    return { entries, violations };
}

/**
 * Shape violations for the parsed manifest: four arrays of non-empty strings, and
 * an allowlist whose every entry matches one of the manifest's own families, so a
 * manifest cannot allow a name its own rule would deny.
 */
export function shapeViolations(value: unknown): readonly string[] {
    if (!isRecord(value)) return ['.gate-config.json must hold a JSON object'];

    const violations: string[] = [];
    for (const key of MANIFEST_KEYS) {
        const entries = value[key];
        if (!Array.isArray(entries) || entries.length === 0) {
            violations.push(`.gate-config.json "${key}" must be a non-empty array of strings`);
            continue;
        }
        if (!entries.every(isNonEmptyString)) {
            violations.push(`.gate-config.json "${key}" must hold only non-empty strings`);
        }
    }
    if (violations.length > 0) return violations;

    const families = stringArray(value.families);
    for (const name of stringArray(value.allowed)) {
        if (!families.some(family => name.includes(family))) {
            violations.push(
                `.gate-config.json allows "${name}", which none of its families matches: the allowlist would be dead, or the family list incomplete`,
            );
        }
    }
    return violations;
}

/** Every inventoried path outside `allowed` whose name belongs to a config family. */
export function findFamilyViolations(
    entries: readonly InventoryEntry[],
    manifest: GateManifest,
): readonly string[] {
    const allowed = new Set(manifest.allowed);
    const violations: string[] = [];

    for (const entry of entries) {
        if (allowed.has(entry.path)) continue;

        const family = manifest.families.find(token => entry.path.includes(token));
        if (family === undefined) continue;

        const label = entry.label === INDEX_LABEL ? 'in the index' : 'untracked';
        violations.push(
            `${entry.path} (${label}) matches the "${family}" config family: the gate imports configs by discovery, so this file would run code during lint`,
        );
    }
    return violations;
}

/**
 * Every inventoried `package.json`, at any depth, carrying one of the banned keys.
 * Stylelint reads its `package.json` field ahead of `.stylelintrc.json`, and a
 * field rides around a rule that only looks at paths.
 */
export function findPackagePropViolations(
    manifests: readonly PackageManifest[],
    packageProps: readonly string[],
): readonly string[] {
    const violations: string[] = [];

    for (const manifest of manifests) {
        if (!isRecord(manifest.contents)) {
            violations.push(
                `${manifest.path} does not hold a JSON object, so its gate config keys cannot be checked`,
            );
            continue;
        }
        for (const key of packageProps) {
            if (!Object.hasOwn(manifest.contents, key)) continue;
            violations.push(
                `${manifest.path} declares the "${key}" key, which a loader reads ahead of the committed config file`,
            );
        }
    }
    return violations;
}

/** How a difference is reported: JSON for scalars and composites, a word for absence. */
function describeValue(value: unknown): string {
    if (value === undefined) return ABSENT;
    // `JSON.stringify` is undefined only for functions and symbols, which a
    // config file cannot hold either.
    return JSON.stringify(value) ?? ABSENT;
}

/**
 * Every structural difference between `expected` and `found`, each message
 * path-qualified (`config.default: expected true, found false`) so a failure names
 * the setting that moved rather than the file it lives in.
 */
export function findConfigDiff(
    expected: unknown,
    found: unknown,
    prefix = '',
): readonly string[] {
    const path = prefix.length === 0 ? '(root)' : prefix;

    if (isRecord(expected) && isRecord(found)) {
        const keys = [...new Set([...Object.keys(expected), ...Object.keys(found)])].sort();
        return keys.flatMap(key =>
            findConfigDiff(expected[key], found[key], prefix.length === 0 ? key : `${prefix}.${key}`),
        );
    }
    if (Array.isArray(expected) && Array.isArray(found)) {
        if (expected.length !== found.length) {
            return [
                `${path}: expected ${expected.length} entries, found ${found.length} (${describeValue(expected)} versus ${describeValue(found)})`,
            ];
        }
        return expected.flatMap((item, index) =>
            findConfigDiff(item, found[index], `${prefix}[${index}]`),
        );
    }
    if (Object.is(expected, found)) return [];

    return [`${path}: expected ${describeValue(expected)}, found ${describeValue(found)}`];
}

/**
 * Strip JSONC comments and trailing commas without touching the inside of a
 * string. JSONC has no direct dependency here and promoting the transitive one
 * would repeat the `js-yaml` argument in `workflow-hygiene.ts`; the committed
 * `.markdownlint-cli2.jsonc` is the only file parsed this way.
 */
export function stripJsonComments(text: string): string {
    const output: string[] = [];
    let index = 0;

    while (index < text.length) {
        const character = text.charAt(index);
        if (character === '"') {
            const end = stringEnd(text, index);
            output.push(text.slice(index, end));
            index = end;
            continue;
        }
        if (character === '/' && text.charAt(index + 1) === '/') {
            const end = text.indexOf('\n', index);
            index = end === -1 ? text.length : end;
            continue;
        }
        if (character === '/' && text.charAt(index + 1) === '*') {
            const end = text.indexOf('*/', index + 2);
            index = end === -1 ? text.length : end + 2;
            output.push(' ');
            continue;
        }
        if (character === ',' && closesNext(text, index + 1)) {
            index += 1;
            continue;
        }
        output.push(character);
        index += 1;
    }
    return output.join('');
}

/** Index just past the string literal starting at `start`, or the text's length. */
function stringEnd(text: string, start: number): number {
    let index = start + 1;
    while (index < text.length) {
        const character = text.charAt(index);
        if (character === '\\') {
            index += 2;
            continue;
        }
        if (character === '"') return index + 1;
        index += 1;
    }
    return text.length;
}

/** Whether the next non-whitespace character closes the composite a comma precedes. */
function closesNext(text: string, start: number): boolean {
    let index = start;
    while (index < text.length && /\s/.test(text.charAt(index))) index += 1;

    const next = text.charAt(index);
    return next === '}' || next === ']';
}
