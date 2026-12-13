// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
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
  const connection = connect(url, "private");
  const requests = vi
    .fn()
    .mockResolvedValueOnce(new Response("private", { status: 403 }))
    .mockResolvedValueOnce(Response.json({ status: "error", errorMessage: "private" }))
    .mockResolvedValueOnce(Response.json({ status: "success", value: [{ id: "1" }] }))
    .mockResolvedValueOnce(Response.json({ status: "success", value: [] }));
  vi.stubGlobal("fetch", requests);
  await expect(connection.component("hosting")).rejects.toThrow(
    "Listing Convex components failed with HTTP 403",
  );
  await expect(connection.component("hosting")).rejects.toThrow(
    "did not return a successful Convex result",
  );
  await expect(connection.component("hosting")).rejects.toThrow();
  await expect(connection.component("hosting")).resolves.toMatchObject({
    missing: expect.stringContaining("hosting"),
  });
});

test("functions use a component path, inline queries its id and the site URL the root", async () => {
  const calls: { endpoint: string; payload: Record<string, unknown> }[] = [];
  const values = [
    [
      { id: "1", path: "other" },
      { id: "2", path: "files" },
    ],
    [],
    {},
    "https://custom.example",
  ];
  vi.stubGlobal("fetch", async (endpoint: string, init: RequestInit) => {
    expect(init.redirect).toBe("error");
    expect(new Headers(init.headers).get("authorization")).toBe("Convex private");
    if (typeof init.body !== "string") throw new Error("Expected a JSON request.");
    calls.push({ endpoint, payload: JSON.parse(init.body) });
    return Response.json({ status: "success", value: values.shift() });
  });
  const connection = connect(url, "private");
  const mount = await connection.component("files");
  if ("missing" in mount) throw new Error(mount.missing);
  await mount.run("lib:knownFiles", { hashes: [] });
  await mount.query("return {};");
  expect(await connection.siteUrl()).toBe("https://custom.example");
  expect(calls[0].payload).toMatchObject({ path: "_system/frontend/components:list", args: [{}] });
  expect(calls[1]).toMatchObject({
    endpoint: url + "/api/function",
    payload: { componentPath: "files", path: "lib:knownFiles", args: { hashes: [] } },
  });
  expect(calls[2].payload).toMatchObject({ componentId: "2" });
  expect(calls[3].payload).not.toHaveProperty("componentId");
});
