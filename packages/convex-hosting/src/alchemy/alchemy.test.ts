// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fromToken } from "@distilled.cloud/convex/Credentials";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Artifacts from "alchemy/Artifacts";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as Redacted from "effect/Redacted";
import { afterEach, expect, onTestFinished, test, vi } from "vite-plus/test";
import * as publishing from "../cli/upload.js";
import { connect } from "../cli/connection.js";
import { publish, type SiteAttributes } from "./site.js";
import * as builder from "./vite.js";

const url = "https://demo.convex.cloud";
const deployment = { deploymentName: "demo", url };

const httpContext = Effect.runSync(
  Effect.context<HttpClient.HttpClient>().pipe(Effect.provide(FetchHttpClient.layer)),
);
const testConnection = (signal = new AbortController().signal) =>
  connect(url, Redacted.make("private"), httpContext, signal);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function app() {
  const rootDir = mkdtempSync(join(tmpdir(), "hosting-alchemy-"));
  onTestFinished(() => rmSync(rootDir, { recursive: true, force: true }));
  for (const name of ["public", "convex", "dist", ".convex-hosting"])
    mkdirSync(join(rootDir, name));
  const write = (path: string, data: string) => writeFileSync(join(rootDir, path), data);
  const hash = (options: builder.ViteOptions = {}, target = url, dataRevision?: string) =>
    Effect.runPromise(
      builder
        .revisionOf(rootDir, target, options, dataRevision)
        .pipe(Effect.provide(NodeServices.layer)),
    );
  return { hash, write, rootDir };
}

test("routing, mount and deployment affect the Vite input key", async () => {
  const { hash } = app();
  const initial = await hash();
  expect(await hash({ component: "files" })).not.toBe(initial);
  expect(await hash({ htmlHandling: "none" })).not.toBe(initial);
  expect(await hash({ notFoundHandling: "single-page-application" })).not.toBe(initial);
  expect(await hash({}, "https://other.convex.cloud")).not.toBe(initial);
});

test("a reset backend needs a fresh upload even with the same URL and build on disk", async () => {
  const { hash, rootDir, write } = app();
  write(".gitignore", "/.convex-hosting/\n/dist/\n");
  const target = "http://localhost:3210";
  const before = await hash({}, target, "first");
  builder.recordBuild(rootDir, before, join(rootDir, "dist"));
  expect(await hash({}, target, "first")).toBe(before);
  expect(await hash({}, target, "second")).not.toBe(before);
});

test("a checkout without the build of a revision gets a new revision", async () => {
  const { hash, rootDir, write } = app();
  write(".gitignore", "/.convex-hosting/\n/dist/\n");
  const fresh = await hash();
  // The same deploy reads it again and must get the same answer.
  expect(await hash()).toBe(fresh);
  const built = fresh.split(":")[0] + ":built-elsewhere";
  builder.recordBuild(rootDir, built, join(rootDir, "dist"));
  expect(await hash()).toBe(built);
  rmSync(join(rootDir, "dist"), { recursive: true });
  expect(await hash()).toBe(fresh);
  // A build of other inputs does not count.
  mkdirSync(join(rootDir, "dist"));
  expect(await hash({ component: "files" })).not.toBe(built);
});

test("the hash follows public build variables and ignores unrelated credentials", async () => {
  const { hash } = app();
  const initial = await hash();
  vi.stubEnv("CONVEX_ACCESS_TOKEN", "rotated");
  vi.stubEnv("VITE_CONVEX_URL", "https://unused.convex.cloud");
  expect(await hash()).toBe(initial);
  vi.stubEnv("VITE_SITE_TITLE", "New title");
  expect(await hash()).not.toBe(initial);
});

test("a change to a gitignored Vite production env file rebuilds the site", async () => {
  const { write, hash } = app();
  write(".gitignore", ".env*\n");
  for (const name of [".env", ".env.local", ".env.production", ".env.production.local"]) {
    const before = await hash();
    write(name, "VITE_TITLE=test");
    expect(await hash()).not.toBe(before);
  }
});

test("an unmounted component needs installation and unknown states stop the publish", async () => {
  const respond = (state: string) =>
    Response.json({ status: "success", value: [{ id: "1", path: "hosting", state }] });
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValueOnce(respond("unmounted")).mockResolvedValueOnce(respond("unknown")),
  );
  await expect(testConnection().component("hosting")).resolves.toHaveProperty("missing");
  await expect(testConnection().component("hosting")).rejects.toThrow();
});

test("an interrupted publish cancels the in-flight component request", async () => {
  const controller = new AbortController();
  let notify!: (signal: AbortSignal) => void;
  const started = new Promise<AbortSignal>((resolve) => {
    notify = resolve;
  });
  vi.stubGlobal(
    "fetch",
    (_url: URL, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        const signal = init.signal!;
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        notify(signal);
      }),
  );
  const pending = testConnection(controller.signal).component("hosting");
  const signal = await started;
  controller.abort();
  await expect(pending).rejects.toThrow();
  expect(signal.aborted).toBe(true);
});

test("only a successful list can report a missing mount", async () => {
  const connection = testConnection();
  const requests = vi
    .fn()
    .mockResolvedValueOnce(new Response("private", { status: 403 }))
    .mockResolvedValueOnce(Response.json({ status: "error", errorMessage: "private" }))
    .mockResolvedValueOnce(Response.json({ status: "success", value: [{ id: "1" }] }))
    .mockResolvedValueOnce(Response.json({ status: "success", value: [] }));
  vi.stubGlobal("fetch", requests);
  await expect(connection.component("hosting")).rejects.toThrow("Listing Convex components failed");
  await expect(connection.component("hosting")).rejects.toThrow(
    "did not return a successful Convex result",
  );
  await expect(connection.component("hosting")).rejects.toThrow();
  await expect(connection.component("hosting")).resolves.toMatchObject({
    missing: expect.stringContaining("hosting"),
  });
});

test("a failed component write is neither retried nor reported with private response data", async () => {
  const requests = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({ status: "success", value: [{ id: "1", path: "hosting" }] }),
    )
    .mockResolvedValueOnce(
      Response.json({ code: "InternalServerError", message: "secret document" }, { status: 500 }),
    );
  vi.stubGlobal("fetch", requests);
  const mount = await testConnection().component("hosting");
  if ("missing" in mount) throw new Error(mount.missing);
  await expect(mount.run("lib:recordFiles", {})).rejects.toThrow(
    /^lib:recordFiles failed \([A-Za-z]+\)$/,
  );
  expect(requests).toHaveBeenCalledTimes(2);
});

test("a function uses the mount path, an inline query its id and the site its canonical URL", async () => {
  const calls: {
    endpoint: string;
    method: string;
    authorization: string | null;
    payload?: unknown;
  }[] = [];
  const results = [
    {
      status: "success",
      value: [
        { id: "1", path: "other" },
        { id: "2", path: "files" },
      ],
    },
    { status: "success", value: [] },
    { status: "success", value: {} },
    { convexCloudUrl: url, convexSiteUrl: "https://custom.example" },
  ];
  vi.stubGlobal("fetch", async (endpoint: URL, init: RequestInit) => {
    expect(init.redirect).toBe("error");
    calls.push({
      endpoint: String(endpoint),
      method: init.method!,
      authorization: new Headers(init.headers).get("authorization"),
      payload: init.body ? await new Response(init.body).json() : undefined,
    });
    return Response.json(results.shift());
  });
  const connection = testConnection();
  const mount = await connection.component("files");
  if ("missing" in mount) throw new Error(mount.missing);
  await mount.run("lib:knownFiles", { sha256s: [] });
  await mount.query("return {};");
  expect(await connection.siteUrl()).toBe("https://custom.example");
  const format = "convex_encoded_json";
  expect(calls).toEqual([
    {
      endpoint: url + "/api/query",
      method: "POST",
      authorization: "Convex private",
      payload: { path: "_system/frontend/components:list", args: [{}], format },
    },
    {
      endpoint: url + "/api/function",
      method: "POST",
      authorization: "Convex private",
      payload: { componentPath: "files", path: "lib:knownFiles", args: { sha256s: [] }, format },
    },
    {
      endpoint: url + "/api/run_test_function",
      method: "POST",
      authorization: null,
      payload: {
        adminKey: "private",
        componentId: "2",
        args: {},
        format,
        bundle: { path: "testQuery.js", source: expect.stringContaining("return {};") },
      },
    },
    {
      endpoint: url + "/api/v1/get_canonical_urls",
      method: "GET",
      authorization: "Convex private",
      payload: undefined,
    },
  ]);
});

function deploy(rootDir: string, previous?: SiteAttributes, pushed = "", served?: string) {
  const props = { deployment, rootDir, options: {}, revision: "this", pushed };
  // The last deploy's props, when it served the site through the component `served`.
  const olds = served ? { ...props, options: { component: served } } : undefined;
  return Effect.runPromise(
    publish(props, previous, olds).pipe(
      Effect.provide(Artifacts.scopedArtifacts("Site")),
      Artifacts.provideFreshArtifactStore,
      Effect.provide(fromToken(Redacted.make("stack"))),
      Effect.provide(FetchHttpClient.layer),
    ),
  );
}

test("only the two passes of one install share a Vite build", async () => {
  const { rootDir, write } = app();
  const backend = { url, adminKey: Redacted.make("test") };
  const build = vi.spyOn(builder, "build").mockResolvedValue(join(rootDir, "dist"));
  vi.spyOn(publishing, "upload")
    .mockResolvedValueOnce("missing")
    .mockImplementation(async () => {
      write(".convex-hosting/version.js", "export const assets = {};");
    });
  const deploySite = (revision: string) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const props = { backend, rootDir, revision, options: {}, pushed: "" };
        const first = yield* publish(props);
        if (first.missing) yield* publish({ ...props, pushed: "installed" }, first);
      }).pipe(
        Effect.provide(Artifacts.scopedArtifacts("Site")),
        Artifacts.provideFreshArtifactStore,
        Effect.provide(fromToken(Redacted.make("unused"))),
        Effect.provide(FetchHttpClient.layer),
      ),
    );
  await deploySite("A");
  expect(build).toHaveBeenCalledTimes(1);
  await deploySite("B");
  // Vite overwrote A's files in the same output directory.
  await deploySite("A");
  expect(build).toHaveBeenCalledTimes(3);
});

test("the publisher checks the target with the stack credential before building or minting a key", async () => {
  const { rootDir } = app();
  const build = vi.spyOn(builder, "build").mockResolvedValue(join(rootDir, "dist"));
  const request = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ deploymentUrl: "https://other.convex.cloud" }));
  vi.stubGlobal("fetch", request);
  await expect(deploy(rootDir)).rejects.toThrow("The Convex deployment name and URL do not match");
  expect(build).not.toHaveBeenCalled();
  expect(request).toHaveBeenCalledTimes(1);
  expect(new Headers(request.mock.calls[0][1].headers).get("authorization")).toBe("Bearer stack");
});

test("a failed key creation is not retried", async () => {
  const { rootDir } = app();
  vi.spyOn(builder, "build").mockResolvedValue(join(rootDir, "dist"));
  const request = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ deploymentUrl: url }))
    .mockResolvedValueOnce(
      Response.json({ code: "InternalServerError", message: "indeterminate" }, { status: 500 }),
    );
  vi.stubGlobal("fetch", request);
  await expect(deploy(rootDir)).rejects.toThrow();
  expect(request).toHaveBeenCalledTimes(2);
  expect(String(request.mock.calls[1][0])).toContain("create_deploy_key");
});

test("a failed mount lookup revokes the hosting key, which has no push or env permissions", async () => {
  const { rootDir, write } = app();
  write("dist/index.html", "Home");
  vi.spyOn(builder, "build").mockResolvedValue(join(rootDir, "dist"));
  const request = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ deploymentUrl: url }))
    .mockResolvedValueOnce(Response.json({ deployKey: "temporary" }))
    .mockResolvedValueOnce(Response.json({ status: "error", errorMessage: "private" }))
    .mockResolvedValueOnce(Response.json({}));
  vi.stubGlobal("fetch", request);
  await expect(deploy(rootDir)).rejects.toThrow("Listing Convex components");
  expect(request).toHaveBeenCalledTimes(4);
  const calls = request.mock.calls;
  expect(calls.map(([, init]) => new Headers(init.headers).get("authorization"))).toEqual([
    "Bearer stack",
    "Bearer stack",
    "Convex temporary",
    "Bearer stack",
  ]);
  const { name, allowedActions } = await new Response(calls[1][1].body).json();
  expect(name).toMatch(/^hosting-/);
  expect(allowedActions).not.toContain("deployment:deploy");
  expect(allowedActions).not.toContain("deployment:env:view");
  expect(allowedActions).not.toContain("deployment:env:write");
  expect(String(calls[3][0])).toContain("delete_deploy_key");
  expect(await new Response(calls[3][1].body).json()).toEqual({ id: name });
});

test.each([
  "not installed",
  "not installed after the push",
  "not installed, another component serves the site",
  "new revision",
  "pushed revision",
])(
  "%s: each scoped hosting key is closed, and only a pushed version is marked",
  async (scenario) => {
    const notInstalled = scenario.startsWith("not installed");
    const { rootDir, write } = app();
    const events: string[] = [];
    const request = vi.fn().mockResolvedValueOnce(Response.json({ deploymentUrl: url }));
    const names: string[] = [];
    request.mockImplementation(async (input, init) => {
      const body = await new Response(init.body).json();
      if (String(input).includes("create_deploy_key")) {
        events.push("open");
        names.push(body.name);
        return Response.json({ deployKey: "temporary" });
      }
      if (body.path === "_system/frontend/components:list") {
        events.push("list");
        return Response.json({
          status: "success",
          value: [{ id: "1", path: "site", state: "active" }],
        });
      }
      events.push(body.id === names[names.length - 1] ? "close" : "wrong key");
      return Response.json({});
    });
    vi.stubGlobal("fetch", request);
    const build = vi.spyOn(builder, "build").mockResolvedValue(join(rootDir, "dist"));
    const contents = publishing.versionFile({
      format: 1,
      versionId: "v1",
      markToken: "token",
      files: null,
    });
    vi.spyOn(publishing, "upload").mockImplementation(async () => {
      events.push("upload");
      write(".convex-hosting/version.js", contents);
      return notInstalled ? "missing" : undefined;
    });
    vi.spyOn(publishing, "finish").mockImplementation(async (_, versionId, site) => {
      events.push("finish " + site?.versionId);
      return { url, versionId };
    });
    const file = { revision: "this", contents };
    const missing = { revision: "this", pushed: "" };
    if (scenario === "pushed revision") {
      // The functions that import the file are pushed: nothing is built again.
      expect(await deploy(rootDir, { file })).toEqual({ file });
      expect(build).not.toHaveBeenCalled();
      expect(events).toEqual(["open", "finish v1", "close"]);
    } else if (scenario === "not installed after the push") {
      // The same project was pushed since the last run, and has no component: a mistyped name.
      await expect(deploy(rootDir, { missing }, "pushed")).rejects.toThrow(
        'The component "hosting" is not installed after the push.',
      );
      expect(events).toEqual(["open", "upload", "close"]);
    } else if (scenario === "not installed, another component serves the site") {
      // The push that installs "hosting" would remove "site": stop before it.
      const older = { file: { revision: "older", contents: "" } };
      await expect(deploy(rootDir, older, "", "site")).rejects.toThrow(
        'this deployment serves its site through "site"',
      );
      expect(events).toEqual(["open", "upload", "close", "open", "list", "close"]);
    } else {
      // An older revision is live: this one is uploaded, and marked by a later run.
      const result = await deploy(rootDir, { file: { revision: "older", contents: "" } });
      expect(result).toEqual(notInstalled ? { missing } : { file });
      expect(events).toEqual(["open", "upload", "close"]);
    }
    expect(new Set(names).size).toEqual(names.length);
  },
);
