import { useState } from "react";

import { BottomSheet } from "./BottomSheet";
import { PhoneRestoreFile } from "./BackupsPanel";
import { Pairing } from "./Pairing";
import { Logo } from "./Logo";
import { Button } from "./ui";

const STEPS = [
  <>
    On the computer, open Lingo OS (from{" "}
    <a href="https://github.com/proy9714/lingo-os#readme" target="_blank" rel="noreferrer noopener" className="font-semibold text-accent">
      github.com/proy9714/lingo-os
    </a>
    ), go to <strong className="text-ink">Settings → Phone</strong>, turn on syncing and press <strong className="text-ink">Pair a phone</strong>.
  </>,
  <>Scan the code below, both on the same Wi-Fi. From then on, sync whenever you like: each device keeps working on its own.</>,
];

/**
 * The Android app's first screen. The phone is a full Lingo OS of its own (docs/PEERS.md): start here, and pair a
 * computer now, later or never, only to share your study between them. Nothing is asked of a computer first, so the
 * screen shows at once.
 */
export function PhoneWelcome() {
  const [sheet, setSheet] = useState<"pair" | "restore" | null>(null);
  return (
    <main className="mx-auto flex min-h-dvh max-w-lg flex-col justify-between gap-10 px-6 pt-[calc(var(--inset-top)+4rem)] pb-[calc(var(--inset-bottom)+1.5rem)]">
      <header className="flex flex-col gap-4">
        <Logo size={72} />
        <h1 className="mt-4 text-[34px] leading-tight font-bold tracking-tight">Welcome to Lingo OS</h1>
        <p className="text-base leading-relaxed text-ink-2">
          Read, listen and watch in the language you're learning, look up every word, and see your time and level grow. All of
          it on this phone, nothing sent anywhere.
        </p>
      </header>
      <div className="flex flex-col gap-3">
        <Button
          variant="primary"
          className="min-h-14 text-base"
          onClick={() =>
            void import("../local/phone").then((m) => {
              m.startStandalone();
              window.location.replace("/");
            })
          }
        >
          Start on this phone
        </Button>
        <button type="button" className="btn-tonal min-h-14 text-base" onClick={() => setSheet("pair")}>
          Pair with my computer
        </button>
        <button type="button" className="press min-h-12 rounded-full text-sm font-semibold text-accent" onClick={() => setSheet("restore")}>
          Restore a backup
        </button>
      </div>
      <BottomSheet open={sheet === "pair"} onClose={() => setSheet(null)} label="Pair with my computer" title="Pair with my computer">
        <div className="flex flex-col gap-4 px-5">
          <p className="text-sm text-ink-2">
            It's optional: pairing shares your study (time, words, level and what you saved) between the two. You can also do it later, from Settings.
          </p>
          <ol className="flex flex-col gap-2">
            {STEPS.map((step, n) => (
              <li key={n} className="flex gap-3 text-sm leading-relaxed text-ink-2">
                <span className="grid size-6 shrink-0 place-items-center rounded-full bg-accent/20 text-xs font-bold text-accent">{n + 1}</span>
                <span>{step}</span>
              </li>
            ))}
          </ol>
          {/* once paired, start the app afresh: its pages now come from this phone's copy, synced with that computer */}
          <Pairing intro={false} onPaired={() => window.location.replace("/")} />
        </div>
      </BottomSheet>
      <BottomSheet open={sheet === "restore"} onClose={() => setSheet(null)} label="Restore a backup" title="Restore a backup">
        <div className="flex flex-col gap-4 px-5 text-sm text-ink-2">
          <p>
            Setting up this phone again? Choose a backup this app made (in Documents/Lingo OS, or wherever you kept it): the
            phone comes back exactly as it was then.
          </p>
          <PhoneRestoreFile />
        </div>
      </BottomSheet>
    </main>
  );
}
