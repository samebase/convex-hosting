import { copyFileSync } from "node:fs";
import { build } from "esbuild";

// Copies the hand-written declaration files next to the generated ones. tsc emits declarations
// for .ts sources only, and the module declarations must be script files (a wildcard module name is
// only allowed in an ambient context), so they cannot be .ts sources.
for (const name of ["types", "version-module"]) {
  copyFileSync(`src/client/${name}.d.ts`, `dist/client/${name}.d.ts`);
}

// Bundle the CLI's private SDK. Standalone apps shouldn't need Alchemy's optional peers or
// nested preview tarballs. The component keeps the individual modules emitted by tsc.
await build({
  entryPoints: ["src/cli/index.ts"],
  outfile: "dist/cli/index.js",
  platform: "node",
  target: "node22",
  format: "esm",
  bundle: true,
  external: ["convex", "ignore", "mime", "zod"],
  sourcemap: true,
  sourcesContent: false,
});
copyFileSync("node_modules/effect/LICENSE", "dist/cli/LICENSE-effect");
