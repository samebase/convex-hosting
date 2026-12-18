import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Credentials } from "@alchemy.run/convex/Credentials";
import * as Retry from "@distilled.cloud/convex/Retry";
import {
  createDeployKey,
  deleteDeployKey,
  getDeployment,
} from "@distilled.cloud/convex/management";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import type * as HttpClient from "effect/http/HttpClient";
import type * as Redacted from "effect/Redacted";
import {
  type Publisher,
  type UploadOptions,
  VERSION_FILE,
  finish,
  notInstalledAfterPush,
  notInstalledYet,
  servedVersion,
  upload,
} from "../cli/upload.js";
import { AssetConfigSchema } from "../workers-sdk/packages/workers-shared/utils/types.js";
import { connect } from "./connection.js";
import { build, recordBuild, type ViteOptions } from "./vite.js";

export interface SiteProps {
  /** The Convex Cloud deployment of the functions that serve the site, or */
  deployment?: { deploymentName: string; url: string };
  /** their self-hosted backend. */
  backend?: { url: string; adminKey: Redacted.Redacted<string> };
  /** The folder of the Vite app. */
  rootDir: string;
  options: ViteOptions;
  /** A hash of everything the site is built from. */
  revision: string;
  /** The hash of the pushed functions: each push runs this resource again, to mark the version live. */
  pushed: string;
}

export interface SiteAttributes {
  /** The version file of the uploaded site. Absent while the hosting component is not installed. */
  file?: { revision: string; contents: string };
  /** The run that found no hosting component: the push after it installs one, or the next run fails. */
  missing?: { revision: string; pushed: string };
}

/**
 * The Vite client of an app, uploaded through the hosting component of its
 * Convex functions. See `withVite`.
 */
export type Site = Resource<"ConvexHosting.Site", SiteProps, SiteAttributes>;
export const Site = Resource<Site>("ConvexHosting.Site");

class PublishFailed extends Data.TaggedError("PublishFailed")<{ message: string }> {}
const failed = (error: unknown) =>
  new PublishFailed({ message: error instanceof Error ? error.message : String(error) });

const hostingKey = Effect.fn(function* (deploymentName: string) {
  const name = "hosting-" + randomUUID();
  return yield* Effect.acquireRelease(
    createDeployKey({
      deploymentName,
      name,
      expiresAt: (yield* Clock.currentTimeMillis) + 2 * 60 * 60 * 1000,
      allowedActions: [
        "deployment:data:view",
        "deployment:functions:runInternalQueries",
        "deployment:functions:runInternalMutations",
        "deployment:functions:runInternalActions",
        "deployment:functions:runTestQuery",
      ],
    }).pipe(Retry.none),
    () =>
      deleteDeployKey({ deploymentName, id: name }).pipe(
        Effect.catchTag(["DeployKeyNotFound", "DeploymentNotFound"], () => Effect.void),
        Effect.catch(() =>
          Effect.logWarning("Could not revoke " + name + ". It expires within two hours."),
        ),
      ),
  ).pipe(Effect.map(({ deployKey }) => deployKey));
});

/** A new app runs twice before its upload: the second run takes the build of the first. */
const builds = new Map<string, string>();

/**
 * One run of the site. A new revision is built and uploaded, and its version
 * file returned for the functions to import. The run after the push that
 * carried the file marks the version live. Each hosting credential is closed
 * before the run ends.
 */
export const publish = Effect.fn(function* (
  { deployment, backend, rootDir, options, revision, pushed }: SiteProps,
  previous: SiteAttributes = {},
  olds?: SiteProps,
): Effect.fn.Return<SiteAttributes, PublishFailed, Credentials | HttpClient.HttpClient> {
  const uploaded = previous.file;
  const target = deployment ?? backend;
  if (!target)
    return yield* new PublishFailed({ message: "The site has no deployment and no backend." });
  const cwd = resolve(rootDir);
  const { url } = target;
  if (deployment) {
    const live = yield* getDeployment({ deploymentName: deployment.deploymentName }).pipe(
      Effect.mapError(failed),
    );
    if (!("deploymentUrl" in live) || live.deploymentUrl !== url)
      return yield* new PublishFailed({
        message: "The Convex deployment name and URL do not match.",
      });
  }
  const context = yield* Effect.context<HttpClient.HttpClient>();
  const stage = <A>(run: (publisher: Publisher, siteUrl: () => Promise<string>) => Promise<A>) =>
    Effect.gen(function* () {
      const key = deployment
        ? yield* hostingKey(deployment.deploymentName).pipe(Effect.mapError(failed))
        : target === backend
          ? backend.adminKey
          : yield* new PublishFailed({ message: "The site has no credential." });
      return yield* Effect.tryPromise({
        try: (signal) => {
          const connection = connect(url, key, context, signal);
          return run(
            {
              cwd,
              component: (name) => connection.component(name),
              log: (message) => console.error(message),
              fetch: (input, init) => globalThis.fetch(input, { ...init, signal }),
            },
            () => connection.siteUrl(),
          );
        },
        catch: failed,
      });
    }).pipe(Effect.scoped);

  // A push has carried this revision's version file: its code can mark the version live.
  if (uploaded?.revision === revision) {
    const site = servedVersion(uploaded.contents);
    yield* stage((publisher, siteUrl) => finish(publisher, site.versionId, siteUrl, site));
    return { file: uploaded };
  }

  const key = cwd + "\n" + revision;
  let directory = builds.get(key);
  if (directory === undefined) {
    directory = yield* Effect.tryPromise({
      try: (signal) => build(cwd, url, signal),
      catch: failed,
    });
    builds.set(key, directory);
    recordBuild(cwd, revision, resolve(cwd, directory));
  }
  const versionId = randomUUID();
  const uploadOptions: UploadOptions = {
    dist: directory,
    component: options.component ?? "hosting",
    html_handling: AssetConfigSchema.shape.html_handling
      .unwrap()
      .parse(options.htmlHandling ?? "auto-trailing-slash"),
    not_found_handling: AssetConfigSchema.shape.not_found_handling
      .unwrap()
      .parse(options.notFoundHandling ?? "none"),
  };
  const missing = yield* stage((publisher) => upload(publisher, uploadOptions, versionId));
  if (missing !== undefined) {
    // This project was pushed since a run found no component: no push will install it.
    const before = previous.missing;
    if (before?.revision === revision && before.pushed !== pushed)
      return yield* new PublishFailed({
        message: notInstalledAfterPush(uploadOptions.component, missing),
      });
    // The last deploy served the site through another component. If it is
    // still there, the push that installs this one would take the site down.
    const served = olds?.options.component ?? "hosting";
    if (
      olds &&
      (olds.deployment ?? olds.backend)?.url === url &&
      served !== uploadOptions.component
    ) {
      const live = yield* stage((publisher) => publisher.component(served));
      if (!("missing" in live))
        return yield* new PublishFailed({
          message: `The component "${uploadOptions.component}" is not installed, and this deployment serves its site through "${served}". Check the name. To move the site to a new component, install it in one deploy and switch to it in the next.`,
        });
    }
    // The functions push without the site, which installs the component, and this runs again.
    yield* Effect.logInfo(notInstalledYet(uploadOptions.component));
    return { missing: { revision, pushed } };
  }
  return { file: { revision, contents: readFileSync(join(cwd, VERSION_FILE), "utf8") } };
});

export const SiteProvider = () =>
  Provider.effect(
    Site,
    Effect.gen(function* () {
      const context = yield* Effect.context<Credentials | HttpClient.HttpClient>();
      return {
        reconcile: ({ news, output, olds }) =>
          publish(news, output, olds).pipe(Effect.provideContext(context)),
        // The uploaded files are data of the deployment and go with it.
        delete: () => Effect.void,
      };
    }),
  );
