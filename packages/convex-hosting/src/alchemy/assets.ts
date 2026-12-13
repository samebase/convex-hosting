import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { FunctionAssets } from "@alchemy.run/convex/Functions";
import * as Retry from "@distilled.cloud/convex/Retry";
import {
  createDeployKey,
  deleteDeployKey,
  getDeployment,
} from "@distilled.cloud/convex/management";
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import type * as HttpClient from "effect/http/HttpClient";
import {
  type Publisher,
  type UploadOptions,
  finish,
  notInstalledYet,
  upload,
  uploadAfterPush,
} from "../cli/upload.js";
import { AssetConfigSchema } from "../workers-sdk/packages/workers-shared/utils/types.js";
import { connect } from "./connection.js";
import { build, fingerprint, type ViteOptions } from "./vite.js";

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

/** Build once. Each stage gets its own cancellation signal and the same scoped credential. */
export const viteAssets = (options: ViteOptions): FunctionAssets => ({
  fingerprint: ({ rootDir, deployment, backend }) =>
    fingerprint(rootDir, (deployment ?? backend).url, options),
  prepare: Effect.fn(function* ({ rootDir, deployment, backend }) {
    const cwd = resolve(rootDir);
    const { url } = deployment ?? backend;
    if (deployment) {
      const target = yield* getDeployment({ deploymentName: deployment.deploymentName });
      if (!("deploymentUrl" in target) || target.deploymentUrl !== url)
        return yield* new PublishFailed({
          message: "The Convex deployment name and URL do not match.",
        });
    }
    const directory = yield* Effect.tryPromise({
      try: (signal) => build(cwd, url, signal),
      catch: failed,
    });
    const key = deployment ? yield* hostingKey(deployment.deploymentName) : backend.adminKey;
    const context = yield* Effect.context<HttpClient.HttpClient>();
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
    const stage = (signal: AbortSignal) => {
      const connection = connect(url, key, context, signal);
      const publisher: Publisher = {
        cwd,
        component: (name) => connection.component(name),
        log: (message) => console.error(message),
        fetch: (input, init) => globalThis.fetch(input, { ...init, signal }),
      };
      return { publisher, siteUrl: () => connection.siteUrl() };
    };
    const missing = yield* Effect.tryPromise({
      try: (signal) => {
        const { publisher } = stage(signal);
        return upload(publisher, uploadOptions, versionId);
      },
      catch: failed,
    });
    if (missing !== undefined) yield* Effect.logInfo(notInstalledYet(uploadOptions.component));
    return {
      ...(missing === undefined
        ? {}
        : {
            afterInstall: Effect.tryPromise({
              try: (signal) => {
                const { publisher } = stage(signal);
                return uploadAfterPush(publisher, uploadOptions, versionId);
              },
              catch: failed,
            }),
          }),
      afterPush: Effect.tryPromise({
        try: (signal) => {
          const { publisher, siteUrl } = stage(signal);
          return finish(publisher, versionId, siteUrl);
        },
        catch: failed,
      }).pipe(Effect.asVoid),
    };
  }),
});
