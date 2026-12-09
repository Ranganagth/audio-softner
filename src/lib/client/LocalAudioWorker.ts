import type { WorkerRequest, WorkerResponse } from "./audio-worker";

type Command = WorkerRequest extends infer R ? R extends { id: number } ? Omit<R, "id"> : never : never;

export class LocalAudioWorker {
  private worker = new Worker(new URL("./audio-worker.ts", import.meta.url));
  private nextId = 0;
  private failure: Error | null = null;
  private pending = new Map<number, {
    resolve: (response: WorkerResponse) => void;
    reject: (error: Error) => void;
    progress?: (progress: number, stage: string) => void;
  }>();

  constructor() {
    this.worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
      const response = event.data;
      const pending = this.pending.get(response.id);
      if (!pending) return;
      if (response.type === "progress") {
        pending.progress?.(response.progress, response.stage);
        return;
      }
      this.pending.delete(response.id);
      if (response.type === "error") pending.reject(new Error(response.message));
      else pending.resolve(response);
    };
    this.worker.onerror = (event) => {
      this.failure = new Error(event.message || "Audio worker failed.");
      for (const pending of this.pending.values()) pending.reject(this.failure);
      this.pending.clear();
    };
    this.worker.onmessageerror = () => {
      this.failure = new Error("Could not read the audio worker response.");
      for (const pending of this.pending.values()) pending.reject(this.failure);
      this.pending.clear();
    };
  }

  run(command: Command, transfer: Transferable[] = [], progress?: (progress: number, stage: string) => void): Promise<WorkerResponse> {
    if (this.failure) return Promise.reject(this.failure);
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, progress });
      try {
        this.worker.postMessage({ ...command, id }, transfer);
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  dispose() {
    this.worker.terminate();
    for (const pending of this.pending.values()) pending.reject(new Error("Audio session closed."));
    this.pending.clear();
  }
}
