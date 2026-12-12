// Sign-in and accounts (accounts.ts): passwords, sessions, settings, the AUTH_REQUIRED gate and the limits on tries.
// A real HTTP server on a free local port and an in-memory database. No network beyond this PC.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createAccounts, hashPassword, verifyPassword, passwordProblem, parseCookies, COOKIE } from "../accounts.ts";
import type { AccountsOptions } from "../accounts.ts";

async function serve(opts: AccountsOptions = {}) {
  const acc = createAccounts({ file: ":memory:", ...opts });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (await acc.handle(req, res, url)) return;
    if (acc.gate(req, res, url)) return;
    res.writeHead(200, { "content-type": "text/plain" }).end("page");
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  let jar = "";
  const call = async (path: string, body?: unknown, extra: Record<string, string> = {}) => {
    const res = await fetch(base + path, {
      method: body === undefined ? "GET" : "POST", redirect: "manual",
      headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...(jar ? { cookie: jar } : {}), ...extra },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const set = res.headers.get("set-cookie");
    if (set) { const v = parseCookies(set.split(";")[0])[COOKIE]; jar = v ? `${COOKIE}=${v}` : ""; }
    const type = res.headers.get("content-type") || "";
    return { status: res.status, body: type.includes("json") ? await res.json() : await res.text(), headers: res.headers };
  };
  return { call, base, setJar: (j: string) => { jar = j; }, jar: () => jar, close: () => { acc.close(); server.close(); } };
}

test("passwords: scrypt hashes verify, a wrong password does not, and weak ones are refused", async () => {
  const h = await hashPassword("correct horse battery");
  assert.match(h, /^scrypt\$32768\$8\$1\$/);
  assert.notEqual(h, await hashPassword("correct horse battery"), "a new salt every time");
  assert.equal(await verifyPassword("correct horse battery", h), true);
  assert.equal(await verifyPassword("correct horse batterY", h), false);
  assert.equal(await verifyPassword("x", "garbage"), false);
  assert.match(passwordProblem("short"), /at least 10/);
  assert.match(passwordProblem("me@example.com", "me@example.com"), /email/);
  assert.equal(passwordProblem("a long enough one"), null);
});

test("sign up, stay signed in, change settings, sign out, sign back in", async () => {
  const s = await serve();
  try {
    let r = await s.call("/api/auth/me");
    assert.deepEqual(r.body.user, null); assert.equal(r.body.signupOpen, true);
    r = await s.call("/api/auth/signup", { email: " Me@Example.com ", password: "a long password 1", displayName: "Hamza" });
    assert.equal(r.status, 201);
    assert.equal(r.body.user.email, "me@example.com"); assert.equal(r.body.user.role, "admin", "the first account is the admin");
    const set = r.headers.get("set-cookie");
    assert.match(set, /HttpOnly/); assert.match(set, /SameSite=Lax/); assert.doesNotMatch(set, /Secure/, "plain http on this PC");
    r = await s.call("/api/auth/me");
    assert.equal(r.body.user.displayName, "Hamza"); assert.equal(r.body.user.settings.timezone, "UTC");

    r = await s.call("/api/account/settings", { displayName: "H", timezone: "Asia/Dubai", defaultPage: "/screener" });
    assert.equal(r.status, 200); assert.equal(r.body.user.settings.timezone, "Asia/Dubai"); assert.equal(r.body.user.settings.defaultPage, "/screener");
    assert.equal((await s.call("/api/account/settings", { timezone: "Mars/Base" })).status, 400);
    assert.equal((await s.call("/api/account/settings", { defaultPage: "https://evil.example" })).status, 400);

    r = await s.call("/api/auth/signup", { email: "me@example.com", password: "another password" });
    assert.equal(r.status, 409);
    r = await s.call("/api/auth/logout", {});
    assert.equal(r.status, 200); assert.equal(s.jar(), "");
    assert.equal((await s.call("/api/auth/me")).body.user, null);
    assert.equal((await s.call("/api/account/settings", { displayName: "x" })).status, 401);

    r = await s.call("/api/auth/login", { email: "me@example.com", password: "wrong password!!" });
    assert.equal(r.status, 401); assert.match(r.body.error, /don't match/);
    r = await s.call("/api/auth/login", { email: "nobody@example.com", password: "whatever12345" });
    assert.equal(r.status, 401, "same answer for an unknown email");
    r = await s.call("/api/auth/login", { email: "ME@example.com", password: "a long password 1" });
    assert.equal(r.status, 200); assert.equal(r.body.user.settings.defaultPage, "/screener");

    r = await s.call("/api/auth/signup", { email: "two@example.com", password: "second password" });
    assert.equal(r.body.user.role, "user", "later accounts are plain users");
  } finally { s.close(); }
});

test("requests from other sites, form posts and GETs are refused", async () => {
  const s = await serve();
  try {
    assert.equal((await s.call("/api/auth/signup", { email: "a@b.co", password: "0123456789x" }, { origin: "https://evil.example" })).status, 403);
    const form = await fetch(`${s.base}/api/auth/login`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "email=a@b.co&password=x" });
    assert.equal(form.status, 403);
    assert.equal((await s.call("/api/auth/login")).status, 405);
  } finally { s.close(); }
});

test("changing the password signs out other devices; deleting the account needs the password", async () => {
  const s = await serve();
  try {
    await s.call("/api/auth/signup", { email: "me@example.com", password: "first password!" });
    const phone = s.jar();
    await s.call("/api/auth/login", { email: "me@example.com", password: "first password!" });
    const laptop = s.jar();
    assert.notEqual(phone, laptop);
    assert.equal((await s.call("/api/account/password", { current: "nope nope nope", next: "second password!" })).status, 401);
    assert.equal((await s.call("/api/account/password", { current: "first password!", next: "short" })).status, 400);
    assert.equal((await s.call("/api/account/password", { current: "first password!", next: "second password!" })).status, 200);
    assert.notEqual((await s.call("/api/auth/me")).body.user, null, "this device stays signed in");
    s.setJar(phone);
    assert.equal((await s.call("/api/auth/me")).body.user, null, "the other device is signed out");
    s.setJar(laptop);
    assert.equal((await s.call("/api/account/delete", { password: "first password!" })).status, 401);
    assert.equal((await s.call("/api/account/delete", { password: "second password!" })).status, 200);
    s.setJar(laptop);
    assert.equal((await s.call("/api/auth/me")).body.user, null);
    assert.equal((await s.call("/api/auth/login", { email: "me@example.com", password: "second password!" })).status, 401);
  } finally { s.close(); }
});

test("sessions end after SESSION_DAYS", async () => {
  let clock = Date.parse("2026-12-12T08:00:00Z");
  const s = await serve({ sessionDays: 1, now: () => clock });
  try {
    await s.call("/api/auth/signup", { email: "me@example.com", password: "first password!" });
    clock += 23 * 3_600_000;
    assert.notEqual((await s.call("/api/auth/me")).body.user, null);
    clock += 2 * 3_600_000;
    assert.equal((await s.call("/api/auth/me")).body.user, null);
  } finally { s.close(); }
});

test("too many wrong passwords: 429 for 15 minutes, even with the right one", async () => {
  let clock = Date.parse("2026-12-12T08:00:00Z");
  const s = await serve({ now: () => clock });
  try {
    await s.call("/api/auth/signup", { email: "me@example.com", password: "first password!" });
    for (let i = 0; i < 8; i++) assert.equal((await s.call("/api/auth/login", { email: "me@example.com", password: `wrong ${i} password` })).status, 401);
    assert.equal((await s.call("/api/auth/login", { email: "me@example.com", password: "first password!" })).status, 429);
    clock += 16 * 60_000;
    assert.equal((await s.call("/api/auth/login", { email: "me@example.com", password: "first password!" })).status, 200);
  } finally { s.close(); }
});

test("SIGNUP=0 still lets the first account in, then closes", async () => {
  const s = await serve({ signupOpen: false });
  try {
    assert.equal((await s.call("/api/auth/me")).body.signupOpen, true);
    assert.equal((await s.call("/api/auth/signup", { email: "admin@example.com", password: "first password!" })).status, 201);
    s.setJar("");
    assert.equal((await s.call("/api/auth/me")).body.signupOpen, false);
    assert.equal((await s.call("/api/auth/signup", { email: "two@example.com", password: "first password!" })).status, 403);
  } finally { s.close(); }
});

test("AUTH_REQUIRED: pages go to /login (keeping where you were), the API answers 401, sign-in pages stay open", async () => {
  const s = await serve({ required: true });
  try {
    let r = await s.call("/screener?x=1");
    assert.equal(r.status, 302); assert.equal(r.headers.get("location"), "/login?next=%2Fscreener%3Fx%3D1");
    assert.equal((await s.call("/")).headers.get("location"), "/login");
    assert.equal((await s.call("/api/signals")).status, 401);
    assert.equal((await s.call("/login")).status, 200);
    assert.equal((await s.call("/_next/static/chunk.js")).status, 200);
    await s.call("/api/auth/signup", { email: "me@example.com", password: "first password!" });
    assert.equal((await s.call("/screener")).status, 200);
    assert.equal((await s.call("/api/signals")).status, 200);
  } finally { s.close(); }
});

test("without AUTH_REQUIRED nothing changes for the existing pages and API", async () => {
  const s = await serve({ required: false });
  try {
    assert.equal((await s.call("/screener")).status, 200);
    assert.equal((await s.call("/api/signals")).status, 200);
  } finally { s.close(); }
});

test("a secure cookie on https (COOKIE_SECURE=1, or X-Forwarded-Proto behind a trusted proxy)", async () => {
  for (const opts of [{ secureCookie: true }, { trustProxy: true }]) {
    const s = await serve(opts);
    try {
      const r = await s.call("/api/auth/signup", { email: "me@example.com", password: "first password!" }, { "x-forwarded-proto": "https" });
      assert.match(r.headers.get("set-cookie"), /; Secure/);
    } finally { s.close(); }
  }
});
