---
when: "*/renovate.json */renovate.json5 */.renovaterc */.renovaterc.json */.renovaterc.json5"
commands: "renovate renovate-config-validator"
---

# Renovate

Renovate opens as few merge requests as it can: one with every minor and patch update of every layer, and one for
lockfile maintenance, which Renovate never groups with other updates. It proposes no majors: they come through the
project's `task update`, run where their API breaks get fixed.

```json
{
  "$schema": "https://docs.renovatebot.com/renovate-schema.json",
  "extends": ["config:recommended", "group:all"],
  "separateMajorMinor": true,
  "minimumReleaseAge": "7 days",
  "minimumReleaseAgeBehaviour": "timestamp-optional",
  "lockFileMaintenance": { "enabled": true },
  "nix": { "enabled": true },
  "packageRules": [{ "matchUpdateTypes": ["major"], "enabled": false }]
}
```

- `config:recommended` is Renovate's baseline: the dependency dashboard, workarounds for known registry quirks,
  replacements for deprecated packages, and skipping test fixtures. `group:all` comes after it, so its one group
  overrides the baseline's groups.
- `group:all` puts every update of every layer into one merge request. It also sets `separateMajorMinor: false`:
  Renovate then looks up only the newest release of a dependency, so once a newer major exists the one update is a
  major, `packageRules` drops it, and the dependency gets no minor or patch update either.
- `separateMajorMinor: true`, set after the preset, restores the separate lookup, so minor and patch updates keep coming
  while a major is pending.
- `minimumReleaseAge` holds back what Renovate proposes until it is 7 days old; the default
  `internalChecksFilter: "strict"` then proposes the newest release that is.
- `minimumReleaseAgeBehaviour: "timestamp-optional"` lets through updates without a release timestamp, which includes
  lockfile maintenance and flake inputs; the default would hold them back forever. pnpm's and Cargo's own cool-off still
  applies to what lockfile maintenance resolves.
- `lockFileMaintenance` is off by default. It regenerates every lockfile, transitive dependencies and `flake.lock`
  included, in a merge request of its own.
- The `nix` manager is in beta and off by default; without it no flake input moves.
- `packageRules` turns majors off: in the one grouped merge request a major's API break would hold back every other
  update and cannot be fixed there. It also keeps `@types/node` on the Node major the flake provides.
