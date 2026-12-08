{
  description = "Reproducible RV64GC Linux kernel + BusyBox/Alpine micro-Nix layers for Linux-on-Chronolog";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-24.11";
  };

  outputs = { self, nixpkgs }:
    let
      system = "x86_64-linux";
      pkgs = import nixpkgs { inherit system; };
      rv64 = pkgs.pkgsCross.riscv64-musl;
    in {
      packages.${system} = {
        busybox-riscv64 = rv64.pkgsStatic.busybox;
        linux-riscv64 = rv64.linuxPackages_6_6.kernel;
        default = pkgs.symlinkJoin {
          name = "chronolog-os-rv64gc-layer";
          paths = [ rv64.pkgsStatic.busybox ];
        };
      };
    };
}
