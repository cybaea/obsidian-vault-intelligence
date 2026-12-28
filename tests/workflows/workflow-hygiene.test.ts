import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import {
    actionRefs,
    declaresEnvKey,
    downloadedArtifacts,
    jobById,
    jobConcurrencyGroup,
    jobNeeds,
    jobOutputs,
    jobPermissions,
    jobTimeoutMinutes,
    runScripts,
    splitJobs,
    transitiveNeeds,
    uploadedArtifacts,
    usesLines,
} from '../helpers/workflow-hygiene';

/**
 * Anti-drift guards for `.github/workflows/*.yml`.
 *
 * `actionlint` and `zizmor` are not CI dependencies, and adding a toolchain to a
 * dependency-audited repository for four rules is a poor trade. These rules are
 * the ones that actually regressed or nearly did: an unpinned action loses the
 * only supply-chain guarantee a workflow has, a pin without its Renovate comment
 * stops being updatable, a checkout-less `gh` step without `GH_REPO` fails with
 * "not a git repository" (the defect that made an earlier release-workflow draft
 * non-functional), and an expression inside a `run:` body is script injection.
 *
 * Every rule is green on the current tree, so the suite measures drift rather
 * than importing debt.
 */

const WORKFLOW_DIR = path.join(import.meta.dirname, '..', '..', '.github', 'workflows');

/**
 * A full-SHA pin. The repeated path segment is load-bearing: this repository uses
 * `github/codeql-action/init@…`, `…/analyze@…`, `…/autobuild@…` and
 * `…/upload-sarif@…`, which a two-segment pattern would reject.
 */
const PINNED_ACTION = /^(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+@[0-9a-f]{40}$/;

/**
 * The Renovate pin comment. Deliberately permissive on the minor and patch parts:
 * `issue-labeller.yml` pins `github/issue-labeler` at `# v3.5` because that is the
 * upstream tag, so a three-component rule would be red for an unrelated reason.
 */
const RENOVATE_COMMENT = /# v\d+(?:\.\d+){0,2}$/;

/** A `gh` invocation at command position: start of line or after a separator. */
const GH_INVOCATION = /(?:^|[\s;&|(`])gh\s/m;

/** An explicit repository flag, the alternative to declaring `GH_REPO`. */
const GH_REPO_FLAG = /(?:^|\s)(?:-R|--repo)\s/m;

const EXPRESSION = /\$\{\{/;

const CHECKOUT_PREFIX = 'actions/checkout@';

interface WorkflowFixture {
    readonly jobs: ReturnType<typeof splitJobs>;
    readonly name: string;
}

const WORKFLOWS: readonly WorkflowFixture[] = readdirSync(WORKFLOW_DIR)
    .filter(name => name.endsWith('.yml'))
    .sort()
    .map(name => ({
        jobs: splitJobs(readFileSync(path.join(WORKFLOW_DIR, name), 'utf8')),
        name,
    }));

describe('workflow discovery', () => {
    it('finds the repository workflows', () => {
        expect(WORKFLOWS.map(workflow => workflow.name)).toContain('release.yml');
        expect(WORKFLOWS.every(workflow => workflow.jobs.length > 0)).toBe(true);
    });
});

describe('action pinning', () => {
    for (const workflow of WORKFLOWS) {
        it(`${workflow.name} pins every action to a full commit SHA`, () => {
            const unpinned: string[] = [];
            for (const job of workflow.jobs) {
                for (const ref of actionRefs(job)) {
                    // Other reference kinds are not pins: a local action or a
                    // container image would be a false failure under this rule.
                    if (ref.startsWith('docker://') || ref.startsWith('./')) continue;
                    if (!PINNED_ACTION.test(ref)) unpinned.push(`${job.id}: ${ref}`);
                }
            }

            expect(unpinned).toEqual([]);
        });

        it(`${workflow.name} keeps a Renovate comment on every pin`, () => {
            const uncommented: string[] = [];
            for (const job of workflow.jobs) {
                for (const line of usesLines(job)) {
                    if (!RENOVATE_COMMENT.test(line)) uncommented.push(`${job.id}: ${line.trim()}`);
                }
            }

            expect(uncommented).toEqual([]);
        });
    }
});

describe('checkout-less gh steps', () => {
    for (const workflow of WORKFLOWS) {
        it(`${workflow.name} declares GH_REPO wherever gh runs without a checkout`, () => {
            const offenders: string[] = [];
            for (const job of workflow.jobs) {
                const scripts = runScripts(job).filter(script => GH_INVOCATION.test(script));
                if (scripts.length === 0) continue;
                // A checkout provides a git remote, so gh can infer the repository
                // from it; only the checkout-less jobs need an explicit repo.
                if (actionRefs(job).some(ref => ref.startsWith(CHECKOUT_PREFIX))) continue;
                if (declaresEnvKey(job, 'GH_REPO')) continue;
                if (scripts.every(script => GH_REPO_FLAG.test(script))) continue;
                offenders.push(job.id);
            }

            expect(offenders).toEqual([]);
        });
    }
});

describe('artifact handoffs', () => {
    for (const workflow of WORKFLOWS) {
        it(`${workflow.name} only downloads artifacts from jobs it depends on`, () => {
            // YAML has no cross-job dependency for artifacts, so download-artifact
            // fails at run time when the producer has not uploaded yet. That is how
            // the first 9.10.3 run died: `guard` downloaded `provenance-bundle` while
            // running in parallel with the `attest` job that uploads it.
            const producers = new Map<string, string>();
            for (const job of workflow.jobs) {
                for (const name of uploadedArtifacts(job)) producers.set(name, job.id);
            }
            const offenders: string[] = [];
            for (const job of workflow.jobs) {
                const dependencies = transitiveNeeds(workflow.jobs, job.id);
                for (const name of downloadedArtifacts(job)) {
                    const producer = producers.get(name);
                    // An artifact produced outside this workflow cannot be ordered here.
                    if (producer === undefined) continue;
                    if (dependencies.has(producer)) continue;
                    offenders.push(`${job.id} downloads '${name}' from '${producer}' without needing it`);
                }
            }

            expect(offenders).toEqual([]);
        });
    }
});

describe('template injection', () => {
    for (const workflow of WORKFLOWS) {
        it(`${workflow.name} interpolates no expressions inside a run body`, () => {
            const offenders: string[] = [];
            for (const job of workflow.jobs) {
                for (const script of runScripts(job)) {
                    if (EXPRESSION.test(script)) offenders.push(job.id);
                }
            }

            expect(offenders).toEqual([]);
        });
    }
});

/**
 * GitHub's default when a job declares no timeout is 360 minutes, so a missing
 * value is not a style question: it is a runner that can be held for six hours by
 * a hung install. `codeql` and `release` already bound their jobs; this rule keeps
 * the rest bounded, and a new workflow cannot arrive unbounded by accident.
 */
describe('job timeouts', () => {
    for (const workflow of WORKFLOWS) {
        it(`${workflow.name} bounds every job`, () => {
            const unbounded = workflow.jobs
                .filter(job => jobTimeoutMinutes(job) === undefined)
                .map(job => job.id);

            expect(unbounded).toEqual([]);
        });
    }
});

const FIXTURE = `name: Fixture
on:
  push:

jobs:
  first:
    needs: second
    permissions: write-all
    steps:
      - uses: actions/checkout@0123456789abcdef0123456789abcdef01234567 # v1.2.3
      - name: Script
        env:
          GH_REPO: owner/repo
        run: |
          gh api repos/owner/repo/releases
          -f nope=1
          permissions:
            contents: write
  second:
    needs:
      - third
      - first
    permissions:
      contents: read
      id-token: write
    outputs:
      tag: \${{ steps.guard.outputs.tag }}
    concurrency:
      group: release-publish-\${{ needs.guard.outputs.tag }}
      cancel-in-progress: false
    steps:
      - name: Guard
        run: |
          tag="$(bash scripts/publish-guard.sh)"
          echo "tag=\${tag}" >> "$GITHUB_OUTPUT"
`;

const FIXTURE_JOBS = splitJobs(FIXTURE);
const FIRST = jobById(FIXTURE_JOBS, 'first');
const SECOND = jobById(FIXTURE_JOBS, 'second');

describe('splitJobs', () => {
    it('reads the job map in order', () => {
        expect(FIXTURE_JOBS.map(job => job.id)).toEqual(['first', 'second']);
    });

    it('returns nothing for a document without a job map', () => {
        expect(splitJobs('name: Solo\non: push\n')).toEqual([]);
    });

    it('does not read a job-shaped line inside a script as a job', () => {
        const nested = ['jobs:', '  only:', '    steps:', '      - run: |', '          jobs:', '            fake:'];

        expect(splitJobs(nested.join('\n')).map(job => job.id)).toEqual(['only']);
    });
});

describe('jobById', () => {
    it('finds a job and reports a missing one', () => {
        expect(FIRST?.id).toBe('first');
        expect(jobById(FIXTURE_JOBS, 'missing')).toBeUndefined();
    });
});

describe('jobNeeds', () => {
    it('normalises the scalar, block-list and flow-list forms', () => {
        expect(FIRST === undefined ? [] : jobNeeds(FIRST)).toEqual(['second']);
        expect(SECOND === undefined ? [] : jobNeeds(SECOND)).toEqual(['third', 'first']);
        const flow = 'jobs:\n  a:\n    needs: [b, c]\n';
        const job = jobById(splitJobs(flow), 'a');
        expect(job === undefined ? [] : jobNeeds(job)).toEqual(['b', 'c']);
    });
});

describe('jobPermissions', () => {
    it('records an inline scalar under the pseudo-scope so it cannot pass as empty', () => {
        expect(FIRST === undefined ? {} : jobPermissions(FIRST)).toEqual({ '*': 'write-all' });
    });

    it('reads a block map and ignores key-shaped lines inside a script', () => {
        expect(SECOND === undefined ? {} : jobPermissions(SECOND)).toEqual({
            contents: 'read',
            'id-token': 'write',
        });
    });
});

describe('jobOutputs', () => {
    it('reads the job-level output map', () => {
        expect(SECOND === undefined ? {} : jobOutputs(SECOND)).toEqual({
            tag: '${{ steps.guard.outputs.tag }}',
        });
    });
});

describe('jobConcurrencyGroup', () => {
    it('reads the block form', () => {
        expect(SECOND === undefined ? undefined : jobConcurrencyGroup(SECOND)).toBe(
            'release-publish-${{ needs.guard.outputs.tag }}',
        );
    });

    it('reads the inline form', () => {
        const inline = 'jobs:\n  a:\n    concurrency: release-${{ github.ref }}\n';
        const job = jobById(splitJobs(inline), 'a');

        expect(job === undefined ? undefined : jobConcurrencyGroup(job)).toBe('release-${{ github.ref }}');
    });

    it('reports a job without concurrency', () => {
        expect(FIRST === undefined ? 'missing' : jobConcurrencyGroup(FIRST)).toBeUndefined();
    });
});

describe('jobTimeoutMinutes', () => {
    it('reads the job-level value', () => {
        const bounded =
            'jobs:\n  lint:\n    runs-on: ubuntu-latest\n    timeout-minutes: 15\n    steps:\n      - run: echo hi\n';
        const job = jobById(splitJobs(bounded), 'lint');

        expect(job === undefined ? undefined : jobTimeoutMinutes(job)).toBe(15);
    });

    it('ignores a step-level value', () => {
        const stepLevel =
            'jobs:\n  lint:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n        timeout-minutes: 99\n';
        const job = jobById(splitJobs(stepLevel), 'lint');

        expect(job === undefined ? undefined : jobTimeoutMinutes(job)).toBeUndefined();
    });

    it('ignores a key-shaped line inside a run block', () => {
        const inScript =
            'jobs:\n  lint:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          timeout-minutes: 7\n';
        const job = jobById(splitJobs(inScript), 'lint');

        expect(job === undefined ? undefined : jobTimeoutMinutes(job)).toBeUndefined();
    });

    it('reports a non-numeric value as absent', () => {
        const nonNumeric =
            'jobs:\n  lint:\n    runs-on: ubuntu-latest\n    timeout-minutes: soon\n    steps: []\n';
        const job = jobById(splitJobs(nonNumeric), 'lint');

        expect(job === undefined ? undefined : jobTimeoutMinutes(job)).toBeUndefined();
    });
});

describe('actionRefs and usesLines', () => {
    it('reads the pin from a step and keeps its comment on the raw line', () => {
        expect(FIRST === undefined ? [] : actionRefs(FIRST)).toEqual([
            'actions/checkout@0123456789abcdef0123456789abcdef01234567',
        ]);
        expect(FIRST === undefined ? [] : usesLines(FIRST).map(line => line.trim())).toEqual([
            '- uses: actions/checkout@0123456789abcdef0123456789abcdef01234567 # v1.2.3',
        ]);
    });
});

describe('runScripts', () => {
    it('returns a block body whole, including dash-prefixed argument lines', () => {
        const scripts = FIRST === undefined ? [] : runScripts(FIRST);

        expect(scripts).toHaveLength(1);
        expect(scripts[0]).toContain('gh api repos/owner/repo/releases');
        expect(scripts[0]).toContain('-f nope=1');
    });

    it('returns a single-line run value', () => {
        const inline = 'jobs:\n  a:\n    steps:\n      - run: npm ci --maxsockets=1\n';
        const job = jobById(splitJobs(inline), 'a');

        expect(job === undefined ? [] : runScripts(job)).toEqual(['npm ci --maxsockets=1']);
        expect(job === undefined ? {} : jobPermissions(job)).toEqual({});
    });
});

describe('declaresEnvKey', () => {
    it('sees a step-level declaration and reports a job without one', () => {
        expect(FIRST === undefined ? false : declaresEnvKey(FIRST, 'GH_REPO')).toBe(true);
        expect(SECOND === undefined ? true : declaresEnvKey(SECOND, 'GH_REPO')).toBe(false);
    });
});
