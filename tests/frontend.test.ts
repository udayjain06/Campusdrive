import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { MAX_UPLOAD_BYTES } from "../lib/config";

const source = readFileSync("frontend/app.js", "utf8");
class Element {
  value = "";
  textContent = "";
  innerHTML = "";
  style = {};
  files: File[] = [];
  handlers: Record<string, (event: { preventDefault: () => void }) => unknown> = {};
  attributes: Record<string, string> = {};
  classes = new Set(["hidden"]);
  classList = {
    add: (name: string) => this.classes.add(name),
    remove: (name: string) => this.classes.delete(name),
    toggle: (name: string, force: boolean) => force ? this.classes.add(name) : this.classes.delete(name),
  };
  addEventListener(name: string, fn: Element["handlers"][string]) { this.handlers[name] = fn; }
  getAttribute(name: string) { return this.attributes[name] ?? null; }
  setAttribute(name: string, value: string) { this.attributes[name] = value; }
  removeAttribute(name: string) { delete this.attributes[name]; }
  appendChild() {}
  remove() {}
}

function browser(storage: Map<string, string>, server: { tenant: boolean; fail: boolean; refresh: boolean; quotaError?: boolean;
  files?: Array<{ id: string; name: string; mime_type: string }> }) {
  const calls: Array<{ url: string; method?: string; size?: number }> = [];
  const elements = new Map<string, Element>();
  const element = (id: string) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id)!;
  };
  const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const tabs = ["files", "activity", "members"].map((name) => {
    const tab = element(`tab-${name}`);
    tab.setAttribute("data-dash-tab", name);
    return tab;
  });
  const session = (access = "access") => ({
    access_token: access, refresh_token: "refresh", expires_at: Math.floor(Date.now() / 1000) + 3600,
  });
  const fetchMock = async (url: string, options: RequestInit = {}) => {
    calls.push({ url, method: options.method, size: options.body instanceof Blob ? options.body.size : undefined });
    if (url === "/api/auth/config") return response({ configured: true, supabaseUrl: "https://example.test", supabaseAnonKey: "public",
      parameters: { maxUploadBytes: MAX_UPLOAD_BYTES } });
    if (url.includes("grant_type=refresh_token")) return server.refresh ? response(session("refreshed")) : response({ msg: "expired" }, 401);
    if (url.includes("grant_type=password") || url.endsWith("/signup")) return response(session());
    if (url.includes("/logout")) return response({});
    if ((url === "/api/files" && options.method === "POST") || url === "/api/uploads/prepare") return response({ uploadId: "upload-id",
      signedUrl: "https://example.test/storage/v1/object/upload/sign/test?token=test", mimeType: "application/pdf" });
    if (url.startsWith("https://example.test/storage/")) {
      assert.equal(options.method, "PUT");
      assert.equal(new Headers(options.headers).get("Content-Type"), "application/pdf");
      return response({});
    }
    if (url === "/api/uploads/complete") return server.quotaError
      ? response({ error: "Workspace storage quota exceeded.", details: { used_bytes: 14000000,
          requested_bytes: 1000001, remaining_bytes: 1000000, quota_bytes: 15000000 } }, 413)
      : response({ file: { name: "notes.pdf", version_number: 1, size_bytes: 8 } });
    if (url === "/api/me") {
      if (server.fail) return response({ error: "Membership unavailable" }, 503);
      if (new Headers(options.headers).get("Authorization") === "Bearer expired") return response({}, 401);
      return response({ user: { email: "user@example.test" }, tenant: server.tenant ? { id: "tenant", name: "Club" } : null,
        role: server.tenant ? "owner" : null, usage: null });
    }
    if (url === "/api/auth/signup-tenant" || url === "/api/auth/join-tenant") {
      server.tenant = true;
      return response({});
    }
    if (url === "/api/files") return response({ files: server.files || [], usage: null });
    if (url.endsWith("/activity")) return response({ activity: [] });
    if (url.endsWith("/members")) return response({ members: [] });
    throw new Error(`Unexpected request: ${url}`);
  };
  vm.runInNewContext(source, {
    document: { getElementById: element, querySelectorAll: (selector: string) => selector === "[data-dash-tab]" ? tabs : [],
      createElement: () => new Element() },
    window: { addEventListener() {} },
    localStorage: { getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, val: string) => storage.set(key, val), removeItem: (key: string) => storage.delete(key) },
    fetch: fetchMock, Headers, Response, URL, AbortController, Date, console,
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms).unref(), clearTimeout,
  });
  const submit = async (id: string) => { await element(id).handlers.submit({ preventDefault() {} }); };
  const click = async (id: string) => { await element(id).handlers.click({ preventDefault() {} }); };
  const visible = (id: string) => !element(id).classes.has("hidden");
  return { element, submit, click, visible, calls };
}
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise<void>(resolve => setImmediate(resolve)); };

test("workspace navigation and filename search preserve the file library", async () => {
  const page = browser(new Map([["campusdrive_session", JSON.stringify({ access_token: "access" })]]), {
    tenant: true, fail: false, refresh: true,
    files: [
      { id: "one", name: "Robotics notes.pdf", mime_type: "application/pdf" },
      { id: "two", name: "Budget <draft>.pdf", mime_type: "application/pdf" },
    ],
  });
  await settle();
  assert.equal(page.element("file-count").textContent, "2 files");
  page.element("file-search").value = "budget";
  await page.element("file-search").handlers.input({ preventDefault() {} });
  assert.equal(page.element("file-count").textContent, "1 of 2");
  assert.match(page.element("files-tbody").innerHTML, /Budget &lt;draft&gt;/);
  assert.doesNotMatch(page.element("files-tbody").innerHTML, /Robotics notes/);
  assert.match(page.element("files-tbody").innerHTML, /data-action="download"/);
  await page.click("tab-activity");
  assert.equal(page.visible("panel-activity"), true);
  assert.equal(page.visible("upload-card"), false);
  assert.equal(page.element("dashboard-breadcrumb").textContent, "Activity log");
  await page.click("tab-members");
  assert.equal(page.visible("panel-members"), true);
  await page.click("tab-files");
  assert.equal(page.visible("panel-files"), true);
  assert.equal(page.visible("upload-card"), true);
});

test("signup, onboarding, refresh, logout and existing login", async () => {
  const storage = new Map<string, string>();
  const server = { tenant: false, fail: false, refresh: true };
  const first = browser(storage, server);
  await settle();
  assert.equal(first.visible("view-auth"), true);
  await first.submit("form-signup");
  assert.equal(first.visible("view-onboarding"), true);
  first.element("create-tenant-name").value = "Club";
  await first.submit("form-create-tenant");
  assert.equal(first.visible("view-dashboard"), true);
  const refreshed = browser(storage, server);
  await settle();
  assert.equal(refreshed.visible("view-dashboard"), true);
  await refreshed.click("btn-logout");
  assert.equal(refreshed.visible("view-auth"), true);
  assert.equal(storage.size, 0);
  await refreshed.submit("form-signin");
  assert.equal(refreshed.visible("view-dashboard"), true);
});

test("signed PDF upload completes and refreshes the dashboard", async () => {
  const storage = new Map([["campusdrive_session", JSON.stringify({ access_token: "access", refresh_token: "refresh" })]]);
  const page = browser(storage, { tenant: true, fail: false, refresh: true });
  await settle();
  page.element("file-input").files = [new File(["%PDF-1.7"], "notes.pdf", { type: "application/pdf" })];
  page.element("file-input").handlers.change({ preventDefault() {} });
  await page.submit("form-upload");
  assert.match(page.element("upload-status").textContent, /Uploaded "notes.pdf"/);
  assert.equal(page.visible("view-dashboard"), true);
});

test("PDF sizes use direct storage and reject files above 15 MB before any upload", async () => {
  for (const size of [260 * 1024, 5 * 1024 * 1024, MAX_UPLOAD_BYTES, MAX_UPLOAD_BYTES + 1]) {
    const storage = new Map([["campusdrive_session", JSON.stringify({ access_token: "access", refresh_token: "refresh" })]]);
    const page = browser(storage, { tenant: true, fail: false, refresh: true });
    await settle();
    const bytes = new Uint8Array(size);
    bytes.set(new TextEncoder().encode("%PDF-1.7"));
    page.element("file-input").files = [new File([bytes], "notes.pdf", { type: "application/pdf" })];
    page.element("file-input").handlers.change({ preventDefault() {} });
    await page.submit("form-upload");
    const prepare = page.calls.filter(c => c.url === "/api/files" && c.method === "POST");
    const storagePut = page.calls.filter(c => c.url.startsWith("https://example.test/storage/"));
    const complete = page.calls.filter(c => c.url === "/api/uploads/complete");
    assert.equal(prepare.length, size > MAX_UPLOAD_BYTES ? 0 : 1);
    assert.equal(storagePut.length, size > MAX_UPLOAD_BYTES ? 0 : 1);
    assert.equal(complete.length, size > MAX_UPLOAD_BYTES ? 0 : 1);
    if (size <= MAX_UPLOAD_BYTES) assert.equal(storagePut[0].size, size);
    else assert.match(page.element("upload-error").textContent, /15 MB/);
  }
});

test("quota rejection displays all exact byte counts", async () => {
  const page = browser(new Map([["campusdrive_session", JSON.stringify({ access_token: "access", refresh_token: "refresh" })]]),
    { tenant: true, fail: false, refresh: true, quotaError: true });
  await settle();
  page.element("file-input").files = [new File(["%PDF-1.7"], "notes.pdf", { type: "application/pdf" })];
  page.element("file-input").handlers.change({ preventDefault() {} });
  await page.submit("form-upload");
  assert.equal(page.element("upload-error").textContent,
    "Workspace quota exceeded. Used 14,000,000 bytes. Requested 1,000,001 bytes. Remaining 1,000,000 bytes. Maximum 15,000,000 bytes.");
});

test("expired sessions refresh or return to sign in, and membership errors can retry", async () => {
  const storage = new Map([["campusdrive_session", JSON.stringify({ access_token: "expired", refresh_token: "refresh" })]]);
  const server = { tenant: true, fail: false, refresh: true };
  const first = browser(storage, server);
  await settle();
  assert.equal(first.visible("view-dashboard"), true);
  assert.match(storage.get("campusdrive_session")!, /refreshed/);
  server.fail = true;
  const failed = browser(storage, server);
  await settle();
  assert.equal(failed.visible("view-error"), true);
  server.fail = false;
  await failed.click("btn-retry-load");
  await settle();
  assert.equal(failed.visible("view-dashboard"), true);
  storage.set("campusdrive_session", JSON.stringify({ access_token: "expired", refresh_token: "refresh" }));
  server.refresh = false;
  const expired = browser(storage, server);
  await settle();
  assert.equal(expired.visible("view-auth"), true);
  assert.equal(storage.size, 0);
});
