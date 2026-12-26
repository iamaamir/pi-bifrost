import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { BifrostState } from "../state.ts";
import { log } from "./host-ops.ts";
import {
  cachePath,
  loadCache,
  saveCache,
  DEFAULT_MAX_ENTRIES,
  DEFAULT_THRESHOLD,
} from "../../../cache.ts";

// Pi adapter handlers for the classification cache commands
// (/bifrost cache stats | clear). They own the host filesystem and session
// cache-state effects; cache policy and storage stay with the cache owner.

export function handleCacheStats(ctx: ExtensionContext, state: BifrostState): void {
  const path = cachePath(process.cwd(), state.config.cache?.path);
  const entries = loadCache(path);
  log(
    ctx,
    `cache: ${entries.length} entries (cap ${state.config.cache?.maxEntries ?? DEFAULT_MAX_ENTRIES}, retention ${state.config.cache?.ttlHours ?? 720}h, threshold ${state.config.cache?.threshold ?? DEFAULT_THRESHOLD})`,
  );
}

export function handleCacheClear(ctx: ExtensionContext, state: BifrostState): void {
  const path = cachePath(process.cwd(), state.config.cache?.path);
  saveCache(path, []);
  state.cacheEntries = [];
  state.clearLocalClassifierCaches?.();
  state.invalidatePipeline();
  log(ctx, "cache cleared");
}
