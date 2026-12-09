import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Audio Softener · AI Audio Cleanup",
  description: "Remove metallic ringing, sibilance, vocal grain, hiss and harsh highs from AI-generated audio.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
