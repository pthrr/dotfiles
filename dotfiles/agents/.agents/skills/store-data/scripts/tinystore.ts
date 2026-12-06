/** The command line of the store-data skill: a client for tinystore; see SKILL.md next to it. */
import { createReadStream, createWriteStream, realpathSync, statSync } from "node:fs";
import { request } from "node:http";
import type { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const usage = `usage: tinystore.ts <command> ...
  namespaces                                       every namespace with its last write
  drop <namespace>                                 delete a namespace: its documents, files and SQL schema
  put <namespace> <key> [--json JSON] [--tag T]... store a JSON document (from --json, else stdin)
  get <namespace> <key>                            print a document
  list <namespace> [--tag T] [--query WORDS] [--limit N]
                                                   documents, newest first
  delete <namespace> <key>                         delete a document
  upload <namespace> <path> <file> [--type MIME]   upload a file
  download <namespace> <path> [file]               download a file (to stdout without a file)
  files <namespace> [--prefix P]                   list files
  remove <namespace> <path>                        delete a file
  sql <namespace> [statements]                     run SQL in the namespace's schema (from stdin without statements)
The server is $TINYSTORE_URL, http://tinystore.home.arpa by default.`;

export interface Io {
    stdin: Readable;
    stdout: Writable;
    stderr: Writable;
    env: Record<string, string | undefined>;
}

class UsageError extends Error {}

/** A tinystore answer outside 2xx, with the server's message. */
export class StoreError extends Error {}

interface Answer {
    status: number;
    headers: Record<string, string | string[] | undefined>;
    stream: Readable;
}

async function text(stream: Readable): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    return Buffer.concat(chunks).toString("utf8");
}

/** The tinystore at `base`, one method per route. */
export class Tinystore {
    readonly base: string;

    constructor(base: string) {
        this.base = base.replace(/\/+$/, "");
    }

    private send(
        method: string,
        path: string,
        headers: Record<string, string | number> = {},
        body?: Readable | Buffer,
    ): Promise<Answer> {
        return new Promise((resolve, reject) => {
            const outgoing = request(`${this.base}${path}`, { method, headers }, (response) => {
                resolve({ status: response.statusCode ?? 0, headers: response.headers, stream: response });
            });
            outgoing.on("error", reject);
            if (body === undefined) outgoing.end();
            else if (Buffer.isBuffer(body)) outgoing.end(body);
            else {
                body.on("error", (error) => outgoing.destroy(error));
                body.pipe(outgoing);
            }
        });
    }

    private async check(answer: Answer): Promise<Answer> {
        if (answer.status >= 200 && answer.status < 300) return answer;
        const body = await text(answer.stream);
        let message = body;
        try {
            message = (JSON.parse(body) as { error?: string }).error ?? body;
        } catch {}
        throw new StoreError(`tinystore answered ${answer.status}: ${message}`);
    }

    private async json(method: string, path: string, value?: unknown): Promise<unknown> {
        const body = value === undefined ? undefined : Buffer.from(JSON.stringify(value));
        const headers: Record<string, string | number> = body
            ? { "content-type": "application/json", "content-length": body.length }
            : {};
        const answer = await this.check(await this.send(method, path, headers, body));
        const received = await text(answer.stream);
        return received ? JSON.parse(received) : null;
    }

    private static segments(value: string): string {
        return value.split("/").map(encodeURIComponent).join("/");
    }

    private static namespace(name: string): string {
        return `/v1/namespaces/${encodeURIComponent(name)}`;
    }

    namespaces(): Promise<unknown> {
        return this.json("GET", "/v1/namespaces");
    }

    drop(name: string): Promise<unknown> {
        return this.json("DELETE", Tinystore.namespace(name));
    }

    put(name: string, key: string, data: unknown, tags: string[]): Promise<unknown> {
        return this.json("PUT", `${Tinystore.namespace(name)}/documents/${Tinystore.segments(key)}`, { data, tags });
    }

    get(name: string, key: string): Promise<unknown> {
        return this.json("GET", `${Tinystore.namespace(name)}/documents/${Tinystore.segments(key)}`);
    }

    list(name: string, query: { tag?: string; query?: string; limit?: string }): Promise<unknown> {
        const search = new URLSearchParams();
        if (query.tag) search.set("tag", query.tag);
        if (query.query) search.set("q", query.query);
        if (query.limit) search.set("limit", query.limit);
        const suffix = search.size ? `?${search}` : "";
        return this.json("GET", `${Tinystore.namespace(name)}/documents${suffix}`);
    }

    delete(name: string, key: string): Promise<unknown> {
        return this.json("DELETE", `${Tinystore.namespace(name)}/documents/${Tinystore.segments(key)}`);
    }

    /** Streams `file` up; tinystore needs its length first. */
    async upload(name: string, path: string, file: string, type: string): Promise<unknown> {
        const answer = await this.check(
            await this.send(
                "PUT",
                `${Tinystore.namespace(name)}/files/${Tinystore.segments(path)}`,
                { "content-type": type, "content-length": statSync(file).size },
                createReadStream(file),
            ),
        );
        return JSON.parse(await text(answer.stream));
    }

    /** Streams the file into `target`. */
    async download(name: string, path: string, target: Writable): Promise<void> {
        const answer = await this.check(
            await this.send("GET", `${Tinystore.namespace(name)}/files/${Tinystore.segments(path)}`),
        );
        await pipeline(answer.stream, target);
    }

    files(name: string, prefix?: string): Promise<unknown> {
        const suffix = prefix ? `?${new URLSearchParams({ prefix })}` : "";
        return this.json("GET", `${Tinystore.namespace(name)}/files${suffix}`);
    }

    remove(name: string, path: string): Promise<unknown> {
        return this.json("DELETE", `${Tinystore.namespace(name)}/files/${Tinystore.segments(path)}`);
    }

    sql(name: string, statements: string): Promise<unknown> {
        return this.json("POST", `${Tinystore.namespace(name)}/sql`, { sql: statements });
    }
}

function argumentsOf(values: string[], min: number, max = min): string[] {
    if (values.length < min || values.length > max) throw new UsageError(usage);
    return values;
}

/** Parses the command line, reporting a malformed option as a usage error. */
function parseCommandLine(argv: string[]) {
    try {
        return parseArgs({
            args: argv,
            options: {
                json: { type: "string" },
                tag: { type: "string", multiple: true },
                query: { type: "string" },
                limit: { type: "string" },
                type: { type: "string" },
                prefix: { type: "string" },
            },
            allowPositionals: true,
        });
    } catch (error) {
        throw new UsageError(`${error instanceof Error ? error.message : String(error)}\n${usage}`);
    }
}

/** Runs one command; returns the exit status: 0, 1 for a failed request, 2 for a wrong command line. */
export async function run(argv: string[], io: Io): Promise<number> {
    const print = (value: unknown) => {
        if (value !== null) io.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
    };

    try {
        const { values, positionals } = parseCommandLine(argv);
        const [command, ...rest] = positionals;
        const store = new Tinystore(io.env.TINYSTORE_URL ?? "http://tinystore.home.arpa");

        switch (command) {
            case "namespaces":
                argumentsOf(rest, 0);
                print(await store.namespaces());
                return 0;
            case "drop": {
                const [name] = argumentsOf(rest, 1);
                await store.drop(name);
                return 0;
            }
            case "put": {
                const [name, key] = argumentsOf(rest, 2);
                const source = values.json ?? (await text(io.stdin));
                let data: unknown;
                try {
                    data = JSON.parse(source);
                } catch {
                    throw new UsageError(`the document is not JSON\n${usage}`);
                }
                print(await store.put(name, key, data, values.tag ?? []));
                return 0;
            }
            case "get": {
                const [name, key] = argumentsOf(rest, 2);
                print(await store.get(name, key));
                return 0;
            }
            case "list": {
                const [name] = argumentsOf(rest, 1);
                print(await store.list(name, { tag: values.tag?.[0], query: values.query, limit: values.limit }));
                return 0;
            }
            case "delete": {
                const [name, key] = argumentsOf(rest, 2);
                await store.delete(name, key);
                return 0;
            }
            case "upload": {
                const [name, path, file] = argumentsOf(rest, 3);
                print(await store.upload(name, path, file, values.type ?? "application/octet-stream"));
                return 0;
            }
            case "download": {
                const [name, path, file] = argumentsOf(rest, 2, 3);
                await store.download(name, path, file ? createWriteStream(file) : io.stdout);
                return 0;
            }
            case "files": {
                const [name] = argumentsOf(rest, 1);
                print(await store.files(name, values.prefix));
                return 0;
            }
            case "remove": {
                const [name, path] = argumentsOf(rest, 2);
                await store.remove(name, path);
                return 0;
            }
            case "sql": {
                const [name, statements] = argumentsOf(rest, 1, 2);
                print(await store.sql(name, statements ?? (await text(io.stdin))));
                return 0;
            }
            default:
                throw new UsageError(usage);
        }
    } catch (error) {
        if (error instanceof UsageError) {
            io.stderr.write(`${error.message}\n`);
            return 2;
        }
        io.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        return 1;
    }
}

// Run as a command, not imported by the tests: compared by real path, since
// home-manager links the skill into ~/.agents from the Nix store.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
    process.exitCode = await run(process.argv.slice(2), {
        stdin: process.stdin,
        stdout: process.stdout,
        stderr: process.stderr,
        env: process.env,
    });
}
