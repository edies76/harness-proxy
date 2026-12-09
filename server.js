// opencode-free-proxy: API local compatible con OpenAI que usa los modelos gratis
// de OpenCode Zen a traves del cliente oficial `opencode serve`.
//
//   cliente (Cursor, Cline, curl...) -> este proxy (:3090) -> opencode serve (127.0.0.1:4096) -> OpenCode Zen free
//
// Sin dependencias externas. Node 18+.
"use strict";

const http = require("node:http");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn, execSync } = require("node:child_process");

const PORT = Number(process.env.PORT || 3090);
const HOST = process.env.HOST || "127.0.0.1";
const OPENCODE_PORT = Number(process.env.OPENCODE_PORT || 4096);
const SERVE = `http://127.0.0.1:${OPENCODE_PORT}`;
// opencode serve se apaga tras este tiempo sin uso (0 = nunca).
const IDLE_MS = Number(process.env.IDLE_MINUTES ?? 10) * 60 * 1000;
const SANDBOX = process.env.OPENCODE_SANDBOX || path.join(os.tmpdir(), "opencode-free-proxy-sandbox");
try { fs.mkdirSync(SANDBOX, { recursive: true }); } catch (_) {}

const FREE_MODELS = [
  "muse-ember-1.1-free",
  "big-pickle",
  "deepseek-v4.1-flash-free",
  "flint-40b-free",
  "hy4-flash-free",
  "iceman-free",
  "mimo-v2.6-flash-free",
  "nemotron-3.5-lightning-free",
  "nemotron-3.5-super-vl-free",
  "seaglass-alpha-free",
  "subq-savant-1.4-free",
];

const log = (...a) => console.log(new Date().toISOString(), ...a);

// ---------- opencode serve bajo demanda ----------
function resolveOpencodeBin() {
  if (process.env.OPENCODE_BIN) return process.env.OPENCODE_BIN;
  const exe = process.platform === "win32" ? "opencode.exe" : "opencode";
  const dirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  if (process.platform === "win32" && process.env.APPDATA) dirs.push(path.join(process.env.APPDATA, "npm"));
  for (const d of dirs) {
    const direct = path.join(d, exe);
    if (fs.existsSync(direct)) return direct;
    const npmPkg = path.join(d, "node_modules", "opencode-ai", "bin", exe);
    if (fs.existsSync(npmPkg)) return npmPkg;
  }
  return "opencode";
}

function portOpen(port) {
  return new Promise((resolve) => {
    const s = net.connect({ host: "127.0.0.1", port });
    s.setTimeout(800);
    s.once("connect", () => { s.destroy(); resolve(true); });
    s.once("timeout", () => { s.destroy(); resolve(false); });
    s.once("error", () => resolve(false));
  });
}

const child = { proc: null, starting: null, lastUse: Date.now(), active: 0 };

async function ensureServe() {
  child.lastUse = Date.now();
  if (await portOpen(OPENCODE_PORT)) return;
  if (!child.starting) {
    child.starting = (async () => {
      const bin = resolveOpencodeBin();
      log(`arrancando opencode serve en 127.0.0.1:${OPENCODE_PORT}`);
      const p = spawn(bin, ["serve", "--port", String(OPENCODE_PORT), "--hostname", "127.0.0.1"], {
        cwd: SANDBOX,
        env: process.env,
        stdio: "ignore",
        windowsHide: true,
      });
      p.on("error", (e) => log("no pude arrancar opencode:", e.message, "(instala con: npm i -g opencode-ai)"));
      p.on("exit", (code) => { if (child.proc === p) child.proc = null; log(`opencode serve termino (code=${code})`); });
      child.proc = p;
      for (let i = 0; i < 120; i++) {
        if (await portOpen(OPENCODE_PORT)) return;
        await new Promise((r) => setTimeout(r, 250));
      }
      throw new Error(`opencode serve no arranco en :${OPENCODE_PORT}. Revisa que tengas instalado opencode-ai (npm i -g opencode-ai).`);
    })().finally(() => { child.starting = null; });
  }
  await child.starting;
}

// Solo apagamos el opencode serve que arrancamos nosotros.
function stopOwnServe() {
  const p = child.proc;
  if (!p || p.exitCode !== null) return;
  child.proc = null;
  log("apagando opencode serve (inactivo)");
  if (process.platform === "win32") {
    try { execSync(`taskkill /PID ${p.pid} /T /F`, { windowsHide: true, stdio: "ignore" }); } catch (_) {}
  } else {
    try { p.kill("SIGTERM"); } catch (_) {}
  }
}

if (IDLE_MS > 0) {
  setInterval(() => {
    if (child.active > 0 || child.starting || Date.now() - child.lastUse < IDLE_MS) return;
    stopOwnServe();
  }, 30 * 1000).unref();
}
for (const sig of ["SIGINT", "SIGTERM", "exit"]) {
  process.on(sig, () => { stopOwnServe(); if (sig !== "exit") process.exit(0); });
}

async function serveCall(p, method, body) {
  const sep = p.includes("?") ? "&" : "?";
  const r = await fetch(SERVE + p + sep + "directory=" + encodeURIComponent(SANDBOX), {
    method,
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const t = await r.text();
  let j;
  try { j = JSON.parse(t); } catch { j = { raw: t }; }
  if (!r.ok) throw new Error(`opencode serve ${method} ${p} -> ${r.status}: ${t.slice(0, 200)}`);
  return j;
}

// ---------- Conversion de mensajes OpenAI <-> opencode ----------
function textOf(m) {
  if (!m || typeof m !== "object") return "";
  if (typeof m.content === "string") return m.content;
  if (Array.isArray(m.content)) {
    return m.content.map((b) => (b.type === "text" || b.type === "input_text" ? b.text || "" : "")).filter(Boolean).join("\n");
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

// Tool calling emulado: opencode serve no acepta las tools del cliente, asi que se le
// explica por prompt como pedirlas y se parsean los <tool_call> de la respuesta.
// Zen rechaza peticiones sin ninguna herramienta; se deja solo "read" en un sandbox vacio.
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

// ---------- Handler /v1/chat/completions ----------
function sendJson(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
  res.end(JSON.stringify(obj));
}

async function handleChat(req, res, rawBody) {
  let body;
  try { body = JSON.parse(rawBody); } catch (_) {
    return sendJson(res, 400, { error: { message: "JSON invalido", type: "invalid_request_error" } });
  }
  let model = String(body.model || FREE_MODELS[0]);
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

    // opencode serve reintenta indefinidamente cuando Zen devuelve free_tier_limit; se detecta y se corta con 429.
    let watchTimer = null;
    const limitWatch = new Promise((_, reject) => {
      watchTimer = setInterval(async () => {
        try {
          const st = (await serveCall("/session/status", "GET"))[sid];
          if (st?.type === "retry" && (st.action?.reason === "free_tier_limit" || /free usage/i.test(st.message || ""))) {
            clearInterval(watchTimer);
            serveCall(`/session/${sid}/abort`, "POST").catch(() => {});
            const until = st.next ? new Date(st.next).toISOString() : "?";
            const err = new Error(`Limite gratis de OpenCode Zen alcanzado (se reinicia: ${until})`);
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
    const id = out.info?.id || `chatcmpl-${Date.now()}`;
    const created = Math.floor(Date.now() / 1000);
    const finish = hasTools ? "tool_calls" : (out.info?.finish === "length" ? "length" : "stop");
    const usage = { prompt_tokens: tokens.input || 0, completion_tokens: tokens.output || 0, total_tokens: tokens.total || ((tokens.input || 0) + (tokens.output || 0)) };

    if (body.stream === true) {
      // opencode serve responde completo; se emula el SSE de chat.completion.chunk.
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive", "Access-Control-Allow-Origin": "*" });
      const sse = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
      const base = { id, object: "chat.completion.chunk", created, model: body.model };
      sse({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: parsed.content || (hasTools ? null : "") }, finish_reason: null }] });
      parsed.toolCalls.forEach((tc, i) => {
        sse({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: i, id: tc.id, type: "function", function: { name: tc.function.name, arguments: "" } }] }, finish_reason: null }] });
        sse({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: i, function: { arguments: tc.function.arguments } }] }, finish_reason: null }] });
      });
      sse({ ...base, choices: [{ index: 0, delta: {}, finish_reason: finish }] });
      if (body.stream_options?.include_usage) sse({ ...base, choices: [], usage });
      res.write("data: [DONE]\n\n");
      res.end();
    } else {
      const message = { role: "assistant", content: parsed.content || (hasTools ? null : "") };
      if (hasTools) message.tool_calls = parsed.toolCalls;
      sendJson(res, 200, { id, object: "chat.completion", created, model: body.model, choices: [{ index: 0, message, finish_reason: finish }], usage });
    }
  } catch (e) {
    log("ERROR:", String(e.message || e).slice(0, 300));
    if (!res.headersSent) sendJson(res, e.status || 502, { error: { message: String(e.message || e).slice(0, 400), type: e.status === 429 ? "rate_limit_error" : "upstream_error" } });
    else res.end();
  } finally {
    if (sid) serveCall(`/session/${sid}`, "DELETE").catch(() => {});
  }
}

// ---------- Servidor ----------
http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", async () => {
    const url = (req.url || "/").split("?")[0].replace(/\/+$/, "") || "/";
    if (req.method === "OPTIONS") {
      res.writeHead(204, { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "GET,POST,OPTIONS" });
      return res.end();
    }
    if (req.method === "GET" && (url === "/" || url === "/health")) {
      return sendJson(res, 200, { ok: true, name: "opencode-free-proxy", opencode_serve: SERVE });
    }
    if (req.method === "GET" && (url === "/v1/models" || url === "/models")) {
      return sendJson(res, 200, { object: "list", data: FREE_MODELS.map((id) => ({ id, object: "model", owned_by: "opencode" })) });
    }
    if (req.method === "POST" && (url === "/v1/chat/completions" || url === "/chat/completions")) {
      child.active++;
      child.lastUse = Date.now();
      res.once("close", () => { child.active = Math.max(0, child.active - 1); child.lastUse = Date.now(); });
      try { await ensureServe(); } catch (e) {
        return sendJson(res, 503, { error: { message: String(e.message || e), type: "service_unavailable" } });
      }
      return handleChat(req, res, Buffer.concat(chunks).toString());
    }
    sendJson(res, 404, { error: { message: `no existe ${req.method} ${url}`, type: "not_found" } });
  });
}).listen(PORT, HOST, () => {
  log(`opencode-free-proxy escuchando en http://${HOST}:${PORT}/v1  (opencode serve en ${SERVE})`);
});