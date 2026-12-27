{
  lib,
  stdenvNoCC,
  manotes,
  nodejs_24,
  pnpmConfigHook,
  esbuild,
  makeWrapper,
}:
stdenvNoCC.mkDerivation {
  pname = "bots";
  inherit (manotes) version src pnpmDeps;
  pnpmWorkspaces = [ "@manotes/client..." ];

  nativeBuildInputs = [
    nodejs_24
    manotes.pnpm
    pnpmConfigHook
    esbuild
    makeWrapper
  ];

  postPatch = ''
    mkdir -p packages/client/examples
    cp -R ${../packages/client/examples/bots} packages/client/examples/bots
  '';

  buildPhase = ''
    runHook preBuild
    pnpm exec vp run @manotes/client#build
    esbuild packages/client/examples/bots/cli.ts --bundle --platform=node --target=node24 --outfile=bots.cjs
    runHook postBuild
  '';

  installPhase = ''
    runHook preInstall
    install -Dm644 bots.cjs "$out/lib/bots.cjs"
    makeWrapper ${lib.getExe nodejs_24} "$out/bin/bots" --add-flags "$out/lib/bots.cjs"
    install -Dm644 LICENSE "$out/share/licenses/bots/LICENSE"
    runHook postInstall
  '';

  doInstallCheck = true;
  installCheckPhase = ''
    runHook preInstallCheck
    "$out/bin/bots" --help
    runHook postInstallCheck
  '';

  meta = {
    inherit (manotes.meta) homepage license platforms;
    description = "Manage Manotes bots and sync their instructions to AGENTS.md";
    mainProgram = "bots";
  };
}
