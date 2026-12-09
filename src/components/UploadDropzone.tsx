"use client";

import { useRef, useState } from "react";

interface Props {
  disabled?: boolean;
  onFile: (file: File) => void;
}

const ACCEPT = ".wav,.mp3,.flac,.m4a,audio/wav,audio/x-wav,audio/mpeg,audio/flac,audio/x-flac,audio/mp4,audio/x-m4a";
const MAX_MB = 100;

export default function UploadDropzone({ disabled, onFile }: Props) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [drag, setDrag] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const accept = (file: File | undefined) => {
    if (!file) return;
    if (!/\.(wav|mp3|flac|m4a)$/i.test(file.name)) return setError("Please choose a WAV, MP3, FLAC or M4A file.");
    if (file.size > MAX_MB * 1024 * 1024) return setError(`File is larger than ${MAX_MB} MB.`);
    setError(null);
    onFile(file);
  };

  return (
    <div
      className={`dropzone ${drag ? "drag" : ""} ${disabled ? "disabled" : ""}`}
      onClick={() => !disabled && inputRef.current?.click()}
      onDragOver={(e) => { e.preventDefault(); if (!disabled) setDrag(true); }}
      onDragLeave={() => setDrag(false)}
      onDrop={(e) => { e.preventDefault(); setDrag(false); if (!disabled) accept(e.dataTransfer.files[0]); }}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => { if (e.key === "Enter" && !disabled) inputRef.current?.click(); }}
    >
      <input ref={inputRef} type="file" accept={ACCEPT} hidden onChange={(e) => { accept(e.target.files?.[0]); e.target.value = ""; }} />
      <div className="dropzone-icon">⤓</div>
      <div><strong>Drop an audio file here</strong> or click to browse</div>
      <div className="muted small">WAV, MP3, FLAC or M4A · up to {MAX_MB} MB</div>
      {error && <div className="error small">{error}</div>}
    </div>
  );
}
