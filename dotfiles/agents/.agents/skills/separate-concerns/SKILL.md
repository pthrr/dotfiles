---
name: separate-concerns
description: "Load this skill when the user wants to find mixed or scattered concerns, untangle a codebase, or clean up its architecture, module boundaries, APIs or contracts: it lists the design decisions in the code, marks in one table which module owns each and which others know it, and reports five kinds of finding, each with an exact condition and one matching fix. For a whole codebase or package, not for reviewing a diff or a single function. Changes no project file until the user approves a fix."
---

# Separate concerns

Reading file by file shows a file that does two jobs. It does not show one choice that several files each know a part
of, because every one of those files looks fine alone. So build one table of the whole system first, a row per design
decision and a column per module, and take every finding from that table.

The term is Dijkstra's: study one aspect at a time, knowing the others exist
([EWD447](https://www.cs.utexas.edu/~EWD/transcriptions/EWD04xx/EWD447.html), 1974). The criterion is Parnas's: each
module hides one design decision that is likely to change
([On the Criteria To Be Used in Decomposing Systems into Modules](https://doi.org/10.1145/361598.361623), 1972).

A module is the smallest unit of the language that can hide something from the rest of the code: a file in TypeScript or
Python, a module in Rust, a package in Go, a class in Java, a source file with its header in C. A package (crate, npm
package, library) groups modules.

The examples below come from an invented audio recorder with the modules `recorder`, `player` and `export`.

## Design decision: one row

A design decision is a choice written in the code that could be different while the program still does its job. It
counts only if you can fill in all four fields:

| Field        | Example                                                                                 |
| ------------ | --------------------------------------------------------------------------------------- |
| now          | samples are stored as 16-bit integers                                                   |
| instead      | samples are stored as 32-bit floats                                                     |
| changes when | a device delivers more than 16 bits                                                     |
| lines        | `recorder.ts:42` multiplies by 32767, `player.ts:18` and `export.ts:77` divide by 32767 |

- **now** and **instead** are both concrete: a value, a format, a rule, a library. "Could be cleaner" is not an
  alternative.
- **changes when** names the event or the person that would ask for the change. This is Martin's reason to change
  ([The Single Responsibility Principle](https://blog.cleancoder.com/uncle-bob/2014/05/08/SingleReponsibilityPrinciple.html),
  2014).
- **lines** are all the lines that have to be edited to get from now to instead, each as `file:line`. Importing a
  constant, calling a function or reading a field is not such a line. Deciding what its value means is: a condition or
  calculation built on the constant or field, as soon as a second module builds one to answer the same question.

**Where to look.** Do not rely on noticing decisions while reading: two readers notice different ones. Run each search
below over the whole code and go through all of its results. Every result with lines in two or more modules is a
candidate row.

1. Data formats: every place that parses, writes or matches structured text, and the field names and scale factors used
   there.
2. Locations: every path, URL, port, environment variable, config key and storage key.
3. External libraries, tools and services: every import from outside the project, started process and network call, with
   the modules that use it.
4. Rules: every exported constant, and every number or string literal with the same meaning in two modules, with the
   conditions built on it.
5. Shared state: every field of a state or options type that two or more modules use, with who sets it, who tests it and
   the condition they write.
6. Order and lifetime: every module-level variable, timer, session, init and close. For every function called from more
   than one module, compare what its callers do right before and after the call.
7. Output: every message, exit code, class name and layout value used in two or more modules.

**Every function.** One module can own many decisions without any other module knowing them, so the searches above miss
them. Assign every function and module-level variable, private ones too, to the rows it has lines in. Its length says
nothing: a long decoder for one audio format holds one decision, the format, and a short function can hold several.
Every function has at least one row, the one it is there for. A helper used for only one row belongs to that row; a
general one, such as `clamp`, is a row of its own, and a generated file is one row. Look inside a function only if it
belongs to two or more rows, and give the lines of each. What fits no row is a missing decision, pure forwarding or
unused code: say which.

**One row or two.** If changing one always forces changing the other, it is one row. If either can change alone, it is
two, even when the code looks the same: clamping a volume and clamping a progress bar are two decisions, and merging
them would tie two modules together that have nothing to do with each other. Many small choices of one kind that the
same fix clears, such as one key per command, are one row.

**Areas of change.** Every row has its own "changes when", so these events are too fine to judge a module by. Sort the
rows into areas, once for the whole system and before any module is judged. Two rows are in the same area if it takes
the same knowledge to judge whether a change to them is right. In the audio recorder, bit depth and sample rate are one
area, because both need knowledge of sound. The file name and the silence limit are two: one needs the storage layout,
the other what users expect of a recording. A row that seems to fit two areas belongs to the one whose knowledge decides
whether its new value is right.

How many areas there are follows from the system, so test each one instead of counting them. Split an area if someone
could judge a change to one part without the knowledge the other part needs, and join two areas that always need the
same. Name each after that knowledge, in the words of the project's users and documents. Code that needs no knowledge of
the system, such as general helpers, is one area of its own.

**Not a decision.** Names, formatting, and anything without a concrete "instead". A further choice inside one function
is a row only if its "changes when" differs from that of the row the function is there for.

## Marks: the cells

- `owns`: this module implements the decision, and others get the result by calling or importing it. At most one per
  row. A module that only defines a constant owns the decision if the decision is the value itself, not if it is a
  condition built on the value.
- `knows`: one of the decision's lines is in this module, but it is not the owner. No line, no mark.
- empty: the module has none of the lines. Calling the owner leaves no mark.

**Columns.** The first table has a column per package, the second a column per module. A row whose lines are in two or
more packages goes into the first, every other row into the second. Once a table is too wide to read, write two lists
per row instead, the owner and the modules that know it. Style sheets, HTML and build configuration count as modules
when a decision reaches them.

| Decision                         | Changes when                   | `recorder` | `player` | `export` |
| -------------------------------- | ------------------------------ | ---------- | -------- | -------- |
| Samples are 16-bit integers      | a device delivers more bits    | knows      | knows    | knows    |
| A recording is `<date>.raw`      | the storage layout changes     | owns       |          | knows    |
| Silence of 10 s ends a recording | users want another limit       | owns       |          |          |
| Playback buffers 20 ms           | playback needs less latency    |            | owns     |          |
| Exports are WAV files            | another export format is added |            |          | owns     |

## Findings, each with its one fix

- **Ownerless**
    - Condition: two or more modules have lines, and none is the owner (row 1).
    - Fix: put the lines in one module; all others call it.
- **Scattered**
    - Condition: the row has an owner, and another module has lines too (row 2). A module whose function already
      implements the decision is the owner, even if the function is private.
    - Fix: the owner exports a function or type for it; the other lines become calls.
- **Tangled**
    - Condition: one module owns rows from two or more areas of change (`recorder`, rows 2 and 3: storage and
      recording), and at least two of these areas have a piece of their own in it. A piece is a function, constant,
      state or run of statements that could stand in another module without reaching back into this one; a single
      condition or an import is not. Size does not count in either direction: a module whose rows all belong to one area
      is not tangled, however long it is, and a piece of another area counts, however short it is.
    - Fix: move each piece to a module that already owns rows of its area and can take it, which means that the fix is
      not rejected by the rules below. If there is none, the piece gets a new module if that module hides something, so
      that its callers have to know less than before: say what it hides. Otherwise the piece stays, and the report says
      why. Split a function that holds lines of both first. List every row of the module with its line range, not only
      the ones that stand out.
- **Hollow**
    - Condition: a module owns no row, and its functions only forward calls. The entry point of a package is not hollow:
      it decides what is public.
    - Fix: delete it; callers use the target directly.
- **Leaky contract**
    - Condition: correct use needs something the signature, the types and the doc comment do not say, and a caller shows
      it. Example: `player.seek()` fails unless `load()` ran first. State that several instances share without saying
      so, such as a module-level variable that changes, counts as well.
    - Fix: change the signature so wrong use cannot be written, here by letting `load()` return the object that has
      `seek()`. If that is impossible, document the condition and check it on entry.

The steps behind the fixes are in Fowler's [catalog](https://refactoring.com/catalog/): Extract Function and Move
Function for ownerless and scattered, Split Phase and Extract Class for tangled, Remove Middle Man and Inline Class for
hollow.

Write each fix in this form:

- **finding:** ownerless, "samples are 16-bit integers"
- **new interface:** `samples.ts` with `encode(values: Float32Array): Uint8Array` and
  `decode(bytes: Uint8Array): Float32Array`; values are between -1 and 1
- **lines:** `recorder.ts:42` calls `encode`; `player.ts:18` and `export.ts:77` call `decode`
- **row afterwards:** `samples` owns it, no other marks

Copies inside one module are not a finding. An import cycle is not one either: name it in the map, and at the finding
whose fix removes it.

Reject a fix if any row ends with more marks than before, if it makes another module tangled, or if it creates an import
cycle. Reject a fix for an ownerless or scattered row also if the row does not end with exactly one owner and no
`knows`.

## Reviewers, on request

By default one agent does all the steps alone. If the user asks for reviewers or for full coverage, split the work. That
costs many times the tokens, but every function gets assigned and every decision is searched for in every package.

- **Coordinator:** you, the agent the user talks to. You make the map, hand out the parts, merge the rows, set the
  marks, check the conditions and write the report. Nobody else judges.
- **Reviewers:** one sub-agent per package (crate, npm package, Python package). A reviewer that cannot read its whole
  part says so and names the modules that are left, and these go to another reviewer. Without sub-agents, go through the
  parts one after another in the same two rounds.

Give each reviewer the path of this file, the map, its part as a list of folders and files, and the round to do. It does
that round only, changes nothing, and never works on the steps below. Use the same reviewers for both rounds if they can
be continued: they already know their part.

**Round 1, collect.** The reviewer runs the seven searches in its part, assigns every function there, and returns:

- One row per decision, with the four fields and the functions assigned to it. Decisions with lines in a single module
  are rows too: the reviewer cannot see whether other parts have lines.
- Every function whose callers do something before or after the call that the signature, the types and the doc comment
  do not say, with the callers' lines.
- Every module whose functions only forward calls.

No findings, no fixes, no opinions: one part is not enough to judge.

**Round 2, mark.** The reviewer gets the whole numbered list, including the rows that came from other parts. It searches
its part for every row and answers every number: the lines, or "none". Next to a line whose function others call to get
the result, it writes "implements". It skips no number, because a missing answer looks like "none". A decision it only
notices now is returned as an extra row.

## Steps

1. **Map.** List the modules from the code, each with the names of all its functions, private ones too, its public
   items, its imports and its module-level variables. Work on one level at a time: packages first, then the modules of
   one package. With reviewers, add the list of parts; together they cover all code.
2. **List the decisions.** Run the seven searches, then assign every function, and fill in the four fields for each
   decision. Start with the modules whose function names, imports and variables in the map ask for more than one kind of
   knowledge, then go through the rest. With reviewers, this is round 1. Join the rows that describe the same choice, by
   the rule "one row or two" and not by their wording, keep all their lines, and number the list. Every row a reviewer
   returned is in this list or in a second one of dropped rows, each with the reason, and the two counts add up to the
   rows returned. "Its lines are in one module" is not a reason: tangled findings are built from such rows. Sort the
   rows into the areas of change. Show the user the areas and the list, most modules first, and wait: they correct the
   areas, add, merge or drop rows and mark which decisions are likely to change. They know that; the code does not say
   it.
3. **Mark the table.** Search the whole code once per decision for its lines: the literal, the field name, the imported
   library, the condition. Reading module by module misses the copies. With reviewers, this is round 2: ask again for
   every number without an answer, send extra rows to all reviewers once, and set the marks yourself from the lines.
4. **Report.** Show the table, then the findings. Ownerless, scattered and tangled get a fix only if a decision involved
   is one the user marked as likely to change. Open the lines of every finding that gets a fix, and drop it if they do
   not show it. List all other rows that meet a condition too, as "from the table, not opened". Anything that fits none
   of the five conditions is not a finding, so leave out naming, style and bugs. Check all fixes together against the
   same table. Order the findings by the number of modules that lose a `knows`, not counting a new owner; a leaky
   contract counts the modules that depend on its hidden condition and stands in the same list. Then come the tangled
   modules, by the number of their areas, most first, and the hollow ones last. Widely scattered decisions lead the list
   because, in three case studies, the more a concern was scattered, the more defects it had
   ([Eaddy et al.](https://thomas-zimmermann.com/publications/files/eaddy-tse-2008.pdf), 2008; a correlation, not a
   proven cause). End with the modules whose functions you did not all assign.
5. **Fix.** The user picks. Each fix is implemented only after their approval, one at a time, with behaviour unchanged
   and the tests passing before the next one starts. It also leaves a one-line comment at the top of the module naming
   the decisions it owns, so the next overview can be read from the code.
6. **Stop.** You are done when no condition applies any more, or the user accepted the exception and gave a reason.
