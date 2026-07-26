// Client-side result cache for the photo -> 3D pipeline. Keyed by a SHA-256
// hash of the submitted photo bytes, backed by IndexedDB (via idb-keyval) so
// it isn't bound by localStorage's ~5MB string-only quota. Re-submitting the
// exact same photo(s) skips upload + mesh generation + CAD generation
// entirely and hydrates the viewer straight from cached blobs.
"use client";

import { createStore, del, get, keys as idbKeys, set } from "idb-keyval";
import type { CadSummary, FreeCADFiles, PipelineResult } from "@/lib/types";

const store = createStore("cad-intelligence", "pipeline-cache");

const MAX_ENTRIES = 25;
const MAX_TOTAL_BYTES = 250 * 1024 * 1024; // 250 MB soft budget across all cached jobs
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

type CachedFileMap = Record<string, string>; // logical file key -> blob key

type CachedPayload = {
  previewModel?: string;
  fullModel?: string;
  files: CachedFileMap;
  freecad?: CachedFileMap;
  cadSummary?: CadSummary;
  warnings?: string[];
  meshSource?: string | null;
  meshIsHighFidelity?: boolean;
};

type CacheEntry = {
  hash: string;
  createdAt: number;
  lastAccessedAt: number;
  sizeBytes: number;
  payload: CachedPayload;
  blobs: Record<string, Blob>;
};

export type HydratedCacheResult = {
  result: PipelineResult;
  /** Object URLs created to hydrate `result` - revoke these once the viewer moves on. */
  objectUrls: string[];
};

// --- Hashing ---------------------------------------------------------------

// SHA-256 over every file's bytes (each length-prefixed so file boundaries
// can't collide), independent of File.name/lastModified - re-uploading the
// exact same photo(s) always resolves to the same key.
export async function hashFiles(files: File[]): Promise<string> {
  const buffers = await Promise.all(files.map((file) => file.arrayBuffer()));
  const totalLength = buffers.reduce((sum, buffer) => sum + buffer.byteLength + 4, 0);
  const combined = new Uint8Array(totalLength);
  const view = new DataView(combined.buffer);
  let offset = 0;
  for (const buffer of buffers) {
    view.setUint32(offset, buffer.byteLength);
    offset += 4;
    combined.set(new Uint8Array(buffer), offset);
    offset += buffer.byteLength;
  }
  const digest = await crypto.subtle.digest("SHA-256", combined);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

// --- Read --------------------------------------------------------------------

export async function getCachedResult(hash: string): Promise<HydratedCacheResult | null> {
  const entry = await get<CacheEntry>(hash, store).catch(() => undefined);
  if (!entry) return null;

  if (Date.now() - entry.createdAt > MAX_AGE_MS) {
    await del(hash, store).catch(() => {});
    return null;
  }

  entry.lastAccessedAt = Date.now();
  void set(hash, entry, store).catch(() => {});

  const objectUrls: string[] = [];
  const toUrl = (blobKey?: string): string | undefined => {
    if (!blobKey) return undefined;
    const blob = entry.blobs[blobKey];
    if (!blob) return undefined;
    const url = URL.createObjectURL(blob);
    objectUrls.push(url);
    return url;
  };
  const toUrlMap = (map?: CachedFileMap): Record<string, string> | undefined => {
    if (!map) return undefined;
    const out: Record<string, string> = {};
    for (const [key, blobKey] of Object.entries(map)) {
      const url = toUrl(blobKey);
      if (url) out[key] = url;
    }
    return out;
  };

  const result: PipelineResult = {
    previewModelUrl: toUrl(entry.payload.previewModel),
    fullModelUrl: toUrl(entry.payload.fullModel),
    files: (toUrlMap(entry.payload.files) ?? {}) as PipelineResult["files"],
    freecad: toUrlMap(entry.payload.freecad) as FreeCADFiles | undefined,
    cadSummary: entry.payload.cadSummary,
    warnings: entry.payload.warnings,
    meshSource: entry.payload.meshSource,
    meshIsHighFidelity: entry.payload.meshIsHighFidelity
  };

  return { result, objectUrls };
}

// --- Write -------------------------------------------------------------------

async function fetchAsBlob(url?: string): Promise<Blob | undefined> {
  if (!url) return undefined;
  try {
    const response = await fetch(url);
    if (!response.ok) return undefined;
    return await response.blob();
  } catch {
    return undefined;
  }
}

// Downloads every artifact the pipeline referenced by URL (mesh preview/full
// GLB, STL/OBJ/STEP/DXF exports) and persists them as real Blobs, keyed by the
// input photos' content hash. Never throws - a failed cache write should never
// take down a successful generation.
export async function cacheResult(hash: string, result: PipelineResult): Promise<void> {
  const blobs: Record<string, Blob> = {};
  let counter = 0;
  const nextKey = () => `b${counter++}`;

  const storeBlob = async (url?: string): Promise<string | undefined> => {
    const blob = await fetchAsBlob(url);
    if (!blob) return undefined;
    const key = nextKey();
    blobs[key] = blob;
    return key;
  };

  const storeFileMap = async (map?: Record<string, string | undefined>): Promise<CachedFileMap | undefined> => {
    if (!map) return undefined;
    const out: CachedFileMap = {};
    for (const [key, url] of Object.entries(map)) {
      const blobKey = await storeBlob(url);
      if (blobKey) out[key] = blobKey;
    }
    return out;
  };

  const [previewModel, fullModel, files, freecad] = await Promise.all([
    storeBlob(result.previewModelUrl),
    storeBlob(result.fullModelUrl),
    storeFileMap(result.files as unknown as Record<string, string | undefined>),
    storeFileMap(result.freecad as unknown as Record<string, string | undefined>)
  ]);

  // Every fetch failed (e.g. offline, or files already expired server-side) -
  // nothing worth caching.
  if (!previewModel && !fullModel && (!files || Object.keys(files).length === 0)) return;

  const sizeBytes = Object.values(blobs).reduce((sum, blob) => sum + blob.size, 0);
  const now = Date.now();
  const entry: CacheEntry = {
    hash,
    createdAt: now,
    lastAccessedAt: now,
    sizeBytes,
    blobs,
    payload: {
      previewModel,
      fullModel,
      files: files ?? {},
      freecad,
      cadSummary: result.cadSummary,
      warnings: result.warnings,
      meshSource: result.meshSource,
      meshIsHighFidelity: result.meshIsHighFidelity
    }
  };

  await set(hash, entry, store).catch(() => {});
  await enforceQuota();
}

// --- LRU eviction --------------------------------------------------------------

async function enforceQuota(): Promise<void> {
  const allKeys = await idbKeys(store).catch(() => [] as IDBValidKey[]);
  if (allKeys.length === 0) return;

  const entries = (
    await Promise.all(
      allKeys.map(async (key) => ({ key, entry: await get<CacheEntry>(key, store).catch(() => undefined) }))
    )
  ).filter((item): item is { key: IDBValidKey; entry: CacheEntry } => Boolean(item.entry));

  entries.sort((a, b) => a.entry.lastAccessedAt - b.entry.lastAccessedAt);

  let totalBytes = entries.reduce((sum, item) => sum + item.entry.sizeBytes, 0);
  let overflowCount = entries.length - MAX_ENTRIES;

  for (const item of entries) {
    if (overflowCount <= 0 && totalBytes <= MAX_TOTAL_BYTES) break;
    await del(item.key, store).catch(() => {});
    totalBytes -= item.entry.sizeBytes;
    overflowCount -= 1;
  }
}

export async function clearImageCache(): Promise<void> {
  const allKeys = await idbKeys(store).catch(() => [] as IDBValidKey[]);
  await Promise.all(allKeys.map((key) => del(key, store).catch(() => {})));
}
