// kiro-cli-bridge.js
// Puente OpenAI-compatible (/kiro/v1) -> kiro-cli OFICIAL via Agent Client Protocol (ACP) por stdio.
// Usa la sesion que el usuario inicio con "kiro-cli login". No llama a la API de Kiro directamente
// ni suplanta al IDE: todo pasa por el proceso oficial kiro-cli acp.
// Herramientas del harness: se exponen a Kiro como un servidor MCP local; cuando el modelo llama una,
// se devuelve como tool_calls al cliente y la sesion ACP queda pausada hasta que llega el resultado.
"use strict";
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn, execFile } = require("node:child_process");

const CLI = path.join(process.env.LOCALAPPDATA || "", "Kiro-Cli", "kiro-cli.exe");
const WORK = path.join(__dirname, "kiro-cli-runtime");
const AGENT = "proxy-bridge";
const IDLE_MS = 15 * 60 * 1000;
const TURN_TIMEOUT_MS = 10 * 60 * 1000;

fs.mkdirSync(path.join(WORK, ".kiro", "agents"), { recursive: true });
fs.writeFileSync(path.join(WORK, ".kiro", "agents", AGENT + ".json"), JSON.stringify({
  name: AGENT,
  description: "Puente del proxy: sin herramientas propias, solo herramientas MCP del cliente",
  prompt: "You are a helpful assistant used through an API. Follow the instructions and conversation given by the user. Use tools only when they are provided and needed; otherwise answer directly. Do not mention Kiro or internal tooling.",
  mcpServers: {},
  tools: ["@harness"],
  includeMcpJson: false,
  model: null,
}, null, 2));

let log = () => {};

let modelsCache = { at: 0, list: [] };
function listModels() {
  if (Date.now() - modelsCache.at < 10 * 60 * 1000 && modelsCache.list.length) return Promise.resolve(modelsCache.list);
  return new Promise((resolve) => {
    execFile(CLI, ["chat", "--list-models", "-f", "json"], { timeout: 30000, windowsHide: true }, (err, stdout) => {
      try {
        const s = String(stdout);
        const j = JSON.parse(s.slice(s.indexOf("{")));
        modelsCache = { at: Date.now(), list: j.models || [] };
      } catch (e) { log("KIRO-CLI list-models error:", String(err || e).slice(0, 200)); }
      resolve(modelsCache.list);
    });
  });
}
function normModel(m) {
  let id = String(m || "auto").trim();
  if (id.startsWith("kiro/")) id = id.slice(5);
  if (id.startsWith("kiro-")) id = id.slice(5);
  return id || "auto";
}

const sessions = new Map();
let mcpPort = 0;
const mcpServer = http.createServer((req, res) => {
  let b = "";
  req.on("data", (d) => (b += d));
  req.on("end", () => {
    if (req.method !== "POST") { res.writeHead(405); return res.end(); }
    const sid = new URL(req.url, "http://x").searchParams.get("sid");
    const s = sessions.get(sid);
    let m; try { m = JSON.parse(b || "{}"); } catch { res.writeHead(400); return res.end(); }
    const reply = (result) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result })); };
    if (m.id === undefined) { res.writeHead(202); return res.end(); }
    if (!s) return reply({});
    if (m.method === "initialize") return reply({ protocolVersion: m.params?.protocolVersion || "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "harness", version: "1" } });
    if (m.method === "tools/list") return reply({ tools: s.tools });
    if (m.method === "tools/call") {
      const args = Object.assign({}, m.params?.arguments || {});
      delete args.__tool_use_purpose;
      const call = { id: "call_" + crypto.randomBytes(9).toString("hex"), name: m.params?.name, args, res, rpcId: m.id };
      s.pendingCalls.push(call);
      s.touch();
      scheduleToolFlush(s);
      return;
    }
    reply({});
  });
});
mcpServer.listen(0, "127.0.0.1", () => { mcpPort = mcpServer.address().port; });

function scheduleToolFlush(s) {
  if (s.flushTimer) return;
  s.flushTimer = setTimeout(() => { s.flushTimer = null; if (s.turn && s.pendingCalls.length) s.finishTurn("tool_calls"); }, 250);
}

class Session {
  constructor(model, tools) {
    this.key = crypto.randomBytes(8).toString("hex");
    this.model = model;
    this.tools = tools;
    this.pendingCalls = [];
    this.buf = "";
    this.nextId = 1;
    this.waiters = new Map();
    this.turn = null;
    this.text = "";
    this.dead = false;
    sessions.set(this.key, this);
    this.proc = spawn(CLI, ["acp", "--agent", AGENT, "--model", model, "--trust-all-tools"], { cwd: WORK, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    this.proc.stdout.on("data", (d) => this.onData(d));
    this.proc.stderr.on("data", () => {});
    this.proc.on("exit", () => { this.dead = true; if (this.turn) this.finishTurn("error", "kiro-cli acp termino"); });
    this.touch();
  }
  touch() { this.lastUsed = Date.now(); }
  send(o) { try { this.proc.stdin.write(JSON.stringify(o) + "\n"); } catch (_) {} }
  request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.waiters.set(id, { resolve, reject });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }
  onData(d) {
    this.buf += d;
    let i;
    while ((i = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1);
      if (!line.trim()) continue;
      let m; try { m = JSON.parse(line); } catch { continue; }
      this.onMsg(m);
    }
  }
  onMsg(m) {
    if (m.method === undefined && m.id !== undefined && this.waiters.has(m.id)) {
      const w = this.waiters.get(m.id); this.waiters.delete(m.id);
      if (m.error) w.reject(new Error(m.error.data ? (typeof m.error.data === "string" ? m.error.data : JSON.stringify(m.error.data)) : m.error.message));
      else w.resolve(m.result);
      return;
    }
    if (m.method === "session/update") {
      const u = m.params?.update || {};
      if (u.sessionUpdate === "agent_message_chunk" && u.content?.type === "text") {
        this.text += u.content.text || "";
        if (this.turn && this.turn.onDelta) this.turn.onDelta(u.content.text || "");
      }
      return;
    }
    if (m.method && m.id !== undefined) {
      if (m.method === "session/request_permission") {
        const opts = m.params?.options || [];
        const allow = opts.find((o) => o.kind === "allow_once") || opts[0];
        return this.send({ jsonrpc: "2.0", id: m.id, result: { outcome: { outcome: "selected", optionId: allow?.optionId } } });
      }
      return this.send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "not supported by bridge" } });
    }
  }
  async init() {
    await this.request("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "unified-proxy-kiro-cli-bridge", version: "1" } });
    const r = await this.request("session/new", { cwd: WORK, mcpServers: [{ type: "http", name: "harness", url: "http://127.0.0.1:" + mcpPort + "/mcp?sid=" + this.key, headers: [] }] });
    this.sid = r.sessionId;
    if (r.models?.currentModelId && r.models.currentModelId !== this.model) {
      await this.request("session/set_model", { sessionId: this.sid, modelId: this.model });
    }
  }
  startTurn(prompt, turn) {
    this.turn = turn;
    this.text = "";
    turn.timer = setTimeout(() => { if (this.turn === turn) { this.finishTurn("error", "timeout esperando a kiro-cli"); this.kill(); } }, TURN_TIMEOUT_MS);
    this.request("session/prompt", { sessionId: this.sid, prompt }).then(
      (r) => { if (this.turn) this.finishTurn(r?.stopReason === "max_tokens" ? "length" : "stop"); },
      (e) => { if (this.turn) this.finishTurn("error", e.message); },
    );
  }
  finishTurn(reason, errMsg) {
    const t = this.turn; if (!t) return;
    this.turn = null;
    clearTimeout(t.timer);
    this.touch();
    t.done({ reason, text: this.text, error: errMsg, calls: reason === "tool_calls" ? this.pendingCalls.slice() : [] });
    if (reason !== "tool_calls") this.kill();
  }
  kill() {
    this.dead = true;
    sessions.delete(this.key);
    for (const c of this.pendingCalls) { try { c.res.end(); } catch (_) {} }
    this.pendingCalls = [];
    try { this.proc.kill(); } catch (_) {}
  }
}
setInterval(() => { for (const s of sessions.values()) if (Date.now() - s.lastUsed > IDLE_MS) s.kill(); }, 60000).unref();

function dataUrlToImage(url) {
  const m = /^data:([^;,]+);base64,(.*)$/s.exec(url || "");
  return m ? { type: "image", mimeType: m[1], data: m[2] } : null;
}
function contentParts(content, images) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content == null ? "" : JSON.stringify(content);
  const out = [];
  for (const p of content) {
    if (typeof p === "string") out.push(p);
    else if (p.type === "text" || p.type === "input_text" || p.type === "output_text") out.push(p.text || "");
    else if (p.type === "image_url" || p.type === "input_image") {
      const url = typeof p.image_url === "string" ? p.image_url : p.image_url?.url;
      const img = dataUrlToImage(url);
      if (img) images.push(img); else out.push("[imagen no soportada: solo data URL base64]");
    }
  }
  return out.join("\n");
}
function renderConversation(messages) {
  const images = [];
  const sys = [];
  const lines = [];
  for (const m of messages) {
    if (m.role === "system" || m.role === "developer") { sys.push(contentParts(m.content, images)); continue; }
    if (m.role === "tool") { lines.push("Tool result (" + (m.tool_call_id || "") + "): " + contentParts(m.content, images)); continue; }
    const txt = contentParts(m.content, images);
    if (m.role === "assistant") {
      let s = "Assistant: " + (txt || "");
      for (const tc of m.tool_calls || []) s += "\nAssistant called tool " + tc.function?.name + " (" + tc.id + ") with " + (tc.function?.arguments || "{}");
      lines.push(s);
    } else lines.push("User: " + txt);
  }
  let text = "";
  if (sys.length) text += "Instructions:\n" + sys.join("\n\n") + "\n\n";
  text += "Conversation:\n" + lines.join("\n\n") + "\n\nRespond as the Assistant to the last message.";
  return { text, images };
}
function cleanSchema(s) {
  if (!s || typeof s !== "object" || Array.isArray(s)) return { type: "object", properties: {} };
  const out = structuredClone(s);
  const props = (out.properties && typeof out.properties === "object" && !Array.isArray(out.properties)) ? { ...out.properties } : {};
  const req = Array.isArray(out.required) ? [...out.required] : [];
  const mergeBranch = (branch, includeReq) => {
    if (!branch || typeof branch !== "object") return;
    if (branch.properties && typeof branch.properties === "object" && !Array.isArray(branch.properties)) {
      for (const [k, v] of Object.entries(branch.properties)) if (!(k in props)) props[k] = v;
    }
    if (includeReq && Array.isArray(branch.required)) {
      for (const r of branch.required) if (!req.includes(r)) req.push(r);
    }
    if (Array.isArray(branch.allOf)) for (const sub of branch.allOf) mergeBranch(sub, includeReq);
    if (Array.isArray(branch.anyOf)) for (const sub of branch.anyOf) mergeBranch(sub, false);
    if (Array.isArray(branch.oneOf)) for (const sub of branch.oneOf) mergeBranch(sub, false);
  };
  if (Array.isArray(out.allOf)) { for (const sub of out.allOf) mergeBranch(sub, true); delete out.allOf; }
  if (Array.isArray(out.anyOf)) { for (const sub of out.anyOf) mergeBranch(sub, false); delete out.anyOf; }
  if (Array.isArray(out.oneOf)) { for (const sub of out.oneOf) mergeBranch(sub, false); delete out.oneOf; }
  delete out.$schema; delete out.not; delete out.if; delete out.then; delete out.else;
  out.type = "object";
  out.properties = props;
  const cleanReq = [...new Set(req.filter((r) => typeof r === "string" && r in props))];
  if (cleanReq.length) out.required = cleanReq; else delete out.required;
  return out;
}
function toMcpTools(tools) {
  return (Array.isArray(tools) ? tools : []).map((t) => t.function || t).filter((f) => f && f.name).map((f) => ({ name: f.name, description: f.description || "", inputSchema: cleanSchema(f.parameters || f.input_schema) }));
}

function json(res, status, obj) { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); }
function findPendingSession(messages) {
  const ids = new Set();
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "tool") { ids.add(m.tool_call_id); continue; }
    break;
  }
  if (!ids.size) return null;
  for (const s of sessions.values()) if (!s.dead && s.pendingCalls.some((c) => ids.has(c.id))) return s;
  return null;
}

async function handleChat(req, res, body) {
  let s = null;
  const stream = body.stream === true;
  const model = normModel(body.model);
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const id = "chatcmpl-" + crypto.randomBytes(10).toString("hex");
  const created = Math.floor(Date.now() / 1000);
  let started = false;
  const startStream = () => {
    if (started) return; started = true;
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
    res.write("data: " + JSON.stringify({ id, object: "chat.completion.chunk", created, model: body.model, choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] }) + "\n\n");
  };
  const onDelta = stream ? (t) => { startStream(); res.write("data: " + JSON.stringify({ id, object: "chat.completion.chunk", created, model: body.model, choices: [{ index: 0, delta: { content: t }, finish_reason: null }] }) + "\n\n"); } : null;

  const result = await new Promise(async (resolve) => {
    const turn = { onDelta, done: resolve };
    try {
      s = findPendingSession(messages);
      if (s) {
        const results = new Map(messages.filter((m) => m.role === "tool").map((m) => [m.tool_call_id, m]));
        const remaining = [];
        for (const c of s.pendingCalls) {
          const r = results.get(c.id);
          if (!r) { remaining.push(c); continue; }
          const imgs = [];
          const txt = contentParts(r.content, imgs);
          c.res.writeHead(200, { "Content-Type": "application/json" });
          c.res.end(JSON.stringify({ jsonrpc: "2.0", id: c.rpcId, result: { content: [{ type: "text", text: txt }], isError: /^\[error\]/.test(txt) } }));
        }
        s.pendingCalls = remaining;
        s.turn = turn; s.text = ""; s.touch();
        turn.timer = setTimeout(() => { if (s.turn === turn) { s.finishTurn("error", "timeout esperando a kiro-cli"); } }, TURN_TIMEOUT_MS);
        if (s.pendingCalls.length) scheduleToolFlush(s);
        return;
      }
      const tools = toMcpTools(body.tool_choice === "none" ? [] : body.tools);
      s = new Session(model, tools);
      await s.init();
      const { text, images } = renderConversation(messages);
      let promptText = text;
      if (body.tool_choice === "required" || (body.tool_choice && typeof body.tool_choice === "object")) {
        const n = typeof body.tool_choice === "object" ? body.tool_choice.function?.name : null;
        promptText = (n ? "You must call the tool " + n + ".\n\n" : "You must call one of the available tools.\n\n") + promptText;
      }
      const prompt = [{ type: "text", text: promptText }, ...images];
      log("KIRO-CLI chat model=" + model + " tools=" + tools.length + " images=" + images.length + " stream=" + stream);
      s.startTurn(prompt, turn);
    } catch (e) {
      resolve({ reason: "error", error: String(e.message || e), text: "", calls: [] });
      if (s) s.kill();
    }
  });

  if (result.reason === "error") {
    log("KIRO-CLI error:", String(result.error).slice(0, 300));
    if (started) { res.write("data: " + JSON.stringify({ error: { message: result.error, type: "kiro_cli_error" } }) + "\n\ndata: [DONE]\n\n"); return res.end(); }
    return json(res, 502, { error: { message: "Kiro CLI: " + result.error, type: "kiro_cli_error" } });
  }
  const toolCalls = (result.calls || []).map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args || {}) } }));
  const finish = result.reason === "tool_calls" ? "tool_calls" : result.reason === "length" ? "length" : "stop";
  if (stream) {
    startStream();
    if (toolCalls.length) res.write("data: " + JSON.stringify({ id, object: "chat.completion.chunk", created, model: body.model, choices: [{ index: 0, delta: { tool_calls: toolCalls.map((t, i) => ({ index: i, ...t })) }, finish_reason: null }] }) + "\n\n");
    res.write("data: " + JSON.stringify({ id, object: "chat.completion.chunk", created, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: finish }] }) + "\n\n");
    res.write("data: [DONE]\n\n");
    return res.end();
  }
  const msg = { role: "assistant", content: toolCalls.length && !result.text ? null : result.text };
  if (toolCalls.length) msg.tool_calls = toolCalls;
  return json(res, 200, { id, object: "chat.completion", created, model: body.model, choices: [{ index: 0, message: msg, finish_reason: finish }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } });
}

function responsesToChat(b) {
  const messages = [];
  if (b.instructions) messages.push({ role: "system", content: b.instructions });
  if (typeof b.input === "string") messages.push({ role: "user", content: b.input });
  for (const it of Array.isArray(b.input) ? b.input : []) {
    if (typeof it === "string") { messages.push({ role: "user", content: it }); continue; }
    if (it.type === "function_call_output") { messages.push({ role: "tool", tool_call_id: it.call_id, content: typeof it.output === "string" ? it.output : JSON.stringify(it.output) }); continue; }
    if (it.type === "function_call") { messages.push({ role: "assistant", content: "", tool_calls: [{ id: it.call_id, type: "function", function: { name: it.name, arguments: it.arguments } }] }); continue; }
    if (it.role) {
      const c = Array.isArray(it.content) ? it.content.map((p) => p.type === "input_image" ? { type: "image_url", image_url: { url: p.image_url } } : p) : it.content;
      messages.push({ role: it.role, content: c });
    }
  }
  const tools = (b.tools || []).filter((t) => t.type === "function").map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } }));
  return { model: b.model, messages, tools, stream: false, tool_choice: b.tool_choice };
}

async function handleKiroCli(req, res, sub, raw, logger) {
  if (logger) log = logger;
  const p = sub.replace(/\?.*$/, "").replace(/\/+$/, "") || "/";
  if (req.method === "GET" && (p === "/v1/models" || p === "/models")) {
    const list = await listModels();
    const data = [];
    for (const m of list) {
      data.push({ id: m.model_id, object: "model", owned_by: "kiro-cli", display_name: m.model_name + " (Kiro)", context_window: m.context_window_tokens });
      data.push({ id: "kiro-" + m.model_id, object: "model", owned_by: "kiro-cli", display_name: m.model_name + " (Kiro)", context_window: m.context_window_tokens });
    }
    return json(res, 200, { object: "list", data });
  }
  if (req.method === "POST" && (p === "/v1/chat/completions" || p === "/chat/completions")) {
    let b; try { b = JSON.parse(raw || "{}"); } catch { return json(res, 400, { error: { message: "bad json" } }); }
    return handleChat(req, res, b);
  }
  if (req.method === "POST" && (p === "/v1/responses" || p === "/responses")) {
    let b; try { b = JSON.parse(raw || "{}"); } catch { return json(res, 400, { error: { message: "bad json" } }); }
    const chat = responsesToChat(b);
    const chunks = [];
    let done = false;
    const finish = () => {
      if (done) return; done = true;
      let j; try { j = JSON.parse(chunks.join("")); } catch { j = { error: { message: "bridge error" } }; }
      if (j.error) return json(res, 502, j);
      const msg = j.choices[0].message;
      const output = [];
      if (msg.content) output.push({ type: "message", id: "msg_" + crypto.randomBytes(6).toString("hex"), role: "assistant", status: "completed", content: [{ type: "output_text", text: msg.content, annotations: [] }] });
      for (const t of msg.tool_calls || []) output.push({ type: "function_call", id: "fc_" + crypto.randomBytes(6).toString("hex"), call_id: t.id, name: t.function.name, arguments: t.function.arguments, status: "completed" });
      json(res, 200, { id: "resp_" + crypto.randomBytes(8).toString("hex"), object: "response", created_at: j.created, status: "completed", model: b.model, output, output_text: msg.content || "" });
    };
    const fake = { writeHead() {}, write(x) { chunks.push(String(x)); }, end(x) { if (x) chunks.push(String(x)); finish(); }, setHeader() {} };
    return handleChat(req, fake, chat);
  }
  return json(res, 404, { error: { message: "kiro-cli bridge: ruta no encontrada " + p } });
}

module.exports = { handleKiroCli, listModels };
