/**
 * The bridge marks Claude Code's injected prompts synthetic, maps the tools that
 * act without a neutral name, runs the skills check before the gate, and passes
 * the mapped event to the rules engine.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { normalize } from "./bridge.mts";

const bridge = fileURLToPath(new URL("./bridge.mts", import.meta.url));
const synthetic = (prompt: string) => JSON.parse(normalize(JSON.stringify({ prompt }))).synthetic;
const tool = (name: string, args: Record<string, unknown>) => {
    const { tool_name, tool_input } = JSON.parse(normalize(JSON.stringify({ tool_name: name, tool_input: args })));
    return { tool_name, tool_input };
};

test("injected notifications and sub-agent hand-backs are synthetic", () => {
    for (const prompt of [
        "<task-notification>done</task-notification>",
        "<command-name>/clear</command-name>",
        "<local-command-caveat>Caveat</local-command-caveat>",
        "<local-command-stdout>ok</local-command-stdout>",
        '<agent-message from="worker">\n[Subagent hand-back] Worker done.\n</agent-message>',
        '<agent-message from="worker">\nok\n</agent-message>',
    ]) {
        assert.equal(synthetic(prompt), true, prompt);
    }
});

test("human prompts stay as they are, tags inside them included", () => {
    for (const prompt of ["ok", "explain <task-notification>", ' <agent-message from="worker">', "<agent-message>"]) {
        assert.equal(synthetic(prompt), undefined, prompt);
    }

    assert.equal(normalize(JSON.stringify({ hook_event_name: "Stop" })), JSON.stringify({ hook_event_name: "Stop" }));
});

test("Monitor reaches the gate as the Bash command it runs", () => {
    assert.deepEqual(tool("Monitor", { command: "make watch", description: "Watch the build" }), {
        tool_name: "Bash",
        tool_input: { command: "make watch" },
    });
});

test("creating or removing a worktree reaches the gate as a pseudo-command", () => {
    for (const [name, args] of [
        ["EnterWorktree", { name: "feature" }],
        ["ExitWorktree", { action: "remove" }],
        ["Agent", { prompt: "Work", isolation: "worktree" }],
    ] as const) {
        assert.deepEqual(tool(name, args), { tool_name: "Bash", tool_input: { command: `claude-${name}` } }, name);
    }
});

test("other tools and the same tools without those effects stay as they are", () => {
    for (const [name, args] of [
        ["Monitor", { description: "No command" }],
        ["ExitWorktree", { action: "keep" }],
        ["Agent", { prompt: "Work" }],
        ["Read", { file_path: "x.ts" }],
    ] as const) {
        assert.deepEqual(tool(name, args), { tool_name: name, tool_input: args }, name);
    }
});

scenario("a mutating Monitor command or worktree agent needs approval", (h) => {
    const pre = (name: string, args: Record<string, unknown>) =>
        h.hook({ hook_event_name: "PreToolUse", tool_name: name, tool_input: args, tool_use_id: "call-1" });
    const monitor = pre("Monitor", { command: "touch built" });
    assert.equal(monitor.status, 2);
    assert.match(monitor.stderr, /not authorized/);
    assert.equal(pre("Monitor", { command: "git status --short" }).status, 0);
    assert.equal(pre("Agent", { prompt: "Work", isolation: "worktree" }).status, 2);
    assert.equal(pre("Agent", { prompt: "Work" }).status, 0);
});

scenario("a refused skill script never reaches the gate", (h) => {
    const refused = h.hook(h.skillScript);
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, /load the store-data skill first/);
    assert.doesNotMatch(refused.stderr, /not authorized/);
    // The gate keeps state for every mutating call it sees; it saw none.
    assert.equal(existsSync(join(h.root, "state/agent-hooks")), false);
});

scenario("a skill the user typed as /<name> counts as loaded", (h) => {
    assert.match(h.hook(h.skillScript).stderr, /load the store-data skill first/);
    const prompt = "<command-name>/store-data</command-name>\n<command-message>store-data</command-message>";
    assert.equal(h.hook({ hook_event_name: "UserPromptSubmit", prompt }).status, 0);
    // Past the skills check, the gate wants approval for the mutating command.
    const output = h.hook(h.skillScript);
    assert.equal(output.status, 2);
    assert.doesNotMatch(output.stderr, /load the store-data skill first/);
    assert.match(output.stderr, /not authorized/);
});

scenario("a Monitor command shows the rules its programs need", (h) => {
    const event = {
        hook_event_name: "PostToolUse",
        tool_name: "Monitor",
        tool_input: { command: "make watch", description: "Watch the build" },
        tool_use_id: "call-3",
        tool_response: {},
    };
    const result = h.hook(event, ["rules"]);
    assert.equal(result.status, 0);
    assert.match(JSON.parse(result.stdout).hookSpecificOutput.additionalContext, /Monitor runs load rules/);
});

scenario("Claude Code's memory is free without a plan, its settings are not", (h) => {
    const write = (path: string) =>
        h.hook({
            hook_event_name: "PreToolUse",
            tool_name: "Write",
            tool_input: { file_path: path },
            tool_use_id: "w",
        });
    assert.equal(write(join(homedir(), ".claude/projects/probe/memory/MEMORY.md")).status, 0);
    const settings = write(join(homedir(), ".claude/settings.json"));
    assert.equal(settings.status, 2);
    assert.match(settings.stderr, /not authorized/);
});

function scenario(name: string, check: (h: ReturnType<typeof harness>) => void) {
    test(name, () => {
        const h = harness();

        try {
            check(h);
        } finally {
            rmSync(h.root, { recursive: true, force: true });
        }
    });
}

function harness() {
    const root = mkdtempSync("/var/tmp/claude-bridge-test-");
    const command = "node --experimental-strip-types ~/.agents/skills/store-data/scripts/tinystore.mts drop data";
    // A fixture rule, so the rules scenario does not depend on what is installed.
    mkdirSync(join(root, "rules"));
    writeFileSync(join(root, "rules/make.md"), '---\ncommands: "make"\n---\n\n# Make\n\n- Monitor runs load rules.\n');

    // The bridge as Claude Code runs it, with its state below root.
    function hook(fields: Record<string, unknown>, mode: string[] = []) {
        const result = spawnSync(process.execPath, ["--experimental-strip-types", bridge, ...mode], {
            input: JSON.stringify({ session_id: "session", cwd: root, ...fields }),
            cwd: root,
            encoding: "utf8",
            timeout: 60_000,
            env: { ...process.env, XDG_STATE_HOME: join(root, "state"), AGENT_RULES_DIR: join(root, "rules") },
        });
        assert.equal(result.error, undefined);
        return result;
    }

    return {
        root,
        hook,
        skillScript: {
            hook_event_name: "PreToolUse",
            tool_name: "Bash",
            tool_input: { command },
            tool_use_id: "call-2",
        },
    };
}
