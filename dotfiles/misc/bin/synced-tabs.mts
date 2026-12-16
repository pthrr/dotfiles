#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
// Export the open tabs of every Firefox Sync device as an importable bookmarks HTML file.
// Runs directly with Node >= 24 (built-in type stripping, node:sqlite, `using`), no dependencies.

import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";

const USAGE = `Export the open tabs of every Firefox Sync device as an importable bookmarks HTML file.

Usage:  synced-tabs.mts [PROFILE_DIR] > synced-tabs.html
Import: Firefox -> Bookmarks -> Manage Bookmarks -> Import and Backup -> Import Bookmarks from HTML`;

interface Tab {
    readonly title: string;
    readonly url: string;
}

interface Device {
    readonly name: string;
    readonly tabs: readonly Tab[];
}

// JSON shapes Firefox stores in synced-tabs.db (only the fields used here).
interface TabsRecord {
    id: string;
    tabs: { title: string; urlHistory: string[] }[];
}

interface RemoteClient {
    device_name: string;
}

function fail(message: string): never {
    console.error(message);
    process.exit(1);
}

function findProfile(): string {
    const config = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
    const roots = [
        join(homedir(), ".mozilla", "firefox"),
        join(config, "mozilla", "firefox"),
        join(homedir(), ".var", "app", "org.mozilla.firefox", ".mozilla", "firefox"),
    ];

    // Stale profiles keep their synced-tabs.db; the one written last belongs to the profile in use.
    const [newest] = roots
        .filter((root) => existsSync(root))
        .flatMap((root) => readdirSync(root).map((name) => join(root, name, "synced-tabs.db")))
        .filter((file) => existsSync(file))
        .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);

    if (newest === undefined) {
        fail("found no Firefox profile with synced-tabs.db; pass PROFILE_DIR");
    }

    console.error(`profile: ${dirname(newest)}`);
    return dirname(newest);
}

function readDevices(profile: string): Device[] {
    using db = new DatabaseSync(join(profile, "synced-tabs.db"), { readOnly: true });
    const meta = db.prepare("SELECT value FROM moz_meta WHERE key = 'remote_clients'").get();
    const rows = db.prepare("SELECT record FROM tabs").all();

    // Firefox only shows clients listed here (stale/disconnected devices linger in `tabs`),
    // and takes the device name from here, not from the tabs record.
    const clients = new Map<string, RemoteClient>(Object.entries(meta ? JSON.parse(meta.value as string) : {}));
    const devices: Device[] = [];

    for (const row of rows) {
        const record = JSON.parse(row.record as string) as TabsRecord;
        const client = clients.get(record.id);

        if (client === undefined) {
            continue;
        }

        const tabs: Tab[] = [];

        for (const tab of record.tabs) {
            const url = tab.urlHistory[0];

            if (url !== undefined) {
                tabs.push({ title: tab.title, url });
            }
        }

        devices.push({ name: client.device_name, tabs });
    }

    return devices.sort((a, b) => a.name.localeCompare(b.name));
}

function escapeHtml(text: string): string {
    return text
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;")
        .replaceAll("'", "&#x27;");
}

function toHtml(devices: readonly Device[], folderTitle: string): string {
    const lines = [
        "<!DOCTYPE NETSCAPE-Bookmark-file-1>",
        '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
        "<TITLE>Bookmarks</TITLE>",
        "<H1>Bookmarks</H1>",
        "<DL><p>",
        `    <DT><H3>${escapeHtml(folderTitle)}</H3>`,
        "    <DL><p>",
    ];

    for (const device of devices) {
        lines.push(`        <DT><H3>${escapeHtml(device.name)}</H3>`, "        <DL><p>");

        for (const tab of device.tabs) {
            lines.push(`            <DT><A HREF="${escapeHtml(tab.url)}">${escapeHtml(tab.title)}</A>`);
        }

        lines.push("        </DL><p>");
    }

    lines.push("    </DL><p>", "</DL><p>", "");
    return lines.join("\n");
}

function localTimestamp(date: Date): string {
    const pad = (n: number): string => String(n).padStart(2, "0");
    const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
    return `${day} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function main(): void {
    const { values, positionals } = parseArgs({
        allowPositionals: true,
        options: { help: { type: "boolean", short: "h" } },
    });

    if (values.help) {
        console.log(USAGE);
        return;
    }

    const devices = readDevices(positionals[0] ?? findProfile());
    process.stdout.write(toHtml(devices, `Synced Tabs ${localTimestamp(new Date())}`));

    for (const device of devices) {
        console.error(`${device.name}: ${device.tabs.length} tabs`);
    }
}

main();
