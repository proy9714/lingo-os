#!/usr/bin/env python3
"""Fetch a repository's GitHub issues (with comments) into one Markdown digest,
and download the screenshots attached to them so they can be looked at.

Uses the `gh` CLI for everything, so it works for any repo `gh` can see.

Usage:
    python fetch_issues.py --out <dir> [--state open|closed|all] [--limit N]
                           [--label L] [--issue N ...] [--repo owner/name]

Writes <dir>/issues.md (the digest) and <dir>/images/issue-<N>-<k>.<ext>.
Prints the digest path and a one-line summary per issue.
"""
import argparse
import json
import os
import re
import subprocess
import sys
import urllib.request

FIELDS = "number,title,body,author,labels,assignees,comments,createdAt,updatedAt,url,state"
IMG_RE = re.compile(
    r'(?:<img[^>]+src="([^"]+)"|!\[[^\]]*\]\((https?://[^)\s]+)\))', re.IGNORECASE
)


def gh(*args):
    res = subprocess.run(["gh", *args], capture_output=True, text=True, encoding="utf-8")
    if res.returncode != 0:
        sys.exit(f"gh {' '.join(args)} failed:\n{res.stderr.strip()}")
    return res.stdout


def image_urls(text):
    return [a or b for a, b in IMG_RE.findall(text or "")]


def download(url, dest_base, token):
    # GitHub user-attachments need the viewer's token; other hosts are fetched without it.
    req = urllib.request.Request(url, headers={"User-Agent": "gh-issues-fetch"})
    if token and ("github.com" in url or "githubusercontent.com" in url):
        # Unredirected: GitHub redirects to a signed storage URL that rejects an extra auth header.
        req.add_unredirected_header("Authorization", f"token {token}")
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            ctype = r.headers.get("Content-Type", "")
            if not ctype.startswith("image/"):
                return None
            ext = ctype.split("/")[1].split(";")[0].replace("jpeg", "jpg").replace("svg+xml", "svg")
            path = f"{dest_base}.{ext}"
            with open(path, "wb") as f:
                f.write(r.read())
            return path
    except Exception as e:  # a missing picture should not stop the digest
        print(f"  (could not download {url}: {e})", file=sys.stderr)
        return None


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--out", required=True)
    p.add_argument("--state", default="open", choices=["open", "closed", "all"])
    p.add_argument("--limit", type=int, default=50)
    p.add_argument("--label", action="append", default=[])
    p.add_argument("--issue", type=int, action="append", default=[])
    p.add_argument("--repo")
    a = p.parse_args()

    repo_args = ["--repo", a.repo] if a.repo else []
    if a.issue:
        issues = [json.loads(gh("issue", "view", str(n), "--json", FIELDS, *repo_args)) for n in a.issue]
    else:
        extra = [x for lbl in a.label for x in ("--label", lbl)]
        issues = json.loads(gh("issue", "list", "--state", a.state, "--limit", str(a.limit),
                               "--json", FIELDS, *extra, *repo_args))
    issues.sort(key=lambda i: i["number"])

    token = subprocess.run(["gh", "auth", "token"], capture_output=True, text=True).stdout.strip()
    img_dir = os.path.abspath(os.path.join(a.out, "images"))
    os.makedirs(img_dir, exist_ok=True)

    lines = [f"# Issues ({len(issues)})\n"]
    for it in issues:
        n = it["number"]
        labels = ", ".join(l["name"] for l in it.get("labels", [])) or "none"
        author = (it.get("author") or {}).get("login", "?")
        lines += [f"## #{n} {it['title']}",
                  f"- state: {it['state']} | author: {author} | labels: {labels} | "
                  f"created: {it['createdAt'][:10]} | updated: {it['updatedAt'][:10]}",
                  f"- url: {it['url']}", "", (it.get("body") or "").strip() or "_(no description)_", ""]
        texts = [it.get("body") or ""]
        for c in it.get("comments", []):
            who = (c.get("author") or {}).get("login", "?")
            lines += [f"**Comment by {who} ({c.get('createdAt', '')[:10]}):**", (c.get("body") or "").strip(), ""]
            texts.append(c.get("body") or "")
        k = 0
        for t in texts:
            for url in image_urls(t):
                k += 1
                path = download(url, os.path.join(img_dir, f"issue-{n}-{k}"), token)
                lines.append(f"- screenshot {k}: {path or 'not downloaded: ' + url}")
        lines.append("")
        print(f"#{n} [{labels}] {it['title']} ({k} image(s), {len(it.get('comments', []))} comment(s))")

    digest = os.path.join(a.out, "issues.md")
    with open(digest, "w", encoding="utf-8") as f:
        f.write("\n".join(lines))
    print(f"\nDigest: {os.path.abspath(digest)}")


if __name__ == "__main__":
    main()
