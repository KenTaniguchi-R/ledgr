{
  lib,
  stdenv,
  nodejs_24,
  pnpm,
  fetchPnpmDeps,
  pnpmConfigHook,
  makeWrapper,
  autoPatchelfHook,
}:
let
  inherit (lib) fileset;
  pnpmInputs = [ ../package.json ../pnpm-lock.yaml ../pnpm-workspace.yaml ];
  source = files: fileset.toSource { root = ../.; fileset = fileset.unions files; };
  manifest = lib.importJSON ../package.json;
in
stdenv.mkDerivation {
  pname = "ledgr";
  inherit (manifest) version;

  src = source (pnpmInputs ++ [
    ../next.config.ts
    ../postcss.config.mjs
    ../tsconfig.json
    ../public
    ../scripts/migrate.mjs
    ../scripts/ensure-app-role.mjs
    ../scripts/ensure-secrets.sh
    (fileset.fileFilter (file: !(file.hasExt "test.ts" || file.hasExt "test.tsx")) ../src)
  ]);

  nativeBuildInputs = [ nodejs_24 pnpm pnpmConfigHook makeWrapper autoPatchelfHook ];
  buildInputs = [ stdenv.cc.cc.lib ];
  pnpmDeps = fetchPnpmDeps {
    pname = "ledgr";
    inherit (manifest) version;
    inherit pnpm;
    src = source pnpmInputs;
    fetcherVersion = 5;
    hash = "sha256-UdaHv41inNXwt+WGeci1UB2JXSf02C/3Cx7rj6EbTAw=";
  };

  NEXT_TELEMETRY_DISABLED = "1";
  buildPhase = ''
    runHook preBuild
    export LD_LIBRARY_PATH=${lib.makeLibraryPath [ stdenv.cc.cc.lib ]}
    pnpm build
    pnpm exec esbuild scripts/migrate.mjs scripts/ensure-app-role.mjs \
      --bundle --platform=node --target=node24 --format=esm --out-extension:.js=.mjs \
      --banner:js='import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' \
      --outdir=build/migrations
    runHook postBuild
  '';

  installPhase = ''
    runHook preInstall
    app="$out/lib/ledgr"
    mkdir -p "$app" "$out/bin" "$out/share/ledgr"
    cp -a .next/standalone/. "$app/"
    cp -r public "$app/"
    cp -r .next/static "$app/.next/"
    cp -r src/db/migrations "$app/"
    cp build/migrations/*.mjs "$app/migrations/"
    cp scripts/ensure-secrets.sh "$out/share/ledgr/"
    makeWrapper ${nodejs_24}/bin/node "$out/bin/ledgr" \
      --add-flags "$app/server.js" --set NEXT_TELEMETRY_DISABLED 1
    cat > "$out/bin/ledgr-migrate" <<EOF
    #!${stdenv.shell}
    set -e
    ${nodejs_24}/bin/node $app/migrations/migrate.mjs
    exec ${nodejs_24}/bin/node $app/migrations/ensure-app-role.mjs
    EOF
    chmod +x "$out/bin/ledgr-migrate"
    runHook postInstall
  '';

  meta = {
    description = "Self-hostable personal finance server";
    license = lib.licenses.agpl3Only;
    mainProgram = "ledgr";
    platforms = [ "x86_64-linux" ];
  };
}
