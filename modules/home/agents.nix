{
  config,
  lib,
  pkgs,
  ...
}:

let
  # OpenCode resolves a plugin entry as a module specifier and does not expand
  # "~", so the shared bridge has to be named by absolute path.
  opencodeConfig = pkgs.writeText "opencode.json" (
    lib.replaceStrings [ "@AGENTS_DIR@" ] [ "${config.home.homeDirectory}/.agents" ] (
      builtins.readFile ../../dotfiles/agents/.agents/clients/opencode/opencode.json.in
    )
  );

  skills = ../../dotfiles/agents/.agents/skills;

  # Codex skips a SKILL.md that is a symlink but follows a symlinked skill
  # directory, so each skill is linked whole instead of file by file.
  codexSkills = lib.mapAttrs' (
    name: _: lib.nameValuePair ".codex/skills/${name}" { source = skills + "/${name}"; }
  ) (lib.filterAttrs (_: type: type == "directory") (builtins.readDir skills));
in
{
  home.file = {
    # One maintained tree; recurse so local skills can coexist.
    ".agents" = {
      source = ../../dotfiles/agents/.agents;
      recursive = true;
    };
    # Client discovery paths share the same skills and hooks.
    ".codex/hooks.json".source = ../../dotfiles/agents/.agents/clients/codex/hooks.json;
    ".claude/skills" = {
      source = ../../dotfiles/agents/.agents/skills;
      recursive = true;
    };
    # Claude Code loads any ~/.claude/skills/<name> carrying a plugin manifest
    # as <name>@skills-dir, with no marketplace. Hooks live here instead of in
    # settings.json so that file stays writable and /model can save a default.
    ".claude/skills/agent-hooks" = {
      source = ../../dotfiles/agents/.agents/clients/claude/plugin;
      recursive = true;
    };
    # Same skills-dir plugin mechanism, but exposing language servers to
    # Claude Code's built-in LSP tool.
    ".claude/skills/lsp" = {
      source = ../../dotfiles/agents/.agents/clients/claude/lsp;
      recursive = true;
    };
    # OpenCode finds ~/.agents/skills on its own; only the plugin needs naming.
    ".config/opencode/opencode.json".source = opencodeConfig;
    # Vibe also discovers ~/.agents/skills directly. hooks.toml stays separate
    # from config.toml, which Vibe's own setup and settings keep writing.
    ".vibe/hooks.toml".source = ../../dotfiles/agents/.agents/clients/vibe/hooks.toml;
    # Muse Code also discovers ~/.agents/skills directly. settings.json stays
    # writable and points at this managed hooks file.
    ".config/muse/managed-hooks.json".source =
      ../../dotfiles/agents/.agents/clients/meta-muse-code/hooks.json;
    # One global instructions file under each client's own name. No client reads
    # ~/.agents/AGENTS.md, but it gives skills one path that names no client.
    ".claude/CLAUDE.md".source = ../../dotfiles/agents/.agents/AGENTS.md;
    ".codex/AGENTS.md".source = ../../dotfiles/agents/.agents/AGENTS.md;
    ".config/opencode/AGENTS.md".source = ../../dotfiles/agents/.agents/AGENTS.md;
    ".vibe/AGENTS.md".source = ../../dotfiles/agents/.agents/AGENTS.md;
    ".config/muse/AGENTS.md".source = ../../dotfiles/agents/.agents/AGENTS.md;
  }
  // codexSkills;
}
