import { withPushStrategy } from "@alchemy.run/convex/Functions";
import { vitePushStrategy } from "./assets.js";
import type { ViteOptions } from "./vite.js";

export type { ViteOptions } from "./vite.js";

/** Publish the Vite client alongside the Convex functions that serve it. */
export const withVite = (options: ViteOptions = {}) => withPushStrategy(vitePushStrategy(options));
