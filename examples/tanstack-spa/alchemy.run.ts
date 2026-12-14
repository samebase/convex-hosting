import * as Convex from "@alchemy.run/convex";
import * as ConvexHosting from "@samebase/convex-hosting/alchemy";
import * as Alchemy from "alchemy";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Effect from "effect/Effect";

export default Alchemy.Stack(
  "counter",
  { providers: Convex.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const project = yield* Convex.Project("App").pipe(RemovalPolicy.destroy());
    const deployment = yield* Convex.Deployment("Preview", { project, type: "preview" });

    yield* Convex.Functions("Backend", { deployment, rootDir: "." }).pipe(
      ConvexHosting.withVite({ notFoundHandling: "single-page-application" }),
    );

    return { url: deployment.siteUrl };
  }),
);
