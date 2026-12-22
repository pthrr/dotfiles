/**
 * Serialize hook events into one versioned proposal and exact human consent.
 * The hooks authorize operations; they do not sandbox what an approved program
 * does, and cancelling a running mutation is best effort and undoes nothing.
 *
 * The input is the neutral event of ../event.mts. A client without turn ids
 * sends none, and the turn checks then have nothing to compare.
 */
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
    chmodSync,
    closeSync,
    existsSync,
    mkdirSync,
    openSync,
    readFileSync,
    renameSync,
    rmSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalPath, context, fullPath, succeeded, toolEffect, unique } from "../event.mts";
import type { Effect, HookInput } from "../event.mts";

type Snapshot = { path: string; hash: string; identity: string };
type Proposal = Snapshot & { id: string; shown: boolean; approved: boolean };
type State = {
    protocol: 3;
    humanId: string | null;
    prompt: string;
    turnId: string | null;
    proposal: Proposal | null;
    plansWritten: string[];
    inFlight: string[];
    stopFeedback?: string;
};
type GateRecord = {
    ambiguous?: boolean;
    governed_by?: string;
    presented?: string;
    hash?: string;
};
const entrypoint = fileURLToPath(import.meta.url);
const directory = dirname(entrypoint);
const freshState = (): State => ({
    protocol: 3,
    humanId: null,
    prompt: "",
    turnId: null,
    proposal: null,
    plansWritten: [],
    inFlight: [],
});
let currentEvent: string | undefined;
let currentSessionId: string | undefined;
let freePlanWrite = false;
// A client may kill a hook after 30 s and then let the call through, so the
// lock wait and every write-gate.sh run share one deadline, and a check that
// runs out of time blocks.
const timeLimit = 25_000;
let deadline = 0;

// ~/.agents, /tmp and ~/tmp are exempt trees. So is the client's own memory and
// state, never its configuration, which can switch the hooks off: the client
// names those directories in AGENT_GATE_EXEMPT, separated by colons and
// relative to $HOME, so the gate names no client. A
// dotfile directly in $HOME cannot be covered: that would mean exempting $HOME,
// which would ungate every non-repo tree under it, so an empty entry is skipped.
// Home Manager's links are read-only; edit their sources in the dotfiles repo.
function exemptRoots(): string[] {
    const userHome = canonicalPath(homedir());
    const client = (process.env.AGENT_GATE_EXEMPT ?? "").split(":").filter((directory) => directory !== "");
    const roots = [".agents", "tmp", ...client].map((directory) => join(userHome, directory));
    roots.push("/tmp");
    return roots;
}

// A file target is free under an exempt tree, and a PLAN.md anywhere. Only
// declared file targets qualify; a shell working directory is never a target.
function exemptPath(path: string): boolean {
    return basename(path) === "PLAN.md" || exemptRoots().some((directory) => path.startsWith(`${directory}/`));
}

// A write under an exempt tree needs neither state nor write-gate.sh, which keeps
// no list of its own. A PLAN.md still takes the lock: the gate records it as written.
function ungated(path: string): boolean {
    return basename(path) !== "PLAN.md" && exemptPath(path);
}

// Arbitrary programs have unknowable write sets, so write-gate.sh judges a
// mutating shell command as one pseudo-file in its working directory. So is a
// read-only git command that runs in an exempt tree, root included: git status,
// diff, log and show honour the repository's own config, which can name programs
// to run, and an agent writes the repositories there without consent.
function gateEffect(input: HookInput): Effect {
    const effect = toolEffect(input);

    if (!effect.shell) {
        return effect;
    }

    const roots = exemptRoots();
    const exemptGit = effect.git.some((directory) => {
        const path = `${canonicalPath(directory)}/`;
        return roots.some((root) => path.startsWith(`${root}/`));
    });

    if (effect.readonly && !exemptGit) {
        return effect;
    }

    const args = input.tool_input ?? {};
    const pseudo = fullPath(".shell-command", fullPath(args.workdir ?? input.cwd, input.cwd));
    return { ...effect, readonly: false, paths: [pseudo] };
}

// The time left before the deadline, for the next wait.
function remaining(): number {
    const left = deadline - Date.now();

    if (!(left > 0)) {
        throw new Error("the check ran out of time");
    }

    return left;
}

function snapshot(path: string): Snapshot | null {
    try {
        const resolved = canonicalPath(path);
        const content = readFileSync(resolved);
        const info = statSync(resolved, { bigint: true });
        return {
            path: resolved,
            hash: createHash("sha256").update(content).digest("hex"),
            // File identity catches deletion/recreation and edits restored to the
            // same bytes. Re-presenting a file changes none of these fields.
            identity: `${info.dev}:${info.ino}:${info.ctimeNs}`,
        };
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            return null;
        }

        throw error;
    }
}

function sameVersion(left: Snapshot, right: Snapshot): boolean {
    return left.path === right.path && left.hash === right.hash && left.identity === right.identity;
}

function proposalFor(value: Snapshot): Proposal {
    return { ...value, id: randomUUID(), shown: false, approved: false };
}

function reconcile(state: State): void {
    if (!state.proposal) {
        return;
    }

    const current = snapshot(state.proposal.path);

    if (!current) {
        // Closing discards authority, including the presentation record. An
        // identical file created later can only acquire a fresh proposal ID.
        state.proposal = null;
    } else if (!sameVersion(state.proposal, current)) {
        state.proposal = proposalFor(current);
    }
}

function gate(mode: "pre-write" | "stop", input: HookInput, state: State, fields: Record<string, unknown> = {}) {
    const result = spawnSync("bash", [join(directory, "write-gate.sh"), mode], {
        input: JSON.stringify({ ...input, ...fields, prompt: state.prompt, proposal: state.proposal }),
        encoding: "utf8",
        cwd: input.cwd,
        timeout: remaining(),
        maxBuffer: 2 * 1024 * 1024,
    });

    if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") {
        throw new Error("the check ran out of time");
    }

    if (result.error) {
        throw result.error;
    }

    if (result.status !== 0 && result.status !== 2) {
        throw new Error(`write-gate.sh failed: ${result.stderr.trim()}`);
    }

    const records = result.stdout
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as GateRecord);
    return { status: result.status, reason: result.stderr.trim(), records };
}

type HumanEvent = { id: string; prompt: string; turnId: string | null };

function statePaths(namespace: string, session: string) {
    const root = join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local/state"), "agent-hooks", namespace);
    const key = createHash("sha256").update(session).digest("hex");
    const path = join(root, `${key}.json`);
    return { root, path, lock: join(root, `${key}.lock`), journal: `${path}.human` };
}

function readHuman(path: string): HumanEvent | null {
    if (!existsSync(path)) {
        return null;
    }

    return JSON.parse(readFileSync(path, "utf8")) as HumanEvent;
}

function writeHuman(path: string, event: HumanEvent): void {
    const temporary = `${path}.${process.pid}.tmp`;

    try {
        writeFileSync(temporary, JSON.stringify(event), { mode: 0o600 });
        renameSync(temporary, path);
    } finally {
        rmSync(temporary, { force: true });
    }
}

function humanCurrent(state: State, journal: string): boolean {
    const latest = readHuman(journal);
    return latest !== null && latest.id === state.humanId && latest.prompt === "ok" && state.prompt === "ok";
}

function dispatch(input: HookInput, state: State, journal: string): number {
    const event = input.hook_event_name;

    if (event === "SessionStart") {
        if (input.source === "startup" || input.source === "clear") {
            Object.assign(state, freshState());
            delete state.stopFeedback;
        } else if (input.source === "resume") {
            state.prompt = "";
            state.turnId = null;

            if (state.proposal) {
                state.proposal.approved = false;
            }
        }

        reconcile(state);
        return 0;
    }

    reconcile(state);

    if (event === "UserPromptSubmit") {
        if (typeof input.prompt !== "string") {
            throw new Error("missing user prompt");
        }

        // The bridge supplies provenance. A Stop retry can also come back as a
        // prompt carrying the exact reason we sent; match that complete,
        // uniquely tagged reason, never a substring.
        const feedback = state.stopFeedback && input.prompt === state.stopFeedback;

        if (input.synthetic === true || feedback) {
            state.turnId = input.turn_id ?? state.turnId;

            if (feedback) {
                delete state.stopFeedback;
            }

            return 0;
        }

        // A human prompt delivered into an active turn is a steered message:
        // it records and revokes like any other human prompt, but it is not
        // its own message, so it can never grant approval.
        const steered = input.continuation === true;

        const latest = readHuman(journal);

        if (!input.human_event_id || latest?.id !== input.human_event_id) {
            // A newer human message arrived while this event waited for the lock.
            return 0;
        }

        const wasApproved = state.proposal?.approved === true;
        state.humanId = input.human_event_id;
        state.prompt = input.prompt;
        state.turnId = input.turn_id ?? null;
        delete state.stopFeedback;

        if (state.proposal) {
            // An ok received before presentation never approves a future plan.
            state.proposal.approved = !steered && input.prompt === "ok" && state.proposal.shown;
        }

        if ((steered || input.prompt !== "ok") && (state.inFlight.length || wasApproved)) {
            context(
                event,
                "Implementation paused. Request cancellation of running mutating commands using the client's interrupt controls. Keep the batch paused until a new exact ok; reading remains allowed.",
            );
        }

        return 0;
    }

    if (event === "Interrupt") {
        if (input.turn_id && state.turnId && input.turn_id !== state.turnId) {
            return 0;
        }

        if (input.human_event_id && readHuman(journal)?.id !== input.human_event_id) {
            return 0;
        }

        state.humanId = input.human_event_id ?? state.humanId;
        state.prompt = "";
        state.turnId = null;
        state.inFlight = [];
        delete state.stopFeedback;

        if (state.proposal) {
            state.proposal.approved = false;
        }

        return 0;
    }

    if (event === "PreToolUse") {
        const effect = gateEffect(input);
        const unrestricted = !effect.shell && effect.paths.every(exemptPath);

        if (!unrestricted && !humanCurrent(state, journal)) {
            console.error("write-gate: this change is not authorized by the latest human message.");
            return 2;
        }

        if (!unrestricted && (input.turn_id ?? null) !== state.turnId) {
            console.error("write-gate: this change is not authorized in the current human turn.");
            return 2;
        }

        const plans: string[] = [];

        for (const path of effect.paths) {
            // A shell command's pseudo-path is never free, wherever it runs:
            // write-gate.sh requires the approved plan for every one.
            if (!effect.shell && exemptPath(path)) {
                if (basename(path) === "PLAN.md") {
                    plans.push(path);
                }

                continue;
            }

            const result = gate("pre-write", input, state, { tool_input: { file_path: path } });

            if (result.status) {
                console.error(result.reason);
                return result.status;
            }
        }

        if (!unrestricted && !humanCurrent(state, journal)) {
            console.error("write-gate: approval was superseded by a newer human message; mutation paused.");
            return 2;
        }

        state.plansWritten = unique([...state.plansWritten, ...plans]);

        if (!effect.readonly && !unrestricted) {
            state.inFlight = unique([...state.inFlight, input.tool_use_id ?? input.tool_name ?? "write"]);
        }

        return 0;
    }

    if (event === "PostToolUse" || event === "PostToolUseFailure") {
        const effect = gateEffect(input);
        const callId = input.tool_use_id ?? input.tool_name ?? "write";
        state.inFlight = state.inFlight.filter((value) => value !== callId);

        if (
            event === "PostToolUse" &&
            succeeded(input.tool_response) &&
            state.proposal &&
            effect.removed.includes(state.proposal.path)
        ) {
            state.proposal = null;
        }

        reconcile(state);
        return 0;
    }

    if (event === "Stop") {
        if (state.turnId !== null && (input.turn_id ?? null) !== state.turnId) {
            return 0;
        }

        const result = gate("stop", input, state, { plans_written: state.plansWritten });

        if (result.records.some((record) => record.ambiguous)) {
            state.proposal = null;
        }

        for (const { presented, hash } of result.records) {
            if (!presented || !hash) {
                continue;
            }

            const current = snapshot(presented);

            if (!current || current.hash !== hash) {
                continue;
            }

            if (!state.proposal || !sameVersion(state.proposal, current)) {
                state.proposal = proposalFor(current);
            }

            state.proposal.shown = true;
        }

        if (result.status === 2) {
            state.stopFeedback = `[agent-hooks correction ${randomUUID()}]\n${result.reason}`;
            console.error(state.stopFeedback);
            return 2;
        }

        state.plansWritten = [];
        delete state.stopFeedback;
        return 0;
    }

    throw new Error(`unsupported hook event: ${event}`);
}

function main(namespace: string, normalize: (source: string) => string, locked: boolean): number {
    if (typeof namespace !== "string" || !/^[a-z][a-z0-9-]*$/.test(namespace)) {
        throw new Error("usage: gate.mts <client>");
    }

    let source = normalize(readFileSync(0, "utf8"));
    const input = JSON.parse(source) as HookInput;
    currentEvent = input.hook_event_name;

    if (typeof input.session_id !== "string" || !input.session_id) {
        throw new Error("missing session_id");
    }

    currentSessionId = input.session_id;

    if (typeof input.cwd !== "string" || !statSync(input.cwd).isDirectory()) {
        throw new Error("missing or invalid cwd");
    }

    if (["PreToolUse", "PostToolUse", "PostToolUseFailure"].includes(input.hook_event_name)) {
        const effect = gateEffect(input);
        freePlanWrite = input.hook_event_name === "PreToolUse" && !effect.shell && effect.paths.every(exemptPath);

        // Reads and ungated writes never touch the proposal, so they skip the lock.
        if (effect.readonly || (!effect.shell && effect.paths.every(ungated))) {
            return 0;
        }
    }

    const { root, path, lock, journal } = statePaths(namespace, input.session_id);

    mkdirSync(root, { recursive: true, mode: 0o700 });

    if (!locked) {
        // Publish human events before waiting for the policy lock. A question
        // must be able to revoke an approval check that is already running.
        const promptEvent = input.hook_event_name === "UserPromptSubmit";
        const markedSynthetic = input.synthetic === true;
        const feedback =
            promptEvent && existsSync(path) ? JSON.parse(readFileSync(path, "utf8")).stopFeedback : undefined;
        const correlated = typeof feedback === "string" && input.prompt === feedback;
        const latest = readHuman(journal);
        const interrupt =
            input.hook_event_name === "Interrupt" &&
            !(input.turn_id && latest?.turnId && input.turn_id !== latest.turnId);

        if ((promptEvent && !markedSynthetic && !correlated) || interrupt) {
            if (promptEvent && typeof input.prompt !== "string") {
                throw new Error("missing user prompt");
            }

            input.human_event_id = randomUUID();
            writeHuman(journal, {
                id: input.human_event_id,
                prompt: interrupt ? "" : (input.prompt ?? ""),
                turnId: input.turn_id ?? null,
            });
            source = JSON.stringify(input);
        }

        closeSync(openSync(lock, "a", 0o600));
        chmodSync(lock, 0o600);
        const wait = remaining();
        const result = spawnSync(
            "flock",
            [
                "-x",
                // flock exits with 75 when the wait runs out. Whole seconds: it
                // reads a fraction in the locale's notation.
                "-E",
                "75",
                "-w",
                String(Math.floor(wait / 1000)),
                lock,
                process.execPath,
                "--experimental-strip-types",
                entrypoint,
                namespace,
                "--locked",
                String(deadline),
            ],
            {
                input: source,
                encoding: "utf8",
                timeout: wait,
                maxBuffer: 2 * 1024 * 1024,
            },
        );

        if (result.status === 75 || (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") {
            throw new Error("the check ran out of time");
        }

        if (result.error) {
            throw result.error;
        }

        process.stdout.write(result.stdout);
        process.stderr.write(result.stderr);

        if (result.status !== 0 && result.status !== 2) {
            throw new Error("could not run the locked hook");
        }

        return result.status;
    }

    const stored = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : freshState();
    const state: State = stored.protocol === 3 ? stored : freshState();

    if (typeof state.prompt !== "string" || !Array.isArray(state.plansWritten) || !Array.isArray(state.inFlight)) {
        throw new Error("invalid hook state");
    }

    if (
        state.proposal &&
        (typeof state.proposal.id !== "string" ||
            typeof state.proposal.path !== "string" ||
            typeof state.proposal.hash !== "string" ||
            typeof state.proposal.identity !== "string" ||
            typeof state.proposal.shown !== "boolean" ||
            typeof state.proposal.approved !== "boolean")
    ) {
        throw new Error("invalid proposal state");
    }

    const code = dispatch(input, state, journal);
    const temporary = `${path}.${process.pid}.tmp`;

    try {
        writeFileSync(temporary, JSON.stringify(state), { mode: 0o600 });
        renameSync(temporary, path);
    } finally {
        rmSync(temporary, { force: true });
    }

    return code;
}

// The exit code for the hook event on stdin, after the client's bridge has
// normalized it: 0 allows, 2 blocks. A broken check blocks, except an exempt
// write and the end of a turn; so does one that runs out of time. The locked
// re-run keeps the deadline of the hook that started it.
export function run(
    namespace: string,
    normalize = (source: string) => source,
    locked = false,
    until = Date.now() + timeLimit,
): number {
    deadline = until;

    try {
        return main(namespace, normalize, locked);
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);

        // A failed revocation must not leave the previous human journal authoritative.
        if (currentSessionId && (currentEvent === "SessionStart" || currentEvent === "UserPromptSubmit")) {
            try {
                rmSync(statePaths(namespace, currentSessionId).journal, { force: true });
            } catch {
                // Preserve the original failure; state errors still block later tools.
            }
        }

        if (freePlanWrite) {
            console.error(`agent-hooks: proposal bookkeeping unavailable: ${detail}; allowing the exempt write.`);
            return 0;
        }

        if (currentEvent === "Stop") {
            console.error(`agent-hooks: stop check unavailable: ${detail}; allowing turn to end.`);
            return 0;
        }

        console.error(`agent-hooks: ${detail}; operation blocked.`);
        return 2;
    }
}

if (import.meta.main) {
    const locked = process.argv[3] === "--locked";
    process.exitCode = run(process.argv[2], undefined, locked, locked ? Number(process.argv[4]) : undefined);
}
