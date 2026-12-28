import { apiVersion } from "./physics";
import type { components } from "./contract";
import type { Job, Scene, Candidate } from "./types";
export class Service {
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
      throw Error(
        "Enter the server URL, session token and a positive timeout.",
      );
    this.base = base.replace(/\/+$/, "");
  }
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
        ...(json ? { "Content-Type": "application/json" } : {}),
      },
      body: json ? JSON.stringify(body) : (body as FormData | undefined),
    }).catch((cause: unknown) => {
      throw new Error(
        `${method} ${path} failed. Check the server URL, connection and timeout. ${String(cause)}`,
        { cause },
      );
    });
    if (!response.ok)
      throw Error(response.status + " " + (await response.text()));
    try {
      return binary
        ? (new Uint8Array(await response.arrayBuffer()) as T)
        : await response.json();
    } catch (cause) {
      throw new Error("Incomplete or invalid response from " + path, { cause });
    }
  }
  async wait(job: Job, scene: boolean, status: (s: string) => void) {
    while (job.status === "queued" || job.status === "building") {
      status(job.stage);
      await new Promise((resolve) => setTimeout(resolve, 1000));
      job = await this.request<Job>((scene ? "/scenes/" : "/jobs/") + job.id);
    }
    if (job.status === "failed")
      throw Error(job.error?.stage + " · " + job.error?.message);
    return job;
  }
  artifact(ref: string) {
    const [id, name] = ref.split("/");
    return this.request<Uint8Array>(
      "/jobs/" + id + "/artifacts/" + name,
      undefined,
      "GET",
      true,
    );
  }
  async build(files: File[], status: (s: string) => void) {
    const health =
      await this.request<components["schemas"]["Health"]>("/health");
    if (health.version !== apiVersion)
      throw Error("Incompatible API version " + health.version);
    if (
      !health.capabilities ||
      typeof health.capabilities !== "object" ||
      Array.isArray(health.capabilities)
    )
      throw Error("Missing server capabilities");
    const data = new FormData();
    for (const file of files)
      data.append(file.type.startsWith("video/") ? "video" : "images", file);
    return this.wait(await this.request<Job>("/scenes", data), true, status);
  }
  async refine(
    frame: string,
    prior: string | undefined,
    points: number[][],
    box?: number[],
  ) {
    const data = new FormData();
    data.set("frame", frame);
    if (prior) data.set("prior", prior);
    data.set("points", JSON.stringify(points));
    if (box) data.set("box", JSON.stringify(box));
    const job = await this.wait(
      await this.request<Job>("/segmentations", data),
      false,
      () => {},
    );
    if (!job.candidates?.length)
      throw Error("No mask found. Select a different region.");
    return job.candidates[0];
  }
  async finish(id: string, objects: Candidate[], status: (s: string) => void) {
    const root = "/scenes/" + id;
    const job = await this.wait(
      await this.request<Job>(root + "/selection", { objects }, "PUT"),
      true,
      status,
    );
    if (job.status !== "ready") throw Error("Scene is not ready");
    const scene = await this.request<Scene>(root + "/manifest");
    const files: Record<string, Uint8Array> = {};
    for (const item of scene.objects)
      if (item.asset) {
        if (!/^[\w-]+\.glb$/.test(item.asset))
          throw Error("Invalid asset name");
        files[item.asset] = await this.request<Uint8Array>(
          root + "/assets/" + item.asset,
          undefined,
          "GET",
          true,
        );
      }
    return { scene, files };
  }
}

export class TrackingService {
  private base: string;
  constructor(
    base: string,
    private timeout = 15,
  ) {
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
  private async request<T>(
    path: string,
    method: "GET" | "POST",
    body?: object,
  ): Promise<T> {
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
    if (!response.ok)
      throw Error(response.status + " " + (await response.text()));
    return (await response.json()) as T;
  }
  status() {
    return this.request<components["schemas"]["TrackingStatus"]>(
      "/tracking/status",
      "GET",
    );
  }
  start(config?: components["schemas"]["TrackingConfig"]) {
    return this.request<components["schemas"]["TrackingStatus"]>(
      "/tracking/start",
      "POST",
      config,
    );
  }
  stop() {
    return this.request<components["schemas"]["TrackingStatus"]>(
      "/tracking/stop",
      "POST",
    );
  }
  cameras() {
    return this.request<components["schemas"]["CamerasResponse"]>(
      "/tracking/cameras",
      "GET",
    );
  }
  videoUrl() {
    return `${this.base}/tracking/video`;
  }
}
