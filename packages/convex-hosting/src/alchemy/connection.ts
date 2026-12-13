import { version } from "convex";
import { z } from "zod";
import type { HostingDeployment } from "../publish.js";

const mounts = z.array(z.object({ id: z.string(), path: z.string() }));
const result = z.object({ status: z.literal("success"), value: z.unknown() });

/**
 * The same component calls and inline queries as convex run. The public browser client
 * omits admin auth and component paths from its types. Keep the wire format here.
 * Hosting only exchanges strings, ordinary numbers, null, arrays and objects.
 */
export function connect(url: string, key: string): Omit<HostingDeployment, "push"> {
  async function call(endpoint: string, args: object, operation: string) {
    const response = await fetch(url + "/api/" + endpoint, {
      method: "POST",
      redirect: "error",
      headers: {
        Authorization: "Convex " + key,
        "Content-Type": "application/json",
        "Convex-Client": "npm-" + version,
      },
      body: JSON.stringify({ format: "convex_encoded_json", ...args }),
    });
    // A diagnostic could contain the submitted key or the contents of a private document.
    if (!response.ok) throw new Error(operation + " failed with HTTP " + response.status);
    const parsed = result.safeParse(await response.json());
    if (!parsed.success) throw new Error(operation + " did not return a successful Convex result");
    return parsed.data.value;
  }

  const query = (body: string, componentId?: string) =>
    call(
      "run_test_function",
      {
        adminKey: key,
        args: {},
        componentId,
        bundle: {
          path: "testQuery.js",
          source:
            'import { query } from "convex:/_system/repl/wrappers.js";\n' +
            "export default query({ handler: async (ctx) => {\n" +
            body +
            "\n} });",
        },
      },
      "Hosting inline query",
    );

  return {
    async component(name) {
      const rows = await call(
        "query",
        {
          path: "_system/frontend/components:list",
          args: [{}],
        },
        "Listing Convex components",
      );
      const mount = mounts.parse(rows).find((row) => row.path === name);
      if (!mount) return { missing: 'No component mounted at "' + name + '".' };
      return {
        run: (path, args) => call("function", { path, componentPath: name, args }, path),
        query: (body) => query(body, mount.id),
      };
    },
    async siteUrl() {
      return z.url().parse(await query("return process.env.CONVEX_SITE_URL;"));
    },
  };
}
