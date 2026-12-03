import {
  MAX_PDF_BYTES, examTask, normalizeExam, gradingTask, normalizeGrades, overviewTask, normalizeOverview,
} from "./practice-exam.js";

// The direct host bypasses the Cloudflare proxy timeout, so large documents don't end in HTTP 524.
const AIVAX_API = "https://direct.inference.aivax.net/api/v1";
const AIVAX_CHAT = "https://direct.inference.aivax.net/v1/chat/completions";

// Account identity is only served by the main host; the direct host only exposes inference routes.
const AIVAX_ACCOUNT_API = "https://inference.aivax.net/api/v1/accounts";

// HttpOnly, so the page (which renders untrusted Markdown) can never read the visitor's AIVAX token.
const SESSION_COOKIE = "toys_session";
const STATE_COOKIE = "toys_oauth_state";

// The browser posts this to POST /api/v1/auth/oauth itself: that endpoint is rate limited per remote
// address, and requests sent from the Worker would all share the Worker's address.
const OAUTH_REQUEST = {
  clientName: "AIVAX Toys",
  reason: "Run the toys on toys.aivax.net: read and split text, generate images, and create and grade practice exams. Usage is charged to this account.",
  permissions: ["WebUtilities", "InferenceGenerations", "InferenceText"],
};

// The Fetch API accepts 50 MB per item, but Workers cut outbound fetches at ~125 s (HTTP 524) and large
// scanned PDFs take longer than that. 10 MB keeps processing inside the window.
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_URL_CHARS = 2048;
const MAX_MARKDOWN_CHARS = 400_000;

const MAX_PROMPT_CHARS = 4000;
const MAX_REFERENCES = 16;

// The page shrinks uploads to about 1.5 MB before encoding them; this leaves room while staying
// under what the API accepts (8 MB decoded each).
const MAX_DATA_REFERENCE_CHARS = 6 * 1024 * 1024;
const DATA_REFERENCE = /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+=*$/;

// Generated images are public objects on Backblaze B2, which sends no CORS headers, so the page
// downloads and copies them through this Worker. Only AIVAX's bucket and storage path are proxied, so other
// buckets can't serve content (such as scripted SVG) from this origin.
const GENERATED_IMAGE_HOST = "aivax-objects.s3.us-west-002.backblazeb2.com";
const GENERATED_IMAGE_TYPE = /^image\/(png|jpeg|webp|gif)$/;
const GENERATED_IMAGE_PATH = "/PublicObjects/ImageGeneration/";

// File types the Fetch API reads, keyed by extension for uploads that arrive without a MIME type.
const MEDIA_TYPES = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  tif: "image/tiff",
  tiff: "image/tiff",
  bmp: "image/bmp",
};

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });

const fail = (message, status) => json({ error: message }, status);

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    try {
      if (url.pathname === "/api/config" && request.method === "GET") return await config(request, url);
      if (url.pathname === "/api/auth/start" && request.method === "POST") return await startSignIn(request, url);
      if (url.pathname === "/api/auth/callback" && request.method === "GET") return finishSignIn(request, url);
      if (url.pathname === "/api/auth/logout" && request.method === "POST") return signOut(url);
      if (url.pathname === "/api/convert" && request.method === "POST") return await convert(request, url);
      if (url.pathname === "/api/segment" && request.method === "POST") return await segment(request, url);
      if (request.method === "POST" && url.pathname.startsWith("/api/practice-exam/")) {
        const action = url.pathname.slice("/api/practice-exam/".length);
        if (["generate", "grade", "overview"].includes(action)) return await practiceExam(request, url, action);
      }
      if (url.pathname === "/api/images/generate" && request.method === "POST") return await generateImages(request, url);
      if (url.pathname === "/api/images/file" && request.method === "GET") return await imageFile(request, url);
    } catch (error) {
      console.error(error);
      return fail("Unexpected error. Please try again.", 500);
    }

    return url.pathname.startsWith("/api/")
      ? fail("Not found.", 404)
      : env.ASSETS.fetch(request);
  },
};

function readCookie(request, name) {
  const pair = (request.headers.get("cookie") ?? "").split(/;\s*/).find((item) => item.startsWith(`${name}=`));
  return pair ? pair.slice(name.length + 1) : null;
}

function cookie(url, name, value, path, maxAge) {
  const secure = url.protocol === "https:" ? "; Secure" : "";
  return `${name}=${value}; Path=${path}; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure}`;
}

const clearSession = (url) => ({ "set-cookie": cookie(url, SESSION_COOKIE, "", "/api", 0) });

async function config(request, url) {
  const token = readCookie(request, SESSION_COOKIE);
  if (!token) return json({ maxFileBytes: MAX_FILE_BYTES, account: null });

  const response = await fetch(AIVAX_ACCOUNT_API, { headers: { authorization: `Bearer ${token}` } });

  if (response.status === 401) return json({ maxFileBytes: MAX_FILE_BYTES, account: null }, 200, clearSession(url));
  if (!response.ok) return fail("Could not reach your AIVAX account. Reload the page.", 502);

  const { data } = await response.json();

  return json({
    maxFileBytes: MAX_FILE_BYTES,
    account: { name: data.name, email: data.email, plan: response.headers.get("x-authenticated-account-plan") },
  });
}

/** Returns the OAuth request for the browser to send, bound to a single-use state kept in a cookie. */
async function startSignIn(request, url) {
  const body = await request.json().catch(() => null);
  const next = typeof body?.next === "string" && body.next.length <= 512 ? body.next : "/";
  const state = crypto.randomUUID();

  // Relative on purpose: `wrangler dev` reports the custom-domain route as the request origin, so the page
  // resolves it against its own address.
  return json(
    { ...OAUTH_REQUEST, returnUrl: `/api/auth/callback?state=${state}` },
    200,
    { "set-cookie": cookie(url, STATE_COOKIE, `${state}|${encodeURIComponent(next)}`, "/api/auth", 3600) },
  );
}

/** AIVAX redirects here with `access_token` and `expires_in`, or with `error=access_denied`. */
function finishSignIn(request, url) {
  const [state, next = "%2F"] = (readCookie(request, STATE_COOKIE) ?? "").split("|");

  let target = new URL(decodeURIComponent(next), url.origin);
  if (target.origin !== url.origin) target = new URL("/", url.origin);

  const headers = new Headers({ location: target.href, "cache-control": "no-store", "referrer-policy": "no-referrer" });
  headers.append("set-cookie", cookie(url, STATE_COOKIE, "", "/api/auth", 0));

  const token = url.searchParams.get("access_token");
  const expiresIn = Math.floor(Number(url.searchParams.get("expires_in")));

  if (state && state === url.searchParams.get("state") && /^sk-aiv-apk[\w-]{1,64}$/.test(token ?? "") && expiresIn > 0) {
    headers.append("set-cookie", cookie(url, SESSION_COOKIE, token, "/api", expiresIn));
  }

  return new Response(null, { status: 302, headers });
}

function signOut(url) {
  return json({ signedOut: true }, 200, clearSession(url));
}

async function callAivax(token, path, body) {
  const startedAt = Date.now();
  const response = await fetch(`${AIVAX_API}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body,
  });

  const payload = await response.json().catch(() => ({}));
  const requestId = response.headers.get("x-request-id");

  // AIVAX reports failures as `{ error, details }`; successful envelopes carry `{ message, data }`.
  const message = payload.error ?? payload.message;

  if (!response.ok) console.error(`AIVAX ${path} failed`, { status: response.status, requestId, message });

  return {
    ok: response.ok,
    status: response.status,
    elapsedMs: Date.now() - startedAt,
    requestId,
    data: payload.data,
    message,
  };
}

/**
 * Failures caused by the visitor's account (no balance, missing permission, rate limit) keep their status
 * so the page can explain them. An expired or revoked token also ends the session.
 */
function upstreamError(call, url, fallback) {
  if (call.status === 401) return json({ error: "Your AIVAX sign-in expired. Sign in again." }, 401, clearSession(url));
  return fail(call.message ?? fallback, [402, 403, 429].includes(call.status) ? call.status : 502);
}

async function convert(request, url) {
  const token = readCookie(request, SESSION_COOKIE);
  if (!token) return fail("Sign in with AIVAX to use this toy.", 401);

  const form = await request.formData().catch(() => null);
  const file = form?.get("file");
  const link = form?.get("url");

  let source;
  let mediaType;

  if (typeof link === "string" && link.trim()) {
    try {
      source = new URL(link.trim());
    } catch {
      return fail("That link doesn't look right. Use a full address like https://example.com/page.", 400);
    }

    if (source.protocol !== "http:" && source.protocol !== "https:") return fail("Only http:// and https:// links are accepted.", 400);
    if (source.href.length > MAX_URL_CHARS) return fail(`The link exceeds ${MAX_URL_CHARS} characters.`, 413);
  } else if (file instanceof File) {
    mediaType = Object.values(MEDIA_TYPES).includes(file.type)
      ? file.type
      : MEDIA_TYPES[file.name.split(".").pop().toLowerCase()];

    if (!mediaType) return fail("Only PDFs and PNG, JPEG, WebP, TIFF or BMP images are accepted.", 400);
    if (file.size === 0) return fail("The file is empty.", 400);
    if (file.size > MAX_FILE_BYTES) return fail(`The file exceeds ${MAX_FILE_BYTES / 1024 / 1024} MB.`, 413);
  } else {
    return fail("Attach a PDF or image in the `file` field, or send a link in the `url` field.", 400);
  }

  const body = source
    ? JSON.stringify({ contents: [source.href], returnErrors: true })
    : fileFetchBody(file, mediaType);

  const call = await callAivax(token, "/web/fetch", body);

  const item = call.data?.results?.[0];

  if (!call.ok || !item) return upstreamError(call, url, "AIVAX could not process this content.");
  if (item.error) return fail(item.error, 422);

  return json({
    markdown: item.extractedText,
    processingUnits: item.processingUnits,
    elapsedMs: call.elapsedMs,
    requestId: call.requestId,
  });
}

async function segment(request, url) {
  const token = readCookie(request, SESSION_COOKIE);
  if (!token) return fail("Sign in with AIVAX to use this toy.", 401);

  const body = await request.json().catch(() => null);
  const markdown = typeof body?.markdown === "string" ? body.markdown.trim() : "";

  if (!markdown) {
    return fail("Send the Markdown to segment in the `markdown` field.", 400);
  }
  if (markdown.length > MAX_MARKDOWN_CHARS) return fail(`The text exceeds ${MAX_MARKDOWN_CHARS.toLocaleString("en-US")} characters.`, 413);

  const call = await callAivax(token, "/generations/segment", JSON.stringify({
    documents: [markdown],
    sanitize: body.sanitize !== false,
  }));

  const result = call.data?.result?.[0];

  if (!call.ok || !result) return upstreamError(call, url, "AIVAX could not segment this text.");
  if (result.error) return fail(result.error, 422);

  return json({
    segments: result.segments,
    processingUnits: call.data.usage?.processing_units ?? 0,
    cost: call.data.usage?.cost ?? 0,
    elapsedMs: call.elapsedMs,
    requestId: call.requestId,
  });
}

async function practiceExam(request, url, action) {
  const token = readCookie(request, SESSION_COOKIE);
  if (!token) return fail("Sign in with AIVAX to use this toy.", 401);
  const hasPdf = request.headers.get("content-type") === "application/pdf";
  if (hasPdf && action !== "generate") return fail("PDFs are only accepted when generating questions.", 415);

  let settings;
  if (hasPdf) {
    try {
      settings = JSON.parse(decodeURIComponent(request.headers.get("x-exam-settings") ?? ""));
    } catch {
      return fail("The exam settings are invalid.", 400);
    }
  } else {
    settings = await request.json().catch(() => null);
  }

  const tasks = {
    generate: { build: () => examTask(settings, Number(hasPdf)), normalize: (value, task) => normalizeExam(value, task.types), key: "exam" },
    grade: { build: () => gradingTask(settings), normalize: (value, task) => normalizeGrades(value, task.count), key: "grades" },
    overview: { build: () => overviewTask(settings), normalize: normalizeOverview, key: "overview" },
  };
  const { build, normalize, key } = tasks[action];
  const task = build();
  if (!task) return fail("The exam settings or answers are invalid.", 400);

  const body = hasPdf ? await pdfExamBody(request, task.body) : JSON.stringify(task.body);
  if (body instanceof Response) return body;

  const startedAt = Date.now();
  const response = await fetch(AIVAX_CHAT, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body,
  });
  if (response.status === 403) return fail("Sign out and sign in again to grant AIVAX Toys access to text generation.", 403);
  if (!response.ok) {
    console.error("AIVAX practice exam chat failed", { status: response.status, requestId: response.headers.get("x-request-id"), hasPdf });
    if (response.status === 524) return fail("The model took too long. Try again with fewer questions or a shorter PDF.", 504);
    if (hasPdf && [400, 413, 422].includes(response.status)) {
      return fail("AIVAX could not use this PDF. Check that it opens without a password, or try fewer pages.", 422);
    }
    return upstreamError(response, url, "AIVAX could not complete the exam request. Try again.");
  }

  const payload = await response.json().catch(() => null);
  let result;
  try {
    result = JSON.parse(payload?.choices?.[0]?.message?.content);
  } catch {
    return fail("AIVAX did not return a complete result. Try again.", 502);
  }

  const value = normalize(result, task);
  if (!value) return fail("AIVAX returned an invalid result. Try again.", 502);

  return json({
    [key]: value,
    elapsedMs: Date.now() - startedAt,
    requestId: response.headers.get("x-request-id"),
    cost: typeof payload.usage?.cost === "number" ? payload.usage.cost : null,
  });
}

async function pdfExamBody(request, { messages, ...options }) {
  const size = Number(request.headers.get("content-length"));
  if (size > MAX_PDF_BYTES) return fail("Each PDF must be 30 MB or smaller.", 413);
  if (size === 0 && !request.headers.has("content-length")) return fail("Send the PDF with its Content-Length.", 411);
  if (!Number.isSafeInteger(size) || size < 5 || !request.body) return fail("The PDF is empty or invalid.", 400);

  // Peek at the signature without materializing the upload in the Worker's memory.
  const [probe, stream] = request.body.tee();
  const reader = probe.getReader();
  const signature = new Uint8Array(5);
  let offset = 0;
  while (offset < signature.length) {
    const { value, done } = await reader.read();
    if (done) break;
    const part = value.subarray(0, signature.length - offset);
    signature.set(part, offset);
    offset += part.length;
  }
  void reader.cancel().catch(() => {});
  if (new TextDecoder().decode(signature) !== "%PDF-") {
    void stream.cancel().catch(() => {});
    return fail("That file is not a readable PDF.", 400);
  }

  const text = JSON.stringify({ type: "text", text: messages[0].content });
  const prefix = `${JSON.stringify(options).slice(0, -1)},"messages":[{"role":"user","content":[${text},` +
    `{"type":"file","file":{"filename":"study-material.pdf","file_data":"data:application/pdf;base64,`;
  return base64Body({ size, stream: () => stream }, prefix, `"}}]}]}`);
}

async function generateImages(request, url) {
  const token = readCookie(request, SESSION_COOKIE);
  if (!token) return fail("Sign in with AIVAX to use this toy.", 401);

  const body = await request.json().catch(() => null);
  const prompt = typeof body?.prompt === "string" ? body.prompt.trim() : "";
  const model = body?.model;
  const count = body?.count ?? 1;
  const size = body?.size;
  const references = body?.references ?? [];
  const sides = typeof size === "string" ? size.match(/^(\d{2,4})x(\d{2,4})$/)?.slice(1).map(Number) : null;

  if (!prompt) return fail("Write a prompt in the `prompt` field.", 400);
  if (prompt.length > MAX_PROMPT_CHARS) return fail(`The prompt exceeds ${MAX_PROMPT_CHARS.toLocaleString("en-US")} characters.`, 413);
  if (typeof model !== "string" || !/^@[\w.-]{1,64}\/[\w.-]{1,96}$/.test(model)) return fail("Pick a model in the `model` field, like @black-forest-labs/flux-3-image-klein.", 400);
  if (!Number.isInteger(count) || count < 1 || count > 4) return fail("`count` must be a whole number from 1 to 4.", 400);
  if (size != null && !sides?.every((side) => side >= 64 && side <= 4096)) return fail("`size` must look like 1024x1024, with each side from 64 to 4096 pixels.", 400);
  if (!Array.isArray(references) || references.length > MAX_REFERENCES) return fail(`Send up to ${MAX_REFERENCES} reference images in \`references\`.`, 400);

  for (const reference of references) {
    if (typeof reference !== "string") return fail("Each reference must be a link or an image data URI.", 400);

    if (reference.startsWith("data:")) {
      if (reference.length > MAX_DATA_REFERENCE_CHARS) return fail("A reference image is too large. Use one under 4 MB.", 413);
      if (!DATA_REFERENCE.test(reference)) return fail("Reference images must be PNG, JPEG, WebP or GIF.", 400);
      continue;
    }

    let link;
    try {
      link = new URL(reference);
    } catch {
      return fail("A reference link doesn't look right. Use a full address like https://example.com/picture.jpg.", 400);
    }

    if (link.protocol !== "http:" && link.protocol !== "https:") return fail("Reference links must start with http:// or https://.", 400);
    if (link.href.length > MAX_URL_CHARS) return fail(`A reference link exceeds ${MAX_URL_CHARS} characters.`, 413);
  }

  const call = await callAivax(token, "/generations/images", JSON.stringify({
    input: prompt,
    model,
    count,
    ...(size != null && { size }),
    ...(references.length && { referenceImages: references }),
  }));

  const group = call.data?.[0];

  // AIVAX answers 400 for requests it can't run, such as references on a model that doesn't take them.
  if (call.status === 400) return fail(call.message ?? "AIVAX rejected this request.", 422);
  if (!call.ok || !group) return upstreamError(call, url, "AIVAX could not generate images.");

  return json({
    outputs: group.outputs,
    cost: group.cost,
    elapsedMs: call.elapsedMs,
    requestId: call.requestId,
  });
}

async function imageFile(request, url) {
  if (!readCookie(request, SESSION_COOKIE)) return fail("Sign in with AIVAX to use this toy.", 401);

  let source;
  try {
    source = new URL(url.searchParams.get("url") ?? "");
  } catch {
    return fail("Send the image link in the `url` parameter.", 400);
  }

  if (source.protocol !== "https:" || source.hostname !== GENERATED_IMAGE_HOST || !source.pathname.startsWith(GENERATED_IMAGE_PATH)) {
    return fail("Only images generated by AIVAX can be downloaded here.", 400);
  }

  const response = await fetch(source.href, { redirect: "manual" });
  const type = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() ?? "";

  if (response.status === 404) return fail("This image is no longer available.", 404);
  if (response.status !== 200 || !GENERATED_IMAGE_TYPE.test(type)) return fail("Could not load this image. Try again.", 502);

  return new Response(response.body, {
    headers: {
      "content-type": type,
      "content-disposition": "attachment",
      "cache-control": "private, max-age=3600",
      "x-content-type-options": "nosniff",
    },
  });
}

function fileFetchBody(file, mediaType) {
  return base64Body(file, `{"contents":["data:${mediaType};base64,`, `"],"returnErrors":true}`);
}

// Keep the encoded JSON off the Worker's heap: holding it as a string can exceed the memory limit.
function base64Body(file, start, end) {
  const encoder = new TextEncoder();
  const prefix = encoder.encode(start);
  const suffix = encoder.encode(end);
  const { readable, writable } = new FixedLengthStream(prefix.length + Math.ceil(file.size / 3) * 4 + suffix.length);
  const writer = writable.getWriter();

  (async () => {
    await writer.write(prefix);

    // Base64 maps 3 bytes to 4 characters, so only whole 3-byte groups are encoded per chunk.
    let carry = new Uint8Array(0);

    for await (const chunk of file.stream()) {
      const bytes = new Uint8Array(carry.length + chunk.length);
      bytes.set(carry);
      bytes.set(chunk, carry.length);

      const whole = bytes.length - (bytes.length % 3);
      carry = bytes.slice(whole);
      await writer.write(encoder.encode(bytesToBase64(bytes.subarray(0, whole))));
    }

    await writer.write(encoder.encode(bytesToBase64(carry)));
    await writer.write(suffix);
    await writer.close();
  })().catch((error) => writer.abort(error).catch(() => {}));

  return readable;
}

// btoa() on a large binary string blows the call stack when spread; encode in chunks instead.
function bytesToBase64(bytes) {
  const chunks = [];
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    chunks.push(String.fromCharCode.apply(null, bytes.subarray(offset, offset + 0x8000)));
  }
  return btoa(chunks.join(""));
}
