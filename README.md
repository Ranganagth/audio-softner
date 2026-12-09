# Audio Softener — AI Audio Cleanup

This web app removes metallic ringing, fixed-frequency whistles, sibilance, vocal grain, hiss and harsh highs from audio. That audio is usually AI-generated music or speech. It is built with **Node.js + TypeScript + React (Next.js 16, App Router)**.

## Quick start

```bash
npm install
npm run dev          # http://localhost:3000 (development)
# or
npm run build && npm start   # production
npm test             # DSP unit tests (vitest)
npm run typecheck
```

Requires Node.js ≥ 20. No Python, GPU, ffmpeg or Redis needed.

## Architecture

```
Browser (React + Web Audio API)
  │  upload / settings / poll / A/B playback / export
  ▼
Next.js route handlers  /api/v1/*        (src/app/api/v1)
  │
  ▼
JobManager (in-process FIFO queue, WORKER_CONCURRENCY workers)   (src/lib/server/jobs.ts)
  │
  ▼
DSP pipeline (pure TypeScript)            (src/lib/dsp)
  preprocess → mid/side → analysis → segmented STFT → masks → iSTFT → crossfade → QA
  │
  ▼
Disk storage  storage/<job-id>/  (input, original, cleaned, difference WAV + job.json)
  auto-deleted after RETENTION_DAYS
```

| Spec component | Implementation here |
|---|---|
| Frontend (React + Web Audio) | Next.js client components, `ComparisonPlayer` (sample-accurate A/B with crossfaded switching) |
| API layer | Next.js route handlers (`/api/v1/*`) |
| Job queue (Celery/Redis) | In-process async queue persisted to `job.json`. It survives restarts, and interrupted jobs are marked failed. |
| Processing worker | The same Node process. Long passes are time-sliced so the API stays responsive. |
| Storage (S3/GCS) | Local disk (`STORAGE_DIR`), retention sweep every hour |
| Artifact model | **Approach A — rule-based detection** from the spec (no training needed). `computeMask` returns a time-frequency gain mask, so a trained U-Net could replace it later. |

## Signal processing pipeline

1. **Decode & preprocess**: WAV (8/16/24/32-bit int, 32/64-bit float), MP3 (mpg123 WASM), FLAC (WASM), and M4A (AAC or ALAC) are supported. Audio is resampled to 44.1 kHz. Multichannel is downmixed to stereo, then peak-normalized to 0.95, with the original level restored afterwards. Protected or unsupported M4A tracks cannot be decoded. Exports remain WAV.
2. **Mid/side**: The mid and side channels are processed independently. Side-channel sibilance decisions follow the mid channel, so the stereo image stays stable.
3. **Whole-track analysis** for each channel:
   - Noise floor: minimum statistics (10th percentile with bias compensation), then a spectral valley-following floor.
   - Sibilance statistics: the 4–10 kHz energy ratio, using mean and std.
   - Harsh-high balance.
   - Tonal peaks: a parallel **high-resolution STFT (n_fft 8192)**. A peak must stand at least 12 dB above its neighbourhood median and be present in at least 50% of frames.
4. **Section-adaptive, segmented processing**: The track is processed in 8 s segments with 1 s overlap. Each segment gets an intensity factor (0.75–1.25) from its HF energy compared with the track average. Segments are recombined with complementary linear crossfades, so there are no clicks.
5. **Mask modules** (STFT n_fft 2048, hop 512, Hann). Reductions are summed in dB and capped at 36 dB:
   - *De-ring / fixed tones*: notches at the detected peaks, plus dynamic suppression of narrow resonant peaks that stay above their neighbourhood (metallic ringing).
   - *De-ess*: frames flagged when the sibilance ratio exceeds mean + k·σ, with a smoothed band gain.
   - *De-grain*: suppresses noise-like fine-structure modulation in the 1–8 kHz range.
   - *De-hiss*: a Wiener-style gain against the noise floor, with temporal smoothing so it doesn't leave musical noise.
   - *Tame highs*: dynamic shelf reduction above the mode's cutoff when the HF/mid balance exceeds the track median.
6. **Blend**: `mask' = 1 − strength·(1 − mask)`. Reconstruction uses the iSTFT with the original phase (the spec's "noisy phase" approach).
7. **Outputs & QA**: The app produces the original, cleaned and difference (removed) signals. The difference is flagged as **over-processing** in two cases:
   - It is tonal, meaning spectral flatness is below 0.3 and lower than 1.5× the original's. Bins around deliberately removed whistles are excluded from this check.
   - Or it removes more than −6 dB of the signal's energy.

The **Bright** and **Deep** modes change the band edges and the sibilance and harshness sensitivity. The presets are `standard`, `intensive`, `gentle`, `ring_control` and `vocals_only` (mid channel only).

## API

All endpoints are under `/api/v1`.

| Method | Path | Description |
|---|---|---|
| POST | `/upload` | `multipart/form-data` with a `file` field. Returns `{ job_id, upload_url, status: "uploaded", format, input: { sample_rate, channels, duration_sec } }`. Returns 413 if the file is too large and 415 if it is unsupported or corrupt. |
| POST | `/process` | `{ job_id, mode?: "bright"\|"deep", preset?, strength?: 0-1, section_adaptive?: bool, targeted_fixes?: { fixed_tones\|sibilance\|vocal_grain\|hiss\|harshness: { enabled, strength } }, preview?: { start_sec?, duration_sec?: 1-30 } }`. Returns `{ job_id, status: "queued" }`. Returns 409 if the job is already queued or processing. |
| GET | `/status/{job_id}` | `{ status: "uploaded"\|"queued"\|"processing"\|"complete"\|"failed", progress: 0-100, stage, error? }` |
| GET | `/results/{job_id}` | `{ original_url, cleaned_url, difference_url, is_preview, preview_start_sec, processing_metadata: { duration_sec, model_version, settings_used, processing_time_ms, detections, segments, qa } }` |
| GET | `/jobs/{job_id}` | Full job record |
| DELETE | `/jobs/{job_id}` | Deletes the job and all of its audio files |
| GET | `/files/{job_id}/{original\|cleaned\|difference\|input}` | WAV export. The query options are `bitDepth=16\|24\|32` (16-bit is TPDF-dithered and 32 is float), `sampleRate=22050…96000`, and `download=1`. |
| GET | `/presets` | Lists the presets, fixes and modes with their default values |

Only the `targeted_fixes` keys you send override the chosen preset.

## Configuration (environment variables)

| Variable | Default | Purpose |
|---|---|---|
| `STORAGE_DIR` | `./storage` | Where job audio is stored |
| `MAX_UPLOAD_MB` | `100` | Upload size cap |
| `MAX_DURATION_SEC` | `900` | Maximum audio duration accepted |
| `RETENTION_DAYS` | `15` | Jobs are deleted automatically after this many days |
| `WORKER_CONCURRENCY` | `1` | Number of jobs processed in parallel |

## Performance

On a typical laptop CPU, a 3-minute stereo track takes about 25–35 s and a 10 s preview about 3–4 s. Peak memory is about 450 MB. For more throughput, run several instances behind a shared `STORAGE_DIR`, or move `runPipeline` into `worker_threads`.

## Testing

`tests/dsp.test.ts` covers these areas:
- FFT against a reference DFT.
- STFT/iSTFT perfect reconstruction.
- Mask blending.
- Segment crossfade identity.
- The WAV codec, plus rejection of corrupt input.
- Resampling.
- Whistle detection and suppression without hurting the music, with no false over-processing flag.
- Hiss reduction.
- Strength 0 is transparent.
- Edge cases: silence, clips under 1 s, mono, and 48 kHz input.

## Limitations / next steps

- There is no trained neural model. The `computeMask` interface is where a U-Net (for example ONNX Runtime for Node) would plug in.
- The queue runs in a single process. For horizontal scaling, swap `JobManager` for BullMQ/Redis and the disk for S3. The API contract stays the same.
