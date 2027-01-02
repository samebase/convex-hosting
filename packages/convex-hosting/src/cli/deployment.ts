import { Credentials, DEFAULT_API_BASE_URL } from "@distilled.cloud/convex/Credentials";
import * as Retry from "@distilled.cloud/convex/Retry";
import {
  authorizePreview,
  getDeploymentUrlForKey,
  provisionAndAuthorizeDeployment,
} from "@distilled.cloud/convex/unstable/cli";
import * as Context from "effect/Context";
import type * as HttpClient from "effect/http/HttpClient";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Redacted from "effect/Redacted";
import { connect } from "./connection.js";
import { loginConnection, readConvexEnv, type Cli } from "./convex.js";
import type { Publisher } from "./upload.js";

/** The deployment of a deploy: production by default, `--preview-name <name>`, or `--dev`. */
export type Destination =
  | { kind: "production" }
  | { kind: "preview"; name: string }
  | { kind: "dev" };

/** The publisher and the flags to push code to the same deployment. */
export type Deployment = Publisher & { flags: string[] };

export function selectDeployment(cli: Cli, destination: Destination): Deployment {
  // A deploy key wins over every selector in the Convex CLI, so a production key in the environment
  // would send --dev or --preview-name to production, with a frontend built for development.
  const env = readConvexEnv(cli);
  // As the Convex CLI reads them: the first variable set decides, and its value may be the
  // sentinel that means no key.
  const set = env.CONVEX_DEPLOY_KEY || env.CONVEX_DEPLOYMENT_TOKEN;
  const key = set === "<ignore_deploy_key>" ? undefined : set;
  if (key && destination.kind === "dev") {
    throw new Error(
      "--dev deploys to this checkout's development deployment, and a deploy key in " +
        "CONVEX_DEPLOY_KEY or CONVEX_DEPLOYMENT_TOKEN would send it to the key's deployment. Unset the key.",
    );
  }
  // preview:team:project can select a named preview. preview:deployment is a fixed key.
  const previewKey = key?.match(/^preview:([^:|]+):([^:|]+)\|.+$/);
  if (previewKey && destination.kind !== "preview") {
    throw new Error("Set --preview-name when using a project preview key.");
  }
  if (key && destination.kind === "preview" && !previewKey) {
    // Never echo the key: a legacy key has no prefix, so any part of it is the secret.
    const kind = key.startsWith("prod:")
      ? "a production key"
      : key.startsWith("dev:")
        ? "a development key"
        : key.startsWith("preview:")
          ? "a key for one fixed deployment"
          : "not a preview key";
    throw new Error(`--preview-name needs a preview deploy key; the key set is ${kind}.`);
  }
  // Without a key, only a login with the project in CONVEX_DEPLOYMENT selects a preview. With
  // neither, `npx convex deploy` fails with "No CONVEX_DEPLOYMENT set", which does not name the key.
  if (
    !key &&
    destination.kind === "preview" &&
    !env.CONVEX_DEPLOYMENT &&
    !env.CONVEX_SELF_HOSTED_URL
  ) {
    throw new Error(
      "--preview-name needs the project's preview deploy key in CONVEX_DEPLOY_KEY (in CI, from a " +
        "secret such as CONVEX_PREVIEW_DEPLOY_KEY), or a login with the project in " +
        "CONVEX_DEPLOYMENT; neither is set.",
    );
  }

  const flags = destination.kind === "preview" ? ["--preview-name", destination.name] : [];
  const { cwd, fetch, log } = cli;
  const publisher = { cwd, fetch, log };
  if (key) {
    const preview =
      previewKey && destination.kind === "preview"
        ? { teamSlug: previewKey[1], projectSlug: previewKey[2], name: destination.name }
        : undefined;
    return {
      flags,
      ...publisher,
      ...keyConnection(fetch, { key, preview, host: cli.env.CONVEX_PROVISION_HOST }),
    };
  }

  const url = env.CONVEX_SELF_HOSTED_URL;
  const adminKey = env.CONVEX_SELF_HOSTED_ADMIN_KEY;
  if (url || adminKey) {
    if (!url || !adminKey || env.CONVEX_DEPLOYMENT) {
      throw new Error(
        "Set both CONVEX_SELF_HOSTED_URL and CONVEX_SELF_HOSTED_ADMIN_KEY, and unset CONVEX_DEPLOYMENT.",
      );
    }
    return { flags: [], ...publisher, ...keyConnection(fetch, { url, adminKey }) };
  }

  // Only the project's CLI knows the selected login or anonymous local deployment.
  // 'convex deploy' defaults to production, while 'convex run' defaults to development.
  const selector = destination.kind === "production" ? ["--prod"] : flags;
  return { flags, ...publisher, ...loginConnection(cli, selector) };
}

type CliTarget =
  | { url: string; adminKey: string }
  | {
      key: string;
      host?: string;
      preview?: { teamSlug: string; projectSlug: string; name: string };
    };

// Wait for the first call. Convex creates a preview before running the build, and on updates
// the parent command only needs a connection to report the site URL after the push.
function keyConnection(fetch: typeof globalThis.fetch, target: CliTarget) {
  let connection: ReturnType<typeof connectCli> | undefined;
  const open = () => (connection ??= connectCli(fetch, target));
  return {
    component: async (name: string) => (await open()).component(name),
    siteUrl: async () => (await open()).siteUrl(),
  };
}

async function connectCli(fetch: typeof globalThis.fetch, target: CliTarget) {
  const context = Effect.runSync(
    Effect.context<HttpClient.HttpClient>().pipe(Effect.provide(FetchHttpClient.layer)),
  ).pipe(Context.add(FetchHttpClient.Fetch, fetch));
  if ("url" in target) return connect(target.url, Redacted.make(target.adminKey), context);

  const token = Redacted.make(target.key);
  const resolve = Effect.gen(function* () {
    if (target.preview) {
      const { teamSlug, projectSlug, name } = target.preview;
      const preview = yield* authorizePreview({
        previewName: name,
        projectSelection: { kind: "teamAndProjectSlugs", teamSlug, projectSlug },
      });
      if (preview.deploymentType !== "preview")
        return yield* Effect.fail(
          new Error("Convex returned a non-preview deployment for --preview-name."),
        );
      return preview;
    }
    if (/^project:.*\|/.test(target.key)) {
      return yield* provisionAndAuthorizeDeployment({
        deploymentType: "prod",
        teamSlug: null,
        projectSlug: null,
      });
    }
    const url = yield* getDeploymentUrlForKey({ deployKey: token });
    return { url, adminKey: token };
  });
  const { url, adminKey } = await Effect.runPromiseWith(context)(
    resolve.pipe(
      Retry.none,
      Effect.provideService(
        Credentials,
        Effect.succeed({ token, apiBaseUrl: target.host || DEFAULT_API_BASE_URL }),
      ),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.mapError((error) =>
        "_tag" in error
          ? new Error("Resolving the Convex deployment failed (" + error._tag + ")")
          : error,
      ),
    ),
  );
  return connect(url, adminKey, context);
}
