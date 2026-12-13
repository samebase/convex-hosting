import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { finish, uploadAndPush, type HostingComponent, type UploadOptions } from "./cli/upload.js";
import { AssetConfigSchema } from "./workers-sdk/packages/workers-shared/utils/types.js";

export type { HostingComponent } from "./cli/upload.js";

/** A deploy tool binds all three operations to the same Convex deployment. */
export interface HostingDeployment {
  /**
   * Look up the mounted component. Return { missing: reason } only for confirmed absence.
   * Throw on any other error. The lookup runs again after installing the component.
   */
  component(name: string): Promise<HostingComponent | { missing: string }>;
  /**
   * Bundle the app with the version file just written and wait for the push to commit.
   * A first install calls this twice. Each call must read the current file.
   */
  push(): Promise<void>;
  /** Read the serving origin of the deployment, including any custom domain override. */
  siteUrl(): Promise<string>;
}

export interface PublishOptions {
  /** App directory with convex/http.ts. Defaults to the current working directory. */
  cwd?: string;
  /** Built static assets, relative to cwd or absolute. */
  directory: string;
  /** Component mount name, as in app.use(hosting). Defaults to hosting. */
  component?: string;
  htmlHandling?: UploadOptions["html_handling"];
  notFoundHandling?: UploadOptions["not_found_handling"];
  deployment: HostingDeployment;
  /** Cancel uploads and the HTTP request that marks the served version. */
  signal?: AbortSignal;
  /** Progress and cleanup warnings. Defaults to standard error. */
  log?: (message: string) => void;
}

/** The CLI, standalone publisher and Alchemy adapter use the same upload format. */
export function publication(
  options: Omit<PublishOptions, "deployment"> & { deployment: Omit<HostingDeployment, "push"> },
) {
  if (!options.directory) throw new Error("A built assets directory is required.");
  const { deployment, signal } = options;
  signal?.throwIfAborted();
  const publisher = {
    cwd: resolve(options.cwd ?? "."),
    log: options.log ?? ((message: string) => console.error(message)),
    fetch: (input: RequestInfo | URL, init?: RequestInit) =>
      globalThis.fetch(input, { ...init, signal: signal ?? init?.signal }),
    component: (name: string) => deployment.component(name),
  };
  const uploadOptions: UploadOptions = {
    dist: options.directory,
    component: options.component ?? "hosting",
    html_handling: AssetConfigSchema.shape.html_handling
      .unwrap()
      .parse(options.htmlHandling ?? "auto-trailing-slash"),
    not_found_handling: AssetConfigSchema.shape.not_found_handling
      .unwrap()
      .parse(options.notFoundHandling ?? "none"),
  };
  return { publisher, uploadOptions };
}

/**
 * Publish an already built site. The caller owns the build, credentials and code push.
 * Serialize publishes per deployment and per checkout. A failed push stops the publish.
 * Only the code answering at the site URL can mark a version live for collection.
 */
export async function publish(options: PublishOptions) {
  const { deployment, signal } = options;
  const { publisher, uploadOptions } = publication(options);
  const versionId = randomUUID();
  await uploadAndPush(publisher, uploadOptions, versionId, () => {
    signal?.throwIfAborted();
    return deployment.push();
  });
  signal?.throwIfAborted();
  return finish(publisher, versionId, () => deployment.siteUrl());
}
