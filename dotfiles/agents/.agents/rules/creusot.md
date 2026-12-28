---
when: "*_spec.rs */why3find.json"
commands: "creusot cargo-creusot why3find"
---

# Creusot

## Where proof text goes

- Above a function stands its contract, `#[requires]` and `#[ensures]`, and no other proof text.
- Everything else stands in `<name>_spec.rs` next to `<name>.rs`: the `View` implementation, definitions and lemmas.
  That file holds no code that runs. `<name>.rs` opens it as its own child module, so private fields stay private:

    ```rust
    #[cfg(creusot)]
    #[path = "<name>_spec.rs"]
    mod spec;
    ```

- `view` is marked `#[logic(open(super))]` there, so that the functions in `<name>.rs` can use the meaning of `x@`.
- A loop carries its `#[invariant]` and `#[variant]` lines, because the prover reads them only there.
- Do not change code only to please the prover.

## When the prover needs help

Take the first step that works:

1. Choose a better definition. A definition that describes the calculation directly often needs no further help.
2. Prove the missing fact in `<name>_spec.rs`, as a lemma or as an `#[ensures]` of the definition itself.
3. Add one `proof_assert!` to the function that names the lemma.

If none of them works, say what is missing and ask. Never copy a function to prove the copy, also not with
`#[erasure(...)]`. A test does not replace a proof because the proof is hard.

## When something counts as proved

- Compare the number of proved files with the number you expect. A name pattern that matches nothing is ignored without
  a message. A project that lists its proofs by name needs every new function in that list.
- Break the function once in a throwaway copy and see that the proof fails.
- The prover believes `#[trusted]` and `extern_spec!` without checking them. Each one needs a comment that says why it
  is true, and you name it when you report the result.
- `debug_assert!` counts as code that can panic. If debug builds panic on purpose, prove the release build with
  `CARGO_PROFILE_DEV_DEBUG_ASSERTIONS=false`.
