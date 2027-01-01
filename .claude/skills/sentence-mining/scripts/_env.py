"""The skill's API keys, and the Gemini client every speech script uses.

Keys come from real environment variables, or from a git-ignored `.env` in the skill folder
(copy `.env.example`). Real environment variables win.
"""
import os
import sys
from pathlib import Path

ENV_PATH = Path(__file__).resolve().parent.parent / ".env"
SKILL_KEYS = ("ASSEMBLYAI_API_KEY", "GEMINI_API_KEY", "NADESHIKO_API_KEY", "TANGO_URL", "TANGO_MCP_TOKEN")
WHERE = f"the environment or {ENV_PATH}"


def load_skill_env():
    """Read `.env` into os.environ: only the names in SKILL_KEYS, never over a variable already set."""
    if not ENV_PATH.exists():
        return
    for line in ENV_PATH.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        k = k.removeprefix("export ").strip()
        v = v.strip()
        if len(v) >= 2 and v[0] == v[-1] and v[0] in "\"'":
            v = v[1:-1]
        if k in SKILL_KEYS and v and not os.environ.get(k):
            os.environ[k] = v


def require_healthy_gemini_key():
    """Stop before any work when explanation speech can't succeed.

    Without this check the fix modes' best-effort speech would half-fix a whole batch: the
    explanation text lands, the audio silently doesn't, and nobody notices until review. A
    `ya29.` value is an OAuth access token, which expires within the hour and causes exactly
    that, so it is refused too. Failures in the middle of a run are still best-effort."""
    k = os.environ.get("GEMINI_API_KEY", "")
    if not k:
        sys.exit(f"GEMINI_API_KEY is not set in {WHERE}. Get a key at https://aistudio.google.com/apikey.")
    if k.startswith("ya29."):
        sys.exit("GEMINI_API_KEY holds an OAuth access token (ya29.…), which expires mid-run and would leave "
                 "cards with explanation text but no audio. Use an API key from https://aistudio.google.com/apikey.")


def gemini_client():
    """The genai client every TTS script uses, pinned to the v1beta API.

    Newer google-genai versions default to `v1`, which has no speech generation: every call fails
    with 400 "Unknown name speechConfig". The version is set here once instead of trusting the
    package default."""
    from google import genai
    from google.genai import types
    return genai.Client(http_options=types.HttpOptions(api_version="v1beta"))
