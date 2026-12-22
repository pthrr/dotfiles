/**
 * Show each agent the rules files that apply to what it does: the paths a tool
 * wrote or read, and the programs a shell command runs. Reading flake.nix or
 * running `nix build` is work in that field as much as writing a .nix file.
 *
 * Each agent sees each rule once per session: a sub-agent starts from a fresh
 * context, whatever the lead was shown. Every session start except a resume
 * shows that agent its rules again, since a summary keeps at most a gist; a
 * compaction the client does not report leaves this state as it is.
 *
 * Independent of the approval gate: its own state, no lock, and it never
 * blocks. A rule that cannot be shown is no reason to fail a tool call, and two
 * calls writing the state at once, of one agent or of two, can lose a record,
 * which shows a rule twice. A state that cannot be read starts fresh.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { context, succeeded, toolEffect } from "../event.mts";
import type { HookInput } from "../event.mts";

type State = { shown: Record<string, string[]> };
const match = join(dirname(fileURLToPath(import.meta.url)), "match.sh");

function ruleContext(paths: string[], command: string, shown: string[]): string {
    const queries = [...paths.map((path) => [path]), ...(command ? [["--command", command]] : [])];

    if (!queries.length) {
        return "";
    }

    const bodies: string[] = [];

    for (const query of queries) {
        const result = spawnSync("bash", [match, ...query], {
            encoding: "utf8",
            timeout: 5_000,
            maxBuffer: 256 * 1024,
        });

        if (result.status !== 0 || !result.stdout) {
            continue;
        }

        for (const file of result.stdout.split("\n").filter(Boolean)) {
            if (shown.includes(file)) {
                continue;
            }

            shown.push(file);

            try {
                bodies.push(
                    readFileSync(file, "utf8")
                        .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "")
                        .trim(),
                );
            } catch {
                // An unreadable rule cannot turn a completed write into a failure.
            }
        }
    }

    return bodies.filter(Boolean).join("\n\n");
}

// A missing or broken state starts fresh, and the next event that records
// anything overwrites it, so one bad write does not cost the session its rules
// for good.
function readState(path: string): State {
    try {
        const state = JSON.parse(readFileSync(path, "utf8")) as State;

        if (state.shown && typeof state.shown === "object") {
            return state;
        }
    } catch {
        // Missing or unparsable: fresh state.
    }

    return { shown: {} };
}

function main(): void {
    const namespace = process.argv[2];

    if (typeof namespace !== "string" || !/^[a-z][a-z0-9-]*$/.test(namespace)) {
        throw new Error("usage: rules.mts <client>");
    }

    const input = JSON.parse(readFileSync(0, "utf8")) as HookInput;
    const event = input.hook_event_name;

    if (typeof input.session_id !== "string" || !input.session_id) {
        throw new Error("missing session_id");
    }

    const root = join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local/state"), "agent-rules", namespace);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const path = join(root, `${createHash("sha256").update(input.session_id).digest("hex")}.json`);
    const state = readState(path);
    const agent = input.agent_id ?? "lead";

    if (event === "SessionStart") {
        // A sub-agent's start forgets only what it was shown, never the lead's.
        if (input.source !== "resume") {
            delete state.shown[agent];
        }
    } else if (event === "PostToolUse" || event === "PostToolUseFailure") {
        const effect = toolEffect(input);
        // A write or read counts once it happened; a command counts once it ran,
        // whatever its exit code: a failing `nix build` is when its rules matter.
        const happened = event === "PostToolUse" && succeeded(input.tool_response);
        const args = input.tool_input ?? {};
        // The read tool's file, or what cat, head, tail and sed -n read.
        const read = happened ? effect.reads : [];
        const written = happened ? effect.paths : [];
        const command = effect.shell && typeof args.command === "string" ? args.command : "";
        const shown = state.shown[agent] ?? [];
        state.shown[agent] = shown;
        context(event, ruleContext([...written, ...read], command, shown));
    } else {
        return;
    }

    const temporary = `${path}.${process.pid}.tmp`;

    try {
        writeFileSync(temporary, JSON.stringify(state), { mode: 0o600 });
        renameSync(temporary, path);
    } finally {
        rmSync(temporary, { force: true });
    }
}

try {
    main();
} catch (error) {
    console.error(`agent-rules: ${error instanceof Error ? error.message : String(error)}; no rules shown.`);
}

process.exitCode = 0;
