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
      ]
    ++

      # Fonts
      [
        dejavu_fonts
        fira-code
        jetbrains-mono
      ]
    ++

      # Build systems
      [
        scons
        meson
        ninja
        bazelisk
        bmake
        om4
        bear
        buck2
        git-repo
        conan
        cmake
      ]
    ++

      # Compilers & toolchains
      [
        zig
        zls
        # clangd for the C/C++ LSP, plus clang-format/clang-tidy matching
        # the .clang-format and .clang-tidy wired up below.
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
        ruff
        uv
        ty
        # python3Packages.jupyterlab
        cppman
        python3Packages.grip
      ]
    ++

      # Go tooling
      # gotools carries goimports (the on-save formatter wired up in
      # nvim/init.lua); `go` itself only ships gofmt, which leaves imports alone.
      [
        go
        gopls
        gotools
        delve
        golangci-lint
      ]
    ++

      # Nix tooling
      [
        nixd
        nixfmt
      ]
    ++

      # AI tooling
      [
        claude-code
        codex
        opencode
        mistral-vibe
        muse-code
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
        cargo-sweep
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
        xyce-parallel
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
        typstyle
        pandoc
        poppler-utils
        graphviz
        tectonic
      ]
    ++

      # Formatters & linters
      [
        marksman
        tlafmt
        yamlfmt
        yamllint
        shfmt
        stylua
        lua-language-server
        cmake-format
        prettier
        biome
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
        nuxmv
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
        x42-avldrums
        x42-plugins
        wolf-shaper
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
      ];
}
