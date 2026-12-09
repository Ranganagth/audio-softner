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
  ├─ Local file selection and A/B playback
  └─ Web Worker: decode → preprocess → analysis → STFT masks → iSTFT → QA → WAV export
```

Audio is never uploaded by the app. It is held in browser memory until the user clears it,
reloads or closes the page. Downloaded WAVs are saved to the location chosen in the browser.
There is no account, cloud storage, persistent browser storage or audio processing API.
The former `/api/v1` endpoints have been removed; previous server-side installations may
still contain previously uploaded files in their old `storage` directory and need separate cleanup.

The DSP uses **Approach A — rule-based detection**, not a trained neural model.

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

## Deployment

Deploy the Next.js project to Netlify with `npm run build`. The application code is served
over the network, but the selected audio and generated WAVs are processed locally and are
not sent to Netlify. No storage service, function or backend environment variables are needed.

## Performance

Processing speed and memory usage depend on the browser and device. Files are limited to
100 MiB and 15 minutes; decoded audio and comparison tracks can use substantially more
memory than the compressed input. Keep the tab open while processing.

## Testing

`tests/dsp.test.ts` covers these areas:
- FFT against a reference DFT.
- STFT/iSTFT perfect reconstruction.
- Mask blending.
- Segment crossfade identity.
- The WAV codec, plus rejection of corrupt input.
- AAC and Apple Lossless M4A decoding.
- Resampling.
- Whistle detection and suppression without hurting the music, with no false over-processing flag.
- Hiss reduction.
- Strength 0 is transparent.
- Edge cases: silence, clips under 1 s, mono, and 48 kHz input.

## Limitations / next steps

- There is no trained neural model.
- Audio is not saved across page reloads. Export results before closing the page.
