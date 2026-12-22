/** Drive the Vibe bridge with the native hook payloads pinned 3.2.2 sends. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const bridge = fileURLToPath(new URL("./bridge.mts", import.meta.url));

const plan = `# New module

## Problem

The project needs a new module that produces the result.

## Changes

- \`new.ts\` — add the module and export the function that produces the result

## Verify

Run the bridge tests and check that every scenario passes.
`;

const skillCommand = "node --experimental-strip-types ~/.agents/skills/read-ci/scripts/gitlab.mts pipelines a/b";

function scenario(name: string, check: (h: ReturnType<typeof harness>) => void) {
    test(`Vibe bridge: ${name}`, () => {
        const h = harness();

        try {
            check(h);
        } finally {
            rmSync(h.root, { recursive: true, force: true });
        }
    });
}

scenario("a read-only command and a read-only native tool pass", (h) => {
    assert.equal(h.tool("pre_tool", "file_system.bash", { command: "git status --short" }).stdout, "");
    assert.equal(h.tool("pre_tool", "self.wait", {}).stdout, "");
    assert.equal(h.tool("pre_tool", "process.start", { command: "git status --short" }).stdout, "");
    // Captured live: the question UI and the session task list need no consent.
    assert.equal(
        h.tool("pre_tool", "ui.ask_user_question", { questions: [{ question: "Pick", options: [{ label: "a" }] }] })
            .stdout,
        "",
    );
    assert.equal(h.tool("pre_tool", "vibe.todo", { action: "write", todos: [] }).stdout, "");
    // A background command that mutates needs consent like a foreground one.
    assert.equal(h.tool("pre_tool", "process.start", { command: "make build" }).output?.decision, "deny");
    // Not every harness tool is read-only: enabling a connector stays gated.
    assert.equal(h.tool("pre_tool", "ui.ask_enable_connector", {}).output?.decision, "deny");
});

scenario("a write without approval is denied with the gate's reason", (h) => {
    const output = h.tool("pre_tool", "file_system.write_file", { file_path: join(h.root, "new.ts"), content: "x" });
    assert.equal(output.output?.decision, "deny");
    assert.match(String(output.output?.reason), /not authorized/);
});

scenario("Vibe's own config needs a plan, as another client's directory does", (h) => {
    const own = { file_path: join(homedir(), ".vibe/probe"), content: "x" };
    assert.equal(h.tool("pre_tool", "file_system.write_file", own).output?.decision, "deny");
    const other = { file_path: join(homedir(), ".codex/probe"), content: "x" };
    assert.equal(h.tool("pre_tool", "file_system.write_file", other).output?.decision, "deny");
});

scenario("a shown plan and a new ok let the write through", (h) => {
    h.prompt("show me the plan");
    assert.equal(h.agent("turn-1", plan).stdout, "");
    h.prompt("ok", { turn_id: "turn-2" });
    assert.equal(
        h.tool("pre_tool", "file_system.write_file", { file_path: join(h.root, "new.ts"), content: "x" }).stdout,
        "",
    );
});

scenario("a sub-agent prompt and an injected context are not human consent", (h) => {
    h.prompt("show me the plan");
    h.agent("turn-1", plan);
    // A sub-agent's task, even an exact ok, is the model's own message.
    h.prompt("ok", { turn_id: "turn-2", session_id: "sub", parent_session_id: "session" });
    h.hook("pre_agent", { input_kind: "context", prompt: "", context: "injected", turn_id: "turn-3" });
    const output = h.tool("pre_tool", "file_system.write_file", { file_path: join(h.root, "new.ts"), content: "x" });
    assert.equal(output.output?.decision, "deny");
    assert.match(String(output.output?.reason), /not authorized/);
});

scenario("a sub-agent tool call shares the root consent with per-agent skill state", (h) => {
    h.prompt("show me the plan");
    h.agent("turn-1", plan);
    h.prompt("ok", { turn_id: "turn-2" });
    const sub = { session_id: "sub", parent_session_id: "session" };
    // The sub-agent writes on the lead's approval…
    assert.equal(
        h.tool("pre_tool", "file_system.write_file", { file_path: join(h.root, "new.ts"), content: "x" }, sub).stdout,
        "",
    );
    // …but loads skills for itself: the lead's load does not cover it.
    assert.equal(h.tool("pre_tool", "file_system.bash", { command: skillCommand }, sub).output?.decision, "deny");
    h.postTool("skill.read", { name: "read-ci" });
    assert.equal(h.tool("pre_tool", "file_system.bash", { command: skillCommand }).stdout, "");
    assert.equal(h.tool("pre_tool", "file_system.bash", { command: skillCommand }, sub).output?.decision, "deny");
    h.postTool("skill.read", { name: "read-ci" }, sub);
    assert.equal(h.tool("pre_tool", "file_system.bash", { command: skillCommand }, sub).stdout, "");
});

scenario("a sub-agent's session start and end keep the lead's approval", (h) => {
    h.prompt("show me the plan");
    assert.equal(h.agent("turn-1", plan).stdout, "");
    h.prompt("ok", { turn_id: "turn-2" });
    const sub = { session_id: "sub", parent_session_id: "session" };
    assert.equal(h.hook("session_start", { source: "startup", ...sub }).stdout, "");
    assert.equal(h.end(sub).stdout, "");
    assert.equal(
        h.tool("pre_tool", "file_system.write_file", { file_path: join(h.root, "new.ts"), content: "x" }).stdout,
        "",
    );
    // The lead's life marker still records its prompt, not an end.
    const key = createHash("sha256").update("session").digest("hex");
    const life = JSON.parse(readFileSync(join(h.root, `state/agent-bridge/vibe/${key}.life.json`), "utf8"));
    assert.equal(life.state, "prompt");
});

scenario("a skill script is refused until skill.read loaded it", (h) => {
    const output = h.tool("pre_tool", "file_system.bash", { command: skillCommand });
    assert.equal(output.output?.decision, "deny");
    assert.match(String(output.output?.reason), /load the read-ci skill first/);
    h.postTool("skill.read", { name: "read-ci" });
    assert.equal(h.tool("pre_tool", "file_system.bash", { command: skillCommand }).stdout, "");
    // A failed skill call put nothing in context and does not count.
    h.hook("session_start", { source: "clear" });
    h.tool("post_tool", "skill.read", { name: "read-ci" }, { tool_status: "failure" });
    assert.equal(h.tool("pre_tool", "file_system.bash", { command: skillCommand }).output?.decision, "deny");
});

scenario("a rule's context is appended to the tool result", (h) => {
    const output = h.postTool("file_system.read_file", { file_path: join(h.root, "flake.nix") });
    assert.match(String(output.output?.hook_specific_output?.additional_context), /Native payloads load rules/);
    // A failed read shows no rules, and a broken payload passes through.
    assert.equal(
        h.tool(
            "post_tool",
            "file_system.read_file",
            { file_path: join(h.root, "other.nix") },
            { tool_status: "failure" },
        ).stdout,
        "",
    );
    assert.equal(h.hook("post_tool", {}).stdout, "");
});

scenario("an unknown tool is denied without approval", (h) => {
    for (const name of ["process.write", "process.stop", "file_system.search_replace", "mcp_linear.create_issue"]) {
        const output = h.tool("pre_tool", name, { file_path: join(h.root, "new.ts") });
        assert.equal(output.output?.decision, "deny", name);
        assert.match(String(output.output?.reason), /not authorized/, name);
    }
});

scenario("a post_agent correction retries the turn once, scoped to that turn", (h) => {
    h.prompt("draft it");
    assert.equal(
        h.tool("pre_tool", "file_system.write_file", { file_path: join(h.root, "PLAN.md"), content: plan }).stdout,
        "",
    );
    const first = h.agent("turn-1", "Plan written.");
    assert.equal(first.output?.decision, "deny");
    assert.match(String(first.output?.reason), /agent-hooks correction/);
    // Another turn's end does not inherit the retry marker and is held again.
    assert.equal(h.agent("turn-2", "Plan written.").output?.decision, "deny");
    // The retry of the turn the marker names passes stop_hook_active and is not held again.
    assert.equal(h.agent("turn-2", "Still not showing the plan.").stdout, "");
});

scenario("a broken tool payload is denied", (h) => {
    const output = h.hook("pre_tool", {});
    assert.equal(output.output?.decision, "deny");
    assert.match(String(output.output?.reason), /missing tool name; operation blocked/);
    // A bash call without a command cannot be verified and is denied.
    assert.equal(h.tool("pre_tool", "file_system.bash", {}).output?.decision, "deny");
});

scenario("an auto-resumed session revokes approval but keeps the plan", (h) => {
    h.prompt("show me the plan");
    assert.equal(h.agent("turn-1", plan).stdout, "");
    h.prompt("ok", { turn_id: "turn-2" });
    const write = () =>
        h.tool("pre_tool", "file_system.write_file", { file_path: join(h.root, "new.ts"), content: "x" });
    assert.equal(write().stdout, "");
    // vibe -c closes the old life (session_end) and reopens the same session id
    // with session_start source resume.
    assert.equal(h.end().stdout, "");
    assert.equal(h.hook("session_start", { source: "resume" }).stdout, "");
    const denied = write();
    assert.equal(denied.output?.decision, "deny");
    assert.match(String(denied.output?.reason), /not authorized/);
    // A new exact ok re-approves the unchanged plan.
    h.prompt("ok", { turn_id: "turn-3" });
    assert.equal(write().stdout, "");
    // A fork revokes approval like a resume, and a clear starts the gate empty.
    assert.equal(h.hook("session_start", { source: "fork" }).stdout, "");
    assert.equal(write().output?.decision, "deny");
    h.prompt("ok", { turn_id: "turn-4" });
    assert.equal(write().stdout, "");
    assert.equal(h.hook("session_start", { source: "clear" }).stdout, "");
    assert.equal(write().output?.decision, "deny");
});

scenario("a consent given after the resume survives a late session_start", (h) => {
    h.prompt("show me the plan");
    assert.equal(h.agent("turn-1", plan).stdout, "");
    h.prompt("ok", { turn_id: "turn-2" });
    assert.equal(h.end().stdout, "");
    // The race captured live in headless -p mode: the first pre_agent of the new
    // life is processed before its session_start arrives.
    h.prompt("ok", { turn_id: "turn-3" });
    assert.equal(h.hook("session_start", { source: "resume" }).stdout, "");
    // The late resume must not revoke the ok that already landed.
    assert.equal(
        h.tool("pre_tool", "file_system.write_file", { file_path: join(h.root, "new.ts"), content: "x" }).stdout,
        "",
    );
});

scenario("a raced prompt that is not an ok still leaves mutations denied", (h) => {
    h.prompt("show me the plan");
    assert.equal(h.agent("turn-1", plan).stdout, "");
    h.prompt("ok", { turn_id: "turn-2" });
    assert.equal(h.end().stdout, "");
    h.prompt("keep working", { turn_id: "turn-3" });
    assert.equal(h.hook("session_start", { source: "resume" }).stdout, "");
    // Skipping the late resume never preserves the previous life's ok: the
    // raced prompt itself replaced the consent.
    const output = h.tool("pre_tool", "file_system.write_file", { file_path: join(h.root, "new.ts"), content: "x" });
    assert.equal(output.output?.decision, "deny");
    assert.match(String(output.output?.reason), /not authorized/);
});

scenario("a prompt marker outside the race window never skips a revocation", (h) => {
    h.prompt("show me the plan");
    assert.equal(h.agent("turn-1", plan).stdout, "");
    h.prompt("ok", { turn_id: "turn-2" });
    // A crash left no session_end, and the resume comes long after the last
    // prompt: the stale marker must not skip the revocation.
    h.life("prompt", Date.now() - 60_000);
    assert.equal(h.hook("session_start", { source: "resume" }).stdout, "");
    const output = h.tool("pre_tool", "file_system.write_file", { file_path: join(h.root, "new.ts"), content: "x" });
    assert.equal(output.output?.decision, "deny");
    assert.match(String(output.output?.reason), /not authorized/);
});

scenario("repeated prompts in one race keep its consent", (h) => {
    h.prompt("show me the plan");
    assert.equal(h.agent("turn-1", plan).stdout, "");
    h.prompt("ok", { turn_id: "turn-2" });
    assert.equal(h.end().stdout, "");
    h.prompt("ok", { turn_id: "turn-3" });
    h.prompt("ok", { turn_id: "turn-4" });
    assert.equal(h.hook("session_start", { source: "resume" }).stdout, "");
    assert.equal(
        h.tool("pre_tool", "file_system.write_file", { file_path: join(h.root, "new.ts"), content: "x" }).stdout,
        "",
    );
});

scenario("a recent crash without session_end revokes approval", (h) => {
    h.prompt("show me the plan");
    assert.equal(h.agent("turn-1", plan).stdout, "");
    h.prompt("ok", { turn_id: "turn-2" });
    const write = () =>
        h.tool("pre_tool", "file_system.write_file", { file_path: join(h.root, "new.ts"), content: "x" });
    assert.equal(write().stdout, "");
    // No session_end: the resume follows a crash in the same life.
    assert.equal(h.hook("session_start", { source: "resume" }).stdout, "");
    const output = write();
    assert.equal(output.output?.decision, "deny");
    assert.match(String(output.output?.reason), /not authorized/);
});

scenario("a failed session_start revokes old consent until a fresh ok", (h) => {
    h.prompt("show me the plan");
    assert.equal(h.agent("turn-1", plan).stdout, "");
    h.prompt("ok", { turn_id: "turn-2" });
    const write = () =>
        h.tool("pre_tool", "file_system.write_file", { file_path: join(h.root, "new.ts"), content: "x" });
    assert.equal(write().stdout, "");
    const missing = join(h.root, "missing");
    assert.equal(h.hook("session_start", { source: "resume", cwd: missing }).stdout, "");
    const denied = write();
    assert.equal(denied.output?.decision, "deny");
    assert.match(String(denied.output?.reason), /not authorized/);
    assert.equal(
        h.tool("pre_tool", "file_system.write_file", {
            file_path: join(h.root, "PLAN.md"),
            content: plan,
        }).stdout,
        "",
    );
    h.prompt("ok", { turn_id: "turn-3" });
    assert.equal(write().stdout, "");
});

scenario("a failed prompt check revokes old consent until a fresh ok", (h) => {
    h.prompt("show me the plan");
    assert.equal(h.agent("turn-1", plan).stdout, "");
    h.prompt("ok", { turn_id: "turn-2" });
    const write = () =>
        h.tool("pre_tool", "file_system.write_file", { file_path: join(h.root, "new.ts"), content: "x" });
    assert.equal(write().stdout, "");
    const missing = join(h.root, "missing");
    assert.equal(h.hook("pre_agent", { input_kind: "user", prompt: "ok", cwd: missing, turn_id: "turn-3" }).stdout, "");
    const denied = write();
    assert.equal(denied.output?.decision, "deny");
    assert.match(String(denied.output?.reason), /not authorized/);
    assert.equal(
        h.tool("pre_tool", "file_system.write_file", {
            file_path: join(h.root, "PLAN.md"),
            content: plan,
        }).stdout,
        "",
    );
    h.prompt("ok", { turn_id: "turn-4" });
    assert.equal(write().stdout, "");
});

scenario("rules and skills state survives a resume and resets on a clear", (h) => {
    h.postTool("skill.read", { name: "read-ci" });
    assert.equal(h.tool("pre_tool", "file_system.bash", { command: skillCommand }).stdout, "");
    h.hook("session_start", { source: "resume" });
    assert.equal(h.tool("pre_tool", "file_system.bash", { command: skillCommand }).stdout, "");
    h.hook("session_start", { source: "clear" });
    const denied = h.tool("pre_tool", "file_system.bash", { command: skillCommand });
    assert.equal(denied.output?.decision, "deny");
    assert.match(String(denied.output?.reason), /load the read-ci skill first/);
    // Rules are shown once, kept across a resume, and shown again after a clear.
    const first = h.postTool("file_system.read_file", { file_path: join(h.root, "flake.nix") });
    assert.match(String(first.output?.hook_specific_output?.additional_context), /Native payloads load rules/);
    h.hook("session_start", { source: "resume" });
    assert.equal(h.postTool("file_system.read_file", { file_path: join(h.root, "flake.nix") }).stdout, "");
    h.hook("session_start", { source: "clear" });
    const again = h.postTool("file_system.read_file", { file_path: join(h.root, "flake.nix") });
    assert.match(String(again.output?.hook_specific_output?.additional_context), /Native payloads load rules/);
});

function harness() {
    const root = mkdtempSync("/var/tmp/vibe-bridge-test-");
    mkdirSync(join(root, ".git"));
    writeFileSync(join(root, "PLAN.md"), plan);
    // A fixture rule, so the rules scenario does not depend on what is installed.
    mkdirSync(join(root, "rules"));
    writeFileSync(join(root, "rules/nix.md"), '---\nwhen: "*.nix"\n---\n\n# Nix\n\n- Native payloads load rules.\n');

    // The bridge exits 0 and prints one JSON object only when it acts.
    function hook(event: string, fields: Record<string, unknown> = {}) {
        const result = spawnSync(process.execPath, ["--experimental-strip-types", bridge, event], {
            input: JSON.stringify({
                hook_event_name: event,
                session_id: "session",
                parent_session_id: null,
                transcript_path: join(root, "session"),
                cwd: root,
                agent_name: "default",
                turn_id: "turn-1",
                ...fields,
            }),
            cwd: root,
            encoding: "utf8",
            timeout: 60_000,
            env: { ...process.env, XDG_STATE_HOME: join(root, "state"), AGENT_RULES_DIR: join(root, "rules") },
        });
        assert.equal(result.status, 0, `${event}: ${result.error ?? ""}\n${result.stderr}`);
        const stdout = result.stdout.trim();
        return { stdout: result.stdout, output: stdout ? (JSON.parse(stdout) as Record<string, unknown>) : null };
    }

    return {
        root,
        hook,
        prompt: (text: string, fields: Record<string, unknown> = {}) =>
            hook("pre_agent", { input_kind: "user", prompt: text, ...fields }),
        tool: (event: string, name: string, args: Record<string, unknown>, fields: Record<string, unknown> = {}) =>
            hook(event, { tool_name: name, tool_call_id: "call-1", tool_input: args, ...fields }),
        postTool: (name: string, args: Record<string, unknown>, fields: Record<string, unknown> = {}) =>
            hook("post_tool", {
                tool_name: name,
                tool_call_id: "call-1",
                tool_input: args,
                tool_status: "success",
                ...fields,
            }),
        agent: (turnId: string, responseText: string, fields: Record<string, unknown> = {}) =>
            hook("post_agent", { turn_id: turnId, response_text: responseText, ...fields }),
        end: (fields: Record<string, unknown> = {}) => hook("session_end", { reason: "exit", ...fields }),
        // Write the bridge's life marker directly, to model a crash or an old life.
        life: (state: string, at: number) => {
            const dir = join(root, "state/agent-bridge/vibe");
            mkdirSync(dir, { recursive: true });
            const key = createHash("sha256").update("session").digest("hex");
            writeFileSync(join(dir, `${key}.life.json`), JSON.stringify({ state, at }));
        },
    };
}
