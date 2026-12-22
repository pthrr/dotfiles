/**
 * Vibe's hook events for the shared engines. Vibe sends native payloads (qualified
 * tool names, no turn id on tool events, a parent session id inside sub-agents) and
 * reads a hook's verdict as JSON on stdout next to its exit code. This bridge turns
 * each event into the neutral one, runs the gate, rules and skills engines on it in
 * the vibe namespace, and prints their verdict in Vibe's form. It prints nothing when
 * a check passes, so Vibe's own permission prompts are preserved, and it fails closed
 * on pre_tool: a broken payload or engine denies the call, while a broken check never
 * blocks the user's own messages or a turn end.
 *
 * Verified against the pinned mistral-vibe 3.2.2 source (_hook_runner.py,
 * _foreign_hooks.py, _hook_matcher.py): pre_tool and post_tool payloads carry no
 * turn_id, so none is forwarded to the gate, which supports clients without turn ids;
 * consent rests on the human-message journal. Only a pre_agent with no
 * parent_session_id and input_kind "user" is a human turn; a sub-agent's events key
 * the gate state by its parent session and set agent_id to their own session id, so
 * sub-agents share the lead's consent while rules and skills stay per-agent.
 *
 * Ordering, verified with a logging hook against the pinned release: in headless
 * -p mode the first pre_agent can race ahead of session_start, because the
 * message waits for the session hooks only after the user's own pre_agent hooks
 * ran. Left alone, a session_start landing after that prompt revokes the consent
 * the prompt just gave. The bridge therefore keeps a per-session life marker
 * (start, end, prompt, race): only a prompt processed after session_end writes
 * race, and a resume within the race window after that keeps its consent instead
 * of revoking it, while startup, clear and fork still reset. A prompt from the
 * previous life never skips revocation, even inside the window, so a racing
 * prompt cannot resurrect the previous life's approval.
 *
 * Known client limits, not fixable bridge-side: Vibe has no compaction or
 * interrupt hook event, so an auto-compaction is invisible to the hooks (a skill
 * counted as loaded stays loaded across it) and a call denied at Vibe's own
 * permission prompt leaves the gate's in-flight record until the next event,
 * which costs at most a spurious pause notice. Neither can produce an approval.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

type Native = {
    hook_event_name?: string;
    session_id?: string;
    // Set inside a sub-agent, which has its own session_id and inherits the hooks.
    parent_session_id?: string | null;
    transcript_path?: string;
    cwd?: string;
    agent_name?: string | null;
    turn_id?: string;
    // pre_agent: "user" for a typed message, "context" for injected input.
    input_kind?: string;
    prompt?: string;
    // pre_tool and post_tool. tool_input is null when the arguments were not JSON.
    tool_name?: string;
    tool_call_id?: string;
    tool_input?: Record<string, unknown> | null;
    // post_tool
    tool_status?: string;
    tool_output?: unknown;
    // post_agent
    response_text?: string;
    // session_start: startup | resume | clear | fork
    source?: string;
};
type Verdict = { refused: boolean; reason: string; context: string };

const hooks = fileURLToPath(new URL("../../hooks/", import.meta.url));
const gate = join(hooks, "gate/gate.mts");
const rules = join(hooks, "rules/rules.mts");
const skills = join(hooks, "skills/skills.mts");

// Native tools whose effect is verifiably read-only. Any other tool reaches the
// gate as a command that is never read-only, so one that writes cannot pass
// unnoticed; the set is extended only deliberately, tool by tool.
const readOnly = new Set([
    "self.wait",
    "self.sleep",
    "process.output",
    "process.list",
    "agents.list",
    "agents.list_configs",
    "agents.spawn",
    "agents.send_message",
    "agents.interrupt",
    // Captured live against the pinned release: a question UI and the session
    // task list have no file or shell effect, and a question's answer arrives
    // as a human message that journals on its own. Every other harness tool
    // (cron, goals, scratchpad, run_typescript, connector changes) stays gated.
    "ui.ask_user_question",
    "vibe.todo",
]);

function neutralTool(name: string, args: Record<string, unknown>) {
    if (name === "file_system.bash" || name === "process.start") {
        // Foreground and background shell commands both go through the gate as
        // the command they run, so a read-only one passes and a mutating one
        // needs consent. process.start names its working directory as cwd.
        return {
            tool_name: "Bash",
            tool_input: { command: args.command, ...(typeof args.cwd === "string" ? { workdir: args.cwd } : {}) },
        };
    }

    const files: Record<string, string> = {
        "file_system.write_file": "Write",
        "file_system.edit": "Edit",
        "file_system.read_file": "Read",
    };

    if (files[name]) {
        // The payload names file_path for the file tools, whatever the model authored.
        return { tool_name: files[name], tool_input: { file_path: args.file_path } };
    }

    if (name === "skill.read") {
        return { tool_name: "Skill", tool_input: { skill: args.name } };
    }

    if (readOnly.has(name)) {
        return { tool_name: name, tool_input: args };
    }

    return { tool_name: "Bash", tool_input: { command: `vibe-native-tool ${name}` } };
}

// The post_agent retry marker: a correction Vibe delivered as a retry user message
// comes back as another post_agent of the same turn, and only that one may pass
// stop_hook_active, so a correction cannot loop and cannot leak into the next turn
// or a resumed session. Keyed by the root session, scoped by turn id.
function markerPath(session: string): string {
    const root = join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local/state"), "agent-bridge", "vibe");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    return join(root, `${createHash("sha256").update(session).digest("hex")}.json`);
}

function readMarker(path: string): string | null {
    if (!existsSync(path)) {
        return null;
    }

    try {
        const marker = JSON.parse(readFileSync(path, "utf8")) as { turn_id?: unknown };
        return typeof marker.turn_id === "string" ? marker.turn_id : null;
    } catch {
        return null;
    }
}

function writeMarker(path: string, turnId: string): void {
    const temporary = `${path}.${process.pid}.tmp`;

    try {
        writeFileSync(temporary, JSON.stringify({ turn_id: turnId }), { mode: 0o600 });
        renameSync(temporary, path);
    } finally {
        rmSync(temporary, { force: true });
    }
}

// The life marker orders session_start against the first prompt of a life. Vibe
// guarantees session_end of the replaced life runs before the next session_start,
// so a marker of "end" means a new life has begun and its session_start is due;
// a human prompt processed in between writes "race", and further prompts in the
// same race keep it. Only a resume may skip its revocation then: the prompt
// already journaled its own consent, so revoking would wipe a fresh ok. Startup,
// clear and fork always reset. A prompt from the previous life, including a
// recent crash marker, never qualifies for the race.
const RACE_WINDOW_MS = 10_000;
type Life = { state: "start" | "end" | "prompt" | "race"; at: number };

function lifePath(session: string): string {
    const root = join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local/state"), "agent-bridge", "vibe");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    return join(root, `${createHash("sha256").update(session).digest("hex")}.life.json`);
}

function readLife(session: string): Life | null {
    const path = lifePath(session);

    if (!existsSync(path)) {
        return null;
    }

    try {
        const life = JSON.parse(readFileSync(path, "utf8")) as Partial<Life>;

        if (
            (life.state === "start" || life.state === "end" || life.state === "prompt" || life.state === "race") &&
            typeof life.at === "number"
        ) {
            return life as Life;
        }
    } catch {
        // A broken marker reads as no marker, which fails closed.
    }

    return null;
}

function writeLife(session: string, state: Life["state"]): void {
    const path = lifePath(session);
    const temporary = `${path}.${process.pid}.tmp`;

    try {
        writeFileSync(temporary, JSON.stringify({ state, at: Date.now() }), { mode: 0o600 });
        renameSync(temporary, path);
    } finally {
        rmSync(temporary, { force: true });
    }
}

function run(engine: string, input: Record<string, unknown>): Verdict {
    const result = spawnSync(process.execPath, ["--experimental-strip-types", engine, "vibe"], {
        input: JSON.stringify(input),
        encoding: "utf8",
        maxBuffer: 2 * 1024 * 1024,
        // Vibe keeps no memory to leave free, and its config can switch the hooks off.
        env: { ...process.env, AGENT_GATE_EXEMPT: "" },
    });

    if (result.error) {
        throw result.error;
    }

    if (result.status !== 0 && result.status !== 2) {
        throw new Error(`${basename(engine)} failed (${result.status}): ${result.stderr.trim()}`);
    }

    const output = result.stdout.trim() ? JSON.parse(result.stdout) : {};
    const context = output.hookSpecificOutput?.additionalContext;
    return {
        refused: result.status === 2,
        reason: result.stderr.trim(),
        context: typeof context === "string" ? context : "",
    };
}

// Context the engines produced, in Vibe's form for the events that accept it.
function inject(verdicts: Verdict[]): Record<string, unknown> {
    const text = verdicts
        .map((verdict) => verdict.context)
        .filter(Boolean)
        .join("\n\n");
    return text ? { hook_specific_output: { additional_context: text } } : {};
}

function respond(event: string, native: Native): Record<string, unknown> {
    const session = native.session_id;

    if (typeof session !== "string" || !session) {
        throw new Error("missing session_id");
    }

    const parent =
        typeof native.parent_session_id === "string" && native.parent_session_id ? native.parent_session_id : null;
    // A sub-agent shares the lead's gate state and consent, and keeps its own
    // rules and skills state. A grandchild keys by its immediate parent, which
    // starts unapproved and fails closed.
    const base = {
        session_id: parent ?? session,
        cwd: native.cwd,
        ...(parent ? { agent_id: session } : {}),
    };

    if (event === "session_start" && parent) {
        // A sub-agent's start resets only its own rules and skills. The gate
        // state and the life marker are the lead's: a sub-agent's startup must
        // not revoke the lead's approval.
        const input = { ...base, hook_event_name: "SessionStart", source: native.source };
        return inject([run(rules, input), run(skills, input)]);
    }

    if (event === "session_start") {
        // startup and clear start empty; resume keeps the plan record and the
        // rules and skills state but revokes approval, so a new exact ok is
        // owed; fork additionally resets rules and skills, whose context was
        // rewound, while the gate treats it like a resume. A resume that lost
        // the race to a prompt processed after session_end skips revocation:
        // that prompt journaled its own consent.
        const life = readLife(base.session_id);
        const late = life?.state === "race" && Date.now() - life.at < RACE_WINDOW_MS && native.source === "resume";
        const source = late
            ? "late"
            : native.source === "startup" || native.source === "clear"
              ? native.source
              : "resume";
        const input = { ...base, hook_event_name: "SessionStart", source };
        // Rules and skills read the native source: a fork resets them, a resume keeps them.
        const contextual = { ...input, source: late ? "resume" : (native.source ?? source) };
        const verdicts = [run(gate, input), run(rules, contextual), run(skills, contextual)];
        writeLife(base.session_id, "start");
        return inject(verdicts);
    }

    if (event === "session_end") {
        // The life is over; the next session_start for this session opens a new
        // one, and a prompt arriving before it is the race the marker records.
        // A sub-agent's end leaves the lead's life alone.
        if (!parent) {
            writeLife(base.session_id, "end");
        }

        return {};
    }

    if (event === "pre_agent") {
        // Only a typed message of the main session is a human turn. A sub-agent's
        // task or an injected context input is the model's own, never consent.
        const human = !parent && native.input_kind === "user";
        const verdict = run(gate, {
            ...base,
            hook_event_name: "UserPromptSubmit",
            prompt: typeof native.prompt === "string" ? native.prompt : "",
            ...(human ? {} : { synthetic: true }),
        });

        if (verdict.refused) {
            // The gate never refuses a prompt on its own; a refusal here means a
            // broken check, which must not lock the user out of their message.
            console.error(`agent-hooks: ${verdict.reason}; letting the message through.`);
            return {};
        }

        // A human prompt processed successfully marks the life. Only a prompt
        // after session_end, or another prompt in that same race, is eligible
        // for a late resume.
        if (human) {
            const previous = readLife(base.session_id);

            writeLife(base.session_id, previous?.state === "end" || previous?.state === "race" ? "race" : "prompt");
        }

        return inject([verdict]);
    }

    if (event === "pre_tool" || event === "post_tool") {
        if (typeof native.tool_name !== "string" || !native.tool_name) {
            throw new Error("missing tool name");
        }

        const fields = {
            ...base,
            ...neutralTool(native.tool_name, native.tool_input ?? {}),
            tool_use_id: native.tool_call_id,
        };

        if (event === "pre_tool") {
            const input = { ...fields, hook_event_name: "PreToolUse" };

            // Skills first: a refused call never reaches the gate's in-flight record.
            for (const engine of [skills, gate]) {
                const verdict = run(engine, input);

                if (verdict.refused) {
                    return { decision: "deny", reason: verdict.reason };
                }
            }

            // Nothing printed: the call passes through to Vibe's own permission prompt.
            return {};
        }

        // A bash result carries returncode; other tools' structured output does not.
        const output = native.tool_output as { returncode?: unknown } | null;
        const returncode = output && typeof output.returncode === "number" ? output.returncode : undefined;
        const input = {
            ...fields,
            hook_event_name: "PostToolUse",
            tool_response: {
                is_error: native.tool_status === "failure",
                ...(returncode !== undefined ? { exit_code: returncode } : {}),
            },
        };
        return inject([run(gate, input), run(rules, input), run(skills, input)]);
    }

    if (event === "post_agent") {
        // Only the main session's turn end runs the stop check; a sub-agent's
        // turn end is not where a plan is presented.
        if (parent) {
            return {};
        }

        const marker = markerPath(base.session_id);
        const retry = readMarker(marker);
        // A marker of another turn is stale and is dropped, never honored.
        const active = retry !== null && retry === native.turn_id;

        if (retry !== null && !active) {
            rmSync(marker, { force: true });
        }

        const verdict = run(gate, {
            ...base,
            hook_event_name: "Stop",
            ...(typeof native.response_text === "string" ? { last_assistant_message: native.response_text } : {}),
            ...(active ? { stop_hook_active: true } : {}),
        });

        if (active) {
            rmSync(marker, { force: true });
        }

        if (verdict.refused) {
            // Vibe injects the reason as a retry user message of this turn; the
            // marker lets that retry's own stop check record but not block again.
            if (typeof native.turn_id === "string") {
                writeMarker(marker, native.turn_id);
            }

            return { decision: "deny", reason: verdict.reason };
        }

        return {};
    }

    throw new Error(`unsupported hook event: ${event}`);
}

const event = process.argv[2] ?? "";
let output: Record<string, unknown>;

try {
    output = respond(event, JSON.parse(readFileSync(0, "utf8")) as Native);
} catch (error) {
    const detail = `agent-hooks: ${error instanceof Error ? error.message : String(error)}`;
    console.error(detail);
    // Fail closed on the tool call; every other event lets the action through,
    // because a broken check must not lock the user out of their own session.
    output = event === "pre_tool" ? { decision: "deny", reason: `${detail}; operation blocked.` } : {};
}

if (Object.keys(output).length) {
    process.stdout.write(JSON.stringify(output));
}
