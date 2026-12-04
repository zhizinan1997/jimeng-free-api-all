export function normalizeMediaUrl(url: unknown): string | null {
  if (typeof url !== "string") return null;
  const normalized = url.replace(/\\u0026/gi, "&").trim();
  return normalized.length > 0 ? normalized : null;
}

export function extractMediaItemId(item: any): string | null {
  const candidate =
    item?.item_id ??
    item?.id ??
    item?.local_item_id ??
    item?.common_attr?.id ??
    item?.common_attr?.local_item_id;
  if (candidate === undefined || candidate === null) return null;
  const text = String(candidate).trim();
  return text.length > 0 ? text : null;
}

const WATERMARK_URL_RE =
  /display_watermark|video_gen_watermark|watermark_dyn|aigc_wm|aigc_mark|[?&](?:lr|logo_type)=[^&]*watermark|~tplv-[^/?]*watermark/i;

export function isWatermarkedMediaCandidate(
  url: string,
  meta?: Record<string, unknown> | null
): boolean {
  if (meta && typeof meta === "object") {
    const logoType = meta.logo_type;
    if (typeof logoType === "string" && logoType.trim().length > 0) return true;
    if (meta.is_watermark === true || meta.has_watermark === true) return true;
    const wmType = Number(meta.watermark_type);
    if (Number.isFinite(wmType) && wmType > 0) return true;
  }
  return WATERMARK_URL_RE.test(url);
}

function decodeMaybeBase64Url(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) return normalizeMediaUrl(trimmed);
  try {
    const decoded = Buffer.from(trimmed, "base64").toString("utf8").trim();
    if (/^https?:\/\//i.test(decoded)) return normalizeMediaUrl(decoded);
  } catch {
    // ignore invalid base64
  }
  return null;
}

/**
 * Parse Jimeng's `video.video_model` JSON manifest and decode the highest-quality
 * watermark-free URL (Base64-encoded `video_list.*.main_url`).
 */
export function extractVideoUrlFromVideoModel(videoModelRaw: unknown): string | null {
  let videoModel: any = videoModelRaw;
  if (typeof videoModelRaw === "string") {
    const trimmed = videoModelRaw.trim();
    if (!trimmed) return null;
    try {
      videoModel = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (!videoModel || typeof videoModel !== "object") return null;
  const videoList = videoModel.video_list;
  if (!videoList || typeof videoList !== "object") return null;

  const preferredOrder = ["video_4", "video_3", "video_2", "video_1"];
  const remainingKeys = Object.keys(videoList)
    .filter((k) => !preferredOrder.includes(k))
    .sort((a, b) => {
      const va = videoList[a] || {};
      const vb = videoList[b] || {};
      const resDiff =
        Number(vb.vheight || vb.height || 0) - Number(va.vheight || va.height || 0);
      if (resDiff !== 0) return resDiff;
      return Number(vb.bitrate || 0) - Number(va.bitrate || 0);
    });

  let watermarkedFallback: string | null = null;
  for (const key of [...preferredOrder, ...remainingKeys]) {
    const entry = videoList[key];
    if (!entry || typeof entry !== "object") continue;
    for (const field of ["main_url", "backup_url_1", "backup_url_2"]) {
      const decoded = decodeMaybeBase64Url(entry[field]);
      if (!decoded) continue;
      if (!isWatermarkedMediaCandidate(decoded, entry)) {
        return decoded;
      }
      if (!watermarkedFallback) watermarkedFallback = decoded;
    }
  }
  return watermarkedFallback;
}

type RankedVideoCandidate = {
  url: string;
  watermarked: boolean;
  priority: number;
  height: number;
};

function collectVideoCandidatesFromItem(item: any): RankedVideoCandidate[] {
  const candidates: RankedVideoCandidate[] = [];
  const seen = new Set<string>();
  const push = (
    rawUrl: unknown,
    priority: number,
    meta?: Record<string, unknown> | null
  ) => {
    const url = normalizeMediaUrl(rawUrl);
    if (!url || seen.has(url)) return;
    seen.add(url);
    const height = Number(meta?.height ?? meta?.vheight ?? 0) || 0;
    candidates.push({
      url,
      watermarked: isWatermarkedMediaCandidate(url, meta),
      priority,
      height,
    });
  };

  // Priority 0: Base64-decoded clean master URL from video_model manifest
  const modelUrl = extractVideoUrlFromVideoModel(
    item?.video?.video_model ?? item?.common_attr?.video_model
  );
  if (modelUrl) push(modelUrl, 0, null);

  // Priority 1: Clean origin_video master
  push(item?.video?.origin_video?.video_url, 1, item?.video?.origin_video);
  push(item?.video?.origin_video?.url, 1, item?.video?.origin_video);

  // Priority 2: transcoded_video.origin (common_attr and video)
  push(
    item?.common_attr?.transcoded_video?.origin?.video_url,
    2,
    item?.common_attr?.transcoded_video?.origin
  );
  push(
    item?.video?.transcoded_video?.origin?.video_url,
    2,
    item?.video?.transcoded_video?.origin
  );

  // Priority 3: Other transcoded_video tiers
  for (const container of [
    item?.common_attr?.transcoded_video,
    item?.video?.transcoded_video,
  ]) {
    if (!container || typeof container !== "object") continue;
    for (const [tierKey, tierVal] of Object.entries(container)) {
      if (tierKey === "origin" || !tierVal || typeof tierVal !== "object") continue;
      push((tierVal as any).video_url, 3, tierVal as Record<string, unknown>);
    }
  }

  // Priority 4+: Legacy / generic URL fields
  push(item?.video?.download_url, 4, item?.video);
  push(item?.video?.play_url, 5, item?.video);
  push(item?.video?.url, 6, item?.video);

  candidates.sort((a, b) => {
    if (a.watermarked !== b.watermarked) return a.watermarked ? 1 : -1;
    if (a.priority !== b.priority) return a.priority - b.priority;
    return b.height - a.height;
  });

  return candidates;
}

export function extractVideoUrlFromItem(item: any): string | null {
  const candidates = collectVideoCandidatesFromItem(item);
  return candidates[0]?.url || null;
}

export function extractVideoUrlFromItemList(itemList: any[] = []): string | null {
  const allCandidates: RankedVideoCandidate[] = [];
  for (const item of itemList) {
    allCandidates.push(...collectVideoCandidatesFromItem(item));
  }
  allCandidates.sort((a, b) => {
    if (a.watermarked !== b.watermarked) return a.watermarked ? 1 : -1;
    if (a.priority !== b.priority) return a.priority - b.priority;
    return b.height - a.height;
  });
  return allCandidates[0]?.url || null;
}

function extractFallbackVideoUrlFromRawResponse(result: any): string | null {
  const responseStr = JSON.stringify(result || {});
  const patterns = [
    /https:\/\/v[0-9]+-dreamnia\.jimeng\.com\/[^"\s\\]+/g,
    /https:\/\/v[0-9]+-[^"\\]*\.jimeng\.com\/[^"\s\\]+/g,
    /https:\/\/v[0-9]+-[^"\\]*\.(?:vlabvod|jimeng|capcutapi|capcut)\.com\/[^"\s\\]+/g,
  ];
  let watermarkedFallback: string | null = null;
  for (const re of patterns) {
    for (const match of responseStr.matchAll(re)) {
      const url = normalizeMediaUrl(match[0]);
      if (!url) continue;
      if (!isWatermarkedMediaCandidate(url)) return url;
      if (!watermarkedFallback) watermarkedFallback = url;
    }
  }
  return watermarkedFallback;
}

/**
 * Prefer Jimeng's `/mweb/v1/get_local_item_list` (`is_for_video_download: true`)
 * to obtain the watermark-free, high-bitrate master video URL (from `video_model`
 * or clean `origin_video`/`transcoded_video`), falling back safely to `itemList`.
 */
export async function resolveWatermarkFreeVideoUrl(
  itemList: any[],
  requestLocalItems: (itemIds: string[]) => Promise<any>
): Promise<string | null> {
  const items = Array.isArray(itemList) ? itemList : [];
  const itemIds = items
    .map(extractMediaItemId)
    .filter((id): id is string => Boolean(id));

  if (itemIds.length > 0) {
    try {
      const localResult = await requestLocalItems([itemIds[0]]);
      const localItems =
        localResult?.item_list ||
        localResult?.local_item_list ||
        localResult?.effect_item_list ||
        [];
      const localUrl =
        extractVideoUrlFromItemList(Array.isArray(localItems) ? localItems : []) ||
        extractFallbackVideoUrlFromRawResponse(localResult);
      if (localUrl) {
        const localIsWatermarked = isWatermarkedMediaCandidate(localUrl);
        const historyUrl = extractVideoUrlFromItemList(items);
        if (!localIsWatermarked || !historyUrl || isWatermarkedMediaCandidate(historyUrl)) {
          return localUrl;
        }
      }
    } catch {
      // Fall back to history item list if get_local_item_list fails or is unavailable.
    }
  }

  return extractVideoUrlFromItemList(items);
}
