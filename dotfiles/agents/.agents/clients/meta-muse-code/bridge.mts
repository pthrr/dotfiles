/**
 * Muse Code's hook payloads for the shared gate, rules and skills engines.
 * Verified against the pinned muse-code 1.4.28 documentation and isolated
 * echo-provider runs. Native file tools name their path `path`, read_skill
 * names its selector `name`, and apply_patch carries `patch`; the adapter
 * translates those to the neutral event. Unknown native tools become a
 * pseudo-shell command so an unclassified effect needs consent instead of
 * passing as read-only.
 *
 * MUSE_SESSION_ID names the top-level chat and MUSE_THREAD_ID the current
 * child. Child tool calls therefore share the lead's gate state but keep
 * per-agent rules and skills state. The bridge remembers the lead's turn id
 * for that check; child prompts and stops never journal consent, present a
 * plan, or end the lead's turn. A fork revokes gate approval like a resume,
 * while rules and skills still see the native fork and reset. Compaction
 * resets rules and skills without revoking the gate's current approval.
 *
 * Invoking a skill with `/<id>` expands its body as a user message and
 * emits no read_skill tool event, so the bridge records that load with the
 * skills engine itself when the expansion names the skill's base directory.
 * Injected prompts (reminders, task notifications, agent messages) are
 * marked synthetic for the gate, so they can neither approve a plan nor
 * revoke an approval the human gave. Hook handlers in one command run
 * sequentially here: Muse starts separate handlers concurrently, which
 * could let the gate record a call that the skills engine simultaneously
 * refuses.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

type Engine = "gate" | "rules" | "skills";
type Native = Record<string, unknown> & {
    hook_event_name?: string;
    session_id?: string;
    turn_id?: string | null;
    source?: string;
    prompt?: string;
    synthetic?: boolean;
    tool_name?: string;
    tool_input?: unknown;
};
type Identity = { root: string; thread: string; child: boolean };

const hooks = fileURLToPath(new URL("../../hooks/", import.meta.url));
const engines: Record<Engine, string> = {
    gate: join(hooks, "gate/gate.mts"),
    rules: join(hooks, "rules/rules.mts"),
    skills: join(hooks, "skills/skills.mts"),
};
const registeredEvents = new Set([
    "SessionStart",
    "UserPromptSubmit",
    "PreToolUse",
    "PostToolUse",
    "PostToolUseFailure",
    "Stop",
    "Interrupt",
]);
const toolEvents = new Set(["PreToolUse", "PostToolUse", "PostToolUseFailure"]);
const contextEvents = new Set(["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure"]);
const blockingEvents = new Set(["UserPromptSubmit", "PreToolUse", "Stop"]);
const childGateEvents = new Set(["SessionStart", "UserPromptSubmit", "Stop", "Interrupt"]);
const injected =
    /^<((system-reminder|task-notification|command-name|local-command-caveat|local-command-stdout)>|agent-message from=")/;
const slashSkill = /Base directory for this skill: (\S+)/;
const readOnly = new Set([
    "search",
    "web_fetch",
    "web_search",
    "read_memory",
    "list_peer_sessions",
    "work_list",
    "work_status",
    "cron_list",
    "subagent_status",
    "subagent_wait",
    "subagent_read_result",
    "request_user_input",
    "request_user_input_async",
    "tool_search",
    "get_goal",
    "write_todos",
    "update_plan",
    "TodoWrite",
]);

function objectArgs(args: unknown): Record<string, unknown> {
    return args && typeof args === "object" && !Array.isArray(args)
        ? (args as Record<string, unknown>)
        : { value: args };
}

export function normalizeTool(name: string, args: unknown): { tool_name: string; tool_input: Record<string, unknown> } {
    const fields = objectArgs(args);

    if (["bash", "shell", "powershell"].includes(name)) {
        return { tool_name: "Bash", tool_input: typeof args === "string" ? { command: args } : fields };
    }

    if (name === "apply_patch") {
        return { tool_name: "apply_patch", tool_input: { command: typeof args === "string" ? args : fields.patch } };
    }

    const files: Record<string, string> = { read_file: "Read", write_file: "Write", edit_file: "Edit" };

    if (files[name]) {
        return { tool_name: files[name], tool_input: { file_path: typeof args === "string" ? args : fields.path } };
    }

    if (name === "read_skill") {
        return { tool_name: "Skill", tool_input: { skill: typeof args === "string" ? args : fields.name } };
    }

    if (readOnly.has(name)) {
        return { tool_name: name, tool_input: fields };
    }

    return { tool_name: "Bash", tool_input: { command: `muse-native-tool ${JSON.stringify(name)}` } };
}

export function identity(input: Native, env: NodeJS.ProcessEnv = process.env): Identity {
    const session = typeof input.session_id === "string" ? input.session_id : "";
    const root = env.MUSE_SESSION_ID || session;
    const thread = env.MUSE_THREAD_ID || session;
    return { root, thread, child: root !== thread };
}

export function normalize(input: Native, engine: Engine, env: NodeJS.ProcessEnv = process.env): Native | null {
    const id = identity(input, env);
    const event = input.hook_event_name ?? "";

    if (engine === "gate" && id.child && childGateEvents.has(event)) {
        return null;
    }

    const normalized: Native = { ...input, session_id: id.root, ...(id.child ? { agent_id: id.thread } : {}) };

    if (engine === "gate" && normalized.source === "fork") {
        normalized.source = "resume";
    }

    if (engine === "gate" && typeof normalized.prompt === "string" && injected.test(normalized.prompt.trimStart())) {
        normalized.synthetic = true;
    }

    if (toolEvents.has(event) && typeof input.tool_name === "string") {
        const tool = normalizeTool(input.tool_name, input.tool_input);
        normalized.tool_name = tool.tool_name;
        normalized.tool_input = tool.tool_input;
    }

    return normalized;
}

function turnPath(session: string): string {
    const root = join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local/state"), "agent-bridge", "muse");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    return join(root, `${createHash("sha256").update(session).digest("hex")}.turn.json`);
}

function readTurn(session: string): string | null | undefined {
    const path = turnPath(session);

    if (!existsSync(path)) {
        return undefined;
    }

    try {
        const value = JSON.parse(readFileSync(path, "utf8")) as { turnId?: unknown };

        if (value.turnId === null) {
            return null;
        }

        return typeof value.turnId === "string" ? value.turnId : undefined;
    } catch {
        return undefined;
    }
}

function writeTurn(session: string, turnId: string | null): void {
    const path = turnPath(session);
    const temporary = `${path}.${process.pid}.tmp`;

    try {
        writeFileSync(temporary, JSON.stringify({ turnId }), { mode: 0o600 });
        renameSync(temporary, path);
    } finally {
        rmSync(temporary, { force: true });
    }
}

function trackTurn(input: Native, id: Identity): void {
    if (id.child) {
        return;
    }

    if (input.hook_event_name === "UserPromptSubmit") {
        writeTurn(id.root, typeof input.turn_id === "string" ? input.turn_id : null);
    }

    if (input.hook_event_name === "SessionStart" && input.source !== "compact") {
        rmSync(turnPath(id.root), { force: true });
    }
}

function recordSlashSkill(native: Native, id: Identity): void {
    if (id.child || native.hook_event_name !== "UserPromptSubmit" || typeof native.prompt !== "string") {
        return;
    }

    const directory = slashSkill.exec(native.prompt)?.[1];
    const name = directory ? basename(directory) : undefined;

    if (!name || !/^[a-z0-9-]+$/.test(name)) {
        return;
    }

    runEngine("skills", {
        ...native,
        hook_event_name: "PostToolUse",
        session_id: id.root,
        tool_name: "Skill",
        tool_input: { skill: name },
        tool_response: { ok: true },
    });
}

function runEngine(engine: Engine, input: Native) {
    const result = spawnSync(process.execPath, ["--experimental-strip-types", engines[engine], "muse"], {
        input: JSON.stringify(input),
        encoding: "utf8",
        timeout: 60_000,
        maxBuffer: 2 * 1024 * 1024,
        // Muse Code's own state, which the gate leaves free; its config can switch the hooks off.
        env: { ...process.env, AGENT_GATE_EXEMPT: ".local/share/muse" },
    });

    if (result.error) {
        throw result.error;
    }

    if (result.status !== 0 && result.status !== 2) {
        throw new Error(`${basename(engines[engine])} failed (${result.status}): ${result.stderr.trim()}`);
    }

    return result;
}

function contextText(stdout: string): string {
    if (!stdout.trim()) {
        return "";
    }

    const output = JSON.parse(stdout) as { hookSpecificOutput?: { additionalContext?: unknown } };
    const context = output.hookSpecificOutput?.additionalContext;
    return typeof context === "string" ? context : "";
}

function isEngine(value: string): value is Engine {
    return value === "gate" || value === "rules" || value === "skills";
}

let currentEvent = "";

function main(): void {
    const requested = process.argv.slice(2);
    const selected = requested.filter(isEngine);

    if (!selected.length || selected.length !== requested.length) {
        throw new Error("usage: bridge.mts <gate|rules|skills> [...]");
    }

    const native = JSON.parse(readFileSync(0, "utf8")) as Native;
    currentEvent = native.hook_event_name ?? "";

    if (typeof native.session_id !== "string" || !native.session_id) {
        throw new Error("missing session_id");
    }

    if (!registeredEvents.has(currentEvent)) {
        return;
    }

    const id = identity(native, process.env);
    trackTurn(native, id);
    recordSlashSkill(native, id);
    const contexts: string[] = [];
    const notices: string[] = [];
    let blocked = false;

    for (const engine of selected) {
        const normalized = normalize(native, engine, process.env);

        if (!normalized) {
            continue;
        }

        if (id.child && toolEvents.has(currentEvent)) {
            const turn = readTurn(id.root);

            if (turn !== undefined) {
                normalized.turn_id = turn;
            }
        }

        const result = runEngine(engine, normalized);
        const context = contextText(result.stdout);
        const notice = result.stderr.trim();

        if (context) {
            contexts.push(context);
        }

        if (notice) {
            notices.push(notice);
        }

        if (result.status === 2) {
            blocked = true;

            if (!notice) {
                notices.push(`agent-hooks: ${engine} blocked`);
            }

            if (currentEvent === "PreToolUse" || currentEvent === "UserPromptSubmit" || currentEvent === "Stop") {
                break;
            }
        }
    }

    const additionalContext = contexts.join("\n\n");

    if (additionalContext && contextEvents.has(currentEvent)) {
        process.stdout.write(
            JSON.stringify({ hookSpecificOutput: { hookEventName: currentEvent, additionalContext } }),
        );
    }

    if (notices.length) {
        process.stderr.write(`${notices.join("\n")}\n`);
    }

    if (blocked && blockingEvents.has(currentEvent)) {
        process.exitCode = 2;
    }
}

if (import.meta.main) {
    try {
        main();
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        console.error(`agent-hooks: ${detail}; operation blocked.`);
        process.exitCode = currentEvent === "Stop" || currentEvent === "Interrupt" ? 0 : 2;
    }
}
