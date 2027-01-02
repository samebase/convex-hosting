// @vitest-environment node
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, onTestFinished, test, vi } from "vite-plus/test";
import { MARK_HEADER, MARK_PATH, type Assets } from "../client/manifest.js";
import { randomUUID } from "node:crypto";
import { finish, type Publisher, uploadAndPush, VERSION_FILE } from "./upload.js";

const site = "https://app.example";
const cloud = "https://storage.example";

afterEach(() => vi.unstubAllGlobals());

function fixture(installed: boolean) {
  const cwd = mkdtempSync(join(tmpdir(), "hosting-publish-"));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, "public"));
  writeFileSync(join(cwd, "public/index.html"), "Home");
  const pushes: Assets[] = [];
  const events: string[] = [];
  const logs: string[] = [];
  const read = (): Assets => {
    const source = readFileSync(join(cwd, VERSION_FILE), "utf8");
    return JSON.parse(source.split("export const assets = ")[1].trim().slice(0, -1));
  };
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url === site + MARK_PATH) {
      events.push("mark");
      const { versionId, markToken } = read();
      expect(new Headers(init.headers).get(MARK_HEADER)).toBe(markToken);
      expect(init.redirect).toBe("manual");
      return Response.json({ versionId, result: "marked" });
    }
    expect(url).toBe(cloud + "/upload");
    return Response.json({ storageId: "stored" });
  });

  const deployment: Publisher & { push(): Promise<void> } = {
    cwd,
    log: (text) => logs.push(text),
    fetch: globalThis.fetch,
    async component(name) {
      events.push("lookup " + name);
      if (!installed && pushes.length === 0) return { missing: "absent" };
      return {
        async run(path, args) {
          events.push(path);
          if (path === "lib:generateUploadUrls" && typeof args.count === "number") {
            return Array(args.count).fill(cloud + "/upload");
          }
          if (path === "lib:knownFiles") return [];
          return null;
        },
        async query(body) {
          events.push("urls");
          expect(body).toContain("ctx.storage.getUrl");
          return { cloudUrl: cloud, files: [["/index.html", cloud + "/files/stored"]] };
        },
      };
    },
    async push() {
      events.push("push");
      pushes.push(read());
    },
    async siteUrl() {
      events.push("site");
      return site;
    },
  };
  const run = async () => {
    const versionId = randomUUID();
    await uploadAndPush(
      deployment,
      {
        dist: "public",
        component: "assets",
        html_handling: "none",
        not_found_handling: "single-page-application",
      },
      versionId,
      () => deployment.push(),
    );
    return finish(deployment, versionId);
  };
  return { cwd, deployment, events, pushes, logs, run };
}

test.each([false, true])(
  "publishes an existing build with the mount installed = %s",
  async (installed) => {
    const { run, events, pushes, logs } = fixture(installed);
    const result = await run();
    expect(result.url).toBe(site);
    expect(pushes.map((a) => a.files !== null)).toEqual(installed ? [true] : [false, true]);
    expect(pushes.every((a) => a.versionId === result.versionId)).toBe(true);
    expect(pushes.every((a) => a.component === "assets")).toBe(true);
    expect(pushes[pushes.length - 1]?.files?.config).toMatchObject({
      html_handling: "none",
      not_found_handling: "single-page-application",
    });
    expect(events.filter((s) => s.startsWith("lookup"))).toEqual(
      installed ? ["lookup assets"] : ["lookup assets", "lookup assets"],
    );
    expect(events.slice(-5)).toEqual(["lib:finishVersion", "urls", "push", "site", "mark"]);
    expect(logs[logs.length - 1]).toContain("Deployed version");
    expect(logs.some((s) => s.includes("failed"))).toBe(false);
  },
);

test("a denied component lookup never triggers an install or replaces a manifest", async () => {
  const { cwd, run, deployment, events } = fixture(true);
  await run();
  const original = readFileSync(join(cwd, VERSION_FILE), "utf8");
  events.length = 0;
  deployment.component = async () => {
    throw new Error("permission denied");
  };
  await expect(run()).rejects.toThrow("permission denied");
  expect(events).toEqual([]);
  expect(readFileSync(join(cwd, VERSION_FILE), "utf8")).toBe(original);
});

test("an uncertain first push never triggers a second upload, push or mark", async () => {
  const { cwd, run, deployment, events } = fixture(false);
  const error = new Error("outcome unknown");
  deployment.push = async () => {
    events.push("push");
    throw error;
  };
  await expect(run()).rejects.toBe(error);
  expect(events).toEqual(["lookup assets", "push"]);
  expect(existsSync(join(cwd, ".convex-hosting/first-install"))).toBe(false);
});

test("a failed update after upload never contacts the site to mark it", async () => {
  const { run, deployment, events } = fixture(true);
  deployment.push = async () => {
    events.push("push");
    throw new Error("bundle failed");
  };
  await expect(run()).rejects.toThrow("bundle failed");
  expect(events.slice(-3)).toEqual(["lib:finishVersion", "urls", "push"]);
  expect(events).not.toContain("mark");
});
