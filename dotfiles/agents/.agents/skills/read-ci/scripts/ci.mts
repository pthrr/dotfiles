/** Chooses the read-ci client from this repo's origin remote; see SKILL.md next to it. */
import { spawnSync } from "node:child_process";
import type { Writable } from "node:stream";
import { parseArgs } from "node:util";
import { run as runGitHub } from "./github.mts";
import { run as runGitLab } from "./gitlab.mts";

const usage = `usage: ci.mts <command> ...
  pipelines [--ref REF] [--limit N]   the newest pipelines or workflow runs of this repo
  jobs <id>                           a pipeline's or run's jobs with their run times
  log <id>                            a job's log without colors
  wait <id>                           polls until the pipeline or run finished, prints it, exits 1 unless it succeeded
The project and the forge come from the origin remote; run it inside the repo.`;

export interface Io {
    stdout: Writable;
    stderr: Writable;
    env: Record<string, string | undefined>;
    /** The origin remote's URL; the real one is read with git, tests inject theirs. */
    remote?: () => string;
    /** Waits between two polls of `wait`; tests inject theirs. */
    sleep?: (milliseconds: number) => Promise<unknown>;
}

class UsageError extends Error {}

type Forge = { kind: "github" | "gitlab"; project: string };

function hostOf(url: string | undefined): string {
    try {
        return new URL(url ?? "").hostname;
    } catch {
        return "";
    }
}

/** The forge and project an origin remote names, or null when it names neither forge. */
export function forgeOf(remote: string, env: Io["env"]): Forge | null {
    const value = remote.trim();
    let host = "";
    let path = "";

    if (value.includes("://")) {
        try {
            const url = new URL(value);
            host = url.hostname;
            path = url.pathname;
        } catch {
            return null;
        }
    } else {
        const scp = /^(?:[^@\s]+@)?([^:\s]+):(.+)$/.exec(value);

        if (!scp) {
            return null;
        }

        host = scp[1];
        path = scp[2];
    }

    const segments = path
        .replace(/^\/+/, "")
        .replace(/\.git$/, "")
        .replace(/\/+$/, "")
        .split("/")
        .filter(Boolean);

    // A remote without a host, such as file:///srv/mirrors/owner/repo.git, names no forge.
    if (!host || segments.length < 2) {
        return null;
    }

    if (host === "github.com" || host === hostOf(env.GITHUB_URL)) {
        return { kind: "github", project: segments.slice(-2).join("/") };
    }

    if (host === "gitlab.home.arpa" || host === hostOf(env.GITLAB_URL ?? "http://gitlab.home.arpa")) {
        return { kind: "gitlab", project: segments.join("/") };
    }

    return null;
}

function originRemote(): string {
    const result = spawnSync("git", ["remote", "get-url", "origin"], { encoding: "utf8", timeout: 10_000 });

    if (result.error) {
        throw result.error;
    }

    if (result.status !== 0) {
        throw new Error(`git remote get-url origin failed: ${result.stderr.trim()}`);
    }

    return result.stdout;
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

/** Runs one command; returns the exit status: 0, 1 for a failed request, 2 for a wrong command line. */
export async function run(argv: string[], io: Io): Promise<number> {
    let command = "";
    let rest: string[] = [];
    let flags: string[] = [];

    try {
        const { values, positionals } = parseCommandLine(argv);
        [command, ...rest] = positionals;
        flags = [...(values.ref ? ["--ref", values.ref] : []), ...(values.limit ? ["--limit", values.limit] : [])];

        if (
            (command === "pipelines" && rest.length !== 0) ||
            ((command === "jobs" || command === "log" || command === "wait") && rest.length !== 1) ||
            !["pipelines", "jobs", "log", "wait"].includes(command)
        ) {
            throw new UsageError(usage);
        }

        if (command !== "pipelines" && flags.length) {
            throw new UsageError(`--ref and --limit apply to pipelines only\n${usage}`);
        }

        // Checked here as the clients would, so a mistake is reported with this usage, not a client's.
        const limit = Number(values.limit ?? "20");

        if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
            throw new UsageError(`--limit takes 1 to 100\n${usage}`);
        }

        if (command !== "pipelines" && !/^\d+$/.test(rest[0])) {
            throw new UsageError(`${rest[0]} is not a pipeline, run or job id\n${usage}`);
        }
    } catch (error) {
        if (error instanceof UsageError) {
            io.stderr.write(`${error.message}\n`);
            return 2;
        }

        io.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        return 1;
    }

    let forge: Forge | null;

    try {
        forge = forgeOf((io.remote ?? originRemote)(), io.env);
    } catch (error) {
        io.stderr.write(
            `could not read the origin remote: ${error instanceof Error ? error.message : String(error)}\n`,
        );
        return 1;
    }

    if (!forge) {
        io.stderr.write("the origin remote names neither github.com nor the GitLab server; no request sent\n");
        return 1;
    }

    const forwarded =
        command === "pipelines" ? ["pipelines", forge.project, ...flags] : [command, forge.project, rest[0]];

    const clientIo = { stdout: io.stdout, stderr: io.stderr, env: io.env, sleep: io.sleep };
    return forge.kind === "github" ? runGitHub(forwarded, clientIo) : runGitLab(forwarded, clientIo);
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
