// What an article's page says twice: its lead picture again in another size, and its title as the first line.

const NAME_LEAST = 8;

/** Which picture an address is, whatever its size: the file's name without the size sites put in it. */
export function pictureKey(url: string): string | null {
  let name: string;
  try {
    name = decodeURIComponent(new URL(url).pathname.split("/").filter(Boolean).pop() ?? "");
  } catch {
    return null;
  }
  name = name.toLowerCase().replace(/(\.(jpe?g|png|gif|webp|avif))+$/, "");
  name = name
    .replace(/^\d{2,4}px-/, "") // 960px-Name
    .replace(/[-_]\d{2,4}x\d{2,4}$/, "") // name-1110x500
    .replace(/[-_]scaled$/, "")
    .replace(/@\dx$/, "");
  // 80248420_605: the picture's number and a size (but 20261221_2 is a day's second picture)
  const numbered = /^(\d{7,})_\d{1,4}$/.exec(name);
  if (numbered && !/^(19|20)\d{6}$/.test(numbered[1])) name = numbered[1];
  // too short, or only a size (840_560): that name could be any picture's
  return name.length < NAME_LEAST || /^\d{2,4}[-_x]\d{2,4}$/.test(name) ? null : name;
}

export function samePicture(a: string, b: string): boolean {
  if (a === b) return true;
  const key = pictureKey(a);
  return key !== null && key === pictureKey(b);
}

const plain = (text: string) => text.replace(/[^\p{L}\p{N}\p{M}]+/gu, "").toLowerCase();

/** A line that is the title again (sites add their name after a title, so it may be the title's beginning). */
export function repeatsTitle(line: string, title: string): boolean {
  const said = plain(line);
  const whole = plain(title);
  return said.length > 0 && (said === whole || (said.length >= 12 && said.length >= whole.length * 0.6 && whole.startsWith(said)));
}
