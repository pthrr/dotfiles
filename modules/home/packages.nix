{
  pkgs,
  inputs,
  ...
}:

let
  # Not in nixpkgs; consumed from upstream's own flake package output.
  # `task update` bumps it with the other flake inputs.
  monstar = inputs.monstar.packages.${pkgs.stdenv.hostPlatform.system}.default;
in
{
  home.packages =
    with pkgs;
    # Core utilities
    [
      coreutils
      findutils
      usbutils
      pciutils
      openssl
      unar
      unzip
      p7zip
      wget
      curl
      gnupg
      unixtools.xxd
      inotify-tools
    ]
    ++

      # Shell & terminal tools
      [
        vifm
        zellij
        tree
        viddy
        htop
        fzf
        ripgrep
        fd
        calcurse
        meli
        gnuplot
      ]
    ++

      # WM
      [
        wl-clipboard
        wlr-randr
        udiskie
        monstar
        # monstar (like ghostty itself) sets TERM=xterm-ghostty for its child;
        # neither Fedora's ncurses-term nor nixpkgs' ncurses register that name
        # (only the unrelated "ghostty" alias), so pull just the terminfo entry
        # rather than the ~1GB full ghostty package.
        ghostty.terminfo
      ]
    ++

      # Network & remote
      [
        sshpass
        rclone
        wireguard-tools
        gh
      ]
    ++

      # Fonts
      [
        dejavu_fonts
        fira-code
        jetbrains-mono
      ]
    ++

      # Build helpers
      [
        om4
        bear
        git-repo
      ]
    ++

      # Compilers & toolchains
      [
        zig
        zls
        # clangd for the C/C++ LSP.
        clang-tools
        rustup
        # Real binary over rustup's proxy of the same name: the proxy recurses
        # into itself when the active toolchain lacks the rust-analyzer component.
        (lib.hiPrio rust-analyzer)
        (agda.withPackages {
          pkgs = p: [
            p.cubical
            p.standard-library
          ];
          # The default bundles a GHC (~2.7G with docs) used only by `agda --compile`.
          ghc = null;
        })
        cornelis
      ]
    ++

      # JavaScript/TypeScript
      [
        # Shared harness hooks run TypeScript directly with Node.
        nodejs-slim
        pnpm
        typescript-language-server
        bash-language-server
        tree-sitter
      ]
    ++

      # Python tooling
      [
        pre-commit
        uv
        ty
        # python3Packages.jupyterlab
        cppman
        python3Packages.grip
      ]
    ++

      # Go tooling
      [
        go
        gopls
        delve
      ]
    ++

      # Nix tooling
      [
        nixd
      ]
    ++

      # AI tooling
      [
        claude-code
        codex
        antigravity-cli
        # Shared harness hooks lock state with flock.
        util-linux
      ]
    ++

      # Containers & Kubernetes
      # [ kind minikube helm k3s k3d crun envsubst ] ++

      # Build caching & debugging
      [
        mold
        sccache
        cargo-clean-all
        cargo-cache
        gdbgui
        rr
        hotspot
      ]
    ++

      # Hardware development
      [
        yosys
        verilator
        verible
        # bluespec yosys-bluespec
        icestorm
        svdtools
        svd2rust
        candle
        ngspice
        # pcb2gcode
        # sby
        nextpnrWithGui
        minicom
        picocom
        tio
      ]
    ++

      # WebAssembly
      #   [
      #     emscripten
      #     wasmtime
      #     wabt
      #   ]
      # ++

      # Document tools
      [
        typst
        tinymist
        pandoc
        poppler-utils
        graphviz
        tectonic
      ]
    ++

      # Language servers
      [
        marksman
        lua-language-server
      ]
    ++

      # Protocol buffers
      [
        protobuf
        protobufc
      ]
    ++

      # Data tools
      [
        jq
        fq
        sq
      ]
    ++

      # Formal verification
      [
        cue
        cuelsp
        cuetools
        mcrl2
        z3
        tlaplus
      ]
    ++

      # Image tools
      [
        nsxiv
        farbfeld
        libwebp
        netpbm
        potrace
      ]
    ++

      # Media/Audio
      [
        drumgizmo
        calf
      ]
    ++

      # Viewers & diff tools
      [
        difftastic
        sent
        zathura
      ]
    ++

      # Web browsers
      [
        # ladybird
        qutebrowser
      ]
    ++

      # Other
      [
        go-task
        wineWow64Packages.waylandFull
        ripes
      ]
    ++

      # Not available for arm64
      lib.optionals stdenv.hostPlatform.isx86_64 [
        nuxmv
        wolf-shaper
        x42-avldrums
        x42-plugins
        xyce-parallel
      ];
}
