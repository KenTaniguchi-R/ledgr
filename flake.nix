{
  description = "Ledgr personal finance server";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/0a961f2ba865a8881a7689536f72d7a37a9b0c9b";

  outputs = { self, nixpkgs }:
    let
      system = "x86_64-linux";
      pkgs = import nixpkgs { inherit system; overlays = [ self.overlays.default ]; };
    in {
      overlays.default = final: prev: {
        ledgr = final.callPackage ./pkgs/ledgr.nix {
          pnpm = prev.pnpm_10.override { nodejs-slim = final.nodejs-slim_24; };
        };
      };
      packages.${system} = { inherit (pkgs) ledgr; default = pkgs.ledgr; };
      devShells.${system}.default = pkgs.callPackage ./pkgs/devshell.nix {
        pnpm = pkgs.pnpm_10.override { nodejs-slim = pkgs.nodejs-slim_24; };
      };
      nixosModules.default = { lib, pkgs, ... }: {
        imports = [ ./nixos/ledgr.nix ];
        services.ledgr.package = lib.mkDefault self.packages.${pkgs.stdenv.hostPlatform.system}.ledgr;
      };
      checks.${system}.ledgr-service = import ./nixos/tests/ledgr.nix {
        inherit pkgs;
        module = self.nixosModules.default;
      };
    };
}
