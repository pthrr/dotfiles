/** The command line of the read-ci skill: a read-only GitLab API client; see SKILL.md next to it. */
import type { Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

const usage = `usage: gitlab.mts <command> ...
  pipelines <project> [--ref REF] [--limit N]   the newest pipelines (N from 1 to 100, default 20)
  jobs <project> <pipeline>                     a pipeline's jobs with their run and queue times
  log <project> <job>                           a job's log without colors, sections as lines
  wait <project> <pipeline>                     polls until the pipeline finished, prints it, exits 1 unless it succeeded
<project> is a path like tinywdf/tinywdf or a numeric id. The server is $GITLAB_URL, http://gitlab.home.arpa
by default; the token is $GITLAB_READ_TOKEN, from ~/.env.`;

export interface Io {
    stdout: Writable;
    stderr: Writable;
    env: Record<string, string | undefined>;
    /** Waits between two polls of `wait`; tests inject theirs. */
    sleep?: (milliseconds: number) => Promise<unknown>;
}

class UsageError extends Error {}

/** A GitLab answer outside 2xx with its status, or no token to ask with (status 0). */
export class GitLabError extends Error {
    readonly status: number;

    constructor(message: string, status = 0) {
        super(message);
        this.status = status;
    }
}

const pipelineFields = ["id", "status", "ref", "sha", "source", "created_at", "updated_at"];
const jobFields = [
    "id",
    "name",
    "stage",
    "status",
    "started_at",
    "finished_at",
    "duration",
    "queued_duration",
    "failure_reason",
];

/** Pipeline states that no longer change on their own: `manual` waits for a person. */
const finishedStatuses = ["success", "failed", "canceled", "skipped", "manual"];
const pollMilliseconds = 10_000;
/** Failed polls in a row that `wait` repeats before it gives up. */
const pollRetries = 3;

function pick(value: Record<string, unknown>, fields: string[]): Record<string, unknown> {
    return Object.fromEntries(fields.map((field) => [field, value[field] ?? null]));
}

const escapeCharacter = String.fromCharCode(27);
// GitLab's collapsible sections: section_start:<unix time>:<name>[options]\r ESC[0K, and the same with
// section_end. The newline after a marker goes with it, so each marker becomes exactly one line.
const sectionMarker = new RegExp(
    `section_(start|end):(\\d+):([^\\r\\[\\s]+)(?:\\[[^\\]]*\\])?\\r${escapeCharacter}\\[0K\\n?`,
    "g",
);
const ansiEscape = new RegExp(`${escapeCharacter}\\[[0-9;?]*[A-Za-z]`, "g");

function sectionLine(_marker: string, kind: string, time: string, name: string): string {
    return `--- section ${name} ${kind} ${new Date(Number(time) * 1000).toISOString()}\n`;
}

/** The trace as plain text: section markers become `--- section` lines, colors and other escapes go. */
export function readable(trace: string): string {
    return trace.replace(/\r\n/g, "\n").replace(sectionMarker, sectionLine).replace(ansiEscape, "");
}

/** GitLab at `base`, asked with a read_api token; every request is a GET. */
export class GitLab {
    readonly base: string;
    private readonly token: string;

    constructor(base: string, token: string) {
        this.base = base.replace(/\/+$/, "");
        this.token = token;
    }

    private static project(project: string): string {
        return `/projects/${encodeURIComponent(project)}`;
    }

    private async get(path: string): Promise<Response> {
        // fetch drops Authorization on a redirect to another origin; it would forward PRIVATE-TOKEN.
        const response = await fetch(`${this.base}/api/v4${path}`, {
            headers: { Authorization: `Bearer ${this.token}` },
        });

        if (response.ok) {
            return response;
        }

        const body = await response.text();
        let message: unknown = body;

        try {
            const parsed = JSON.parse(body) as { message?: unknown; error?: unknown };
            message = parsed.message ?? parsed.error ?? body;
        } catch {}

        throw new GitLabError(
            `GitLab answered ${response.status}: ${typeof message === "string" ? message : JSON.stringify(message)}`,
            response.status,
        );
    }

    private async list(path: string, fields: string[]): Promise<Record<string, unknown>[]> {
        const values = (await (await this.get(path)).json()) as Record<string, unknown>[];
        return values.map((value) => pick(value, fields));
    }

    pipelines(project: string, ref: string | undefined, limit: number): Promise<Record<string, unknown>[]> {
        const search = new URLSearchParams({ per_page: String(limit) });

        if (ref) {
            search.set("ref", ref);
        }

        return this.list(`${GitLab.project(project)}/pipelines?${search}`, pipelineFields);
    }

    async pipeline(project: string, pipeline: string): Promise<Record<string, unknown>> {
        const response = await this.get(`${GitLab.project(project)}/pipelines/${pipeline}`);
        return pick((await response.json()) as Record<string, unknown>, pipelineFields);
    }

    /** Every job of a pipeline, read 100 a page until a page comes back short or `x-next-page` is empty. */
    async jobs(project: string, pipeline: string): Promise<Record<string, unknown>[]> {
        const jobs: Record<string, unknown>[] = [];

        for (let page = 1; ; page += 1) {
            const response = await this.get(
                `${GitLab.project(project)}/pipelines/${pipeline}/jobs?per_page=100&page=${page}`,
            );
            const batch = (await response.json()) as Record<string, unknown>[];
            jobs.push(...batch.map((job) => pick(job, jobFields)));

            if (batch.length < 100 || response.headers.get("x-next-page") === "") return jobs;
        }
    }

    async log(project: string, job: string): Promise<string> {
        return readable(await (await this.get(`${GitLab.project(project)}/jobs/${job}/trace`)).text());
    }
}

/** `read`, repeated after `pause` while it fails with a network error or a 5xx answer, at most `pollRetries` times. */
async function retried<T>(read: () => Promise<T>, pause: () => Promise<unknown>): Promise<T> {
    for (let retry = 0; ; retry += 1) {
        try {
            return await read();
        } catch (error) {
            const transient = error instanceof GitLabError ? error.status >= 500 : error instanceof TypeError;

            if (retry >= pollRetries || !transient) throw error;

            await pause();
        }
    }
}

/** An error's message followed by its causes', so a network failure names its reason, not only "fetch failed". */
function describe(error: unknown): string {
    if (!(error instanceof Error)) return String(error);

    // A connection that fails for every address of a host is an AggregateError without a message of its own.
    const message =
        error instanceof AggregateError && !error.message ? error.errors.map(describe).join("; ") : error.message;
    return error.cause === undefined ? message : `${message}: ${describe(error.cause)}`;
}

function argumentsOf(values: string[], count: number): string[] {
    if (values.length !== count) {
        throw new UsageError(usage);
    }

    return values;
}

function idOf(value: string): string {
    if (!/^\d+$/.test(value)) {
        throw new UsageError(`${value} is not a pipeline or job id\n${usage}`);
    }

    return value;
}

function limitOf(value: string | undefined): number {
    const limit = Number(value ?? "20");

    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
        throw new UsageError(`--limit takes 1 to 100\n${usage}`);
    }

    return limit;
}

/** Parses the command line, reporting a malformed option as a usage error. */
function parseCommandLine(argv: string[]) {
    try {
        return parseArgs({
            args: argv,
            options: {
                ref: { type: "string" },
                limit: { type: "string" },
            },
            allowPositionals: true,
        });
    } catch (error) {
        throw new UsageError(`${error instanceof Error ? error.message : String(error)}\n${usage}`);
    }
}

/** The read_api token from $GITLAB_READ_TOKEN, which ~/.env sets; it is never printed. */
function tokenOf(env: Io["env"]): string {
    const token = env.GITLAB_READ_TOKEN?.trim() ?? "";

    if (!token) {
        throw new GitLabError(
            "GITLAB_READ_TOKEN is not set: create a personal access token with scope read_api and add it to ~/.env",
        );
    }

    return token;
}

/** Runs one command; returns the exit status: 0, 1 for a failed request, 2 for a wrong command line. */
export async function run(argv: string[], io: Io): Promise<number> {
    const print = (value: unknown) => io.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
    const gitlab = () => new GitLab(io.env.GITLAB_URL ?? "http://gitlab.home.arpa", tokenOf(io.env));

    try {
        const { values, positionals } = parseCommandLine(argv);
        const [command, ...rest] = positionals;

        switch (command) {
            case "pipelines": {
                const [project] = argumentsOf(rest, 1);
                const limit = limitOf(values.limit);
                print(await gitlab().pipelines(project, values.ref, limit));
                return 0;
            }
            case "jobs": {
                const [project, pipeline] = argumentsOf(rest, 2);
                const pipelineId = idOf(pipeline);
                print(await gitlab().jobs(project, pipelineId));
                return 0;
            }
            case "log": {
                const [project, job] = argumentsOf(rest, 2);
                const jobId = idOf(job);
                io.stdout.write(await gitlab().log(project, jobId));
                return 0;
            }
            case "wait": {
                const [project, pipeline] = argumentsOf(rest, 2);
                const pipelineId = idOf(pipeline);
                const client = gitlab();
                const pause = () => (io.sleep ?? sleep)(pollMilliseconds);
                let current = await retried(() => client.pipeline(project, pipelineId), pause);

                while (!finishedStatuses.includes(String(current.status))) {
                    await pause();
                    current = await retried(() => client.pipeline(project, pipelineId), pause);
                }

                print(current);
                return current.status === "success" ? 0 : 1;
            }
            default:
                throw new UsageError(usage);
        }
    } catch (error) {
        if (error instanceof UsageError) {
            io.stderr.write(`${error.message}\n`);
            return 2;
        }

        io.stderr.write(`${describe(error)}\n`);
        return 1;
    }
}

// Run as a command, not imported by the tests; import.meta.main also holds
// through the link home-manager puts in ~/.agents.
if (import.meta.main) {
    process.exitCode = await run(process.argv.slice(2), {
        stdout: process.stdout,
        stderr: process.stderr,
        env: process.env,
    });
}
