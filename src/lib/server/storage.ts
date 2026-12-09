import { promises as fs } from "node:fs";
import path from "node:path";
import { decodeWav, encodeWav } from "../dsp/wav";
import type { AudioData } from "../dsp/audio";

export const STORAGE_DIR = path.resolve(
  /*turbopackIgnore: true*/ process.env.STORAGE_DIR ?? path.join(/*turbopackIgnore: true*/ process.cwd(), "storage"),
);
export const RESULT_KINDS = ["original", "cleaned", "difference", "input"] as const;
export type ResultKind = (typeof RESULT_KINDS)[number];

const JOB_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const isValidJobId = (id: string) => JOB_ID_RE.test(id);

export function jobDir(jobId: string): string {
  if (!isValidJobId(jobId)) throw new Error("Invalid job id");
  return path.join(STORAGE_DIR, jobId);
}

export const audioPath = (jobId: string, kind: ResultKind) => path.join(jobDir(jobId), `${kind}.wav`);

export async function writeAudio(jobId: string, kind: ResultKind, audio: AudioData): Promise<void> {
  await fs.mkdir(jobDir(jobId), { recursive: true });
  const tmp = `${audioPath(jobId, kind)}.tmp`;
  await fs.writeFile(tmp, encodeWav(audio, 32));
  await fs.rename(tmp, audioPath(jobId, kind));
}

export async function readAudio(jobId: string, kind: ResultKind): Promise<AudioData> {
  return decodeWav(new Uint8Array(await fs.readFile(audioPath(jobId, kind))));
}

export async function removeJobDir(jobId: string): Promise<void> {
  await fs.rm(jobDir(jobId), { recursive: true, force: true });
}
