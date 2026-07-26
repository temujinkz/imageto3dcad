import type { JobAcceptedResponse, JobResponse, ProcessResponse, UploadResponse } from "@/lib/types";

// Defaults to a relative/same-origin base so the unified single-port build
// (frontend served by the FastAPI backend, see app/main.py) works regardless
// of which port that backend actually binds to. Override with
// NEXT_PUBLIC_API_BASE_URL for the two-process hot-reload dev workflow
// (npm run dev on :3000 talking to a backend on a different port).
const API_BASE_URL = process.env.NEXT_PUBLIC_API_BASE_URL ?? "";

function extractErrorMessage(body: string): string {
  if (!body) return "";
  try {
    const parsed = JSON.parse(body);
    const detail = parsed?.detail;
    if (typeof detail === "string") return detail;
    if (Array.isArray(detail)) {
      return detail.map((item) => item?.msg ?? JSON.stringify(item)).join("; ");
    }
    return body;
  } catch {
    return body;
  }
}

type RequestOptions = RequestInit & {
  /** Aborts the request client-side if the server never answers (e.g. a dead
   *  worker process holding the TCP connection open but never responding). */
  timeoutMs?: number;
};

// Manual two-signal combinator instead of AbortSignal.any(), which is missing
// on Safari < 17.4 and some older Chromium builds - calling it there throws a
// hard TypeError on every single request (pollJob calls this on every tick),
// which is exactly the crash this was causing.
function combineSignals(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined {
  if (!a) return b;
  if (!b) return a;
  if (a.aborted || b.aborted) return a.aborted ? a : b;
  const controller = new AbortController();
  const onAbort = (source: AbortSignal) => controller.abort(source.reason);
  a.addEventListener("abort", () => onAbort(a), { once: true });
  b.addEventListener("abort", () => onAbort(b), { once: true });
  return controller.signal;
}

async function requestJson<T>(path: string, init?: RequestOptions): Promise<T> {
  const { timeoutMs, signal, ...rest } = init ?? {};
  const controller = timeoutMs ? new AbortController() : undefined;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
  const combinedSignal = combineSignals(signal ?? undefined, controller?.signal);

  try {
    const response = await fetch(`${API_BASE_URL}${path}`, {
      ...rest,
      signal: combinedSignal,
      headers: {
        ...(rest.body instanceof FormData ? {} : { "Content-Type": "application/json" }),
        ...rest.headers
      }
    });

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(extractErrorMessage(body) || `Request failed with status ${response.status}`);
    }

    return (await response.json()) as T;
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError" && !signal?.aborted) {
      // Our own timeout fired (not a caller-initiated abort) - give a message
      // that explains what actually happened instead of a bare "AbortError".
      throw new Error(`No response from the server after ${Math.round((timeoutMs ?? 0) / 1000)}s.`);
    }
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export type Capabilities = {
  rembg_available: boolean;
  triposr_enabled: boolean;
  triposr_configured: boolean;
  luma_configured: boolean;
  csm_configured: boolean;
  tripo_api_configured: boolean;
  meshy_configured: boolean;
  supported_image_formats: string[];
  supported_video_formats: string[];
};

export async function getCapabilities() {
  return requestJson<Capabilities>("/api/capabilities", { timeoutMs: 10_000 });
}

export async function uploadMedia(files: File[], video?: File | null): Promise<UploadResponse> {
  const formData = new FormData();

  if (video) {
    formData.append("video", video);
  } else if (files.length === 1) {
    formData.append("image", files[0]);
  } else {
    files.forEach((file) => formData.append("images", file));
  }

  formData.append("background_removal", "true");

  // Generous timeout: background removal runs per angle and can be slow on a
  // cold rembg/onnxruntime start, but must not hang forever if the backend
  // worker dies mid-request.
  return requestJson<UploadResponse>("/api/upload", {
    method: "POST",
    body: formData,
    timeoutMs: 120_000
  });
}

export type ProcessOptions = {
  known_width_mm?: number;
  known_height_mm?: number;
  thickness_mm?: number;
};

/** @deprecated Blocks on the whole pipeline with no progress feedback. Prefer
 *  startGeneration() + pollJob() so the UI can show real stage-by-stage
 *  progress and recover if the server stalls. Kept for any direct callers. */
export async function processJob(jobId: string, options: ProcessOptions = {}): Promise<ProcessResponse> {
  return requestJson<ProcessResponse>("/api/process", {
    method: "POST",
    body: JSON.stringify({
      job_id: jobId,
      generate_mesh: true,
      generate_cad: true,
      generate_freecad: true,
      ...options
    }),
    timeoutMs: 10 * 60_000
  });
}

// Kicks off the full mesh + CAD + FreeCAD pipeline for an already-uploaded job
// on a background thread and returns immediately (202). Pair with pollJob()
// to track progress instead of holding one HTTP request open for minutes.
export async function startGeneration(jobId: string): Promise<JobAcceptedResponse> {
  return requestJson<JobAcceptedResponse>(`/api/jobs/${jobId}/generate`, {
    method: "POST",
    timeoutMs: 15_000
  });
}

export async function getJob(jobId: string, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<JobResponse> {
  return requestJson<JobResponse>(`/api/jobs/${jobId}`, { timeoutMs: options.timeoutMs ?? 10_000, signal: options.signal });
}

export class JobStalledError extends Error {}
export class JobTimeoutError extends Error {}

export type JobPollOptions = {
  /** How often to poll GET /api/jobs/{id}. */
  intervalMs?: number;
  /** Per-poll-request timeout - a single slow tick doesn't fail the whole poll. */
  requestTimeoutMs?: number;
  /** If status/progress/message hasn't changed for this long, treat the job as stalled. */
  staleAfterMs?: number;
  /** Hard ceiling on total wait time, regardless of activity. */
  overallTimeoutMs?: number;
  signal?: AbortSignal;
  onUpdate?: (job: JobResponse) => void;
};

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(new DOMException("Polling aborted", "AbortError"));
      },
      { once: true }
    );
  });
}

// Polls GET /api/jobs/{id} until it reaches a terminal state, calling
// onUpdate on every tick so the UI can show the real backend stage/progress
// instead of a single generic "hang tight" message. Guards against exactly
// the failure mode a dead/zombied backend worker causes: a request that never
// answers and never errors. Two independent safety nets:
//   - a per-request timeout, so one unresponsive poll doesn't block forever
//   - a "stalled" detector, so a job stuck reporting the same
//     status/progress/message for too long surfaces as an error rather than
//     spinning indefinitely.
export async function pollJob(jobId: string, options: JobPollOptions = {}): Promise<JobResponse> {
  const {
    intervalMs = 1500,
    requestTimeoutMs = 10_000,
    staleAfterMs = 45_000,
    overallTimeoutMs = 10 * 60_000,
    signal,
    onUpdate
  } = options;

  const startedAt = Date.now();
  let lastSignature = "";
  let lastChangedAt = startedAt;

  while (true) {
    if (signal?.aborted) throw new DOMException("Polling aborted", "AbortError");
    if (Date.now() - startedAt > overallTimeoutMs) {
      throw new JobTimeoutError("Generation is taking far longer than expected. Please try again.");
    }

    const job = await getJob(jobId, { timeoutMs: requestTimeoutMs, signal });
    onUpdate?.(job);

    if (job.status === "completed") return job;
    if (job.status === "failed") {
      throw new Error(job.error || job.message || "Generation failed.");
    }

    const now = Date.now();
    const signature = `${job.status}|${job.progress}|${job.message}`;
    if (signature !== lastSignature) {
      lastSignature = signature;
      lastChangedAt = now;
    } else if (now - lastChangedAt > staleAfterMs) {
      throw new JobStalledError(
        `Still on "${job.message}" after ${Math.round(staleAfterMs / 1000)}s with no progress - the server may have stalled.`
      );
    }

    await delay(intervalMs, signal);
  }
}

export { API_BASE_URL };
