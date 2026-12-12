// Sign-in and user accounts: email + password, a session cookie, and each user's own settings.
//
// No third-party service and no new package: passwords are hashed with scrypt (node:crypto) and accounts live in one
// SQLite file (node:sqlite, built into Node 22.13+), next to the app's other state files. Swapping the file for Postgres
// later only touches the Store below.
//
// Off by default, so the app still runs as before on one PC: with AUTH_REQUIRED=1 every page and /api route needs a
// signed-in user (pages send visitors to /login, the API answers 401). The routes below work either way.
//
//   GET  /api/auth/me            the signed-in user (or null), and whether sign-up is open
//   POST /api/auth/signup        { email, password, displayName? }   the first account becomes the admin
//   POST /api/auth/login         { email, password }
//   POST /api/auth/logout
//   POST /api/account/settings   { displayName?, timezone?, defaultPage? }
//   POST /api/account/password   { current, next }   also signs out every other device
//   POST /api/account/delete     { password }
//
// Settings (.env): AUTH_REQUIRED=1, SIGNUP=0 (closes sign-up once your accounts exist), ACCOUNTS_DB (file, default
// accounts.db), SESSION_DAYS (default 30), COOKIE_SECURE=1 (force the Secure flag; it is set by itself on https),
// TRUST_PROXY=1 (behind nginx/Caddy: read the visitor's address and https from X-Forwarded-* headers).
import { DatabaseSync } from "node:sqlite";
import { scrypt as scryptCb, randomBytes, timingSafeEqual, createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const COOKIE = "smt_session";
const DAY = 86_400_000;
const PAGES = ["/", "/screener", "/ai"] as const;
export interface Settings { timezone: string; defaultPage: string }
export interface PublicUser { id: number; email: string; displayName: string; role: "admin" | "user"; createdAt: number; settings: Settings }
const DEFAULT_SETTINGS: Settings = { timezone: "UTC", defaultPage: "/" };

// ───────────────────────────── passwords ─────────────────────────────
// scrypt N=2^15, r=8, p=1 (OWASP's minimum), 64-byte key, 16-byte salt. Stored as scrypt$N$r$p$salt$key so the cost can
// be raised later without breaking old hashes.
const SCRYPT = { N: 32768, r: 8, p: 1, keylen: 64 };
const scrypt = (pw: string, salt: Buffer, N: number, r: number, p: number, keylen: number): Promise<Buffer> =>
  new Promise((ok, fail) => scryptCb(pw.normalize("NFKC"), salt, keylen, { N, r, p, maxmem: 128 * N * r * 2 }, (e, key) => (e ? fail(e) : ok(key))));
export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(pw, salt, SCRYPT.N, SCRYPT.r, SCRYPT.p, SCRYPT.keylen);
  return ["scrypt", SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString("base64url"), key.toString("base64url")].join("$");
}
export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const [kind, N, r, p, salt, key] = String(stored || "").split("$");
  if (kind !== "scrypt" || !salt || !key) return false;
  const want = Buffer.from(key, "base64url");
  const got = await scrypt(pw, Buffer.from(salt, "base64url"), Number(N), Number(r), Number(p), want.length);
  return got.length === want.length && timingSafeEqual(got, want);
}
// Spent on a login for an unknown email too, so the answer time does not tell which emails have accounts.
let dummyHash: Promise<string> | null = null;

// ───────────────────────────── checks on input ─────────────────────────────
export const normEmail = (v: unknown): string => String(v ?? "").trim().toLowerCase();
export const validEmail = (e: string): boolean => e.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
/** Why a new password is not accepted, or null when it is fine. */
export function passwordProblem(pw: unknown, email = ""): string | null {
  const s = typeof pw === "string" ? pw : "";
  if (s.length < 10) return "Use at least 10 characters for the password.";
  if (s.length > 200) return "Use at most 200 characters for the password.";
  if (email && s.toLowerCase() === email) return "The password can't be your email address.";
  return null;
}
const cleanName = (v: unknown): string => String(v ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 60);
function validTimezone(tz: string): boolean {
  try { new Intl.DateTimeFormat("en", { timeZone: tz }); return tz.length <= 64; } catch { return false; }
}

// ───────────────────────────── storage ─────────────────────────────
interface UserRow { id: number; email: string; password_hash: string; display_name: string; role: string; created_at: number; settings: string }
function openStore(file: string) {
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      display_name TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL DEFAULT 'user',
      created_at INTEGER NOT NULL,
      settings TEXT NOT NULL DEFAULT '{}'
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
  `);
  const q = {
    count: db.prepare("SELECT COUNT(*) AS n FROM users"),
    byEmail: db.prepare("SELECT * FROM users WHERE email = ?"),
    byId: db.prepare("SELECT * FROM users WHERE id = ?"),
    insert: db.prepare("INSERT INTO users (email, password_hash, display_name, role, created_at, settings) VALUES (?, ?, ?, ?, ?, ?)"),
    profile: db.prepare("UPDATE users SET display_name = ?, settings = ? WHERE id = ?"),
    password: db.prepare("UPDATE users SET password_hash = ? WHERE id = ?"),
    remove: db.prepare("DELETE FROM users WHERE id = ?"),
    session: db.prepare("INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)"),
    sessionUser: db.prepare("SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?"),
    endSession: db.prepare("DELETE FROM sessions WHERE token_hash = ?"),
    endOthers: db.prepare("DELETE FROM sessions WHERE user_id = ? AND token_hash != ?"),
    expired: db.prepare("DELETE FROM sessions WHERE expires_at <= ?"),
  };
  return {
    userCount: () => Number((q.count.get() as { n: number }).n),
    userByEmail: (email: string) => q.byEmail.get(email) as UserRow | undefined,
    userById: (id: number) => q.byId.get(id) as UserRow | undefined,
    /** Adds a user; the very first one becomes the admin (in one transaction, so two sign-ups can't both be first). */
    addUser(email: string, hash: string, name: string, at: number): UserRow {
      db.exec("BEGIN IMMEDIATE");
      try {
        const role = this.userCount() === 0 ? "admin" : "user";
        const r = q.insert.run(email, hash, name, role, at, JSON.stringify(DEFAULT_SETTINGS));
        db.exec("COMMIT");
        return q.byId.get(Number(r.lastInsertRowid)) as UserRow;
      } catch (e) { db.exec("ROLLBACK"); throw e; }
    },
    saveProfile: (id: number, name: string, settings: Settings) => q.profile.run(name, JSON.stringify(settings), id),
    savePassword: (id: number, hash: string) => q.password.run(hash, id),
    removeUser: (id: number) => q.remove.run(id),
    addSession: (tokenHash: string, userId: number, at: number, expires: number) => q.session.run(tokenHash, userId, at, expires),
    sessionUser: (tokenHash: string, now: number) => q.sessionUser.get(tokenHash, now) as UserRow | undefined,
    endSession: (tokenHash: string) => q.endSession.run(tokenHash),
    endOtherSessions: (userId: number, keepHash: string) => q.endOthers.run(userId, keepHash),
    clearExpired: (now: number) => q.expired.run(now),
    close: () => db.close(),
  };
}

// ───────────────────────────── HTTP helpers ─────────────────────────────
function send(res: ServerResponse, code: number, data: unknown, headers: Record<string, string | string[]> = {}) {
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers });
  res.end(JSON.stringify(data));
}
class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
async function readBody(req: IncomingMessage, limit = 8192): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, "Request body too large");
    chunks.push(chunk);
  }
  if (!size) return {};
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch { throw new HttpError(400, "Invalid JSON body"); }
}
export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of String(header || "").split(";")) {
    const i = part.indexOf("=");
    if (i < 1) continue;
    const k = part.slice(0, i).trim();
    if (!(k in out)) { try { out[k] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* bad cookie */ } }
  }
  return out;
}
const sha256 = (s: string) => createHash("sha256").update(s).digest("base64url");
/** Same rule as util.ts fromThisSite: a JSON body, and no Origin of another site (blocks cross-site form posts). */
const fromThisSite = (req: IncomingMessage): boolean =>
  String(req.headers["content-type"] || "").includes("application/json") && (!req.headers.origin || req.headers.origin.replace(/^https?:\/\//, "") === req.headers.host);

// Paths that stay open with AUTH_REQUIRED=1: the sign-in pages, their API, and Next.js's own files.
const OPEN_PAGES = new Set(["/login", "/signup", "/favicon.ico", "/robots.txt"]);
const isOpen = (p: string) => OPEN_PAGES.has(p) || p.startsWith("/api/auth/") || p.startsWith("/_next/") || p.startsWith("/__nextjs");

export interface AccountsOptions {
  file?: string; required?: boolean; signupOpen?: boolean; sessionDays?: number; secureCookie?: boolean; trustProxy?: boolean;
  now?: () => number;
}
export function createAccounts(opts: AccountsOptions = {}) {
  const env = process.env;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const file = opts.file ?? (env.ACCOUNTS_DB ? path.resolve(here, env.ACCOUNTS_DB) : path.join(here, "accounts.db"));
  const required = opts.required ?? env.AUTH_REQUIRED === "1";
  const signupOpen = opts.signupOpen ?? env.SIGNUP !== "0";
  const sessionMs = Math.max(1, opts.sessionDays ?? (Number(env.SESSION_DAYS) || 30)) * DAY;
  const forceSecure = opts.secureCookie ?? env.COOKIE_SECURE === "1";
  const trustProxy = opts.trustProxy ?? env.TRUST_PROXY === "1";
  const now = opts.now ?? Date.now;
  const store = openStore(file);
  store.clearExpired(now());
  const sweep = setInterval(() => store.clearExpired(now()), 3_600_000);
  sweep.unref();

  const visitor = (req: IncomingMessage) => (trustProxy && String(req.headers["x-forwarded-for"] || "").split(",")[0].trim()) || req.socket.remoteAddress || "?";
  const isHttps = (req: IncomingMessage) => forceSecure || !!(req.socket as { encrypted?: boolean }).encrypted || (trustProxy && req.headers["x-forwarded-proto"] === "https");
  const cookie = (req: IncomingMessage, value: string, maxAgeSec: number) =>
    `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${isHttps(req) ? "; Secure" : ""}`;

  // Failed sign-ins: at most 8 per email and 30 per address in 15 minutes, then 429 until the window passes.
  const WINDOW = 15 * 60_000;
  const fails = new Map<string, number[]>();
  const recent = (k: string) => (fails.get(k) || []).filter((t) => now() - t < WINDOW);
  const limited = (email: string, ip: string) => recent(`e:${email}`).length >= 8 || recent(`i:${ip}`).length >= 30;
  const failed = (email: string, ip: string) => {
    for (const k of [`e:${email}`, `i:${ip}`]) fails.set(k, [...recent(k), now()]);
    if (fails.size > 10_000) for (const [k] of fails) if (!recent(k).length) fails.delete(k);
  };
  // Sign-ups: at most 5 per address per hour.
  const signups = new Map<string, number[]>();
  const signupLimited = (ip: string) => {
    const list = (signups.get(ip) || []).filter((t) => now() - t < 3_600_000);
    signups.set(ip, list);
    return list.length >= 5;
  };

  function toPublic(u: UserRow): PublicUser {
    let s: Partial<Settings> = {};
    try { s = JSON.parse(u.settings || "{}"); } catch { /* keep defaults */ }
    return { id: u.id, email: u.email, displayName: u.display_name, role: u.role === "admin" ? "admin" : "user", createdAt: u.created_at, settings: { ...DEFAULT_SETTINGS, ...s } };
  }
  function tokenOf(req: IncomingMessage): string | null {
    const t = parseCookies(req.headers.cookie)[COOKIE];
    return t && /^[A-Za-z0-9_-]{40,60}$/.test(t) ? t : null;
  }
  function rowFor(req: IncomingMessage): UserRow | null {
    const t = tokenOf(req);
    return t ? store.sessionUser(sha256(t), now()) ?? null : null;
  }
  /** The signed-in user for this request, or null. */
  const userFor = (req: IncomingMessage): PublicUser | null => { const r = rowFor(req); return r ? toPublic(r) : null; };
  function startSession(req: IncomingMessage, userId: number): string {
    const token = randomBytes(32).toString("base64url");
    const at = now();
    store.addSession(sha256(token), userId, at, at + sessionMs);
    return cookie(req, token, Math.floor(sessionMs / 1000));
  }

  /** Answers the account routes. Returns true when it handled the request. */
  async function handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const p = url.pathname;
    if (!p.startsWith("/api/auth/") && !p.startsWith("/api/account/")) return false;
    try {
      if (p === "/api/auth/me" && req.method === "GET") {
        send(res, 200, { user: userFor(req), signupOpen: signupOpen || store.userCount() === 0, required });
        return true;
      }
      if (req.method !== "POST") throw new HttpError(405, "Use POST.");
      if (!fromThisSite(req)) throw new HttpError(403, "Account requests are only accepted from this site.");
      const body = await readBody(req);
      const ip = visitor(req);

      if (p === "/api/auth/signup") {
        // The first account can always be made, so a fresh install with SIGNUP=0 still gets its admin.
        if (!signupOpen && store.userCount() > 0) throw new HttpError(403, "Sign-up is closed on this server.");
        if (signupLimited(ip)) throw new HttpError(429, "Too many new accounts from this address. Try again later.");
        const email = normEmail(body.email);
        if (!validEmail(email)) throw new HttpError(400, "Enter a valid email address.");
        const problem = passwordProblem(body.password, email);
        if (problem) throw new HttpError(400, problem);
        if (store.userByEmail(email)) throw new HttpError(409, "An account with this email already exists. Sign in instead.");
        const hash = await hashPassword(body.password as string);
        let row: UserRow;
        try { row = store.addUser(email, hash, cleanName(body.displayName), now()); }
        catch (e) { if (/UNIQUE/.test((e as Error).message)) throw new HttpError(409, "An account with this email already exists. Sign in instead."); throw e; }
        signups.get(ip)!.push(now());
        send(res, 201, { user: toPublic(row) }, { "set-cookie": startSession(req, row.id) });
        return true;
      }
      if (p === "/api/auth/login") {
        const email = normEmail(body.email);
        if (limited(email, ip)) throw new HttpError(429, "Too many tries. Wait 15 minutes, then try again.");
        const row = validEmail(email) ? store.userByEmail(email) : undefined;
        const pw = typeof body.password === "string" ? body.password.slice(0, 200) : "";
        const ok = row ? await verifyPassword(pw, row.password_hash) : (await verifyPassword(pw, await (dummyHash ??= hashPassword("not a real password"))), false);
        if (!row || !ok) { failed(email, ip); throw new HttpError(401, "That email and password don't match an account."); }
        fails.delete(`e:${email}`);
        send(res, 200, { user: toPublic(row) }, { "set-cookie": startSession(req, row.id) });
        return true;
      }
      if (p === "/api/auth/logout") {
        const t = tokenOf(req);
        if (t) store.endSession(sha256(t));
        send(res, 200, { ok: true }, { "set-cookie": cookie(req, "", 0) });
        return true;
      }

      // Everything below needs a signed-in user.
      const row = rowFor(req);
      if (!row) throw new HttpError(401, "Sign in first.");

      if (p === "/api/account/settings") {
        const cur = toPublic(row);
        const name = body.displayName === undefined ? cur.displayName : cleanName(body.displayName);
        const settings = { ...cur.settings };
        if (body.timezone !== undefined) {
          const tz = String(body.timezone);
          if (!validTimezone(tz)) throw new HttpError(400, "Pick a time zone from the list.");
          settings.timezone = tz;
        }
        if (body.defaultPage !== undefined) {
          const pg = String(body.defaultPage);
          if (!(PAGES as readonly string[]).includes(pg)) throw new HttpError(400, "Pick a start page from the list.");
          settings.defaultPage = pg;
        }
        store.saveProfile(row.id, name, settings);
        send(res, 200, { user: toPublic(store.userById(row.id)!) });
        return true;
      }
      if (p === "/api/account/password") {
        if (limited(row.email, ip)) throw new HttpError(429, "Too many tries. Wait 15 minutes, then try again.");
        if (!(await verifyPassword(String(body.current ?? ""), row.password_hash))) { failed(row.email, ip); throw new HttpError(401, "The current password is wrong."); }
        const problem = passwordProblem(body.next, row.email);
        if (problem) throw new HttpError(400, problem);
        store.savePassword(row.id, await hashPassword(body.next as string));
        store.endOtherSessions(row.id, sha256(tokenOf(req)!));
        send(res, 200, { ok: true });
        return true;
      }
      if (p === "/api/account/delete") {
        if (limited(row.email, ip)) throw new HttpError(429, "Too many tries. Wait 15 minutes, then try again.");
        if (!(await verifyPassword(String(body.password ?? ""), row.password_hash))) { failed(row.email, ip); throw new HttpError(401, "The password is wrong."); }
        store.removeUser(row.id); // its sessions go with it (ON DELETE CASCADE)
        send(res, 200, { ok: true }, { "set-cookie": cookie(req, "", 0) });
        return true;
      }
      throw new HttpError(404, "Not found");
    } catch (e) {
      if (e instanceof HttpError) { send(res, e.status, { error: e.message }); return true; }
      console.error("Accounts error:", e);
      send(res, 500, { error: "Something went wrong with the account request." });
      return true;
    }
  }

  /** With AUTH_REQUIRED=1, stops a request from someone not signed in. Returns true when it answered the request. */
  function gate(req: IncomingMessage, res: ServerResponse, url: URL): boolean {
    if (!required || isOpen(url.pathname) || rowFor(req)) return false;
    if (url.pathname.startsWith("/api/")) { send(res, 401, { error: "Sign in first." }); return true; }
    const next = url.pathname + url.search;
    res.writeHead(302, { location: `/login${next !== "/" ? `?next=${encodeURIComponent(next)}` : ""}`, "cache-control": "no-store" }).end();
    return true;
  }

  return { handle, gate, userFor, required, close: () => { clearInterval(sweep); store.close(); } };
}
export type Accounts = ReturnType<typeof createAccounts>;
