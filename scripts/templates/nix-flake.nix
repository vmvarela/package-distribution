# gh-distribution dynamic Nix receiver
{
  description = "Distributed native packages";
  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
  outputs = { self, nixpkgs }:
    let
      lib = nixpkgs.lib;
      systems = [ "x86_64-linux" "aarch64-linux" "x86_64-darwin" "aarch64-darwin" ];
      dirs = if builtins.pathExists ./pkgs then builtins.readDir ./pkgs else {};
      pkgDir = name: ./pkgs + "/${name}";
      versions = name: lib.importJSON (pkgDir name + "/versions.json");
      available = lib.filterAttrs (name: kind:
        kind == "directory" &&
        builtins.match "[A-Za-z0-9][A-Za-z0-9._-]*" name != null &&
        builtins.pathExists (pkgDir name + "/versions.json")) dirs;
      packagesFor = pkgs:
        let
          system = pkgs.stdenvNoCC.hostPlatform.system;
          native = name:
            let info = (versions name).${system};
            in pkgs.stdenvNoCC.mkDerivation {
              pname = name;
              inherit (info) version;
              src = pkgs.fetchurl { inherit (info) url sha256; };
              dontUnpack = true;
              dontConfigure = true;
              dontBuild = true;
              dontStrip = true;
              dontPatchELF = true;
              dontFixup = pkgs.stdenvNoCC.hostPlatform.isLinux;
              installPhase = ''
                runHook preInstall
                install -Dm755 "$src" "$out/bin/${name}"
                runHook postInstall
              '';
              meta = {
                mainProgram = name;
                platforms = builtins.attrNames (versions name);
                sourceProvenance = with lib.sourceTypes; [ binaryNativeCode ];
              };
            };
        in lib.mapAttrs (name: _:
          if builtins.pathExists (pkgDir name + "/package.nix")
          then pkgs.callPackage (pkgDir name + "/package.nix") {}
          else native name
        ) (lib.filterAttrs (name: _: builtins.hasAttr system (versions name)) available);
    in {
      packages = lib.genAttrs systems (system:
        let packages = packagesFor nixpkgs.legacyPackages.${system};
        in packages // lib.optionalAttrs (packages ? sql-pipe && !(packages ? default)) {
          default = packages.sql-pipe;
        });
      overlays.default = final: _prev: packagesFor final;
    };
}

