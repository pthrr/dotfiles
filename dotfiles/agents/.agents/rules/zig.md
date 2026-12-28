---
when: "*.zig *.zon"
commands: "zig"
---

# Zig

- `zig fmt` formats Zig, with the compiler the project pins: `task format` runs `zig fmt .`, and `task pre` checks with
  `zig fmt --check .`.
