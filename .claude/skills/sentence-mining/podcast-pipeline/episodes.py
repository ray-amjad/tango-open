#!/usr/bin/env python3
"""Episode state for a podcast back catalogue, one show at a time.

A show is an entry in config.json -> podcasts ({slug: {feed_url, ...}}). Everything it needs
lives in <work_dir>/podcasts/<slug>/: state.json (the record of progress), cover.jpg, and each
episode's audio, transcript and drafts.

Done-ness lives in state.json, not in tags. An episode can legitimately produce zero cards
(every word already known), and a tag-only scheme would then report it as untouched forever.

An episode's life: pending -> staged (media cut, draft written) -> batched (in a Tango batch
file not applied yet) -> done (finish_episode.py --applied read the results). Only `pending`
is handed out by `next`, so a staged or batched episode is never mined twice while its cards
are in flight.

Usage (--show SLUG is needed only when config.json names more than one show):
    episodes.py build                       # read the feed; add episodes not seen before
    episodes.py status                      # counts by status
    episodes.py next --count 12             # emit the next N pending episodes as JSON
    episodes.py mark 12 done --cards 9      # record an outcome by hand
    episodes.py tag-for 12                  # print the tag for an episode
"""
import argparse
import fcntl
import json
import os
import re
import subprocess
import sys
import urllib.request
import xml.etree.ElementTree as ET
from contextlib import contextmanager
from email.utils import parsedate_to_datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
from _config import load_config, work_dir  # noqa: E402

ITUNES = "{http://www.itunes.com/dtds/podcast-1.0.dtd}"
STATUSES = ("pending", "staged", "batched", "done", "failed", "skipped")


class Show:
    """One configured show and where its files live."""

    def __init__(self, slug, settings, cfg):
        self.slug = slug
        self.feed_url = settings.get("feed_url") or ""
        self.cover_setting = settings.get("cover") or ""
        self.diarize = bool(settings.get("diarize"))
        self.skip_lemmas = set(settings.get("skip_lemmas") or [])
        self.skip_substrings = [s for s in settings.get("skip_substrings") or [] if s]
        self.dir = work_dir(cfg) / "podcasts" / slug
        self.state_path = self.dir / "state.json"

    @property
    def tag_prefix(self):
        return f"podcast::{self.slug}::"

    @property
    def cover(self):
        """The show's picture, or None: cards then simply have no picture."""
        p = Path(self.cover_setting).expanduser() if self.cover_setting else self.dir / "cover.jpg"
        return p if p.exists() else None

    def source_id(self, ep):
        return f"{self.slug}-{ep}"


def add_show_arg(ap):
    ap.add_argument("--show", help="show name in config.json -> podcasts (default: the only one)")


def get_show(slug=None) -> Show:
    cfg = load_config()
    shows = cfg.get("podcasts") or {}
    if not shows:
        sys.exit('No show in config.json -> podcasts. Add one: {"my-show": {"feed_url": "https://…"}} '
                 "(references/podcast-mode.md)")
    if slug is None:
        if len(shows) > 1:
            sys.exit(f"Several shows are configured; pass --show with one of: {', '.join(shows)}")
        slug = next(iter(shows))
    if slug not in shows:
        sys.exit(f"--show {slug}: not in config.json -> podcasts (have: {', '.join(shows)})")
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]*", slug):
        sys.exit(f"podcasts.{slug}: use lower-case letters, digits and hyphens for the name")
    return Show(slug, shows[slug], cfg)


def episode_tag(show, num):
    """Hierarchical tag, e.g. podcast::my-show::0101-0200::ep0112.

    Hundreds buckets keep a long catalogue browsable, and zero-padding makes the tags sort
    numerically as strings."""
    num = int(num)
    lo = ((num - 1) // 100) * 100 + 1
    return f"{show.tag_prefix}{lo:04d}-{lo + 99:04d}::ep{num:04d}"


def open_url(url, timeout=60):
    """Feeds are untrusted input: only http(s), so an enclosure can't name a local file."""
    if not url.startswith(("https://", "http://")):
        raise ValueError(f"not an http(s) URL: {url[:80]!r}")
    return urllib.request.urlopen(
        urllib.request.Request(url, headers={"User-Agent": "sentence-mining/1.0"}), timeout=timeout)


@contextmanager
def state_lock(show):
    """Serialise the whole read-modify-write cycle across processes.

    Parallel mining agents record outcomes at the same time; without this, two of them read
    the same state, both write, and one result is silently lost."""
    show.dir.mkdir(parents=True, exist_ok=True)
    with open(f"{show.state_path}.lock", "w") as lf:
        fcntl.flock(lf, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(lf, fcntl.LOCK_UN)


def load_state(show):
    if not show.state_path.exists():
        sys.exit(f"{show.state_path} missing: run `episodes.py build` first.")
    return json.loads(show.state_path.read_text(encoding="utf-8"))


def save_state(show, state):
    """Atomic replace via a per-process temp file, so a reader only ever sees a whole file."""
    tmp = Path(f"{show.state_path}.{os.getpid()}.tmp")
    try:
        tmp.write_text(json.dumps(state, ensure_ascii=False, indent=1), encoding="utf-8")
        os.replace(tmp, show.state_path)
    finally:
        tmp.unlink(missing_ok=True)


def parse_feed(xml_bytes):
    """[{guid, title, url, published, duration}] oldest first, and the cover URL."""
    channel = ET.fromstring(xml_bytes).find("channel")
    if channel is None:
        sys.exit("The feed has no <channel>: is feed_url an RSS feed?")
    eps = []
    for i, item in enumerate(channel.findall("item")):
        enc = item.find("enclosure")
        url = (enc.get("url") or "").strip() if enc is not None else ""
        if not url:
            continue  # a post without audio
        published = (item.findtext("pubDate") or "").strip()
        try:
            at = parsedate_to_datetime(published).timestamp()
        except (TypeError, ValueError):
            at = 0
        eps.append((at, -i, {"guid": (item.findtext("guid") or url).strip(), "title": (item.findtext("title") or "").strip(),
                             "url": url, "published": published, "duration": (item.findtext(f"{ITUNES}duration") or "").strip()}))
    eps.sort(key=lambda e: e[:2])  # feeds list newest first, so -i keeps undated rows in order
    image = channel.find(f"{ITUNES}image")
    cover = image.get("href") if image is not None else channel.findtext("image/url")
    return [e[2] for e in eps], (cover or "").strip()


def fetch_cover(show, url):
    """The feed's artwork as one small JPEG. A missing cover is not an error."""
    raw = show.dir / "cover.download"
    try:
        with open_url(url) as r:
            raw.write_bytes(r.read())
        subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", str(raw), "-frames:v", "1",
                        "-vf", "scale='min(640,iw)':-2", "-q:v", "3", str(show.dir / "cover.jpg")], check=True)
    except (OSError, ValueError, subprocess.CalledProcessError) as e:
        print(f"  no cover saved ({e}); cards will have no picture", file=sys.stderr)
    finally:
        raw.unlink(missing_ok=True)


def cmd_build(show, args):
    with open_url(show.feed_url) as r:
        entries, cover_url = parse_feed(r.read())
    with state_lock(show):
        state = load_state(show) if show.state_path.exists() else {"episodes": {}}
        episodes = state["episodes"]
        # Numbers are this skill's own, in publishing order. The feed's are not used: they can
        # be missing or repeated. The guid is the identity, so a number never moves.
        seen = {e["guid"]: e for e in episodes.values()}
        num, added = max((int(k) for k in episodes), default=0), 0
        for entry in entries:
            if entry["guid"] in seen:
                seen[entry["guid"]]["url"] = entry["url"]  # audio URLs can expire or move
                continue
            num += 1
            added += 1
            episodes[str(num)] = {"num": num, **entry, "tag": episode_tag(show, num),
                                  "status": "pending", "cards": None, "note": ""}
        save_state(show, state)
    if cover_url and not show.cover:
        fetch_cover(show, cover_url)
    print(f"{show.state_path}: {len(episodes)} episodes ({added} new)")


def cmd_next(show, args):
    """Oldest episode first."""
    pend = sorted((e for e in load_state(show)["episodes"].values() if e["status"] == "pending"), key=lambda e: e["num"])
    print(json.dumps(pend[: args.count], ensure_ascii=False, indent=1))


def cmd_status(show, args):
    eps = load_state(show)["episodes"]
    counts = {s: 0 for s in STATUSES}
    for e in eps.values():
        counts[e["status"]] = counts.get(e["status"], 0) + 1
    print(json.dumps({"show": show.slug, "total": len(eps), "by_status": counts,
                      "cards_made": sum(e["cards"] or 0 for e in eps.values())}, ensure_ascii=False, indent=1))


def cmd_mark(show, args):
    with state_lock(show):
        state = load_state(show)
        e = state["episodes"].get(args.episode)
        if not e:
            sys.exit(f"episode {args.episode} not in state.json")
        e["status"] = args.status
        if args.cards is not None:
            e["cards"] = args.cards
        if args.note:
            e["note"] = args.note
        save_state(show, state)
    print(f"{args.episode} -> {args.status}" + (f" ({args.cards} cards)" if args.cards is not None else ""))


def cmd_tag_for(show, args):
    print(episode_tag(show, args.episode))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    add_show_arg(ap)
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("build").set_defaults(fn=cmd_build)
    sub.add_parser("status").set_defaults(fn=cmd_status)
    p = sub.add_parser("next")
    p.add_argument("--count", type=int, default=12)
    p.set_defaults(fn=cmd_next)
    p = sub.add_parser("mark")
    p.add_argument("episode")
    p.add_argument("status", choices=STATUSES)
    p.add_argument("--cards", type=int)
    p.add_argument("--note", default="")
    p.set_defaults(fn=cmd_mark)
    p = sub.add_parser("tag-for")
    p.add_argument("episode", type=int)
    p.set_defaults(fn=cmd_tag_for)
    args = ap.parse_args()
    args.fn(get_show(args.show), args)


if __name__ == "__main__":
    main()
