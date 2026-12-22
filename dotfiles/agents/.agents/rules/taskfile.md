---
when: "*/Taskfile.yml */Taskfile.yaml"
---

# Taskfile

- Every Taskfile has a `default` task that lists all tasks (`task --list-all`), and a `test` task that watches the
  sources and reruns the tests on every change.
- `test` watches with `watchexec` from the flake, `watchexec --restart --watch <folder> -- task <name>`, never with
  go-task's `--watch` or `watch: true`: go-task cancels a run on events it then ignores and never restarts it, and it
  drops `watch: true` from an included Taskfile.
- Every Taskfile has an `update` task that bumps all dependencies to their newest versions at once, majors included, in
  every layer (`nix flake update` and the dependency manager's update), never one alone. The majors' API breaks get
  fixed in the same change. The only other way a pinned version moves is an update bot, set up as the Renovate rules
  say.
- Every Taskfile has a `format` task that writes what `pre`'s format checks check: the same tools with the same configs
  on the same files, so a file `format` wrote passes them. No editor formats in its place. Format checks run only in
  `pre`, the pre-commit tier; `lint` checks no formatting. They run last in `pre`, after lint and the tests, so an
  unformatted file does not hide their results.
- We use test suites of stepped complexity (pre/ci/nightly).
- Test suite runs in pre-commit (task pre) with max duration of 60 seconds with a warm cache.
- CI runs are limited to 60 minutes.
- Nightly runs are limited to 6 hours.
