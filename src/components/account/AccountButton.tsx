"use client";
import { useEffect, useState } from "react";
import styles from "./Account.module.css";

// The account link at the right of the top bar: the signed-in user's name (to /account), or "Sign in".
export function AccountButton() {
  const [label, setLabel] = useState<string | null>(null);
  const [signedIn, setSignedIn] = useState(false);
  useEffect(() => {
    fetch("/api/auth/me", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).then((d) => {
      if (d?.user) { setSignedIn(true); setLabel(d.user.displayName || d.user.email); }
      else setLabel("Sign in");
    }).catch(() => setLabel(null));
  }, []);
  if (label == null) return null;
  return <a className={styles.account} href={signedIn ? "/account" : "/login"}>{label}</a>;
}
