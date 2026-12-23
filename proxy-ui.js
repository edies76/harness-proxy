// Panel de control + estado persistente para unified-proxy.js
// Expone /__ui y /__api/* en 127.0.0.1:3090 sin dependencias externas.
const fs = require("node:fs");
const path = require("node:path");
const { execSync } = require("node:child_process");

const HOME_DIR = process.env.USERPROFILE || process.env.HOME || "";

const CODEX_FALLBACK_MODELS = [
  "gpt-6.3-astra",
  "gpt-6.2-astra",
  "gpt-6.2-sol",
  "gpt-6.1-sol",
  "gpt-6.1-terra",
  "gpt-6-luna",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
];

const LAXGATE_MODELS = [
  "claude-opus-5-6",
  "claude-opus-5-5",
  "claude-sonnet-5-6",
  "gemini-4-carbon",
  "gemini-4-helium",
  "gemini-4-hydrogen",
  "gemini-4-neon",
  "muse-glimmer-1.5-uncensored",
  "subq-savant-1.5",
];

const SUBQ_MODELS = [
  "subq-savant-1.5",
  "subq-savant-1.4",
  "subq-savant-latest",
  "subq-snap-1.3",
  "subq-snap-1.2",
  "subq-snap-1.1",
  "subq-snap-latest",
  "subq-snap-preview",
];

const SANDBASE_FREE_MODELS = [
  { id: "deepseek/deepseek-v4.1-flash-1214:free", label: "DeepSeek V4.1 Flash 1214 (Free)" },
  { id: "deepseek/deepseek-v4.1-flash:free", label: "DeepSeek V4.1 Flash (Free)" },
];

const XPL_MODELS = [
  { id: "gpt-6.3-astra:free", label: "GPT-6.3 Astra (Free)" },
];

function getCodexClientKey() {
  try {
    return fs.readFileSync(path.join(HOME_DIR, ".codex-proxy-data", "client-key.txt"), "utf8").trim();
  } catch (_) {
    return "";
  }
}

const { execFile: execFileAsync } = require("node:child_process");
function runCmd(cmd, args) {
  return new Promise((resolve) => {
    execFileAsync(cmd, args, { encoding: "utf8", windowsHide: true, maxBuffer: 8 * 1024 * 1024, timeout: 15000 }, (err, stdout) => resolve(err && !stdout ? "" : String(stdout || "")));
  });
}
const procCache = { ports: new Map(), ram: new Map(), images: new Map(), at: 0, busy: null };
async function refreshProcCache() {
  if (procCache.busy) return procCache.busy;
  procCache.busy = (async () => {
    const [ns, tl] = await Promise.all([runCmd("netstat", ["-ano", "-p", "TCP"]), runCmd("tasklist", ["/FO", "CSV", "/NH"])]);
    const ports = new Map();
    for (const line of ns.split(/\r?\n/)) {
      const m = line.trim().split(/\s+/);
      if (m.length >= 5 && m[3] === "LISTENING") {
        const mm = /^(?:127\.0\.0\.1|0\.0\.0\.0|\[::\]|\[::1\]):(\d+)$/.exec(m[1]);
        if (mm && !ports.has(Number(mm[1]))) ports.set(Number(mm[1]), Number(m[4]));
      }
    }
    const ram = new Map();
    const images = new Map();
    for (const line of tl.split(/\r?\n/)) {
      const parts = line.match(/"([^"]*)"/g);
      if (!parts || parts.length < 5) continue;
      const pid = Number(parts[1].replace(/"/g, ""));
      const kb = Number(parts[4].replace(/[^0-9]/g, "")) || 0;
      ram.set(pid, Math.round((kb / 1024) * 10) / 10);
      images.set(pid, parts[0].replace(/"/g, "").toLowerCase());
    }
    if (ns) procCache.ports = ports;
    if (tl) { procCache.ram = ram; procCache.images = images; }
    procCache.at = Date.now();
  })().catch(() => {}).finally(() => { procCache.busy = null; });
  return procCache.busy;
}
setInterval(refreshProcCache, 5000).unref();
refreshProcCache();
function createProxyControl(ctx) {
  const {
    DIR,
    PORT,
    CHILDREN,
    ensureChild,
    listeningPid,
    imageOf,
    listKiroCliModels,
    GROK_MODELS,
    OPENCODE_FREE_MODELS,
    SANDBASE_ALIASES,
    LAXGATE_NATIVE_ANTHROPIC,
    log,
    getServer,
  } = ctx;

  const STATE_FILE = path.join(DIR, "proxy-state.json");
  const HTML_FILE = path.join(DIR, "proxy-ui.html");
  const STARTED_AT = Date.now();

  const PROVIDER_IDS = ["codex", "opencode-free", "grok", "kiro", "laxgate", "sandbase", "subq", "xpl"];

  function defaultState() {
    const providers = {};
    for (const id of PROVIDER_IDS) providers[id] = { enabled: true };
    return { providers, disabledModels: {} };
  }

  function loadState() {
    const def = defaultState();
    try {
      if (fs.existsSync(STATE_FILE)) {
        const parsed = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
        if (parsed && typeof parsed === "object") {
          const providers = { ...def.providers };
          if (parsed.providers && typeof parsed.providers === "object") {
            for (const id of PROVIDER_IDS) {
              if (parsed.providers[id] && typeof parsed.providers[id].enabled === "boolean") {
                providers[id] = { enabled: parsed.providers[id].enabled };
              }
            }
          }
          const disabledModels = {};
          if (parsed.disabledModels && typeof parsed.disabledModels === "object") {
            for (const [k, v] of Object.entries(parsed.disabledModels)) {
              if (Array.isArray(v)) disabledModels[k] = [...new Set(v.map(String))];
            }
          }
          return { providers, disabledModels };
        }
      }
    } catch (e) {
      log("STATE load error:", String(e).slice(0, 120));
    }
    try {
      fs.writeFileSync(STATE_FILE, JSON.stringify(def, null, 2), "utf8");
    } catch (_) {}
    return def;
  }

  let state = loadState();

  function saveState() {
    try {
      fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), "utf8");
    } catch (e) {
      log("STATE save error:", String(e).slice(0, 120));
    }
  }

  function isProviderEnabled(providerId) {
    if (!providerId) return true;
    const p = state.providers[providerId];
    return p ? p.enabled !== false : true;
  }

  function normalizeModelId(providerId, modelId) {
    const m = String(modelId || "").trim();
    if (!m) return "";
    if (providerId === "kiro" && m.startsWith("kiro-")) return m.slice(5);
    if (providerId === "laxgate" && (m.startsWith("laxgate-") || m.startsWith("laxgate/"))) return m.slice(8);
    if (providerId === "sandbase") {
      if (SANDBASE_ALIASES[m]) return SANDBASE_ALIASES[m];
      if (m.startsWith("sandbase/")) return m.slice(9);
    }
    if (providerId === "opencode-free" && m.startsWith("opencode/")) return m.slice(9);
    return m;
  }

  function isModelEnabled(providerId, modelId) {
    if (!isProviderEnabled(providerId)) return false;
    const norm = normalizeModelId(providerId, modelId);
    if (!norm) return true;
    const list = state.disabledModels[providerId];
    if (!Array.isArray(list) || !list.length) return true;
    return !list.includes(norm) && !list.includes(String(modelId));
  }

  function setModelEnabled(providerId, modelId, enabled) {
    const norm = normalizeModelId(providerId, modelId);
    if (!norm) return;
    const set = new Set(Array.isArray(state.disabledModels[providerId]) ? state.disabledModels[providerId] : []);
    if (enabled) {
      set.delete(norm);
      set.delete(String(modelId));
    } else {
      set.add(norm);
    }
    if (set.size) state.disabledModels[providerId] = [...set];
    else delete state.disabledModels[providerId];
    saveState();
  }

  function stopChildByKey(childKey) {
    const c = CHILDREN[childKey];
    if (!c) return { stopped: false, reason: "unknown-child" };
    c.manuallyStopped = true;
    const pid = listeningPid(c.port);
    if (!pid) return { stopped: false, wasRunning: false };
    const img = imageOf(pid);
    if (!c.images.some((n) => img.includes(n))) {
      return { stopped: false, reason: "unexpected-image", pid };
    }
    try {
      execSync("taskkill /PID " + pid + " /T /F", { windowsHide: true, stdio: "ignore" });
      log("UI stopChild " + c.name + " pid=" + pid);
      return { stopped: true, wasRunning: true, pid };
    } catch (e) {
      return { stopped: false, error: String(e.message || e), pid };
    }
  }

  async function startChildByKey(childKey) {
    const c = CHILDREN[childKey];
    if (!c) throw new Error("Child desconocido: " + childKey);
    c.manuallyStopped = false;
    await ensureChild(c);
    await refreshProcCache();
    return { running: true, pid: procCache.ports.get(c.port) || null };
  }

  function resolveProviderForRequest(url, bodyModel) {
    if (url.startsWith("/kiro/") || url === "/kiro") return { provider: "kiro", model: bodyModel };
    if (url.startsWith("/grok/") || url === "/grok") return { provider: "grok", model: bodyModel };
    if (url.startsWith("/opencode-free/") || url.startsWith("/ocserve/")) return { provider: "opencode-free", model: bodyModel };
    if (url.startsWith("/sandbase/")) return { provider: "sandbase", model: bodyModel };
    if (url.startsWith("/subq/")) return { provider: "subq", model: bodyModel };
    if (url.startsWith("/laxgate/")) return { provider: "laxgate", model: bodyModel };
    if (url.startsWith("/xpl/")) return { provider: "xpl", model: bodyModel };
    if (url.startsWith("/codex/")) {
      const m = String(bodyModel || "");
      if (m) {
        if (SANDBASE_ALIASES[m] || m.startsWith("sandbase/")) return { provider: "sandbase", model: m };
        if (m.startsWith("subq-")) return { provider: "subq", model: m };
        if (m.startsWith("kiro-")) return { provider: "kiro", model: m };
        if (m.startsWith("laxgate-") || m.startsWith("laxgate/")) return { provider: "laxgate", model: m };
        if (OPENCODE_FREE_MODELS.includes(m)) return { provider: "opencode-free", model: m };
      }
      return { provider: "codex", model: bodyModel };
    }
    return { provider: null, model: bodyModel };
  }

  function checkRequestAllowed(url, rawBody) {
    let bodyModel = null;
    if (rawBody && rawBody.length > 0 && rawBody.length < 2 * 1024 * 1024) {
      try {
        const s = rawBody.toString("utf8");
        if (s.trimStart().startsWith("{")) {
          const parsed = JSON.parse(s);
          if (typeof parsed.model === "string") bodyModel = parsed.model;
        }
      } catch (_) {}
    }
    const { provider, model } = resolveProviderForRequest(url, bodyModel);
    if (!provider) return { allowed: true };
    if (url.startsWith("/codex/v1/models")) return { allowed: true, provider: "codex", model: null };
    if (!isProviderEnabled(provider)) {
      return {
        allowed: false,
        status: 503,
        message: "Provider '" + provider + "' está apagado en el panel del proxy.",
        type: "provider_disabled",
      };
    }
    if (model && !isModelEnabled(provider, model)) {
      return {
        allowed: false,
        status: 503,
        message: "Modelo '" + model + "' está apagado en el panel del proxy.",
        type: "model_disabled",
      };
    }
    return { allowed: true, provider, model };
  }

  let codexModelsCache = { at: 0, models: CODEX_FALLBACK_MODELS };
  async function getCodexModels() {
    if (Date.now() - codexModelsCache.at < 15000 && codexModelsCache.models.length) {
      return codexModelsCache.models;
    }
    const pid = procCache.ports.get(CHILDREN.codex.port);
    if (!pid) return codexModelsCache.models;
    try {
      const ck = getCodexClientKey();
      const u = await fetch("http://127.0.0.1:" + CHILDREN.codex.port + "/v1/models", {
        headers: ck ? { Authorization: "Bearer " + ck } : {},
        signal: AbortSignal.timeout(2500),
      });
      if (u.ok) {
        const j = await u.json();
        if (Array.isArray(j.data) && j.data.length) {
          codexModelsCache = { at: Date.now(), models: j.data.map((m) => m.id) };
          return codexModelsCache.models;
        }
      }
    } catch (_) {}
    return codexModelsCache.models;
  }

  let kiroLast = [{ id: "auto", label: "auto" }];
  async function getKiroBaseModels() {
    const fallback = () => kiroLast;
    try {
      const list = await Promise.race([listKiroCliModels(), new Promise((r) => setTimeout(() => r(null), 1500))]);
      if (list === null) return fallback();
      if (Array.isArray(list) && list.length) {
        const out = list.map((m) => ({
          id: m.model_id,
          label: m.model_name && m.model_name !== m.model_id ? m.model_name : m.model_id,
        }));
        kiroLast = out;
        return out;
      }
    } catch (_) {}
    return fallback();
  }

  async function buildCatalog() {
    const [codexIds, kiroModels] = await Promise.all([getCodexModels(), getKiroBaseModels()]);
    return [
      {
        id: "codex",
        name: "Codex (OpenAI OAuth)",
        description: "Proxy local :8787 · GPT-6.x / Responses + Claude Code",
        kind: "local-process",
        childKey: "codex",
        port: CHILDREN.codex.port,
        route: "/codex/v1",
        models: codexIds.map((id) => ({ id, label: id })),
      },
      {
        id: "opencode-free",
        name: "OpenCode Free (Zen)",
        description: "Servidor local :4096 bajo demanda · modelos gratuitos",
        kind: "local-process",
        childKey: "opencode",
        port: CHILDREN.opencode.port,
        route: "/opencode-free/v1",
        models: OPENCODE_FREE_MODELS.map((id) => ({ id, label: id })),
      },
      {
        id: "grok",
        name: "Grok (OAuth local)",
        description: "Forwarder local :4208 · suscripción Grok",
        kind: "local-service",
        childKey: null,
        port: 4208,
        route: "/grok/v1",
        models: GROK_MODELS.map((id) => ({ id, label: id })),
      },
      {
        id: "kiro",
        name: "Kiro CLI",
        description: "Bridge oficial kiro-cli por ACP · 23 modelos",
        kind: "cli-bridge",
        childKey: null,
        port: null,
        route: "/kiro/v1",
        models: kiroModels,
      },
      {
        id: "laxgate",
        name: "Laxgate",
        description: "API remota · Claude 5.x, Gemini 4, Muse y SubQ",
        kind: "remote-api",
        childKey: null,
        port: null,
        route: "/laxgate/v1",
        models: LAXGATE_MODELS.map((id) => ({ id, label: id })),
      },
      {
        id: "sandbase",
        name: "SandBase (Free)",
        description: "API remota · DeepSeek V4.1 Flash gratis (1M ctx)",
        kind: "remote-api",
        childKey: null,
        port: null,
        route: "/sandbase/v1",
        models: SANDBASE_FREE_MODELS,
      },
      {
        id: "subq",
        name: "SubQ (Subquadratic)",
        description: "API remota · Savant 1.5 / 1.4 y Snap (4M ctx)",
        kind: "remote-api",
        childKey: null,
        port: null,
        route: "/subq/v1",
        models: SUBQ_MODELS.map((id) => ({ id, label: id })),
      },
      {
        id: "xpl",
        name: "Experiential Labs (XPL)",
        description: "API remota · GPT-6.3 Astra gratis",
        kind: "remote-api",
        childKey: null,
        port: null,
        route: "/xpl/v1",
        models: XPL_MODELS,
      },
    ];
  }

  async function buildStatus() {
    const catalog = await buildCatalog();
    if (!procCache.at) await Promise.race([refreshProcCache(), new Promise((r) => setTimeout(r, 3000))]);
    const pidByPort = {};
    for (const p of [CHILDREN.codex.port, CHILDREN.opencode.port, 4208]) {
      pidByPort[p] = procCache.ports.get(p) || null;
    }
    const ramMap = procCache.ram;
    const proxyRamMb = Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10;

    let childrenRamMb = 0;
    const seenPids = new Set([process.pid]);

    const providers = catalog.map((p) => {
      const enabled = isProviderEnabled(p.id);
      const childPid = p.port ? pidByPort[p.port] || null : null;
      const childRamMb = childPid ? (ramMap.get(childPid) ?? null) : null;
      if (childPid && childRamMb != null && !seenPids.has(childPid)) {
        seenPids.add(childPid);
        childrenRamMb += childRamMb;
      }
      const childObj = p.childKey ? CHILDREN[p.childKey] : null;
      return {
        id: p.id,
        name: p.name,
        description: p.description,
        kind: p.kind,
        route: p.route,
        enabled,
        hasChild: !!p.childKey,
        childKey: p.childKey,
        port: p.port,
        childRunning: !!childPid,
        childPid,
        childRamMb,
        childActive: childObj ? childObj.active : 0,
        models: p.models.map((m) => ({
          id: m.id,
          label: m.label,
          enabled: isModelEnabled(p.id, m.id),
        })),
      };
    });

    const totalRamMb = Math.round((proxyRamMb + childrenRamMb) * 10) / 10;
    return {
      ok: true,
      proxy: {
        pid: process.pid,
        port: PORT,
        uptimeSec: Math.round((Date.now() - STARTED_AT) / 1000),
        ramMb: proxyRamMb,
        childrenRamMb: Math.round(childrenRamMb * 10) / 10,
        totalRamMb,
      },
      providers,
    };
  }

  async function runModelTest(providerId, modelId) {
    const t0 = Date.now();
    if (!isProviderEnabled(providerId)) {
      return { ok: false, status: 503, latencyMs: 0, error: "Provider '" + providerId + "' está apagado" };
    }
    if (!isModelEnabled(providerId, modelId)) {
      return { ok: false, status: 503, latencyMs: 0, error: "Modelo '" + modelId + "' está apagado" };
    }

    const base = "http://127.0.0.1:" + PORT;
    let url = "";
    let headers = { "Content-Type": "application/json", Authorization: "Bearer local-test" };
    let body = {};
    let timeoutMs = 45000;

    if (providerId === "codex") {
      const ck = getCodexClientKey();
      if (ck) headers.Authorization = "Bearer " + ck;
      url = base + "/codex/v1/responses";
      body = {
        model: modelId,
        input: [{ role: "user", content: "Responde exactamente con la palabra: ok" }],
        max_output_tokens: 16,
        stream: false,
      };
    } else if (providerId === "laxgate" && LAXGATE_NATIVE_ANTHROPIC.has(modelId)) {
      url = base + "/laxgate/v1/messages";
      headers["anthropic-version"] = "2023-06-01";
      body = {
        model: modelId,
        max_tokens: 64,
        stream: false,
        messages: [{ role: "user", content: "Responde solo: ok" }],
      };
    } else {
      const routeMap = {
        "opencode-free": "/opencode-free/v1/chat/completions",
        grok: "/grok/v1/chat/completions",
        kiro: "/kiro/v1/chat/completions",
        laxgate: "/laxgate/v1/chat/completions",
        sandbase: "/sandbase/v1/chat/completions",
        subq: "/subq/v1/chat/completions",
        xpl: "/xpl/v1/chat/completions",
      };
      const ep = routeMap[providerId];
      if (!ep) return { ok: false, status: 400, latencyMs: 0, error: "Provider no soportado" };
      url = base + ep;
      if (providerId === "kiro" || providerId === "opencode-free") timeoutMs = 90000;
      body = {
        model: modelId,
        max_tokens: 64,
        stream: false,
        messages: [{ role: "user", content: "Responde solo: ok" }],
      };
    }

    try {
      const resp = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const latencyMs = Date.now() - t0;
      const text = await resp.text();
      let j = null;
      try { j = JSON.parse(text); } catch (_) {}

      if (!resp.ok) {
        const rawErr = j?.error?.message || j?.error || j?.message || text.slice(0, 180);
        const errMsg = typeof rawErr === "string" ? rawErr : JSON.stringify(rawErr);
        return { ok: false, status: resp.status, latencyMs, error: errMsg.slice(0, 180) };
      }

      let preview = "";
      if (j?.choices?.[0]?.message?.content || j?.choices?.[0]?.message?.reasoning_content) {
        const c = j.choices[0].message.content || j.choices[0].message.reasoning_content;
        preview = typeof c === "string" ? c : JSON.stringify(c);
      } else if (Array.isArray(j?.content)) {
        preview = j.content.filter((b) => b.type === "text").map((b) => b.text).join(" ");
      } else if (Array.isArray(j?.output)) {
        for (const o of j.output) {
          if (o.type === "message" && Array.isArray(o.content)) {
            preview += o.content.map((c) => c.text || "").join(" ");
          }
        }
      } else if (typeof j?.output_text === "string") {
        preview = j.output_text;
      } else {
        preview = text.slice(0, 80);
      }

      preview = preview.replace(/\s+/g, " ").trim().slice(0, 80) || "(vacío)";
      return { ok: true, status: resp.status, latencyMs, preview };
    } catch (e) {
      return {
        ok: false,
        status: 0,
        latencyMs: Date.now() - t0,
        error: String(e.message || e).slice(0, 180),
      };
    }
  }

  function sendJson(res, status, obj) {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(obj));
  }

  async function handleControlRequest(req, res, rawBody) {
    const urlPath = (req.url || "/").split("?")[0];

    if (req.method === "GET" && (urlPath === "/" || urlPath === "/__ui")) {
      try {
        const html = fs.readFileSync(HTML_FILE, "utf8");
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(html);
      } catch (e) {
        sendJson(res, 500, { error: "No se pudo leer proxy-ui.html: " + String(e.message || e) });
      }
      return true;
    }

    if (req.method === "GET" && urlPath === "/__api/status") {
      try {
        const st = await buildStatus();
        sendJson(res, 200, st);
      } catch (e) {
        sendJson(res, 500, { ok: false, error: String(e.message || e) });
      }
      return true;
    }

    if (req.method === "POST" && urlPath === "/__api/toggle-provider") {
      let body = {};
      try { body = JSON.parse(rawBody.toString("utf8") || "{}"); } catch (_) { return sendJson(res, 400, { error: "JSON inválido" }), true; }
      const provider = String(body.provider || "");
      const enabled = Boolean(body.enabled);
      if (!PROVIDER_IDS.includes(provider)) return sendJson(res, 400, { error: "Provider desconocido" }), true;
      state.providers[provider] = { enabled };
      saveState();
      let childResult = null;
      const childKey = provider === "codex" ? "codex" : provider === "opencode-free" ? "opencode" : null;
      if (childKey) {
        if (!enabled) {
          childResult = stopChildByKey(childKey);
        } else {
          CHILDREN[childKey].manuallyStopped = false;
        }
      }
      await refreshProcCache();
      sendJson(res, 200, { ok: true, provider, enabled, childResult });
      return true;
    }

    if (req.method === "POST" && urlPath === "/__api/toggle-model") {
      let body = {};
      try { body = JSON.parse(rawBody.toString("utf8") || "{}"); } catch (_) { return sendJson(res, 400, { error: "JSON inválido" }), true; }
      const provider = String(body.provider || "");
      const model = String(body.model || "");
      const enabled = Boolean(body.enabled);
      if (!PROVIDER_IDS.includes(provider) || !model) return sendJson(res, 400, { error: "Parámetros inválidos" }), true;
      setModelEnabled(provider, model, enabled);
      sendJson(res, 200, { ok: true, provider, model, enabled });
      return true;
    }

    if (req.method === "POST" && urlPath === "/__api/toggle-provider-models") {
      let body = {};
      try { body = JSON.parse(rawBody.toString("utf8") || "{}"); } catch (_) { return sendJson(res, 400, { error: "JSON inválido" }), true; }
      const provider = String(body.provider || "");
      const enabled = Boolean(body.enabled);
      if (!PROVIDER_IDS.includes(provider)) return sendJson(res, 400, { error: "Provider desconocido" }), true;
      if (enabled) {
        delete state.disabledModels[provider];
      } else {
        const cat = (await buildCatalog()).find((p) => p.id === provider);
        state.disabledModels[provider] = cat ? cat.models.map((m) => normalizeModelId(provider, m.id)) : [];
      }
      saveState();
      sendJson(res, 200, { ok: true, provider, enabled });
      return true;
    }

    if (req.method === "POST" && urlPath === "/__api/child-action") {
      let body = {};
      try { body = JSON.parse(rawBody.toString("utf8") || "{}"); } catch (_) { return sendJson(res, 400, { error: "JSON inválido" }), true; }
      const action = String(body.action || "");
      if (action === "stop-all") {
        const results = {};
        for (const k of Object.keys(CHILDREN)) results[k] = stopChildByKey(k);
        await refreshProcCache();
        sendJson(res, 200, { ok: true, action, results });
        return true;
      }
      const provider = String(body.provider || "");
      const childKey = provider === "codex" ? "codex" : provider === "opencode-free" ? "opencode" : (CHILDREN[provider] ? provider : null);
      if (!childKey) return sendJson(res, 400, { error: "Este provider no tiene proceso hijo gestionado" }), true;
      if (action === "stop") {
        const r = stopChildByKey(childKey);
        await refreshProcCache();
        sendJson(res, 200, { ok: true, provider, action, result: r });
        return true;
      }
      if (action === "start") {
        try {
          const provId = provider === "opencode" ? "opencode-free" : provider;
          if (!isProviderEnabled(provId)) {
            state.providers[provId] = { enabled: true };
            saveState();
          }
          const r = await startChildByKey(childKey);
          sendJson(res, 200, { ok: true, provider, action, result: r });
        } catch (e) {
          sendJson(res, 500, { ok: false, error: String(e.message || e) });
        }
        return true;
      }
      sendJson(res, 400, { error: "Acción inválida" });
      return true;
    }

    if (req.method === "POST" && urlPath === "/__api/test-model") {
      let body = {};
      try { body = JSON.parse(rawBody.toString("utf8") || "{}"); } catch (_) { return sendJson(res, 400, { error: "JSON inválido" }), true; }
      const provider = String(body.provider || "");
      const model = String(body.model || "");
      if (!PROVIDER_IDS.includes(provider) || !model) return sendJson(res, 400, { error: "Parámetros inválidos" }), true;
      const result = await runModelTest(provider, model);
      sendJson(res, 200, result);
      return true;
    }

    if (req.method === "POST" && urlPath === "/__api/shutdown") {
      log("UI shutdown solicitado");
      for (const k of Object.keys(CHILDREN)) stopChildByKey(k);
      sendJson(res, 200, { ok: true, message: "Apagando proxy..." });
      setTimeout(() => {
        try { getServer()?.close(); } catch (_) {}
        process.exit(0);
      }, 200);
      return true;
    }

    return false;
  }

  function filterModelsList(providerId, list) {
    if (!Array.isArray(list)) return list;
    return list.filter((item) => {
      const id = typeof item === "string" ? item : item?.id;
      return isModelEnabled(providerId, id);
    });
  }

  return {
    handleControlRequest,
    checkRequestAllowed,
    isProviderEnabled,
    isModelEnabled,
    filterModelsList,
  };
}

module.exports = { createProxyControl };
