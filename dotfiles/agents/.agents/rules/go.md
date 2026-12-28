---
when: "*.go */go.mod */go.sum */go.work"
commands: "go gofmt goimports golangci-lint"
---

# Go

- goimports formats Go: gofmt's style plus fixed imports. Not gofumpt: gopls formats in gofmt's style, and a stricter
  formatter would disagree with the editor. `task format` runs `goimports -w .`, and `task pre` fails when
  `goimports -l .` lists a file.
- golangci-lint lints: `task lint` runs `golangci-lint run`.
