import "./globals.css";
import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Confluence Radar",
  description: "Prime Oscillator levels and fib hits for Bitget perpetuals.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
