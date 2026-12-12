"use client";
import { useEffect, useMemo, useState } from "react";
import type { FormEvent } from "react";
import { AppBar } from "@/components/AppBar";
import { getJson, postJson } from "@/lib/api";
import type { MeResponse, AccountUser } from "@/lib/api";
import styles from "./Account.module.css";

const START_PAGES: [string, string][] = [["/", "Market flow"], ["/screener", "Ignition screener"], ["/ai", "AI desk"]];
type Note = { ok?: string; error?: string } | null;

// /account: name, time zone and start page; change the password; sign out; delete the account.
export function AccountSettings() {
  const [user, setUser] = useState<AccountUser | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [profileNote, setProfileNote] = useState<Note>(null);
  const [pwNote, setPwNote] = useState<Note>(null);
  const [delNote, setDelNote] = useState<Note>(null);
  const zones = useMemo(() => { try { return Intl.supportedValuesOf("timeZone"); } catch { return ["UTC"]; } }, []);
  useEffect(() => { getJson<MeResponse>("/api/auth/me").then((d) => { setUser(d.user); setLoaded(true); }).catch(() => setLoaded(true)); }, []);
  useEffect(() => { if (loaded && !user) location.assign("/login?next=%2Faccount"); }, [loaded, user]);
  if (!user) return null;

  async function saveProfile(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    try {
      const d = await postJson<{ user: AccountUser }>("/api/account/settings", { displayName: f.get("displayName"), timezone: f.get("timezone"), defaultPage: f.get("defaultPage") });
      setUser(d.user); setProfileNote({ ok: "Saved." });
    } catch (err) { setProfileNote({ error: (err as Error).message }); }
  }
  async function changePassword(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget, f = new FormData(form);
    if (f.get("next") !== f.get("confirm")) { setPwNote({ error: "The two new passwords are different." }); return; }
    try {
      await postJson("/api/account/password", { current: f.get("current"), next: f.get("next") });
      form.reset(); setPwNote({ ok: "Password changed. Other devices are signed out." });
    } catch (err) { setPwNote({ error: (err as Error).message }); }
  }
  async function signOut() {
    await postJson("/api/auth/logout", {}).catch(() => {});
    location.assign("/login");
  }
  async function deleteAccount(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!confirm("Delete your account for good? This can't be undone.")) return;
    try {
      await postJson("/api/account/delete", { password: new FormData(e.currentTarget).get("password") });
      location.assign("/signup");
    } catch (err) { setDelNote({ error: (err as Error).message }); }
  }
  const note = (n: Note) => n?.error ? <div className={styles.error} role="alert">{n.error}</div> : n?.ok ? <div className={styles.ok}>{n.ok}</div> : null;

  return (
    <>
      <AppBar active="/account" />
      <main className={`${styles.wrap} ${styles.wide}`}>
        <div className={styles.card}>
          <div className="eyebrow">Your account</div>
          <h1>{user.displayName || user.email}</h1>
          <p className={styles.lede}>{user.email}{user.role === "admin" ? " · admin" : ""} · since {new Date(user.createdAt).toISOString().slice(0, 10)}</p>
          <form className={styles.form} onSubmit={saveProfile}>
            <label className={styles.field}>Name<input name="displayName" defaultValue={user.displayName} maxLength={60} /></label>
            <label className={styles.field}>Time zone
              <select name="timezone" defaultValue={user.settings.timezone}>{zones.map((z) => <option key={z}>{z}</option>)}</select>
            </label>
            <label className={styles.field}>Start page after sign-in
              <select name="defaultPage" defaultValue={user.settings.defaultPage}>{START_PAGES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
            </label>
            {note(profileNote)}
            <div className={styles.row}><button className={`btn ${styles.primary}`}>Save</button><button type="button" className="btn" onClick={signOut}>Sign out</button></div>
          </form>
        </div>
        <div className={styles.card}>
          <h2>Change password</h2>
          <form className={styles.form} onSubmit={changePassword}>
            <label className={styles.field}>Current password<input name="current" type="password" autoComplete="current-password" required /></label>
            <label className={styles.field}>New password (10 characters or more)<input name="next" type="password" autoComplete="new-password" required minLength={10} maxLength={200} /></label>
            <label className={styles.field}>New password again<input name="confirm" type="password" autoComplete="new-password" required minLength={10} maxLength={200} /></label>
            {note(pwNote)}
            <div><button className="btn">Change password</button></div>
          </form>
        </div>
        <div className={styles.card}>
          <h2>Delete account</h2>
          <p className={styles.lede}>Removes your account and signs you out everywhere.</p>
          <form className={styles.form} onSubmit={deleteAccount}>
            <label className={styles.field}>Password<input name="password" type="password" autoComplete="current-password" required /></label>
            {note(delNote)}
            <div><button className={`btn ${styles.danger}`}>Delete my account</button></div>
          </form>
        </div>
      </main>
    </>
  );
}
