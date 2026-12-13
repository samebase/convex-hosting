// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { afterEach, expect, onTestFinished, test, vi } from "vite-plus/test";
import { connect } from "./connection.js";
import { fingerprint, type ViteProps } from "./vite.js";

const url = "https://demo.convex.cloud";
const deployment = { deploymentName: "demo", url };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function app() {
  const rootDir = mkdtempSync(join(tmpdir(), "hosting-alchemy-"));
  onTestFinished(() => rmSync(rootDir, { recursive: true, force: true }));
  for (const name of ["public", "convex", "dist", ".convex-hosting"])
    mkdirSync(join(rootDir, name));
  const write = (path: string, data: string) => writeFileSync(join(rootDir, path), data);
  const hash = (props: Partial<ViteProps> = {}) =>
    Effect.runPromise(
      fingerprint({ deployment, rootDir, ...props }).pipe(Effect.provide(NodeServices.layer)),
    );
  return { hash, write };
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

test("only a successful list can report a missing mount", async () => {
  const connection = connect(url, Redacted.make("private"));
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
  const mount = await connect(url, Redacted.make("private")).component("hosting");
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
  const connection = connect(url, Redacted.make("private"));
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
