/** The GitHub half of the read-ci skill: a read-only GitHub Actions client; see SKILL.md next to it. */
import type { Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

const usage = `usage: github.mts <command> ...
  pipelines <project> [--ref REF] [--limit N]   the newest workflow runs (N from 1 to 100, default 20)
  jobs <project> <run>                          a run's jobs with their run times
  log <project> <job>                           a job's log without colors
  wait <project> <run>                          polls until the run finished, prints it, exits 1 unless it succeeded
<project> is an owner/repo path like pthrr/dotfiles. The server is $GITHUB_URL, https://api.github.com
by default; the token is $GITHUB_READ_TOKEN when set, and no token is needed without it.`;

export interface Io {
    stdout: Writable;
    stderr: Writable;
    env: Record<string, string | undefined>;
    /** Waits between two polls of `wait`; tests inject theirs. */
    sleep?: (milliseconds: number) => Promise<unknown>;
}

class UsageError extends Error {}

/** A GitHub answer outside 2xx, with its status. */
export class GitHubError extends Error {
    readonly status: number;

    constructor(message: string, status: number) {
        super(message);
        this.status = status;
    }
}

/** Run states that no longer change on their own: `waiting` waits for a person to approve. */
const finishedStatuses = ["completed", "waiting"];
// Anonymous callers get 60 requests an hour, so a minute apart lasts an hour of waiting.
const pollMilliseconds = 60_000;
/** Failed polls in a row that `wait` repeats before it gives up. */
const pollRetries = 3;

const escapeCharacter = String.fromCharCode(27);
const ansiEscape = new RegExp(`${escapeCharacter}\\[[0-9;?]*[A-Za-z]`, "g");

/** The log as plain text: colors and other escapes go. */
export function readable(log: string): string {
    return log.replace(/\r\n/g, "\n").replace(ansiEscape, "");
}

function durationOf(started: unknown, finished: unknown): number | null {
    if (typeof started !== "string" || typeof finished !== "string") {
        return null;
    }

    const seconds = (Date.parse(finished) - Date.parse(started)) / 1000;
    return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
}

function runFields(run: Record<string, unknown>): Record<string, unknown> {
    return {
        id: run.id ?? null,
        status: run.status ?? null,
        conclusion: run.conclusion ?? null,
        ref: run.head_branch ?? null,
        sha: run.head_sha ?? null,
        source: run.event ?? null,
        created_at: run.created_at ?? null,
        updated_at: run.updated_at ?? null,
    };
}

function jobFields(job: Record<string, unknown>): Record<string, unknown> {
    return {
        id: job.id ?? null,
        name: job.name ?? null,
        status: job.status ?? null,
        conclusion: job.conclusion ?? null,
        started_at: job.started_at ?? null,
        finished_at: job.completed_at ?? null,
        duration: durationOf(job.started_at, job.completed_at),
    };
}

/** GitHub at `base`, asked with a read token when one is set; every request is a GET. */
export class GitHub {
    readonly base: string;
    private readonly token: string;

    constructor(base: string, token: string) {
        this.base = base.replace(/\/+$/, "");
        this.token = token;
    }

    private static project(project: string): string {
        if (!/^[^/\s]+\/[^/\s]+$/.test(project)) {
            throw new UsageError(`${project} is not an owner/repo path\n${usage}`);
        }

        return `/repos/${project}`;
    }

    private async get(path: string): Promise<Response> {
        const headers: Record<string, string> = {
            Accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
        };

        if (this.token) {
            headers.Authorization = `Bearer ${this.token}`;
        }

        const response = await fetch(`${this.base}${path}`, { headers });

        if (response.ok) {
            return response;
        }

        const body = await response.text();
        let message: unknown = body;

        try {
            const parsed = JSON.parse(body) as { message?: unknown };
            message = parsed.message ?? body;
        } catch {}

        throw new GitHubError(
            `GitHub answered ${response.status}: ${typeof message === "string" ? message : JSON.stringify(message)}`,
            response.status,
        );
    }

    async pipelines(project: string, ref: string | undefined, limit: number): Promise<Record<string, unknown>[]> {
        const search = new URLSearchParams({ per_page: String(limit) });

        if (ref) {
            search.set("branch", ref);
        }

        const body = (await (await this.get(`${GitHub.project(project)}/actions/runs?${search}`)).json()) as {
            workflow_runs?: Record<string, unknown>[];
        };
        return (body.workflow_runs ?? []).map(runFields);
    }

    async run(project: string, run: string): Promise<Record<string, unknown>> {
        const response = await this.get(`${GitHub.project(project)}/actions/runs/${run}`);
        return runFields((await response.json()) as Record<string, unknown>);
    }

    /** Every job of a run, read 100 a page until `total_count` is reached or a page comes back short. */
    async jobs(project: string, run: string): Promise<Record<string, unknown>[]> {
        const jobs: Record<string, unknown>[] = [];

        for (let page = 1; ; page += 1) {
            const body = (await (
                await this.get(`${GitHub.project(project)}/actions/runs/${run}/jobs?per_page=100&page=${page}`)
            ).json()) as { total_count?: number; jobs?: Record<string, unknown>[] };
            const batch = body.jobs ?? [];
            jobs.push(...batch);

            if (batch.length < 100 || jobs.length >= (body.total_count ?? Number.POSITIVE_INFINITY)) {
                return jobs.map(jobFields);
            }
        }
    }

    async log(project: string, job: string): Promise<string> {
        return readable(await (await this.get(`${GitHub.project(project)}/actions/jobs/${job}/logs`)).text());
    }
}

/** `read`, repeated after `pause` while it fails with a network error or a 5xx answer, at most `pollRetries` times. */
async function retried<T>(read: () => Promise<T>, pause: () => Promise<unknown>): Promise<T> {
    for (let retry = 0; ; retry += 1) {
        try {
            return await read();
        } catch (error) {
            const transient = error instanceof GitHubError ? error.status >= 500 : error instanceof TypeError;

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
        throw new UsageError(`${value} is not a run or job id\n${usage}`);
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

/** The read token from $GITHUB_READ_TOKEN when set; public data needs none, and it is never printed. */
function tokenOf(env: Io["env"]): string {
    return env.GITHUB_READ_TOKEN?.trim() ?? "";
}

/** Runs one command; returns the exit status: 0, 1 for a failed request, 2 for a wrong command line. */
export async function run(argv: string[], io: Io): Promise<number> {
    const print = (value: unknown) => io.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
    const github = () => new GitHub(io.env.GITHUB_URL ?? "https://api.github.com", tokenOf(io.env));

    try {
        const { values, positionals } = parseCommandLine(argv);
        const [command, ...rest] = positionals;

        switch (command) {
            case "pipelines": {
                const [project] = argumentsOf(rest, 1);
                const limit = limitOf(values.limit);
                print(await github().pipelines(project, values.ref, limit));
                return 0;
            }
            case "jobs": {
                const [project, run] = argumentsOf(rest, 2);
                const runId = idOf(run);
                print(await github().jobs(project, runId));
                return 0;
            }
            case "log": {
                const [project, job] = argumentsOf(rest, 2);
                const jobId = idOf(job);
                io.stdout.write(await github().log(project, jobId));
                return 0;
            }
            case "wait": {
                const [project, run] = argumentsOf(rest, 2);
                const runId = idOf(run);
                const client = github();
                const pause = () => (io.sleep ?? sleep)(pollMilliseconds);
                let current = await retried(() => client.run(project, runId), pause);

                while (!finishedStatuses.includes(String(current.status))) {
                    await pause();
                    current = await retried(() => client.run(project, runId), pause);
                }

                print(current);
                return current.conclusion === "success" ? 0 : 1;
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
