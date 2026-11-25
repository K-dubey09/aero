import type { Metadata, Viewport } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";
import { Toaster } from "@/components/ui/sonner";
import { ThemeProvider } from "@/components/airq/theme-provider";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "AeroGuard AI — India's Air Quality Command Center",
  description:
    "AI copilot for India's air. Pinpoint CPCB AQI for any city, district or locality, advanced forecast analytics, family health protection, activity planning and voice assistant.",
  keywords: ["air quality", "AQI", "CPCB", "India", "PM2.5", "health", "AI", "PromptWars"],
  manifest: "/manifest.webmanifest",
  icons: {
    icon: [{ url: "/icon.svg", type: "image/svg+xml" }],
    apple: "/icon.svg",
  },
  openGraph: {
    title: "AeroGuard AI — Air Quality Command Center",
    description: "Pinpoint AQI for any locality in India, AI briefings, family health radar and activity planning.",
    siteName: "AeroGuard AI",
    type: "website",
  },
};

export const viewport: Viewport = {
  themeColor: "#0a1512",
  width: "device-width",
  initialScale: 1,
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body
        className={`${geistSans.variable} ${geistMono.variable} antialiased bg-background text-foreground`}
      >
        <ThemeProvider>
          {children}
          <Toaster position="top-center" />
        </ThemeProvider>
      </body>
    </html>
  );
}
