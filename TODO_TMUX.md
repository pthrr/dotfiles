# TODO: replace zellij with Rex

Rex (Superlogical, built on libghostty) is a terminal emulator and multiplexer in one app, so it would replace foot and
zellij together. As of 2026-12-22 its desktop client runs on macOS only; the Linux client is planned for 2027. Until it
ships, keep zellij.

## Wait for

- [ ] A Linux desktop client that runs on Wayland (sway)
- [ ] The license and commercialization plan, due before the stable release; Rex itself is closed source

## Check once the Linux client is out

- [ ] `Ctrl g` as a prefix, every other key going to the program: `rex.bind("ctrl+g>…", …)`
- [ ] Repeated resize with `H` `J` `K` `L` until `Esc`: `pane.resize` in an exclusive key mode
- [ ] Toggle the focused pane fullscreen (`Ctrl g` `z`): not documented
- [ ] Scroll and search: the vim-style copy mode with `/`, `?` and `y`
- [ ] Mouse selection copies to the Wayland clipboard (`wl-copy` today)
- [ ] Sessions survive closing the app; after a server restart the layout returns, programs do not
- [ ] The `ide` layout (a 70% main pane over two panes) as a Lua action
- [ ] The `viddy -n 2 lst` folder tree as a non-terminal block (Block SDK)

## Port

- [ ] `dotfiles/zellij/.config/zellij/config.kdl` and `layouts/ide.kdl` to `~/.config/rex/init.lua`
- [ ] Drop foot and zellij
- [ ] Rewrite `docs/ZELLIJ.md` as the Rex keymap
