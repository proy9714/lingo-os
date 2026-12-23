import { usePhoneLayout } from "../lib/layout";
import { usePageTitle } from "../state/page";
import { useEffect, useRef, useState } from "react";

import { pairWith } from "../sync/remote";
import { Button, Panel } from "./ui";

// Pairing a phone with Lingo OS on a computer: on the Connect page, and on the phone app's first screen. Its own file
// so the first screen doesn't pull in the Connect page, which the router loads only when it's opened.

interface Detector {
  detect(source: CanvasImageSource): Promise<{ rawValue: string }[]>;
}

export function Pairing({
  onPaired,
  intro = true,
}: {
  onPaired: () => void;
  intro?: boolean;
}) {
  const [code, setCode] = useState("");
  const [name, setName] = useState("Phone");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [scanning, setScanning] = useState(false);
  const video = useRef<HTMLVideoElement>(null);
  const canScan =
    typeof window !== "undefined" &&
    "BarcodeDetector" in window &&
    Boolean(navigator.mediaDevices?.getUserMedia);

  const connect = async (value: string) => {
    setBusy(true);
    setError(null);
    try {
      await pairWith(value, name.trim() || "Phone");
      onPaired();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't connect");
    } finally {
      setBusy(false);
    }
  };

  // Scan the QR code with the camera where the browser can read barcodes.
  useEffect(() => {
    if (!scanning) return;
    let stream: MediaStream | null = null;
    let stop = false;
    const Ctor = (
      window as unknown as {
        BarcodeDetector: new (o: { formats: string[] }) => Detector;
      }
    ).BarcodeDetector;
    const detector = new Ctor({ formats: ["qr_code"] });
    void (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: "environment" },
        });
        if (!video.current) return;
        video.current.srcObject = stream;
        await video.current.play();
        while (!stop) {
          const found = await detector.detect(video.current).catch(() => []);
          if (found[0]?.rawValue) {
            setScanning(false);
            setCode(found[0].rawValue);
            void connect(found[0].rawValue);
            return;
          }
          await new Promise((r) => setTimeout(r, 300));
        }
      } catch {
        setError("The camera isn't available; paste the code instead.");
        setScanning(false);
      }
    })();
    return () => {
      stop = true;
      stream?.getTracks().forEach((t) => t.stop());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scanning]);

  const phone = usePhoneLayout();
  usePageTitle("Sync");
  return (
    <div className="mx-auto flex w-full max-w-lg flex-col gap-4">
      {intro && (
        <header className="px-1 pt-1">
          <h1 className={phone ? "sr-only" : "text-[28px] font-bold tracking-tight"}>
            Connect to your Lingo OS
          </h1>
          <p className="mt-1.5 text-sm text-ink-2">
            Open Lingo OS on your computer, go to Settings → Phone, turn on syncing and press <strong>Pair a phone</strong>.
            The computer needs the same Wi-Fi as the phone (or Tailscale on both). It's optional: the phone works on its own,
            and pairing only shares your study between the two.
          </p>
        </header>
      )}
      <Panel>
        <label className="flex flex-col gap-1.5 text-sm text-ink-2">
          Name this phone
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={40}
            className="min-h-11 rounded-xl border border-white/14 bg-surface px-3 text-ink"
          />
        </label>
        {canScan && (
          <div className="mt-4">
            {scanning ? (
              <video
                ref={video}
                muted
                playsInline
                className="aspect-square w-full rounded-xl bg-black object-cover"
              />
            ) : (
              <Button
                variant="primary"
                className="w-full"
                disabled={busy}
                onClick={() => setScanning(true)}
              >
                Scan the code
              </Button>
            )}
          </div>
        )}
        <label className="mt-4 flex flex-col gap-1.5 text-sm text-ink-2">
          {canScan ? "Or paste the code's text" : "Paste the code's text"}
          <textarea
            value={code}
            onChange={(e) => setCode(e.target.value)}
            rows={3}
            className="rounded-xl border border-white/14 bg-surface p-2 font-mono text-xs text-ink"
          />
        </label>
        <Button
          className="mt-3 w-full"
          disabled={busy || !code.trim()}
          onClick={() => connect(code)}
        >
          {busy ? "Connecting…" : "Connect"}
        </Button>
        {error && (
          <p role="alert" className="mt-3 text-sm text-red-200">
            {error}
          </p>
        )}
      </Panel>
    </div>
  );
}
