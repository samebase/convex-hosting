import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { AssetConfigSchema } from "../workers-sdk/packages/workers-shared/utils/types.js";
import type { Cli } from "./convex.js";
import { selectDeployment, type Deployment, type Destination } from "./deployment.js";
import {
  STATE_DIR,
  finish,
  notInstalledYet,
  upload,
  uploadAfterPush,
  uploadAndPush,
  writeStateFile,
  type UploadOptions,
} from "./upload.js";

export { VERSION_FILE } from "./upload.js";

const USAGE = `Usage:
  convex-hosting deploy --dist <dir> [options]
      Runs the build, if any, stores the site files, and pushes the functions. The push switches
      the site.
      Prints the site URL, and appends url=<site URL> to $GITHUB_OUTPUT when it is set.

Options:
  --build "<command>"           runs before the files are stored; a site with no build omits it
  --dev                         the development deployment of this checkout, instead of production
  --preview-name <name>         the preview deployment with this name, instead of production
  --html-handling <value>       auto-trailing-slash (default), force-trailing-slash,
                                drop-trailing-slash, or none
  --not-found-handling <value>  none (default), single-page-application, or 404-page
  --component <name>            the component instance (default: hosting)
  -h, --help                    this text`;

/**
 * The inner `upload` of a first install writes this file when the component is not installed yet.
 * `deploy` then uploads after the push.
 */
const FIRST_INSTALL_MARKER = join(STATE_DIR, "first-install");

const htmlHandlingSchema = AssetConfigSchema.shape.html_handling.unwrap();
const notFoundHandlingSchema = AssetConfigSchema.shape.not_found_handling.unwrap();

type Options = UploadOptions & { destination: Destination };
type Command =
  | { name: "help" }
  | { name: "deploy"; build: string | undefined; options: Options }
  | { name: "upload"; versionId: string; options: Options };

function parseCommand(args: string[]): Command {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: {
      build: { type: "string" },
      dist: { type: "string" },
      dev: { type: "boolean", default: false },
      "preview-name": { type: "string" },
      "html-handling": { type: "string", default: "auto-trailing-slash" },
      "not-found-handling": { type: "string", default: "none" },
      component: { type: "string", default: "hosting" },
      "version-id": { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (args.length === 0 || values.help) return { name: "help" };
  const [name, ...rest] = positionals;
  if ((name !== "deploy" && name !== "upload") || rest.length > 0) throw new Error(USAGE);
  if (values.dist === undefined) throw new Error(`--dist is required.\n\n${USAGE}`);
  if (values.dev && values["preview-name"] !== undefined) {
    throw new Error("--dev and --preview-name exclude each other.");
  }
  const htmlHandling = htmlHandlingSchema.safeParse(values["html-handling"]);
  if (!htmlHandling.success) {
    throw new Error(`--html-handling must be one of: ${htmlHandlingSchema.options.join(", ")}.`);
  }
  const notFoundHandling = notFoundHandlingSchema.safeParse(values["not-found-handling"]);
  if (!notFoundHandling.success) {
    throw new Error(
      `--not-found-handling must be one of: ${notFoundHandlingSchema.options.join(", ")}.`,
    );
  }
  const options: Options = {
    dist: values.dist,
    html_handling: htmlHandling.data,
    not_found_handling: notFoundHandling.data,
    component: values.component,
    destination: values.dev
      ? { kind: "dev" }
      : values["preview-name"] === undefined
        ? { kind: "production" }
        : { kind: "preview", name: values["preview-name"] },
  };
  // `upload` is the step that `deploy` runs inside `npx convex deploy --cmd`, after the build.
  if (name === "upload") {
    if (values["version-id"] === undefined || values.build !== undefined || values.dev) {
      throw new Error(USAGE);
    }
    return { name, versionId: values["version-id"], options };
  }
  if (values["version-id"] !== undefined) throw new Error(USAGE);
  return { name, build: values.build, options };
}

/** Runs one `convex-hosting` command and returns the exit code. */
export async function main(args: string[], cli: Cli): Promise<number> {
  try {
    const command = parseCommand(args);
    if (command.name === "help") {
      cli.log(USAGE);
    } else if (command.name === "deploy") {
      await deploy(cli, command.options, command.build);
    } else {
      await uploadInsideDeploy(cli, command.options, command.versionId);
    }
    return 0;
  } catch (error) {
    cli.log(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

/** Quotes one argument of the `--cmd` that `npx convex deploy` runs in a shell. */
function quote(arg: string): string {
  return process.platform === "win32" ? `"${arg}"` : `'${arg.replaceAll("'", `'\\''`)}'`;
}

/**
 * Builds, uploads, writes the version file, and pushes. The push is the switch. Then it asks the
 * served code to mark its version live, and reports the site URL, for a person and, through
 * `$GITHUB_OUTPUT`, for the next step of a GitHub Actions job.
 */
async function deploy(cli: Cli, options: Options, build: string | undefined) {
  const target = selectDeployment(cli, options.destination);
  const versionId = randomUUID();
  if (options.destination.kind === "dev") {
    await deployDev(cli, options, target, versionId, build);
  } else {
    await deployWithConvexDeploy(cli, options, target, versionId, build);
  }
  const { url } = await finish(target, versionId);
  if (cli.env.GITHUB_OUTPUT) appendFileSync(cli.env.GITHUB_OUTPUT, `url=${url}\n`);
}

/**
 * The development deployment, in one process. The build, if any, runs as a child of this process
 * in the project directory: the framework reads the deployment's URL from `.env.local` itself (Vite
 * reads `VITE_CONVEX_URL`). Then the upload runs here, and `npx convex run --push` pushes, with an inline
 * query at the app's root, which exists before the push installs the component. It works whether
 * or not `npx convex dev` runs; `npx convex dev --once` refuses while it runs a local deployment's
 * backend. A first install pushes, uploads, and pushes again.
 */
async function deployDev(
  cli: Cli,
  options: Options,
  target: Deployment,
  versionId: string,
  build: string | undefined,
) {
  if (build !== undefined) {
    const buildExitCode = await cli.shell(build);
    if (buildExitCode !== 0) throw new Error(`The build failed with exit code ${buildExitCode}.`);
  }

  await uploadAndPush(target, options, versionId, () => pushDev(cli));
}

async function pushDev(cli: Cli) {
  const exitCode = await cli.convexInherited(["run", "--push", "--inline-query", "null"]);
  if (exitCode !== 0) throw new Error(`npx convex run --push failed with exit code ${exitCode}.`);
}

/**
 * Production or a preview: the build, if any, and the upload run inside `npx convex deploy --cmd`.
 * A first install uploads after that push and pushes again with `npx convex deploy`.
 */
async function deployWithConvexDeploy(
  cli: Cli,
  options: Options,
  target: Deployment,
  versionId: string,
  build: string | undefined,
) {
  const marker = join(cli.cwd, FIRST_INSTALL_MARKER);
  rmSync(marker, { force: true });
  const innerUpload = [
    process.execPath,
    fileURLToPath(new URL("./index.js", import.meta.url)),
    "upload",
    "--dist",
    options.dist,
    "--version-id",
    versionId,
    "--html-handling",
    options.html_handling,
    "--not-found-handling",
    options.not_found_handling,
    "--component",
    options.component,
    ...target.flags,
  ]
    .map(quote)
    .join(" ");

  // The build and the upload run in the project directory; a build must not change directory.
  const exitCode = await cli.convexInherited([
    "deploy",
    "--cmd",
    build === undefined ? innerUpload : `${build} && ${innerUpload}`,
    ...target.flags,
  ]);
  const firstInstall = existsSync(marker);
  rmSync(marker, { force: true });
  if (exitCode !== 0) throw new Error(`npx convex deploy failed with exit code ${exitCode}.`);
  if (firstInstall) {
    await uploadAfterPush(target, options, versionId);
    const again = await cli.convexInherited(["deploy", ...target.flags]);
    if (again !== 0) throw new Error(`npx convex deploy failed with exit code ${again}.`);
  }
}

/** The upload inside `npx convex deploy --cmd`. On a first install, `deploy` uploads after the push. */
async function uploadInsideDeploy(cli: Cli, options: Options, versionId: string) {
  const publisher = selectDeployment(cli, options.destination);
  if ((await upload(publisher, options, versionId)) !== undefined) {
    writeStateFile(cli, FIRST_INSTALL_MARKER, "");
    cli.log(notInstalledYet(options.component));
  }
}
