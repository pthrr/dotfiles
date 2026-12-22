{
  config,
  lib,
  nixbitsLib,
  pkgs,
  ...
}:

{
  # Unmount ~/Drive (sshfs) across suspend so a dead SSH tunnel can't
  # leave FUSE I/O stuck in D-state and block the kernel's freeze pass.
  #
  # This is a root-owned script in /etc/systemd/system-sleep/, invoked
  # directly by systemd-suspend.service BEFORE the kernel freeze pass.
  # A user-scope unit tied to sleep.target does not fire on
  # `systemctl suspend` (that target only lives at system scope).
  #
  # Because home-manager runs as the user, we install the script via
  # `sudo install`; this requires a one-shot sudoers rule:
  #
  #   sudo tee /etc/sudoers.d/home-manager-sleep-hook <<'EOF'
  #   pthrr ALL=(root) NOPASSWD: /usr/bin/install -D -m0755 -o root -g root /nix/store/*-unmount-drive-sleep-hook /etc/systemd/system-sleep/unmount-drive
  #   EOF
  #   sudo chmod 0440 /etc/sudoers.d/home-manager-sleep-hook
  #
  # After that, every `home-manager switch` re-installs the script
  # only when its contents change (cmp guard keeps it idempotent).
  home.activation.installDriveSleepHook =
    let
      hook = pkgs.writeText "unmount-drive-sleep-hook" ''
        #!/bin/sh
        case "$1" in
          pre)
            /usr/bin/mountpoint -q /home/pthrr/Drive && \
              /usr/bin/fusermount -uz /home/pthrr/Drive
            ;;
        esac
      '';
      dest = "/etc/systemd/system-sleep/unmount-drive";
    in
    lib.hm.dag.entryAfter [ "writeBoundary" ] ''
      if ! /usr/bin/cmp -s ${hook} ${dest} 2>/dev/null; then
        /usr/bin/sudo -n /usr/bin/install -D -m0755 -o root -g root \
          ${hook} ${dest} \
          || echo "warning: could not install ${dest} (missing sudoers rule?)" >&2
      fi
    '';

  # Claude Code owns ~/.claude/settings.json: /model and /effort write their
  # defaults there, and a Nix store symlink would make those saves fail silently.
  # Seed it once with the settings that have no plugin equivalent, then leave it
  # alone — the hooks arrive through the agent-hooks plugin instead.
  home.activation.seedClaudeSettings =
    let
      seed = ../../dotfiles/agents/.agents/clients/claude/settings.seed.json;
      dest = "${config.home.homeDirectory}/.claude/settings.json";
    in
    # After linkGeneration, not writeBoundary: linkGeneration is what removes the
    # previously managed symlink, and it anchors to writeBoundary too. As siblings
    # the order is unspecified, and seeding first would find the old link, skip,
    # and leave no settings.json once linkGeneration deleted it.
    lib.hm.dag.entryAfter [ "linkGeneration" ] ''
      if [ ! -e "${dest}" ] && [ ! -L "${dest}" ]; then
        /usr/bin/install -D -m0644 ${seed} "${dest}"
      fi
    '';

  # Mistral Vibe owns ~/.vibe/config.toml the same way: /config, /model and
  # "Always allow" write their defaults there, so it stays a regular file the
  # app can save. Seed it once from the versioned seed — including the default
  # approval policy — then leave it alone; hooks.toml and AGENTS.md arrive as
  # home-manager links instead. Mode 0600 matches what Vibe itself creates.
  home.activation.seedVibeSettings =
    let
      seed = ../../dotfiles/agents/.agents/clients/vibe/config.seed.toml;
      dest = "${config.home.homeDirectory}/.vibe/config.toml";
    in
    lib.hm.dag.entryAfter [ "linkGeneration" ] ''
      if [ ! -e "${dest}" ] && [ ! -L "${dest}" ]; then
        /usr/bin/install -D -m0600 ${seed} "${dest}"
      fi
    '';

  # Muse Code owns ~/.config/muse/settings.json: /settings and /theme write
  # their defaults there, so it stays a regular file the app can save. Seed it
  # once with the required schema version; managed-hooks.json and AGENTS.md
  # arrive as links instead. The managed hooks pointer is re-applied on every
  # switch: without it no hook runs, and as muse() turns Muse's own prompts off,
  # nothing would ask for approval. A file that is not JSON fails the switch.
  home.activation.seedMuseSettings =
    let
      seed = ../../dotfiles/agents/.agents/clients/meta-muse-code/settings.seed.json;
      dest = "${config.home.homeDirectory}/.config/muse/settings.json";
    in
    lib.hm.dag.entryAfter [ "linkGeneration" ] (
      nixbitsLib.ts ''
        const fs = require("node:fs");
        const path = require("node:path");

        const seedFile = ${builtins.toJSON "${seed}"};
        const dest = ${builtins.toJSON dest};
        const info = fs.lstatSync(dest, { throwIfNoEntry: false });

        if (!info) {
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.copyFileSync(seedFile, dest);
          fs.chmodSync(dest, 0o600);
        } else if (info.isFile()) {
          const hooks = JSON.parse(fs.readFileSync(seedFile, "utf8")).managed_hooks_path;
          const settings = JSON.parse(fs.readFileSync(dest, "utf8"));

          if (settings.managed_hooks_path !== hooks) {
            settings.managed_hooks_path = hooks;
            const temporary = dest + ".tmp";
            fs.writeFileSync(temporary, JSON.stringify(settings, null, 2) + "\n", { mode: 0o600 });
            fs.renameSync(temporary, dest);
          }
        }
      ''
    );

  # Create user desktop entries with nixGL wrappers for Nix-installed GUI apps.
  # The profile entries stay untouched; user entries take precedence by filename.
  home.activation.patchDesktopEntriesForNixGL = lib.hm.dag.entryAfter [ "installPackages" ] (
    nixbitsLib.ts ''
      const fs = require("node:fs");
      const path = require("node:path");

      const home = requireEnv("HOME");

      const sourceDir = path.join(home, ".nix-profile/share/applications");
      const targetDir = path.join(
        process.env.XDG_DATA_HOME || path.join(home, ".local/share"),
        "applications",
      );
      const marker = "# Generated by home-manager activation; edits will be replaced.\n";

      let variant = process.env.NIXGL_VARIANT;
      if (!variant) {
        let gpuInfo = "";
        try {
          gpuInfo = execFileSync("lspci", { encoding: "utf8" });
        } catch {
          // Use the same Intel fallback when lspci is unavailable.
        }
        if (/vga.*intel/i.test(gpuInfo)) variant = "nixGLIntel";
        else if (/vga.*(amd|radeon)/i.test(gpuInfo)) variant = "nixGLAMD";
        else {
          console.error("Could not detect Intel or AMD graphics, defaulting to nixGLIntel");
          variant = "nixGLIntel";
        }
      }
      if (variant !== "nixGLIntel" && variant !== "nixGLAMD") {
        throw new Error("Invalid NIXGL_VARIANT: " + variant);
      }

      function sourceFile(name: string): boolean {
        return fs.statSync(path.join(sourceDir, name), { throwIfNoEntry: false })?.isFile() ?? false;
      }

      function ownedOverride(file: string): boolean {
        const info = fs.lstatSync(file, { throwIfNoEntry: false });
        return info?.isFile() === true && fs.readFileSync(file, "utf8").startsWith(marker);
      }

      fs.mkdirSync(targetDir, { recursive: true });
      for (const name of fs.readdirSync(sourceDir)) {
        if (!name.endsWith(".desktop") || !sourceFile(name)) continue;
        const source = path.join(sourceDir, name);
        const target = path.join(targetDir, name);
        if (fs.lstatSync(target, { throwIfNoEntry: false }) && !ownedOverride(target)) {
          console.error("Skipping personal desktop entry: " + target);
          continue;
        }

        const content = marker + fs.readFileSync(source, "utf8").replace(
          /^Exec=(?:nixGLIntel |nixGLAMD )?/gm,
          "Exec=" + variant + " ",
        );
        writeFileAtomic(target, content, { mode: 0o644 });
      }

      for (const name of fs.readdirSync(targetDir)) {
        if (!name.endsWith(".desktop")) continue;
        const target = path.join(targetDir, name);
        if (ownedOverride(target) && !sourceFile(name)) fs.unlinkSync(target);
      }
    ''
  );

  # Keep rustup's default toolchain on the newest stable with every component: the default profile
  # (rustc, cargo, rust-std, rust-docs, rustfmt, clippy), rust-src and rust-analyzer for the editor,
  # llvm-tools for coverage and binutils. Projects pin their own toolchains through their flakes or
  # rust-toolchain.toml; this one serves everything else. rustup needs the network, so a failure
  # only warns instead of aborting the switch.
  #
  # Keep no other toolchain: rustup never uninstalls one, so every toolchain a rust-toolchain.toml
  # pinned would pile up, and rustup installs it again when a project asks for it. nixpkgs' rustup
  # rewrites the binaries it installs to reach its dynamic linker and ld-wrapper.sh. Builds before
  # nixpkgs e1155bd (2026-11-30) wrote fixed store paths, which the first garbage collection after a
  # flake update deletes: linking fails, later rustc itself. Newer builds go through links in
  # lib/rustlib/nix-support that rustup retargets on every run, but never convert an older
  # toolchain, and installing a stable that is already current changes nothing. So stable is
  # uninstalled too while it lacks those links. Links made by `rustup toolchain link` point at local
  # builds that rustup never rewrote, so they stay.
  home.activation.rustupStable = lib.hm.dag.entryAfter [ "installPackages" ] ''
    for t in "$HOME"/.rustup/toolchains/*; do
      name=''${t##*/}
      if [ -L "$t" ] || [ ! -d "$t" ]; then continue; fi
      if [ "$name" = "stable-${pkgs.stdenv.hostPlatform.config}" ] \
        && [ -L "$t/lib/rustlib/nix-support/rustup" ]; then continue; fi
      ${pkgs.rustup}/bin/rustup toolchain uninstall "$name" \
        || echo "warning: could not uninstall rustup toolchain $name" >&2
    done
    ${pkgs.rustup}/bin/rustup toolchain install stable --profile default \
      --component rust-src --component rust-analyzer --component llvm-tools \
      && ${pkgs.rustup}/bin/rustup default stable \
      || echo "warning: could not install or update rustup's stable toolchain" >&2
  '';

}
