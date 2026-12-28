---
when: "*.c *.h *.cc *.cpp *.cxx *.hpp *.hh *.hxx */.clang-format */.clang-tidy"
commands: "clang-format clang-tidy"
---

# C++

C is covered too: the same tools and configs build, format and lint both.

- CMake builds with the Ninja generator (`cmake -G Ninja`), and Conan installs the dependencies, pinned in the committed
  `conan.lock`.
- clang-format formats with the repository's `.clang-format`: `task format` runs `clang-format -i`, and `task pre`
  checks with `clang-format --dry-run --Werror`.
- clang-tidy lints with the repository's `.clang-tidy`: `task lint` runs it.
