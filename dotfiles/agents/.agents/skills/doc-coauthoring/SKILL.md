---
name: doc-coauthoring
description: "Load this skill when the user wants to write or substantially rewrite a document that others will read - a spec, design doc, RFC, proposal, decision record, guide or README: it writes the document together with the user in three stages - settle reader and purpose, build it section by section from points the user picks, then test it on a sub-agent that has seen nothing but the document. Not for small edits to an existing document, code comments, or notes in the vault."
---

# Write a document together

The method follows Anthropic's
[doc-coauthoring skill](https://github.com/anthropics/skills/tree/main/skills/doc-coauthoring); the text is written
independently, because the original carries no licence.

The user knows things that are written down nowhere, and the reader will have only the page. The three stages move that
knowledge onto the page and then check that it arrived. The user decides what the document says; you draft, question and
test.

If the user prefers fewer stages, or just a draft, do that.

## Where the draft lives

Keep the draft in `~/tmp/<name>.md` until the user accepts the text, then move it to its place in the repository as one
planned change. Every round of feedback withdraws the approval to edit a repository (`~/.agents/AGENTS.md`, Approval
gate), so a draft kept there would need a new plan per round. To rewrite an existing document, start from a copy of it.

## 1. Settle the context

Read before you ask: the code or system the document describes, the documents beside it, and any template the repository
has. A question the repository answers wastes the user's time.

Then ask, in one numbered list, only what is still open. You need to know:

- who reads it, and what they already know
- what they should be able to do or decide after reading it
- what is out of scope
- for a proposal or decision: which alternatives were rejected, and why
- constraints that appear in no file, such as deadlines, earlier failures or people who must agree

Short answers in any order are fine. Ask again where an answer opens a new gap. Move on once your remaining questions
are about trade-offs and edge cases, not about basics.

## 2. Build it section by section

Propose an outline of the sections this reader needs, in reading order, and agree on it. Write the headings into the
draft, each marked `TODO`, so that what is missing stays visible.

Work on the section with the most open questions first: in a proposal the proposal itself, in a spec the technical
approach. The other sections depend on it. Write the summary last, when there is something to summarise.

For each section:

1. List the points it could make, numbered, in the chat and not in the draft. Include what the user mentioned earlier
   and may have forgotten, and what a critical reader would ask. A simple section needs a handful, the central one more.
2. The user picks, drops and merges points by number, or answers in prose. Ask whether anything is missing.
3. Draft the section from the chosen points only. Check every command, path, name and number against its source, and
   mark what you could not check instead of smoothing it over.
4. Change what the feedback names and leave the rest as it is, so the user need not reread the whole section. Carry the
   preference behind a correction into the sections that follow. If the user edited the file, read their changes for the
   same reason.

When a section has settled, look for what can go: a sentence whose removal costs the reader nothing.

After the last section, read the whole draft once from the top. Look for contradictions between sections, facts stated
twice, terms used before they are explained, and sentences that would fit any other document just as well.

## 3. Test it on a reader

You and the user can no longer see what the page leaves out, because you both know it already. A fresh reader can.

1. Write down five to ten questions the intended reader would bring to the document, each with the answer it should
   give. Include the action or decision from stage 1.
2. Start one sub-agent with a fresh context. Give it the path of the draft, who the reader is, and the questions without
   your answers. Tell it to use nothing but the draft, not the repository and not the web, and to report:
    - an answer to each question with the passage it rests on, or "the document does not say"
    - statements that can be read in two ways
    - knowledge the document takes for granted
    - places where it contradicts itself
3. Compare its answers with yours. A wrong answer, a missing one, or a right one resting on a guess is a gap in the
   document, not a mistake of the reader.
4. Show the user the gaps, take the affected sections back to stage 2, and repeat with a new sub-agent, since the last
   one now knows the document.

The test is passed when a reader answers everything correctly and reports nothing the user wants to change.

Without sub-agents, give the user the draft's path and the questions to paste into a new session.

## 4. Hand over

Tell the user what the reader test found and what is still marked as unchecked, and ask them to read the final text
themselves: it goes out under their name. Once they accept it, plan the move into the repository, together with any
index or link that should point to it.
