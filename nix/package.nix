{
  lib,
  stdenv,
  nodejs_24,
  pnpm_10,
  fetchPnpmDeps,
  pnpmConfigHook,
  python3,
  makeWrapper,
  cctools,
}:
let
  nodejs = nodejs_24;
  # Keep the dependency store format stable even when a consumer follows another nixpkgs.
  pnpm = pnpm_10.override {
    inherit nodejs;
    version = "10.33.0";
    hash = "sha256-v8wby60nmxOlFsRGp1s8WLaQS0XVehlRQRAV5Qt1GoA=";
  };
in
stdenv.mkDerivation (finalAttrs: {
  pname = "manotes";
  version = (lib.importJSON ../apps/cli/package.json).version;

  src = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.unions [
      ../LICENSE
      ../package.json
      ../pnpm-lock.yaml
      ../pnpm-workspace.yaml
      ../patches
      ../tsconfig.base.json
      ../apps/cli/package.json
      ../apps/cli/bin
      ../apps/cli/src
      ../apps/cli/vite.config.ts
      ../apps/cli/tsconfig.json
      ../packages/model/package.json
      ../packages/model/tsconfig.json
      ../packages/model/vite.config.ts
      ../packages/model/src
      ../packages/api/package.json
      ../packages/api/tsconfig.json
      ../packages/api/vite.config.ts
      ../packages/api/src
      ../packages/client/package.json
      ../packages/client/tsconfig.json
      ../packages/client/vite.config.ts
      ../packages/client/src
      ../packages/effect-db-sqlite/package.json
      ../packages/effect-db-sqlite/tsconfig.json
      ../packages/effect-db-sqlite/vite.config.ts
      ../packages/effect-db-sqlite/src
      ../packages/effect-qb-sqlite/package.json
      ../packages/effect-qb-sqlite/tsconfig.json
      ../packages/effect-qb-sqlite/vite.config.ts
      ../packages/effect-qb-sqlite/src
      ../packages/shared/package.json
      ../packages/shared/tsconfig.json
      ../packages/shared/vite.config.ts
      ../packages/shared/src
    ];
  };

  pnpmWorkspaces = [ "@manotes/cli..." ];
  passthru.pnpm = pnpm;
  pnpmDeps = fetchPnpmDeps {
    inherit (finalAttrs) pname version src pnpmWorkspaces;
    inherit pnpm;
    fetcherVersion = 3;
    hash = "sha256-lC5hYhbHlp0lVJVFr6ZNOGe3LSHzMi7i7T8WNZO68y4=";
  };

  nativeBuildInputs = [
    nodejs
    pnpm
    pnpmConfigHook
    python3
    makeWrapper
  ] ++ lib.optionals stdenv.hostPlatform.isDarwin [ cctools ];

  # Compile native devDependencies (e.g. better-sqlite3 in @manotes/shared) without downloading headers or prebuilds.
  npm_config_nodedir = nodejs;
  npm_config_build_from_source = "true";

  buildPhase = ''
    runHook preBuild
    pnpm --filter @manotes/effect-db-sqlite build
    pnpm exec vp run @manotes/shared#build
    pnpm exec vp run @manotes/client#build
    pnpm --filter @manotes/cli build
    runHook postBuild
  '';

  installPhase = ''
    runHook preInstall

    # Enable lockfile-based deployment for this command without changing workspace linking in development.
    pnpm --filter @manotes/cli --offline --config.inject-workspace-packages=true \
      deploy --prod --ignore-scripts "$out/lib/manotes"
    makeWrapper ${lib.getExe nodejs} "$out/bin/manotes" \
      --add-flags "$out/lib/manotes/bin/manotes.mjs"
    install -Dm644 LICENSE "$out/share/licenses/manotes/LICENSE"

    runHook postInstall
  '';

  # Avoid invoking strip on every file in the vendored JavaScript dependency tree.
  dontStrip = true;

  doInstallCheck = true;
  installCheckPhase = ''
    runHook preInstallCheck
    ${lib.getExe nodejs} ${./smoke.mjs} "$out/bin/manotes"
    runHook postInstallCheck
  '';

  meta = {
    description = "Thin encrypted-relay CLI for Manotes";
    homepage = "https://github.com/klapacz/manotes";
    license = lib.licenses.mit;
    mainProgram = "manotes";
    platforms = [ "aarch64-darwin" "aarch64-linux" "x86_64-linux" ];
  };
})
