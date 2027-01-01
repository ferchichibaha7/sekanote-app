import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-ignore plain JS module
import worker from "../server/worker.mjs";

const env = { GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "secret", COOKIE_KEY: "k".repeat(40) };
const origin = "https://sekanote.test";
const call = (body: unknown, cookie = "", headers: Record<string, string> = {}) =>
  worker.fetch(new Request(`${origin}/api/google`, { method: "POST", headers: { origin, "x-sekanote": "1", cookie, ...headers }, body: JSON.stringify(body) }), env);

test("sign-in server keeps a browser signed in without storing anything", async () => {
  const seen: Record<string, string>[] = [];
  let answer: [number, unknown] = [200, { access_token: "a1", expires_in: 3600, refresh_token: "long-lived" }];
  globalThis.fetch = (async (url: string, o: RequestInit) => {
    seen.push({ url, ...Object.fromEntries(o.body as URLSearchParams) });
    return Response.json(answer[1], { status: answer[0] });
  }) as typeof fetch;

  const r = await call({ action: "signin", code: "c" });
  const set = r.headers.get("set-cookie")!;
  assert.deepEqual(await r.json(), { access_token: "a1", expires_in: 3600 }, "the page never sees the long-lived key");
  assert.match(set, /^__Host-sekanote=.+; Path=\/; Secure; HttpOnly; SameSite=Strict/);
  assert(!set.includes("long-lived"));
  const cookie = set.split(";")[0];

  answer = [200, { access_token: "a2", expires_in: 3600 }];
  assert.equal((await (await call({ action: "refresh" }, cookie)).json()).access_token, "a2");
  assert.equal(seen.at(-1)!.refresh_token, "long-lived");

  const n = seen.length;
  assert.equal((await call({ action: "refresh" })).status, 401, "no cookie");
  assert.equal((await call({ action: "refresh" }, cookie.slice(0, -3) + "AAA")).status, 401, "changed cookie");
  assert.equal((await call({ action: "refresh" }, cookie, { origin: "https://evil.test" })).status, 403);
  assert.equal((await call({ action: "refresh" }, cookie, { "x-sekanote": "" })).status, 403);
  assert.equal(seen.length, n, "none of those reach Google");

  answer = [503, {}];
  const busy = await call({ action: "refresh" }, cookie);
  assert.equal(busy.status, 502);
  assert.equal(busy.headers.get("set-cookie"), null, "Google having trouble doesn't sign anyone out");
  answer = [400, { error: "invalid_grant" }];
  const gone = await call({ action: "refresh" }, cookie);
  assert.equal(gone.status, 401);
  assert.match(gone.headers.get("set-cookie")!, /Max-Age=0/);
  answer = [200, {}];
  assert.match((await call({ action: "signout" }, cookie)).headers.get("set-cookie")!, /Max-Age=0/);
  assert.match(seen.at(-1)!.url, /revoke/);
});
