import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { test } from "node:test";
import { type Io, run } from "./tinystore.ts";

interface Received {
    method: string;
    url: string;
    headers: IncomingMessage["headers"];
    body: Buffer;
}

/** A tinystore stand-in that records each request and answers with `answer`. */
async function fakeStore(
    answer: (request: Received, response: ServerResponse) => void = (_request, response) => {
        response.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
    },
): Promise<{ url: string; received: Received[]; close: () => void }> {
    const received: Received[] = [];
    const server = createServer(async (request, response) => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk as Buffer);
        const entry = {
            method: request.method ?? "",
            url: request.url ?? "",
            headers: request.headers,
            body: Buffer.concat(chunks),
        };
        received.push(entry);
        answer(entry, response);
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    return { url: `http://127.0.0.1:${port}`, received, close: () => server.close() };
}

/** Runs one command against `url`, capturing what it prints. */
async function command(
    url: string,
    argv: string[],
    stdin = "",
): Promise<{ status: number; stdout: string; stderr: string; raw: Buffer }> {
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const sink = (chunks: Buffer[]) =>
        new Writable({
            write(chunk, _encoding, done) {
                chunks.push(Buffer.from(chunk));
                done();
            },
        });
    const io: Io = { stdin: Readable.from([stdin]), stdout: sink(out), stderr: sink(err), env: { TINYSTORE_URL: url } };
    const status = await run(argv, io);
    const raw = Buffer.concat(out);
    return { status, stdout: raw.toString("utf8"), stderr: Buffer.concat(err).toString("utf8"), raw };
}

test("documents: put from --json or stdin with tags, get, list with filters, delete", async () => {
    const store = await fakeStore();
    try {
        assert.equal(
            (await command(store.url, ["put", "notes", "plans/today", "--json", '{"a":1}', "--tag", "x", "--tag", "y"]))
                .status,
            0,
        );
        assert.equal((await command(store.url, ["put", "notes", "b"], '{"b":2}')).status, 0);
        assert.equal((await command(store.url, ["get", "notes", "plans/today"])).status, 0);
        assert.equal(
            (await command(store.url, ["list", "notes", "--tag", "x", "--query", "two words", "--limit", "5"])).status,
            0,
        );
        assert.equal((await command(store.url, ["delete", "notes", "b"])).status, 0);

        const [put, putStdin, get, list, remove] = store.received;
        assert.equal(put.method, "PUT");
        assert.equal(put.url, "/v1/namespaces/notes/documents/plans/today");
        assert.deepEqual(JSON.parse(put.body.toString()), { data: { a: 1 }, tags: ["x", "y"] });
        assert.deepEqual(JSON.parse(putStdin.body.toString()), { data: { b: 2 }, tags: [] });
        assert.deepEqual([get.method, get.url], ["GET", "/v1/namespaces/notes/documents/plans/today"]);
        assert.deepEqual([list.method, list.url], ["GET", "/v1/namespaces/notes/documents?tag=x&q=two+words&limit=5"]);
        assert.deepEqual([remove.method, remove.url], ["DELETE", "/v1/namespaces/notes/documents/b"]);
    } finally {
        store.close();
    }
});

test("files: upload streams with length and type, download to a file or stdout, list, remove", async () => {
    const directory = mkdtempSync(join(tmpdir(), "store-data-"));
    const local = join(directory, "report.csv");
    writeFileSync(local, "a,b\n1,2\n");
    const store = await fakeStore((request, response) => {
        if (request.method === "GET" && request.url.includes("/files/")) {
            response.writeHead(200, { "content-type": "text/csv" }).end("a,b\n1,2\n");
        } else {
            response.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
        }
    });
    try {
        assert.equal(
            (await command(store.url, ["upload", "runs", "out/report.csv", local, "--type", "text/csv"])).status,
            0,
        );
        const [upload] = store.received;
        assert.deepEqual([upload.method, upload.url], ["PUT", "/v1/namespaces/runs/files/out/report.csv"]);
        assert.equal(upload.headers["content-length"], "8");
        assert.equal(upload.headers["content-type"], "text/csv");
        assert.equal(upload.body.toString(), "a,b\n1,2\n");

        const saved = join(directory, "back.csv");
        assert.equal((await command(store.url, ["download", "runs", "out/report.csv", saved])).status, 0);
        assert.equal(readFileSync(saved, "utf8"), "a,b\n1,2\n");
        assert.equal((await command(store.url, ["download", "runs", "out/report.csv"])).raw.toString(), "a,b\n1,2\n");

        assert.equal((await command(store.url, ["files", "runs", "--prefix", "out/"])).status, 0);
        assert.equal((await command(store.url, ["remove", "runs", "out/report.csv"])).status, 0);
        assert.equal(store.received.at(-2)?.url, "/v1/namespaces/runs/files?prefix=out%2F");
        assert.deepEqual(
            [store.received.at(-1)?.method, store.received.at(-1)?.url],
            ["DELETE", "/v1/namespaces/runs/files/out/report.csv"],
        );
    } finally {
        store.close();
    }
});

test("SQL from the argument or stdin, namespaces listed and dropped, results printed as JSON", async () => {
    const store = await fakeStore((request, response) => {
        response
            .writeHead(200, { "content-type": "application/json" })
            .end(request.url === "/v1/namespaces" ? '{"namespaces":[{"name":"data"}]}' : '{"results":[]}');
    });
    try {
        const listed = await command(store.url, ["namespaces"]);
        assert.deepEqual(JSON.parse(listed.stdout), { namespaces: [{ name: "data" }] });
        assert.equal((await command(store.url, ["sql", "data", "SELECT 1"])).status, 0);
        assert.equal((await command(store.url, ["sql", "data"], "SELECT 2")).status, 0);
        assert.equal((await command(store.url, ["drop", "data"])).status, 0);
        const [, argument, stdin, drop] = store.received;
        assert.deepEqual([argument.method, argument.url], ["POST", "/v1/namespaces/data/sql"]);
        assert.deepEqual(JSON.parse(argument.body.toString()), { sql: "SELECT 1" });
        assert.deepEqual(JSON.parse(stdin.body.toString()), { sql: "SELECT 2" });
        assert.deepEqual([drop.method, drop.url], ["DELETE", "/v1/namespaces/data"]);
    } finally {
        store.close();
    }
});

test("an error answer exits 1 with tinystore's message", async () => {
    const store = await fakeStore((_request, response) => {
        response.writeHead(404, { "content-type": "application/json" }).end('{"error":"no such document"}');
    });
    try {
        const result = await command(store.url, ["get", "notes", "missing"]);
        assert.equal(result.status, 1);
        assert.match(result.stderr, /tinystore answered 404: no such document/);
    } finally {
        store.close();
    }
});

test("a wrong command line exits 2 with the usage and sends nothing", async () => {
    const store = await fakeStore();
    try {
        for (const argv of [
            [],
            ["unknown"],
            ["get", "notes"],
            ["put", "notes", "a", "--json", "not json"],
            ["list", "notes", "--colour"],
        ]) {
            const result = await command(store.url, argv);
            assert.equal(result.status, 2, argv.join(" "));
            assert.match(result.stderr, /usage: tinystore\.ts/, argv.join(" "));
        }
        assert.equal(store.received.length, 0);
    } finally {
        store.close();
    }
});
