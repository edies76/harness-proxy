// unified-proxy: UN solo proxy local para todo el mundo (:3090).
//   /meta/v1/*     -> normaliza y reenvia a Meta (api.meta.ai)
//   /ocserve/v1/*  -> sesiones del opencode serve local (:4096, free autenticado)
//   /codex/v1/*    -> Responses/Codex local (:8787) + Messages para Claude Code
//   /grok/v1/*     -> forwarder OAuth de la susbcripción Grok (:4208), clave interna inyectada
//   /xpl/v1/*      -> Experiential Labs (api.experientiallabs.ai), key en ~/.config/experientiallabs/api-key
//   /sandbase/v1/* -> SandBase (api.sandbase.ai), key en ~/.config/sandbase/api-key (modelos :free)
//   /subq/v1/*     -> SubQ / Subquadratic (api.subq.ai), key en ~/.config/subq/api-key
//   /kiro/v1/*     -> kiro-cli oficial (ACP por stdio, sesion de "kiro-cli login"), ver kiro-cli-bridge.js
//   /cavoti /opencode /opencode-messages /anthropic -> routes de proxy.js
const http = require("node:http");
const https = require("node:https");
const fs = require("node:fs");
const { execSync, spawn, execFile } = require("node:child_process");
const net = require("node:net");
const zlib = require("node:zlib");
const PORT = Number(process.env.UNIFIED_PROXY_PORT || 3090);
const { handleKiroCli, listModels: listKiroCliModels } = require("./kiro-cli-bridge.js");
const { createProxyControl } = require("./proxy-ui.js");
const DIR = __dirname;
const LOG = DIR + "\\unified-proxy.log";
const SERVE = process.env.OC_SERVE_URL || "http://127.0.0.1:4096";

function getRuncrateApiKey() {
  if (process.env.RUNCRATE_API_KEY) return process.env.RUNCRATE_API_KEY;
  try {
    const credentialsPath = `${process.env.USERPROFILE || ""}\\.dsh\\.credentials.yaml`;
    const credentials = fs.readFileSync(credentialsPath, "utf8");
    return credentials.match(/^\s*RUNCRATE_API_KEY:\s*["']?([^\s"'#]+)["']?\s*$/m)?.[1] ?? null;
  } catch (_) {
    return null;
  }
}

function getNebiusApiKey() {
  if (process.env.NEBIUS_API_KEY) return process.env.NEBIUS_API_KEY;
  try {
    const credentialsPath = `${process.env.USERPROFILE || ""}\\.dsh\\.credentials.yaml`;
    const credentials = fs.readFileSync(credentialsPath, "utf8");
    return credentials.match(/^\s*NEBIUS_API_KEY:\s*["']?([^\s"'#]+)["']?\s*$/m)?.[1] ?? null;
  } catch (_) {
    return null;
  }
}
function getXplApiKey() {
  if (process.env.XPL_API_KEY) return process.env.XPL_API_KEY;
  if (process.env.EXPLABS_API_KEY) return process.env.EXPLABS_API_KEY;
  try {
    const keyPath = `${process.env.USERPROFILE || ""}\\.config\\experientiallabs\\api-key`;
    const v = fs.readFileSync(keyPath, "utf8").trim();
    if (v) return v;
  } catch (_) {}
  try {
    const credentialsPath = `${process.env.USERPROFILE || ""}\\.dsh\\.credentials.yaml`;
    const credentials = fs.readFileSync(credentialsPath, "utf8");
    return credentials.match(/^\s*XPL_API_KEY:\s*["']?([^\s"'#]+)["']?\s*$/m)?.[1] ?? null;
  } catch (_) {
    return null;
  }
}


function readKeyFile(rel) {
  try {
    const v = fs.readFileSync(`${process.env.USERPROFILE || ""}\\${rel}`, "utf8").trim();
    return v || null;
  } catch (_) { return null; }
}
function getSandbaseApiKey() {
  return process.env.SANDBASE_API_KEY || readKeyFile(".config\\sandbase\\api-key");
}
function getSubqApiKey() {
  return process.env.SUBQ_API_KEY || process.env.SUBQUADRATIC_API_KEY || readKeyFile(".config\\subq\\api-key");
}
function getLaxgateApiKey() {
  return process.env.LAXGATE_API_KEY || readKeyFile(".config\\laxgate\\api-key");
}

// Alias cortos -> ids reales de SandBase / SubQ (Claude Code y clientes que no mandan "/" ni ":").
const SANDBASE_ALIASES = {
  "sandbase-deepseek-v4.1-flash-1214-free": "deepseek/deepseek-v4.1-flash-1214:free",
  "sandbase-deepseek-v4.1-flash-free": "deepseek/deepseek-v4.1-flash:free",
  "deepseek-v4.1-flash-1214-free": "deepseek/deepseek-v4.1-flash-1214:free",
};
const SANDBASE_CLAUDE_MODELS = [
  ["sandbase-deepseek-v4.1-flash-1214-free", "DeepSeek V4.1 Flash 1214 Free (SandBase)"],
  ["sandbase-deepseek-v4.1-flash-free", "DeepSeek V4.1 Flash Free (SandBase)"],
];
const SUBQ_CLAUDE_MODELS = [
  ["subq-savant-1.5", "SubQ Savant 1.5 (SubQ)"],
];
const LAXGATE_CLAUDE_MODELS = [
  ["laxgate-claude-opus-5-6", "Claude Opus 5.6 (Laxgate)"],
  ["laxgate-claude-opus-5-5", "Claude Opus 5.5 (Laxgate)"],
  ["laxgate-claude-sonnet-5-6", "Claude Sonnet 5.6 (Laxgate)"],
];
const LAXGATE_NATIVE_ANTHROPIC = new Set(["claude-opus-5-6", "claude-opus-5-5", "claude-sonnet-5-6"]);
function remoteClaudeTarget(m) {
  const id = String(m || "");
  if (SANDBASE_ALIASES[id]) return { base: "https://api.sandbase.ai", key: getSandbaseApiKey, model: SANDBASE_ALIASES[id], tag: "SANDBASE" };
  if (id.startsWith("sandbase/")) return { base: "https://api.sandbase.ai", key: getSandbaseApiKey, model: id.slice(9), tag: "SANDBASE" };
  if (SUBQ_CLAUDE_MODELS.some(([x]) => x === id)) return { base: "https://api.subq.ai", key: getSubqApiKey, model: id, tag: "SUBQ" };
  if (id.startsWith("kiro-")) return { base: "http://127.0.0.1:" + PORT + "/kiro", key: () => "local-kiro-cli", model: id, tag: "KIRO-CLI" };
  if (id.startsWith("laxgate-") || id.startsWith("laxgate/")) {
    const realModel = id.slice(8);
    return { base: "https://console.laxgate.com", key: getLaxgateApiKey, model: realModel, tag: "LAXGATE", nativeAnthropic: LAXGATE_NATIVE_ANTHROPIC.has(realModel) };
  }
  return null;
}

function log(...a) {
  fs.appendFileSync(LOG, `${new Date().toISOString()} ${a.join(" ")}\n`);
}

// ---------- Meta (meta-bridge.js) ----------
function asDataUrl(v, mime) {
  if (typeof v !== "string") return null;
  if (v.startsWith("data:")) return v;
  if (/^[A-Za-z0-9+/=\s]+$/.test(v) && v.length > 64) {
    return `data:${mime || "image/png"};base64,${v.replace(/\s+/g, "")}`;
  }
  return null;
}
function normalizePart(p) {
  if (p && typeof p === "object" && !Array.isArray(p)) {
    if (p.type === "text" && typeof p.data === "string" && typeof p.text !== "string") {
      const { data, ...rest } = p;
      return { ...rest, type: "text", text: data };
    }
    if (p.type === "image") {
      const raw = p.data ?? p.url ?? p.path;
      const url = asDataUrl(raw, p.mime || p.media_type) || (typeof raw === "string" ? raw : null);
      if (url) return { type: "image_url", image_url: { url } };
      return null;
    }
    if (p.type === "input_text" && typeof p.text === "string") return { type: "text", text: p.text };
    if (p.type === "input_image") {
      const raw = typeof p.image_url === "string" ? p.image_url : (p.image_url?.url ?? p.url);
      const url = asDataUrl(raw, p.mime) || (typeof raw === "string" ? raw : null);
      if (url) return { type: "image_url", image_url: { url } };
      return null;
    }
  }
  return p;
}
function normalizeContent(content) {
  if (content && typeof content === "object" && !Array.isArray(content)) {
    const p = normalizePart(content);
    return p ? [p] : "";
  }
  if (Array.isArray(content)) {
    const out = [];
    for (const p of content) { const n = normalizePart(p); if (n) out.push(n); }
    return out;
  }
  return content;
}
function normalizeMetaBody(body) {
  let changed = [];
  if (Array.isArray(body.messages)) {
    const droppedIds = new Set();
    body.messages = body.messages.map((m) => {
      if (m && typeof m === "object" && Array.isArray(m.tool_calls)) {
        const kept = m.tool_calls.filter((t) => {
          const n = t?.function?.name;
          if (typeof n === "string" && n.trim()) return true;
          if (t && typeof t.id === "string") droppedIds.add(t.id);
          return false;
        });
        if (kept.length !== m.tool_calls.length) {
          changed.push(`tool_calls sin nombre (drop:${m.tool_calls.length - kept.length})`);
          const nm = { ...m, tool_calls: kept };
          if (!kept.length) {
            delete nm.tool_calls;
            if (nm.content === null || nm.content === undefined) nm.content = "";
          }
          return nm;
        }
      }
      return m;
    });
    {
      const seen = new Set();
      const before = body.messages.length;
      body.messages = body.messages.filter((m) => {
        if (m && typeof m === "object" && m.role === "tool" && typeof m.tool_call_id === "string") {
          if (seen.has(m.tool_call_id)) {
            changed.push(`tool-result duplicado (${m.tool_call_id.slice(0, 20)}…)`);
            return false;
          }
          seen.add(m.tool_call_id);
        }
        return true;
      });
      if (body.messages.length !== before) changed.push(`mensajes: ${before}->${body.messages.length}`);
    }
    if (droppedIds.size) {
      const before = body.messages.length;
      body.messages = body.messages.filter((m) => {
        if (m && typeof m === "object" && m.role === "tool" && typeof m.tool_call_id === "string" && droppedIds.has(m.tool_call_id)) {
          changed.push(`tool-result huérfano (${m.tool_call_id.slice(0, 20)}…)`);
          return false;
        }
        return true;
      });
      if (body.messages.length !== before) changed.push(`mensajes: ${before}->${body.messages.length}`);
    }
  }
  if (Array.isArray(body.messages)) {
    body.messages = body.messages.map((m, i) => {
      if (m && typeof m === "object" && "content" in m) {
        let c = normalizeContent(m.content);
        if (m.role === "tool" && Array.isArray(c)) {
          const onlyText = c.filter((p) => p && typeof p === "object" && p.type === "text");
          if (onlyText.length !== c.length) {
            changed.push(`messages[${i}].content(tool-img-drop:${c.length - onlyText.length})`);
            c = onlyText.length ? onlyText : "";
          }
        }
        if (JSON.stringify(c) !== JSON.stringify(m.content)) {
          if (!changed.some((x) => x.startsWith(`messages[${i}]`))) changed.push(`messages[${i}].content`);
          return { ...m, content: c };
        }
      }
      return m;
    });
  }
  if (body.tool_choice !== undefined && body.tool_choice !== "auto") {
    changed.push(`tool_choice:${JSON.stringify(body.tool_choice)}->"auto"`);
    body.tool_choice = "auto";
  }
  return changed;
}
async function handleMeta(req, res, stripped, rawBody) {
  let body;
  try { body = JSON.parse(rawBody); } catch {
    res.writeHead(400); res.end('{"error":"bad json"}'); return;
  }
  const changed = normalizeMetaBody(body);
  if (changed.length) log("META NORMALIZADO:", changed.join(" "));
  try {
    const path = stripped.startsWith("/v1/") ? stripped : `/v1${stripped}`;
    const upstream = await fetch(`https://api.meta.ai${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: req.headers["authorization"] || "" },
      body: JSON.stringify(body),
    });
    const text = await upstream.text();
    if (!upstream.ok) log(`META UPSTREAM ${upstream.status}:`, text.slice(0, 300));
    res.writeHead(upstream.status, { "Content-Type": "application/json" });
    res.end(text);
  } catch (e) {
    log("META PROXY-ERROR:", String(e).slice(0, 200));
    res.writeHead(502); res.end(JSON.stringify({ error: "bridge failed" }));
  }
}

// ---------- OpenCode serve (opencode-bridge.js) ----------
function textOf(m) {
  if (!m || typeof m !== "object") return "";
  if (typeof m.content === "string") return m.content;
  if (Array.isArray(m.content)) {
    return m.content.map((b) => b.type === "text" ? b.text || "" : "").filter(Boolean).join("\n");
  }
  return "";
}
function imageDataOf(b) {
  if (!b || typeof b !== "object") return null;
  if (b.type === "image_url") {
    const u = b.image_url?.url;
    if (u && u.startsWith("data:image")) return u;
  }
  if (b.type === "image" && b.source?.data) {
    return `data:${b.source.media_type || "image/png"};base64,${b.source.data}`;
  }
  return null;
}
// --- Tool calling emulado para opencode serve (Zen free exige usar el cliente opencode; serve no acepta tools del cliente) ---
const OC_SANDBOX = `${process.env.USERPROFILE || "C:\\Users\\Public"}\\.ocfree-sandbox`;
try { fs.mkdirSync(OC_SANDBOX, { recursive: true }); } catch (_) {}
// Zen rechaza peticiones sin ninguna herramienta; se deja solo "read" (lectura) y en un directorio sandbox vacio.
const OC_BUILTIN_TOOLS = { invalid: false, question: false, bash: false, read: true, glob: false, grep: false, edit: false, write: false, task: false, webfetch: false, todowrite: false, websearch: false, skill: false, apply_patch: false };
function ocToolDefs(body) {
  const out = [];
  for (const t of Array.isArray(body.tools) ? body.tools : []) {
    if (t && t.type === "function" && t.function?.name) out.push({ name: t.function.name, description: t.function.description || "", parameters: t.function.parameters || { type: "object" } });
    else if (t && t.name && (t.input_schema || t.parameters)) out.push({ name: t.name, description: t.description || "", parameters: t.input_schema || t.parameters });
  }
  return out;
}
function ocToolSystem(defs, toolChoice) {
  let must = "";
  if (toolChoice === "required" || toolChoice?.type === "any") must = "\nYou MUST call at least one tool in this reply.";
  const forced = toolChoice?.function?.name || (toolChoice?.type === "tool" ? toolChoice.name : null);
  if (forced) must = `\nYou MUST call the tool "${forced}" in this reply.`;
  return [
    "# Client tools (function calling)",
    "For this conversation you are acting as the model behind an external client application. Your own built-in tools (read, bash, edit, etc.) are NOT relevant; never use them. Instead, the client application provides the tools listed below and will execute them for you.",
    "To call one or more client tools, reply with one block per call, exactly in this format and with valid JSON:",
    '<tool_call>{"name": "TOOL_NAME", "arguments": {"arg": "value"}}</tool_call>',
    "Rules: use only tool names from the list; arguments must match the JSON schema; you may write a short sentence before the blocks but nothing after them; after emitting tool calls stop and wait - the results will arrive in the next user turn inside <tool_result> blocks. When no tool is needed (or you already have the results you need), answer normally in plain text without any <tool_call> block." + must,
    "",
    "Available client tools (JSON):",
    JSON.stringify(defs, null, 0),
  ].join("\n");
}
function ocStr(v) { return typeof v === "string" ? v : JSON.stringify(v); }
function flattenOc(messages) {
  let system = "";
  const lines = [];
  const files = [];
  const callNames = {};
  for (const m of messages || []) {
    if (m.role === "system" || m.role === "developer") {
      system = (system + "\n" + textOf(m)).trim();
    } else if (m.role === "tool") {
      const nm = m.name || callNames[m.tool_call_id] || "";
      const content = Array.isArray(m.content) ? textOf(m) : ocStr(m.content);
      lines.push(`Usuario: <tool_result id="${m.tool_call_id || ""}" name="${nm}">\n${content}\n</tool_result>`);
    } else if (m.role === "assistant") {
      const tc = Array.isArray(m.content) ? m.content.filter((b) => b.type === "tool_use") : [];
      const t = textOf(m);
      const calls = [];
      for (const c of tc) { callNames[c.id] = c.name; calls.push(`<tool_call>${JSON.stringify({ name: c.name, arguments: c.input || {} })}</tool_call>`); }
      for (const c of Array.isArray(m.tool_calls) ? m.tool_calls : []) {
        const nm = c.function?.name || c.name;
        callNames[c.id] = nm;
        let args = c.function?.arguments ?? c.arguments ?? {};
        if (typeof args === "string") { try { args = JSON.parse(args || "{}"); } catch (_) {} }
        calls.push(`<tool_call>${JSON.stringify({ name: nm, arguments: args })}</tool_call>`);
      }
      const all = [t, ...calls].filter(Boolean).join("\n");
      if (all) lines.push(`Asistente: ${all}`);
    } else if (m.role === "user") {
      if (Array.isArray(m.content)) {
        for (const b of m.content) {
          if (b.type === "text" || b.type === "input_text") lines.push(`Usuario: ${b.text || ""}`);
          else if (b.type === "tool_result") {
            const content = Array.isArray(b.content) ? b.content.map((x) => x.text || "").join("\n") : ocStr(b.content);
            lines.push(`Usuario: <tool_result id="${b.tool_use_id || ""}" name="${callNames[b.tool_use_id] || ""}">\n${content}\n</tool_result>`);
          } else { const img = imageDataOf(b); if (img) files.push(img); }
        }
      } else {
        lines.push(`Usuario: ${textOf(m)}`);
      }
    }
  }
  return { system, prompt: lines.join("\n\n") || "(mensaje vacio)", files };
}
function ocParseToolCalls(text, defs) {
  const names = new Set(defs.map((d) => d.name));
  const calls = [];
  const tryAdd = (raw) => {
    let j;
    try { j = JSON.parse(raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/```$/, "").trim()); } catch (_) { return false; }
    const list = Array.isArray(j) ? j : [j];
    let ok = false;
    for (const c of list) {
      const nm = c?.name || c?.function?.name || c?.tool;
      if (!nm || !names.has(nm)) continue;
      let args = c.arguments ?? c.function?.arguments ?? c.parameters ?? c.input ?? {};
      if (typeof args === "string") { try { args = JSON.parse(args); } catch (_) {} }
      calls.push({ name: nm, args });
      ok = true;
    }
    return ok;
  };
  let rest = text;
  const re = /<tool_call>([\s\S]*?)(?:<\/tool_call>|$)/g;
  let m;
  let found = false;
  while ((m = re.exec(text))) { if (tryAdd(m[1])) found = true; }
  if (found) rest = text.slice(0, text.indexOf("<tool_call>"));
  if (!found) {
    // Fallback: bloque ```json {...}``` o JSON suelto que nombre una herramienta conocida.
    const fence = text.match(/```(?:json)?\s*([\[{][\s\S]*?[\]}])\s*```/);
    if (fence && tryAdd(fence[1])) { found = true; rest = text.slice(0, fence.index); }
    else if (/^\s*[\[{]/.test(text) && tryAdd(text)) { found = true; rest = ""; }
  }
  return {
    content: rest.trim(),
    toolCalls: calls.map((c, i) => ({
      id: `call_${Date.now().toString(36)}${i}${Math.random().toString(36).slice(2, 8)}`,
      type: "function",
      function: { name: c.name, arguments: typeof c.args === "string" ? c.args : JSON.stringify(c.args ?? {}) },
    })),
  };
}
async function serveCall(path, method, body) {
  const sep = path.includes("?") ? "&" : "?";
  const r = await fetch(SERVE + path + sep + "directory=" + encodeURIComponent(OC_SANDBOX), {
    method,
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const t = await r.text();
  let j;
  try { j = JSON.parse(t); } catch { j = { raw: t }; }
  if (!r.ok) throw new Error(`serve ${method} ${path} -> ${r.status}: ${t.slice(0, 200)}`);
  return j;
}
async function handleOcserve(req, res, rawBody) {
  let body;
  try { body = JSON.parse(rawBody); } catch {
    res.writeHead(400); res.end('{"error":"bad json"}'); return;
  }
  let model = String(body.model || "");
  if (model.startsWith("opencode/")) model = model.slice("opencode/".length);
  const { system, prompt, files } = flattenOc(body.messages);
  const defs = body.tool_choice === "none" ? [] : ocToolDefs(body);
  const sysAll = [system, defs.length ? ocToolSystem(defs, body.tool_choice) : ""].filter(Boolean).join("\n\n");
  let sid = null;
  try {
    const sess = await serveCall("/session", "POST", { title: `proxy:${model}` });
    sid = sess.id;
    const msgBody = {
      model: { providerID: "opencode", modelID: model },
      tools: OC_BUILTIN_TOOLS,
      parts: [
        { type: "text", text: prompt },
        ...(files || []).map((url, i) => ({
          type: "file",
          mime: url.match(/^data:([^;]+)/)?.[1] || "image/png",
          filename: `img${i}.png`,
          url,
        })),
      ],
    };
    if (sysAll) msgBody.system = sysAll;
    // opencode serve reintenta indefinidamente cuando Zen devuelve FreeUsageLimitError; se detecta y se corta con 429.
    let watchTimer = null;
    const limitWatch = new Promise((_, reject) => {
      watchTimer = setInterval(async () => {
        try {
          const st = (await serveCall("/session/status", "GET"))[sid];
          if (st?.type === "retry" && (st.action?.reason === "free_tier_limit" || /free usage/i.test(st.message || ""))) {
            clearInterval(watchTimer);
            serveCall(`/session/${sid}/abort`, "POST").catch(() => {});
            const until = st.next ? new Date(st.next).toISOString() : "?";
            const err = new Error(`OpenCode Zen free usage limit reached (retry after ${until}): ${st.message || ""}`);
            err.status = 429;
            reject(err);
          }
        } catch (_) {}
      }, 2000);
    });
    let out;
    try { out = await Promise.race([serveCall(`/session/${sid}/message`, "POST", msgBody), limitWatch]); }
    finally { clearInterval(watchTimer); }
    if (out.info?.error) throw new Error(`opencode: ${JSON.stringify(out.info.error).slice(0, 300)}`);
    const parts = Array.isArray(out.parts) ? out.parts : [];
    const text = parts.filter((p) => p.type === "text").map((p) => p.text || "").join("").trim();
    const parsed = defs.length ? ocParseToolCalls(text, defs) : { content: text, toolCalls: [] };
    const hasTools = parsed.toolCalls.length > 0;
    const tokens = out.info?.tokens || {};
    const ocId = out.info?.id || `chatcmpl-${Date.now()}`;
    const ocCreated = Math.floor(Date.now() / 1000);
    const ocFinish = hasTools ? "tool_calls" : (out.info?.finish === "length" ? "length" : "stop");
    const ocUsage = { prompt_tokens: tokens.input || 0, completion_tokens: tokens.output || 0, total_tokens: tokens.total || ((tokens.input || 0) + (tokens.output || 0)) };
    if (body.stream === true) {
      // La sesion de opencode serve responde completa; se emula SSE de chat.completion.chunk.
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
      const sse = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
      const base = { id: ocId, object: "chat.completion.chunk", created: ocCreated, model: body.model };
      sse({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: parsed.content || (hasTools ? null : "") }, finish_reason: null }] });
      parsed.toolCalls.forEach((tc, i) => {
        sse({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: i, id: tc.id, type: "function", function: { name: tc.function.name, arguments: "" } }] }, finish_reason: null }] });
        sse({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: i, function: { arguments: tc.function.arguments } }] }, finish_reason: null }] });
      });
      sse({ ...base, choices: [{ index: 0, delta: {}, finish_reason: ocFinish }] });
      if (body.stream_options?.include_usage) sse({ ...base, choices: [], usage: ocUsage });
      res.write("data: [DONE]\n\n");
      res.end();
    } else {
      const message = { role: "assistant", content: parsed.content || (hasTools ? null : "") };
      if (hasTools) message.tool_calls = parsed.toolCalls;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        id: ocId,
        object: "chat.completion",
        created: ocCreated,
        model: body.model,
        choices: [{ index: 0, message, finish_reason: ocFinish }],
        usage: ocUsage,
      }));
    }
  } catch (e) {
    log("OCSERVE ERROR:", String(e).slice(0, 300));
    if (!res.headersSent) res.writeHead(e.status || 502, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { message: String(e.message || e).slice(0, 400), type: e.status === 429 ? "rate_limit_error" : "upstream_error" } }));
  } finally {
    if (sid) serveCall(`/session/${sid}`, "DELETE").catch(() => {});
  }
}

// ---------- Codex (codex-bridge.js: Messages -> Responses :8787) ----------
function toInputCx(messages) {
  const input = [];
  if (!Array.isArray(messages)) return input;
  for (const m of messages) {
    if (!m || typeof m.role !== "string") continue;
    if (m.role === "assistant" && Array.isArray(m.content)) {
      for (const b of m.content) {
        if (b.type === "text" && typeof b.text === "string" && b.text) {
          input.push({ type: "message", role: "assistant", content: [{ type: "output_text", text: b.text }] });
        } else if (b.type === "tool_use") {
          input.push({
            type: "function_call",
            call_id: String(b.id || "call_x"),
            name: String(b.name || "tool"),
            arguments: typeof b.input === "string" ? b.input : JSON.stringify(b.input || {}),
          });
        }
      }
      continue;
    }
    if (m.role === "user" && Array.isArray(m.content)) {
      for (const b of m.content) {
        if (b.type === "text" && typeof b.text === "string") {
          input.push({ type: "message", role: "user", content: [{ type: "input_text", text: b.text }] });
        } else if (b.type === "tool_result") {
          input.push({
            type: "function_call_output",
            call_id: String(b.tool_use_id || "call_x"),
            output: typeof b.content === "string" ? b.content : JSON.stringify(b.content ?? ""),
          });
        } else if (b.type === "image") {
          const url = b.source?.url || (b.source?.data ? `data:${b.source.media_type || "image/png"};base64,${b.source.data}` : null);
          if (url) input.push({ type: "message", role: "user", content: [{ type: "input_image", image_url: url }] });
        }
      }
      continue;
    }
    if (typeof m.content === "string") {
      if (m.role === "tool") {
        input.push({
          type: "function_call_output",
          call_id: String(m.tool_call_id || "call_x"),
          output: m.content,
        });
        continue;
      }
      const contentType = m.role === "assistant" ? "output_text" : "input_text";
      input.push({ type: "message", role: m.role, content: [{ type: contentType, text: m.content }] });
    }
  }
  return input;
}
function normalizeCodexResponsesInput(input) {
  if (!Array.isArray(input)) return input;
  return input.map(item => {
    if (!item || item.type !== "message" || item.role !== "assistant" || !Array.isArray(item.content)) return item;
    return {
      ...item,
      content: item.content.map(part => part?.type === "input_text"
        ? { ...part, type: "output_text" }
        : part),
    };
  });
}

function toToolsCx(tools) {
  return (tools || []).filter(t => t && typeof t.name === "string").map(t => ({
    type: "function",
    name: t.name,
    description: t.description || "",
    parameters: t.input_schema || { type: "object", additionalProperties: true },
  }));
}
// ---------- Claude Code -> modelos gratuitos de OpenCode (Anthropic Messages -> opencode serve) ----------
function isOcFreeModel(m) {
  let id = String(m || "");
  if (id.startsWith("opencode/")) id = id.slice("opencode/".length);
  return OPENCODE_FREE_MODELS.includes(id);
}
async function handleOcAnthropicMessages(req, res, rawBody) {
  let body;
  try { body = JSON.parse(rawBody); } catch {
    res.writeHead(400, { "Content-Type": "application/json" }); res.end('{"type":"error","error":{"type":"invalid_request_error","message":"bad json"}}'); return;
  }
  const stream = body.stream === true;
  const msgs = [];
  if (body.system) {
    const sys = Array.isArray(body.system) ? body.system.map((s) => s.text || "").join("\n") : String(body.system);
    if (sys) msgs.push({ role: "system", content: sys });
  }
  for (const m of Array.isArray(body.messages) ? body.messages : []) msgs.push(m);
  const oaBody = JSON.stringify({ model: body.model, messages: msgs, tools: Array.isArray(body.tools) ? body.tools : [], tool_choice: body.tool_choice, stream: false });
  let status = 200;
  const chunks = [];
  const fake = {
    headersSent: false,
    writeHead(code) { status = code; this.headersSent = true; return this; },
    write(c) { if (c) chunks.push(String(c)); return true; },
    end(c) { if (c) chunks.push(String(c)); return this; },
  };
  try {
    await ensureChild(CHILDREN.opencode);
    await handleOcserve(req, fake, oaBody);
  } catch (e) {
    status = 502; chunks.push(JSON.stringify({ error: { message: String(e.message || e).slice(0, 300) } }));
  }
  let j = {};
  try { j = JSON.parse(chunks.join("")); } catch (_) { j = { raw: chunks.join("").slice(0, 300) }; }
  if (status !== 200 || j.error) {
    const msg = j.error?.message || JSON.stringify(j).slice(0, 400);
    log("OCFREE(claude) " + status + " " + body.model + ":", String(msg).slice(0, 300));
    res.writeHead(status === 200 ? 502 : status, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ type: "error", error: { type: status === 429 ? "rate_limit_error" : "api_error", message: String(msg) } }));
    return;
  }
  const choice = j.choices?.[0] || {};
  const message = choice.message || {};
  const content = [];
  if (message.content) content.push({ type: "text", text: message.content });
  for (const tc of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
    let input = {};
    try { input = JSON.parse(tc.function?.arguments || "{}"); } catch (_) {}
    content.push({ type: "tool_use", id: tc.id || ("toolu_" + Date.now()), name: tc.function?.name, input });
  }
  if (!content.length) content.push({ type: "text", text: "" });
  const hasTools = content.some((c) => c.type === "tool_use");
  const stop = hasTools ? "tool_use" : (choice.finish_reason === "length" ? "max_tokens" : "end_turn");
  const u = j.usage || {};
  const respJson = {
    id: j.id || ("msg_" + Date.now()), type: "message", role: "assistant", model: body.model,
    content, stop_reason: stop, stop_sequence: null,
    usage: { input_tokens: u.prompt_tokens || 0, output_tokens: u.completion_tokens || 0 },
  };
  if (stream) {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
    const send = (event, data) => res.write("event: " + event + "\ndata: " + JSON.stringify(data) + "\n\n");
    send("message_start", { type: "message_start", message: { ...respJson, content: [], usage: { input_tokens: respJson.usage.input_tokens, output_tokens: 0 } } });
    let cidx = 0;
    for (const b of content) {
      if (b.type === "text") {
        send("content_block_start", { type: "content_block_start", index: cidx, content_block: { type: "text", text: "" } });
        send("content_block_delta", { type: "content_block_delta", index: cidx, delta: { type: "text_delta", text: b.text } });
      } else {
        send("content_block_start", { type: "content_block_start", index: cidx, content_block: { type: "tool_use", id: b.id, name: b.name, input: {} } });
        send("content_block_delta", { type: "content_block_delta", index: cidx, delta: { type: "input_json_delta", partial_json: JSON.stringify(b.input) } });
      }
      send("content_block_stop", { type: "content_block_stop", index: cidx });
      cidx++;
    }
    send("message_delta", { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: respJson.usage.output_tokens } });
    send("message_stop", { type: "message_stop" });
    res.end();
  } else {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(respJson));
  }
}

// ---------- Claude Code -> SandBase / SubQ (Anthropic Messages -> OpenAI chat completions) ----------
function anthText(c) {
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((b) => (typeof b === "string" ? b : b?.type === "text" ? b.text || "" : "")).filter(Boolean).join("\n");
  return c == null ? "" : JSON.stringify(c);
}
function anthToOpenAI(body, model) {
  const messages = [];
  const sys = anthText(body.system);
  if (sys) messages.push({ role: "system", content: sys });
  for (const m of Array.isArray(body.messages) ? body.messages : []) {
    if (typeof m.content === "string" || !Array.isArray(m.content)) {
      messages.push({ role: m.role, content: typeof m.content === "string" ? m.content : anthText(m.content) });
      continue;
    }
    if (m.role === "assistant") {
      const texts = [];
      const toolCalls = [];
      for (const b of m.content) {
        if (b.type === "text") texts.push(b.text || "");
        else if (b.type === "tool_use") toolCalls.push({ id: b.id, type: "function", function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) } });
      }
      const msg = { role: "assistant", content: texts.join("\n") || (toolCalls.length ? null : "") };
      if (toolCalls.length) msg.tool_calls = toolCalls;
      messages.push(msg);
    } else {
      let pending = [];
      const flush = () => { if (pending.length) { messages.push({ role: "user", content: pending.length === 1 && pending[0].type === "text" ? pending[0].text : pending }); pending = []; } };
      for (const b of m.content) {
        if (b.type === "tool_result") {
          flush();
          let c = b.content;
          if (Array.isArray(c)) c = c.map((x) => (x.type === "text" ? x.text || "" : x.type === "image" ? "[imagen]" : "")).join("\n");
          else if (typeof c !== "string") c = c == null ? "" : JSON.stringify(c);
          if (b.is_error) c = "[error] " + c;
          messages.push({ role: "tool", tool_call_id: b.tool_use_id, content: c });
        } else if (b.type === "text") pending.push({ type: "text", text: b.text || "" });
        else if (b.type === "image") {
          const url = b.source?.type === "base64" ? `data:${b.source.media_type || "image/png"};base64,${b.source.data}` : b.source?.url;
          if (url) pending.push({ type: "image_url", image_url: { url } });
        }
      }
      flush();
    }
  }
  const out = { model, messages, stream: false };
  const tools = (Array.isArray(body.tools) ? body.tools : []).filter((t) => t && t.name && !t.type?.startsWith?.("web_search"));
  if (tools.length) out.tools = tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description || "", parameters: t.input_schema || { type: "object", properties: {} } } }));
  const tc = body.tool_choice;
  if (tc && tools.length) {
    if (tc.type === "auto") out.tool_choice = "auto";
    else if (tc.type === "any") out.tool_choice = "required";
    else if (tc.type === "none") out.tool_choice = "none";
    else if (tc.type === "tool" && tc.name) out.tool_choice = { type: "function", function: { name: tc.name } };
  }
  if (body.max_tokens) out.max_tokens = body.max_tokens;
  if (typeof body.temperature === "number") out.temperature = body.temperature;
  if (typeof body.top_p === "number") out.top_p = body.top_p;
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length) out.stop = body.stop_sequences;
  return out;
}
async function handleRemoteAnthropicMessages(req, res, rawBody, target) {
  const errOut = (status, type, message) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ type: "error", error: { type, message: String(message).slice(0, 600) } }));
  };
  let body;
  try { body = JSON.parse(rawBody); } catch { return errOut(400, "invalid_request_error", "bad json"); }
  const apiKey = target.key();
  if (!apiKey) return errOut(503, "api_error", `${target.tag}: API key not configured`);
  const stream = body.stream === true;
  let status = 0, text = "";
  try {
    const u = await fetch(target.base + "/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(anthToOpenAI(body, target.model)),
      signal: AbortSignal.timeout(600000),
    });
    status = u.status;
    text = await u.text();
  } catch (e) {
    log(`${target.tag}(claude) FETCH-ERROR ${body.model}:`, String(e).slice(0, 200));
    return errOut(502, "api_error", String(e.message || e));
  }
  let j = {};
  try { j = JSON.parse(text); } catch (_) { j = { raw: text.slice(0, 300) }; }
  if (status !== 200 || j.error || !Array.isArray(j.choices)) {
    const msg = j.error?.message || j.error || text.slice(0, 400);
    log(`${target.tag}(claude) ${status} ${body.model}:`, String(typeof msg === "string" ? msg : JSON.stringify(msg)).slice(0, 300));
    return errOut(status >= 400 ? status : 502, status === 429 ? "rate_limit_error" : "api_error", typeof msg === "string" ? msg : JSON.stringify(msg));
  }
  const choice = j.choices[0] || {};
  const message = choice.message || {};
  const content = [];
  const txt = typeof message.content === "string" ? message.content : anthText(message.content);
  if (txt) content.push({ type: "text", text: txt });
  for (const t of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
    let input = {};
    try { input = JSON.parse(t.function?.arguments || "{}"); } catch (_) { input = { _raw: t.function?.arguments }; }
    content.push({ type: "tool_use", id: t.id || ("toolu_" + Date.now()), name: t.function?.name, input });
  }
  if (!content.length) content.push({ type: "text", text: "" });
  const hasTools = content.some((c) => c.type === "tool_use");
  const stop = hasTools ? "tool_use" : (choice.finish_reason === "length" ? "max_tokens" : "end_turn");
  const usage = j.usage || {};
  const respJson = {
    id: j.id || ("msg_" + Date.now()), type: "message", role: "assistant", model: body.model,
    content, stop_reason: stop, stop_sequence: null,
    usage: { input_tokens: usage.prompt_tokens || 0, output_tokens: usage.completion_tokens || 0 },
  };
  if (!stream) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(respJson));
    return;
  }
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
  const send = (event, data) => res.write("event: " + event + "\ndata: " + JSON.stringify(data) + "\n\n");
  send("message_start", { type: "message_start", message: { ...respJson, content: [], usage: { input_tokens: respJson.usage.input_tokens, output_tokens: 0 } } });
  content.forEach((b, i) => {
    if (b.type === "text") {
      send("content_block_start", { type: "content_block_start", index: i, content_block: { type: "text", text: "" } });
      send("content_block_delta", { type: "content_block_delta", index: i, delta: { type: "text_delta", text: b.text } });
    } else {
      send("content_block_start", { type: "content_block_start", index: i, content_block: { type: "tool_use", id: b.id, name: b.name, input: {} } });
      send("content_block_delta", { type: "content_block_delta", index: i, delta: { type: "input_json_delta", partial_json: JSON.stringify(b.input) } });
    }
    send("content_block_stop", { type: "content_block_stop", index: i });
  });
  send("message_delta", { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: respJson.usage.output_tokens } });
  send("message_stop", { type: "message_stop" });
  res.end();
}

async function handleNativeAnthropicPassthrough(req, res, rawBody, target) {
  const errOut = (status, type, message) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ type: "error", error: { type, message: String(message).slice(0, 600) } }));
  };
  let body;
  try { body = JSON.parse(rawBody); } catch { return errOut(400, "invalid_request_error", "bad json"); }
  const apiKey = target.key();
  if (!apiKey) return errOut(503, "api_error", target.tag + ": API key not configured");
  body.model = target.model;
  const headers = {
    "Content-Type": "application/json",
    "x-api-key": apiKey,
    "anthropic-version": req.headers["anthropic-version"] || "2023-06-01",
  };
  if (req.headers["anthropic-beta"]) headers["anthropic-beta"] = req.headers["anthropic-beta"];
  try {
    const u = await fetch(target.base + "/v1/messages", {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(600000),
    });
    const ct = u.headers.get("content-type") || "application/json";
    res.writeHead(u.status, { "Content-Type": ct });
    if (!u.body) return res.end();
    for await (const chunk of u.body) res.write(chunk);
    res.end();
  } catch (e) {
    log(target.tag + "(anthropic-passthrough) ERROR " + target.model + ":", String(e).slice(0, 200));
    if (!res.headersSent) errOut(502, "api_error", String(e.message || e));
    else res.end();
  }
}
async function handleCodexMessages(req, res, rawBody) {
  let body;
  try { body = JSON.parse(rawBody); } catch {
    res.writeHead(400); res.end('{"error":"bad json"}'); return;
  }
  const stream = body.stream === true;
  const upBody = { model: body.model, input: toInputCx(body.messages), tools: toToolsCx(body.tools) };
  if (body.system) {
    upBody.instructions = Array.isArray(body.system)
      ? body.system.map(s => s.text || "").join("\n")
      : String(body.system);
  }
  if (body.max_tokens) upBody.max_output_tokens = body.max_tokens;
  if (body.temperature !== undefined) upBody.temperature = body.temperature;
  if (body.tool_choice) {
    if (body.tool_choice.type === "tool") upBody.tool_choice = { type: "function", name: body.tool_choice.name };
    else upBody.tool_choice = "auto";
  }
  const auth = req.headers.authorization || req.headers["x-api-key"] || "";
  const authHeader = String(auth).startsWith("Bearer ") ? String(auth) : `Bearer ${auth}`;
  try {
    const upstream = await fetch("http://127.0.0.1:8787/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: authHeader },
      body: JSON.stringify(upBody),
    });
    const r = await upstream.json();
    if (!upstream.ok) {
      log(`CODEX UPSTREAM ${upstream.status} ${body.model}:`, JSON.stringify(r).slice(0, 300));
      res.writeHead(upstream.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "api_error", message: JSON.stringify(r).slice(0, 500) } }));
      return;
    }
    const out = r.output || [];
    const content = [];
    let idx = 0;
    for (const o of out) {
      if (o.type === "message") {
        for (const c of o.content || []) {
          if (c.type === "output_text" && c.text) content.push({ type: "text", text: c.text });
        }
      } else if (o.type === "function_call") {
        let input = {};
        try { input = JSON.parse(o.arguments || "{}"); } catch {}
        content.push({ type: "tool_use", id: o.call_id || `call_${idx}`, name: o.name, input });
        idx++;
      }
    }
    if (!content.length) content.push({ type: "text", text: "" });
    const stop = out.some(o => o.type === "function_call") ? "tool_use" : (r.status === "incomplete" ? "max_tokens" : "end_turn");
    const u = r.usage || {};
    const respJson = {
      id: r.id || `msg_${Date.now()}`, type: "message", role: "assistant", model: body.model,
      content, stop_reason: stop, stop_sequence: null,
      usage: { input_tokens: u.input_tokens || 0, output_tokens: u.output_tokens || 0 },
    };
    if (stream) {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
      const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      send("message_start", { type: "message_start", message: { ...respJson, content: [], usage: { input_tokens: 0, output_tokens: 0 } } });
      let cidx = 0;
      for (const b of content) {
        if (b.type === "text") {
          send("content_block_start", { type: "content_block_start", index: cidx, content_block: { type: "text", text: "" } });
          send("content_block_delta", { type: "content_block_delta", index: cidx, delta: { type: "text_delta", text: b.text } });
          send("content_block_stop", { type: "content_block_stop", index: cidx });
        } else if (b.type === "tool_use") {
          send("content_block_start", { type: "content_block_start", index: cidx, content_block: { type: "tool_use", id: b.id, name: b.name, input: {} } });
          send("content_block_delta", { type: "content_block_delta", index: cidx, delta: { type: "input_json_delta", partial_json: JSON.stringify(b.input) } });
          send("content_block_stop", { type: "content_block_stop", index: cidx });
        }
        cidx++;
      }
      send("message_delta", { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: respJson.usage.output_tokens } });
      send("message_stop", { type: "message_stop" });
      res.end();
    } else {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(respJson));
    }
  } catch (e) {
    log("CODEX PROXY-ERROR:", String(e).slice(0, 200));
    res.writeHead(502); res.end(JSON.stringify({ error: "bridge failed" }));
  }
}
function normalizeDeepSeekMessages(messages) {
  const normalized = [];
  let pendingImages = [];
  function flushImages() {
    if (pendingImages.length === 0) return;
    normalized.push({ role: "user", content: pendingImages });
    pendingImages = [];
  }
  for (const message of messages) {
    if (message.role !== "tool") flushImages();
    if (message.role !== "tool" || !Array.isArray(message.content)) {
      normalized.push(message);
      continue;
    }
    const images = message.content.filter(part => part.type === "image_url");
    if (images.length === 0) { normalized.push(message); continue; }
    const content = message.content
      .filter(part => part.type !== "image_url")
      .map(part => part.type === "text" ? part.text : JSON.stringify(part))
      .join("\n");
    normalized.push({ ...message, content });
    pendingImages.push({ type: "text", text: `Images returned by tool call ${message.tool_call_id}:` }, ...images);
  }
  flushImages();
  return normalized;
}

// La suscripción Grok se consume vía el forwarder OAuth local del codex-router
// (:4208). La clave interna vive a nivel de máquina; el proxy la inyecta y los
// clientes (Auton, Grok Build) usan una clave local cualquiera.
const GROK_INTERNAL_SECRET = (() => {
  try {
    return fs.readFileSync(process.env.GROK_INTERNAL_SECRET_FILE || require("node:path").join(process.env.USERPROFILE || process.env.HOME || "", ".codex", "codex-router", "internal-secret"), "utf8").trim();
  } catch (_) { return ""; }
})();
const GROK_MODELS = ["grok-4.7", "grok-4.6", "grok-4.5"];
const OPENCODE_FREE_MODELS = [
  "big-pickle", "deepseek-v4.1-flash-free", "flint-v1.1-free", "hy4-flash-free", "iceman-free", "mimo-v2.6-flash-free", "muse-ember-1.1-free", "nemotron-3.5-lightning-free", "nemotron-3.5-super-vl-free", "subq-savant-1.4-free",
];

const STATIC_ROUTES = {
  "/opencode": "https://opencode.ai/zen/go/v1",
  "/opencode-messages": "https://opencode.ai/zen/go",
  "/cavoti": "https://cavoti.com/v1",
  "/runcrate": "https://api.runcrate.ai/v1",
  "/nebius": "https://api.tokenfactory.nebius.com/v1",
  "/xpl": "https://api.experientiallabs.ai",
  "/sandbase": "https://api.sandbase.ai",
  "/subq": "https://api.subq.ai",
  "/laxgate": "https://console.laxgate.com",
  "/grok": "http://127.0.0.1:4208",
};

function getRoute(url) {
  for (const [prefix, target] of Object.entries(STATIC_ROUTES)) {
    if (url.startsWith(prefix + "/") || url === prefix) return { target, stripped: url.slice(prefix.length) || "/" };
  }
  return null;
}

const reasoningStore = new Map();
function storeKey(content) {
  if (!content) return null;
  const s = typeof content === "string" ? content : JSON.stringify(content);
  return s.slice(0, 200);
}
function stripAndInject(messages) {
  return messages.map(msg => {
    const { model_id, ...rest } = msg;
    if (rest.role === "assistant" && !rest.reasoning_content) {
      const key = storeKey(rest.content);
      if (key && reasoningStore.has(key)) rest.reasoning_content = reasoningStore.get(key);
    }
    return rest;
  });
}

function forwardStatic(req, res, rawBody) {
  const route = getRoute(req.url);
  if (!route) { res.writeHead(404); res.end(JSON.stringify({ error: "No route matched" })); return; }
  let payload = rawBody;
  const ct = req.headers["content-type"] ?? "";
  if (ct.includes("application/json") && payload.length > 0) {
    try {
      const data = JSON.parse(payload.toString());
      if (Array.isArray(data.messages)) data.messages = stripAndInject(data.messages);
      if (req.url.startsWith("/runcrate") || req.url.startsWith("/nebius")) {
        data.reasoning_effort = "max";
      }
      if (req.url.startsWith("/sandbase") && typeof data.model === "string") {
        if (SANDBASE_ALIASES[data.model]) data.model = SANDBASE_ALIASES[data.model];
        else if (data.model.startsWith("sandbase/")) data.model = data.model.slice(9);
      }
      if (req.url.startsWith("/laxgate") && typeof data.model === "string") {
        if (data.model.startsWith("laxgate-") || data.model.startsWith("laxgate/")) data.model = data.model.slice(8);
      }
      payload = Buffer.from(JSON.stringify(data));
    } catch (_) {}
  }
  const targetUrl = new URL(route.target + route.stripped);
  const headers = { ...req.headers };
  headers["host"] = targetUrl.hostname;
  headers["content-length"] = payload.length;
  delete headers["connection"];
  if (req.url.startsWith("/opencode")) headers["x-opencode-session"] ||= "deepseek-harness";
  if (req.url.startsWith("/runcrate") || req.url.startsWith("/nebius") || req.url.startsWith("/xpl") || req.url.startsWith("/sandbase") || req.url.startsWith("/subq") || req.url.startsWith("/laxgate")) {
    const apiKey = req.url.startsWith("/nebius")
      ? getNebiusApiKey()
      : req.url.startsWith("/xpl")
        ? getXplApiKey()
        : req.url.startsWith("/sandbase")
          ? getSandbaseApiKey()
          : req.url.startsWith("/subq")
            ? getSubqApiKey()
            : req.url.startsWith("/laxgate")
              ? getLaxgateApiKey()
              : getRuncrateApiKey();
    if (!apiKey) {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Provider API key not configured" } }));
      return;
    }
    headers["authorization"] = `Bearer ${apiKey}`;
    if (req.url.startsWith("/laxgate") && (req.url.includes("/messages") || req.headers["x-api-key"])) headers["x-api-key"] = apiKey;
  }
  if (req.url.startsWith("/grok") && GROK_INTERNAL_SECRET) headers["authorization"] = `Bearer ${GROK_INTERNAL_SECRET}`;
  const options = {
    hostname: targetUrl.hostname,
    port: targetUrl.port || (targetUrl.protocol === "https:" ? 443 : 80),
    path: targetUrl.pathname + (targetUrl.search ?? ""),
    method: req.method,
    headers,
  };
  const proto = targetUrl.protocol === "https:" ? https : http;
  const filterProv = (req.method === "GET" && /\/models\/?(\?|$)/.test(req.url))
    ? (["sandbase", "subq", "laxgate", "xpl", "opencode", "runcrate", "nebius", "cavoti"].find((x) => req.url.startsWith("/" + x + "/")) || null)
    : null;
  const proxyReq = proto.request(options, proxyRes => {
    if (filterProv && proxyRes.statusCode === 200) {
      const chunks = [];
      proxyRes.on("data", (c) => chunks.push(c));
      proxyRes.on("end", () => {
        let buf = Buffer.concat(chunks);
        const enc = String(proxyRes.headers["content-encoding"] || "").toLowerCase();
        try {
          if (enc === "gzip") buf = zlib.gunzipSync(buf);
          else if (enc === "deflate") buf = zlib.inflateSync(buf);
          else if (enc === "br") buf = zlib.brotliDecompressSync(buf);
          const j = JSON.parse(buf.toString("utf8"));
          if (Array.isArray(j.data)) {
            j.data = proxyControl.filterModelsList(filterProv === "opencode" ? "opencode-free" : filterProv, j.data);
            buf = Buffer.from(JSON.stringify(j), "utf8");
          }
          const h = { ...proxyRes.headers };
          delete h["content-encoding"]; delete h["transfer-encoding"]; delete h["content-length"];
          h["content-length"] = buf.length;
          res.writeHead(200, h);
          res.end(buf);
        } catch (_) {
          const raw = Buffer.concat(chunks);
          res.writeHead(proxyRes.statusCode, proxyRes.headers);
          res.end(raw);
        }
      });
      return;
    }
    res.writeHead(proxyRes.statusCode, proxyRes.headers);
    proxyRes.pipe(res);
  });
  proxyReq.on("error", err => {
    if (!res.headersSent) { res.writeHead(502); res.end(JSON.stringify({ error: { message: err.message } })); }
  });
  proxyReq.write(payload);
  proxyReq.end();
}


// ---------- Servicios hijos bajo demanda (un solo proceso residente: este) ----------
// codex-proxy (:8787, Python + curl_cffi: impersonacion TLS + OAuth ChatGPT) y opencode serve (:4096)
// se arrancan en la primera peticion que los necesita y se paran tras CHILD_IDLE_MS sin uso.
const CHILD_IDLE_MS = Number(process.env.UNIFIED_CHILD_IDLE_MS || 10 * 60 * 1000);
const CHILD_STALE_MS = Number(process.env.UNIFIED_CHILD_STALE_MS || 30 * 60 * 1000);
const HOME_DIR = process.env.USERPROFILE || process.env.HOME || "";
function portOpen(port) {
  return new Promise((resolve) => {
    const s = net.connect({ host: "127.0.0.1", port });
    s.setTimeout(800);
    s.once("connect", () => { s.destroy(); resolve(true); });
    s.once("timeout", () => { s.destroy(); resolve(false); });
    s.once("error", () => resolve(false));
  });
}
function listeningPid(port) {
  try {
    const out = execSync("netstat -ano -p TCP", { encoding: "utf8", windowsHide: true });
    for (const line of out.split(/\r?\n/)) {
      const m = line.trim().split(/\s+/);
      if (m.length >= 5 && m[3] === "LISTENING" && (m[1] === `127.0.0.1:${port}` || m[1] === `0.0.0.0:${port}`)) return Number(m[4]);
    }
  } catch (_) {}
  return null;
}
function imageOf(pid) {
  try { return execSync(`tasklist /FI "PID eq ${pid}" /FO CSV /NH`, { encoding: "utf8", windowsHide: true }).toLowerCase(); } catch (_) { return ""; }
}
const CHILDREN = {
  codex: {
    name: "codex-proxy", port: 8787, images: ["python", "codex-proxy"],
    cmd: `${HOME_DIR}\\.codex-proxy-venv\\Scripts\\codex-proxy.exe`, args: ["serve", "--host", "127.0.0.1", "--port", "8787"],
    cwd: `${HOME_DIR}\\.codex-proxy-src`,
    env: () => { try { return { CODEX_PROXY_API_KEY: fs.readFileSync(`${HOME_DIR}\\.codex-proxy-data\\client-key.txt`, "utf8").trim() }; } catch (_) { return {}; } },
    log: `${HOME_DIR}\\.codex-proxy-data\\proxy.child.log`,
    lastUse: Date.now(), active: 0, starting: null,
    alwaysOn: true, // codex-proxy siempre encendido bajo unified-proxy (sin idle-stop, se relanza si cae)
  },
  opencode: {
    name: "opencode-serve", port: 4096, images: ["opencode"],
    cmd: `${process.env.APPDATA || HOME_DIR + "\\AppData\\Roaming"}\\npm\\node_modules\\opencode-ai\\bin\\opencode.exe`, args: ["serve", "--port", "4096", "--hostname", "127.0.0.1"],
    cwd: HOME_DIR, env: () => ({}),
    log: `${DIR}\\opencode-serve.child.log`,
    lastUse: Date.now(), active: 0, starting: null,
  },
};
async function ensureChild(c) {
  c.lastUse = Date.now();
  if (await portOpen(c.port)) return;
  if (!c.starting) {
    c.starting = (async () => {
      log(`CHILD start ${c.name}`);
      const out = fs.openSync(c.log, "a");
      const p = spawn(c.cmd, c.args, { cwd: c.cwd, env: { ...process.env, ...c.env() }, stdio: ["ignore", out, out], windowsHide: true, detached: false });
      p.on("exit", (code) => log(`CHILD exit ${c.name} code=${code}`));
      for (let i = 0; i < 120; i++) {
        if (await portOpen(c.port)) return;
        await new Promise((r) => setTimeout(r, 250));
      }
      throw new Error(`${c.name} no arranco en :${c.port}`);
    })().finally(() => { c.starting = null; });
  }
  await c.starting;
}
function trackChild(c, res, what) {
  c.active++; c.lastUse = Date.now();
  const tag = `${what || "?"} @${new Date().toISOString()}`;
  (c.inflight ||= new Map()).set(tag, Date.now());
  res.once("close", () => { c.active = Math.max(0, c.active - 1); c.lastUse = Date.now(); c.inflight.delete(tag); });
}
let serverRef = null;
const proxyControl = createProxyControl({
  DIR, PORT, CHILDREN, ensureChild, listeningPid, imageOf, listKiroCliModels,
  GROK_MODELS, OPENCODE_FREE_MODELS, SANDBASE_ALIASES, LAXGATE_NATIVE_ANTHROPIC,
  log, getServer: () => serverRef,
});
setInterval(() => {
  for (const [k, c] of Object.entries(CHILDREN)) {
    if (c.alwaysOn) {
      const enabled = k === "codex" ? proxyControl.isProviderEnabled("codex") : true;
      if (enabled && !c.manuallyStopped && !listeningPid(c.port) && !c.starting) ensureChild(c).catch((e) => log(`CHILD-ERROR restart ${c.name}:`, String(e).slice(0, 200)));
      continue;
    }
    // peticiones colgadas mas de CHILD_STALE_MS no cuentan como uso (evita que un cliente colgado lo mantenga vivo siempre)
    const live = [...(c.inflight || new Map()).values()].filter((t) => Date.now() - t < CHILD_STALE_MS).length;
    if (live > 0 || c.starting || Date.now() - c.lastUse < CHILD_IDLE_MS) continue;
    const pid = listeningPid(c.port);
    if (!pid) continue;
    const img = imageOf(pid);
    if (!c.images.some((n) => img.includes(n))) continue;
    log(`CHILD idle-stop ${c.name} pid=${pid}`);
    try { execSync(`taskkill /PID ${pid} /T /F`, { windowsHide: true, stdio: "ignore" }); } catch (_) {}
  }
}, 30 * 1000).unref();

// ---------- Dispatch ----------
serverRef = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", c => chunks.push(c));
  req.on("end", async () => {
    const rawBody = Buffer.concat(chunks);
    let url = req.url || "/";
    if (url === "/" || url === "/__ui" || url.startsWith("/__api/")) {
      if (await proxyControl.handleControlRequest(req, res, rawBody)) return;
    }
    if (url === "/__children") {
      const st = {};
      for (const [k, c] of Object.entries(CHILDREN)) st[k] = { port: c.port, active: c.active, idleSec: Math.round((Date.now() - c.lastUse) / 1000), idleLimitSec: c.alwaysOn ? null : CHILD_IDLE_MS / 1000, alwaysOn: !!c.alwaysOn, running: !!listeningPid(c.port), inflight: [...(c.inflight || new Map()).keys()] };
      res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(st)); return;
    }
    // /v1/* plano = el antiguo :8787 (codex-proxy) servido desde aqui.
    if (url.startsWith("/v1/")) url = "/codex" + url;
    try {
      const gate = proxyControl.checkRequestAllowed(url, rawBody);
      if (!gate.allowed) {
        res.writeHead(gate.status || 503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: gate.message, type: gate.type || "service_unavailable" } }));
        return;
      }
      const needs = (url.startsWith("/codex/") && (!gate.provider || gate.provider === "codex") && !(req.method === "GET" && /\/models\/?(\?|$)/.test(url) && !proxyControl.isProviderEnabled("codex"))) ? CHILDREN.codex
        : (((url.startsWith("/opencode-free/") || url.startsWith("/ocserve/")) || gate.provider === "opencode-free") && !(req.method === "GET" && /\/models\/?$/.test(url))) ? CHILDREN.opencode
        : null;
      if (needs) needs.manuallyStopped = false;
      if (needs) {
        trackChild(needs, res, `${req.method} ${url} ua=${(req.headers["user-agent"] || "").slice(0, 40)}`);
        try { await ensureChild(needs); } catch (e) {
          log("CHILD-ERROR:", String(e).slice(0, 200));
          res.writeHead(503, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: String(e.message || e), type: "service_unavailable" } }));
          return;
        }
      }
      if (req.method === "GET" && url === "/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "unified", object: "model" }] }));
        return;
      }
      if ((url.startsWith("/kiro/") || url === "/kiro") && req.method === "GET" && /\/models\/?(\?|$)/.test(url)) {
        const list = await listKiroCliModels();
        const data = [];
        for (const m of list) {
          data.push({ id: m.model_id, object: "model", owned_by: "kiro-cli", display_name: m.model_name + " (Kiro)", context_window: m.context_window_tokens });
          data.push({ id: "kiro-" + m.model_id, object: "model", owned_by: "kiro-cli", display_name: m.model_name + " (Kiro)", context_window: m.context_window_tokens });
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: proxyControl.filterModelsList("kiro", data) }));
        return;
      }
      if (url.startsWith("/kiro/") || url === "/kiro") {
        await handleKiroCli(req, res, url.slice(5) || "/", rawBody.toString(), log);
        return;
      }
      if (url.startsWith("/meta/")) {
        handleMeta(req, res, url.slice(5) || "/", rawBody.toString());
        return;
      }
      if (url.startsWith("/grok/")) {
        // GET .../models: catálogo local para sondas de conexión (el forwarder no lo expone).
        if (req.method === "GET" && /\/models\/?$/.test(url)) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            object: "list",
            data: proxyControl.filterModelsList("grok", GROK_MODELS).map((id) => ({ id, object: "model" })),
          }));
          return;
        }
        forwardStatic(req, res, rawBody);
        return;
      }
      if (url.startsWith("/opencode-free/")) {
        // Modelos gratuitos de OpenCode (Zen free) via opencode serve local (:4096), sin clave de pago.
        if (req.method === "GET" && /\/models\/?$/.test(url)) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            object: "list",
            data: proxyControl.filterModelsList("opencode-free", OPENCODE_FREE_MODELS).map((id) => ({ id, object: "model", owned_by: "opencode" })),
          }));
          return;
        }
        handleOcserve(req, res, rawBody.toString());
        return;
      }
      if (url.startsWith("/ocserve/")) {
        // GET .../models: catalog passthrough for connection probes (e.g. Auton GET /models).
        if (req.method === "GET" && /\/models\/?$/.test(url)) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            object: "list",
            data: [
              { id: "opencode/nemotron-3.5-super-vl-free", object: "model" },
              { id: "opencode/hy4-flash-free", object: "model" },
              { id: "opencode/mimo-v2.6-flash-free", object: "model" },
              { id: "opencode/muse-ember-1.1-free", object: "model" },
              { id: "opencode/subq-savant-1.4-free", object: "model" },
            ],
          }));
          return;
        }
        handleOcserve(req, res, rawBody.toString());
        return;
      }
      if (url.startsWith("/codex/")) {
        const rest = url.slice(6);
        if (/^\/(v1\/)?messages\/?(\?|$)/.test(rest)) {
          let ocFree = false, remote = null;
          try { const mdl = JSON.parse(rawBody.toString()).model; ocFree = isOcFreeModel(mdl); remote = remoteClaudeTarget(mdl); } catch (_) {}
          if (remote && remote.nativeAnthropic) handleNativeAnthropicPassthrough(req, res, rawBody.toString(), remote);
          else if (remote) handleRemoteAnthropicMessages(req, res, rawBody.toString(), remote);
          else if (ocFree) handleOcAnthropicMessages(req, res, rawBody.toString());
          else handleCodexMessages(req, res, rawBody.toString());
          return;
        }
        if (req.method === "POST" && /^\/v1\/messages\/count_tokens/.test(rest)) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ input_tokens: Math.ceil(rawBody.length / 4) }));
          return;
        }
        // GET /codex/v1/models: catalogo Codex + modelos gratuitos de OpenCode (selector de Claude Code).
        if (req.method === "GET" && /^\/v1\/models\/?(\?|$)/.test(rest)) {
          fetch("http://127.0.0.1:8787/v1/models" + (rest.includes("?") ? rest.slice(rest.indexOf("?")) : ""), {
            headers: { Authorization: req.headers.authorization || "", "x-api-key": req.headers["x-api-key"] || "" },
          }).then(async (u) => {
            const t = await u.text();
            let j; try { j = JSON.parse(t); } catch (_) { j = null; }
            if (!u.ok || !j || !Array.isArray(j.data)) { res.writeHead(u.status, { "Content-Type": "application/json" }); res.end(t); return; }
            j.data = proxyControl.filterModelsList("codex", j.data);
            const have = new Set(j.data.map((m) => m.id));
            if (proxyControl.isProviderEnabled("opencode-free")) for (const id of proxyControl.filterModelsList("opencode-free", OPENCODE_FREE_MODELS)) if (!have.has(id)) j.data.push({ id, object: "model", owned_by: "opencode-free", display_name: id + " (OpenCode Free)" });
            if (proxyControl.isProviderEnabled("sandbase")) for (const [id, dn] of SANDBASE_CLAUDE_MODELS) if (!have.has(id) && proxyControl.isModelEnabled("sandbase", id)) j.data.push({ id, object: "model", owned_by: "sandbase", display_name: dn });
            if (proxyControl.isProviderEnabled("subq")) for (const [id, dn] of SUBQ_CLAUDE_MODELS) if (!have.has(id) && proxyControl.isModelEnabled("subq", id)) j.data.push({ id, object: "model", owned_by: "subq", display_name: dn });
            if (proxyControl.isProviderEnabled("laxgate")) for (const [id, dn] of LAXGATE_CLAUDE_MODELS) if (!have.has(id) && proxyControl.isModelEnabled("laxgate", id)) { have.add(id); j.data.push({ id, object: "model", owned_by: "laxgate", display_name: dn }); }
            if (proxyControl.isProviderEnabled("kiro")) try { for (const m of await listKiroCliModels()) { const id = "kiro-" + m.model_id; if (!have.has(id) && proxyControl.isModelEnabled("kiro", id)) { have.add(id); j.data.push({ id, object: "model", owned_by: "kiro-cli", display_name: m.model_name + " (Kiro CLI)" }); } } } catch (_) {}
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify(j));
          }).catch((e) => { res.writeHead(502, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: e.message })); });
          return;
        }
        // responses/passthrough hacia el proxy Codex :8787 (Grok: backend responses)
        const upstream = "http://127.0.0.1:8787" + (rest.startsWith("/v1/") ? rest : "/v1" + rest);
        let codexPayload = rawBody;
        if (req.method !== "GET" && req.headers["content-type"]?.includes("application/json")) {
          try {
            const parsed = JSON.parse(rawBody.toString());
            if (parsed.input) parsed.input = normalizeCodexResponsesInput(parsed.input);
            codexPayload = JSON.stringify(parsed);
          } catch (_) {}
        }
        fetch(upstream, {
          method: req.method,
          headers: { "Content-Type": "application/json", Authorization: req.headers.authorization || "" },
          body: req.method === "GET" ? undefined : codexPayload,
        }).then(async u => {
          const contentType = u.headers.get("content-type") || "application/json";
          res.writeHead(u.status, { "Content-Type": contentType });
          if (!u.body) return res.end();
          // Grok's Responses client rejects the upstream's optional metadata event.
          // Keep all other SSE frames intact, including tool calls and errors.
          if (contentType.includes("text/event-stream") && /\/responses(?:\?|$)/.test(rest)) {
            const decoder = new TextDecoder();
            let pending = "";
            for await (const chunk of u.body) {
              pending += decoder.decode(chunk, { stream: true });
              const frames = pending.split(/\r?\n\r?\n/);
              pending = frames.pop();
              for (const frame of frames) {
                if (!/^event:\s*response\.metadata\s*$/m.test(frame)) res.write(frame + "\n\n");
              }
            }
            pending += decoder.decode();
            if (pending && !/^event:\s*response\.metadata\s*$/m.test(pending)) res.write(pending);
          } else {
            for await (const chunk of u.body) res.write(chunk);
          }
          res.end();
        }).catch(e => {
          log("CODEX PASS-ERROR:", String(e).slice(0, 200));
          res.writeHead(502); res.end(JSON.stringify({ error: e.message }));
        });
        return;
      }
      forwardStatic(req, res, rawBody);
    } catch (e) {
      log("DISPATCH-ERROR:", String(e).slice(0, 200));
      if (!res.headersSent) { res.writeHead(502); res.end(JSON.stringify({ error: e.message })); }
    }
  });
}).listen(PORT, "127.0.0.1", () => {
  console.log(`unified-proxy en 127.0.0.1:${PORT}`);
  for (const [k, c] of Object.entries(CHILDREN)) if (c.alwaysOn && (k !== "codex" || proxyControl.isProviderEnabled("codex"))) ensureChild(c).catch((e) => log(`CHILD-ERROR start ${c.name}:`, String(e).slice(0, 200)));
});



