// Run with: node --test tests/contact.test.mjs
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import worker from "../worker/index.js";

const config = JSON.parse(await fs.readFile(new URL("../wrangler.jsonc", import.meta.url), "utf8"));
const staging = JSON.parse(await fs.readFile(new URL("../wrangler.staging.jsonc", import.meta.url), "utf8"));
const originalFetch = globalThis.fetch;
const originalError = console.error;
let sent, verified, env, tokenValid, verificationHost, emailFails;

beforeEach(() => {
  sent = [];
  verified = [];
  tokenValid = true;
  verificationHost = null;
  emailFails = false;
  env = {
    ...config.vars,
    TURNSTILE_SECRET: "test-only-secret",
    EMAIL: {
      async send(message) {
        if (emailFails) throw Object.assign(new Error("send failed"), { code: "E_TEST" });
        sent.push(message);
        return { messageId: "test-message" };
      },
    },
    ASSETS: {
      async fetch(request) {
        return new Response("asset:" + new URL(request.url).pathname, { status: 404 });
      },
    },
  };
  globalThis.fetch = async (url, options) => {
    assert.equal(String(url), "https://challenges.cloudflare.com/turnstile/v0/siteverify");
    assert.equal(options.method, "POST");
    const params = new URLSearchParams(options.body);
    verified.push(Object.fromEntries(params));
    return Response.json({
      success: tokenValid && params.get("response") === "valid-token",
      hostname: verificationHost || "laptopworker.com",
    });
  };
  console.error = () => {};
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  console.error = originalError;
});

function fields(overrides = {}) {
  return {
    _back: "/contact-us/",
    name: "Jane Doe",
    email: "jane@example.com",
    subject: "Working from home",
    message: "Hello,\nI would like more information.",
    website_url: "",
    "cf-turnstile-response": "valid-token",
    ...overrides,
  };
}

function request(overrides = {}, options = {}) {
  const origin = options.site || "https://laptopworker.com";
  const headers = { Accept: "application/json", ...(options.headers || {}) };
  if (options.origin !== null) headers.Origin = options.origin || origin;
  let body;
  if (options.multipart || options.file) {
    body = new FormData();
    for (const [k, v] of Object.entries(fields(overrides))) body.append(k, v);
    if (options.file) body.append("attachment", options.file, options.file.name);
  } else {
    body = new URLSearchParams(fields(overrides));
  }
  return new Request(origin + "/api/contact", {
    method: options.method || "POST",
    headers,
    body: options.method === "GET" ? undefined : body,
  });
}

async function submit(overrides = {}, options = {}) {
  const response = await worker.fetch(request(overrides, options), env);
  const text = await response.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* redirect or plain text */ }
  return { response, status: response.status, data };
}

test("sends a valid submission with all email details", async () => {
  const r = await submit({ _page: "https://laptopworker.com/contact-us/?utm_source=test" }, { multipart: true });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data, { ok: true, redirect: "/contact-us/?sent=1" });
  assert.equal(verified.length, 1);
  assert.equal(verified[0].secret, "test-only-secret");
  assert.equal(verified[0].response, "valid-token");
  assert.equal(sent.length, 1);
  const m = sent[0];
  assert.deepEqual(m.from, { name: "LaptopWorker Website", email: "leads@laptopworker.com" });
  assert.equal(m.to, "windel.bangahon.wb@gmail.com");
  assert.equal(m.replyTo, "jane@example.com");
  assert.equal(m.subject, "New lead from laptopworker.com - Jane Doe");
  for (const value of ["Jane Doe", "jane@example.com", "Working from home", "I would like more information.", "https://laptopworker.com/contact-us/?utm_source=test"]) {
    assert.ok(m.text.includes(value), value);
    assert.ok(m.html.includes(value), value);
  }
  assert.match(m.text, /Time \(America\/Chicago\): .*(CST|CDT)/);
  assert.match(m.html, /Time \(America\/Chicago\)/);
  assert.ok(!m.text.includes("valid-token"));
  assert.equal(m.attachments, undefined);
});

test("accepts the original URL-encoded form and native browser fallback", async () => {
  const response = await worker.fetch(request({}, { headers: { Accept: "text/html" } }), env);
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("Location"), "/contact-us/?sent=1");
  assert.equal(sent.length, 1);
});

test("supports multiple recipients, www, and staging", async () => {
  env.LEAD_TO = " one@example.com, two@example.com ,three@example.com, ";
  verificationHost = "www.laptopworker.com";
  assert.equal((await submit({}, { site: "https://www.laptopworker.com" })).status, 200);
  assert.deepEqual(sent[0].to, ["one@example.com", "two@example.com", "three@example.com"]);
  verificationHost = "laptopworker-com-staging.sharegiver.workers.dev";
  assert.equal((await submit({}, { site: "https://laptopworker-com-staging.sharegiver.workers.dev" })).status, 200);
  assert.equal(sent.length, 2);
});

test("escapes HTML and ignores untrusted page URLs", async () => {
  const r = await submit({
    message: '<script>alert("x")<\/script> & more',
    phone: "<b>555</b>",
    _page: "https://evil.example/",
    _back: "//evil.example/",
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.redirect, "/contact-us/?sent=1");
  assert.ok(!sent[0].html.includes("<script>"));
  assert.ok(sent[0].html.includes("&lt;script&gt;"));
  assert.ok(sent[0].html.includes("&lt;b&gt;555&lt;/b&gt;"));
  assert.ok(sent[0].text.includes("Page: https://laptopworker.com/contact-us/"));
});

for (const key of ["name", "email", "message"]) {
  test("rejects a missing " + key, async () => {
    const r = await submit({ [key]: "   " });
    assert.equal(r.status, 400);
    assert.equal(r.data.ok, false);
    assert.equal(sent.length, 0);
  });
}

test("rejects invalid email addresses and header injection", async () => {
  for (const email of ["not-an-email", "a@b", "a@example.com,b@example.com", "a@example.com\r\nBcc: b@example.com"]) {
    assert.equal((await submit({ email })).status, 400, email);
  }
  assert.equal((await submit({ name: "Jane\r\nBcc: b@example.com" })).status, 400);
  assert.equal(sent.length, 0);
});

test("allows an empty optional subject", async () => {
  assert.equal((await submit({ subject: "" })).status, 200);
});

test("rejects bad or missing Turnstile tokens", async () => {
  assert.equal((await submit({ "cf-turnstile-response": "bad-token" })).status, 400);
  assert.equal((await submit({ "cf-turnstile-response": "" })).status, 400);
  tokenValid = false;
  assert.equal((await submit()).status, 400);
  tokenValid = true;
  verificationHost = "another-site.example";
  assert.equal((await submit()).status, 400);
  assert.equal(sent.length, 0);
});

test("fails closed when Turnstile is unavailable or not configured", async () => {
  delete env.TURNSTILE_SECRET;
  assert.equal((await submit()).status, 503);
  env.TURNSTILE_SECRET = "test-only-secret";
  globalThis.fetch = async () => { throw new Error("network"); };
  assert.equal((await submit()).status, 503);
  assert.equal(sent.length, 0);
});

test("silently drops honeypot submissions", async () => {
  const r = await submit({ website_url: "https://spam.example" });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(sent.length, 0);
  assert.equal(verified.length, 0);
});

test("rejects foreign, null, and missing origins", async () => {
  for (const origin of ["https://evil.example", "https://laptopworker.com.evil.example", "http://laptopworker.com", "null"]) {
    const r = await submit({}, { origin });
    assert.equal(r.status, 403, origin);
  }
  assert.equal((await submit({}, { origin: null })).status, 403);
  assert.equal((await submit({}, { origin: null, headers: { Referer: "https://evil.example/page" } })).status, 403);
  // A foreign Origin must not be overridden by an approved Referer.
  assert.equal((await submit({}, { origin: "https://evil.example", headers: { Referer: "https://laptopworker.com/contact-us/" } })).status, 403);
  assert.equal(sent.length, 0);
  assert.equal((await submit({}, { origin: null, headers: { Referer: "https://laptopworker.com/contact-us/" } })).status, 200);
});

test("attaches uploaded files and ignores an empty file input", async () => {
  const file = new File(["hello attachment"], "resume.txt", { type: "text/plain" });
  assert.equal((await submit({}, { file })).status, 200);
  assert.equal(sent[0].attachments.length, 1);
  const a = sent[0].attachments[0];
  assert.equal(a.filename, "resume.txt");
  assert.equal(a.type, "text/plain");
  assert.equal(a.disposition, "attachment");
  assert.equal(new TextDecoder().decode(a.content), "hello attachment");

  const empty = new File([], "", { type: "application/octet-stream" });
  assert.equal((await submit({}, { file: empty })).status, 200);
  assert.equal(sent[1].attachments, undefined);
});

test("accepts a 25 MiB attachment and rejects a larger one", async () => {
  const exact = new File([new Uint8Array(25 * 1024 * 1024)], "exact.bin");
  assert.equal((await submit({}, { file: exact })).status, 200);
  assert.equal(sent[0].attachments[0].content.byteLength, 25 * 1024 * 1024);
  const larger = new File([new Uint8Array(25 * 1024 * 1024 + 1)], "large.bin");
  assert.equal((await submit({}, { file: larger })).status, 413);
  assert.equal(sent.length, 1);
});

test("returns an error if email delivery fails", async () => {
  emailFails = true;
  const r = await submit();
  assert.equal(r.status, 502);
  assert.equal(r.data.ok, false);
  const native = await worker.fetch(request({}, { headers: { Accept: "text/html" } }), env);
  assert.equal(native.status, 303);
  assert.equal(native.headers.get("Location"), "/contact-us/?sent=0");
});

test("rejects unsupported methods and content types", async () => {
  const get = await submit({}, { method: "GET" });
  assert.equal(get.status, 405);
  assert.equal(get.response.headers.get("Allow"), "POST");
  const response = await worker.fetch(new Request("https://laptopworker.com/api/contact", {
    method: "POST",
    headers: { Origin: "https://laptopworker.com", Accept: "application/json", "Content-Type": "application/json" },
    body: "{}",
  }), env);
  assert.equal(response.status, 415);
});

test("passes all other requests to static assets", async () => {
  for (const path of ["/", "/contact-us/", "/missing-page", "/api/other"]) {
    const response = await worker.fetch(new Request("https://laptopworker.com" + path), env);
    assert.equal(response.status, 404);
    assert.equal(await response.text(), "asset:" + path);
  }
});

test("deployment configuration and form markup match", async () => {
  for (const c of [config, staging]) {
    assert.deepEqual(c.send_email, [{ name: "EMAIL" }]);
    assert.deepEqual(c.assets.run_worker_first, ["/api/contact"]);
    assert.equal(c.vars.LEAD_TO, "windel.bangahon.wb@gmail.com");
    assert.equal(c.vars.TURNSTILE_SECRET, undefined);
  }
  assert.equal(config.name, "laptopworker-com");
  assert.equal(staging.name, "laptopworker-com-staging");
  const html = await fs.readFile(new URL("../contact-us/index.html", import.meta.url), "utf8");
  assert.match(html, /<form class="lwk-form" action="\/api\/contact" method="post"/);
  assert.ok(html.includes('class="cf-turnstile lwk-turnstile" data-sitekey="0x4AAAAAAGkfCNt0IgER2101"'));
});
