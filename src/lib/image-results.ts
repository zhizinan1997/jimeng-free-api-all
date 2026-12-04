import {
  extractMediaItemId,
  isWatermarkedMediaCandidate,
  normalizeMediaUrl,
} from "./video-results.ts";

/** Both the images API and image chat request one image unless the image route supplies n. */
export const DEFAULT_IMAGE_COUNT = 1;

type RankedImageCandidate = {
  url: string;
  watermarked: boolean;
  priority: number;
  pixels: number;
};

function collectImageCandidatesFromItem(item: any): RankedImageCandidate[] {
  const candidates: RankedImageCandidate[] = [];
  const seen = new Set<string>();
  const push = (
    rawUrl: unknown,
    priority: number,
    meta?: Record<string, unknown> | null
  ) => {
    const url = normalizeMediaUrl(rawUrl);
    if (!url || seen.has(url)) return;
    seen.add(url);
    const width = Number(meta?.width ?? 0) || 0;
    const height = Number(meta?.height ?? 0) || 0;
    candidates.push({
      url,
      watermarked: isWatermarkedMediaCandidate(url, meta),
      priority,
      pixels: width * height,
    });
  };

  // Priority 0: Explicit unwatermarked / origin master image fields if present
  push(item?.image?.no_watermark_image?.image_url, 0, item?.image?.no_watermark_image);
  push(item?.image?.no_watermark_image?.url, 0, item?.image?.no_watermark_image);
  push(item?.image?.image_ori_raw?.image_url, 0, item?.image?.image_ori_raw);
  push(item?.image?.image_ori_raw?.url, 0, item?.image?.image_ori_raw);
  push(item?.image?.origin_image?.image_url, 0, item?.image?.origin_image);
  push(item?.image?.origin_image?.url, 0, item?.image?.origin_image);

  // Priority 1: large_images list (prefer clean + highest resolution)
  if (Array.isArray(item?.image?.large_images)) {
    for (const large of item.image.large_images) {
      push(large?.image_url ?? large?.url, 1, large);
    }
  }

  // Priority 2: Direct image url fields
  push(item?.image?.download_url, 2, item?.image);
  push(item?.image?.image_url, 2, item?.image);
  push(item?.image?.url, 2, item?.image);

  // Priority 3: cover_url_map highest numeric resolution
  const coverMap = item?.common_attr?.cover_url_map;
  if (coverMap && typeof coverMap === "object") {
    const entries = Object.entries(coverMap).sort(
      (a, b) => (Number(b[0]) || 0) - (Number(a[0]) || 0)
    );
    for (const [key, value] of entries) {
      const dim = Number(key) || 0;
      push(value, 3, { width: dim, height: dim });
    }
  }

  // Priority 4: cover_url fallback
  push(item?.common_attr?.cover_url, 4, item?.common_attr);

  candidates.sort((a, b) => {
    if (a.watermarked !== b.watermarked) return a.watermarked ? 1 : -1;
    if (a.priority !== b.priority) return a.priority - b.priority;
    return b.pixels - a.pixels;
  });

  return candidates;
}

export function extractImageUrlFromItem(item: any): string | null {
  return collectImageCandidatesFromItem(item)[0]?.url || null;
}

/** Preserve upstream ordering and select at most the requested number of usable images. */
export function selectGeneratedImageUrls(
  items: any[],
  requestedImageCount?: number | null
): string[] {
  const urls = (Array.isArray(items) ? items : [])
    .map(extractImageUrlFromItem)
    .filter((url): url is string => typeof url === "string" && url.length > 0);
  return requestedImageCount == null ? urls : urls.slice(0, requestedImageCount);
}

/**
 * Attempt to upgrade generated image URLs via `/mweb/v1/get_local_item_list` so
 * VIP/download-grade watermark-free URLs are preferred whenever upstream provides them,
 * while falling back cleanly to `get_history_by_ids` results on any error or empty response.
 */
export async function resolveWatermarkFreeImageUrls(
  items: any[],
  requestedImageCount: number | null | undefined,
  requestLocalItems: (itemIds: string[]) => Promise<any>
): Promise<string[]> {
  const sourceItems = Array.isArray(items) ? items : [];
  const scopedItems =
    requestedImageCount == null
      ? sourceItems
      : sourceItems.slice(0, requestedImageCount);
  const itemIds = scopedItems
    .map(extractMediaItemId)
    .filter((id): id is string => Boolean(id));

  if (itemIds.length > 0) {
    try {
      const localResult = await requestLocalItems(itemIds);
      const localItems =
        localResult?.item_list ||
        localResult?.local_item_list ||
        localResult?.effect_item_list ||
        [];
      if (Array.isArray(localItems) && localItems.length > 0) {
        const localById = new Map<string, any>();
        for (const localItem of localItems) {
          const id = extractMediaItemId(localItem);
          if (id) localById.set(id, localItem);
        }

        const upgraded = scopedItems
          .map((item, idx) => {
            const id = extractMediaItemId(item);
            const matchedLocal =
              (id ? localById.get(id) : undefined) ?? localItems[idx];
            const localBest = matchedLocal
              ? collectImageCandidatesFromItem(matchedLocal)[0]
              : undefined;
            const historyBest = collectImageCandidatesFromItem(item)[0];
            if (localBest) {
              if (!historyBest) return localBest.url;
              if (!localBest.watermarked && historyBest.watermarked) return localBest.url;
              if (localBest.watermarked === historyBest.watermarked) {
                if (localBest.priority < historyBest.priority) return localBest.url;
                if (localBest.pixels >= historyBest.pixels) return localBest.url;
              }
            }
            return historyBest?.url || null;
          })
          .filter((url): url is string => typeof url === "string" && url.length > 0);

        if (upgraded.length > 0) {
          return requestedImageCount == null
            ? upgraded
            : upgraded.slice(0, requestedImageCount);
        }
      }
    } catch {
      // Fall back to history item list if get_local_item_list fails or is unavailable.
    }
  }

  return selectGeneratedImageUrls(sourceItems, requestedImageCount);
}
