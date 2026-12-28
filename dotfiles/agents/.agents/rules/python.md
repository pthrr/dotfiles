---
when: "*.py *.pyi */pyproject.toml"
commands: "ruff"
---

# Python

- ruff formats Python: `task format` runs `ruff format`, and `task pre` checks with `ruff format --check`.
- ruff lints: `task lint` runs `ruff check`.
