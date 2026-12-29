/**
 * HTTP clients for the 3D scene reconstruction backend and the local human tracking control service.
 */
import { apiVersion } from "./physics";
import type { components } from "./contract";
import type { Job, Scene, Candidate } from "./types";

/** Physics component payload for a single object in a scene manifest. */
export type PhysicsData = Scene["objects"][number]["physics"];
/** Segmentation candidate extended with optional material and custom physics overrides. */
export type CandidateExt = Candidate & {
  /** Optional free-text material hint forwarded to physics estimation. */
  material?: string;
  /** Optional custom rigid-body and contact physics overrides. */
  physics?: PhysicsData;
};
/** Progress snapshot emitted while polling build jobs or downloading scene assets. */
export type ProgressUpdate = {
  /** High-level lifecycle phase of the active operation. */
  phase: "queued" | "building" | "downloading";
  /** Backend stage name reported by the server or download step identifier. */
  stage: string;
  /** Identifier of the server job being tracked, when available. */
  jobId?: string;
  /** Optional human-readable detail string for the current step. */
  detail?: string;
};

/** REST client for uploading media, refining masks, estimating physics, and fetching reconstructed scenes. */
export class Service {
  /**
   * Creates a backend client after validating the server URL, bearer token, and request timeout.
   * @param base Base HTTP(S) URL of the reconstruction server. Trailing slashes are stripped.
   * @param token Bearer session token sent in the `Authorization` header.
   * @param timeout Per-request timeout in seconds (must be finite and positive).
   * @throws {Error} When the URL is invalid/non-HTTP(S), includes credentials/query/hash, token is empty, or timeout is not positive.
   */
  constructor(
    private base: string,
    private token: string,
    private timeout: number,
  ) {
    const url = new URL(base);
    if (
      !["https:", "http:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !token ||
      !Number.isFinite(timeout) ||
      !(timeout > 0)
    )
      throw Error("Enter the server URL, session token and a positive timeout.");
    this.base = base.replace(/\/+$/, "");
  }

  /**
   * Sends an authenticated request to the reconstruction server and parses JSON or binary responses.
   * @param path Endpoint path relative to the configured base URL.
   * @param body Optional JSON object or `FormData` request payload.
   * @param method HTTP method; defaults to `POST` when a body is provided, otherwise `GET`.
   * @param binary When `true`, returns the raw response body as a `Uint8Array`.
   * @returns Parsed JSON payload or raw binary buffer typed as `T`.
   * @throws {Error} On network/timeout failure, non-2xx HTTP status, or invalid/incomplete response body.
   */
  async request<T>(
    path: string,
    body?: FormData | object,
    method = body ? "POST" : "GET",
    binary = false,
  ): Promise<T> {
    const json = body && !(body instanceof FormData);
    const response = await fetch(this.base + path, {
      method,
      signal: AbortSignal.timeout(this.timeout * 1000),
      redirect: "error",
      headers: {
        Authorization: "Bearer " + this.token,
        "ngrok-skip-browser-warning": "1",
        ...(json ? { "Content-Type": "application/json" } : {}),
      },
      body: json ? JSON.stringify(body) : (body as FormData | undefined),
    }).catch((cause: unknown) => {
      throw new Error(
        `${method} ${path} failed. Check the server URL, connection and timeout. ${String(cause)}`,
        { cause },
      );
    });
    if (!response.ok) throw Error(response.status + " " + (await response.text()));
    try {
      return binary ? (new Uint8Array(await response.arrayBuffer()) as T) : await response.json();
    } catch (cause) {
      throw new Error("Incomplete or invalid response from " + path, { cause });
    }
  }

  /**
   * Polls a scene or generic job until it leaves the `queued` and `building` states.
   * @param job Initial job record returned by the server.
   * @param scene When `true`, polls `/scenes/{id}`; otherwise polls `/jobs/{id}`.
   * @param onProgress Optional callback invoked with each intermediate status snapshot.
   * @returns Final settled job record (status is not `queued`, `building`, or `failed`).
   * @throws {Error} When the job transitions to `failed` or a polling request fails.
   */
  async wait(job: Job, scene: boolean, onProgress?: (u: ProgressUpdate) => void) {
    while (job.status === "queued" || job.status === "building") {
      onProgress?.({ phase: job.status, stage: job.stage, jobId: job.id });
      await new Promise((resolve) => setTimeout(resolve, 800));
      job = await this.request<Job>((scene ? "/scenes/" : "/jobs/") + job.id);
    }
    if (job.status === "failed") throw Error(job.error?.stage + " · " + job.error?.message);
    return job;
  }

  /**
   * Downloads a binary job artifact referenced as `<jobId>/<artifactName>`.
   * @param ref Slash-separated artifact reference containing the job ID and artifact filename.
   * @returns Raw artifact bytes.
   * @throws {Error} On network failure or non-2xx response from `/jobs/{id}/artifacts/{name}`.
   */
  artifact(ref: string) {
    const [id, name] = ref.split("/");
    return this.request<Uint8Array>("/jobs/" + id + "/artifacts/" + name, undefined, "GET", true);
  }

  /**
   * Checks server API compatibility, uploads source photos or video, and waits for candidate selection.
   * @param files Image or video files to upload to `/scenes`.
   * @param onProgress Optional callback receiving upload and job polling progress updates.
   * @returns Settled scene build job record (expected to be `awaiting_selection`).
   * @throws {Error} When the server API version mismatches, capabilities are missing, or upload/build fails.
   */
  async build(files: File[], onProgress?: (u: ProgressUpdate) => void) {
    const health = await this.request<components["schemas"]["Health"]>("/health");
    if (health.version !== apiVersion) throw Error("Incompatible API version " + health.version);
    if (!health.capabilities || typeof health.capabilities !== "object" || Array.isArray(health.capabilities))
      throw Error("Missing server capabilities");
    const data = new FormData();
    for (const file of files) data.append(file.type.startsWith("video/") ? "video" : "images", file);
    onProgress?.({ phase: "queued", stage: "upload" });
    return this.wait(await this.request<Job>("/scenes", data), true, onProgress);
  }

  /**
   * Requests SAM segmentation refinement from point prompts, a bounding box, or a text prompt.
   * @param frame Frame artifact reference to segment.
   * @param prior Optional prior mask artifact reference to refine incrementally.
   * @param points Prompt points as `[x, y, label]` tuples (`1` positive, `0` negative).
   * @param box Optional bounding box `[x1, y1, x2, y2]` in pixel coordinates.
   * @param text Optional text prompt identifying the target object.
   * @returns Non-empty array of refined segmentation candidates.
   * @throws {Error} When the job fails or returns no candidate masks.
   */
  async refine(
    frame: string,
    prior: string | undefined,
    points: number[][],
    box?: number[],
    text?: string,
  ) {
    const data = new FormData();
    data.set("frame", frame);
    if (prior) data.set("prior", prior);
    data.set("points", JSON.stringify(points));
    if (box) data.set("box", JSON.stringify(box));
    if (text) data.set("text", text);
    const job = await this.wait(await this.request<Job>("/segmentations", data), false);
    if (!job.candidates?.length) throw Error("No mask found. Select a different region or prompt.");
    return job.candidates;
  }

  /**
   * Requests an estimated physics payload for an object given its label, dimensions, units, and material.
   * @param label Human-readable object label (falls back to `"object"` when blank).
   * @param size Object bounding dimensions `[width, height, depth]`.
   * @param units Scene length unit string (`"m"` or `"relative"`).
   * @param material Optional material hint (defaults to `"unknown"`).
   * @returns Estimated rigid-body and contact physics payload.
   * @throws {Error} When the estimation job fails or returns no result.
   */
  async estimatePhysics(
    label: string,
    size: [number, number, number],
    units: string,
    material = "unknown",
  ): Promise<PhysicsData> {
    const body = { label: label.trim() || "object", size, units, material: material.trim() || "unknown" };
    const job = await this.wait(await this.request<Job>("/physics-estimates", body), false);
    if (!job.result) throw Error("Server returned no physics estimate.");
    return job.result as PhysicsData;
  }

  /**
   * Submits finalized candidate selections, waits for assembly, and downloads the manifest and GLB assets.
   * @param id Scene job identifier.
   * @param objects Selected candidate objects with optional labels, materials, and physics overrides.
   * @param onProgress Optional callback receiving assembly and asset download progress updates.
   * @returns Object containing the parsed scene `manifest` and a map of asset filenames to GLB bytes.
   * @throws {Error} When the scene does not reach `ready`, an asset filename is invalid, or any download fails.
   */
  async finish(id: string, objects: CandidateExt[], onProgress?: (u: ProgressUpdate) => void) {
    const root = "/scenes/" + id;
    const job = await this.wait(await this.request<Job>(root + "/selection", { objects }, "PUT"), true, onProgress);
    if (job.status !== "ready") throw Error("Scene is not ready");
    onProgress?.({ phase: "downloading", stage: "manifest", jobId: id, detail: "Fetching scene manifest" });
    const scene = await this.request<Scene>(root + "/manifest");
    const files: Record<string, Uint8Array> = {};
    const withAssets = scene.objects.filter((o) => Boolean(o.asset));
    for (let i = 0; i < withAssets.length; i++) {
      const item = withAssets[i];
      if (!/^[\w-]+\.glb$/.test(item.asset!)) throw Error("Invalid asset name");
      onProgress?.({
        phase: "downloading",
        stage: "assets",
        jobId: id,
        detail: `Downloading mesh ${i + 1}/${withAssets.length} (${item.label})`,
      });
      files[item.asset!] = await this.request<Uint8Array>(root + "/assets/" + item.asset, undefined, "GET", true);
    }
    return { scene, files };
  }
}

/** REST client for controlling the local human tracking worker and locating its video stream. */
export class TrackingService {
  private base: string;
  /**
   * Creates a tracking service client after validating the HTTP(S) base URL and timeout.
   * @param base Base HTTP(S) URL of the local tracking control server. Trailing slashes are stripped.
   * @param timeout Per-request timeout in seconds (defaults to `15`).
   * @throws {Error} When the URL is invalid/non-HTTP(S), includes credentials/query/hash, or timeout is not positive.
   */
  constructor(base: string, private timeout = 15) {
    const url = new URL(base);
    if (
      !["https:", "http:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !Number.isFinite(timeout) ||
      !(timeout > 0)
    )
      throw Error("Enter a valid tracking service URL.");
    this.base = base.replace(/\/+$/, "");
  }
  /**
   * Sends a JSON HTTP request to the local tracking control server.
   * @param path Endpoint path relative to the base URL.
   * @param method HTTP method (`GET` or `POST`).
   * @param body Optional JSON request payload.
   * @returns Parsed JSON response typed as `T`.
   * @throws {Error} On network/timeout error or non-2xx HTTP status.
   */
  private async request<T>(path: string, method: "GET" | "POST", body?: object): Promise<T> {
    const response = await fetch(this.base + path, {
      method,
      signal: AbortSignal.timeout(this.timeout * 1000),
      redirect: "error",
      headers: body ? { "Content-Type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
    }).catch((cause: unknown) => {
      throw new Error(
        `${method} ${path} failed. Check the tracking service URL and make sure it is running. ${String(cause)}`,
        { cause },
      );
    });
    if (!response.ok) throw Error(response.status + " " + (await response.text()));
    return (await response.json()) as T;
  }
  /**
   * Returns the current status of the local tracking worker.
   * @returns Worker status including running flag, WebSocket URL, and error message if any.
   */
  status() {
    return this.request<components["schemas"]["TrackingStatus"]>("/tracking/status", "GET");
  }
  /**
   * Starts the local tracking worker with optional camera configuration.
   * @param config Optional tracking configuration payload (e.g. camera index).
   * @returns Updated tracking worker status.
   */
  start(config?: components["schemas"]["TrackingConfig"]) {
    return this.request<components["schemas"]["TrackingStatus"]>("/tracking/start", "POST", config);
  }
  /**
   * Stops the running local tracking worker.
   * @returns Updated tracking worker status.
   */
  stop() {
    return this.request<components["schemas"]["TrackingStatus"]>("/tracking/stop", "POST");
  }
  /**
   * Lists camera indices available to the local tracking service.
   * @returns Response containing available camera descriptors.
   */
  cameras() {
    return this.request<components["schemas"]["CamerasResponse"]>("/tracking/cameras", "GET");
  }
  /**
   * Returns the URL of the mirrored MJPEG camera stream aligned with landmarks.
   * @returns Absolute URL for `/tracking/video`.
   */
  videoUrl() {
    return `${this.base}/tracking/video`;
  }
}
