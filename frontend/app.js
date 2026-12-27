/* CampusDrive Frontend — Plain HTML/CSS/JS (Zero external dependencies) */
(() => {
  const SESSION_KEY = "campusdrive_session";

  const state = {
    config: null,
    session: null,
    user: null,
    tenant: null,
    role: null,
    usage: null,
    files: [],
    selectedFile: null,
    shareTimer: null,
    previewObjectUrl: null,
    refreshPromise: null,
    uploading: false,
  };

  // --- DOM Helpers ---
  const $ = (id) => document.getElementById(id);

  function showOnly(viewId) {
    [
      "view-loading",
      "view-error",
      "view-unconfigured",
      "view-auth",
      "view-onboarding",
      "view-dashboard",
    ].forEach((id) => {
      $(id).classList.toggle("hidden", id !== viewId);
    });
  }

  function showToast(message, type = "info") {
    const el = document.createElement("div");
    el.className = `toast ${type}`;
    el.textContent = message;
    $("toast-container").appendChild(el);
    setTimeout(() => el.remove(), 4200);
  }

  function setBoxMessage(id, msg) {
    const el = $(id);
    if (!msg) {
      el.classList.add("hidden");
      el.textContent = "";
    } else {
      el.classList.remove("hidden");
      el.textContent = msg;
    }
  }

  function formatBytes(bytes) {
    const n = Number(bytes || 0);
    if (n < 1000) return `${n} B`;
    if (n < 1000000) return `${(n / 1000).toFixed(2)} KB`;
    return `${(n / 1000000).toFixed(2)} MB`;
  }

  function formatQuotaError(details) {
    if (!details || !["used_bytes", "requested_bytes", "remaining_bytes", "quota_bytes"]
      .every((key) => Number.isSafeInteger(details[key]) && details[key] >= 0)) return null;
    const exact = (n) => `${n.toLocaleString("en-US")} bytes`;
    return `Workspace quota exceeded. Used ${exact(details.used_bytes)}. Requested ${exact(details.requested_bytes)}. ` +
      `Remaining ${exact(details.remaining_bytes)}. Maximum ${exact(details.quota_bytes)}.`;
  }

  function formatDate(iso) {
    if (!iso) return "—";
    try {
      return new Date(iso).toLocaleString();
    } catch {
      return iso;
    }
  }

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // --- Session Persistence ---
  function loadSession() {
    try {
      const raw = localStorage.getItem(SESSION_KEY);
      if (!raw) return null;
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  function saveSession(session) {
    state.session = session;
    if (session) {
      localStorage.setItem(SESSION_KEY, JSON.stringify(session));
    } else {
      localStorage.removeItem(SESSION_KEY);
    }
  }

  function showLoadError(message) {
    $("load-error-message").textContent = message || "Please retry in a moment.";
    $("btn-error-signout").classList.toggle("hidden", !state.session);
    showOnly("view-error");
  }

  async function timedFetch(url, options = {}, timeout = 30000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      return await fetch(url, { ...options, signal: controller.signal });
    } catch {
      throw new Error("Connection failed or timed out. Please retry.");
    } finally {
      clearTimeout(timer);
    }
  }

  // --- Supabase Auth REST helpers (uses public anon key only) ---
  async function supabaseAuthRequest(path, payload) {
    const url = `${state.config.supabaseUrl}${path}`;
    const res = await timedFetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: state.config.supabaseAnonKey,
      },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const error = new Error(
        data.error_description || data.msg || data.error || "Authentication failed."
      );
      error.status = res.status;
      throw error;
    }
    return data;
  }

  async function refreshSupabaseSession() {
    if (!state.session?.refresh_token) return false;
    if (state.refreshPromise) return state.refreshPromise;
    const refreshToken = state.session.refresh_token;
    state.refreshPromise = (async () => {
      try {
        const data = await supabaseAuthRequest("/auth/v1/token?grant_type=refresh_token",
          { refresh_token: refreshToken });
        if (data.access_token && state.session?.refresh_token === refreshToken) {
          saveSession(data);
          return true;
        }
      } catch (error) {
        if ([400, 401, 403].includes(error.status)) {
          if (state.session?.refresh_token === refreshToken) saveSession(null);
          return false;
        }
        throw error;
      }
      return false;
    })().finally(() => { state.refreshPromise = null; });
    return state.refreshPromise;
  }

  // --- Backend API Fetch Wrapper ---
  async function apiFetch(path, options = {}, retried = false) {
    const headers = new Headers(options.headers || {});
    if (state.session?.access_token) {
      headers.set("Authorization", `Bearer ${state.session.access_token}`);
    }
    const res = await timedFetch(path, { ...options, headers },
      path === "/api/uploads/complete" ? 65000 : 30000);
    if (res.status === 401 && !retried && state.session?.refresh_token) {
      const refreshed = await refreshSupabaseSession();
      if (refreshed) {
        return apiFetch(path, options, true);
      }
    }
    return res;
  }

  async function apiJson(path, options = {}) {
    const res = await apiFetch(path, options);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const platformLimit = res.status === 413 && res.headers.get("x-vercel-error") === "FUNCTION_PAYLOAD_TOO_LARGE";
      const err = new Error(platformLimit
        ? "Vercel rejected the request size. Reload CampusDrive and retry the direct upload."
        : data.error || `Request failed (${res.status})`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  // --- App Bootstrap ---
  async function init() {
    try {
      const res = await timedFetch("/api/auth/config");
      if (!res.ok) throw new Error("Configuration could not be loaded.");
      state.config = await res.json();
    } catch {
      showLoadError("CampusDrive configuration could not be loaded. Please retry.");
      return;
    }

    if (!state.config?.configured) {
      showOnly("view-unconfigured");
      return;
    }
    const maxBytes = state.config.parameters?.maxUploadBytes;
    if (Number.isSafeInteger(maxBytes) && maxBytes > 0) {
      $("upload-limit-label").textContent = `Maximum file size ${maxBytes / 1000000} MB`;
    }

    state.session = loadSession();
    if (!state.session?.access_token) {
      $("topbar-actions").classList.add("hidden");
      showOnly("view-auth");
      return;
    }

    try {
      if (state.session.expires_at && state.session.expires_at * 1000 < Date.now() + 30000) {
        await refreshSupabaseSession();
      }
      if (!state.session) { showOnly("view-auth"); return; }
      await loadMeAndRoute();
    } catch (error) { showLoadError(error.message); }
  }

  async function loadMeAndRoute() {
    try {
      const me = await apiJson("/api/me");
      state.user = me.user;
      state.tenant = me.tenant;
      state.role = me.role;
      state.usage = me.usage;

      $("topbar-actions").classList.remove("hidden");
      $("header-user-email").textContent = state.user?.email || "";

      if (!state.tenant) {
        $("header-tenant-name").textContent = "No Workspace";
        $("header-role-badge").classList.add("hidden");
        showOnly("view-onboarding");
        return;
      }

      $("header-tenant-name").textContent = state.tenant.name;
      $("sidebar-tenant-name").textContent = state.tenant.name;
      $("sidebar-avatar").textContent = String(state.tenant.name || "W").trim().charAt(0).toUpperCase() || "W";
      $("header-role-badge").textContent = state.role;
      $("header-role-badge").classList.remove("hidden");

      showOnly("view-dashboard");
      renderInviteCard();
      await refreshDashboard();
    } catch (err) {
      if (err.status === 401) {
        endLocalSession();
        return;
      }
      showLoadError(err.message);
    }
  }

  async function refreshDashboard() {
      const results = await Promise.allSettled([
        apiJson("/api/files"),
        apiJson(`/api/tenants/${state.tenant.id}/activity`),
        apiJson(`/api/tenants/${state.tenant.id}/members`),
      ]);
      if (results[0].status === "fulfilled") {
        const filesRes = results[0].value;
        state.files = filesRes.files || [];
        state.usage = filesRes.usage || null;
        renderUsage(state.usage);
        renderFiles(state.files);
      }
      if (results[1].status === "fulfilled") renderActivity(results[1].value.activity || []);
      if (results[2].status === "fulfilled") renderMembers(results[2].value.members || []);
      const failure = results.find((result) => result.status === "rejected");
      if (failure) {
        if (failure.reason.status === 401) { endLocalSession(); return; }
        showToast(`${failure.reason.message} Use Refresh to try again.`, "error");
      }
  }

  function endLocalSession() {
    saveSession(null);
    state.user = null;
    state.tenant = null;
    state.role = null;
    state.usage = null;
    state.files = [];
    state.selectedFile = null;
    $("topbar-actions").classList.add("hidden");
    $("file-search").value = "";
    setDashboardTab("files");
    showOnly("view-auth");
  }

  async function signOut() {
    const token = state.session?.access_token;
    endLocalSession();
    if (token && state.config) {
      try {
        await timedFetch(`${state.config.supabaseUrl}/auth/v1/logout?scope=local`, {
          method: "POST", headers: { apikey: state.config.supabaseAnonKey, Authorization: `Bearer ${token}` },
          keepalive: true,
        });
      } catch { /* Local sign-out still succeeds when the network is unavailable. */ }
    }
  }

  // --- Rendering ---
  function renderInviteCard() {
    const card = $("invite-card");
    if (state.role === "owner" && state.tenant?.invite_code) {
      card.classList.remove("hidden");
      $("invite-tenant-name").textContent = state.tenant.name;
      $("invite-code-display").textContent = state.tenant.invite_code;
    } else {
      card.classList.add("hidden");
    }
  }

  function renderUsage(usage) {
    if (!usage) return;
    const pct = Math.min(100, Math.max(0, Number(usage.percent_used || 0)));
    $("quota-percent-badge").textContent = `${pct}%`;
    $("sidebar-percent").textContent = `${pct}%`;
    $("sidebar-storage-fill").style.width = `${pct}%`;
    $("sidebar-storage-text").textContent = `${formatBytes(usage.used_bytes)} of ${formatBytes(usage.quota_bytes)} used`;
    const fill = $("quota-bar-fill");
    fill.style.width = `${pct}%`;
    fill.classList.toggle("warn", pct >= 70 && pct < 90);
    fill.classList.toggle("danger", pct >= 90);

    $("quota-used").textContent = formatBytes(usage.used_bytes);
    $("quota-remaining").textContent = formatBytes(usage.remaining_bytes);
    $("quota-limit").textContent = formatBytes(usage.quota_bytes);
    $("meta-files").textContent = `${usage.file_count} file${usage.file_count === 1 ? "" : "s"}`;
    $("meta-versions").textContent = `${usage.version_count} stored version${usage.version_count === 1 ? "" : "s"}`;
    $("meta-dedup").textContent = `${formatBytes(usage.saved_bytes)} saved via dedup`;

    renderUsageChart(usage.history || [], usage.quota_bytes);
  }

  function renderUsageChart(history, quotaBytes) {
    const container = $("usage-chart-container");
    if (!history.length) {
      container.innerHTML = `<span class="muted small">Upload a file to see usage history.</span>`;
      return;
    }

    const w = 460;
    const h = 120;
    const padX = 16;
    const padY = 14;
    const plotW = w - padX * 2;
    const plotH = h - padY * 2;
    const maxVal = Math.max(quotaBytes * 0.1, ...history.map((p) => p.used_bytes));

    const pts = history.length === 1 ? [history[0], history[0]] : history;
    const coords = pts.map((pt, i) => {
      const x = padX + (i / (pts.length - 1)) * plotW;
      const y = padY + plotH - (pt.used_bytes / maxVal) * plotH;
      return { x, y, used: pt.used_bytes, at: pt.recorded_at };
    });

    const linePath = coords
      .map((c, i) => `${i === 0 ? "M" : "L"}${c.x.toFixed(1)},${c.y.toFixed(1)}`)
      .join(" ");
    const areaPath =
      `${linePath} L${coords[coords.length - 1].x.toFixed(1)},${(padY + plotH).toFixed(1)} ` +
      `L${coords[0].x.toFixed(1)},${(padY + plotH).toFixed(1)} Z`;

    const circles = coords
      .slice(-12)
      .map(
        (c) =>
          `<circle cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="3.2" fill="#1d4ed8">
            <title>${formatBytes(c.used)} (${formatDate(c.at)})</title>
          </circle>`
      )
      .join("");

    container.innerHTML = `
      <svg viewBox="0 0 ${w} ${h}" role="img" aria-label="Tenant storage usage chart">
        <defs>
          <linearGradient id="cdGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#176c62" stop-opacity="0.28"/>
            <stop offset="100%" stop-color="#176c62" stop-opacity="0.02"/>
          </linearGradient>
        </defs>
        <line x1="${padX}" y1="${padY + plotH}" x2="${w - padX}" y2="${padY + plotH}" stroke="#cbd5e1" stroke-width="1"/>
        <path d="${areaPath}" fill="url(#cdGrad)" />
        <path d="${linePath}" fill="none" stroke="#176c62" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>
        ${circles}
      </svg>
    `;
  }

  function canPreview(mime) {
    return (
      mime === "application/pdf" ||
      mime === "image/png" ||
      mime === "image/jpeg"
    );
  }

  function renderFiles(files) {
    const tbody = $("files-tbody");
    const query = $("file-search").value.trim().toLowerCase();
    const filtered = files.filter((f) => String(f.name).toLowerCase().includes(query));
    $("file-count").textContent = query
      ? `${filtered.length} of ${files.length}`
      : `${files.length} file${files.length === 1 ? "" : "s"}`;
    if (files.length && !filtered.length) {
      tbody.innerHTML = `<tr><td colspan="6" class="empty-cell">No files match your search.</td></tr>`;
      return;
    }
    if (!files.length) {
      tbody.innerHTML = `<tr><td colspan="6" class="empty-cell">No files uploaded yet. Upload a PDF, PNG, JPG, or DOCX above.</td></tr>`;
      return;
    }

    tbody.innerHTML = filtered
      .map((f) => {
        const typeLabel = ({ "application/pdf": "PDF", "image/png": "PNG", "image/jpeg": "JPG",
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "DOCX" })[f.mime_type] || "FILE";
        const previewBtn = canPreview(f.mime_type)
          ? `<button class="btn btn-ghost btn-sm" data-action="preview" data-id="${escapeHtml(f.id)}" data-name="${escapeHtml(f.name)}" data-mime="${escapeHtml(f.mime_type)}">Preview</button>`
          : "";
        return `
          <tr>
            <td><div class="file-name-cell"><span class="file-icon" aria-hidden="true">${typeLabel}</span><strong>${escapeHtml(f.name)}</strong></div></td>
            <td><span class="badge">v${f.latest_version_number}</span> <span class="muted small">(${f.version_count} kept)</span></td>
            <td>${formatBytes(f.size_bytes)}</td>
            <td class="muted">${escapeHtml(f.uploaded_by_email)}</td>
            <td class="muted small">${escapeHtml(formatDate(f.updated_at))}</td>
            <td>
              <details class="file-actions">
                <summary aria-label="Actions for ${escapeHtml(f.name)}">Actions</summary>
                <div class="file-action-menu">
                ${previewBtn}
                <button class="btn btn-secondary btn-sm" data-action="download" data-id="${escapeHtml(f.id)}" data-name="${escapeHtml(f.name)}">Download</button>
                <button class="btn btn-ghost btn-sm" data-action="versions" data-id="${escapeHtml(f.id)}" data-name="${escapeHtml(f.name)}">Versions</button>
                <button class="btn btn-ghost btn-sm" data-action="share" data-id="${escapeHtml(f.id)}" data-name="${escapeHtml(f.name)}">Share</button>
                <button class="btn btn-danger btn-sm" data-action="delete" data-id="${escapeHtml(f.id)}" data-name="${escapeHtml(f.name)}">Delete</button>
                </div>
              </details>
            </td>
          </tr>
        `;
      })
      .join("");
  }

  function renderActivity(logs) {
    const tbody = $("activity-tbody");
    if (!logs.length) {
      tbody.innerHTML = `<tr><td colspan="5" class="empty-cell">No activity recorded yet.</td></tr>`;
      return;
    }

    const badgeClass = (action) => {
      if (action === "upload" || action === "tenant_created") return "badge-success";
      if (action === "delete" || action === "version_pruned") return "badge-danger";
      if (action === "share" || action === "restore") return "badge-warn";
      return "";
    };

    tbody.innerHTML = logs
      .map((l) => {
        const details = l.details && Object.keys(l.details).length
          ? escapeHtml(JSON.stringify(l.details))
          : "—";
        return `
          <tr>
            <td><span class="badge ${badgeClass(l.action)}">${escapeHtml(l.action)}</span></td>
            <td>${escapeHtml(l.file_name || "—")}</td>
            <td class="muted">${escapeHtml(l.user_email || "system")}</td>
            <td class="muted small"><code>${details}</code></td>
            <td class="muted small">${escapeHtml(formatDate(l.created_at))}</td>
          </tr>
        `;
      })
      .join("");
  }

  function renderMembers(members) {
    const tbody = $("members-tbody");
    if (!members.length) {
      tbody.innerHTML = `<tr><td colspan="4" class="empty-cell">No members found.</td></tr>`;
      return;
    }
    tbody.innerHTML = members
      .map(
        (m) => `
        <tr>
          <td><strong>${escapeHtml(m.full_name || "—")}</strong></td>
          <td>${escapeHtml(m.email)}</td>
          <td><span class="badge ${m.role === "owner" ? "badge-role" : ""}">${escapeHtml(m.role)}</span></td>
          <td class="muted small">${escapeHtml(formatDate(m.created_at))}</td>
        </tr>
      `
      )
      .join("");
  }

  // --- File Actions ---
  async function downloadFile(fileId, fileName, versionId = null) {
    try {
      const qs = versionId ? `?versionId=${encodeURIComponent(versionId)}` : "";
      const res = await apiFetch(`/api/files/${fileId}/download${qs}`);
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || "Download failed.");
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      await refreshDashboard();
    } catch (err) {
      showToast(err.message, "error");
    }
  }

  async function previewFile(fileId, fileName, mimeType) {
    try {
      const res = await apiFetch(`/api/files/${fileId}/download?preview=1`);
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || "Preview failed.");
      }
      const blob = await res.blob();
      if (state.previewObjectUrl) {
        URL.revokeObjectURL(state.previewObjectUrl);
      }
      state.previewObjectUrl = URL.createObjectURL(blob);
      $("modal-preview-title").textContent = `Preview — ${fileName}`;
      const body = $("preview-body");
      if (mimeType === "application/pdf") {
        body.innerHTML = `<iframe src="${state.previewObjectUrl}" title="${escapeHtml(fileName)}"></iframe>`;
      } else {
        body.innerHTML = `<img src="${state.previewObjectUrl}" alt="${escapeHtml(fileName)}" />`;
      }
      $("modal-preview").classList.remove("hidden");
    } catch (err) {
      showToast(err.message, "error");
    }
  }

  async function openVersions(fileId, fileName) {
    try {
      const data = await apiJson(`/api/files/${fileId}/versions`);
      $("modal-versions-title").textContent = `Versions — ${fileName}`;
      $("modal-versions-subtitle").textContent =
        `Only the latest ${data.versions_kept_limit} versions are retained. Restoring creates a new latest version without duplicating storage.`;

      const tbody = $("versions-tbody");
      tbody.innerHTML = (data.versions || [])
        .map((v) => {
          const isCurrent = v.id === data.current_version_id;
          return `
            <tr>
              <td>
                <strong>v${v.version_number}</strong>
                ${isCurrent ? `<span class="badge badge-success">current</span>` : ""}
              </td>
              <td>${formatBytes(v.size_bytes)}</td>
              <td class="muted">${escapeHtml(v.uploaded_by_email)}</td>
              <td class="muted small">${escapeHtml(formatDate(v.created_at))}</td>
              <td>
                <div class="actions-cell">
                  <button class="btn btn-ghost btn-sm" data-ver-dl="${escapeHtml(v.id)}" data-file-id="${escapeHtml(fileId)}" data-file-name="${escapeHtml(fileName)}">Download</button>
                  ${
                    isCurrent
                      ? ""
                      : `<button class="btn btn-secondary btn-sm" data-ver-restore="${escapeHtml(v.id)}" data-file-id="${escapeHtml(fileId)}" data-file-name="${escapeHtml(fileName)}">Restore</button>`
                  }
                </div>
              </td>
            </tr>
          `;
        })
        .join("");

      $("modal-versions").classList.remove("hidden");
    } catch (err) {
      showToast(err.message, "error");
    }
  }

  async function restoreVersion(fileId, versionId, fileName) {
    try {
      await apiJson(`/api/files/${fileId}/versions/${versionId}/restore`, {
        method: "POST",
      });
      showToast(`Restored version of "${fileName}".`, "success");
      $("modal-versions").classList.add("hidden");
      await refreshDashboard();
    } catch (err) {
      showToast(err.message, "error");
    }
  }

  async function createShareLink(fileId, fileName) {
    try {
      const data = await apiJson(`/api/files/${fileId}/share`, {
        method: "POST",
      });
      $("share-file-name").textContent = fileName;
      $("share-url-input").value = data.share_url;
      $("share-expires-at").textContent = formatDate(data.expires_at);

      if (state.shareTimer) clearInterval(state.shareTimer);
      const tick = () => {
        const diff = new Date(data.expires_at).getTime() - Date.now();
        if (diff <= 0) {
          $("share-countdown").textContent = "Expired";
          clearInterval(state.shareTimer);
          return;
        }
        const m = Math.floor(diff / 60000);
        const s = Math.floor((diff % 60000) / 1000);
        $("share-countdown").textContent = `${m}m ${String(s).padStart(2, "0")}s remaining`;
      };
      tick();
      state.shareTimer = setInterval(tick, 1000);

      $("modal-share").classList.remove("hidden");
      await refreshDashboard();
    } catch (err) {
      showToast(err.message, "error");
    }
  }

  async function deleteFile(fileId, fileName) {
    if (!confirm(`Delete "${fileName}" and all its versions? Storage space will be freed immediately.`)) {
      return;
    }
    try {
      const res = await apiJson(`/api/files/${fileId}`, { method: "DELETE" });
      showToast(
        `Deleted "${fileName}". Freed ${formatBytes(res.freed_bytes)}.`,
        "success"
      );
      await refreshDashboard();
    } catch (err) {
      showToast(err.message, "error");
    }
  }

  function setDashboardTab(target) {
    document.querySelectorAll("[data-dash-tab]").forEach((btn) => {
      const active = btn.getAttribute("data-dash-tab") === target;
      btn.classList.toggle("active", active);
      if (active) btn.setAttribute("aria-current", "page");
      else btn.removeAttribute("aria-current");
    });
    $("panel-files").classList.toggle("hidden", target !== "files");
    $("panel-activity").classList.toggle("hidden", target !== "activity");
    $("panel-members").classList.toggle("hidden", target !== "members");
    $("upload-card").classList.toggle("hidden", target !== "files");
    $("dashboard-overview").classList.toggle("hidden", target !== "files");
    $("dashboard-hero").classList.toggle("section-mode", target !== "files");
    const copy = {
      files: ["Your private workspace", "Your files,", "organized.", "A secure home for your club’s files. Upload, version and share with your workspace.", "All files"],
      activity: ["Workspace history", "Activity", "log.", "Review recent actions in your workspace.", "Activity log"],
      members: ["Workspace access", "Team", "members.", "See the people who have access to this workspace.", "Members"],
    }[target];
    if (copy) {
      ["hero-eyebrow", "hero-line-one", "hero-line-two", "hero-description", "dashboard-breadcrumb"]
        .forEach((id, index) => { $(id).textContent = copy[index]; });
    }
  }

  // --- Event Wiring ---
  function bindEvents() {
    // Auth tabs
    document.querySelectorAll("[data-auth-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const target = btn.getAttribute("data-auth-tab");
        document
          .querySelectorAll("[data-auth-tab]")
          .forEach((b) => b.classList.toggle("active", b === btn));
        $("form-signin").classList.toggle("hidden", target !== "signin");
        $("form-signup").classList.toggle("hidden", target !== "signup");
      });
    });

    // Dashboard tabs
    document.querySelectorAll("[data-dash-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const target = btn.getAttribute("data-dash-tab");
        setDashboardTab(target);
      });
    });

    // Sign in
    $("form-signin").addEventListener("submit", async (e) => {
      e.preventDefault();
      setBoxMessage("signin-error", "");
      try {
        const data = await supabaseAuthRequest(
          "/auth/v1/token?grant_type=password",
          {
            email: $("signin-email").value.trim(),
            password: $("signin-password").value,
          }
        );
        saveSession(data);
        await loadMeAndRoute();
      } catch (err) {
        setBoxMessage("signin-error", err.message);
      }
    });

    // Sign up
    $("form-signup").addEventListener("submit", async (e) => {
      e.preventDefault();
      setBoxMessage("signup-error", "");
      setBoxMessage("signup-success", "");
      try {
        const data = await supabaseAuthRequest("/auth/v1/signup", {
          email: $("signup-email").value.trim(),
          password: $("signup-password").value,
          data: { full_name: $("signup-name").value.trim() },
        });
        if (data.access_token) {
          saveSession(data);
          await loadMeAndRoute();
        } else {
          setBoxMessage(
            "signup-success",
            "Account created! Check your email to confirm your address, then sign in."
          );
        }
      } catch (err) {
        setBoxMessage("signup-error", err.message);
      }
    });

    // Logout
    $("btn-logout").addEventListener("click", signOut);
    $("btn-error-signout").addEventListener("click", signOut);
    $("btn-retry-load").addEventListener("click", () => {
      showOnly("view-loading");
      if (state.config?.configured && state.session) loadMeAndRoute();
      else init();
    });

    // Create tenant
    $("form-create-tenant").addEventListener("submit", async (e) => {
      e.preventDefault();
      setBoxMessage("create-tenant-error", "");
      try {
        await apiJson("/api/auth/signup-tenant", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            tenantName: $("create-tenant-name").value.trim(),
          }),
        });
        showToast("Workspace created!", "success");
        await loadMeAndRoute();
      } catch (err) {
        setBoxMessage("create-tenant-error", err.message);
      }
    });

    // Join tenant
    $("form-join-tenant").addEventListener("submit", async (e) => {
      e.preventDefault();
      setBoxMessage("join-tenant-error", "");
      try {
        await apiJson("/api/auth/join-tenant", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            inviteCode: $("join-invite-code").value.trim().toUpperCase(),
          }),
        });
        showToast("Joined workspace!", "success");
        await loadMeAndRoute();
      } catch (err) {
        setBoxMessage("join-tenant-error", err.message);
      }
    });

    // Invite controls
    $("btn-copy-invite").addEventListener("click", async () => {
      const code = $("invite-code-display").textContent;
      await navigator.clipboard.writeText(code);
      showToast("Invite code copied!", "success");
    });

    $("btn-rotate-invite").addEventListener("click", async () => {
      if (!confirm("Generate a new invite code? The previous code will stop working.")) return;
      try {
        const res = await apiJson(
          `/api/tenants/${state.tenant.id}/invite/rotate`,
          { method: "POST" }
        );
        state.tenant.invite_code = res.invite_code;
        $("invite-code-display").textContent = res.invite_code;
        showToast("Invite code rotated.", "success");
      } catch (err) {
        showToast(err.message, "error");
      }
    });

    // Dropzone & file input
    const dropzone = $("dropzone");
    const fileInput = $("file-input");

    function selectFile(file) {
      const maxBytes = state.config?.parameters?.maxUploadBytes;
      if (file && (!Number.isSafeInteger(maxBytes) || file.size < 1 || file.size > maxBytes)) {
        state.selectedFile = null;
        fileInput.value = "";
        $("btn-upload").disabled = true;
        $("dropzone-text").textContent = "Choose a file or drag & drop it here";
        setBoxMessage("upload-status", "");
        setBoxMessage("upload-error", Number.isSafeInteger(maxBytes)
          ? `Choose a non-empty file up to ${maxBytes / 1000000} MB.`
          : "Upload configuration is unavailable. Reload CampusDrive.");
        return;
      }
      state.selectedFile = file || null;
      $("btn-upload").disabled = !state.selectedFile;
      $("dropzone-text").textContent = state.selectedFile
        ? `${state.selectedFile.name} (${formatBytes(state.selectedFile.size)})`
        : "Choose a file or drag & drop it here";
      setBoxMessage("upload-error", "");
      setBoxMessage("upload-status", "");
    }

    fileInput.addEventListener("change", () => selectFile(fileInput.files?.[0]));
    ["dragenter", "dragover"].forEach((ev) =>
      dropzone.addEventListener(ev, (e) => {
        e.preventDefault();
        dropzone.classList.add("dragover");
      })
    );
    ["dragleave", "drop"].forEach((ev) =>
      dropzone.addEventListener(ev, (e) => {
        e.preventDefault();
        dropzone.classList.remove("dragover");
      })
    );
    dropzone.addEventListener("drop", (e) => {
      const file = e.dataTransfer?.files?.[0];
      if (file) selectFile(file);
    });

    // Upload submit
    $("form-upload").addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!state.selectedFile || state.uploading) return;
      const maxBytes = state.config?.parameters?.maxUploadBytes;
      if (!Number.isSafeInteger(maxBytes) || state.selectedFile.size > maxBytes) {
        setBoxMessage("upload-error", "Upload limit changed. Select your file again.");
        return;
      }

      setBoxMessage("upload-error", "");
      setBoxMessage("upload-status", "");
      $("btn-upload").disabled = true;
      state.uploading = true;
      $("btn-upload").textContent = "Uploading…";

      try {
        const file = state.selectedFile;
        const prepared = await apiJson("/api/files", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ filename: file.name, mimeType: file.type, size: file.size }),
        });
        if (new URL(prepared.signedUrl).origin !== new URL(state.config.supabaseUrl).origin) {
          throw new Error("Storage returned an unexpected upload address.");
        }
        const uploaded = await timedFetch(prepared.signedUrl, {
          method: "PUT", headers: { "Content-Type": prepared.mimeType },
          body: file,
        }, 600000);
        if (!uploaded.ok) {
          throw new Error(uploaded.status === 413
            ? "Supabase Storage rejected the file size. Contact the workspace administrator."
            : `Supabase Storage rejected the upload (${uploaded.status}). Please retry.`);
        }
        const res = await apiJson("/api/uploads/complete", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ uploadId: prepared.uploadId }),
        });

        const f = res.file;
        let msg = `Uploaded "${f.name}" as version v${f.version_number} (${formatBytes(f.size_bytes)}).`;
        if (f.deduplicated) msg += " Deduplicated: matched existing hash (0 extra bytes used).";
        if (f.pruned_old_versions > 0) {
          msg += ` Pruned ${f.pruned_old_versions} older version(s) to keep latest 3.`;
        }
        setBoxMessage("upload-status", msg);
        fileInput.value = "";
        state.selectedFile = null;
        $("dropzone-text").textContent = "Choose a file or drag & drop it here";
        await refreshDashboard();
      } catch (err) {
        setBoxMessage("upload-error", formatQuotaError(err.data?.details) || err.message);
      } finally {
        state.uploading = false;
        $("btn-upload").textContent = "Upload to Vault";
        $("btn-upload").disabled = !state.selectedFile;
      }
    });

    // Refresh
    $("btn-refresh").addEventListener("click", refreshDashboard);
    $("file-search").addEventListener("input", () => renderFiles(state.files));

    window.addEventListener("click", (e) => {
      document.querySelectorAll(".file-actions[open]").forEach((menu) => {
        if (!menu.contains(e.target)) menu.open = false;
      });
    });

    // Delegated table actions
    $("files-tbody").addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-action]");
      if (!btn) return;
      const menu = btn.closest(".file-actions");
      if (menu) menu.open = false;
      const action = btn.getAttribute("data-action");
      const id = btn.getAttribute("data-id");
      const name = btn.getAttribute("data-name");
      const mime = btn.getAttribute("data-mime");
      if (action === "download") downloadFile(id, name);
      if (action === "preview") previewFile(id, name, mime);
      if (action === "versions") openVersions(id, name);
      if (action === "share") createShareLink(id, name);
      if (action === "delete") deleteFile(id, name);
    });

    // Versions modal actions
    $("versions-tbody").addEventListener("click", (e) => {
      const dlBtn = e.target.closest("button[data-ver-dl]");
      if (dlBtn) {
        downloadFile(
          dlBtn.getAttribute("data-file-id"),
          dlBtn.getAttribute("data-file-name"),
          dlBtn.getAttribute("data-ver-dl")
        );
        return;
      }
      const resBtn = e.target.closest("button[data-ver-restore]");
      if (resBtn) {
        restoreVersion(
          resBtn.getAttribute("data-file-id"),
          resBtn.getAttribute("data-ver-restore"),
          resBtn.getAttribute("data-file-name")
        );
      }
    });

    // Copy share URL
    $("btn-copy-share").addEventListener("click", async () => {
      const input = $("share-url-input");
      await navigator.clipboard.writeText(input.value);
      showToast("Share link copied!", "success");
    });

    // Close modals
    document.querySelectorAll("[data-close-modal]").forEach((el) => {
      el.addEventListener("click", () => {
        const modalId = el.getAttribute("data-close-modal");
        $(modalId).classList.add("hidden");
        if (modalId === "modal-share" && state.shareTimer) {
          clearInterval(state.shareTimer);
        }
        if (modalId === "modal-preview" && state.previewObjectUrl) {
          URL.revokeObjectURL(state.previewObjectUrl);
          state.previewObjectUrl = null;
          $("preview-body").innerHTML = "";
        }
      });
    });
  }

  window.addEventListener("storage", (event) => {
    if (event.key !== SESSION_KEY && event.key !== null) return;
    state.session = loadSession();
    if (!state.session) endLocalSession();
    else if (state.config?.configured) loadMeAndRoute();
  });
  bindEvents();
  init();
})();
