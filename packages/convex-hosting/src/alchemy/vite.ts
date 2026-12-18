import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { hashDirectory } from "alchemy/Command/Memo";
import * as Effect from "effect/Effect";
import { ignoreStateDir, type UploadOptions } from "../cli/upload.js";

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

/**
 * A hash of everything the site is built from: the project and its lockfile,
 * the ignored env files that Vite also reads, the client's variables and the
 * options. The version file must stay out of it, because a deploy writes it.
 */
export const revisionOf = Effect.fn(function* (rootDir: string, url: string, options: ViteOptions) {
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
  return createHash("sha256")
    .update(
      JSON.stringify([
        project,
        envFiles,
        clientEnv(url),
        options.component,
        options.htmlHandling,
        options.notFoundHandling,
      ]),
    )
    .digest("hex");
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
