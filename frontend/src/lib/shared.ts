// What another app shared: which kind of thing it is, before anything is added.
export type Shared =
  | { kind: "video"; url: string }
  | { kind: "playlist"; url: string; id: string }
  | { kind: "channel"; url: string }
  | { kind: "article"; url: string }
  | { kind: "text"; title: string; text: string };

const LINK = /https?:\/\/[^\s<>"“”]+/i;

/** Apps share "Title https://…", a bare link, or a quoted passage with the page's link after it; a link wins. */
export function readShared(text: string, subject = ""): Shared | null {
  const clean = text.trim();
  if (!clean) return null;
  const found = LINK.exec(clean)?.[0].replace(/[.,;!?)\]»]+$/, "");
  // a long text that happens to mention a link is a text
  const around = found ? clean.replace(found, "").trim() : clean;
  if (!found || (around.length > 600 && !clean.endsWith(found))) {
    const line = clean.split("\n")[0].trim();
    return { kind: "text", title: (subject.trim() || (line.length > 60 ? `${line.slice(0, 57).trimEnd()}…` : line)).slice(0, 120), text: clean };
  }
  let url: URL;
  try {
    url = new URL(found);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase().replace(/^(www|m|music)\./, "");
  if (host === "youtu.be" && url.pathname.length > 1) return { kind: "video", url: found };
  if (host === "youtube.com") {
    if (url.searchParams.get("v") || /^\/(shorts|live|embed)\/[\w-]+/.test(url.pathname)) return { kind: "video", url: found };
    const list = url.searchParams.get("list");
    if (list) return { kind: "playlist", url: found, id: list };
    if (/^\/(channel\/|@|c\/|user\/)/.test(url.pathname)) return { kind: "channel", url: `https://www.youtube.com${url.pathname.split("/").slice(0, url.pathname.startsWith("/@") ? 2 : 3).join("/")}` };
  }
  return { kind: "article", url: found.replace(/#:~:.*$/, "") }; // without the passage a browser marks

}
