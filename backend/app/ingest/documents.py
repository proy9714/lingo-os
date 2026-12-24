"""Text out of books and web pages: EPUB (zip + OPF spine), PDF (pypdf) and articles (trafilatura).

Everything becomes sections of paragraphs; the reader shows them on a plain page with clickable words.
Japanese ruby readings (<rt>) are dropped from the text.
"""

from __future__ import annotations

import posixpath
import html
import re
import zipfile
from dataclasses import dataclass, field
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import unquote
from xml.etree import ElementTree

BLOCK_TAGS = {"p", "div", "h1", "h2", "h3", "h4", "h5", "h6", "li", "blockquote", "br", "tr", "section", "article", "dd", "dt"}
SKIP_TAGS = {"rt", "rp", "script", "style", "head", "title", "nav"}
MAX_PARAGRAPH = 1200
RUBY_READINGS = re.compile(r"<r[tp](?=[\s>])[^>]*>.*?</r[tp]>", re.IGNORECASE | re.DOTALL)


class DocumentError(ValueError):
    pass


@dataclass
class Section:
    title: str | None
    paragraphs: list[str] = field(default_factory=list)


@dataclass
class Document:
    title: str
    author: str | None
    language: str | None
    sections: list[Section]
    image: str | None = None  # a web article's lead picture (og:image), shown on its card
    site: str | None = None  # a web article's site name
    # pictures inside a web article: (index of the paragraph they follow in the first section, -1 = before it; url)
    images: list[tuple[int, str]] = field(default_factory=list)

    @property
    def characters(self) -> int:
        return sum(len(p) for s in self.sections for p in s.paragraphs)


class _TextCollector(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.paragraphs: list[str] = []
        self.heading: str | None = None
        self._buffer: list[str] = []
        self._skip = 0
        self._in_heading = False

    def handle_starttag(self, tag: str, attrs) -> None:  # noqa: ANN001
        if tag in SKIP_TAGS:
            self._skip += 1
        elif tag in BLOCK_TAGS:
            self._flush()
            self._in_heading = tag in {"h1", "h2", "h3"}

    def handle_endtag(self, tag: str) -> None:
        if tag in SKIP_TAGS:
            self._skip = max(0, self._skip - 1)
        elif tag in BLOCK_TAGS:
            self._flush()

    def handle_data(self, data: str) -> None:
        if not self._skip:
            self._buffer.append(data)

    def _flush(self) -> None:
        text = re.sub(r"\s+", " ", "".join(self._buffer)).strip()
        self._buffer = []
        if text:
            if self._in_heading and self.heading is None:
                self.heading = text
            self.paragraphs.extend(_split_long(text))
        self._in_heading = False

    def close(self) -> None:
        super().close()
        self._flush()


def _split_long(text: str) -> list[str]:
    if len(text) <= MAX_PARAGRAPH:
        return [text]
    parts, current = [], ""
    for sentence in re.split(r"(?<=[.!?。！？])\s*", text):
        if current and len(current) + len(sentence) > MAX_PARAGRAPH:
            parts.append(current.strip())
            current = ""
        current += sentence + ("" if re.search(r"[。！？]$", sentence) else " ")
    if current.strip():
        parts.append(current.strip())
    return parts


def html_to_section(markup: str) -> Section:
    collector = _TextCollector()
    collector.feed(markup)
    collector.close()
    return Section(collector.heading, collector.paragraphs)


LOCKED = ("this file is copy-protected (DRM), so it can only be opened in the app it was bought for: "
          "Lingo OS reads books without protection")
# scrambled fonts are listed as "encrypted" too, in books anyone can read
FONT_SCRAMBLING = {"http://www.idpf.org/2008/embedding", "http://ns.adobe.com/pdf/enc#RC"}


def _locked(archive: zipfile.ZipFile) -> bool:
    """Whether a shop's copy protection covers the text itself."""
    names = set(archive.namelist())
    if names & {"META-INF/license.lcpl", "META-INF/sinf.xml"}:
        return True
    if "META-INF/encryption.xml" not in names:
        return False
    try:
        listed = ElementTree.fromstring(archive.read("META-INF/encryption.xml"))
    except ElementTree.ParseError:
        return False
    return any(e.tag.endswith("}EncryptionMethod") and e.get("Algorithm") not in FONT_SCRAMBLING for e in listed.iter())


def _file_in(archive: zipfile.ZipFile, base: str, href: str) -> str | None:
    """The zip's name for a file the package lists (spaces and other letters may be written as %20)."""
    name = posixpath.normpath(posixpath.join(base, href.split("#")[0]))
    names = set(archive.namelist())
    return next((n for n in (name, unquote(name)) if n in names), None)


COVERS = {".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".gif": "image/gif", ".webp": "image/webp"}


def epub_cover(path: Path) -> tuple[bytes, str] | None:
    """The book's cover picture and its type, if it names one. (SVG is left out: it can carry scripts.)"""
    opf_ns = "{http://www.idpf.org/2007/opf}"
    try:
        with zipfile.ZipFile(path) as archive:
            container = ElementTree.fromstring(archive.read("META-INF/container.xml"))
            opf_path = next(e.attrib["full-path"] for e in container.iter() if e.tag.endswith("}rootfile"))
            opf = ElementTree.fromstring(archive.read(opf_path))
            named = next((m.get("content") for m in opf.iter(f"{opf_ns}meta") if m.get("name") == "cover"), None)
            items = list(opf.iter(f"{opf_ns}item"))
            wanted = [i for i in items if "cover-image" in (i.get("properties") or "").split()] + [i for i in items if named and i.get("id") == named]
            item = wanted[0] if wanted else None
            name = _file_in(archive, posixpath.dirname(opf_path), item.get("href", "")) if item is not None else None
            kind = COVERS.get(posixpath.splitext(name)[1].lower()) if name else None
            if not name or not kind or archive.getinfo(name).file_size > 10 * 1024 * 1024:
                return None
            return archive.read(name), kind
    except (OSError, zipfile.BadZipFile, KeyError, StopIteration, ElementTree.ParseError):
        return None


def parse_epub(path: Path) -> Document:
    ns = {"c": "urn:oasis:names:tc:opendocument:xmlns:container", "opf": "http://www.idpf.org/2007/opf", "dc": "http://purl.org/dc/elements/1.1/"}
    try:
        archive = zipfile.ZipFile(path)
    except zipfile.BadZipFile as exc:
        raise DocumentError("not a valid EPUB file") from exc
    with archive:
        if _locked(archive):
            raise DocumentError(LOCKED)
        try:
            container = ElementTree.fromstring(archive.read("META-INF/container.xml"))
            opf_path = container.find(".//c:rootfile", ns).attrib["full-path"]  # type: ignore[union-attr]
            opf = ElementTree.fromstring(archive.read(opf_path))
        except (KeyError, AttributeError, ElementTree.ParseError) as exc:
            raise DocumentError("EPUB has no readable package file") from exc
        base = posixpath.dirname(opf_path)
        title = (opf.findtext(".//dc:title", default="", namespaces=ns) or path.stem).strip()
        author = (opf.findtext(".//dc:creator", default="", namespaces=ns) or "").strip() or None
        language = (opf.findtext(".//dc:language", default="", namespaces=ns) or "").strip()[:2] or None
        manifest = {
            item.attrib["id"]: item.attrib.get("href", "")
            for item in opf.findall(".//opf:manifest/opf:item", ns)
            if "nav" not in item.attrib.get("properties", "")
        }
        sections = []
        for ref in opf.findall(".//opf:spine/opf:itemref", ns):
            href = manifest.get(ref.attrib.get("idref", ""))
            if not href:
                continue
            name = _file_in(archive, base, href)
            if not name:
                continue
            markup = archive.read(name).decode("utf-8", errors="replace")
            section = html_to_section(markup)
            if section.paragraphs:
                sections.append(section)
    if not sections:
        raise DocumentError("no readable text found in this EPUB")
    return Document(title, author, language, sections)


NO_SPACES = "\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\uff00-\uffef"  # kana, kanji and their punctuation


def parse_pdf(path: Path) -> Document:
    from pypdf import PdfReader
    from pypdf.errors import PdfReadError

    try:
        reader = PdfReader(str(path))
    except (PdfReadError, OSError, ValueError) as exc:
        raise DocumentError(f"could not open this PDF: {exc}") from exc
    meta = reader.metadata or {}
    sections = []
    for number, page in enumerate(reader.pages, start=1):
        raw = page.extract_text() or ""
        raw = re.sub(r"(\w)-\n(\w)", r"\1\2", raw)  # re-join words hyphenated across lines
        raw = re.sub(rf"(?<=[{NO_SPACES}])[ \t]*\n[ \t]*(?=[{NO_SPACES}])", "", raw)  # Japanese and Chinese lines join directly
        blocks = [re.sub(r"\s*\n\s*", " ", b).strip() for b in re.split(r"\n\s*\n", raw)]
        paragraphs = [p for b in blocks if b for p in _split_long(b)]
        if paragraphs:
            sections.append(Section(f"Page {number}", paragraphs))
    if not sections:
        raise DocumentError("this PDF has no text layer (a scanned PDF needs OCR, which isn't available yet)")
    return Document((meta.get("/Title") or path.stem).strip(), (meta.get("/Author") or "").strip() or None, None, sections)


# Pages a site shows to automated visitors instead of the article (bot checks, consent walls).
BLOCKED_TITLES = ("client challenge", "just a moment", "attention required", "access denied", "are you a robot",
                  "verify you are human", "security check", "please enable javascript", "403 forbidden", "captcha")


IMAGE_MD = re.compile(r"!\[([^\]]*)\]\(([^)\s]+)[^)]*\)")
# Pictures that aren't part of the story: authors' photos, logos, icons, tracking pixels, ads.
JUNK_IMAGE = re.compile(r"avatar|author|logo|icon|sprite|pixel|badge|button|banner|placeholder|/ads?/|gravatar|emoji", re.I)
MAX_IMAGES = 8


def _norm(text: str) -> str:
    return re.sub(r"\W+", "", text).casefold()[:40]


def article_images(markdown: str, paragraphs: list[str], lead: str | None) -> list[tuple[int, str]]:
    """Pictures in an article's body, each placed after the paragraph it followed on the page."""
    starts = [_norm(p) for p in paragraphs]
    out: list[tuple[int, str]] = []
    after = -1
    seen = {lead} if lead else set()
    for block in re.split(r"\n\s*\n|\n", markdown or ""):
        block = block.strip()
        found = IMAGE_MD.search(block)
        if found:
            url = found.group(2)
            if url.startswith("https://") and url not in seen and not JUNK_IMAGE.search(url) and not JUNK_IMAGE.search(found.group(1)):
                seen.add(url)
                out.append((after, url))
            block = IMAGE_MD.sub("", block).strip()
        key = _norm(re.sub(r"[#>*_`\[\]()-]", " ", block))
        if len(key) >= 12:
            for index in range(max(after, 0), len(starts)):
                if starts[index] and (starts[index].startswith(key[:24]) or key.startswith(starts[index][:24])):
                    after = index
                    break
        if len(out) >= MAX_IMAGES:
            break
    return out


STORY_SITE = "storybookscanada.ca"
_STORY_TEXT = re.compile(r'<(span|div)\b[^>]*class="[^"]*\bdef\b[^"]*"[^>]*>(.*?)</\1>', re.S)


def story_page(page: str) -> Document:
    """A story of Storybooks Canada (openly licensed, for early readers): each line stands there in three languages, and
    the story's own is marked `def`."""
    lines = [" ".join(html.unescape(re.sub(r"<[^>]+>", " ", inside)).split()) for _tag, inside in _STORY_TEXT.findall(page)]
    lines = [line for line in lines if line]
    if len(lines) < 4:
        raise DocumentError("no article text found on that page")
    picture = re.search(r'src="(/images/[^"]+)"', page)
    return Document(lines[0], None, None, [Section(None, lines[1:])], image=f"https://www.{STORY_SITE}{picture[1]}" if picture else None, site="Storybooks Canada")


def fetch_article(url: str) -> Document:
    import trafilatura

    downloaded = trafilatura.fetch_url(url)
    if not downloaded:
        raise DocumentError("could not download that page")
    if f"{STORY_SITE}/stories/" in url:
        return story_page(downloaded)
    downloaded = RUBY_READINGS.sub("", downloaded)  # 渋谷駅<rt>しぶやえき</rt> -> 渋谷駅
    result = trafilatura.bare_extraction(downloaded, url=url, include_comments=False, include_tables=False, with_metadata=True)
    if not result:
        raise DocumentError("no article text found on that page")
    data = result if isinstance(result, dict) else result.as_dict()
    if any(blocked in (data.get("title") or "").casefold() for blocked in BLOCKED_TITLES):
        raise DocumentError("the site showed a bot check instead of the article")
    text = (data.get("text") or "").strip()
    if len(text) < 200:
        raise DocumentError("no article text found on that page")
    paragraphs = [p for line in text.split("\n") if line.strip() for p in _split_long(line.strip())]
    image = data.get("image")
    lead = image if isinstance(image, str) and image.startswith("https://") else None
    try:  # the same page as Markdown keeps the pictures, so they can be put back between the paragraphs
        markdown = trafilatura.extract(downloaded, url=url, output_format="markdown", include_images=True,
                                       include_comments=False, include_tables=False) or ""
    except Exception:  # noqa: BLE001 - pictures are a nicety: the article stands without them
        markdown = ""
    return Document(
        (data.get("title") or url).strip(),
        data.get("author"),
        data.get("language"),
        [Section(None, paragraphs)],
        image=lead,
        site=data.get("sitename") or None,
        images=article_images(markdown, paragraphs, lead),
    )


def parse_text(title: str, text: str) -> Document:
    paragraphs = [p for block in re.split(r"\n\s*\n|\n", text) if block.strip() for p in _split_long(block.strip())]
    if not paragraphs:
        raise DocumentError("the text is empty")
    return Document(title, None, None, [Section(None, paragraphs)])
