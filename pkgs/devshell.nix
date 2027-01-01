{ mkShell, nodejs_24, pnpm, postgresql_18 }:

mkShell {
  packages = [ nodejs_24 pnpm postgresql_18 ];
}
