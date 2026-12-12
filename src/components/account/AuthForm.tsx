"use client";
import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { postJson, getJson } from "@/lib/api";
import type { MeResponse } from "@/lib/api";
import styles from "./Account.module.css";

/** Where to go after signing in: the ?next= page, only if it is a page on this site; else the user's start page. */
export function safeNext(raw: string | null, fallback = "/"): string {
  return raw && raw.startsWith("/") && !raw.startsWith("//") && !raw.startsWith("/\\") ? raw : fallback;
}

// Sign in (mode "login") or make an account (mode "signup").
export function AuthForm({ mode }: { mode: "login" | "signup" }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [me, setMe] = useState<MeResponse | null>(null);
  useEffect(() => { getJson<MeResponse>("/api/auth/me").then(setMe).catch(() => {}); }, []);
  const signup = mode === "signup";

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    if (signup && f.get("password") !== f.get("confirm")) { setError("The two passwords are different."); return; }
    setBusy(true); setError(null);
    try {
      const { user } = await postJson<{ user: MeResponse["user"] }>(signup ? "/api/auth/signup" : "/api/auth/login", {
        email: f.get("email"), password: f.get("password"), ...(signup ? { displayName: f.get("displayName") } : {}),
      });
      location.assign(safeNext(new URLSearchParams(location.search).get("next"), user?.settings.defaultPage || "/"));
    } catch (err) { setError((err as Error).message); setBusy(false); }
  }

  const closed = signup && me && !me.signupOpen;
  return (
    <main className={styles.wrap}>
      <div className={styles.card}>
        <div className="eyebrow">Smart Money Tracker</div>
        <h1>{signup ? "Make an account" : "Sign in"}</h1>
        {me?.user ? <p className={styles.lede}>You are signed in as {me.user.email}. <a href="/account">Your account</a></p> : null}
        {closed ? <p className={styles.lede}>Sign-up is closed on this server. Ask the admin for an account.</p> : (
          <form className={styles.form} onSubmit={submit}>
            {signup ? <label className={styles.field}>Name (optional)<input name="displayName" autoComplete="name" maxLength={60} /></label> : null}
            <label className={styles.field}>Email<input name="email" type="email" autoComplete="email" required maxLength={254} /></label>
            <label className={styles.field}>Password<input name="password" type="password" autoComplete={signup ? "new-password" : "current-password"} required minLength={signup ? 10 : undefined} maxLength={200} /></label>
            {signup ? <label className={styles.field}>Password again<input name="confirm" type="password" autoComplete="new-password" required minLength={10} maxLength={200} /></label> : null}
            {error ? <div className={styles.error} role="alert">{error}</div> : null}
            <button className={`btn ${styles.primary}`} disabled={busy}>{busy ? "One moment…" : signup ? "Make account" : "Sign in"}</button>
          </form>
        )}
        <p className={styles.foot}>
          {signup ? <>Have an account? <a href="/login">Sign in</a></> : me?.signupOpen !== false ? <>New here? <a href="/signup">Make an account</a></> : null}
        </p>
      </div>
    </main>
  );
}
