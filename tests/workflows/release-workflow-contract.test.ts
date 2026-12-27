import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import {
    actionRefs,
    declaresEnvKey,
    jobById,
    jobConcurrencyGroup,
    jobNeeds,
    jobOutputs,
    jobPermissions,
    runScripts,
    splitJobs,
    usesAction,
} from '../helpers/workflow-hygiene';

/**
 * Contract suite for `.github/workflows/release.yml`.
 *
 * The permission split is the part a future contributor is most likely to widen by
 * accident, so it is asserted rather than reviewed: the build tooling must not run
 * with a token that can write the repository, the job that writes must not be able
 * to mint an attestation, and the job that decides whether to publish must not
 * mutate anything even though it holds a write scope for draft visibility.
 *
 * This suite asserts the shape of the rewritten workflow, so it fails against the
 * previous single-job version by design.
 */

const REPOSITORY_ROOT = path.join(import.meta.dirname, '..', '..');
const WORKFLOW_PATH = path.join(REPOSITORY_ROOT, '.github', 'workflows', 'release.yml');
const GUARD_PATH = path.join(REPOSITORY_ROOT, 'scripts', 'publish-guard.sh');

const CHECKOUT = 'actions/checkout@';

const ASSETS: readonly string[] = ['main.js', 'manifest.json', 'styles.css', 'vault-intelligence.intoto.jsonl'];

/**
 * `gh api` flags that turn a read into a write. `-X`/`--method` carries the verb,
 * and the field flags are what make `gh api` default to POST.
 */
const MUTATING_FLAGS: ReadonlySet<string> = new Set(['-F', '-X', '-f', '--field', '--method', '--raw-field']);

/** Shell keywords that may precede the command in a segment. */
const SHELL_KEYWORDS: ReadonlySet<string> = new Set(['!', 'do', 'elif', 'else', 'if', 'then', 'time', 'until', 'while', '{']);

type Job = NonNullable<ReturnType<typeof jobById>>;

const JOBS = splitJobs(readFileSync(WORKFLOW_PATH, 'utf8'));

function requireJob(id: string): Job {
    const job = jobById(JOBS, id);
    if (job === undefined) {
        throw new Error(`release.yml has no '${id}' job; the contract suite cannot evaluate this workflow`);
    }
    return job;
}

const BUILD = requireJob('build');
const ATTEST = requireJob('attest');
const GUARD = requireJob('guard');
const PUBLISH = requireJob('publish');

/**
 * Every `gh` invocation in command position.
 *
 * Command position means: comments dropped, each line split on `;`, `&&`, `||`,
 * `|`, `$(`, `(`, and a backtick, then leading shell keywords stripped. The keyword
 * chain is not decoration: without it `if gh release delete x --yes; then :; fi`
 * starts with `if`, never reaches a separator before `gh`, and slips through.
 * Position rather than substring is also what keeps the draft branch's recovery
 * instruction — which *prints* `gh release delete ${tag} --yes` — from being read
 * as an invocation.
 */
function ghInvocations(script: string): readonly (readonly string[])[] {
    const invocations: string[][] = [];
    for (const line of script.split(/\r?\n/)) {
        if (line.trim().startsWith('#')) continue;
        for (const segment of line.split(/\$\(|;|&&|\|\||\||`|\(/)) {
            const words = segment.trim().split(/\s+/).filter(word => word !== '');
            let index = 0;
            while (index < words.length && SHELL_KEYWORDS.has(words[index] ?? '')) index += 1;
            const command = words.slice(index);
            if (command[0] === 'gh') invocations.push(command);
        }
    }
    return invocations;
}

/** `gh` calls that are not a plain `api` read: a wrong subcommand or a mutating flag. */
function mutatingGhCalls(script: string): readonly string[] {
    const offenders: string[] = [];
    for (const words of ghInvocations(script)) {
        if (words[1] !== 'api') {
            offenders.push(words.join(' '));
            continue;
        }
        if (words.some(word => MUTATING_FLAGS.has(word))) offenders.push(words.join(' '));
    }
    return offenders;
}

describe('job graph', () => {
    it('is exactly build, attest, guard and publish', () => {
        expect(JOBS.map(job => job.id)).toEqual(['build', 'attest', 'guard', 'publish']);
    });

    it('runs attest after build, and guard after both', () => {
        expect(jobNeeds(ATTEST)).toEqual(['build']);
        // `guard` needs `attest`, not only `build`: it verifies all four assets,
        // including the provenance bundle `attest` uploads, so a parallel guard would
        // fail on a download that has not happened yet. The hygiene suite also asserts
        // this handoff generically.
        expect([...jobNeeds(GUARD)].sort()).toEqual(['attest', 'build']);
        expect([...jobNeeds(PUBLISH)].sort()).toEqual(['attest', 'guard']);
    });
});

describe('permissions', () => {
    it('gives build only contents: read, so npm never holds a writing or signing token', () => {
        expect(jobPermissions(BUILD)).toEqual({ contents: 'read' });
    });

    it('gives attest the signing scopes and no repository write', () => {
        expect(jobPermissions(ATTEST)).toEqual({ attestations: 'write', contents: 'read', 'id-token': 'write' });
    });

    it('gives guard contents: write for draft visibility and nothing else', () => {
        // The write scope is deliberate rather than an accident: the releases
        // listing returns drafts only to a token with push access, so narrowing this
        // to `read` would silently disable the guard's draft branch. The script's
        // non-mutating property is asserted below.
        expect(jobPermissions(GUARD)).toEqual({ contents: 'write' });
        expect(jobPermissions(GUARD)).not.toHaveProperty('id-token');
        expect(jobPermissions(GUARD)).not.toHaveProperty('attestations');
    });

    it('gives publish contents: write and no signing scope', () => {
        expect(jobPermissions(PUBLISH)).toEqual({ contents: 'write' });
        expect(jobPermissions(PUBLISH)).not.toHaveProperty('id-token');
        expect(jobPermissions(PUBLISH)).not.toHaveProperty('attestations');
    });
});

describe('checkouts', () => {
    it('runs attest and publish without a checkout', () => {
        expect(usesAction(ATTEST, CHECKOUT)).toBe(false);
        expect(usesAction(PUBLISH, CHECKOUT)).toBe(false);
    });

    it('checks out only scripts in guard', () => {
        expect(actionRefs(GUARD).filter(ref => ref.startsWith(CHECKOUT))).toHaveLength(1);
        expect(GUARD.lines.some(line => /^\s+sparse-checkout:\s*scripts\s*$/.test(line))).toBe(true);
    });
});

describe('guard job wiring', () => {
    it('runs exactly one script and publishes its stdout as the tag output', () => {
        const scripts = runScripts(GUARD);

        expect(scripts).toHaveLength(1);
        const script = scripts[0] ?? '';
        expect(script.match(/bash scripts\/publish-guard\.sh/g) ?? []).toHaveLength(1);
        expect(script).toContain('tag="$(bash scripts/publish-guard.sh)"');
        expect(script).toContain('echo "tag=${tag}" >> "$GITHUB_OUTPUT"');
    });

    it('maps the step output to a job output', () => {
        // Without the job-level mapping, `needs.guard.outputs.tag` in publish is the
        // empty string: the release command fails on an empty tag and the concurrency
        // group collapses to the constant `release-publish-`. The YAML still contains
        // the expression publish reads, so nothing else in this suite would notice.
        expect(jobOutputs(GUARD)).toEqual({ tag: '${{ steps.guard.outputs.tag }}' });
    });
});

describe('publish job wiring', () => {
    const script = runScripts(PUBLISH).join('\n');

    it('issues exactly one gh release create', () => {
        expect(script.match(/gh release create/g) ?? []).toHaveLength(1);
    });

    it('creates the release from the guard-resolved tag and verifies the tag still exists', () => {
        expect(script).toContain('gh release create "$TAG"');
        expect(script).toContain('--verify-tag');
    });

    it('publishes all four assets', () => {
        for (const asset of ASSETS) {
            expect(script).toContain(asset);
        }
    });

    it('declares GH_REPO, since the job has no git remote to infer it from', () => {
        expect(declaresEnvKey(PUBLISH, 'GH_REPO')).toBe(true);
    });

    it('serialises on the tag the guard resolved', () => {
        // Asserting the literal expression rather than "concurrency exists": keying on
        // github.ref produces `release-publish-refs/tags/9.10.3` for a tag push while a
        // dispatch for the same release produces `release-publish-9.10.3`, so a
        // well-meaning edit that swaps the key silently disables the serialisation.
        expect(jobConcurrencyGroup(PUBLISH)).toBe('release-publish-${{ needs.guard.outputs.tag }}');
    });
});

describe('publish guard is non-mutating', () => {
    const script = readFileSync(GUARD_PATH, 'utf8');

    it('makes exactly two gh calls, both plain GETs', () => {
        const invocations = ghInvocations(script);

        expect(invocations).toHaveLength(2);
        for (const words of invocations) {
            expect(words[1]).toBe('api');
            expect(words.filter(word => MUTATING_FLAGS.has(word))).toEqual([]);
        }
        expect(mutatingGhCalls(script)).toEqual([]);
    });

    it('prints the draft-recovery command without invoking it', () => {
        // The recovery instruction is the operator's, not the script's: it contains
        // the text of a delete command, and the positional scan must not read it as
        // one. This is the direction that keeps the rule usable — a substring scan
        // would be red against the script it is supposed to certify.
        expect(script).toContain('gh release delete ${tag} --yes');
        expect(mutatingGhCalls(script)).toEqual([]);
    });

    it('fails when a mutating gh call is appended', () => {
        expect(mutatingGhCalls(`${script}\ngh release delete 9.10.3 --yes\n`)).toHaveLength(1);
    });

    it('fails when a mutating call hides inside a command substitution', () => {
        expect(mutatingGhCalls(`${script}\nid="$(gh api --method DELETE repos/o/r/releases/1)"\n`)).toHaveLength(1);
    });

    it('fails when a mutating call follows a shell keyword', () => {
        expect(mutatingGhCalls(`${script}\nif gh release delete x --yes; then :; fi\n`)).toHaveLength(1);
    });
});
