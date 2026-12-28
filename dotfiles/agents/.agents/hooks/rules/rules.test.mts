/** Exercise rule delivery through the JSON/stdin interface used by the harnesses. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const rules = fileURLToPath(new URL("./rules.mts", import.meta.url));
const shipped = fileURLToPath(new URL("../../rules", import.meta.url));

function scenario(name: string, check: (h: ReturnType<typeof harness>) => void, rulesDir?: string) {
    test(name, () => {
        const h = harness(rulesDir);

        try {
            check(h);
        } finally {
            rmSync(h.root, { recursive: true, force: true });
        }
    });
}

scenario("rules fire once on a successful direct write", (h) => {
    const event = { tool_name: "Write", tool_input: { file_path: join(h.root, "src/lib.rs") } };
    assert.equal(h.hook("PostToolUse", { ...event, tool_response: { exit_code: 1 } }).stdout, "");
    const output = h.hook("PostToolUse", event).stdout;
    assert.match(output, /pub\(crate\)/);
    assert.doesNotMatch(output, /when:/);
    assert.equal(h.hook("PostToolUse", event).stdout, "");
});

scenario("rules read a when value wrapped onto indented lines", (h) => {
    const event = { tool_name: "Write", tool_input: { file_path: join(h.root, "src/main.zig") } };
    assert.match(h.hook("PostToolUse", event).stdout, /Globs continue on indented lines/);
});

scenario("rules fire once when a matching file is read", (h) => {
    const event = { tool_name: "Read", tool_input: { file_path: join(h.root, "flake.nix") } };
    const output = h.hook("PostToolUse", event).stdout;
    assert.match(output, /bounded memory/);
    assert.doesNotMatch(output, /commands:/);
    assert.equal(h.hook("PostToolUse", event).stdout, "");
});

scenario("rules fire when a shell command reads a matching file", (h) => {
    const command = (text: string) => ({ tool_name: "Bash", tool_input: { command: text } });
    assert.equal(h.hook("PostToolUse", command("grep -n bounded flake.nix")).stdout, "");
    assert.equal(h.hook("PostToolUseFailure", command("cat flake.nix")).stdout, "");
    assert.match(h.hook("PostToolUse", command("cat flake.nix")).stdout, /bounded memory/);
    assert.match(h.hook("PostToolUse", command("cd src && sed -n '1,20p' lib.rs")).stdout, /pub\(crate\)/);
});

scenario("rules fire once when a command runs a listed program", (h) => {
    const command = (text: string) => ({ tool_name: "Bash", tool_input: { command: text } });
    assert.equal(h.hook("PostToolUse", command("echo nixos /nix/store/x")).stdout, "");
    const nix = command("cd /tmp && /run/current-system/sw/bin/nix build");
    assert.match(h.hook("PostToolUse", nix).stdout, /bounded memory/);
    assert.equal(h.hook("PostToolUse", command("nixos-rebuild build")).stdout, "");
});

scenario("rules fire for every way a command can run a listed program", (h) => {
    const commands = [
        "cd /tmp && /run/current-system/sw/bin/nix build",
        "echo $(nix eval .#x)",
        "true;nix build",
        "echo start\nnix build",
        "sh -c 'nix build'",
        'ssh host "nixos-rebuild switch"',
    ];

    // A session apiece: a rule fires once per session, which would hide a miss.
    for (const [index, command] of commands.entries()) {
        const event = { session_id: `command-${index}`, tool_name: "Bash", tool_input: { command } };
        assert.match(h.hook("PostToolUse", event).stdout, /bounded memory/, command);
    }
});

scenario("a failing command loads rules, a failed read does not", (h) => {
    const read = { tool_name: "Read", tool_input: { file_path: join(h.root, "flake.nix") } };
    assert.equal(h.hook("PostToolUseFailure", read).stdout, "");
    assert.equal(h.hook("PostToolUse", { ...read, tool_response: { is_error: true } }).stdout, "");
    const command = { tool_name: "Bash", tool_input: { command: "nix build" } };
    assert.match(h.hook("PostToolUseFailure", command).stdout, /bounded memory/);
    const failed = { ...command, session_id: "exit-code", tool_response: { exit_code: 1 } };
    assert.match(h.hook("PostToolUse", failed).stdout, /bounded memory/);
});

scenario("each sub-agent is shown a rule once, apart from the lead", (h) => {
    const read = { tool_name: "Read", tool_input: { file_path: join(h.root, "flake.nix") } };
    assert.match(h.hook("PostToolUse", read).stdout, /bounded memory/);
    assert.match(h.hook("PostToolUse", { ...read, agent_id: "worker" }).stdout, /bounded memory/);
    assert.equal(h.hook("PostToolUse", { ...read, agent_id: "worker" }).stdout, "");
    assert.equal(h.hook("PostToolUse", read).stdout, "");
});

scenario("compaction and a new session show the rules again, resuming does not", (h) => {
    const read = { tool_name: "Read", tool_input: { file_path: join(h.root, "flake.nix") } };
    assert.match(h.hook("PostToolUse", read).stdout, /bounded memory/);
    h.hook("SessionStart", { source: "resume" });
    assert.equal(h.hook("PostToolUse", read).stdout, "");
    h.hook("SessionStart", { source: "compact" });
    assert.match(h.hook("PostToolUse", read).stdout, /bounded memory/);
    h.hook("SessionStart", { source: "clear" });
    assert.match(h.hook("PostToolUse", read).stdout, /bounded memory/);
});

scenario("a broken event shows no rules and never blocks", (h) => {
    const output = h.hook("PostToolUse", { tool_name: "Bash", tool_input: {} }, /agent-rules: missing shell command/);
    assert.equal(output.stdout, "");
});

scenario("a sub-agent's session start shows only that agent its rules again", (h) => {
    const read = { tool_name: "Read", tool_input: { file_path: join(h.root, "flake.nix") } };
    const worker = { agent_id: "worker" };
    assert.match(h.hook("PostToolUse", read).stdout, /bounded memory/);
    assert.match(h.hook("PostToolUse", { ...read, ...worker }).stdout, /bounded memory/);
    h.hook("SessionStart", { source: "startup", ...worker });
    assert.equal(h.hook("PostToolUse", read).stdout, "");
    assert.match(h.hook("PostToolUse", { ...read, ...worker }).stdout, /bounded memory/);
});

scenario("a state that cannot be parsed starts fresh and is rewritten", (h) => {
    const directory = join(h.root, "state/agent-rules/test");
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, `${createHash("sha256").update("session").digest("hex")}.json`), '{"shown":');
    const read = { tool_name: "Read", tool_input: { file_path: join(h.root, "flake.nix") } };
    assert.match(h.hook("PostToolUse", read).stdout, /bounded memory/);
    assert.equal(h.hook("PostToolUse", read).stdout, "");
});

scenario("only a frontmatter that opens on line 1 configures a rule, with LF or CRLF", (h) => {
    const write = (path: string) => ({ tool_name: "Write", tool_input: { file_path: join(h.root, path) } });
    assert.equal(h.hook("PostToolUse", write("notes.txt")).stdout, "");
    assert.equal(h.hook("PostToolUse", write("app.cfg")).stdout, "");
    const output = h.hook("PostToolUse", write("app.ini")).stdout;
    assert.match(output, /CRLF frontmatter counts/);
    assert.doesNotMatch(output, /when:/);
});

scenario("rules fire for a quoted, escaped or enclosed program name", (h) => {
    const commands = ['"cargo" build', "\\cargo build", "(cd x && cargo build)", "bash -c 'cargo'"];

    // A session apiece: a rule fires once per session, which would hide a miss.
    for (const [index, command] of commands.entries()) {
        const event = { session_id: `command-${index}`, tool_name: "Bash", tool_input: { command } };
        assert.match(h.hook("PostToolUse", event).stdout, /pub\(crate\)/, command);
    }

    assert.equal(h.hook("PostToolUse", { tool_name: "Bash", tool_input: { command: "echo cargoes" } }).stdout, "");
});

scenario("rules fire when head or tail reads a matching file", (h) => {
    for (const [index, command] of ["head -n 5 flake.nix", "tail flake.nix"].entries()) {
        const event = { session_id: `read-${index}`, tool_name: "Bash", tool_input: { command } };
        assert.match(h.hook("PostToolUse", event).stdout, /bounded memory/, command);
    }
});

scenario("every file tool and a patch fire the rules for the paths they write", (h) => {
    const patch = "*** Begin Patch\n*** Add File: d.nix\n+{ }\n*** End Patch";
    const writes: [Record<string, unknown>, RegExp][] = [
        [{ tool_name: "Edit", tool_input: { file_path: join(h.root, "a.nix") } }, /bounded memory/],
        [{ tool_name: "MultiEdit", tool_input: { file_path: join(h.root, "b.nix") } }, /bounded memory/],
        [{ tool_name: "NotebookEdit", tool_input: { notebook_path: join(h.root, "c.ipynb") } }, /Globs continue/],
        [{ tool_name: "apply_patch", tool_input: { command: patch } }, /bounded memory/],
    ];

    for (const [index, [event, rule]] of writes.entries()) {
        assert.match(h.hook("PostToolUse", { ...event, session_id: `write-${index}` }).stdout, rule, event.tool_name);
    }
});

scenario("rules fire for paths in dot directories and paths with spaces", (h) => {
    const write = (path: string) => ({ tool_name: "Write", tool_input: { file_path: join(h.root, path) } });
    assert.match(h.hook("PostToolUse", { ...write(".cargo/config.toml"), session_id: "dot" }).stdout, /pub\(crate\)/);
    assert.match(
        h.hook("PostToolUse", { ...write("my crate/src/lib.rs"), session_id: "space" }).stdout,
        /pub\(crate\)/,
    );
    const cat = { tool_name: "Bash", tool_input: { command: 'cat "my flake/flake.nix"' } };
    assert.match(h.hook("PostToolUse", { ...cat, session_id: "shell" }).stdout, /bounded memory/);
});

scenario("one path shows every rule it matches", (h) => {
    const output = h.hook("PostToolUse", { tool_name: "Write", tool_input: { file_path: join(h.root, "lib.rs") } });
    assert.match(output.stdout, /pub\(crate\)/);
    assert.match(output.stdout, /Globs continue/);
});

scenario(
    "the shipped rules fire for their paths and programs",
    (h) => {
        const write = (path: string) => ({ tool_name: "Write", tool_input: { file_path: join(h.root, path) } });
        const cases: [Record<string, unknown>, RegExp[]][] = [
            [write("x.mts"), [/^# TypeScript$/m, /^# Code$/m]],
            [write("flake.nix"), [/^# Nix$/m]],
            [write("Taskfile.yml"), [/^# Taskfile$/m]],
            [write("renovate.json"), [/^# Renovate$/m]],
            [write("README.md"), [/^# Markdown$/m]],
            [write(".cargo/config.toml"), [/^# Rust$/m]],
            [{ tool_name: "Bash", tool_input: { command: "cargo build" } }, [/^# Rust$/m]],
            [{ tool_name: "Bash", tool_input: { command: "nix build" } }, [/^# Nix$/m]],
            [write("x.mjs"), [/^# TypeScript$/m, /^# Code$/m]],
            [write("main.py"), [/^# Python$/m, /^# Code$/m]],
            [write("main.go"), [/^# Go$/m]],
            [write("main.c"), [/^# C\+\+$/m, /^# Code$/m]],
            [write("run.sh"), [/^# Bash$/m, /^# Code$/m]],
            [write("init.lua"), [/^# Lua$/m, /^# Code$/m]],
            [write("build.zig"), [/^# Zig$/m, /^# Code$/m]],
            [write("paper.typ"), [/^# Typst$/m]],
            [write("Spec.tla"), [/^# TLA\+$/m]],
            [write("CMakeLists.txt"), [/^# CMake$/m]],
            [write("App.vue"), [/^# Vue$/m]],
            [write("ci.yaml"), [/^# YAML$/m]],
            [write("data.json"), [/^# JSON$/m]],
            [write("config.toml"), [/^# TOML$/m]],
            [{ tool_name: "Bash", tool_input: { command: "golangci-lint run" } }, [/^# Go$/m]],
        ];

        for (const [index, [event, headings]] of cases.entries()) {
            const output = h.hook("PostToolUse", { ...event, session_id: `shipped-${index}` }).stdout;
            const context = output ? String(JSON.parse(output).hookSpecificOutput.additionalContext) : "";

            for (const heading of headings) {
                assert.match(context, heading, JSON.stringify(event.tool_input));
            }
        }
    },
    shipped,
);

function harness(rulesDir?: string) {
    const root = mkdtempSync("/var/tmp/agent-rules-test-");
    // Fixture rules, so the scenarios do not depend on what is installed.
    mkdirSync(join(root, "rules"));
    writeFileSync(
        join(root, "rules/rust.md"),
        '---\nwhen: "*.rs */.cargo/config.toml"\ncommands: "cargo"\n---\n\n# Rust\n\n- `pub(crate)` shares code; it does not expose a boundary.\n',
    );
    // Wrapped the way prettier wraps a value longer than its print width.
    writeFileSync(
        join(root, "rules/code.md"),
        '---\nwhen:\n    "*.c *.h *.rs\n    *.zig *.ipynb"\n---\n\n# Code\n\n- Globs continue on indented lines.\n',
    );
    writeFileSync(
        join(root, "rules/nix.md"),
        '---\nwhen: "*.nix"\ncommands: "nix nixos-rebuild"\n---\n\n# Nix\n\n- Evaluate with bounded memory.\n',
    );
    // A key in a file without frontmatter is prose, up to any later `---` too.
    writeFileSync(join(root, "rules/notes.md"), '# Notes\n\nwhen: "*.txt"\n\n---\n');
    // A frontmatter that never closes is none.
    writeFileSync(join(root, "rules/unclosed.md"), '---\nwhen: "*.cfg"\n\n# Unclosed\n');
    writeFileSync(
        join(root, "rules/ini.md"),
        '---\r\nwhen: "*.ini"\r\n---\r\n\r\n# Ini\r\n\r\n- CRLF frontmatter counts.\r\n',
    );

    // Rules never block, so every call exits 0; stderr shows what went wrong,
    // and only the scenario that expects an error may see one.
    function hook(event: string, fields: Record<string, unknown> = {}, error?: RegExp) {
        const result = spawnSync(process.execPath, ["--experimental-strip-types", rules, "test"], {
            input: JSON.stringify({ session_id: "session", cwd: root, hook_event_name: event, ...fields }),
            cwd: root,
            encoding: "utf8",
            timeout: 15_000,
            env: {
                ...process.env,
                XDG_STATE_HOME: join(root, "state"),
                AGENT_RULES_DIR: rulesDir ?? join(root, "rules"),
            },
        });
        assert.equal(result.status, 0, `${event}: ${result.error ?? ""}\n${result.stderr}`);

        if (error) {
            assert.match(result.stderr, error);
        } else {
            assert.equal(result.stderr, "", event);
        }

        if (result.stdout) JSON.parse(result.stdout);
        return result;
    }

    return { root, hook };
}
