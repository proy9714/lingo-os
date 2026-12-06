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
  return (
    <div className="relative min-h-dvh">
      <div className="ambient" aria-hidden="true" />
      <main className="shell-pad anim-page relative mx-auto flex max-w-lg flex-col gap-5 !pb-12">
        <header className="flex flex-col gap-3 px-1">
          <Logo size={56} />
          <h1 className="text-3xl font-bold tracking-tight">Welcome to Lingo OS</h1>
          <p className="text-ink-2">
            Read, listen and watch in the language you're learning, look up every word, and see your time and level grow. All of
            it on this phone, nothing sent anywhere.
          </p>
        </header>
        <Button
          variant="primary"
          onClick={() =>
            void import("../local/phone").then((m) => {
              m.startStandalone();
              window.location.replace("/");
            })
          }
        >
          Start on this phone
        </Button>
        <section aria-labelledby="t-pair" className="flex flex-col gap-2.5 rounded-2xl border border-white/10 bg-white/[0.04] p-4">
          <h2 id="t-pair" className="text-sm font-semibold text-ink">
            Also use Lingo OS on a computer? <span className="font-normal text-ink-2">(optional)</span>
          </h2>
          <p className="text-sm text-ink-2">
            Pair them to share your study: time, words, level and what you saved. You can also pair later, from Settings.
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
        </section>
        <div className="flex flex-col gap-2 rounded-2xl border border-white/10 bg-white/[0.04] p-4 text-sm text-ink-2">
          <p>
            <strong className="text-ink">Setting up this phone again?</strong> Restore a backup this app made (in Documents/Lingo
            OS, or wherever you kept it): the phone comes back exactly as it was then.
          </p>
          <PhoneRestoreFile />
        </div>
      </main>
    </div>
  );
}
