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
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Redacted from "effect/Redacted";
import { z } from "zod";
import type { HostingDeployment } from "../publish.js";

const mounts = z.array(z.object({ id: z.string(), path: z.string() }));
const format = "convex_encoded_json";

/** Bind the publisher to a single deployment. The management token must never reach a function. */
export function connect(
  url: string,
  key: Redacted.Redacted<string>,
): Omit<HostingDeployment, "push"> {
  const credentials = fromDeployment({ url, token: key });
  const authorization = Redacted.make("Convex " + Redacted.value(key));

  // Keep the SDK error category. The response body can contain private documents or arguments.
  function run<A, E extends { readonly _tag: string }>(
    operation: string,
    request: Effect.Effect<A, E, ConvexOpContext>,
  ) {
    return Effect.runPromise(
      request.pipe(
        Retry.none,
        Effect.provide(credentials),
        Effect.provide(FetchHttpClient.layer),
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.mapError((error) => new Error(operation + " failed (" + error._tag + ")")),
      ),
    );
  }

  async function value<E extends { readonly _tag: string }>(
    operation: string,
    request: Effect.Effect<UdfResponse, E, ConvexOpContext>,
  ) {
    const result = await run(operation, request);
    if (result?.status !== "success") {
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
      const mount = mounts.parse(rows).find((row) => row.path === name);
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
