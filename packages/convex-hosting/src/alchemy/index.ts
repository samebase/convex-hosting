import { ConvexAuth } from "@alchemy.run/convex/AuthProvider";
import * as Credentials from "@alchemy.run/convex/Credentials";
import type { Functions } from "@alchemy.run/convex/Functions";
import { CredentialsStoreLive } from "alchemy/Auth/Credentials";
import { ProfileStoreLive } from "alchemy/Auth/Profile";
import * as Output from "alchemy/Output";
import * as Provider from "alchemy/Provider";
import { initialCwd } from "alchemy/Util/Node";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import { ASSETS_FORMAT } from "../client/manifest.js";
import { VERSION_FILE, versionFile } from "../cli/upload.js";
import { Site, SiteProvider } from "./site.js";
import { revisionOf, type ViteOptions } from "./vite.js";

export type { ViteOptions } from "./vite.js";
export { Site } from "./site.js";

/** The providers of this package. Add them to the stack next to `Convex.providers()`. */
export class Providers extends Provider.ProviderCollection<Providers>()("ConvexHosting") {}

export const providers = () =>
  Layer.effect(Providers, Provider.collection([Site])).pipe(
    Layer.provide(SiteProvider()),
    Layer.provide(Credentials.fromAuthProvider()),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(ConvexAuth),
    Layer.provide(ProfileStoreLive),
    Layer.provide(CredentialsStoreLive),
    Layer.orDie,
  );

/** What the functions import until the site is uploaded: it serves nothing. */
const placeholder = (component = "hosting") =>
  versionFile({
    component,
    format: ASSETS_FORMAT,
    versionId: "not-uploaded",
    markToken: "not-uploaded",
    files: null,
  });

/**
 * Publish the Vite client alongside the Convex functions that serve it. The
 * upload goes through the hosting component of the functions, and the
 * functions import the version file that the upload returns, so each needs
 * the other. Alchemy orders the two: a new app is pushed without the site,
 * the site is uploaded, and a second push serves it. Later deploys upload,
 * then push once, as does an app that already has the hosting component.
 */
export const withVite =
  (options: ViteOptions = {}) =>
  <F extends Functions, E, R>(resource: Effect.Effect<F, E, R>) =>
    Effect.gen(function* () {
      const functions = yield* resource;
      const { deployment, backend, rootDir = initialCwd } = functions.Props;
      const revision = Output.all(
        Output.asOutput((deployment ?? backend).url),
        Output.asOutput(backend?.dataRevision),
      ).pipe(
        Output.mapEffect(([url, dataRevision]) =>
          revisionOf(rootDir, url, options, dataRevision).pipe(Effect.orDie),
        ),
      );
      const site = yield* Site(`${functions.LogicalId}Site`, {
        deployment: deployment && {
          deploymentName: deployment.deploymentName,
          url: deployment.url,
        },
        backend,
        rootDir,
        options,
        revision,
        pushed: functions.hash,
      });
      yield* functions.bind("Site", {
        path: VERSION_FILE,
        placeholder: placeholder(options.component),
        revision,
        made: site.file,
      });
      return functions;
    });
