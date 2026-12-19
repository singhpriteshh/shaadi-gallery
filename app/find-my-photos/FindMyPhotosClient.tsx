"use client";

import { useState, useRef, useCallback, useEffect } from "react";
import { motion, AnimatePresence } from "framer-motion";
import {
  loadModels,
  loadIndex,
  extractDescriptor,
  averageDescriptors,
  findMatches,
  type MatchResult,
} from "@/lib/face-match";
import { formatEventName, EVENT_DETAILS } from "@/lib/shared";
import MasonryGrid from "@/components/MasonryGrid";
import Lightbox from "@/components/Lightbox";
import Link from "next/link";

type Status =
  | "idle"
  | "loading-models"
  | "camera-active"
  | "scanning"
  | "results"
  | "no-results"
  | "error";

const CLOUD_NAME = "dwcrdvkzz";

function cloudinaryUrl(publicId: string, width: number): string {
  return `https://res.cloudinary.com/${CLOUD_NAME}/image/upload/f_auto,q_auto,w_${width}/${publicId}`;
}

export default function FindMyPhotosClient() {
  const [status, setStatus] = useState<Status>("idle");
  const [statusMessage, setStatusMessage] = useState("");
  const [matches, setMatches] = useState<MatchResult[]>([]);
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const [selfieDataUrl, setSelfieDataUrl] = useState<string | null>(null);
  const [videoReady, setVideoReady] = useState(false);
  const [eventFilter, setEventFilter] = useState<string | null>(null);
  const [hint, setHint] = useState("");

  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Callback ref — fires the moment the <video> element is mounted in the DOM.
  // This avoids the race condition with AnimatePresence exit animations.
  const videoCallbackRef = useCallback(
    (node: HTMLVideoElement | null) => {
      videoRef.current = node;
      if (node && streamRef.current) {
        node.srcObject = streamRef.current;

        const onCanPlay = () => {
          node.play().then(() => {
            setVideoReady(true);
          }).catch(console.error);
        };

        // If metadata already loaded (unlikely but safe)
        if (node.readyState >= 2) {
          onCanPlay();
        } else {
          node.addEventListener("canplay", onCanPlay, { once: true });
        }
      }
    },
    [] // stable — streamRef is a ref, not a dependency
  );

  // Warm up models + gallery index in the background so searching feels instant.
  useEffect(() => {
    const t = setTimeout(() => {
      loadModels().catch(() => {});
      loadIndex().catch(() => {});
    }, 300);
    return () => clearTimeout(t);
  }, []);

  // Cleanup camera on unmount
  useEffect(() => {
    return () => {
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop());
      }
    };
  }, []);

  const stopCamera = useCallback(() => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    setVideoReady(false);
  }, []);

  const startCamera = useCallback(async () => {
    try {
      setStatus("loading-models");
      setStatusMessage("Starting camera...");
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "user", width: { ideal: 1280 }, height: { ideal: 960 } },
      });
      streamRef.current = stream;

      // Set status — the useEffect above will attach the stream to the video element
      setStatus("camera-active");
      setStatusMessage("");
    } catch (err) {
      console.error("Camera error:", err);
      setStatus("error");
      setStatusMessage(
        "Could not access camera. Please allow camera permission or use the upload option."
      );
    }
  }, []);

  const processImages = useCallback(async (frames: HTMLCanvasElement[]) => {
    setStatus("loading-models");
    setStatusMessage("Loading face recognition...");
    try {
      await loadModels();
    } catch (err) {
      console.error("Model load error:", err);
      setStatus("error");
      setStatusMessage("Couldn't load the face recognition models. Check your connection and try again.");
      return;
    }

    setStatus("scanning");
    setStatusMessage("Detecting your face...");
    try {
      const found = [];
      for (const f of frames) {
        const r = await extractDescriptor(f);
        if (r) found.push(r);
      }

      if (!found.length) {
        setStatus("no-results");
        setHint("");
        setStatusMessage(
          "We couldn't find a face. Use a well-lit, front-facing photo with your whole face visible (no sunglasses or heavy filters)."
        );
        return;
      }

      const best = Math.max(...found.map((r) => r.quality.size));
      if (best < 0.12) {
        setStatus("no-results");
        setHint("");
        setStatusMessage("Your face looks too small in the photo. Move closer or crop in, then try again.");
        return;
      }
      setHint(
        found.some((r) => r.quality.faceCount > 1)
          ? "Several faces were in your photo — we used the biggest one. For best results use a photo of just you."
          : ""
      );

      setStatusMessage("Searching through all wedding photos...");
      const index = await loadIndex();
      const embedding = averageDescriptors(found.map((r) => r.embedding));
      const matchResults = findMatches(embedding, index);

      if (matchResults.length === 0) {
        setStatus("no-results");
        setStatusMessage(
          "No matching photos found. Try a clearer, front-facing photo — or a second one taken in different light."
        );
        return;
      }

      setMatches(matchResults);
      setEventFilter(null);
      setStatus("results");
      setStatusMessage(`Found ${matchResults.length} photos of you!`);
    } catch (err) {
      console.error("Processing error:", err);
      setStatus("error");
      setStatusMessage("Something went wrong while searching. Please try again.");
    }
  }, []);

  const captureSelfie = useCallback(async () => {
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!video || !canvas || video.videoWidth === 0) return;

    // Grab a few frames so one blink / blur doesn't ruin the search.
    const frames: HTMLCanvasElement[] = [];
    for (let i = 0; i < 3; i++) {
      const c = document.createElement("canvas");
      c.width = video.videoWidth;
      c.height = video.videoHeight;
      c.getContext("2d")!.drawImage(video, 0, 0);
      frames.push(c);
      if (i < 2) await new Promise((r) => setTimeout(r, 250));
    }

    canvas.width = frames[0].width;
    canvas.height = frames[0].height;
    canvas.getContext("2d")!.drawImage(frames[0], 0, 0);
    setSelfieDataUrl(canvas.toDataURL("image/jpeg", 0.8));
    stopCamera();
    await processImages(frames);
  }, [stopCamera, processImages]);

  const handleFileUpload = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(e.target.files ?? []).slice(0, 5);
      e.target.value = ""; // allow re-selecting the same file
      if (!files.length) return;

      setStatus("loading-models");
      setStatusMessage("Preparing your photo...");
      try {
        const MAX = 1024;
        const frames: HTMLCanvasElement[] = [];
        for (const file of files) {
          // imageOrientation honours EXIF so phone photos aren't sideways
          const bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
          const scale = Math.min(MAX / bmp.width, MAX / bmp.height, 1);
          const c = document.createElement("canvas");
          c.width = Math.round(bmp.width * scale);
          c.height = Math.round(bmp.height * scale);
          c.getContext("2d")!.drawImage(bmp, 0, 0, c.width, c.height);
          bmp.close();
          frames.push(c);
        }
        setSelfieDataUrl(frames[0].toDataURL("image/jpeg", 0.8));
        await processImages(frames);
      } catch (err) {
        console.error("Upload error:", err);
        setStatus("error");
        setStatusMessage("We couldn't read that image. Please try a different photo.");
      }
    },
    [processImages]
  );

  const reset = useCallback(() => {
    stopCamera();
    setStatus("idle");
    setStatusMessage("");
    setMatches([]);
    setSelfieDataUrl(null);
    setLightboxIndex(null);
    setEventFilter(null);
    setHint("");
  }, [stopCamera]);

  const matchesByEvent = matches.reduce(
    (acc, m) => {
      acc[m.event] = (acc[m.event] || 0) + 1;
      return acc;
    },
    {} as Record<string, number>
  );

  const visible = eventFilter ? matches.filter((m) => m.event === eventFilter) : matches;
  const highCount = matches.filter((m) => m.confidence === "high").length;

  // Convert matches to Photo objects for MasonryGrid/Lightbox
  const matchedPhotos = visible.map((m) => ({
    src: cloudinaryUrl(m.publicId, 1600),
    thumb: cloudinaryUrl(m.publicId, 600),
    alt: `${formatEventName(m.event)} photo`,
    event: m.event,
    filename: `${m.publicId.split("/").pop()}.webp`,
  }));

  return (
    <>
      <canvas ref={canvasRef} className="hidden" />
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        multiple
        className="hidden"
        onChange={handleFileUpload}
      />

      {/* Hero/Header */}
      <section className="pt-24 pb-8 px-4 bg-cream text-center">
        <p className="text-3xl mb-2">🪞</p>
        <h1 className="text-3xl sm:text-4xl font-heading text-charcoal mb-2">
          Find My Photos
        </h1>
        <p className="text-charcoal-light font-body italic text-sm max-w-md mx-auto">
          Take a selfie or upload your photo, and our AI will find all your
          pictures from the wedding
        </p>
      </section>

      {/* Main Content */}
      <section className={`px-4 py-10 bg-warm-white ${status === "results" ? "" : "min-h-[60vh]"}`}>
        <div className="max-w-2xl mx-auto">
          <AnimatePresence mode="wait">
            {/* IDLE STATE */}
            {status === "idle" && (
              <motion.div
                key="idle"
                initial={{ opacity: 0, y: 20 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -20 }}
                className="text-center space-y-6"
              >
                {/* Selfie / Camera button */}
                <div className="bg-white rounded-2xl p-8 shadow-sm border border-gold-light/20">
                  <div className="w-24 h-24 mx-auto mb-6 rounded-full bg-linear-to-br from-gold-light to-gold flex items-center justify-center">
                    <svg
                      width="40"
                      height="40"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="white"
                      strokeWidth="1.5"
                    >
                      <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
                      <circle cx="12" cy="13" r="4" />
                    </svg>
                  </div>

                  <h2 className="text-xl font-heading text-charcoal mb-2">
                    Ready to find yourself?
                  </h2>
                  <p className="text-charcoal-light font-body text-sm mb-6">
                    We&apos;ll use AI to match your face with photos from the
                    celebration
                  </p>

                  <div className="flex flex-col sm:flex-row gap-3 justify-center">
                    <button
                      onClick={startCamera}
                      className="inline-flex items-center justify-center gap-2 px-6 py-3 bg-charcoal text-white rounded-xl font-body text-sm tracking-wider hover:bg-charcoal/90 transition-all shadow-md hover:shadow-lg hover:-translate-y-0.5"
                    >
                      <svg
                        width="20"
                        height="20"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                      >
                        <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
                        <circle cx="12" cy="13" r="4" />
                      </svg>
                      Take a Selfie
                    </button>

                    <button
                      onClick={() => fileInputRef.current?.click()}
                      className="inline-flex items-center justify-center gap-2 px-6 py-3 bg-white text-charcoal border border-gold-light/40 rounded-xl font-body text-sm tracking-wider hover:bg-gold-light/10 transition-all"
                    >
                      <svg
                        width="20"
                        height="20"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                      >
                        <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                        <polyline points="17 8 12 3 7 8" />
                        <line x1="12" y1="3" x2="12" y2="15" />
                      </svg>
                      Upload Photo(s)
                    </button>
                  </div>
                </div>

                {/* Tips */}
                <ul className="text-xs text-charcoal-light font-body space-y-1 text-left max-w-sm mx-auto">
                  <li>• Face the camera in good light — no sunglasses or masks</li>
                  <li>• Just you in the shot works best</li>
                  <li>• Not found? Upload 2–3 different photos of yourself for better accuracy</li>
                </ul>

                {/* Privacy note */}
                <p className="text-xs text-charcoal-light/50 font-body flex items-center justify-center gap-1.5">
                  <svg
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                  >
                    <rect
                      x="3"
                      y="11"
                      width="18"
                      height="11"
                      rx="2"
                      ry="2"
                    />
                    <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                  </svg>
                  Your photo stays on your device — nothing is uploaded to any
                  server
                </p>
              </motion.div>
            )}

            {/* LOADING MODELS / CAMERA STARTING */}
            {status === "loading-models" && (
              <motion.div
                key="loading"
                initial={{ opacity: 0, y: 20 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -20 }}
                className="text-center py-12"
              >
                <div className="w-20 h-20 mx-auto mb-6 rounded-full border-4 border-gold-light border-t-gold animate-spin" />
                <p className="text-charcoal font-heading text-lg">
                  {statusMessage}
                </p>
                <p className="text-charcoal-light/60 font-body text-xs mt-2">
                  This may take a moment on first use
                </p>
              </motion.div>
            )}

            {/* CAMERA ACTIVE */}
            {status === "camera-active" && (
              <motion.div
                key="camera"
                initial={{ opacity: 0, scale: 0.95 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0, scale: 0.95 }}
                className="text-center space-y-4"
              >
                <div className="relative max-w-sm mx-auto rounded-2xl overflow-hidden shadow-lg border-2 border-gold/30 bg-charcoal">
                  {/* Scanning overlay */}
                  <div className="absolute inset-0 z-10 pointer-events-none">
                    {/* Corner markers */}
                    <div className="absolute top-4 left-4 w-8 h-8 border-t-2 border-l-2 border-gold rounded-tl-lg" />
                    <div className="absolute top-4 right-4 w-8 h-8 border-t-2 border-r-2 border-gold rounded-tr-lg" />
                    <div className="absolute bottom-4 left-4 w-8 h-8 border-b-2 border-l-2 border-gold rounded-bl-lg" />
                    <div className="absolute bottom-4 right-4 w-8 h-8 border-b-2 border-r-2 border-gold rounded-br-lg" />

                    {/* Animated scan line */}
                    <motion.div
                      className="absolute left-4 right-4 h-0.5 bg-linear-to-r from-transparent via-gold to-transparent"
                      animate={{ top: ["15%", "85%", "15%"] }}
                      transition={{
                        duration: 3,
                        repeat: Infinity,
                        ease: "easeInOut",
                      }}
                    />
                  </div>

                  {/* Loading overlay - show while video is not ready */}
                  {!videoReady && (
                    <div className="absolute inset-0 z-20 flex items-center justify-center bg-charcoal/80">
                      <div className="w-10 h-10 rounded-full border-3 border-gold-light border-t-gold animate-spin" />
                    </div>
                  )}

                  <video
                    ref={videoCallbackRef}
                    className="w-full h-auto min-h-[240px]"
                    style={{ transform: "scaleX(-1)" }}
                    playsInline
                    muted
                    autoPlay
                  />
                </div>

                <p className="text-charcoal-light font-body text-sm">
                  {videoReady ? "Position your face in the frame" : "Connecting to camera..."}
                </p>

                <div className="flex gap-3 justify-center">
                  <button
                    onClick={captureSelfie}
                    disabled={!videoReady}
                    className={`inline-flex items-center gap-2 px-8 py-3 rounded-xl font-body text-sm tracking-wider transition-all shadow-md ${
                      videoReady
                        ? "bg-gold text-white hover:bg-gold/90"
                        : "bg-gold/40 text-white/60 cursor-not-allowed"
                    }`}
                  >
                    <svg
                      width="20"
                      height="20"
                      viewBox="0 0 24 24"
                      fill="currentColor"
                    >
                      <circle cx="12" cy="12" r="10" />
                    </svg>
                    {videoReady ? "Capture" : "Loading..."}
                  </button>
                  <button
                    onClick={() => {
                      stopCamera();
                      setStatus("idle");
                    }}
                    className="px-6 py-3 bg-white text-charcoal-light border border-gold-light/30 rounded-xl font-body text-sm tracking-wider hover:bg-gold-light/10 transition-all"
                  >
                    Cancel
                  </button>
                </div>
              </motion.div>
            )}

            {/* SCANNING */}
            {status === "scanning" && (
              <motion.div
                key="scanning"
                initial={{ opacity: 0, y: 20 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -20 }}
                className="text-center py-8 space-y-6"
              >
                {selfieDataUrl && (
                  <div className="w-32 h-32 mx-auto rounded-full overflow-hidden border-4 border-gold shadow-lg">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={selfieDataUrl}
                      alt="Your selfie"
                      className="w-full h-full object-cover"
                    />
                  </div>
                )}

                <div>
                  <div className="w-16 h-16 mx-auto mb-4 rounded-full border-4 border-gold-light border-t-gold animate-spin" />
                  <p className="text-charcoal font-heading text-lg">
                    {statusMessage}
                  </p>
                  <p className="text-charcoal-light/60 font-body text-xs mt-2">
                    Analyzing faces across all wedding events...
                  </p>
                </div>
              </motion.div>
            )}

            {/* NO RESULTS */}
            {status === "no-results" && (
              <motion.div
                key="no-results"
                initial={{ opacity: 0, y: 20 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -20 }}
                className="text-center py-8 space-y-6"
              >
                {selfieDataUrl && (
                  <div className="w-24 h-24 mx-auto rounded-full overflow-hidden border-3 border-charcoal-light/20 opacity-60">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={selfieDataUrl}
                      alt="Your photo"
                      className="w-full h-full object-cover"
                    />
                  </div>
                )}

                <div className="bg-white rounded-2xl p-8 shadow-sm border border-gold-light/20">
                  <p className="text-3xl mb-3">😔</p>
                  <h2 className="text-xl font-heading text-charcoal mb-2">
                    No matches found
                  </h2>
                  <p className="text-charcoal-light font-body text-sm mb-6">
                    {statusMessage}
                  </p>
                  <button
                    onClick={reset}
                    className="inline-flex items-center gap-2 px-6 py-3 bg-charcoal text-white rounded-xl font-body text-sm tracking-wider hover:bg-charcoal/90 transition-all"
                  >
                    Try Again
                  </button>
                </div>
              </motion.div>
            )}

            {/* ERROR */}
            {status === "error" && (
              <motion.div
                key="error"
                initial={{ opacity: 0, y: 20 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -20 }}
                className="text-center py-8 space-y-6"
              >
                <div className="bg-white rounded-2xl p-8 shadow-sm border border-red-200">
                  <p className="text-3xl mb-3">⚠️</p>
                  <h2 className="text-xl font-heading text-charcoal mb-2">
                    Oops!
                  </h2>
                  <p className="text-charcoal-light font-body text-sm mb-6">
                    {statusMessage}
                  </p>
                  <div className="flex flex-col sm:flex-row gap-3 justify-center">
                    <button
                      onClick={reset}
                      className="inline-flex items-center gap-2 px-6 py-3 bg-charcoal text-white rounded-xl font-body text-sm tracking-wider hover:bg-charcoal/90 transition-all"
                    >
                      Try Again
                    </button>
                    <button
                      onClick={() => fileInputRef.current?.click()}
                      className="px-6 py-3 bg-white text-charcoal border border-gold-light/40 rounded-xl font-body text-sm tracking-wider hover:bg-gold-light/10 transition-all"
                    >
                      Upload Instead
                    </button>
                  </div>
                </div>
              </motion.div>
            )}

            {/* RESULTS */}
            {status === "results" && (
              <motion.div
                key="results"
                initial={{ opacity: 0, y: 20 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -20 }}
                className="space-y-6"
              >
                {/* Results header */}
                <div className="text-center">
                  <div className="flex items-center justify-center gap-3 mb-3">
                    {selfieDataUrl && (
                      <div className="w-12 h-12 rounded-full overflow-hidden border-2 border-gold shadow-md">
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img
                          src={selfieDataUrl}
                          alt="You"
                          className="w-full h-full object-cover"
                        />
                      </div>
                    )}
                    <div>
                      <h2 className="text-2xl font-heading text-charcoal">
                        🎉 {matches.length} Photos Found!
                      </h2>
                      {highCount < matches.length && (
                        <p className="text-xs text-charcoal-light font-body mt-1">
                          {highCount} strong matches · {matches.length - highCount} possible — best first
                        </p>
                      )}
                    </div>
                  </div>

                  {/* Event breakdown pills */}
                  <div className="flex flex-wrap justify-center gap-2 mb-4">
                    {Object.entries(matchesByEvent).map(([event, count]) => {
                      const details = EVENT_DETAILS[event];
                      return (
                        <button
                          key={event}
                          onClick={() => setEventFilter(eventFilter === event ? null : event)}
                          aria-pressed={eventFilter === event}
                          className={`px-3 py-1 rounded-full text-xs font-body border transition-colors ${
                            eventFilter === event
                              ? "bg-gold text-white border-gold"
                              : "bg-white border-gold-light/30 text-charcoal hover:bg-gold-light/10"
                          }`}
                        >
                          {details?.emoji || "📸"} {formatEventName(event)}: {count}
                        </button>
                      );
                    })}
                  </div>

                  {hint && <p className="text-xs text-charcoal-light/70 font-body mb-3">{hint}</p>}
                  <button
                    onClick={reset}
                    className="text-sm text-charcoal-light hover:text-gold font-body tracking-wider transition-colors"
                  >
                    ← Search again
                  </button>
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </section>

      {/* Results Gallery — full width */}
      {status === "results" && matchedPhotos.length > 0 && (
        <section className="px-1 sm:px-2 pb-8 bg-warm-white">
          <MasonryGrid
            photos={matchedPhotos}
            onPhotoClick={(index) => setLightboxIndex(index)}
          />
        </section>
      )}

      {/* Lightbox for results */}
      {lightboxIndex !== null && matchedPhotos.length > 0 && (
        <Lightbox
          photos={matchedPhotos}
          currentIndex={lightboxIndex}
          onClose={() => setLightboxIndex(null)}
          onNavigate={setLightboxIndex}
        />
      )}

      {/* Footer */}
      <footer className="py-8 px-6 bg-charcoal text-center">
        <Link
          href="/"
          className="font-heading text-lg text-gold hover:text-gold-light transition-colors"
        >
          Priti <span className="text-white/40">&amp;</span> Rupesh
        </Link>
      </footer>
    </>
  );
}
