import { fork } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { hashDirectory } from "alchemy/Command/Memo";
import * as Effect from "effect/Effect";
import { ignoreStateDir, STATE_DIR, writeStateFile, type UploadOptions } from "../cli/upload.js";

export interface ViteOptions {
  /** Component mount name, as in app.use(hosting). Defaults to hosting. */
  component?: string;
  htmlHandling?: UploadOptions["html_handling"];
  notFoundHandling?: UploadOptions["not_found_handling"];
}

/** Vite exposes these variables in the client. The selected deployment always wins. */
function clientEnv(url: string) {
  const variables = Object.keys(process.env)
    .filter((key) => key.startsWith("VITE_") && key !== "VITE_CONVEX_URL")
    .sort()
    .map((key) => [key, process.env[key]]);
  return { ...Object.fromEntries(variables), VITE_CONVEX_URL: url };
}

/** Where a build notes its revision and its directory, one per line. */
const BUILD_FILE = join(STATE_DIR, "build");

/** One per process: the plan and the apply of a deploy name the same revision. */
const run = randomUUID();

/** Notes that the build of `revision` is in `directory`. */
export function recordBuild(rootDir: string, revision: string, directory: string) {
  writeStateFile({ cwd: rootDir }, BUILD_FILE, revision + "\n" + directory + "\n");
}

/** The revision of the build on this disk, when it was made from `inputs`. */
function builtRevision(rootDir: string, inputs: string) {
  const file = join(rootDir, BUILD_FILE);
  if (!existsSync(file)) return undefined;
  const [revision = "", directory = ""] = readFileSync(file, "utf8").split("\n");
  return revision.split(":")[0] === inputs && existsSync(directory) ? revision : undefined;
}

/**
 * The revision of the site: a hash of everything it is built from, and which
 * build of it is on this disk. The hash covers the project and its lockfile,
 * the ignored env files that Vite also reads, the client's variables and the
 * options. The version file must stay out of it, because a deploy writes it.
 *
 * The functions can import the build, such as a server entry, so they are
 * bundled from this disk. A checkout without the build gets a new revision,
 * which builds the site before the functions are pushed.
 */
export const revisionOf = Effect.fn(function* (
  rootDir: string,
  url: string,
  options: ViteOptions,
  dataRevision?: string,
) {
  yield* Effect.sync(() => ignoreStateDir(rootDir));
  const project = yield* hashDirectory({ cwd: rootDir });
  const envFiles = yield* hashDirectory({
    cwd: rootDir,
    memo: {
      include: [".env", ".env.local", ".env.production", ".env.production.local"],
      exclude: [],
      lockfile: false,
    },
  });
  const inputs = createHash("sha256")
    .update(
      JSON.stringify([
        project,
        envFiles,
        clientEnv(url),
        options.component,
        options.htmlHandling,
        options.notFoundHandling,
        // A reset backend at the same URL no longer has the uploaded files.
        ...(dataRevision === undefined ? [] : [dataRevision]),
      ]),
    )
    .digest("hex");
  return builtRevision(rootDir, inputs) ?? inputs + ":" + run;
});

export function build(cwd: string, url: string, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    // A Vite plugin runs arbitrary app code. Only forward the build environment.
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([name]) =>
        /^(PATH|HOME|USERPROFILE|SYSTEMROOT|TEMP|TMP|TMPDIR|CI|LANG)$/i.test(name),
      ),
    );
    const child = fork(new URL("./build.js", import.meta.url), [], {
      cwd,
      env: { ...env, ...clientEnv(url) },
      execArgv: [],
      signal,
    });
    let directory: string | undefined;
    child.on("message", (message) => {
      if (typeof message === "string") directory = message;
    });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0 && directory) resolve(directory);
      else reject(new Error("Vite did not produce a client directory (exit " + code + ")."));
    });
  });
}
