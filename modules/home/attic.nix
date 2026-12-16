{
  pkgs,
  ...
}:

# The server's Nix binary cache `lan` (attic). nix.conf pulls from it; this
# pushes every path the local store gains. The trusted networks and the VPN
# push without a token: the server's nginx adds it.
{
  xdg.configFile."attic/config.toml".text = ''
    default-server = "lan"

    [servers.lan]
    endpoint = "http://attic.home.arpa"
  '';

  systemd.user.services.attic-watch-store = {
    Unit.Description = "Push new Nix store paths to the server's attic cache";
    Service = {
      ExecStart = "${pkgs.attic-client}/bin/attic watch-store lan:lan";
      # Away from home without the VPN the cache is unreachable; try again.
      Restart = "always";
      RestartSec = "60";
    };
    Install.WantedBy = [ "default.target" ];
  };
}
