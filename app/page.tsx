"use client";

import { useEffect, useRef, useState } from "react";
import { DownloadPanel } from "@/components/DownloadPanel";
import { ModelViewer } from "@/components/ModelViewer";
import { UploadZone } from "@/components/UploadZone";
import { CADIntelligenceLogo } from "@/components/CADIntelligenceLogo";
import { Typer } from "@/components/ui/Typer";
import { JobStalledError, JobTimeoutError, pollJob, startGeneration, uploadMedia } from "@/lib/api";
import { createPreviewThumbnails } from "@/lib/imageConvert";
import { cacheResult, getCachedResult, hashFiles } from "@/lib/imageCache";
import type { JobResponse, PipelineResult } from "@/lib/types";

const failureMessage = "Generation failed. Try clearer photos of a simple object, ideally a few angles.";

// Maps a job's raw backend `message` (already stage-specific, e.g. "Generating
// 3D mesh") into the fixed set of stages shown in the UI, so the progress
// list can highlight "done / active / upcoming" instead of only ever showing
// one generic line.
const STAGES = [
  "Uploading",
  "Removing background",
  "Starting 3D reconstruction",
  "Generating 3D mesh",
  "Generating CAD / STEP",
  "Preparing FreeCAD exports",
  "Finalizing"
] as const;

function stageIndexForMessage(message: string): number {
  const normalized = message.toLowerCase();
  if (normalized.includes("background")) return 1;
  if (normalized.includes("reconstruction")) return 2;
  if (normalized.includes("mesh")) return 3;
  if (normalized.includes("cad") || normalized.includes("step")) return 4;
  if (normalized.includes("freecad")) return 5;
  if (normalized.includes("ready") || normalized.includes("completed")) return 6;
  return 0;
}

export default function Home() {
  const [files, setFiles] = useState<File[]>([]);
  const [video, setVideo] = useState<File | null>(null);
  const [previewUrls, setPreviewUrls] = useState<string[]>([]);
  const [isVideo, setIsVideo] = useState(false);
  const [result, setResult] = useState<PipelineResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [busyLabel, setBusyLabel] = useState("Generating");
  const [progress, setProgress] = useState(0);
  const [stageIndex, setStageIndex] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [fromCache, setFromCache] = useState(false);
  // Only video previews use a revocable object URL; image previews are data
  // URLs (see createPreviewThumbnails) so there is no lifecycle to manage.
  const videoUrlRef = useRef<string | null>(null);
  // Object URLs minted from cached IndexedDB blobs (see lib/imageCache) - these
  // must be revoked once we're done with them, same as the video URL above.
  const cachedUrlsRef = useRef<string[]>([]);
  // Lets handleReset / a new handleGenerate / unmount cancel an in-flight poll
  // loop instead of leaving it running against a component that moved on.
  const pollAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      if (videoUrlRef.current) URL.revokeObjectURL(videoUrlRef.current);
      revokeCachedUrls();
      pollAbortRef.current?.abort();
    };
  }, []);

  function revokeVideoUrl() {
    if (videoUrlRef.current) {
      URL.revokeObjectURL(videoUrlRef.current);
      videoUrlRef.current = null;
    }
  }

  function revokeCachedUrls() {
    cachedUrlsRef.current.forEach((url) => URL.revokeObjectURL(url));
    cachedUrlsRef.current = [];
  }

  async function handleFilesReady(nextFiles: File[], nextVideo: File | null) {
    revokeVideoUrl();
    setResult(null);
    setError(null);
    setFromCache(false);
    try {
      if (nextVideo) {
        const url = URL.createObjectURL(nextVideo);
        videoUrlRef.current = url;
        setVideo(nextVideo);
        setFiles([]);
        setIsVideo(true);
        setPreviewUrls([url]);
      } else {
        setVideo(null);
        setFiles(nextFiles);
        setIsVideo(false);
        // Show something immediately, then swap in decoded thumbnails so HEIC and
        // other formats render instead of appearing as blank white squares.
        setPreviewUrls(nextFiles.map(() => ""));
        const thumbs = await createPreviewThumbnails(nextFiles);
        setPreviewUrls(thumbs.map((thumb) => thumb ?? ""));
      }
    } catch (previewError) {
      // Thumbnail decoding is best-effort; never leave this an unhandled
      // rejection (handleFilesReady is invoked fire-and-forget by UploadZone).
      setError(previewError instanceof Error ? previewError.message : "Could not read those files.");
    }
  }

  function handleReset() {
    revokeVideoUrl();
    revokeCachedUrls();
    pollAbortRef.current?.abort();
    setFiles([]);
    setVideo(null);
    setPreviewUrls([]);
    setIsVideo(false);
    setResult(null);
    setError(null);
    setFromCache(false);
    setProgress(0);
    setStageIndex(0);
  }

  function jobToPipelineResult(job: JobResponse): PipelineResult {
    return {
      previewModelUrl: job.preview_model_url,
      fullModelUrl: job.full_model_url,
      files: job.files ?? {},
      freecad: job.freecad,
      cadSummary: job.cad_summary,
      warnings: job.warnings,
      meshSource: job.mesh_source,
      meshIsHighFidelity: job.mesh_is_high_fidelity
    };
  }

  async function handleGenerate() {
    if (busy || (files.length === 0 && !video)) return;
    pollAbortRef.current?.abort();
    setBusy(true);
    setError(null);
    setResult(null);
    setFromCache(false);
    setProgress(0);
    setStageIndex(0);
    revokeCachedUrls();

    // Only photos (not orbit videos) are content-addressable cheaply via a
    // client-side hash; the cache is a pure optimization, so any failure here
    // just falls through to a normal generation instead of surfacing an error.
    const cacheable = !video && files.length > 0;
    let hash: string | null = null;

    const controller = new AbortController();
    pollAbortRef.current = controller;

    try {
      if (cacheable) {
        try {
          hash = await hashFiles(files);
          const cached = await getCachedResult(hash);
          if (cached) {
            cachedUrlsRef.current = cached.objectUrls;
            setResult(cached.result);
            setFromCache(true);
            setProgress(1);
            setStageIndex(STAGES.length - 1);
            return;
          }
        } catch (cacheError) {
          console.warn("Image cache lookup failed; continuing without cache", cacheError);
        }
      }

      setBusyLabel("Uploading photos");
      setStageIndex(0);
      setProgress(0.02);
      const uploadResponse = await uploadMedia(files, video);

      setBusyLabel("Processing queued");
      const accepted = await startGeneration(uploadResponse.job_id);
      setProgress(accepted.progress);

      // Granular, real backend-driven progress: every poll tick updates the
      // stage label and percentage from the job's actual status instead of a
      // single static "Working on it" that never changes. If the server
      // stalls (e.g. the worker process dies mid-job, as previously happened
      // here), pollJob throws a JobStalledError/JobTimeoutError instead of
      // hanging forever, and we surface that as a real, actionable error.
      const finalJob = await pollJob(uploadResponse.job_id, {
        signal: controller.signal,
        onUpdate: (job) => {
          setBusyLabel(job.message);
          setProgress(job.progress);
          setStageIndex(stageIndexForMessage(job.message));
        }
      });

      const pipelineResult = jobToPipelineResult(finalJob);
      setResult(pipelineResult);
      setProgress(1);
      setStageIndex(STAGES.length - 1);

      if (cacheable && hash) {
        void cacheResult(hash, pipelineResult).catch((cacheError) =>
          console.warn("Image cache write failed", cacheError)
        );
      }
    } catch (pipelineError) {
      if (pipelineError instanceof DOMException && pipelineError.name === "AbortError") {
        // A newer generate/reset superseded this one - not a user-facing error.
        return;
      }
      if (pipelineError instanceof JobStalledError) {
        setError(`${pipelineError.message} Try again, or check that the backend process is still running.`);
      } else if (pipelineError instanceof JobTimeoutError) {
        setError(pipelineError.message);
      } else {
        setError(pipelineError instanceof Error ? pipelineError.message : failureMessage);
      }
    } finally {
      pollAbortRef.current = null;
      setBusy(false);
    }
  }

  const showViewer = busy || Boolean(result?.previewModelUrl);

  return (
    <main className="min-h-screen bg-bone">
      <div className="mx-auto w-full max-w-3xl px-5 py-12 sm:py-16">
        <header className="mb-8">
          <div className="mb-4 flex items-center gap-2.5">
            <CADIntelligenceLogo className="h-7 w-7" />
            <span className="text-sm font-semibold uppercase tracking-wide text-muted">CAD Intelligence</span>
          </div>
          <Typer
            text="Turn a photo into a 3D model"
            className="text-3xl font-semibold tracking-tight text-ink sm:text-[2.5rem] sm:leading-[1.1]"
          />
        </header>

        <div className="space-y-5">
          <UploadZone
            previewUrls={previewUrls}
            isVideo={isVideo}
            busy={busy}
            busyLabel={busy && progress > 0 ? `${busyLabel} (${Math.round(progress * 100)}%)` : busyLabel}
            error={error}
            onFilesReady={handleFilesReady}
            onGenerate={handleGenerate}
            onReset={handleReset}
          />

          {showViewer && (
            <ModelViewer
              modelUrl={result?.previewModelUrl}
              fullModelUrl={result?.fullModelUrl}
              meshIsHighFidelity={result?.meshIsHighFidelity}
              warnings={result?.warnings}
              busy={busy}
              busyLabel={busyLabel}
              fromCache={fromCache}
              progress={progress}
              stages={STAGES}
              stageIndex={stageIndex}
            />
          )}

          {result && <DownloadPanel result={result} />}
        </div>
      </div>
    </main>
  );
}
