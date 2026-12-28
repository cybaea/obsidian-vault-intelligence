/**
 * Pure parser for GitHub Actions workflow files.
 *
 * The repository has no YAML dependency: `js-yaml` is pinned by an `overrides`
 * entry rather than declared in `devDependencies`, so importing it would rely on
 * a package the manifest does not promise. These helpers therefore read only the
 * shapes the workflow suites assert: the job map, a job's direct keys, its
 * permission and output maps, its `uses:` pins, and its `run:` bodies.
 *
 * Parsing rules honoured here, each because a rule in the suites needs it:
 *
 * - job keys are the map keys at two-space indentation directly under `jobs:`;
 * - block scalars (`run: |`, `path: |`) are skipped when scanning for
 *   `key: value` pairs, otherwise `-f x` or `contents: write` inside a script is
 *   mistaken for workflow configuration;
 * - comments are stripped before matching, but the raw lines stay available
 *   (`usesLines`) because the Renovate pin comment lives in a comment.
 *
 * Known narrowness, deliberate: comments are detected as `#` at the start of a
 * line or after whitespace, without tracking quotes, and inline `env: { … }`
 * flow mappings are not decoded. Neither shape appears in this repository, and
 * a silent misparse would fail a suite rather than pass it.
 *
 * Pure by design, mirroring `tests/helpers/package-overrides.ts`: no filesystem
 * access, no console, no `any`, so every branch is exercisable with synthetic
 * fixtures.
 */

/** Scope key used to record an inline `permissions: read-all`-style scalar. */
const INLINE_SCOPE = '*';

/** Indentation of a job key directly under the `jobs:` map. */
const JOB_INDENT = 2;

/** Indentation of a job's own keys (`permissions:`, `steps:`, …). */
const JOB_KEY_INDENT = 4;

const BLOCK_INDICATOR = /^[|>][+-]?$/;
const JOB_HEADER = /^([A-Za-z0-9_.-]+):\s*(?:#.*)?$/;
const KEY_VALUE = /^([A-Za-z0-9_.-]+):(?:\s+(.*))?$/;

export interface WorkflowJob {
    readonly id: string;
    /** The job block's raw lines, header line excluded. */
    readonly lines: readonly string[];
}

interface ScannedEntry {
    /** Block-scalar body lines, already dedented only at the ends. */
    readonly body: readonly string[];
    readonly indent: number;
    readonly key: string;
    readonly lineIndex: number;
    readonly value: string;
}

/**
 * Split a workflow document into its jobs.
 *
 * A job block runs from its header to the next header at the same indentation;
 * a top-level key after `jobs:` ends the map. Trailing blank lines are dropped so
 * a block never carries the separator that follows it.
 */
export function splitJobs(text: string): readonly WorkflowJob[] {
    const lines = text.split(/\r?\n/);
    const start = lines.findIndex(line => /^jobs:\s*(?:#.*)?$/.test(line));
    if (start === -1) return [];

    const headers: number[] = [];
    let mapEnd = lines.length;
    for (let index = start + 1; index < lines.length; index += 1) {
        const line = lines[index];
        if (line === undefined) continue;
        const trimmed = line.trim();
        if (trimmed === '' || trimmed.startsWith('#')) continue;
        const indent = indentOf(line);
        if (indent === 0) {
            mapEnd = index;
            break;
        }
        if (indent === JOB_INDENT && JOB_HEADER.test(trimmed)) headers.push(index);
    }

    const jobs: WorkflowJob[] = [];
    for (let position = 0; position < headers.length; position += 1) {
        const headerIndex = headers[position];
        if (headerIndex === undefined) continue;
        const header = lines[headerIndex];
        if (header === undefined) continue;
        const match = JOB_HEADER.exec(header.trim());
        const id = match?.[1];
        if (id === undefined) continue;
        const end = headers[position + 1] ?? mapEnd;
        jobs.push({ id, lines: trimTrailingBlank(lines.slice(headerIndex + 1, end)) });
    }
    return jobs;
}

/** Look a job up by id, or `undefined` when the workflow has no such job. */
export function jobById(jobs: readonly WorkflowJob[], id: string): WorkflowJob | undefined {
    return jobs.find(job => job.id === id);
}

/**
 * The job's `needs:` list, normalised from the scalar (`needs: build`), flow-list
 * (`needs: [build, attest]`) and block-list forms.
 */
export function jobNeeds(job: WorkflowJob): readonly string[] {
    const entry = jobEntry(job, 'needs');
    if (entry === undefined) return [];
    const value = entry.value.trim();
    if (value.startsWith('[')) {
        return value
            .replace(/^\[/, '')
            .replace(/\]$/, '')
            .split(',')
            .map(item => item.trim())
            .filter(item => item !== '');
    }
    if (value !== '') return [value];
    return childEntries(job, entry).map(child => child.key);
}

/**
 * The job's `permissions:` map.
 *
 * An inline scalar form (`read-all`, `write-all`, `{}`) cannot be expressed as a
 * scope map, so it is recorded under the pseudo-scope `*`. An exact-match
 * assertion then fails instead of reading "no permissions granted", which is the
 * safe direction for a privilege-contract test.
 */
export function jobPermissions(job: WorkflowJob): Readonly<Record<string, string>> {
    return mappingAt(job, 'permissions');
}

/**
 * The job-level `outputs:` map, which is what makes a step output visible to
 * dependant jobs (`needs.<job>.outputs.<name>`).
 */
export function jobOutputs(job: WorkflowJob): Readonly<Record<string, string>> {
    return mappingAt(job, 'outputs');
}

/**
 * The job-level `concurrency.group` value, from either the inline scalar form or
 * the block form used by the release workflow.
 */
export function jobConcurrencyGroup(job: WorkflowJob): string | undefined {
    const entry = jobEntry(job, 'concurrency');
    if (entry === undefined) return undefined;
    if (entry.value !== '' && !BLOCK_INDICATOR.test(entry.value)) return unquote(entry.value);
    return childEntries(job, entry).find(child => child.key === 'group')?.value;
}

/**
 * The job's `timeout-minutes`, or undefined when it declares none.
 *
 * GitHub's default is 360 minutes, so an absent value is the difference between
 * a bounded job and one that can hold a runner for six hours. Only the job-level
 * key counts: a step-level `timeout-minutes` and any key-shaped line inside a
 * `run:` block are excluded by `jobEntry`'s indentation and block-scalar rules.
 */
export function jobTimeoutMinutes(job: WorkflowJob): number | undefined {
    const entry = jobEntry(job, 'timeout-minutes');
    if (entry === undefined) return undefined;
    const minutes = Number(unquote(entry.value));
    return Number.isFinite(minutes) ? minutes : undefined;
}

/** Every `uses:` value in the job's steps, unquoted. */
export function actionRefs(job: WorkflowJob): readonly string[] {
    return scanned(job)
        .filter(entry => entry.key === 'uses')
        .map(entry => unquote(entry.value));
}

/** Whether any step in the job uses an action whose ref starts with `prefix`. */
export function usesAction(job: WorkflowJob, prefix: string): boolean {
    return actionRefs(job).some(ref => ref.startsWith(prefix));
}

/**
 * The raw `uses:` lines of the job, comment included, so the Renovate pin
 * comment (`# v1.2.3`) can be asserted. Derived from the parsed entries rather
 * than from a text search, so a `uses:` inside a `run:` body is not mistaken for
 * a pin.
 */
export function usesLines(job: WorkflowJob): readonly string[] {
    const indexes = new Set(scanned(job).filter(entry => entry.key === 'uses').map(entry => entry.lineIndex));
    return job.lines.filter((_line, index) => indexes.has(index));
}

/**
 * The bodies of the job's `run:` steps, both the block-scalar form and the
 * single-line `run: command` form.
 */
export function runScripts(job: WorkflowJob): readonly string[] {
    return scanned(job)
        .filter(entry => entry.key === 'run')
        .map(entry => (entry.body.length > 0 ? entry.body.join('\n') : entry.value));
}

/**
 * Whether any `env:` mapping inside the job — job-level or per-step — declares
 * `key`. Step-level declarations count because that is where the release
 * workflow scopes `GH_REPO`: the requirement is that the variable reaches the
 * script, not that it is global to the job.
 */
export function declaresEnvKey(job: WorkflowJob, key: string): boolean {
    return scanned(job).some(
        entry => entry.key === 'env' && childEntries(job, entry).some(child => child.key === key),
    );
}

/**
 * Artifact names a job uploads or downloads.
 *
 * Artifact handoffs are the one cross-job dependency that YAML does not express:
 * `download-artifact` fails at run time when the producing job has not uploaded
 * yet, so the `needs:` graph has to order the handoff explicitly. These accessors
 * exist so a suite can assert that ordering instead of discovering the race in a
 * release run.
 */
export function uploadedArtifacts(job: WorkflowJob): readonly string[] {
    return stepInputs(job, 'actions/upload-artifact@', 'name');
}

export function downloadedArtifacts(job: WorkflowJob): readonly string[] {
    return stepInputs(job, 'actions/download-artifact@', 'name');
}

/**
 * Every job id the given job depends on, directly or transitively.
 *
 * A download only succeeds when the producer has finished, and a direct `needs`
 * is not required for that: an intermediate job is enough to order the two.
 */
export function transitiveNeeds(jobs: readonly WorkflowJob[], id: string): ReadonlySet<string> {
    const reached = new Set<string>();
    const queue = [id];
    while (queue.length > 0) {
        const current = queue.pop();
        if (current === undefined) continue;
        const job = jobById(jobs, current);
        if (job === undefined) continue;
        for (const dependency of jobNeeds(job)) {
            if (reached.has(dependency)) continue;
            reached.add(dependency);
            queue.push(dependency);
        }
    }
    return reached;
}

/** Values of `input` in the `with:` block of each step using the given action. */
function stepInputs(job: WorkflowJob, actionPrefix: string, input: string): readonly string[] {
    const entries = scanned(job);
    const values: string[] = [];
    for (let index = 0; index < entries.length; index += 1) {
        const entry = entries[index];
        if (entry === undefined || entry.key !== 'uses') continue;
        if (!unquote(entry.value).startsWith(actionPrefix)) continue;
        for (let cursor = index + 1; cursor < entries.length; cursor += 1) {
            const next = entries[cursor];
            if (next === undefined) break;
            const raw = job.lines[next.lineIndex];
            // A shallower sequence marker starts the next step; a shallower key
            // leaves the step's mapping level. Either way this step is over.
            if (raw !== undefined && next.indent <= entry.indent && raw.trim().startsWith('- ')) break;
            if (next.indent < entry.indent) break;
            if (next.key !== 'with') continue;
            for (let child = cursor + 1; child < entries.length; child += 1) {
                const candidate = entries[child];
                if (candidate === undefined) break;
                if (candidate.indent <= next.indent) break;
                if (candidate.key === input) values.push(unquote(candidate.value));
            }
            break;
        }
    }
    return values;
}

function scanned(job: WorkflowJob): readonly ScannedEntry[] {
    const entries: ScannedEntry[] = [];
    let index = 0;
    while (index < job.lines.length) {
        const raw = job.lines[index];
        index += 1;
        if (raw === undefined) continue;
        const stripped = stripComment(raw).trim();
        if (stripped === '') continue;
        const entry = parseEntry(stripped);
        if (entry === null) continue;
        const lineIndex = index - 1;
        if (BLOCK_INDICATOR.test(entry.value)) {
            const indent = indentOf(raw);
            const body: string[] = [];
            while (index < job.lines.length) {
                const next = job.lines[index];
                if (next === undefined) break;
                if (next.trim() === '') {
                    body.push(next);
                    index += 1;
                    continue;
                }
                if (indentOf(next) <= indent) break;
                body.push(next);
                index += 1;
            }
            entries.push({ body: trimTrailingBlank(body), indent, key: entry.key, lineIndex, value: '' });
            continue;
        }
        entries.push({ body: [], indent: indentOf(raw), key: entry.key, lineIndex, value: entry.value });
    }
    return entries;
}

function jobEntry(job: WorkflowJob, key: string): ScannedEntry | undefined {
    return scanned(job).find(entry => entry.indent === JOB_KEY_INDENT && entry.key === key);
}

/**
 * The entries nested one level under `parent`, stopping at the next sibling or
 * ancestor. `scanned` yields document order, so the first shallower entry closes
 * the block.
 */
function childEntries(job: WorkflowJob, parent: ScannedEntry): readonly ScannedEntry[] {
    const children: ScannedEntry[] = [];
    for (const entry of scanned(job)) {
        if (entry.lineIndex <= parent.lineIndex) continue;
        if (entry.indent <= parent.indent) break;
        if (entry.indent === parent.indent + 2) children.push(entry);
    }
    return children;
}

function mappingAt(job: WorkflowJob, key: string): Readonly<Record<string, string>> {
    const entry = jobEntry(job, key);
    if (entry === undefined) return {};
    const mapped: Record<string, string> = {};
    if (entry.value !== '' && !BLOCK_INDICATOR.test(entry.value)) {
        mapped[INLINE_SCOPE] = unquote(entry.value);
        return mapped;
    }
    for (const child of childEntries(job, entry)) {
        mapped[child.key] = child.value;
    }
    return mapped;
}

/**
 * Parse one `key: value` line, tolerating a leading YAML sequence marker.
 *
 * A sequence item without a colon (`- build`) is a block-list value rather than a
 * mapping key, so it is reported as a key with an empty value. That is what lets
 * `needs:` in block-list form and `permissions:` children share one scanner.
 */
function parseEntry(text: string): { readonly key: string; readonly value: string } | null {
    const isSequenceItem = text.startsWith('- ');
    const withoutMarker = isSequenceItem ? text.slice(2).trim() : text;
    if (withoutMarker === '') return null;
    const match = KEY_VALUE.exec(withoutMarker);
    if (match === null) return isSequenceItem ? { key: unquote(withoutMarker), value: '' } : null;
    const key = match[1];
    if (key === undefined) return null;
    return { key, value: (match[2] ?? '').trim() };
}

/** Strip a trailing comment, leaving `#` inside a bare word untouched. */
function stripComment(line: string): string {
    const match = /(?:^|\s)#/.exec(line);
    return match === null ? line : line.slice(0, match.index);
}

function indentOf(line: string): number {
    return line.length - line.trimStart().length;
}

function trimTrailingBlank(lines: readonly string[]): readonly string[] {
    let end = lines.length;
    while (end > 0) {
        const line = lines[end - 1];
        if (line === undefined || line.trim() !== '') break;
        end -= 1;
    }
    return lines.slice(0, end);
}

function unquote(value: string): string {
    const trimmed = value.trim();
    const quote = trimmed.charAt(0);
    if (trimmed.length >= 2 && (quote === '"' || quote === "'") && trimmed.endsWith(quote)) {
        return trimmed.slice(1, -1);
    }
    return trimmed;
}
