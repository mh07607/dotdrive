# shell.nix — prerequisites for the playground CLI (pg) prerequisite checklist.
#
# `pg login` runs a first-use installer that wants these on PATH:
#   C linker (cc) · rustup (+ Rust nightly, rust-src) · cargo-pvm-contract ·
#   IPFS · wget
# The contract toolchain pieces are only needed for `--contracts` deploys —
# DotDrive deploys with --no-contracts — but the checklist asks for all of it.
#
# Usage:
#   cd /srv/repos/dotdrive/app
#   nix-shell --run "pg login"     # one-shot
#   # or: nix-shell, then pg drip / pg deploy --domain dotdrive-dev \
#   #      --signer phone --no-contracts
#
# pg itself is installed system-wide (configuration.nix → playground-cli.nix).
{ pkgs ? import (fetchTarball "https://channels.nixos.org/nixos-26.05/nixexprs.tar.xz") {} }:
pkgs.mkShell {
  packages = with pkgs; [
    # "C linker (cc)" — a real `cc` on PATH: gcc is often found only as `gcc`,
    # and clang pulls ~1 GB of lib — this tiny local derivation symlinks both.
    (pkgs.runCommandLocal "cc-bin" {} ''
      mkdir -p $out/bin
      ln -s ${pkgs.gcc}/bin/gcc $out/bin/cc
      ln -s ${pkgs.gcc}/bin/gcc $out/bin/gcc
    '')
    # "IPFS" — kubo installs the `ipfs` command.
    kubo
    # "rustup / Rust nightly / rust-src / cargo-pvm-contract" — the CLI drives
    # rustup itself; the repo's rust-toolchain.toml pins the chain contract tool.
    rustup
    wget
  ];
}
