import { useEffect, useRef, useState } from "preact/hooks";
import { api } from "../api";

export function Login({ onDone }: { onDone: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);

  async function submit(e: SubmitEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const password = new FormData(e.currentTarget as HTMLFormElement).get("password");
    const res = await api("/api/login", { json: { password } }).catch(() => null);
    setBusy(false);
    if (res?.ok) onDone();
    else setError(res?.body.error ?? (res ? "Sign-in failed" : "Offline"));
  }

  return (
    <main className="page login">
      <h1>Tango</h1>
      <form onSubmit={submit}>
        <input ref={input} className="input" name="password" type="password" placeholder="Password" autoComplete="current-password" required />
        <button className="btn primary block login-submit" disabled={busy}>
          {busy ? "Signing in…" : "Sign in"}
        </button>
        {error && <p className="error">{error}</p>}
      </form>
    </main>
  );
}
