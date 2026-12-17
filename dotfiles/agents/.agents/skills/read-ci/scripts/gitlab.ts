/** The command line of the read-ci skill: a read-only GitLab API client; see SKILL.md next to it. */
import { realpathSync } from "node:fs";
import type { Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const usage = `usage: gitlab.ts <command> ...
  pipelines <project> [--ref REF] [--limit N]   the newest pipelines (N from 1 to 100, default 20)
  jobs <project> <pipeline>                     a pipeline's jobs with their run and queue times
  log <project> <job>                           a job's log without colors, sections as lines
<project> is a path like tinywdf/tinywdf or a numeric id. The server is $GITLAB_URL, http://gitlab.home.arpa
by default; the token is $GITLAB_READ_TOKEN, from ~/.env.`;

export interface Io {
    stdout: Writable;
    stderr: Writable;
    env: Record<string, string | undefined>;
}

class UsageError extends Error {}

/** A GitLab answer outside 2xx, or no token to ask with. */
export class GitLabError extends Error {}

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
        const response = await fetch(`${this.base}/api/v4${path}`, { headers: { "PRIVATE-TOKEN": this.token } });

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

    jobs(project: string, pipeline: string): Promise<Record<string, unknown>[]> {
        return this.list(`${GitLab.project(project)}/pipelines/${pipeline}/jobs?per_page=100`, jobFields);
    }

    async log(project: string, job: string): Promise<string> {
        return readable(await (await this.get(`${GitLab.project(project)}/jobs/${job}/trace`)).text());
    }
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
            default:
                throw new UsageError(usage);
        }
    } catch (error) {
        if (error instanceof UsageError) {
            io.stderr.write(`${error.message}\n`);
            return 2;
        }

        io.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        return 1;
    }
}

// Run as a command, not imported by the tests: compared by real path, since
// home-manager links the skill into ~/.agents from the Nix store.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
    process.exitCode = await run(process.argv.slice(2), {
        stdout: process.stdout,
        stderr: process.stderr,
        env: process.env,
    });
}
