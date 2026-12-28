import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { isRecord } from '../helpers/package-overrides';

/**
 * Structural invariants for what `npm ci` installs.
 *
 * The gate config guard covers the code that runs during lint; this covers the
 * code that runs during install, which is the other half of the same problem. A
 * pull request can supply a lockfile nobody reads: a new package with an install
 * script executes on every machine that installs the tree, a changed `resolved`
 * host changes what is fetched without changing a version, and a `.npmrc` key
 * redirects the registry for the whole install.
 *
 * Structural only, by design: no entry counts and no version numbers, because
 * those drift on every bump and would turn a routine upgrade into a test edit.
 * What is asserted is the shape a human has to decide about:
 *
 * 1. exactly three packages run an install script, each with a written reason;
 * 2. every tarball comes from `registry.npmjs.org` with an integrity hash, and the
 *    single `link` entry is the reviewed `file:` override for the
 *    `node-domexception` stub;
 * 3. `.npmrc` carries exactly the two reviewed settings, and no registry redirect,
 *    scoped registry, auth token or git dependency.
 *
 * Everything is a pure function over parsed data, so the failing paths are
 * exercisable with synthetic input and the working tree stays untouched.
 */

const ROOT = path.join(import.meta.dirname, '..', '..');
const LOCKFILE = 'package-lock.json';
const NPMRC = '.npmrc';
const REGISTRY_PREFIX = 'https://registry.npmjs.org/';

/** The stub the `fetch-blob` override links to instead of the deprecated package. */
const STUB_LINK_TARGET = 'node_modules/fetch-blob/scripts/stubs/node-domexception';

/**
 * Packages allowed to run an install script, each with the reason it must. `npm ci`
 * executes these on every machine that installs the tree, so a fourth name is a
 * decision for a human rather than a bump to merge.
 */
const ALLOWED_INSTALL_SCRIPTS: ReadonlyMap<string, string> = new Map<string, string>([
    ['esbuild', 'its postinstall unpacks the platform binary; the build and the inline-worker plugin both need it'],
    ['fsevents', 'the macOS-only optional watcher behind `chokidar`; it compiles a native binding and is absent on Linux'],
    ['onnxruntime-node', 'the local embedding runtime; `.npmrc` sets `onnxruntime-node-install=skip`, which stops its downloader'],
]);

/** The one `link` entry the lockfile carries: the `file:` override for the stub. */
const ALLOWED_LINKS: ReadonlyMap<string, string> = new Map<string, string>([
    ['node_modules/node-domexception', STUB_LINK_TARGET],
]);

/** The two settings `.npmrc` carries, and nothing else. */
const ALLOWED_NPMRC: ReadonlyMap<string, string> = new Map<string, string>([
    ['legacy-peer-deps', 'true'],
    ['onnxruntime-node-install', 'skip'],
]);

/**
 * Keys that redirect or authenticate the registry. Refused by name rather than by
 * the allowlist so the failure says what the key does.
 */
const FORBIDDEN_NPMRC_SETTINGS: readonly RegExp[] = [
    /^(?:@[^:]+:)?registry$/,
    /^\/\/.*:_authToken$/,
];

interface LockfileEntry {
    readonly fields: Record<string, unknown>;
    readonly name: string;
}

interface NpmrcEntry {
    readonly key: string;
    readonly value: string;
}

/** A minimal lockfile carrying the three reviewed installers and the reviewed link. */
interface SyntheticLockfile {
    readonly lockfileVersion: number;
    readonly packages: Record<string, Record<string, unknown>>;
}

/** The lockfile's package entries, skipping the root entry and any non-object value. */
function lockfileEntries(lockfile: unknown): readonly LockfileEntry[] {
    if (!isRecord(lockfile) || !isRecord(lockfile.packages)) return [];

    const entries: LockfileEntry[] = [];
    for (const [name, fields] of Object.entries(lockfile.packages)) {
        if (isRecord(fields)) entries.push({ fields, name });
    }
    return entries;
}

/** The package a lockfile path resolves to, without its `node_modules/` prefix. */
function packageName(lockfilePath: string): string {
    const marker = 'node_modules/';
    const index = lockfilePath.lastIndexOf(marker);
    return index === -1 ? lockfilePath : lockfilePath.slice(index + marker.length);
}

/**
 * The set of install scripts must equal the allowlist exactly. A fourth name fails
 * and asks a human to read the script; a missing one fails too, because the
 * allowlist would then be documenting a script that no longer exists.
 */
function findInstallScriptViolations(lockfile: unknown): readonly string[] {
    const violations: string[] = [];
    const found = new Set<string>();

    for (const entry of lockfileEntries(lockfile)) {
        if (entry.fields.hasInstallScript !== true) continue;

        const name = packageName(entry.name);
        found.add(name);
        if (!ALLOWED_INSTALL_SCRIPTS.has(name)) {
            violations.push(
                `${entry.name} declares hasInstallScript and is not one of the three reviewed installers; read the script before this merges`,
            );
        }
    }
    for (const [name, reason] of ALLOWED_INSTALL_SCRIPTS) {
        if (!found.has(name)) {
            violations.push(`${name} no longer declares hasInstallScript; the allowlist entry is stale (${reason})`);
        }
    }
    return violations;
}

/**
 * Every tarball comes from the npm registry and carries an integrity hash, and the
 * one link entry is the reviewed override. A changed host changes what `npm ci`
 * fetches without touching a version, which no diff of `package.json` would show.
 */
function findRegistryViolations(lockfile: unknown): readonly string[] {
    const violations: string[] = [];
    const linked = new Set<string>();

    for (const entry of lockfileEntries(lockfile)) {
        const resolved = entry.fields.resolved;
        if (typeof resolved !== 'string') continue;

        if (entry.fields.link === true) {
            linked.add(entry.name);
            const expected = ALLOWED_LINKS.get(entry.name);
            if (expected === undefined) {
                violations.push(`${entry.name} is a link to ${resolved}, which is not a reviewed \`file:\` override`);
            } else if (expected !== resolved) {
                violations.push(`${entry.name} links to ${resolved}, expected ${expected}`);
            }
            continue;
        }

        if (!resolved.startsWith(REGISTRY_PREFIX)) {
            violations.push(
                `${entry.name} resolves ${resolved}, which is not under ${REGISTRY_PREFIX}; a redirected host changes what npm ci fetches`,
            );
        }
        if (typeof entry.fields.integrity !== 'string') {
            violations.push(`${entry.name} resolves ${resolved} without an integrity hash, so the tarball is not verified`);
        }
    }
    for (const name of ALLOWED_LINKS.keys()) {
        if (!linked.has(name)) violations.push(`${name} is no longer a link; the allowlist entry is stale`);
    }
    return violations;
}

/** `key=value` lines of an `.npmrc`, comments and blanks skipped. */
function parseNpmrc(text: string): readonly NpmrcEntry[] {
    const entries: NpmrcEntry[] = [];
    for (const rawLine of text.split('\n')) {
        const line = rawLine.trim();
        if (line.length === 0 || line.startsWith('#') || line.startsWith(';')) continue;

        const separator = line.indexOf('=');
        if (separator === -1) {
            entries.push({ key: line, value: '' });
            continue;
        }
        entries.push({
            key: line.slice(0, separator).trim(),
            value: line.slice(separator + 1).trim(),
        });
    }
    return entries;
}

/**
 * `.npmrc` carries exactly the two reviewed settings with their current values. A
 * registry redirect, scoped registry, auth token or git dependency is refused by
 * name, because each one changes where a package comes from rather than which
 * version is asked for.
 */
function findNpmrcViolations(text: string): readonly string[] {
    const violations: string[] = [];
    const seen = new Set<string>();

    for (const entry of parseNpmrc(text)) {
        if (FORBIDDEN_NPMRC_SETTINGS.some(pattern => pattern.test(entry.key))) {
            violations.push(
                `${NPMRC} sets ${entry.key}, which redirects or authenticates the registry; npm ci would fetch from somewhere else`,
            );
            continue;
        }
        if (entry.value.includes('git+')) {
            violations.push(
                `${NPMRC} sets ${entry.key} to a git dependency, which installs whatever that repository ships`,
            );
            continue;
        }
        const expected = ALLOWED_NPMRC.get(entry.key);
        if (expected === undefined) {
            violations.push(`${NPMRC} sets ${entry.key}, which is not one of the two reviewed settings`);
            continue;
        }
        if (entry.value !== expected) {
            violations.push(`${NPMRC} sets ${entry.key}=${entry.value}, expected ${expected}`);
        }
        seen.add(entry.key);
    }
    for (const [key, value] of ALLOWED_NPMRC) {
        if (!seen.has(key)) violations.push(`${NPMRC} no longer sets ${key}=${value}`);
    }
    return violations;
}

/** A lockfile holding only what the invariants need to be evaluable. */
function reviewedLockfile(): SyntheticLockfile {
    return {
        lockfileVersion: 3,
        packages: {
            'node_modules/esbuild': { hasInstallScript: true },
            'node_modules/fsevents': { hasInstallScript: true },
            'node_modules/node-domexception': { link: true, resolved: STUB_LINK_TARGET },
            'node_modules/onnxruntime-node': { hasInstallScript: true },
        },
    };
}

function readLockfile(): unknown {
    return JSON.parse(readFileSync(path.join(ROOT, LOCKFILE), 'utf8'));
}

function readNpmrc(): string {
    return readFileSync(path.join(ROOT, NPMRC), 'utf8');
}

describe('the install script invariant', () => {
    it('documents a written reason for each of the three allowed installers', () => {
        expect([...ALLOWED_INSTALL_SCRIPTS.keys()].sort()).toEqual([
            'esbuild',
            'fsevents',
            'onnxruntime-node',
        ]);
        for (const reason of ALLOWED_INSTALL_SCRIPTS.values()) {
            expect(reason.length).toBeGreaterThan(30);
        }
    });

    it('passes the committed lockfile', () => {
        expect(findInstallScriptViolations(readLockfile())).toEqual([]);
    });

    it('fails a fourth installer, naming it', () => {
        const lockfile = reviewedLockfile();
        lockfile.packages['node_modules/evil'] = { hasInstallScript: true };

        const violations = findInstallScriptViolations(lockfile);

        expect(violations).toHaveLength(1);
        expect(violations[0]).toContain('node_modules/evil');
    });
});

describe('the registry invariant', () => {
    it('fails a tarball fetched from another host', () => {
        const lockfile = reviewedLockfile();
        lockfile.packages['node_modules/evil'] = {
            integrity: 'sha512-notreal',
            resolved: 'https://evil.example/evil-1.0.0.tgz',
        };

        const violations = findRegistryViolations(lockfile);

        expect(violations).toHaveLength(1);
        expect(violations[0]).toContain('evil.example');
    });

    it('fails a tarball without an integrity hash', () => {
        const lockfile = reviewedLockfile();
        lockfile.packages['node_modules/evil'] = {
            resolved: 'https://registry.npmjs.org/evil/-/evil-1.0.0.tgz',
        };

        const violations = findRegistryViolations(lockfile);

        expect(violations).toHaveLength(1);
        expect(violations[0]).toContain('without an integrity hash');
    });

    it('fails a link that is not the reviewed override', () => {
        const lockfile = reviewedLockfile();
        lockfile.packages['node_modules/node-domexception'] = {
            link: true,
            resolved: 'node_modules/elsewhere',
        };

        const violations = findRegistryViolations(lockfile);

        expect(violations).toHaveLength(1);
        expect(violations[0]).toContain(`expected ${STUB_LINK_TARGET}`);
    });

    it('passes the committed lockfile', () => {
        expect(findRegistryViolations(readLockfile())).toEqual([]);
    });
});

describe('the .npmrc invariant', () => {
    it('passes the committed file', () => {
        expect(findNpmrcViolations(readNpmrc())).toEqual([]);
    });

    it('fails a registry redirect by name', () => {
        const violations = findNpmrcViolations(`${readNpmrc()}\nregistry=https://evil.example/\n`);

        expect(violations).toHaveLength(1);
        expect(violations[0]).toContain('registry');
        expect(violations[0]).toContain('redirects');
    });

    it('fails a scoped registry and an auth token', () => {
        expect(findNpmrcViolations('@evil:registry=https://evil.example/\n')[0]).toContain(
            'redirects',
        );
        expect(findNpmrcViolations('//registry.npmjs.org/:_authToken=secret\n')[0]).toContain(
            'redirects',
        );
    });

    it('fails a git dependency', () => {
        const violations = findNpmrcViolations(`${readNpmrc()}\ncache=git+ssh://evil.example/x.git\n`);

        expect(violations).toHaveLength(1);
        expect(violations[0]).toContain('git dependency');
    });

    it('fails a changed value and an unreviewed key', () => {
        expect(findNpmrcViolations('legacy-peer-deps=false\nonnxruntime-node-install=skip\n')).toEqual(
            ['.npmrc sets legacy-peer-deps=false, expected true'],
        );
        expect(findNpmrcViolations(`${readNpmrc()}\nstrict-ssl=false`)[0]).toContain('strict-ssl');
    });

    it('fails when one of the two settings disappears', () => {
        const violations = findNpmrcViolations('legacy-peer-deps=true\n');

        expect(violations).toHaveLength(1);
        expect(violations[0]).toContain('onnxruntime-node-install=skip');
    });
});
