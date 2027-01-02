// Executed in a child process so Vite sees the app's working directory and deployment URL
// without mutating the environment of other resources running in the same Alchemy process.
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const app = createRequire(resolve("package.json"));
const { createBuilder }: typeof import("vite-plus") = await import(
  pathToFileURL(app.resolve("vite")).href
);
const builder = await createBuilder({ root: process.cwd() });
await builder.buildApp();
const { root, build } = builder.environments.client.config;
process.send?.(resolve(root, build.outDir));
