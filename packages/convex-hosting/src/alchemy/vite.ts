import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { hashDirectory, type MemoOptions } from "alchemy/Command/Memo";
import * as Effect from "effect/Effect";
import type { PublishOptions } from "../publish.js";

export type ViteProps = Pick<PublishOptions, "component" | "htmlHandling" | "notFoundHandling"> & {
  /** The cloud deployment that already belongs to the app. */
  deployment: { deploymentName: string; url: string };
  /** App root, relative to the stack. */
  rootDir?: string;
  /** Source files that affect the build or functions, including the lockfile. */
  memo?: MemoOptions | false;
};

/** Vite exposes these variables in the client. The selected deployment always wins. */
function clientEnv(url: string) {
  const variables = Object.keys(process.env)
    .filter((key) => key.startsWith("VITE_") && key !== "VITE_CONVEX_URL")
    .sort()
    .map((key) => [key, process.env[key]]);
  return { ...Object.fromEntries(variables), VITE_CONVEX_URL: url };
}

export const fingerprint = Effect.fn(function* (props: ViteProps) {
  const { deployment, rootDir = ".", component, htmlHandling, notFoundHandling, memo } = props;
  // Hosting's generated file contains a fresh token on each publish. It cannot be a build input.
  const files =
    memo === false
      ? undefined
      : yield* hashDirectory({
          cwd: rootDir,
          memo: {
            include: ["!(.convex-hosting|dist)", "!(.convex-hosting|dist)/**"],
            lockfile: true,
            ...memo,
          },
        });
  // Vite reads these files even when they are ignored by Git.
  const envFiles =
    memo === false
      ? undefined
      : yield* hashDirectory({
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
        files,
        envFiles,
        deployment.deploymentName,
        clientEnv(deployment.url),
        rootDir,
        component,
        htmlHandling,
        notFoundHandling,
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
