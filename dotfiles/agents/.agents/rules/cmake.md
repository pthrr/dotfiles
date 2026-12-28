---
when: "*/CMakeLists.txt *.cmake */.cmake-format.yaml"
commands: "cmake cmake-format"
---

# CMake

- cmake-format formats CMake files with the repository's `.cmake-format.yaml`: `task format` runs `cmake-format -i`, and
  `task pre` checks with `cmake-format --check`.
