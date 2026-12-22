/**
 * Claude Code's hook events for the gate. Claude Code sends the neutral event as
 * it is, except that it delivers its own notifications, a sub-agent's hand-back
 * included, as prompts with stable tags. None of them is the human's.
 *
 * Some tools act without a neutral tool name, and the gate would rate them
 * read-only: Monitor runs its command in Bash's shell, so it becomes that Bash
 * command; creating or removing a worktree (EnterWorktree, ExitWorktree with
 * action "remove", Agent with isolation "worktree") becomes a pseudo-command,
 * which is never read-only.
 *
 * Claude Code runs a matcher's hooks in parallel, so on PreToolUse the bridge
 * runs the skills engine itself, before the gate, and stops on its refusal: the
 * gate never records a call in flight that the skills engine refused. A skill
 * the user types as /<name> enters context without a Skill tool call, so on
 * UserPromptSubmit the bridge records that load with the skills engine.
 *
 * With the argument `rules`, the bridge passes the normalized event to the rules
 * engine instead of the gate, so a command run through Monitor shows the rules
 * its programs need.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { HookInput } from "../../hooks/event.mts";
import { run } from "../../hooks/gate/gate.mts";

const injected = /^<((task-notification|command-name|local-command-caveat|local-command-stdout)>|agent-message from=")/;
const slashSkill = /<command-name>\/([a-z0-9-]+)<\/command-name>/;
const skillsEngine = fileURLToPath(new URL("../../hooks/skills/skills.mts", import.meta.url));
const rulesEngine = fileURLToPath(new URL("../../hooks/rules/rules.mts", import.meta.url));

export function normalize(source: string): string {
    const input = JSON.parse(source);

    if (typeof input.prompt === "string" && injected.test(input.prompt)) {
        input.synthetic = true;
    }

    const args = input.tool_input ?? {};

    if (input.tool_name === "Monitor" && typeof args.command === "string") {
        input.tool_name = "Bash";
        input.tool_input = { command: args.command };
    } else if (
        input.tool_name === "EnterWorktree" ||
        (input.tool_name === "ExitWorktree" && args.action === "remove") ||
        (input.tool_name === "Agent" && args.isolation === "worktree")
    ) {
        input.tool_input = { command: `claude-${input.tool_name}` };
        input.tool_name = "Bash";
    }

    return JSON.stringify(input);
}

// An engine on one event, its output passed through; its exit status. A check
// that cannot run lets the call through, as the engine's own failures do.
function engine(path: string, event: Record<string, unknown>, timeout: number): number | null {
    const result = spawnSync(process.execPath, ["--experimental-strip-types", path, "claude"], {
        input: JSON.stringify(event),
        encoding: "utf8",
        timeout,
        maxBuffer: 2 * 1024 * 1024,
    });

    if (result.error) {
        console.error(`agent-hooks: ${result.error.message}; nothing checked.`);
    }

    process.stdout.write(result.stdout ?? "");
    process.stderr.write(result.stderr ?? "");
    return result.status;
}

// What runs before the gate; true when the skills engine refused the call.
function refusedBeforeGate(input: HookInput): boolean {
    if (input.hook_event_name === "PreToolUse") {
        return engine(skillsEngine, input, 5_000) === 2;
    }

    const typed =
        input.hook_event_name === "UserPromptSubmit" && typeof input.prompt === "string"
            ? slashSkill.exec(input.prompt)?.[1]
            : undefined;

    if (typed) {
        engine(
            skillsEngine,
            {
                session_id: input.session_id,
                cwd: input.cwd,
                ...(input.agent_id ? { agent_id: input.agent_id } : {}),
                hook_event_name: "PostToolUse",
                tool_name: "Skill",
                tool_input: { skill: typed },
                tool_response: {},
            },
            5_000,
        );
    }

    return false;
}

if (import.meta.main) {
    // Claude Code's memory, kept per project. Its settings and plugins can switch
    // the hooks off, so they stay gated. The gate's locked re-run inherits it.
    process.env.AGENT_GATE_EXEMPT = ".claude/projects";
    const source = readFileSync(0, "utf8");

    if (process.argv[2] === "rules") {
        // Below the hook's own 30 s, so a stuck engine is reported here.
        process.exitCode = engine(rulesEngine, JSON.parse(normalize(source)), 25_000) ?? 0;
    } else {
        let input: HookInput | null = null;

        try {
            input = JSON.parse(normalize(source));
        } catch {
            // A broken event is the gate's to report, and it blocks on it.
        }

        // The gate's own read of stdin finds it at its end; it takes the event from here.
        process.exitCode = input && refusedBeforeGate(input) ? 2 : run("claude", () => normalize(source));
    }
}
