---
name: obsidian
description: "Load this skill when the user asks a technical question, starts research on a topic, mentions their notes, vault, or daily note, or wants to create or embellish a note: the user's personal knowledge base lives in an Obsidian vault accessible via the `obsidian` CLI. Always search the vault first before answering technical questions from memory."
---

# Obsidian Vault

Interact with the user's vault through the `obsidian` CLI.

## Reading (direct)

- `obsidian search query="..."` — search notes
- `obsidian read path="..."` — read a note
- `obsidian tasks` — list tasks across the vault

Read a daily note like any other: find it by its date with `obsidian search`, then `obsidian read` it. Not
`obsidian daily:read`, which creates today's note when it is missing, a write to the vault.

Search before answering a technical question, and before creating a note that may already exist.

## Writing (staged for review)

Never write directly to the vault. Everything goes to `inbox/` for the user to review and migrate by hand.

Staging changes the vault, so it needs an approved plan. Put its PLAN.md in the folder that holds the vault (inside the
vault, Obsidian would list it as a note) and name the file it stages under Changes, `<vault>/inbox/<file>`:
`<title>.md`, or `<title>_diff.md` when the original note exists (see What to stage). Write the draft as
`/tmp/obsidian-<title>.md`, then copy it there and check that the staged note is the draft:

```
inbox="$(obsidian vault info=path)/inbox"
command cp -f "/tmp/obsidian-<title>.md" "$inbox/<file>"   # new, or restage
diff "/tmp/obsidian-<title>.md" "$inbox/<file>"            # no output: staged as drafted
```

Copy the file rather than passing it as `content=`: the CLI turns `\t` and `\n` in `content=` into a tab and a newline,
which breaks LaTeX such as `$\to$`.

**CLI gotcha:** use `path=` when the target has a folder component. `name=` accepts a filename only — slashes error out.

What to stage:

- **Further changes** → reuse the note's inbox file, with or without `_diff`; read it first. The user may have changed
  it too; their changes are retained in any case.
- **No original note** → the changes are a new file, `inbox/<title>.md`, without the `_diff` postfix.
- **Original note exists** → `inbox/<title>_diff.md`. It can incorporate the original note, which does not have to be
  retained verbatim.

Embellishing means reading the note first, then adding detail, structure, links and missing pieces — preserve its
frontmatter and keep the author's voice.

## Style

- Obsidian markdown: `[[wikilinks]]`, `#tags`, `---` frontmatter.
- Keep notes terse: brief definitions, named theorems, bulleted options; no prose, no filler, no elaboration.
- Every variable, subscript, Greek letter, operator and relation is math. Read [formatting](references/formatting.md)
  before writing or editing a note with math, tables or other markup.
