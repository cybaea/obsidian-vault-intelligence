import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

/**
 * Two jobs, in this order:
 *
 * 1. The gate config inventory. Every tool in `npm run lint` discovers its config
 *    by walking the tree, and the JavaScript forms are imported, so a config file
 *    a pull request merely adds runs code on this machine. This rule refuses any
 *    such name outside the five committed files, plus the `package.json` fields a
 *    loader reads ahead of them. It runs first in `lint`, before `eslint` can
 *    import anything.
 * 2. The pattern scan, which reports error-severity findings and warnings.
 *
 * Error-severity findings and inventory violations fail the run; warnings are
 * advisory and are only counted. The summary names both counts.
 *
 * `--root <dir>` is test-only: it points both jobs at a throwaway directory so
 * `tests/dependencies/gate-config.test.ts` can prove the failing paths without
 * planting files in the repository. The default is the script's own parent.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** The manifest the gate config rules read: the single source of truth. */
const MANIFEST_FILE = '.gate-config.json';

/** The four arrays the manifest must carry. */
const MANIFEST_KEYS = ['allowed', 'families', 'packageProps', 'screen'];

/** `git ls-files -t` labels: `H` for an index entry, `?` for an untracked file. */
const INDEX_LABEL = 'H';
const UNTRACKED_LABEL = '?';

/** Length of the `H ` / `? ` prefix `git ls-files -t` writes before each path. */
const LABEL_PREFIX_LENGTH = 2;

function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}

function plural(count, singular) {
    return count === 1 ? singular : `${singular}s`;
}

/** The directory to check: `--root <dir>` when given, otherwise the repo root. */
function resolveRoot(argv) {
    const index = argv.indexOf('--root');
    if (index === -1) return path.join(__dirname, '..');

    const value = argv[index + 1];
    if (value === undefined || value.length === 0) {
        throw new Error('--root requires a directory argument');
    }
    return path.resolve(value);
}

/**
 * Read and validate the manifest. A missing, unreadable or unparsable manifest is
 * a violation rather than a skip: a deleted manifest must not become a bypass.
 *
 * Returns `manifest` only when the shape is usable, and `violations` either way.
 */
function readManifest(rootDir) {
    const file = path.join(rootDir, MANIFEST_FILE);
    let text;
    try {
        text = fs.readFileSync(file, 'utf8');
    } catch (error) {
        return {
            violations: [
                `${MANIFEST_FILE} is missing or unreadable (${errorMessage(error)}); the gate config rules cannot run without it, so its absence is a failure rather than a bypass`,
            ],
        };
    }

    let parsed;
    try {
        parsed = JSON.parse(text);
    } catch (error) {
        return { violations: [`${MANIFEST_FILE} is not valid JSON (${errorMessage(error)})`] };
    }

    const violations = manifestShapeViolations(parsed);
    if (violations.length > 0) return { violations };

    return {
        manifest: {
            allowed: parsed.allowed,
            families: parsed.families,
            packageProps: parsed.packageProps,
            screen: parsed.screen,
        },
        violations: [],
    };
}

/**
 * Four arrays of non-empty strings, and an allowlist whose every entry matches one
 * of the manifest's own families, so a manifest cannot allow a name its own rule
 * would deny.
 */
function manifestShapeViolations(value) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return [`${MANIFEST_FILE} must hold a JSON object`];
    }

    const violations = [];
    for (const key of MANIFEST_KEYS) {
        const entries = value[key];
        if (!Array.isArray(entries) || entries.length === 0) {
            violations.push(`${MANIFEST_FILE} "${key}" must be a non-empty array of strings`);
            continue;
        }
        if (!entries.every(entry => typeof entry === 'string' && entry.length > 0)) {
            violations.push(`${MANIFEST_FILE} "${key}" must hold only non-empty strings`);
        }
    }
    if (violations.length > 0) return violations;

    for (const name of value.allowed) {
        if (!value.families.some(family => name.includes(family))) {
            violations.push(
                `${MANIFEST_FILE} allows "${name}", which none of its families matches: the allowlist would be dead, or the family list incomplete`,
            );
        }
    }
    return violations;
}

/**
 * The working tree's files, labelled by git. `-o` adds untracked files, which the
 * gate still lints, and `-c` adds index entries, which is where a force-added file
 * in a gitignored directory shows up. A record the label rule cannot classify fails
 * the run rather than being guessed at.
 */
function readInventory(rootDir) {
    try {
        execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
            cwd: rootDir,
            encoding: 'utf8',
            stdio: 'pipe',
        });
    } catch {
        return { kind: 'outside-work-tree' };
    }

    let output;
    try {
        output = execFileSync('git', ['ls-files', '-o', '-c', '--exclude-standard', '-z', '-t'], {
            cwd: rootDir,
            encoding: 'utf8',
            maxBuffer: 64 * 1024 * 1024,
        });
    } catch (error) {
        return {
            kind: 'failed',
            reason: `git ls-files failed in ${rootDir} (${errorMessage(error)})`,
        };
    }

    const entries = [];
    for (const record of output.split('\0')) {
        if (record.length === 0) continue;

        const label = record.slice(0, 1);
        const filePath = record.slice(LABEL_PREFIX_LENGTH);
        const labelled = record.charAt(1) === ' ' && filePath.length > 0;
        if (!labelled || (label !== INDEX_LABEL && label !== UNTRACKED_LABEL)) {
            return {
                kind: 'failed',
                reason: `git ls-files returned ${JSON.stringify(record)}, which carries neither an "H " nor a "? " label; the inventory cannot be classified`,
            };
        }
        // A `git add -N` entry whose file was deleted is still in the index.
        if (fs.existsSync(path.join(rootDir, filePath))) entries.push({ label, path: filePath });
    }
    return { kind: 'entries', entries };
}

/** Every inventoried path outside `allowed` whose name belongs to a config family. */
function familyViolations(entries, manifest) {
    const allowed = new Set(manifest.allowed);
    const violations = [];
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
 * field rides around a path-only rule.
 */
function packagePropViolations(rootDir, entries, manifest) {
    const violations = [];
    for (const entry of entries) {
        if (path.basename(entry.path) !== 'package.json') continue;

        let value;
        try {
            value = JSON.parse(fs.readFileSync(path.join(rootDir, entry.path), 'utf8'));
        } catch (error) {
            violations.push(
                `${entry.path} cannot be parsed (${errorMessage(error)}), so its ${manifest.packageProps.join(', ')} keys cannot be checked`,
            );
            continue;
        }

        for (const key of manifest.packageProps) {
            if (!Object.hasOwn(value, key)) continue;
            violations.push(
                `${entry.path} declares the "${key}" key, which a loader reads ahead of the committed config file; keep the setting in the committed config`,
            );
        }
    }
    return violations;
}

/**
 * Run both gate config rules and return the number of violations, printing one
 * `[ERROR]` line each. Outside a work tree there is no inventory, so one loud
 * notice replaces both rules and nothing fails: a silent pass in this position
 * would be worse than the documented gap.
 */
function checkGateConfig(rootDir) {
    const stat = fs.statSync(rootDir, { throwIfNoEntry: false });
    if (!stat || !stat.isDirectory()) {
        console.log(`[ERROR] ${rootDir} is not a directory, so the gate config rules cannot run`);
        return 1;
    }

    const { manifest, violations } = readManifest(rootDir);
    if (manifest === undefined) {
        for (const violation of violations) console.log(`[ERROR] ${violation}`);
        return violations.length;
    }

    const inventory = readInventory(rootDir);
    if (inventory.kind === 'outside-work-tree') {
        console.log(
            `\nNOTICE: ${rootDir} is not a git work tree, so the gate config family rule and the package.json property rule are skipped. Nothing is verified by them in this run.`,
        );
        return 0;
    }
    if (inventory.kind === 'failed') {
        console.log(`[ERROR] ${inventory.reason}`);
        return 1;
    }

    const found = [
        ...familyViolations(inventory.entries, manifest),
        ...packagePropViolations(rootDir, inventory.entries, manifest),
    ];
    for (const violation of found) console.log(`[ERROR] ${violation}`);
    return found.length;
}

const dangerousPatterns = [
    {
        regex: /as\s+unknown\s+as\s+\{\s*new/g,
        message: "Dangerous constructor cast detected. Use a runtime check (typeof === 'function') before instantiating.",
        severity: 'error'
    },
    {
        // Use hex codes for backticks and dollar signs
        regex: /execSync\(\x60[^\x24\x60]*\x24\{(?![^}]*\.replace)[^}]+\}[^\x60]*\x60/g,
        message: "Potential command injection in execSync. Ensure variables are sanitized.",
        severity: 'warn'
    },
    {
        // Catch direct process.env usage in execSync
        regex: /execSync\([^)]*process\.env/g,
        message: "Direct use of process.env in execSync is dangerous. Sanitize into a variable first.",
        severity: 'error'
    },
    {
        regex: /(?:writeFileSync|appendFileSync|writeFile|appendFile)\([^,]+,\s*(?![^,]*\.replace)[^,]*\$\{?(?:targets|latest|worker|data|msg|text|args|current|pkgContent|constantsContent)\b[^,]*\)/g,
        message: "Potential untrusted data written to file. Ensure variables are sanitized.",
        severity: 'warn'
    },
    {
        regex: /console\.(?:log|info|warn|error)\([^)]*(?![^)]*\.replace)[^)]*\$\{?(?:targets|latest|worker|data|msg|text|args|q\.query|error|e|err)\b[^)]*\)/g,
        message: "Potential log injection. Ensure variables are sanitized with .replace(/\\n|\\r/g, '').",
        severity: 'warn'
    }
];

function scanFile(filePath) {
    const counts = { errors: 0, warnings: 0 };
    if (filePath.includes('lint-security.mjs')) return counts;
    // Only scan scripts/ directory for these specific shell/file/log patterns
    if (!filePath.includes('scripts/') && !filePath.endsWith('.mjs') && !filePath.endsWith('.cjs')) return counts;

    const fileContent = fs.readFileSync(filePath, 'utf8');
    const lines = fileContent.split('\n');

    dangerousPatterns.forEach(pattern => {
        let match;
        pattern.regex.lastIndex = 0;
        while ((match = pattern.regex.exec(fileContent)) !== null) {
            const lineNum = fileContent.substring(0, match.index).split('\n').length;
            const line = lines[lineNum - 1];

            if (line && line.includes('security-disable-line')) continue;

            console.log(`[${pattern.severity.toUpperCase()}] ${filePath}:${lineNum}: ${pattern.message}`);
            if (pattern.severity === 'error') {
                counts.errors++;
            } else {
                counts.warnings++;
            }
        }
    });

    return counts;
}

function walkDir(dir) {
    const counts = { errors: 0, warnings: 0 };
    const files = fs.readdirSync(dir);
    for (const file of files) {
        const filePath = path.join(dir, file);
        const stat = fs.statSync(filePath, { throwIfNoEntry: false });
        if (!stat) continue;

        if (stat.isDirectory()) {
            if (file !== 'node_modules' && file !== 'dist' && file !== '.git' && file !== '.tasks' && file !== '.agents' && file !== '.tmp') {
                const nested = walkDir(filePath);
                counts.errors += nested.errors;
                counts.warnings += nested.warnings;
            }
        } else if (file.endsWith('.ts') || file.endsWith('.mjs') || file.endsWith('.cjs')) {
            const scanned = scanFile(filePath);
            counts.errors += scanned.errors;
            counts.warnings += scanned.warnings;
        }
    }
    return counts;
}

const rootDir = resolveRoot(process.argv.slice(2));

console.log("Running Security Lint...");
const gateErrors = checkGateConfig(rootDir);
const findings = walkDir(rootDir);

const errorCount = gateErrors + findings.errors;
if (errorCount > 0) {
    process.exitCode = 1;
}

console.log(`\nFound ${errorCount} ${plural(errorCount, 'error')} and ${findings.warnings} ${plural(findings.warnings, 'warning')}.`);
if (findings.warnings > 0) {
    console.log("Warnings are advisory and do not fail the gate.");
}
