---
when: "*.sh *.bash */.bashrc */.bash_profile"
commands: "shfmt shellcheck"
---

# Bash

sh is covered too: the same tools format and lint both.

- shfmt formats scripts in the style the repository's `.editorconfig` sets: `task format` runs `shfmt -w`, and
  `task pre` checks with `shfmt -d`.
- shellcheck lints: `task lint` runs `shellcheck --severity=warning`.
