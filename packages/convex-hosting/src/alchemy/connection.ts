import { fromDeployment } from "@distilled.cloud/convex/Credentials";
import { getCanonicalUrls } from "@distilled.cloud/convex/deployment";
import {
  query,
  runFunction,
  type ConvexOpContext,
  type UdfResponse,
} from "@distilled.cloud/convex/functions";
import * as Retry from "@distilled.cloud/convex/Retry";
import { runTestFunction } from "@distilled.cloud/convex/unstable/functions";
import type * as Context from "effect/Context";
import type * as HttpClient from "effect/http/HttpClient";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Redacted from "effect/Redacted";
import { z } from "zod";
import type { Publisher } from "../cli/upload.js";

const mounts = z.array(
  z.object({
    id: z.string(),
    path: z.string(),
    state: z.enum(["active", "unmounted"]).default("active"),
  }),
);
const format = "convex_encoded_json";

/** Bind the publisher to a single deployment. The management token must never reach a function. */
export function connect(
  url: string,
  key: Redacted.Redacted<string>,
  context: Context.Context<HttpClient.HttpClient>,
  signal: AbortSignal,
): Pick<Publisher, "component"> & { siteUrl(): Promise<string> } {
  const execute = Effect.runPromiseWith(context);
  const credentials = fromDeployment({ url, token: key });
  const authorization = Redacted.make("Convex " + Redacted.value(key));

  // Keep the SDK error category. The response body can contain private documents or arguments.
  function run<A, E extends { readonly _tag: string }>(
    operation: string,
    request: Effect.Effect<A, E, ConvexOpContext>,
  ) {
    return execute(
      request.pipe(
        Retry.none,
        Effect.provide(credentials),
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.mapError((error) => new Error(operation + " failed (" + error._tag + ")")),
      ),
      { signal },
    );
  }

  async function value<E extends { readonly _tag: string }>(
    operation: string,
    request: Effect.Effect<UdfResponse, E, ConvexOpContext>,
  ) {
    const result = await run(operation, request);
    if (result?.status !== "success") {
      // Preserve the uploader's upgrade guidance without forwarding a private diagnostic.
      const missing = "Could not find function for 'lib:createVersion'";
      if (operation === "lib:createVersion" && result?.errorMessage?.includes(missing)) {
        throw new Error(missing);
      }
      throw new Error(operation + " did not return a successful Convex result");
    }
    return result.value;
  }

  return {
    async component(name) {
      const rows = await value(
        "Listing Convex components",
        query({
          authorization,
          path: "_system/frontend/components:list",
          args: [{}],
          format,
        }),
      );
      const mount = mounts.parse(rows).find((row) => row.path === name && row.state === "active");
      if (!mount) return { missing: 'No component mounted at "' + name + '".' };
      return {
        run: (path, args) =>
          value(path, runFunction({ authorization, path, componentPath: name, args, format })),
        query: (body) =>
          value(
            "Hosting inline query",
            runTestFunction({
              adminKey: key,
              args: {},
              componentId: mount.id,
              format,
              bundle: {
                path: "testQuery.js",
                source:
                  'import { query } from "convex:/_system/repl/wrappers.js";\n' +
                  "export default query({ handler: async (ctx) => {\n" +
                  body +
                  "\n} });",
              },
            }),
          ),
      };
    },
    async siteUrl() {
      const { convexSiteUrl } = await run("Reading the site URL", getCanonicalUrls({}));
      return z.url().parse(convexSiteUrl);
    },
  };
}
