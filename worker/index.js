// Same-origin contact form handler. Static assets are served by Cloudflare directly.
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MULTIPART_LIMIT = MAX_FILE_BYTES + 1024 * 1024;
const TEXT_LIMIT = 64 * 1024;
const TURNSTILE_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

const ALLOWED_ORIGINS = new Set([
  "https://laptopworker.com",
  "https://www.laptopworker.com",
  "https://laptopworker-com-staging.sharegiver.workers.dev",
]);

const INTERNAL_FIELDS = new Set([
  "_back", "_return", "_page", "website_url", "fx_hp", "cf-turnstile-response",
]);
const LABELS = new Map([
  ["name", "Name"],
  ["email", "Email"],
  ["subject", "Subject"],
  ["message", "Message"],
  ["phone", "Phone"],
]);
const LIMITS = { name: 200, email: 200, subject: 200, message: 2000 };
const GENERIC_ERROR = "Sorry, your message could not be sent. Please try again later.";

class FormError extends Error {
  constructor(status, message, headers = {}) {
    super(message);
    this.status = status;
    this.headers = headers;
  }
}

function isFile(value) {
  return value !== null && typeof value === "object" && typeof value.arrayBuffer === "function";
}

function validEmail(value) {
  if (typeof value !== "string" || value.length > 254) return false;
  return /^[^\s@<>(),;:"\[\]\\\u0000-\u001f\u007f]+@[^\s@<>(),;:"\[\]\\\u0000-\u001f\u007f]+\.[^\s@<>(),;:"\[\]\\\u0000-\u001f\u007f]+$/.test(value);
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[c]);
}

function allowedOrigin(request) {
  const url = new URL(request.url);
  let origin = request.headers.get("Origin");
  if (origin === null) {
    const referer = request.headers.get("Referer");
    if (!referer) return false;
    try { origin = new URL(referer).origin; } catch { return false; }
  }
  if (origin !== url.origin) return false;
  return ALLOWED_ORIGINS.has(origin);
}

function backPath(form) {
  const value = form ? form.get("_back") : null;
  if (typeof value === "string" && /^\/(?!\/)[A-Za-z0-9/_-]*\/?$/.test(value)) return value;
  return "/contact-us/";
}

function pageUrl(request, form) {
  const origin = new URL(request.url).origin;
  for (const candidate of [form.get("_page"), request.headers.get("Referer")]) {
    if (typeof candidate !== "string" || !candidate) continue;
    try {
      const u = new URL(candidate);
      if (u.origin === origin) {
        u.hash = "";
        return u.href;
      }
    } catch { /* Use the next source. */ }
  }
  return origin + backPath(form);
}

async function readForm(request) {
  const contentType = (request.headers.get("Content-Type") || "").toLowerCase();
  const multipart = contentType.startsWith("multipart/form-data");
  const urlencoded = contentType.startsWith("application/x-www-form-urlencoded");
  if (!multipart && !urlencoded) {
    throw new FormError(415, "Unsupported form submission format.");
  }
  const limit = multipart ? MULTIPART_LIMIT : TEXT_LIMIT;
  const tooLarge = () => new FormError(413, "Your message or attachment is too large. Attachments can be up to 25 MB.");
  const declared = Number(request.headers.get("Content-Length") || 0);
  if (declared > limit) throw tooLarge();

  const chunks = [];
  let size = 0;
  if (request.body) {
    const reader = request.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) {
          await reader.cancel();
          throw tooLarge();
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
  chunks.length = 0;
  try {
    const form = await new Response(body, { headers: { "Content-Type": request.headers.get("Content-Type") } }).formData();
    let count = 0;
    for (const _ of form) {
      if (++count > 100) throw new FormError(400, "Too many form fields.");
    }
    return form;
  } catch (e) {
    if (e instanceof FormError) throw e;
    throw new FormError(400, "The form submission could not be read. Please try again.");
  }
}

function field(form, key) {
  const values = form.getAll(key);
  if (values.some((v) => typeof v !== "string")) {
    throw new FormError(400, "Invalid form field: " + (LABELS.get(key) || key) + ".");
  }
  if (values.length > 1) {
    throw new FormError(400, "Invalid form field: " + (LABELS.get(key) || key) + ".");
  }
  return values.length ? values[0].trim() : "";
}

async function verifyTurnstile(request, env, form) {
  const token = form.get("cf-turnstile-response");
  const failure = "The security check failed or expired. Please complete it and press Send again.";
  if (typeof token !== "string" || !token || token.length > 2048) {
    throw new FormError(400, failure);
  }
  if (!env.TURNSTILE_SECRET) {
    console.error("Contact form: TURNSTILE_SECRET is not configured.");
    throw new FormError(503, GENERIC_ERROR);
  }
  const body = new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: token });
  const ip = request.headers.get("CF-Connecting-IP");
  if (ip) body.set("remoteip", ip);
  let result;
  try {
    const response = await fetch(TURNSTILE_URL, { method: "POST", body });
    if (!response.ok) throw new Error("siteverify HTTP " + response.status);
    result = await response.json();
  } catch {
    console.error("Contact form: Turnstile verification service unavailable.");
    throw new FormError(503, GENERIC_ERROR);
  }
  if (!result || result.success !== true) throw new FormError(400, failure);
  const hostname = new URL(request.url).hostname;
  if (result.hostname && String(result.hostname).toLowerCase() !== hostname.toLowerCase()) {
    throw new FormError(400, failure);
  }
}

function safeFilename(name) {
  const cleaned = String(name || "attachment")
    .split(/[\\/]/).pop()
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim();
  return cleaned.slice(0, 200) || "attachment";
}

async function handleContact(request, env) {
  if (!allowedOrigin(request)) {
    return jsonResponse(403, { ok: false, error: "Form submissions are only accepted from this website." });
  }
  if (request.method !== "POST") {
    return jsonResponse(405, { ok: false, error: "Method not allowed." }, { Allow: "POST" });
  }

  const wantsJson = (request.headers.get("Accept") || "").includes("application/json");
  let form = null;
  const finish = (ok, status = 200, error = GENERIC_ERROR, headers = {}) => {
    if (!wantsJson) {
      const location = new URL(backPath(form), request.url);
      location.search = ok ? "?sent=1" : "?sent=0";
      return new Response(null, {
        status: 303,
        headers: { Location: location.pathname + location.search, "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow" },
      });
    }
    return ok
      ? jsonResponse(200, { ok: true, redirect: backPath(form) + "?sent=1" })
      : jsonResponse(status, { ok: false, error }, headers);
  };

  try {
    form = await readForm(request);

    const trapped = ["website_url", "fx_hp"].some((key) =>
      form.getAll(key).some((v) => (typeof v === "string" ? v !== "" : isFile(v) && v.size > 0))
    );
    if (trapped) return finish(true);

    const name = field(form, "name");
    const email = field(form, "email");
    const subject = field(form, "subject");
    const message = field(form, "message");

    if (!name) throw new FormError(400, "Please enter your name.");
    if (!email || !validEmail(email)) throw new FormError(400, "Please enter a valid email address.");
    if (!message) throw new FormError(400, "Please enter your message.");
    for (const [key, value] of Object.entries({ name, email, subject, message })) {
      if (value.length > LIMITS[key]) {
        throw new FormError(400, LABELS.get(key) + " must be " + LIMITS[key] + " characters or fewer.");
      }
    }
    if (/[\u0000-\u001f\u007f\u2028\u2029]/.test(name)) {
      throw new FormError(400, "Please enter your name on a single line.");
    }

    const files = [];
    let attachmentBytes = 0;
    for (const [key, value] of form) {
      if (isFile(value)) {
        if (value.size === 0 && !value.name) continue; // No file selected.
        files.push({ key, file: value, filename: safeFilename(value.name) });
        attachmentBytes += value.size;
      }
    }
    if (attachmentBytes > MAX_FILE_BYTES) {
      throw new FormError(413, "Your attachments are too large. The maximum total size is 25 MB.");
    }

    await verifyTurnstile(request, env, form);

    const recipients = String(env.LEAD_TO || "").split(",").map((s) => s.trim()).filter(Boolean);
    if (!env.EMAIL || !recipients.length || recipients.length > 50 || recipients.some((r) => !validEmail(r))) {
      console.error("Contact form: EMAIL binding or LEAD_TO is missing or invalid.");
      throw new FormError(503, GENERIC_ERROR);
    }

    const rows = [];
    const included = new Set();
    for (const [key, value] of Object.entries({ name, email, subject, message })) {
      rows.push([LABELS.get(key), value || "(not provided)"]);
      included.add(key);
    }
    for (const [key, value] of form) {
      if (INTERNAL_FIELDS.has(key) || included.has(key) || isFile(value)) continue;
      rows.push([LABELS.get(key) || key, value]);
    }
    for (const { filename } of files) rows.push(["Attachment", filename]);

    const time = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Chicago",
      weekday: "short", year: "numeric", month: "short", day: "numeric",
      hour: "numeric", minute: "2-digit", second: "2-digit", timeZoneName: "short",
    }).format(new Date());
    rows.push(["Page", pageUrl(request, form)]);
    rows.push(["Time (America/Chicago)", time]);

    const text = "New message from the contact form on laptopworker.com\n\n" +
      rows.map(([label, value]) => label + ": " + value).join("\n");
    const html = '<h2>New message from the contact form on laptopworker.com</h2><table cellpadding="6" cellspacing="0" style="border-collapse:collapse">' +
      rows.map(([label, value]) =>
        '<tr><th align="left" valign="top" style="border-bottom:1px solid #ddd">' + escapeHtml(label) +
        '</th><td valign="top" style="border-bottom:1px solid #ddd;white-space:pre-wrap">' +
        escapeHtml(value).replace(/\r\n|\r|\n/g, "<br>") + "</td></tr>"
      ).join("") + "</table>";

    const mail = {
      from: { name: "LaptopWorker Website", email: "leads@laptopworker.com" },
      to: recipients.length === 1 ? recipients[0] : recipients,
      replyTo: email,
      subject: "New lead from laptopworker.com - " + name,
      text,
      html,
    };
    if (files.length) {
      mail.attachments = [];
      for (const { file, filename } of files) {
        mail.attachments.push({
          content: await file.arrayBuffer(),
          filename,
          type: file.type || "application/octet-stream",
          disposition: "attachment",
        });
      }
    }

    try {
      await env.EMAIL.send(mail);
    } catch (e) {
      console.error("Contact form: email sending failed.", e && e.code ? String(e.code) : "unknown error");
      throw new FormError(502, GENERIC_ERROR);
    }
    return finish(true);
  } catch (e) {
    if (e instanceof FormError) return finish(false, e.status, e.message, e.headers);
    console.error("Contact form: unexpected error.");
    return finish(false, 500);
  }
}

function jsonResponse(status, data, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Robots-Tag": "noindex, nofollow",
      ...headers,
    },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/contact") return handleContact(request, env);
    return env.ASSETS.fetch(request);
  },
};
