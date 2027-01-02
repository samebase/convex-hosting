import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { parseEnv } from "node:util";
import { z } from "zod";
import type { Publisher } from "./upload.js";

/** The processes and network calls of the CLI. Tests pass fakes. */
export interface Cli {
  /** The app's directory, with `convex/` and `.env.local`. */
  cwd: string;
  /** The process environment. */
  env: Record<string, string | undefined>;
  /** Runs the app's `convex` CLI and captures its output. */
  convex: (args: string[]) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
  /** Runs the app's `convex` CLI with this process's standard streams; resolves with its exit code. */
  convexInherited: (args: string[]) => Promise<number>;
  /**
   * Runs a shell command in `cwd` with this process's environment and standard streams; resolves
   * with its exit code.
   */
  shell: (command: string) => Promise<number>;
  fetch: typeof fetch;
  /** Writes a line to standard error. */
  log: (message: string) => void;
}

/** The app's own Convex CLI, so the CLI version and the deployment settings match the app. */
function convexBin(cwd: string): string {
  const requireFromApp = createRequire(join(cwd, "package.json"));
  return join(dirname(requireFromApp.resolve("convex/package.json")), "bin", "main.js");
}

export const nodeCli: Cli = {
  cwd: process.cwd(),
  env: process.env,
  convex: (args) =>
    new Promise((resolve) => {
      execFile(
        process.execPath,
        [convexBin(process.cwd()), ...args],
        // A page of storage URLs can pass Node's default of 1 MiB.
        { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
        (error, stdout, stderr) => {
          const exitCode = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
          resolve({ exitCode, stdout, stderr });
        },
      );
    }),
  convexInherited: (args) =>
    exitCode(spawn(process.execPath, [convexBin(process.cwd()), ...args], { stdio: "inherit" })),
  shell: (command) => exitCode(spawn(command, { shell: true, stdio: "inherit" })),
  fetch: (input, init) => fetch(input, init),
  log: (message) => console.error(message),
};

/** The exit code of `child`, or its spawn error. */
function exitCode(child: ChildProcess): Promise<number> {
  return new Promise((resolve, reject) => {
    child.on("error", reject).on("close", (code) => resolve(code ?? 1));
  });
}

/**
 * The variables that the Convex CLI reads to select a deployment, in its order: the process
 * environment first, then `.env.local`, then `.env`.
 */
export function readConvexEnv(cli: Cli): Record<string, string | undefined> {
  const fromFile = (name: string) => {
    const path = join(cli.cwd, name);
    return existsSync(path) ? parseEnv(readFileSync(path, "utf8")) : {};
  };
  return { ...fromFile(".env"), ...fromFile(".env.local"), ...cli.env };
}

/** Use the same CLI selector for every call. A failed request never changes the target. */
export function loginConnection(
  cli: Cli,
  flags: string[],
): Pick<Publisher, "component" | "siteUrl"> {
  async function run(args: string[]) {
    const { exitCode, stdout, stderr } = await cli.convex(["run", ...args, ...flags]);
    if (exitCode !== 0) {
      throw new Error(stderr.trim() || stdout.trim() || `npx convex run exited with ${exitCode}.`);
    }
    return stdout.trim() === "" ? null : JSON.parse(stdout);
  }

  return {
    siteUrl: async () =>
      z.string().parse(await run(["--inline-query", "process.env.CONVEX_SITE_URL"])),
    async component(name) {
      const mount = ["--component", name];
      // Only this specific diagnostic confirms that a first install is needed.
      const { exitCode, stdout, stderr } = await cli.convex([
        "run",
        ...mount,
        "--inline-query",
        "null",
        ...flags,
      ]);
      if (exitCode !== 0) {
        const output = `${stderr}\n${stdout}`.trim();
        if (output.includes(`Component path "${name}" was not found.`)) return { missing: output };
        throw new Error(
          stderr.trim() || stdout.trim() || `npx convex run exited with ${exitCode}.`,
        );
      }
      return {
        run: (path, args) => run([...mount, path, JSON.stringify(args)]),
        query: (body) => run([...mount, "--inline-query", body]),
      };
    },
  };
}
