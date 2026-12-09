"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ComparisonPlayer, type TrackKey } from "@/lib/client/ComparisonPlayer";
import { LocalAudioWorker } from "@/lib/client/LocalAudioWorker";
import type { AudioData } from "@/lib/dsp/audio";
import type { ProcessingMetadata } from "@/lib/dsp/pipeline";
import type { BitDepth } from "@/lib/dsp/wav";
import { PRESETS, resolveSettings } from "@/lib/settings";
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

type Phase = "idle" | "loading" | "ready" | "processing" | "exporting" | "done";

interface Source {
  filename: string;
  format: string;
  sampleRate: number;
  channels: number;
  duration: number;
}

interface LocalResults {
  isPreview: boolean;
  previewStart: number | null;
  metadata: ProcessingMetadata;
}

function toAudioBuffer(data: AudioData): AudioBuffer {
  const buffer = new AudioBuffer({ numberOfChannels: data.channels.length, length: data.channels[0].length, sampleRate: data.sampleRate });
  data.channels.forEach((channel, index) => buffer.getChannelData(index).set(channel));
  return buffer;
}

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
  const [upload, setUpload] = useState<Source | null>(null);
  const [inputBuffer, setInputBuffer] = useState<AudioBuffer | null>(null);
  const [previewStart, setPreviewStart] = useState<number | null>(null);
  const [settings, setSettings] = useState<UiSettings>(defaultSettings);
  const [status, setStatus] = useState<{ progress: number; stage: string } | null>(null);
  const [results, setResults] = useState<LocalResults | null>(null);
  const [buffers, setBuffers] = useState<Record<TrackKey, AudioBuffer> | null>(null);
  const [track, setTrack] = useState<TrackKey>("cleaned");
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [diffBoost, setDiffBoost] = useState(12);
  const playerRef = useRef<ComparisonPlayer | null>(null);
  const workerRef = useRef<LocalAudioWorker | null>(null);
  const sessionRef = useRef(0);
  const downloadUrls = useRef(new Set<string>());

  const player = useCallback(() => {
    if (!playerRef.current) {
      playerRef.current = new ComparisonPlayer();
      playerRef.current.onEnded = () => { setPlaying(false); setTime(0); };
    }
    return playerRef.current;
  }, []);

  useEffect(() => () => {
    sessionRef.current++;
    workerRef.current?.dispose();
    playerRef.current?.dispose();
    for (const url of downloadUrls.current) URL.revokeObjectURL(url);
    downloadUrls.current.clear();
  }, []);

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
    sessionRef.current++;
    workerRef.current?.dispose();
    workerRef.current = null;
    playerRef.current?.clearBuffers();
    for (const url of downloadUrls.current) URL.revokeObjectURL(url);
    downloadUrls.current.clear();
    setPlaying(false); setTime(0);
    setUpload(null); setInputBuffer(null); setPreviewStart(null);
    setResults(null); setBuffers(null); setStatus(null); setError(null);
    setPhase("idle");
  };

  const handleFile = async (file: File) => {
    reset();
    const token = sessionRef.current;
    setPhase("loading");
    try {
      const worker = new LocalAudioWorker();
      workerRef.current = worker;
      const bytes = await file.arrayBuffer();
      if (token !== sessionRef.current) return;
      const res = await worker.run({ type: "load", bytes }, [bytes]);
      if (token !== sessionRef.current) return;
      if (res.type !== "loaded") throw new Error("Unexpected audio worker response.");
      const buffer = toAudioBuffer(res.audio);
      setInputBuffer(buffer);
      setUpload({
        filename: file.name,
        format: res.format,
        sampleRate: res.originalSampleRate,
        channels: res.audio.channels.length,
        duration: buffer.duration,
      });
      setPhase("ready");
    } catch (e) {
      if (token !== sessionRef.current) return;
      workerRef.current?.dispose();
      workerRef.current = null;
      setError(e instanceof Error ? e.message : "Could not read the audio file");
      setPhase("idle");
    }
  };

  const process = async (preview: boolean) => {
    if (!upload || !workerRef.current) return;
    const token = sessionRef.current;
    playerRef.current?.stop();
    setPlaying(false); setTime(0);
    setError(null);
    setPhase("processing");
    setStatus(null);
    try {
      const resolved = resolveSettings({
        mode: settings.mode,
        preset: settings.preset,
        targeted_fixes: settings.tab === "targeted" ? settings.fixes : undefined,
        strength: settings.strength,
        section_adaptive: settings.sectionAdaptive,
      });
      const res = await workerRef.current.run(
        { type: "process", settings: resolved, preview, start: previewStart },
        [],
        (progress, stage) => { if (token === sessionRef.current) setStatus({ progress, stage }); },
      );
      if (token !== sessionRef.current) return;
      if (res.type !== "processed") throw new Error("Unexpected audio worker response.");
      const loaded = player().loadLocalBuffers(res.result);
      player().current = track;
      setResults({ isPreview: res.isPreview, previewStart: res.previewStart, metadata: res.result.metadata });
      setBuffers(loaded);
      setPhase("done");
    } catch (e) {
      if (token !== sessionRef.current) return;
      setError(e instanceof Error ? e.message : "Processing failed");
      setPhase(results ? "done" : "ready");
    }
  };

  const download = async (kind: TrackKey, bitDepth: BitDepth, sampleRate: number) => {
    if (!workerRef.current || !upload || !results || phase === "processing" || phase === "loading" || phase === "exporting") return;
    const token = sessionRef.current;
    setPhase("exporting");
    try {
      const res = await workerRef.current.run({ type: "export", kind, bitDepth, sampleRate });
      if (token !== sessionRef.current) return;
      if (res.type !== "exported") throw new Error("Unexpected audio worker response.");
      const url = URL.createObjectURL(new Blob([res.bytes], { type: "audio/wav" }));
      downloadUrls.current.add(url);
      const link = document.createElement("a");
      link.href = url;
      link.download = `${upload.filename.replace(/\.[^.]+$/, "")}_${kind}${results.isPreview ? "_preview" : ""}.wav`;
      link.click();
      setTimeout(() => { URL.revokeObjectURL(url); downloadUrls.current.delete(url); }, 60_000);
    } catch (e) {
      if (token === sessionRef.current) setError(e instanceof Error ? e.message : "Export failed.");
    } finally {
      if (token === sessionRef.current) setPhase("done");
    }
  };

  const busy = phase === "processing" || phase === "loading" || phase === "exporting";
  const duration = buffers?.original.duration ?? 0;
  const position = duration ? time / duration : 0;
  const inputDur = inputBuffer?.duration ?? upload?.duration ?? 0;
  const previewRegion: [number, number] | null =
    results?.isPreview && results.previewStart !== null && inputDur
      ? [results.previewStart / inputDur, Math.min(1, (results.previewStart + (buffers?.original.duration ?? PREVIEW_SEC)) / inputDur)]
      : previewStart !== null && inputDur
        ? [previewStart / inputDur, Math.min(1, (previewStart + PREVIEW_SEC) / inputDur)]
        : null;

  return (
    <main className="container">
      <header className="header">
        <div>
          <h1>Audio Softener</h1>
          <p className="muted">Clean audio privately in your browser. Your files are not uploaded or stored on a server.</p>
        </div>
      </header>

      {error && <div className="alert" role="alert">{error}<button className="link" onClick={() => setError(null)}>dismiss</button></div>}

      <div className="layout">
        <section className="sidebar">
          {!upload ? (
            <div className="panel">
              <h2>1 · Choose audio</h2>
              <UploadDropzone disabled={busy} onFile={handleFile} />
              {phase === "loading" && <p className="muted small">Decoding on your device…</p>}
            </div>
          ) : (
            <div className="panel">
              <div className="row space">
                <h2>1 · Source</h2>
                <button className="link" onClick={reset} disabled={busy} title="Clear audio from this browser session">Clear &amp; start over</button>
              </div>
              <div className="file-name" title={upload.filename}>{upload.filename}</div>
              <div className="muted small">
                {upload.format.toUpperCase()} · {upload.sampleRate} Hz · {upload.channels === 1 ? "mono" : `${upload.channels} ch`} · {fmt(upload.duration)}
              </div>
              <div className="muted small">Held in memory until you clear it or close this page.</div>
            </div>
          )}

          <SettingsPanel value={settings} onChange={setSettings} disabled={busy} />

          <div className="panel actions">
            <h2>2 · Process</h2>
            <button className="button" disabled={!upload || busy} onClick={() => process(true)}>
              Preview {PREVIEW_SEC}s clip{previewStart !== null ? ` @ ${fmt(previewStart)}` : " (loudest section)"}
            </button>
            <button className="button primary" disabled={!upload || busy} onClick={() => process(false)}>Process full track</button>
            {phase === "processing" && (
              <div className="progress-wrap">
                <div className="progress"><div style={{ width: `${status?.progress ?? 0}%` }} /></div>
                <div className="muted small">
                  {`${status?.stage ?? "starting"} · ${status?.progress ?? 0}%`}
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
                  <h2>3 · Compare {results.isPreview && <span className="badge">preview</span>}</h2>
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
              <ResultsInfo meta={results.metadata} />
              <ExportPanel isPreview={results.isPreview} disabled={busy} onExport={download} />
            </>
          ) : (
            !upload && (
              <div className="panel empty">
                <h2>How it works</h2>
                <ol className="small">
                  <li>Choose a WAV, MP3, FLAC or M4A file. Audio stays on your device.</li>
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
