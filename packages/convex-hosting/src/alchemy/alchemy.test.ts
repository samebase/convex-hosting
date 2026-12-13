// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fromToken } from "@distilled.cloud/convex/Credentials";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AlchemyContext } from "alchemy/AlchemyContext";
import { Stack } from "alchemy/Stack";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as Redacted from "effect/Redacted";
import { afterEach, expect, onTestFinished, test, vi } from "vite-plus/test";
import { connect } from "./connection.js";
import { Vite, providers, type ProviderOptions } from "./index.js";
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
  const hash = (props: Partial<builder.ViteProps> = {}) =>
    Effect.runPromise(
      builder
        .fingerprint({ deployment, rootDir, ...props })
        .pipe(Effect.provide(NodeServices.layer)),
    );
  return { hash, write, rootDir };
}

test("a clean checkout and the result of a publish plan the same site", async () => {
  const { hash, write } = app();
  write("convex/http.ts", "serve");
  const initial = await hash();
  write(".convex-hosting/.gitignore", "*\n");
  write(".convex-hosting/version.js", "empty");
  write("dist/index.html", "page");
  expect(await hash()).toBe(initial);
  write(".convex-hosting/version.js", "full");
  expect(await hash()).toBe(initial);
  write("public/favicon.svg", "changed");
  const changed = await hash();
  expect(changed).not.toBe(initial);
  write("convex/http.ts", "new handler");
  expect(await hash()).not.toBe(changed);
});

test("routing, mount, deployment and lockfile each invalidate a site", async () => {
  const { hash, write } = app();
  const initial = await hash();
  expect(await hash({ component: "files" })).not.toBe(initial);
  expect(await hash({ htmlHandling: "none" })).not.toBe(initial);
  expect(await hash({ notFoundHandling: "single-page-application" })).not.toBe(initial);
  expect(await hash({ deployment: { ...deployment, url: "https://other.convex.cloud" } })).not.toBe(
    initial,
  );
  write("pnpm-lock.yaml", "new lock");
  expect(await hash()).not.toBe(initial);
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

function reconcile(rootDir: string, options: ProviderOptions = {}) {
  const program = Effect.flatMap(Vite.Provider, (provider) =>
    provider.reconcile({
      id: "Site",
      fqn: "Site",
      instanceId: "test",
      news: { deployment, rootDir },
      olds: undefined,
      output: undefined,
      bindings: [],
      session: { note: () => Effect.void },
    }),
  );
  return Effect.runPromise(
    program.pipe(
      Effect.provide(providers(options)),
      Effect.provideService(Stack, {
        name: "Hosting",
        stage: "test",
        resources: {},
        bindings: {},
        actions: {},
      }),
      Effect.provideService(AlchemyContext, {
        dotAlchemy: join(rootDir, ".alchemy"),
        dev: false,
        adopt: false,
        updateStateStore: false,
      }),
      Effect.provide(fromToken(Redacted.make("stack"))),
      Effect.provide(NodeServices.layer),
    ),
  );
}

test("the provider checks the target with the stack credential before building or minting a key", async () => {
  const { rootDir } = app();
  const build = vi.spyOn(builder, "build").mockResolvedValue(join(rootDir, "dist"));
  const request = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ deploymentUrl: "https://other.convex.cloud" }));
  vi.stubGlobal("fetch", request);
  await expect(reconcile(rootDir)).rejects.toThrow(
    "The Convex deployment name and URL do not match",
  );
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
  await expect(reconcile(rootDir)).rejects.toThrow();
  expect(request).toHaveBeenCalledTimes(2);
  expect(String(request.mock.calls[1][0])).toContain("create_deploy_key");
});

test("the provider refuses to replace an environment variable and revokes the temporary key", async () => {
  const { rootDir } = app();
  vi.spyOn(builder, "build").mockResolvedValue(join(rootDir, "dist"));
  const initialEnv = vi.fn(() => ({ JWT_PRIVATE_KEY: "replacement" }));
  const request = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ deploymentUrl: url }))
    .mockResolvedValueOnce(Response.json({ deployKey: "temporary" }))
    .mockResolvedValueOnce(Response.json({ environmentVariables: { JWT_PRIVATE_KEY: "old" } }))
    .mockResolvedValueOnce(Response.json({}));
  vi.stubGlobal("fetch", request);
  await expect(
    reconcile(rootDir, { initialEnv, accessToken: Effect.succeed(Redacted.make("override")) }),
  ).rejects.toThrow("Cannot initialize an existing deployment variable");
  expect(initialEnv).toHaveBeenCalledWith(new Set(["JWT_PRIVATE_KEY"]));
  expect(request).toHaveBeenCalledTimes(4);
  const calls = request.mock.calls;
  expect(calls.map(([, init]) => new Headers(init.headers).get("authorization"))).toEqual([
    "Bearer override",
    "Bearer override",
    "Convex temporary",
    "Bearer override",
  ]);
  const { name } = await new Response(calls[1][1].body).json();
  expect(name).toMatch(/^hosting-/);
  expect(String(calls[3][0])).toContain("delete_deploy_key");
  expect(await new Response(calls[3][1].body).json()).toEqual({ id: name });
});
