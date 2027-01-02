import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  getFunctionName,
  type FunctionArgs,
  type FunctionReference,
  type FunctionReturnType,
  type FunctionType,
} from "convex/server";
import { z } from "zod";
import {
  ASSETS_FORMAT,
  MARK_HEADER,
  MARK_PATH,
  type AssetFiles,
  type Assets,
} from "../client/manifest.js";
import { internal } from "../component/_generated/api.js";
import type { Config } from "../component/lib.js";
import type { Id } from "../component/_generated/dataModel.js";
import { readDist, type DistEntry, type HandlingOptions } from "./files.js";
import { buildAssetFiles } from "./manifest.js";
import { siteConfig } from "./site-config.js";

/**
 * The publisher's state folder at the project root, like Wrangler's `.wrangler/`. It holds its own
 * `.gitignore`, so git ignores it without a line in the app's ignore file.
 */
export const STATE_DIR = ".convex-hosting";

/** The file that the upload writes and the app's `convex/http.ts` imports. */
export const VERSION_FILE = join(STATE_DIR, "version.js");

/**
 * Entries per inline query that reads the storage URLs: 2,000 entries and their `_storage`
 * documents are 4,000 of the 32,000 documents a query may read, and about 300 KB of result.
 */
const URL_PAGE = 2000;

/** Files that the upload sends to storage at once. */
const UPLOAD_CONCURRENCY = 4;

/**
 * Files per page of uploads. A page's upload URLs are made together, and its entries are recorded
 * before the next page starts, so a retry after a crash reuses them.
 */
const UPLOAD_PAGE = 100;

/**
 * `npx convex run` passes the arguments on the command line, which Windows limits to 32,767
 * characters; `knownFiles` and `recordFiles` calls stay well below that. The component counts
 * what a call of this length reads and writes.
 */
const MAX_ARGUMENT_LENGTH = 8_000;

/** The two operations used on an installed component, scoped to its mount. */
export interface HostingComponent {
  /** Run an internal function by path and return the decoded value. */
  run(path: string, args: Record<string, unknown>): Promise<unknown>;
  /** Evaluate a read-only inline query body with ctx, as in convex run --inline-query. */
  query(body: string): Promise<unknown>;
}

export interface Publisher {
  cwd: string;
  log: (message: string) => void;
  fetch: typeof fetch;
  siteUrl(): Promise<string>;
  /** Only a confirmed missing mount permits a bootstrap push. Reject other failures. */
  component(name: string): Promise<HostingComponent | { missing: string }>;
}

export type UploadOptions = HandlingOptions & { dist: string; component: string };

async function runComponent<Ref extends FunctionReference<FunctionType, "internal">>(
  component: HostingComponent,
  ref: Ref,
  args: FunctionArgs<Ref>,
  result: z.ZodType<FunctionReturnType<Ref>>,
): Promise<FunctionReturnType<Ref>> {
  return result.parse(await component.run(getFunctionName(ref), args));
}

/** One push for an installed component. A fresh deployment needs a push to install it first. */
export async function uploadAndPush(
  publisher: Publisher,
  options: UploadOptions,
  versionId: string,
  push: () => Promise<void>,
) {
  const missing = await upload(publisher, options, versionId);
  if (missing !== undefined) publisher.log(notInstalledYet(options.component));
  await push();
  if (missing !== undefined) {
    await uploadAfterPush(publisher, options, versionId);
    await push();
  }
}

export async function finish(
  publisher: Publisher,
  versionId: string,
  site: Pick<Assets, "versionId" | "markToken"> = readVersionFile(publisher),
) {
  let url: string;
  try {
    url = await publisher.siteUrl();
  } catch (error) {
    // The push landed; only the report failed. Say so, because the site changed.
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Deployed version ${versionId}, but reading the site URL failed: ${message}`);
  }
  await markServedVersion(publisher, url, site);
  publisher.log(`Deployed version ${versionId} to ${url}.`);

  return { url, versionId };
}

export function notInstalledYet(component: string) {
  return `The component "${component}" is not installed yet. The push installs it, the upload runs after the push, and a second push serves the site.`;
}

/** The upload of a first install, after the push. The probe's output shows a mistyped `--component`. */
export async function uploadAfterPush(
  publisher: Publisher,
  options: UploadOptions,
  versionId: string,
) {
  const missing = await upload(publisher, options, versionId);
  if (missing !== undefined) throw new Error(notInstalledAfterPush(options.component, missing));
}

export function notInstalledAfterPush(component: string, probe: string) {
  return `The component "${component}" is not installed after the push.\n${probe}`;
}

/**
 * Uploads the built directory as version `versionId` and writes the version file with the site's files. When
 * the component is not installed yet, it writes a version file without files, which serves
 * nothing, so that the push that follows installs the component, and returns the probe's output.
 */
export async function upload(
  publisher: Publisher,
  options: UploadOptions,
  versionId: string,
): Promise<string | undefined> {
  const dist = resolve(publisher.cwd, options.dist);
  const { config, entries } = await readDist(dist, options, publisher.log);
  // The publisher sends it after the push; see `MARK_HEADER`.
  const markToken = randomUUID();
  const component = await publisher.component(options.component);
  if ("missing" in component) {
    writeVersionFile(publisher, {
      format: ASSETS_FORMAT,
      versionId,
      markToken,
      component: options.component,
      files: null,
    });
    return component.missing;
  }

  const generateUploadUrls = (count: number) =>
    runComponent(
      component,
      internal.lib.generateUploadUrls,
      { count },
      z.array(z.string()).length(count),
    );

  publisher.log(`Uploading version ${versionId}: ${entries.length} files.`);
  const [configUrl] = await generateUploadUrls(1);
  const configId = await store(
    publisher,
    configUrl,
    JSON.stringify(config),
    "application/json",
    "the config",
  );
  try {
    await runComponent(component, internal.lib.createVersion, { versionId, configId }, z.null());
  } catch (error) {
    // An instance of convex-hosting 0.3.x or of Convex's static-hosting has `generateUploadUrls`
    // but no `createVersion`, and the Convex CLI's message does not say what to do.
    if (
      error instanceof Error &&
      error.message.includes("Could not find function for 'lib:createVersion'")
    ) {
      throw new Error(
        `The component "${options.component}" has no lib:createVersion, so it is not ` +
          `convex-hosting 0.4 or later: it may be convex-hosting 0.3.x or Convex's ` +
          `static-hosting, whose data this version does not read. Mount convex-hosting under a ` +
          `new name, as https://github.com/samebase/convex-hosting/blob/main/docs/from-static-hosting.md says.`,
      );
    }
    throw error;
  }

  // Entries with the same bytes share one stored file.
  const groups = new Map<string, DistEntry[]>();
  for (const entry of entries) {
    groups.set(entry.sha256, [...(groups.get(entry.sha256) ?? []), entry]);
  }
  /** Sends the complete entries of stored files, in batches that fit a command line. */
  const record = async (stored: { sha256: string; storageId: Id<"_storage"> }[]) => {
    const complete = stored.flatMap(({ sha256, storageId }) =>
      (groups.get(sha256) ?? []).map(({ path, contentType }) => ({
        path,
        sha256,
        contentType,
        storageId,
      })),
    );
    for (const chunk of chunkByLength(complete)) {
      await runComponent(
        component,
        internal.lib.recordFiles,
        { versionId, entries: chunk },
        z.null(),
      );
    }
  };

  // Files that an entry of any version has keep their stored file.
  const known = new Set<string>();
  for (const sha256s of chunkByLength([...groups.keys()])) {
    const files = await runComponent(
      component,
      internal.lib.knownFiles,
      { sha256s },
      z.array(z.object({ sha256: z.string(), storageId: storageIdSchema })),
    );
    for (const { sha256 } of files) known.add(sha256);
    await record(files);
  }
  const unknown = [...groups.values()].filter((group) => !known.has(group[0].sha256));
  for (let start = 0; start < unknown.length; start += UPLOAD_PAGE) {
    const page = unknown.slice(start, start + UPLOAD_PAGE);
    const urls = await generateUploadUrls(page.length);
    const uploaded: { sha256: string; storageId: Id<"_storage"> }[] = [];
    let next = 0;
    const worker = async () => {
      while (next < page.length) {
        const index = next++;
        const [{ sha256, contentType, file }] = page[index];
        const storageId = await store(
          publisher,
          urls[index],
          readFileSync(file),
          contentType,
          file,
        );
        uploaded.push({ sha256, storageId });
      }
    };
    await Promise.all(Array.from({ length: UPLOAD_CONCURRENCY }, worker));
    await record(uploaded);
  }
  await runComponent(component, internal.lib.finishVersion, { versionId }, z.null());
  const files = await assetFiles(component, versionId, config, entries);
  writeVersionFile(publisher, {
    format: ASSETS_FORMAT,
    versionId,
    markToken,
    component: options.component,
    files,
  });
  publisher.log(`Uploaded version ${versionId} and wrote ${VERSION_FILE}.`);
  return undefined;
}

/**
 * The files of the site that serving reads: the storage URL of each entry, which only the
 * component can make, read with inline queries in the component, which work whatever release of
 * this package its functions are, and the deployment's `CONVEX_CLOUD_URL`, their origin.
 */
async function assetFiles(
  component: HostingComponent,
  versionId: string,
  config: Config,
  entries: DistEntry[],
): Promise<AssetFiles> {
  const urls = new Map<string, string>();
  let cloudUrl = "";
  let after = "";
  for (;;) {
    const page = z
      .object({
        cloudUrl: z.string(),
        files: z.array(z.tuple([z.string(), z.string().nullable()])),
      })
      .parse(
        await component.query(
          `const rows = await ctx.db.query("entries").withIndex("by_version_path", (q) => ` +
            `q.eq("versionId", ${JSON.stringify(versionId)}).gt("path", ${JSON.stringify(after)}))` +
            `.take(${URL_PAGE}); return { cloudUrl: process.env.CONVEX_CLOUD_URL, files: await ` +
            `Promise.all(rows.map(async (row) => [row.path, await ctx.storage.getUrl(row.storageId)])) };`,
        ),
      );
    cloudUrl = page.cloudUrl;
    for (const [path, url] of page.files) {
      if (url === null) {
        throw new Error(
          `The stored file of ${path} is gone, deleted by the age rule; run the deploy again.`,
        );
      }
      urls.set(path, url);
    }
    if (page.files.length < URL_PAGE) break;
    after = page.files[page.files.length - 1][0];
  }
  return buildAssetFiles(
    cloudUrl,
    siteConfig(config),
    entries.map(({ path, sha256, contentType }) => {
      const url = urls.get(path);
      if (url === undefined) throw new Error(`Version ${versionId} has no entry for ${path}.`);
      return { path, sha256, contentType, url };
    }),
  );
}

/** The line of the version file that holds the assets. */
const ASSETS_LINE = "export const assets = ";

/**
 * Writes the version file. The assets carry their type as JSDoc: Convex's default
 * `convex/tsconfig.json` sets `allowJs`, so tsc reads this file instead of the package's
 * declaration, and would infer `string` where `Assets` has a union of literals.
 */
function writeVersionFile(publisher: Publisher, assets: Assets) {
  writeStateFile(publisher, VERSION_FILE, versionFile(assets));
}

/** The text of a version file. */
export function versionFile(assets: Assets) {
  return (
    `/** @type {import("@samebase/convex-hosting").Assets} */\n` +
    `${ASSETS_LINE}${JSON.stringify(assets)};\n`
  );
}

/** The id and the mark token of the assets in the text of a version file. */
export function servedVersion(text: string): Pick<Assets, "versionId" | "markToken"> {
  const line = text.split("\n").find((text) => text.startsWith(ASSETS_LINE));
  if (line === undefined) throw new Error(`${VERSION_FILE} has no assets.`);
  return z
    .object({ versionId: z.string(), markToken: z.string() })
    .parse(JSON.parse(line.slice(ASSETS_LINE.length, -1)));
}

/** The same, of the version file that the upload wrote. */
function readVersionFile(publisher: Publisher) {
  return servedVersion(readFileSync(join(publisher.cwd, VERSION_FILE), "utf8"));
}

/**
 * Asks the code that the deployment serves to mark its version live, with the site's mark token,
 * which only the code of this deploy has. A failure deletes nothing: the versions live before stay
 * until a later deploy marks its own, so it is reported, and the deploy succeeds.
 */
async function markServedVersion(
  publisher: Publisher,
  url: string,
  site: Pick<Assets, "versionId" | "markToken">,
) {
  const later = `Version ${site.versionId} serves, and the next deploy deletes the files of the versions before it.`;
  let answer: unknown;
  try {
    // A redirect would carry the token to another origin, so it counts as other code answering.
    const response = await publisher.fetch(url + MARK_PATH, {
      method: "POST",
      headers: { [MARK_HEADER]: site.markToken },
      redirect: "manual",
    });
    // Other code answers the path with a page or a 404, which is no mark.
    answer = response.ok ? await response.json().catch(() => null) : null;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    publisher.log(
      `Asking the site to mark version ${site.versionId} live failed: ${message}. ${later}`,
    );
    return;
  }
  const parsed = z.object({ versionId: z.string(), result: z.string() }).safeParse(answer);
  if (!parsed.success || parsed.data.versionId !== site.versionId) {
    publisher.log(
      `The site did not answer as version ${site.versionId}, so its code is not this deploy's.`,
    );
    return;
  }
  const { result } = parsed.data;
  if (result === "superseded") {
    publisher.log(
      `Another version went live over ${site.versionId}, so a deploy overlapped this one; ${later}`,
    );
  } else if (result !== "marked" && result !== "live") {
    publisher.log(`Version ${site.versionId} could not be marked live: it is ${result}.`);
  }
}

/** Makes the state folder with its `.gitignore`, when that is absent. */
export function ignoreStateDir(cwd: string) {
  const gitignore = join(cwd, STATE_DIR, ".gitignore");
  if (existsSync(gitignore)) return;
  mkdirSync(join(cwd, STATE_DIR), { recursive: true });
  writeFileSync(gitignore, "*\n");
}

/**
 * Writes a file of the state folder, and the folder's `.gitignore` when it is absent. It writes a
 * temporary file and renames it, so a running `npx convex dev` never reads half a file.
 */
export function writeStateFile(publisher: { cwd: string }, path: string, body: string) {
  ignoreStateDir(publisher.cwd);
  writeFileSync(join(publisher.cwd, `${path}.tmp`), body);
  renameSync(join(publisher.cwd, `${path}.tmp`), join(publisher.cwd, path));
}

/** Stores one file through an upload URL and returns its storage id; `what` names it in errors. */
async function store(
  publisher: Publisher,
  url: string,
  body: string | Uint8Array<ArrayBuffer>,
  contentType: string | undefined,
  what: string,
): Promise<Id<"_storage">> {
  let response: Response;
  try {
    response = await publisher.fetch(url, {
      method: "POST",
      headers: contentType === undefined ? {} : { "Content-Type": contentType },
      body,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Storing ${what} failed: ${message}. Run the deploy again; the files already stored are reused.`,
    );
  }
  if (!response.ok) {
    throw new Error(`Storing ${what} failed with ${response.status}: ${await response.text()}`);
  }
  return z.object({ storageId: storageIdSchema }).parse(await response.json()).storageId;
}

/**
 * A storage id that an upload URL answers with, the documented source of an `Id<"_storage">`, or
 * that `knownFiles` returns. At runtime an id is a string, and its table exists only in its type,
 * so the narrowest honest check here is that it is a string; the `v.id("_storage")` validators of
 * `createVersion` and `recordFiles` check the table on the server.
 */
const storageIdSchema = z.custom<Id<"_storage">>((value) => typeof value === "string");

function chunkByLength<T>(items: T[]): T[][] {
  const chunks: T[][] = [];
  let chunk: T[] = [];
  let length = 0;
  for (const item of items) {
    const itemLength = JSON.stringify(item).length + 1;
    if (chunk.length > 0 && length + itemLength > MAX_ARGUMENT_LENGTH) {
      chunks.push(chunk);
      chunk = [];
      length = 0;
    }
    chunk.push(item);
    length += itemLength;
  }
  if (chunk.length > 0) chunks.push(chunk);
  return chunks;
}
