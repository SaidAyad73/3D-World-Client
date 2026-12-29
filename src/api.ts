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
  material?: string;
  physics?: PhysicsData;
};
/** Progress snapshot emitted while polling build jobs or downloading scene assets. */
export type ProgressUpdate = {
  phase: "queued" | "building" | "downloading";
  stage: string;
  jobId?: string;
  detail?: string;
};

/** REST client for uploading media, refining masks, estimating physics, and fetching reconstructed scenes. */
export class Service {
  /**
   * Creates a backend client after validating the server URL, bearer token, and request timeout.
   * @param base Base HTTP(S) URL of the reconstruction server.
   * @param token Bearer session token sent in the Authorization header.
   * @param timeout Per-request timeout in seconds.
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
   * @param path Endpoint path relative to the base URL.
   * @param body Optional JSON object or FormData payload.
   * @param method HTTP method; defaults to POST when a body is provided, otherwise GET.
   * @param binary When true, returns the response body as a `Uint8Array`.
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
   * @param scene When true, polls `/scenes/{id}`; otherwise polls `/jobs/{id}`.
   * @param onProgress Optional callback invoked before each polling interval.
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
   */
  artifact(ref: string) {
    const [id, name] = ref.split("/");
    return this.request<Uint8Array>("/jobs/" + id + "/artifacts/" + name, undefined, "GET", true);
  }

  /**
   * Checks server API compatibility, uploads source photos or video, and waits for candidate selection.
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
  /** Returns the current status of the local tracking worker. */
  status() {
    return this.request<components["schemas"]["TrackingStatus"]>("/tracking/status", "GET");
  }
  /** Starts the local tracking worker with optional camera configuration. */
  start(config?: components["schemas"]["TrackingConfig"]) {
    return this.request<components["schemas"]["TrackingStatus"]>("/tracking/start", "POST", config);
  }
  /** Stops the running local tracking worker. */
  stop() {
    return this.request<components["schemas"]["TrackingStatus"]>("/tracking/stop", "POST");
  }
  /** Lists camera indices available to the local tracking service. */
  cameras() {
    return this.request<components["schemas"]["CamerasResponse"]>("/tracking/cameras", "GET");
  }
  /** Returns the URL of the mirrored MJPEG camera stream. */
  videoUrl() {
    return `${this.base}/tracking/video`;
  }
}
