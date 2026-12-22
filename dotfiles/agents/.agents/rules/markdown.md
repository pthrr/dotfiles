---
when: "*.md */.prettierrc"
---

# Markdown

- prettier formats Markdown, never Biome: Biome 2.6 keeps a list item's continuation indentation inside an inline code
  span that crosses a line break, and joins a `$$` math block onto one line.
- The repository commits its own `.prettierrc`. `embeddedLanguageFormatting` is `off`, so code blocks stay with the
  formatter of their own language.

    ```json
    {
      "printWidth": 120,
      "tabWidth": 4,
      "proseWrap": "always",
      "embeddedLanguageFormatting": "off"
    }
    ```

- `task format` writes with `prettier --write`, and `task pre` checks with `prettier --check`, both on the repository's
  Markdown files.
- In a pnpm project, prettier is a dev dependency (`pnpm add -D prettier`), pinned by `pnpm-lock.yaml`. Any other
  repository takes it from its flake's dev shell.
- Vendored Markdown stays as upstream ships it: `format` and the check leave it out.
