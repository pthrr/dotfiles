---
when: "*.rs */Cargo.toml */Cargo.lock */.cargo/config.toml */rust-toolchain.toml"
commands: "cargo rustfmt"
---

# Rust

- **`pub(crate)` used to share code, not to expose a boundary.** Fine on a type with a written invariant above it —
  shared crate vocabulary is what it is for. A smell on a bare helper function: move that to the module which owns the
  data. Same for `pub(super)` and `pub(in path)`.
- Minimize `#[allow(...)]` statements
- `lib.rs` and `mod.rs` only contain module declarations and `pub use` re-exports
- Only use `mod.rs`-style for modules
- A `use` or `mod` statement with an attribute line (`#[...]`) has a blank line before the attribute and after the
  statement. Statements without an attribute stay together:

    ```rust
    use core::cmp::Ordering;
    use core::ops::Add;

    #[cfg(creusot)]
    #[path = "rational_spec.rs"]
    mod spec;

    #[cfg(creusot)]
    use spec::{limited, rounded};

    mod layout;
    mod mono;
    ```

- `cargo fmt` formats Rust: `task format` runs it, and `task pre` checks with `cargo fmt --check`, both with the rustfmt
  of the project's pinned toolchain. Never run `rustfmt` on a file directly: it ignores the edition in `Cargo.toml` and
  assumes 2015.
- The project's committed `.cargo/config.toml` sets the 7-day cool-off: `global-min-publish-age = "7 days"` under
  `[registry]`. Cargo 1.100+ then ignores versions published more recently, transitive ones included, unless
  `Cargo.lock` already has them, and never falls back to a younger one.
- `update` runs `cargo upgrade --incompatible` (cargo-edit, from the flake's dev shell) before `cargo update`, so
  requirements in `Cargo.toml` cross majors too. `cargo upgrade` ignores the cool-off: it reads the registry index
  itself and writes the newest version into `Cargo.toml`.
