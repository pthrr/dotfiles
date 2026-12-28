---
when: "*.toml"
commands: "tombi"
---

# TOML

- Tombi formats TOML, not Taplo, which is unmaintained: `task format` runs `tombi format`, and `task pre` checks with
  `tombi format --check`.
- Tombi lints: `task lint` runs `tombi lint`.
