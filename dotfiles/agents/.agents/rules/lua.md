---
when: "*.lua */stylua.toml */.stylua.toml"
commands: "stylua"
---

# Lua

- StyLua formats Lua with the repository's `stylua.toml`: `task format` runs `stylua`, and `task pre` checks with
  `stylua --check`.
