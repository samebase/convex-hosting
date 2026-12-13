import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { Functions, FunctionsProvider } from "@alchemy.run/convex/Functions";
import * as Retry from "@distilled.cloud/convex/Retry";
import { Credentials, fromDeployment, fromToken } from "@distilled.cloud/convex/Credentials";
import {
  listEnvironmentVariables,
  updateEnvironmentVariables,
} from "@distilled.cloud/convex/deployment";
import {
  createDeployKey,
  deleteDeployKey,
  getDeployment,
} from "@distilled.cloud/convex/management";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as Redacted from "effect/Redacted";
import { publish } from "../publish.js";
import { connect } from "./connection.js";
import { build, fingerprint, type ViteProps } from "./vite.js";

export type { ViteProps } from "./vite.js";

export interface ViteAttributes {
  url: string;
  versionId: string;
  hash: string;
}

/** A Vite client and the Convex functions that serve it, published together. */
export type Vite = Resource<"ConvexHosting.Vite", ViteProps, ViteAttributes>;
export const Vite = Resource<Vite>("ConvexHosting.Vite");

export interface ProviderOptions {
  /** Overrides stack credentials. Without either, read CONVEX_ACCESS_TOKEN at publish time. */
  accessToken?: Effect.Effect<Redacted.Redacted<string>>;
  /**
   * Initialize missing environment variables together, for example an auth key pair.
   * The callback sees names only. Publishing refuses to replace a name it found.
   */
  initialEnv?: (existing: ReadonlySet<string>) => Record<string, string>;
}

class PublishFailed extends Data.TaggedError("PublishFailed")<{ message: string }> {}
const failed = (error: unknown) =>
  new PublishFailed({ message: error instanceof Error ? error.message : String(error) });

const initialize = Effect.fn(function* (initial: NonNullable<ProviderOptions["initialEnv"]>) {
  const { environmentVariables } = yield* listEnvironmentVariables({});
  const names = new Set(Object.keys(environmentVariables));
  const values = yield* Effect.try({ try: () => initial(new Set(names)), catch: failed });
  const changes = Object.entries(values).map(([name, value]) => ({ name, value }));
  if (changes.some(({ name }) => names.has(name))) {
    return yield* new PublishFailed({
      message: "Cannot initialize an existing deployment variable.",
    });
  }
  if (changes.length) yield* updateEnvironmentVariables({ changes });
});

/** Register the site only. The caller's project and deployment providers keep their own state. */
export const providers = (options: ProviderOptions = {}) =>
  Provider.effect(
    Vite,
    Effect.succeed({
      read: ({ output }) => Effect.succeed(output),
      diff: Effect.fn(function* ({ news, output }) {
        if (!output || !isResolved(news)) return undefined;
        if (news.memo === false) return { action: "update" } as const;
        const hash = yield* fingerprint(news);
        return { action: hash === output.hash ? "noop" : "update" } as const;
      }),
      reconcile: Effect.fn(function* (input) {
        const { news, session } = input;
        const { deployment, component, htmlHandling, notFoundHandling } = news;
        const { deploymentName, url } = deployment;
        const cwd = resolve(news.rootDir ?? ".");
        const hash = yield* fingerprint(news);
        const services = yield* Effect.context<never>();
        const inherited = Context.getOrUndefined(services, Credentials);
        const accessToken = options.accessToken ?? Config.Redacted("CONVEX_ACCESS_TOKEN");
        const credentials =
          !options.accessToken && inherited
            ? Layer.succeed(Credentials, inherited)
            : fromToken(yield* accessToken);
        const http = Context.getOrUndefined(services, HttpClient.HttpClient);
        const run = Effect.gen(function* () {
          const target = yield* getDeployment({ deploymentName });
          if (!("deploymentUrl" in target) || target.deploymentUrl !== url) {
            return yield* new PublishFailed({
              message: "The Convex deployment name and URL do not match.",
            });
          }
          yield* session.note("Building the Vite client...");
          const directory = yield* Effect.tryPromise({
            try: (signal) => build(cwd, url, signal),
            catch: failed,
          });
          const name = "hosting-" + randomUUID();
          const functions = yield* Functions.Provider;
          const result = yield* Effect.acquireUseRelease(
            // Repeating an ambiguous create can mint a second key under a different name.
            createDeployKey({
              deploymentName,
              name,
              expiresAt: Date.now() + 2 * 60 * 60 * 1000,
              allowedActions: [
                "deployment:data:view",
                "deployment:functions:runInternalQueries",
                "deployment:functions:runInternalMutations",
                "deployment:functions:runInternalActions",
                "deployment:functions:runTestQuery",
                ...(options.initialEnv ? ["deployment:env:view", "deployment:env:write"] : []),
              ],
            }).pipe(Retry.none),
            ({ deployKey }) =>
              Effect.gen(function* () {
                if (options.initialEnv) {
                  yield* initialize(options.initialEnv).pipe(
                    Effect.provide(fromDeployment({ url, token: deployKey })),
                  );
                }
                const context = yield* Effect.context<HttpClient.HttpClient>();
                // A site has one diff. The install and serving pushes have different manifests
                // even though both are made from the same checkout and version id.
                const push = functions.reconcile({
                  ...input,
                  news: { rootDir: cwd, deployment, memo: false },
                  output: undefined,
                  olds: undefined,
                  bindings: [],
                });
                return yield* Effect.tryPromise({
                  try: (signal) =>
                    publish({
                      signal,
                      cwd,
                      directory,
                      component,
                      htmlHandling,
                      notFoundHandling,
                      deployment: {
                        ...connect(url, deployKey, context, signal),
                        async push() {
                          await Effect.runPromiseWith(context)(push, { signal });
                        },
                      },
                    }),
                  catch: failed,
                });
              }),
            () =>
              deleteDeployKey({ deploymentName, id: name }).pipe(
                Effect.catchTag(["DeployKeyNotFound", "DeploymentNotFound"], () => Effect.void),
                Effect.catch(() =>
                  Effect.logWarning("Could not revoke " + name + ". It expires within two hours."),
                ),
              ),
          );
          return { ...result, hash };
        });
        return yield* run.pipe(
          Effect.provide(FunctionsProvider()),
          Effect.provide(credentials),
          Effect.provide(http ? Layer.succeed(HttpClient.HttpClient, http) : FetchHttpClient.layer),
        );
      }),
      // Hosting has no independent teardown. The component and its files belong to the deployment.
      delete: () => Effect.void,
    }),
  );
