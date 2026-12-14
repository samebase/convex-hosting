# TanStack Start SPA example

Live at [quick-fish-630.convex.site](https://quick-fish-630.convex.site), deployed from `main`.

TanStack Start in SPA mode, served from Convex by `routeAll` with
`--not-found-handling single-page-application`. It has no server entry, no adapter, and no sign-in.
The example has its own schema, so it needs its own Convex project.

## What it shows

- The build prerenders one page, the shell, into `dist/client/index.html`, the file that the
  single-page-application fallback serves. The shell holds the head and the scripts; the header and
  the route render in the browser, because the same shell answers every path.
- `/`: a counter from `convex/counter.ts` that stays live, and a button that adds a click.
- `/about`: no file answers it. A browser that opens it gets the shell, and the router renders the
  page.

  ```sh
  curl -s -o /dev/null -w "%{http_code}" <site>/about
  ```

  answers 200 with the shell, without a `Sec-Fetch-Mode: navigate` header too: the site has no
  `render`, so the fallback applies to every request, as on a Cloudflare Worker without a script.

- `public/_headers` caches the hashed files under `/assets/` for a year, and `public/_redirects`
  sends `/home` to `/`: `curl -I <site>/home` answers 301 with `Location: /`.

## Deploy a preview with Alchemy

[The stack](./alchemy.run.ts) creates a separate Convex project and preview. From the repository
root, run `pnpm install --frozen-lockfile`. Set `CONVEX_ACCESS_TOKEN` to a Convex team access token
in your shell. Then run

```sh
cd examples/tanstack-spa
pnpm exec alchemy deploy --stage counter-demo
```

Open the printed URL and click **Add a click**. Run `pnpm exec alchemy plan --stage counter-demo`
again with the same inputs to see that nothing needs updating.

- `Convex.providers()` supplies the providers that create the project and deployment and push code.
- `Convex.Functions` reads the app in this directory. Piping it through `ConvexHosting.withVite`
  attaches the Vite build and asset upload to this push. The first push installs the component, then
  Hosting uploads the files and a second push serves them. Updates take one push.
- [The component mount](./convex/convex.config.ts) and [HTTP router](./convex/http.ts) stay the
  same. The router serves the uploaded version and falls back to the SPA shell for `/about`.

Alchemy keeps state in `.alchemy/` in this checkout. Keep it until you run
`pnpm exec alchemy destroy --stage counter-demo` to delete the demo project, preview and counter
data.

## Set up with the Convex CLI

From `examples/tanstack-spa`:

In one terminal, kept running:

```sh
pnpm install
npx convex dev                    # creates your dev deployment and .env.local; its first push fails
```

In another:

```sh
pnpm run deploy:dev               # builds, uploads, writes .convex-hosting/version.js, pushes
```

The example commits `convex/_generated`, as Convex recommends, so a fresh clone can build:
`npx convex dev` does not write it before its first push, and `npx convex codegen` bundles
`convex/http.ts`, so on a fresh clone it fails with the "Could not resolve" error below.

`convex/http.ts` imports `.convex-hosting/version.js`, which the hosting step writes. If
`.convex-hosting/` is deleted later, `npx convex dev` fails with a clear "Could not resolve" error,
and `pnpm run deploy:dev` fixes it. `deploy:dev` prints the site URL when it ends.

Local deployment (anonymous or `--local`): the backend runs inside `npx convex dev`, so the first
terminal must stay open while `deploy:dev` uploads, else the upload fails with `fetch failed`.

The build creates the Convex client from `VITE_CONVEX_URL` when it prerenders the shell, but sends
no query, so any URL builds.

## Commands

- `pnpm run dev`: Vite's dev server, with `npx convex dev` in another terminal.
- `pnpm run build`: build the browser files and the shell into `dist/client`.
- `pnpm run deploy:dev`: build, upload, and push to the development deployment.
- `pnpm run deploy`: build, upload, and push to production.

For everything else, see the [README](../../README.md).
