/** A conservative convenience allowlist, not a shell interpreter or sandbox. */
import { homedir } from "node:os";
import { basename, isAbsolute, resolve } from "node:path";

/** A word as the shell passes it on; `glob` marks an unquoted *, ? or [ it may expand. */
type Word = { text: string; glob: boolean };

function shellCommands(command: string): Word[][] | null {
    // Expansions can execute code inside an otherwise read-only command.
    // A backslash is not an expansion — it is checked in the scan below, where
    // the quoting context is known, because rejecting it outright turned every
    // regex escape (\., \b, \d) into a write and sent plain greps to consent.
    if (/[$`\0]/.test(command)) return null;
    const commands: Word[][] = [];
    let words: Word[] = [],
        word = "",
        // A quote starts a word even when it adds no text: '' is an empty
        // argument, so the # of ''# starts no comment.
        quoted = false,
        glob = false,
        quote = "";
    const flushWord = () => {
        if (word || quoted) words.push({ text: word, glob });
        word = "";
        quoted = false;
        glob = false;
    };
    const flushCommand = () => {
        flushWord();
        if (words.length) commands.push(words);
        words = [];
    };
    for (let i = 0; i < command.length; i++) {
        const char = command[i];
        if (quote) {
            // Single quotes give a backslash no meaning in POSIX sh, so it is
            // literal text that cannot desync this scan — which is exactly
            // where a regex escape belongs. Inside double quotes it escapes
            // only $ ` " \ and newline. $ and ` are rejected outright above, so
            // consuming the pair keeps this scan in sync with the shell while
            // every other backslash stays literal text. That is where regex
            // escapes (\|, \., \d) live, and rejecting them outright sent every
            // plain grep to consent.
            if (char === "\\" && quote === '"') {
                const next = command[i + 1];
                if (next === '"' || next === "\\") {
                    word += next;
                    i++;
                } else if (next === "\n") {
                    i++;
                } else {
                    word += char;
                }
            } else if (char === quote) quote = "";
            else word += char;
        } else if (char === "\\") {
            return null;
        } else if (char === "'" || char === '"') {
            quote = char;
            quoted = true;
        } else if (char === ">") {
            // Only the redirections that cannot leave a file behind: discarding
            // to /dev/null, and duplicating onto stdout/stderr. >file and >>file
            // are still writes. An unquoted fd digit binds to the redirection,
            // so it must not survive as an argument word; a quoted one is an
            // argument.
            const redirect = /^>>?[ \t]*\/dev\/null(?![^\s;&|])|^>&[12](?![^\s;&|])/.exec(command.slice(i));
            if (!redirect || !/^\d?$/.test(word)) return null;
            if (!quoted) word = "";
            i += redirect[0].length - 1;
        } else if ("<()".includes(char)) {
            return null;
        } else if ("{}".includes(char)) {
            // Brace expansion turns one word into several, so an option can
            // hide in it: git -C {.,-c,x} status.
            return null;
        } else if (char === "#" && !word && !quoted) {
            while (i < command.length && command[i] !== "\n") i++;
            flushCommand();
        } else if (";&|\n".includes(char)) {
            if (char === "&" && command[i + 1] !== "&") return null;
            if ((char === "&" || char === "|") && command[i + 1] === char) i++;
            flushCommand();
        } else if (char === " " || char === "\t") {
            flushWord();
        } else if (/\s/.test(char)) {
            // The shell separates words only at spaces and tabs; a vertical tab,
            // carriage return or Unicode space is part of a word, which this
            // scan would split instead.
            return null;
        } else if (char === "~" && !word && !quoted) {
            // An unquoted ~ that starts a word: ~ and ~/ are the home directory,
            // while ~user, ~+ and ~- name directories this scan cannot know.
            if (!/^~(?:[/ \t\n;&|]|$)/.test(command.slice(i))) return null;
            word = homedir();
        } else {
            if ("*?[".includes(char)) glob = true;
            word += char;
        }
    }
    if (quote) return null;
    flushCommand();
    return commands;
}

/** Skill scripts below the home directory, each with the arguments it runs read-only. */
const readonlyScripts: Record<string, (args: string[]) => boolean> = {
    // The read-ci clients only send GETs, with a read token the forge refuses
    // every write; they print to stdout.
    "/.agents/skills/read-ci/scripts/gitlab.mts": () => true,
    "/.agents/skills/read-ci/scripts/github.mts": () => true,
    "/.agents/skills/read-ci/scripts/ci.mts": () => true,
    // These tinystore commands only GET and print; a third download argument
    // names a file to write.
    "/.agents/skills/store-data/scripts/tinystore.mts": ([command, ...rest]) =>
        ["namespaces", "get", "list", "files"].includes(command) || (command === "download" && rest.length === 2),
    // wait only polls the run's summary and prints it.
    "/.agents/skills/offload-compute/scripts/offload.mts": ([command]) => command === "wait",
};

function readonlyCommand([name, ...args]: string[]): boolean {
    // printf -v assigns a shell variable, PATH included; bash also takes the
    // name attached, as -vPATH.
    if (name === "printf" && args[0]?.startsWith("-v")) {
        return false;
    }

    // Bare executable names only: ./cat is an arbitrary local program.
    // Nothing here writes without a redirection, and the only redirections the
    // scan above admits are /dev/null and fd duplication. Deliberately absent:
    // awk and xargs (execute), env (runs its argument), uniq (takes an
    // output-file positional), tee and dd. find is gated below on its writing
    // primaries (-delete, -exec, -execdir, -ok, -okdir, -fls, -fprint*), which
    // still force consent.
    if (
        [
            "pwd",
            "ls",
            "cat",
            "head",
            "tail",
            "wc",
            "stat",
            "readlink",
            "realpath",
            "grep",
            "jq",
            "true",
            "false",
            "echo",
            "printf",
            "dirname",
            "basename",
            "diff",
            "cmp",
            "which",
            "test",
            "md5sum",
            "sha256sum",
            "du",
            "df",
            "ps",
            "tr",
            "cut",
            "nl",
            "rev",
        ].includes(name)
    )
        return true;
    // sort writes when told to: -o/--output names a destination. -o takes an
    // argument, so inside a short cluster it can only be last (-no out), and
    // the long form abbreviates down to --o. --compress-program, down to
    // --co, runs a program.
    if (name === "sort") return !args.some((arg) => /^--c?o/.test(arg) || /^-[a-zA-Z]*o/.test(arg));
    // file -C compiles the magic files it is given and writes the result
    // (magic.mgc without -m); --compile abbreviates down to --co.
    if (name === "file") return !args.some((arg) => /^--co/.test(arg) || /^-[^-]*C/.test(arg));
    if (name === "rg") return !args.some((arg) => /^(--pre|--hostname-bin)/.test(arg));
    // find is read-only until told otherwise: every action that writes or
    // executes is an explicit primary. Gated on flags, like sort -o above.
    if (name === "find")
        return !args.some((arg) => /^-(delete|exec|execdir|ok|okdir|fls|fprint|fprintf|fprint0)$/.test(arg));
    // journalctl reads until a long option tells it to rotate, vacuum, flush or
    // sync the journal, or to write sealing keys, the catalog or a cursor file.
    // getopt takes any unambiguous prefix of a long option, so a prefix of a
    // writing one counts. --cursor only reads but prefixes --cursor-file; -c
    // spells it without consent. No short option writes.
    if (name === "journalctl") {
        const writes = [
            "rotate",
            "vacuum-files",
            "vacuum-size",
            "vacuum-time",
            "flush",
            "relinquish-var",
            "smart-relinquish-var",
            "sync",
            "synchronize-on-exit",
            "setup-keys",
            "update-catalog",
            "cursor-file",
        ];
        return !args.some((arg) => {
            const option = /^--([^=]+)/.exec(arg)?.[1];
            return option !== undefined && writes.some((write) => write.startsWith(option));
        });
    }
    if (name === "sed") {
        if (args[0] !== "-n" || !/^\d+(?:,[\d$]+)?p$/.test(args[1] ?? "")) return false;
        // sed accepts options after the script and filenames. Before "--",
        // allow only literal paths: glob/brace expansion can introduce options.
        for (const arg of args.slice(2)) {
            if (arg === "--") return true;
            if (arg.startsWith("-") || /[*?[\]{}]/.test(arg)) return false;
        }
        return true;
    }

    // Only the skill scripts above, with the arguments they run read-only. No
    // other node flag may come first (--import, --require load code), and
    // everything after the script is the script's own argument. The scan has
    // already expanded an unquoted ~; a quoted one names a relative path.
    if (name === "node") {
        const script = Object.keys(readonlyScripts).find((path) => args[1] === `${homedir()}${path}`);
        return (
            args[0] === "--experimental-strip-types" && script !== undefined && readonlyScripts[script](args.slice(2))
        );
    }

    // zotero only sends GETs to Zotero's local API and prints.
    if (name === "zotero") return true;
    // Without "-" as its output, pdftotext writes a .txt beside the PDF.
    if (name === "pdftotext") return args.length === 2 && !args[0].startsWith("-") && args[1] === "-";
    // obsidian also creates and edits notes; daily and daily:read create
    // today's note when it is missing.
    if (name === "obsidian") return ["search", "read", "tasks"].includes(args[0]);

    if (name === "command") return ["-v", "-V"].includes(args[0]);
    if (name === "git") {
        while (["-C", "--no-optional-locks", "--no-pager"].includes(args[0])) {
            const count = args[0] === "-C" ? 2 : 1;
            if (args.length < count) return false;
            args = args.slice(count);
        }
        if (args.some((arg) => /^(--output|--ext-diff|--textconv|--config-env)/.test(arg))) return false;
        return (
            ["status", "diff", "log", "show", "ls-files", "ls-tree", "rev-parse", "check-ignore"].includes(args[0]) ||
            (args.length === 2 && args[0] === "branch" && args[1] === "--show-current")
        );
    }
    return false;
}

export function expandHome(path: string): string {
    return path === "~" ? homedir() : path.startsWith("~/") ? homedir() + path.slice(1) : path;
}

// The commands whose guard inspects their arguments. A glob expands to
// whatever names the directory holds, so a file named -delete or --output=x
// becomes an option the guard never saw: their arguments take no unquoted
// glob. The plain readers take any operand, so cat src/*.rs stays free, and
// sed checks its own operands.
const inspected = new Set([
    "printf",
    "sort",
    "rg",
    "find",
    "journalctl",
    "node",
    "pdftotext",
    "obsidian",
    "command",
    "git",
    "file",
]);

// git changes into each -C in turn, relative to the one before. It does so
// physically, so the path keeps its .. for realpath to resolve.
function gitDirectory(args: string[], directory: string): string {
    while (["-C", "--no-optional-locks", "--no-pager"].includes(args[0])) {
        if (args[0] === "-C" && args.length > 1) {
            directory = isAbsolute(args[1]) ? args[1] : `${directory}/${args[1]}`;
        }

        args = args.slice(args[0] === "-C" ? 2 : 1);
    }

    return directory;
}

/**
 * Whether a command only reads, the files it reads, and the directories each
 * git command in it may run in, unresolved: git status, diff, log and show
 * honour the repository's own config, which can name programs to run, so the
 * gate judges where they run.
 */
export function shellEffect(command: string, cwd: string): { readonly: boolean; reads: string[]; git: string[] } {
    const commands = shellCommands(command);
    if (!commands) return { readonly: false, reads: [], git: [] };
    let directory = cwd,
        readonly = true;
    // A cd can fail, and one in a pipeline moves no later command, so a later
    // command may run where any subset of the cds before it leads.
    let directories = [cwd];
    const reads: string[] = [];
    const git: string[] = [];
    for (const simple of commands) {
        const words = simple.map((word) => word.text);
        if (words[0] === "cd" && words.length === 2 && !words[1].startsWith("-") && !simple[1].glob) {
            directory = resolve(directory, words[1]);
            directories = [...new Set([...directories, ...directories.map((path) => resolve(path, words[1]))])];
            // Past a handful of cds, the command needs consent.
            if (directories.length > 64) return { readonly: false, reads: [], git: [] };
            continue;
        }
        const safe = readonlyCommand(words) && !(inspected.has(words[0]) && simple.slice(1).some((word) => word.glob));
        readonly &&= safe;
        if (words[0] === "git") git.push(...directories.map((path) => gitDirectory(words.slice(1), path)));
        if (safe && ["cat", "head", "tail", "sed"].includes(words[0])) {
            for (const arg of words.slice(1)) {
                if (!arg.startsWith("-")) reads.push(resolve(directory, arg));
            }
        }
    }
    return { readonly, reads, git };
}

/**
 * The PLAN.md files a command only removes: one rm, with no option but -f,
 * whose operands are all files named PLAN.md, written out without a glob.
 * Unresolved, like the git directories above.
 */
export function planRemovals(command: string): string[] | null {
    const commands = shellCommands(command);

    if (commands?.length !== 1 || commands[0][0].text !== "rm") {
        return null;
    }

    const operands = commands[0].slice(1).filter((word) => word.text !== "-f");

    if (
        !operands.length ||
        operands.some((word) => word.glob || word.text.startsWith("-") || basename(word.text) !== "PLAN.md")
    ) {
        return null;
    }

    return operands.map((word) => word.text);
}
