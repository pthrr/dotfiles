/**
 * OpenCode v1 bridge: human provenance, plan presentation, and cancellation.
 *
 * A sub-agent (the task tool) runs as a session whose parentID names its lead.
 * Its tool calls share the root session's gate state and consent, in the lead's
 * current turn, and keep per-agent rules and skills state through agent_id. Its
 * prompts, turn ends and errors never reach the gate: they are not the human's,
 * and the lead's turn is where a plan is presented.
 */
import { spawnSync } from "node:child_process";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { shellEffect } from "../../hooks/shell-policy.mts";

type Part = { type: string; text?: string; synthetic?: boolean; ignored?: boolean };
type Message = {
    info: {
        id: string;
        role: string;
        parentID?: string;
        error?: unknown;
        time?: { completed?: number };
        agent?: string;
        providerID?: string;
        modelID?: string;
    };
    parts: Part[];
};
type Context = {
    directory: string;
    client: {
        session: {
            get(input: {
                path: { id: string };
            }): Promise<{ data?: { id: string; parentID?: string }; error?: unknown }>;
            messages(input: { path: { id: string } }): Promise<{ data?: Message[]; error?: unknown }>;
            abort?(input: { path: { id: string } }): Promise<{ error?: unknown }>;
            promptAsync(input: {
                path: { id: string };
                body: { parts: Part[]; agent?: string; model?: { providerID: string; modelID: string } };
            }): Promise<{ error?: unknown }>;
        };
    };
};
type Turn = {
    id: string | null;
    revision: number;
    checked: string | null;
    checking: boolean;
    correction: "none" | "requested" | "running";
    feedback: string | null;
    inFlight: Set<string>;
    context: string[];
};
type ToolInput = { sessionID: string; tool: string; callID: string };
const gate = fileURLToPath(new URL("../../hooks/gate/gate.mts", import.meta.url));
const rules = fileURLToPath(new URL("../../hooks/rules/rules.mts", import.meta.url));
const skills = fileURLToPath(new URL("../../hooks/skills/skills.mts", import.meta.url));
// OpenCode's built-in tools whose effect is read-only (read and skill are mapped
// below). Any other tool, a custom or MCP one included, reaches the gate as a
// command that is never read-only, so one that writes cannot pass unnoticed.
const readOnly = new Set([
    "grep",
    "glob",
    "list",
    "webfetch",
    "websearch",
    "codesearch",
    "todoread",
    "todowrite",
    "task",
    "lsp",
    "question",
    "invalid",
]);

function normalizeTool(
    tool: string,
    args: Record<string, unknown>,
): { tool_name: string; tool_input: Record<string, unknown> } {
    if (tool === "apply_patch") {
        return { tool_name: tool, tool_input: { command: args.patchText } };
    }

    if (tool === "bash" || tool === "shell") {
        return { tool_name: "Bash", tool_input: args };
    }

    if (tool === "execute") {
        return { tool_name: "Bash", tool_input: { command: "opencode-code-execution" } };
    }

    if (tool === "skill") {
        return { tool_name: "Skill", tool_input: { skill: args.name } };
    }

    const names: Record<string, string> = { read: "Read", write: "Write", edit: "Edit", multiedit: "MultiEdit" };

    if (names[tool]) {
        return { tool_name: names[tool], tool_input: { file_path: args.filePath } };
    }

    if (readOnly.has(tool)) {
        return { tool_name: tool, tool_input: args };
    }

    return { tool_name: "Bash", tool_input: { command: `opencode-native-tool ${tool}` } };
}

export default async function sharedHooks({ directory, client }: Context) {
    const turns = new Map<string, Turn>();

    // The gate, the rules engine (it only adds context and never blocks) or the
    // skills engine (it blocks a skill's script until its skill is loaded). The
    // context an engine adds goes to the next request's system prompt, unless
    // the caller collects it elsewhere.
    function check(
        engine: string,
        sessionID: string,
        turn: Turn,
        event: string,
        fields: Record<string, unknown> = {},
        contexts: string[] = turn.context,
    ) {
        const result = spawnSync("node", ["--experimental-strip-types", engine, "opencode"], {
            input: JSON.stringify({
                session_id: sessionID,
                cwd: directory,
                hook_event_name: event,
                turn_id: turn.id,
                ...fields,
            }),
            encoding: "utf8",
            timeout: 60_000,
            maxBuffer: 2 * 1024 * 1024,
            // OpenCode's own state, which the gate leaves free; its config can switch the hooks off.
            env: { ...process.env, AGENT_GATE_EXEMPT: ".local/share/opencode" },
        });

        if (result.error) {
            throw result.error;
        }

        if (result.status !== 0 && result.status !== 2) {
            throw new Error(`agent-hooks: ${basename(engine)} failed (${result.status}): ${result.stderr.trim()}`);
        }

        if (result.status === 2 && event !== "Stop") {
            throw new Error(result.stderr.trim() || "agent-hooks: blocked");
        }

        const output = result.stdout.trim() ? JSON.parse(result.stdout) : {};
        const context = output.hookSpecificOutput?.additionalContext;

        if (typeof context === "string" && context) {
            contexts.push(context);
        }

        return { blocked: result.status === 2, reason: result.stderr.trim() };
    }

    // The root session of a sub-agent's chain, or the session itself. A parent
    // never changes, so a lookup is cached once it succeeded; a failed one
    // throws, which blocks the tool call.
    const roots = new Map<string, string>();

    async function rootOf(sessionID: string): Promise<string> {
        const walked: string[] = [];
        let id = sessionID;
        let known = roots.get(id);

        while (known === undefined) {
            const response = await client.session.get({ path: { id } });

            if (response.error || !response.data) {
                throw new Error(`agent-hooks: could not read session ${id}`);
            }

            walked.push(id);

            if (!response.data.parentID) {
                known = id;
            } else {
                id = response.data.parentID;
                known = roots.get(id);
            }
        }

        for (const session of walked) {
            roots.set(session, known);
        }

        return known;
    }

    // A lead's turn starts with the gate's SessionStart; a sub-agent's only
    // collects the context its own checks add.
    function turnFor(sessionID: string, lead = true) {
        const existing = turns.get(sessionID);

        if (existing) {
            return existing;
        }

        const turn: Turn = {
            id: null,
            revision: 0,
            checked: null,
            checking: false,
            correction: "none",
            feedback: null,
            inFlight: new Set(),
            context: [],
        };
        // Compaction does not reset rules or skills here; agents reread them explicitly after compaction.
        if (lead) {
            check(gate, sessionID, turn, "SessionStart", { source: "resume" });
        }

        turns.set(sessionID, turn);
        return turn;
    }

    async function completed(sessionID: string) {
        const turn = turns.get(sessionID);

        if (!turn?.id || turn.checking) {
            return;
        }

        turn.checking = true;
        const revision = turn.revision;

        try {
            const response = await client.session.messages({ path: { id: sessionID } });

            if (response.error || !response.data) {
                throw new Error("agent-hooks: could not read completed turn");
            }

            if (turn.revision !== revision || turns.get(sessionID) !== turn) {
                return;
            }

            const latest = response.data.at(-1);

            if (
                latest?.info.role !== "assistant" ||
                latest.info.parentID !== turn.id ||
                !latest.info.time?.completed ||
                latest.info.error ||
                latest.info.id === turn.checked
            ) {
                return;
            }

            turn.checked = latest.info.id;
            const retry = turn.correction === "running";
            const result = check(gate, sessionID, turn, "Stop", {
                last_assistant_message: latest.parts
                    .filter((part) => part.type === "text" && !part.ignored)
                    .map((part) => part.text ?? "")
                    .join("\n"),
                ...(retry ? { stop_hook_active: true } : {}),
            });

            if (retry) {
                turn.correction = "none";
                turn.feedback = null;
            }

            if (!result.blocked || retry) {
                return;
            }

            turn.correction = "requested";
            turn.feedback = result.reason;
            const correction = await client.session.promptAsync({
                path: { id: sessionID },
                body: {
                    parts: [{ type: "text", text: result.reason, synthetic: true }],
                    agent: latest.info.agent,
                    ...(latest.info.providerID && latest.info.modelID
                        ? {
                              model: { providerID: latest.info.providerID, modelID: latest.info.modelID },
                          }
                        : {}),
                },
            });

            if (correction.error) {
                turn.correction = "none";
                turn.feedback = null;
                throw new Error("agent-hooks: could not request the plan correction");
            }
        } finally {
            turn.checking = false;
        }
    }

    return {
        "chat.message": async (input: { sessionID: string }, output: { message: { id: string }; parts: Part[] }) => {
            // A sub-agent's prompt is its lead's task, never the human's, and
            // its turn is not the lead's.
            if ((await rootOf(input.sessionID)) !== input.sessionID) {
                return;
            }

            const turn = turnFor(input.sessionID);
            const human = output.parts.some((part) => !part.synthetic && !part.ignored);
            const allText = output.parts
                .filter((part) => part.type === "text" && !part.ignored)
                .map((part) => part.text ?? "")
                .join("\n");
            const text = output.parts
                .filter((part) => part.type === "text" && !part.synthetic && !part.ignored)
                .map((part) => part.text ?? "")
                .join("\n");
            const continuation = !human && turn.correction === "requested" && allText === turn.feedback;
            turn.id = output.message.id;
            turn.revision++;
            turn.checked = null;

            if (continuation) {
                turn.correction = "running";
            } else if (human) {
                turn.correction = "none";
                turn.feedback = null;
            }

            // Persist the pause before requesting abort. An unavailable or failed
            // abort cannot grant the old turn permission for another mutation.
            check(gate, input.sessionID, turn, "UserPromptSubmit", {
                prompt: text,
                synthetic: !human,
                ...(continuation ? { continuation: true } : {}),
            });

            if (human && text !== "ok" && turn.inFlight.size && client.session.abort) {
                try {
                    const result = await client.session.abort({ path: { id: input.sessionID } });

                    if (result.error) {
                        console.error("agent-hooks: cancellation request failed; implementation remains paused.");
                    }
                } catch (error) {
                    console.error("agent-hooks: cancellation request failed; implementation remains paused.", error);
                }
            }
        },
        "tool.execute.before": async (input: ToolInput, output: { args: Record<string, unknown> }) => {
            const root = await rootOf(input.sessionID);
            const lead = root === input.sessionID;
            // The lead's turn: its id authorizes the call, and a mutation in flight is the lead's to cancel.
            const turn = turnFor(root);
            const contexts = turnFor(input.sessionID, lead).context;
            const normalized = normalizeTool(input.tool, output.args);
            const fields = { ...normalized, tool_use_id: input.callID, ...(lead ? {} : { agent_id: input.sessionID }) };
            check(skills, root, turn, "PreToolUse", fields, contexts);
            check(gate, root, turn, "PreToolUse", fields, contexts);
            const command = normalized.tool_input.command;
            const mutating =
                normalized.tool_name === "Bash"
                    ? typeof command === "string" && !shellEffect(command, directory).readonly
                    : ["Write", "Edit", "MultiEdit", "apply_patch"].includes(normalized.tool_name);

            if (mutating) {
                turn.inFlight.add(input.callID);
            }
        },
        "tool.execute.after": async (
            input: ToolInput & { args: Record<string, unknown> },
            output: { output?: string; metadata?: Record<string, unknown> },
        ) => {
            const root = await rootOf(input.sessionID);
            const turn = turnFor(root);
            turn.inFlight.delete(input.callID);
            const fields = {
                ...normalizeTool(input.tool, input.args),
                tool_use_id: input.callID,
                tool_response: { exit_code: output.metadata?.exit ?? 0 },
                ...(root === input.sessionID ? {} : { agent_id: input.sessionID }),
            };
            // OpenCode rebuilds the system prompt for every request, so context
            // there reaches one request; in the tool's result it stays in the
            // conversation, as the engines record it shown.
            const contexts: string[] = [];
            check(gate, root, turn, "PostToolUse", fields, contexts);
            check(rules, root, turn, "PostToolUse", fields, contexts);
            check(skills, root, turn, "PostToolUse", fields, contexts);

            if (contexts.length) {
                output.output = [output.output, ...contexts].filter(Boolean).join("\n\n");
            }
        },
        "experimental.chat.system.transform": async (input: { sessionID?: string }, output: { system: string[] }) => {
            if (input.sessionID) {
                const turn = turnFor(input.sessionID, (await rootOf(input.sessionID)) === input.sessionID);
                output.system.push(...turn.context.splice(0));
            }
        },
        event: async ({
            event,
        }: {
            event: { type: string; properties: { sessionID?: string; info?: { id: string } } };
        }) => {
            const sessionID = event.properties.sessionID ?? event.properties.info?.id;

            if (!sessionID) {
                return;
            }

            // A sub-agent's turn end is not where a plan is presented, and its
            // error is not the human's interrupt. Any session with a turn has a
            // known root.
            if ((roots.get(sessionID) ?? sessionID) !== sessionID) {
                if (event.type === "session.deleted") {
                    turns.delete(sessionID);
                }

                return;
            }

            try {
                if (event.type === "session.idle") {
                    await completed(sessionID);
                }

                if (event.type === "session.error" || event.type === "session.deleted") {
                    const turn = turns.get(sessionID);

                    if (turn) {
                        check(gate, sessionID, turn, "Interrupt");
                        turn.id = null;
                        turn.revision++;
                        turn.inFlight.clear();
                    }

                    if (event.type === "session.deleted") {
                        turns.delete(sessionID);
                    }
                }
            } catch (error) {
                console.error(error);
            }
        },
    };
}
