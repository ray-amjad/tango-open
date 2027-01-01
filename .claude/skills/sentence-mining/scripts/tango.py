#!/usr/bin/env python3
"""Every Tango read and write the skill makes goes through here (references/tango.md).

Direct: with TANGO_URL and TANGO_MCP_TOKEN set (environment or the skill's .env), this script
calls Tango's MCP server itself.

  tango.py snapshot [--lean] [--deck NAME]    export the collection and save it as the local snapshot
  tango.py apply <batch.json> [--dry-run]     upload a batch, apply it, save the per-op results
  tango.py call <tool> ['<json arguments>']   call any Tango tool and print its JSON answer

Or the agent calls Tango's tools (its `tango` MCP server) and this script only moves the files:

  tango.py pull '<download_url>'                  save an export_snapshot as the local snapshot
  tango.py put <batch.json> '<upload_url>'        PUT a batch to a create_upload_urls(application/json) URL
  tango.py results <batch.json> '<download_url>'  save apply_batch's per-op results beside the batch

  tango.py status                                 snapshot age/size + batches saved but not applied
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from _env import WHERE, load_skill_env  # noqa: E402
from _tango import load_snapshot, snapshot_age_hours, snapshot_path, tango_dir  # noqa: E402

LOCAL_HOSTS = ("localhost", "127.0.0.1", "::1")


class TangoError(RuntimeError):
    """Tango was unreachable or refused the call. Messages never carry the token."""


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """A followed redirect would hand the token to whatever host it names."""

    def redirect_request(self, *a, **kw):
        return None


def direct_target() -> tuple[str, str] | None:
    """(endpoint, token) when TANGO_URL and TANGO_MCP_TOKEN are both set, else None."""
    load_skill_env()
    url, token = os.environ.get("TANGO_URL", "").strip().rstrip("/"), os.environ.get("TANGO_MCP_TOKEN", "").strip()
    if not url or not token:
        return None
    parts = urllib.parse.urlsplit(url)
    if not (parts.scheme == "https" or (parts.scheme == "http" and parts.hostname in LOCAL_HOSTS)):
        raise TangoError("TANGO_URL must be https:// (http:// only for localhost): the token travels with every request")
    return (url if url.endswith("/api/mcp") else f"{url}/api/mcp"), token


def call(tool: str, args: dict | None = None, timeout: int = 300):
    """One MCP tools/call over HTTP; returns the tool's JSON answer. The server is stateless, so
    there is no initialize step. Never retried here: a write may have landed before the error."""
    target = direct_target()
    if not target:
        raise TangoError(f"TANGO_URL and TANGO_MCP_TOKEN are not both set in {WHERE}")
    endpoint, token = target
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                       "params": {"name": tool, "arguments": args or {}}}).encode()
    req = urllib.request.Request(endpoint, data=body, method="POST", headers={
        "Authorization": f"Bearer {token}", "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream", "User-Agent": "sentence-mining/1.0"})
    try:
        with urllib.request.build_opener(_NoRedirect).open(req, timeout=timeout) as r:
            raw = r.read().decode("utf-8")
    except urllib.error.HTTPError as e:
        hint = {401: ": TANGO_MCP_TOKEN does not match the server's MCP_TOKEN",
                404: ": is TANGO_URL the address of a Tango instance?"}.get(e.code, "")
        raise TangoError(f"Tango answered HTTP {e.code}{hint}") from None
    except OSError as e:
        raise TangoError(f"Tango is not reachable at {endpoint}: {getattr(e, 'reason', e)}") from None
    if raw.lstrip().startswith(("event:", "data:")):  # an SSE-framed answer: the JSON is in the data lines
        raw = "".join(ln[5:].strip() for ln in raw.splitlines() if ln.startswith("data:"))
    try:
        msg = json.loads(raw)
    except ValueError:
        raise TangoError(f"{endpoint} did not answer with JSON; is it a Tango instance?") from None
    if msg.get("error"):
        raise TangoError(f"{tool}: {msg['error'].get('message')}")
    result = msg["result"]
    text = "".join(c.get("text", "") for c in result.get("content", []))
    if result.get("isError"):
        raise TangoError(f"{tool}: {text}")
    return json.loads(text)


def curl(*args: str) -> None:
    r = subprocess.run(["curl", "-sSf", "--retry", "3", *args], capture_output=True, text=True)
    if r.returncode:
        raise TangoError(f"transfer failed: {r.stderr.strip()} (upload and download URLs expire after 15 minutes)")


def pull(url: str) -> None:
    dest = snapshot_path()
    tmp = dest.with_suffix(".part")
    curl("-o", str(tmp), url)
    snap = json.loads(tmp.read_text(encoding="utf-8"))
    if not isinstance(snap.get("notes"), list):
        sys.exit(f"{tmp}: not a Tango snapshot")
    tmp.replace(dest)
    decks: dict[str, int] = {}
    for n in snap["notes"]:
        d = n["card"].get("deck")
        decks[d] = decks.get(d, 0) + 1
    print(json.dumps({"snapshot": str(dest), "exported_at": snap["exported_at"], "lean": snap.get("lean"),
                      "notes": len(snap["notes"]), "decks": decks}, ensure_ascii=False))


def status() -> None:
    try:
        snap = load_snapshot()
        print(f"snapshot: {len(snap['notes'])} notes, {snapshot_age_hours(snap):.1f}h old, lean={snap.get('lean')}")
    except Exception as e:  # noqa: BLE001
        print(f"snapshot: {e}")
    pending = [p for p in sorted((tango_dir() / "batches").glob("*.batch.json"))
               if not p.with_name(p.name.replace(".batch.json", ".results.json")).exists()]
    for p in pending:
        print(f"pending batch: {p}")
    if not pending:
        print("no pending batches")


def put(batch: str, url: str) -> None:
    p = Path(batch)
    curl("-X", "PUT", "-H", "Content-Type: application/json", "--data-binary", f"@{p}", url)
    print(f"uploaded {p.name} ({p.stat().st_size / 1e6:.1f} MB)")


def results(batch: str, url: str) -> bool:
    """Save and summarise the per-op results. True when every op succeeded."""
    p = Path(batch)
    out = p.with_name(p.name.replace(".batch.json", ".results.json"))
    curl("-o", str(out), url)
    res = json.loads(out.read_text(encoding="utf-8"))["results"]
    labels_path = p.with_name(p.name.replace(".batch.json", ".batch.labels.json"))
    labels = json.loads(labels_path.read_text(encoding="utf-8")) if labels_path.exists() else []
    failed = [r for r in res if not r["ok"]]
    print(f"{len(res) - len(failed)}/{len(res)} ops succeeded; results in {out}")
    for r in failed:
        label = labels[r["i"]] if r["i"] < len(labels) else ""
        print(f"  FAILED op {r['i']} {r['op']} {label}: {r['error']}")
    print("  (the snapshot is now stale for these notes: take a fresh one before another write)")
    return not failed


def apply(batch: str, dry_run: bool) -> bool:
    if not batch.endswith(".batch.json") or not Path(batch).is_file():
        sys.exit(f"{batch}: not a batch file (a script saves it as <name>.batch.json)")
    up = call("create_upload_urls", {"files": [{"content_type": "application/json"}]})["uploads"][0]
    put(batch, up["upload_url"])
    r = call("apply_batch", {"key": up["key"], "dry_run": dry_run})
    if r.get("invalid"):
        print(f"NOTHING APPLIED: {len(r['invalid'])} invalid op(s)")
        for x in r["invalid"]:
            print(f"  op {x['i']} {x['op']}: {x['error']}")
        return False
    if not r.get("applied"):
        print(f"dry run: {r['ops']} op(s) valid, nothing applied")
        return True
    print(f"applied: {r['succeeded']}/{r['ops']} op(s)")
    try:
        return results(batch, r["results"]["download_url"])
    except TangoError as e:
        sys.exit(f"The batch WAS applied (don't apply it again), but its results file could not be fetched: {e}")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("snapshot")
    p.add_argument("--lean", action="store_true", help="leave out explanation, english and previous_versions")
    p.add_argument("--deck", help="only this deck (the known-word diff and dedupe then see only that deck)")
    p = sub.add_parser("apply")
    p.add_argument("batch")
    p.add_argument("--dry-run", action="store_true", help="validate every op on the server, apply nothing")
    p = sub.add_parser("call")
    p.add_argument("tool")
    p.add_argument("arguments", nargs="?", default="{}")
    sub.add_parser("pull").add_argument("download_url")
    p = sub.add_parser("put")
    p.add_argument("batch")
    p.add_argument("upload_url")
    p = sub.add_parser("results")
    p.add_argument("batch")
    p.add_argument("download_url")
    sub.add_parser("status")
    a = ap.parse_args()

    try:
        if a.cmd == "snapshot":
            pull(call("export_snapshot", {"lean": a.lean, **({"deck": a.deck} if a.deck else {})})["download_url"])
        elif a.cmd == "apply":
            sys.exit(0 if apply(a.batch, a.dry_run) else 1)
        elif a.cmd == "call":
            try:
                args = json.loads(a.arguments)
            except ValueError as e:
                sys.exit(f"arguments must be a JSON object: {e}")
            print(json.dumps(call(a.tool, args), ensure_ascii=False, indent=1))
        elif a.cmd == "pull":
            pull(a.download_url)
        elif a.cmd == "put":
            put(a.batch, a.upload_url)
        elif a.cmd == "results":
            results(a.batch, a.download_url)
        else:
            status()
    except TangoError as e:
        sys.exit(str(e))


if __name__ == "__main__":
    main()
