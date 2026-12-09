"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { api, withParams, type ResultsResponse, type StatusResponse, type UploadResponse } from "@/lib/client/api";
import { ComparisonPlayer, type TrackKey } from "@/lib/client/ComparisonPlayer";
import { PRESETS } from "@/lib/settings";
import ExportPanel from "./ExportPanel";
import ResultsInfo from "./ResultsInfo";
import SettingsPanel, { type UiSettings } from "./SettingsPanel";
import UploadDropzone from "./UploadDropzone";
import Waveform from "./Waveform";

const PREVIEW_SEC = 10;
const TRACKS: { key: TrackKey; label: string; color: string; hotkey: string }[] = [
  { key: "original", label: "Original", color: "#7c8db5", hotkey: "1" },
  { key: "cleaned", label: "Cleaned", color: "#4fd1a5", hotkey: "2" },
  { key: "difference", label: "Difference / removed", color: "#f6ad55", hotkey: "3" },
];

type Phase = "idle" | "uploading" | "ready" | "processing" | "loading" | "done";

const fmt = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

const defaultSettings: UiSettings = {
  tab: "preset",
  mode: "bright",
  preset: "standard",
  fixes: structuredClone(PRESETS.standard.fixes),
  strength: 1,
  sectionAdaptive: true,
};

export default function AudioCleanupApp() {
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState<string | null>(null);
  const [upload, setUpload] = useState<UploadResponse | null>(null);
  const [inputBuffer, setInputBuffer] = useState<AudioBuffer | null>(null);
  const [previewStart, setPreviewStart] = useState<number | null>(null);
  const [settings, setSettings] = useState<UiSettings>(defaultSettings);
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [results, setResults] = useState<ResultsResponse | null>(null);
  const [buffers, setBuffers] = useState<Record<TrackKey, AudioBuffer> | null>(null);
  const [track, setTrack] = useState<TrackKey>("cleaned");
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [diffBoost, setDiffBoost] = useState(12);
  const playerRef = useRef<ComparisonPlayer | null>(null);
  const pollRef = useRef(0);
  const uploadRef = useRef(0);

  const player = useCallback(() => {
    if (!playerRef.current) {
      playerRef.current = new ComparisonPlayer();
      playerRef.current.onEnded = () => { setPlaying(false); setTime(0); };
    }
    return playerRef.current;
  }, []);

  useEffect(() => () => { pollRef.current++; uploadRef.current++; playerRef.current?.dispose(); }, []);

  useEffect(() => { playerRef.current?.setDifferenceBoost(diffBoost); }, [diffBoost, buffers]);

  // Playhead animation.
  useEffect(() => {
    if (!playing) return;
    let raf = 0;
    const tick = () => { setTime(playerRef.current?.currentTime ?? 0); raf = requestAnimationFrame(tick); };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing]);

  const togglePlay = useCallback(() => {
    const p = playerRef.current;
    if (!p || !buffers) return;
    if (p.playing) { p.pause(); setPlaying(false); setTime(p.currentTime); }
    else { void p.play(track).then(() => setPlaying(true)); }
  }, [buffers, track]);

  const selectTrack = useCallback((key: TrackKey) => {
    setTrack(key);
    playerRef.current?.switchTo(key);
  }, []);

  // Keyboard A/B: 1/2/3 switch, space play/pause.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (!buffers || tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;
      const t = TRACKS.find((x) => x.hotkey === e.key);
      if (t) { selectTrack(t.key); e.preventDefault(); }
      else if (e.code === "Space") { togglePlay(); e.preventDefault(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [buffers, selectTrack, togglePlay]);

  const reset = () => {
    pollRef.current++;
    uploadRef.current++;
    playerRef.current?.stop();
    setPlaying(false); setTime(0);
    setUpload(null); setInputBuffer(null); setPreviewStart(null);
    setResults(null); setBuffers(null); setStatus(null); setError(null);
    setPhase("idle");
  };

  const handleFile = async (file: File) => {
    reset();
    const token = uploadRef.current;
    setPhase("uploading");
    // Decode locally (in parallel with the upload) to show the input waveform immediately.
    const localDecode = file.arrayBuffer()
      .then((ab) => new OfflineAudioContext(1, 1, 44100).decodeAudioData(ab))
      .then((buffer) => {
        if (token === uploadRef.current) setInputBuffer(buffer);
        return buffer;
      })
      .catch(() => null);
    try {
      const res = await api.upload(file);
      if (token !== uploadRef.current) return;
      setUpload(res);
      setPhase("ready");
      const decoded = await localDecode;
      if (!decoded && token === uploadRef.current && res.format === "m4a") {
        try {
          const response = await fetch(withParams(res.upload_url, { bitDepth: 16 }));
          if (!response.ok) throw new Error(`Input audio request failed (${response.status})`);
          const bytes = await response.arrayBuffer();
          const buffer = await new OfflineAudioContext(1, 1, 44100).decodeAudioData(bytes);
          if (token === uploadRef.current) setInputBuffer(buffer);
        } catch (e) {
          if (token === uploadRef.current) setError(`Uploaded, but the input waveform could not be displayed: ${e instanceof Error ? e.message : "unknown error"}`);
        }
      }
    } catch (e) {
      if (token !== uploadRef.current) return;
      setError(e instanceof Error ? e.message : "Upload failed");
      setPhase("idle");
    }
  };

  const process = async (preview: boolean) => {
    if (!upload) return;
    const token = ++pollRef.current;
    playerRef.current?.stop();
    setPlaying(false); setTime(0);
    setError(null);
    setPhase("processing");
    setStatus(null);
    try {
      await api.process({
        job_id: upload.job_id,
        mode: settings.mode,
        preset: settings.preset,
        targeted_fixes: settings.tab === "targeted" ? settings.fixes : undefined,
        strength: settings.strength,
        section_adaptive: settings.sectionAdaptive,
        preview: preview ? { start_sec: previewStart ?? undefined, duration_sec: PREVIEW_SEC } : null,
      });
      for (;;) {
        await new Promise((r) => setTimeout(r, 600));
        if (token !== pollRef.current) return;
        const st = await api.status(upload.job_id);
        setStatus(st);
        if (st.status === "failed") throw new Error(st.error ?? "Processing failed");
        if (st.status === "complete") break;
      }
      setPhase("loading");
      const res = await api.results(upload.job_id);
      const urls = {
        original: withParams(res.original_url, { bitDepth: 16 }),
        cleaned: withParams(res.cleaned_url, { bitDepth: 16 }),
        difference: withParams(res.difference_url, { bitDepth: 16 }),
      };
      const loaded = await player().loadBuffers(urls);
      if (token !== pollRef.current) return;
      player().current = track;
      setResults(res);
      setBuffers(loaded);
      setPhase("done");
    } catch (e) {
      if (token !== pollRef.current) return;
      setError(e instanceof Error ? e.message : "Processing failed");
      setPhase(results ? "done" : "ready");
    }
  };

  const remove = async () => {
    if (!upload) return;
    try { await api.remove(upload.job_id); } catch { /* already gone */ }
    reset();
  };

  const busy = phase === "uploading" || phase === "processing" || phase === "loading";
  const duration = buffers?.original.duration ?? 0;
  const position = duration ? time / duration : 0;
  const inputDur = inputBuffer?.duration ?? upload?.input.duration_sec ?? 0;
  const previewRegion: [number, number] | null =
    results?.is_preview && results.preview_start_sec !== null && inputDur
      ? [results.preview_start_sec / inputDur, Math.min(1, (results.preview_start_sec + (buffers?.original.duration ?? PREVIEW_SEC)) / inputDur)]
      : previewStart !== null && inputDur
        ? [previewStart / inputDur, Math.min(1, (previewStart + PREVIEW_SEC) / inputDur)]
        : null;

  return (
    <main className="container">
      <header className="header">
        <div>
          <h1>Audio Softener</h1>
          <p className="muted">Neural-style artifact suppression for synthetic audio — remove metallic ringing, whistles, sibilance, vocal grain, hiss and harsh highs.</p>
        </div>
      </header>

      {error && <div className="alert" role="alert">{error}<button className="link" onClick={() => setError(null)}>dismiss</button></div>}

      <div className="layout">
        <section className="sidebar">
          {!upload ? (
            <div className="panel">
              <h2>1 · Upload</h2>
              <UploadDropzone disabled={busy} onFile={handleFile} />
              {phase === "uploading" && <p className="muted small">Uploading &amp; decoding…</p>}
            </div>
          ) : (
            <div className="panel">
              <div className="row space">
                <h2>1 · Source</h2>
                <button className="link" onClick={remove} disabled={busy} title="Delete job and all stored audio">Delete &amp; start over</button>
              </div>
              <div className="file-name" title={upload.filename}>{upload.filename}</div>
              <div className="muted small">
                {upload.format.toUpperCase()} · {upload.input.sample_rate} Hz · {upload.input.channels === 1 ? "mono" : `${upload.input.channels} ch`} · {fmt(upload.input.duration_sec)}
              </div>
              <div className="muted small">Auto-deleted {new Date(upload.expires_at).toLocaleDateString()}</div>
            </div>
          )}

          <SettingsPanel value={settings} onChange={setSettings} disabled={busy} />

          <div className="panel actions">
            <h2>2 · Process</h2>
            <button className="button" disabled={!upload || busy} onClick={() => process(true)}>
              Preview {PREVIEW_SEC}s clip{previewStart !== null ? ` @ ${fmt(previewStart)}` : " (loudest section)"}
            </button>
            <button className="button primary" disabled={!upload || busy} onClick={() => process(false)}>Process full track</button>
            {(phase === "processing" || phase === "loading") && (
              <div className="progress-wrap">
                <div className="progress"><div style={{ width: `${phase === "loading" ? 100 : status?.progress ?? 0}%` }} /></div>
                <div className="muted small">
                  {phase === "loading" ? "Loading results…" : status?.status === "queued" ? `Queued${status.queue_position ? ` (#${status.queue_position})` : ""}…` : `${status?.stage ?? "starting"} · ${status?.progress ?? 0}%`}
                </div>
              </div>
            )}
          </div>
        </section>

        <section className="main">
          {upload && (
            <div className="panel">
              <div className="row space">
                <h2>Input</h2>
                <span className="muted small">Click the waveform to choose where the preview clip starts</span>
              </div>
              <Waveform
                buffer={inputBuffer}
                label={inputBuffer ? "Full input" : "Full input (browser could not decode for display)"}
                color="#7c8db5"
                height={64}
                region={previewRegion}
                onSeek={(f) => setPreviewStart(Math.max(0, Math.min(f * inputDur, inputDur - PREVIEW_SEC)))}
              />
            </div>
          )}

          {buffers && results ? (
            <>
              <div className="panel">
                <div className="row space">
                  <h2>3 · Compare {results.is_preview && <span className="badge">preview</span>}</h2>
                  <div className="row">
                    <button className="button play" onClick={togglePlay}>{playing ? "❚❚ Pause" : "▶ Play"}</button>
                    <span className="time">{fmt(time)} / {fmt(duration)}</span>
                  </div>
                </div>
                <div className="segmented ab">
                  {TRACKS.map((t) => (
                    <button key={t.key} className={track === t.key ? "on" : ""} onClick={() => selectTrack(t.key)} title={`Hotkey ${t.hotkey}`}>
                      <span className="dot" style={{ background: t.color }} /> {t.label} <kbd>{t.hotkey}</kbd>
                    </button>
                  ))}
                </div>
                {TRACKS.map((t) => (
                  <Waveform
                    key={t.key}
                    buffer={buffers[t.key]}
                    label={t.label}
                    color={t.color}
                    active={track === t.key}
                    autoScale={t.key === "difference"}
                    position={position}
                    onSelect={() => selectTrack(t.key)}
                    onSeek={(f) => { playerRef.current?.seek(f * duration); setTime(f * duration); }}
                  />
                ))}
                <label className="row small boost">
                  Difference playback boost
                  <input type="range" min={0} max={30} step={1} value={diffBoost} onChange={(e) => setDiffBoost(Number(e.target.value))} />
                  <span className="value">+{diffBoost} dB</span>
                </label>
                <p className="muted small">Tip: press <kbd>1</kbd>/<kbd>2</kbd>/<kbd>3</kbd> to switch instantly while playing, <kbd>Space</kbd> to play/pause. The difference track should sound like noise/fizz — if you hear clear music in it, lower the strength.</p>
              </div>
              <ResultsInfo meta={results.processing_metadata} />
              <ExportPanel results={results} />
            </>
          ) : (
            !upload && (
              <div className="panel empty">
                <h2>How it works</h2>
                <ol className="small">
                  <li>Upload a WAV, MP3, FLAC or M4A file (AI-generated music or speech works best).</li>
                  <li>Pick a preset, or switch to <em>Targeted</em> for individual de-ring / de-ess / de-grain / de-hiss / high-taming controls.</li>
                  <li>Preview a 10-second clip, then process the full track.</li>
                  <li>A/B the original, cleaned and removed signals, then export at your chosen bit depth and sample rate.</li>
                </ol>
              </div>
            )
          )}
        </section>
      </div>
    </main>
  );
}
