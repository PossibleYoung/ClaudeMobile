// Claude 手机版 —— 电脑端服务
// 手机浏览器 → 本服务（局域网）→ Claude Code（经电脑上的代理）
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  query,
  listSessions,
  getSessionMessages,
  deleteSession,
} from '@anthropic-ai/claude-agent-sdk';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');
const WORK_DIR = path.join(ROOT, 'workspace'); // 空文件夹，只用来归类聊天记录
const CONFIG_PATH = path.join(ROOT, 'config.json');
const KATEX_DIR = path.join(ROOT, 'node_modules', 'katex', 'dist');
const CLAUDE_EXE = path.join(
  ROOT, 'node_modules', '@anthropic-ai', 'claude-agent-sdk-win32-x64', 'claude.exe',
);

const MAX_BODY = 45 * 1024 * 1024;
const MAX_TEXT_FILE = 300 * 1024;
const MAX_ATTACHMENTS = 8;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MODELS = ['opus', 'fable', 'sonnet', 'haiku'];
const DEFAULT_MODEL = 'opus';

fs.mkdirSync(WORK_DIR, { recursive: true });

// ---------- 配置 ----------
// allowedDevices：只有这里列出的设备能访问（按 IP + 网卡地址 MAC 识别），不再使用口令。
function loadConfig() {
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch {}
  if (!cfg.port) cfg.port = 8787;
  if (process.env.CM_PORT) cfg.port = Number(process.env.CM_PORT); // 仅测试用
  if (!Array.isArray(cfg.allowedDevices)) cfg.allowedDevices = [];
  return cfg;
}
const config = loadConfig();
const normMac = (m) => String(m || '').toLowerCase().replace(/[^0-9a-f]/g, '');

// ---------- 设备识别 ----------
const macCache = new Map(); // ip -> { at, mac }
function lookupMac(ip) {
  const c = macCache.get(ip);
  if (c && Date.now() - c.at < (c.mac ? 60000 : 2000)) return Promise.resolve(c.mac);
  return new Promise((resolve) => {
    execFile('arp', ['-a', ip], { windowsHide: true, timeout: 5000 }, (err, stdout) => {
      let mac = null;
      for (const line of String(stdout || '').split(/\r?\n/)) {
        const m = /^\s*(\d+\.\d+\.\d+\.\d+)\s+([0-9a-f]{2}(?:-[0-9a-f]{2}){5})\s/i.exec(line);
        if (m && m[1] === ip) { mac = normMac(m[2]); break; }
      }
      macCache.set(ip, { at: Date.now(), mac });
      resolve(mac);
    });
  });
}
// 返回 null 表示允许，否则返回拒绝原因
async function deviceDenied(ip) {
  if (ip === '127.0.0.1' || ip === '::1') return null; // 电脑自己
  const dev = config.allowedDevices.find((d) => d.ip === ip);
  if (!dev) return `这台设备（${ip}）不在允许名单里。`;
  if (dev.mac) {
    const mac = await lookupMac(ip);
    if (mac !== normMac(dev.mac)) return `这台设备的地址是 ${ip}，但不是名单里登记的那台设备。`;
  }
  return null;
}
// 只接受直接用本机地址打开的页面发来的请求（防止别的网页借手机浏览器偷偷调用）
function localHosts() {
  const hosts = new Set([`localhost:${config.port}`, `127.0.0.1:${config.port}`]);
  for (const i of Object.values(os.networkInterfaces()).flat()) {
    if (i && i.family === 'IPv4') hosts.add(`${i.address}:${config.port}`);
  }
  return hosts;
}
function originOk(req) {
  const host = String(req.headers.host || '').toLowerCase();
  if (!localHosts().has(host)) return false;
  const origin = req.headers.origin;
  return !origin || origin === `http://${host}`;
}

// ---------- 传给 Claude Code 的环境变量 ----------
// 不继承桌面版注入的 CLAUDE*/ANTHROPIC* 变量；代理地址从 ~/.claude/settings.json 只读取用。
function claudeEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!/^(CLAUDE|ANTHROPIC)/i.test(k)) env[k] = v;
  }
  try {
    const s = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude', 'settings.json'), 'utf8'));
    for (const [k, v] of Object.entries(s.env || {})) env[k] = String(v);
  } catch {}
  env.CLAUDE_AGENT_SDK_CLIENT_APP = 'claude-mobile/1.0';
  return env;
}

// ---------- 小工具 ----------
function clientIp(req) {
  return (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
}
function isPrivateIp(ip) {
  if (ip === '127.0.0.1' || ip === '::1') return true;
  const m = ip.match(/^(\d+)\.(\d+)\.\d+\.\d+$/);
  if (!m) return /^f[cd]/i.test(ip) || /^fe80:/i.test(ip);
  const a = +m[1], b = +m[2];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127); // 100.64/10：虚拟组网（以后外网访问用）
}
function sendJson(res, code, obj, headers = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(body);
}
function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('too large'), { code: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { reject(Object.assign(new Error('bad json'), { code: 400 })); }
    });
    req.on('error', reject);
  });
}

// ---------- Claude Code 登录状态（缓存 20 秒） ----------
let authCache = { at: 0, loggedIn: null };
function claudeLoggedIn() {
  if (Date.now() - authCache.at < 20000) return Promise.resolve(authCache.loggedIn);
  return new Promise((resolve) => {
    execFile(CLAUDE_EXE, ['auth', 'status'], { env: claudeEnv(), timeout: 15000, windowsHide: true },
      (err, stdout) => {
        let v = null;
        try { v = !!JSON.parse(stdout).loggedIn; } catch {}
        authCache = { at: Date.now(), loggedIn: v };
        resolve(v);
      });
  });
}

// ---------- 把手机发来的消息转成 Claude 能读的内容 ----------
function buildContent(text, attachments) {
  const blocks = [];
  let body = String(text || '');
  for (const a of attachments) {
    const name = String(a.name || '文件').slice(0, 200);
    const data = String(a.data || '');
    if (a.kind === 'image') {
      const type = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'].includes(a.type) ? a.type : 'image/jpeg';
      blocks.push({ type: 'image', source: { type: 'base64', media_type: type, data } });
    } else if (a.kind === 'pdf') {
      blocks.push({ type: 'document', title: name, source: { type: 'base64', media_type: 'application/pdf', data } });
    } else if (a.kind === 'text') {
      const buf = Buffer.from(data, 'base64');
      if (buf.length > MAX_TEXT_FILE) throw Object.assign(new Error(`文本文件 ${name} 超过 300KB`), { code: 400 });
      const safeName = name.replace(/["<>\n]/g, '_');
      body += `\n\n<attached-file name="${safeName}">\n${buf.toString('utf8')}\n</attached-file>`;
    }
  }
  if (!body.trim() && blocks.length) body = '请看附件。';
  blocks.push({ type: 'text', text: body });
  return blocks;
}

// ---------- 把保存的聊天记录整理成页面要显示的样子 ----------
const FILE_TAG_RE = /\n*<attached-file name="([^"]*)">\n[\s\S]*?\n<\/attached-file>/g;
function simplify(msgs) {
  const out = [];
  msgs.forEach((m, mi) => {
    if (m.type !== 'user' && m.type !== 'assistant') return;
    const content = m.message && m.message.content;
    let text = ''; const atts = [];
    if (typeof content === 'string') text = content;
    else if (Array.isArray(content)) {
      content.forEach((b, bi) => {
        if (b.type === 'text') text += (text ? '\n' : '') + b.text;
        else if (b.type === 'image' && b.source && b.source.type === 'base64') atts.push({ kind: 'image', ref: `${mi}/${bi}` });
        else if (b.type === 'document') atts.push({ kind: 'pdf', name: b.title || 'PDF' });
      });
    }
    if (m.type === 'user') {
      text = text.replace(FILE_TAG_RE, (_, name) => { atts.push({ kind: 'text', name }); return ''; });
    }
    if (!text.trim() && !atts.length) return;
    const last = out[out.length - 1];
    if (m.type === 'assistant' && last && last.role === 'assistant') { last.text += '\n\n' + text; return; }
    out.push({ role: m.type, text, attachments: atts });
  });
  return out;
}

// ---------- 进行中的回复 ----------
const runs = new Map();        // runId -> run
const busySessions = new Map(); // sessionId -> run

function emit(run, obj) {
  const line = JSON.stringify(obj) + '\n';
  for (const res of run.listeners) { try { res.write(line); } catch {} }
}

async function runChat(run, { sessionId, content, model }) {
  const today = new Date().toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' });
  const systemPrompt =
    '你是 Claude，正在通过用户自己搭建的手机网页与用户聊天。' +
    '你在这里没有任何工具：不能读写用户电脑上的文件、不能运行命令、不能联网搜索，只能看到用户在对话里发来的文字、图片和文件。' +
    '如果用户要求做这些事，直接说明这个页面是只聊天模式。' +
    '用户在手机小屏幕上阅读：回答直接、简洁，避免很宽的表格。默认用用户使用的语言回答。' +
    `今天是${today}。`;

  async function* prompt() {
    yield { type: 'user', message: { role: 'user', content }, parent_tool_use_id: null };
  }

  const options = {
    cwd: WORK_DIR,
    env: claudeEnv(),
    tools: [],                 // 只聊天：不给任何内置工具
    settingSources: [],        // 不加载电脑上的个人设置、插件、CLAUDE.md
    strictMcpConfig: true,
    mcpServers: {},
    permissionMode: 'dontAsk',
    canUseTool: async () => ({ behavior: 'deny', message: '只聊天模式，不允许使用工具。' }),
    systemPrompt,
    includePartialMessages: true,
    abortController: run.abort,
  };
  if (sessionId) options.resume = sessionId;
  if (model) options.model = model;

  let streamed = '';   // 当前这条回复已经流式发出的文字
  let failed = false;
  try {
    const q = query({ prompt: prompt(), options });
    for await (const m of q) {
      if (m.type === 'system' && m.subtype === 'init') {
        run.sessionId = m.session_id;
        busySessions.set(m.session_id, run);
        emit(run, { type: 'session', id: m.session_id });
      } else if (m.type === 'stream_event') {
        const e = m.event;
        if (e.type === 'message_start') streamed = '';
        else if (e.type === 'content_block_start' && e.content_block && e.content_block.type === 'thinking') emit(run, { type: 'thinking' });
        else if (e.type === 'content_block_delta' && e.delta) {
          if (e.delta.type === 'text_delta') { streamed += e.delta.text; emit(run, { type: 'delta', text: e.delta.text }); }
          else if (e.delta.type === 'thinking_delta') emit(run, { type: 'thinking' });
        }
      } else if (m.type === 'assistant' && !m.parent_tool_use_id) {
        const blocks = (m.message && m.message.content) || [];
        const full = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('');
        const synthetic = m.error || (m.message && m.message.model === '<synthetic>'); // 命令行自己生成的报错，由 result 统一处理
        if (full && !streamed && !synthetic) emit(run, { type: 'delta', text: full }); // 没收到流式片段时补发整段
        streamed = '';
      } else if (m.type === 'result') {
        if (m.subtype !== 'success' || m.is_error) {
          failed = true;
          const msg = String(m.result || (m.errors && m.errors.join('；')) || m.subtype || '出错了');
          const notLoggedIn = /not logged in|\/login|authentication|401/i.test(msg);
          if (notLoggedIn) authCache.at = 0;
          emit(run, { type: 'error', code: notLoggedIn ? 'not_logged_in' : 'failed', message: msg });
        }
        break;
      }
    }
  } catch (err) {
    if (!run.abort.signal.aborted) {
      failed = true;
      emit(run, { type: 'error', code: 'failed', message: String((err && err.message) || err) });
    }
  } finally {
    if (!failed) emit(run, { type: 'done', stopped: run.abort.signal.aborted });
    runs.delete(run.id);
    for (const [sid, r] of busySessions) if (r === run) busySessions.delete(sid);
    for (const res of run.listeners) { try { res.end(); } catch {} }
  }
}

// ---------- 静态文件 ----------
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/manifest.json': ['manifest.json', 'application/manifest+json; charset=utf-8'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
};

// ---------- 路由 ----------
async function handle(req, res) {
  const ip = clientIp(req);
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;

  const denied = !isPrivateIp(ip) ? '只能在家里的局域网内访问。'
    : !originOk(req) ? '请直接用电脑的地址打开这个页面。'
    : await deviceDenied(ip);
  if (denied) {
    console.log(`[拒绝] ${ip} ${req.method} ${p} —— ${denied}`);
    if (p.startsWith('/api/')) return sendJson(res, 403, { error: denied });
    res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>无法访问</title><body style="font:16px/1.6 system-ui;padding:24px"><h2>无法访问</h2><p>${denied}</p><p>只有在电脑上登记过的设备可以使用。</p>`);
    return;
  }

  // 公式渲染库 KaTeX：从本机 node_modules 提供，手机不需要访问外网
  const kx = /^\/katex\/(katex\.min\.js|katex\.min\.css|fonts\/[\w-]+\.(?:woff2|woff|ttf))$/.exec(p);
  if (req.method === 'GET' && kx) {
    const file = path.join(KATEX_DIR, ...kx[1].split('/'));
    const type = { js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', woff2: 'font/woff2', woff: 'font/woff', ttf: 'font/ttf' }[path.extname(file).slice(1)];
    fs.stat(file, (err) => {
      if (err) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'public, max-age=604800', 'X-Content-Type-Options': 'nosniff' });
      fs.createReadStream(file).pipe(res);
    });
    return;
  }

  if (req.method === 'GET' && STATIC[p]) {
    const [file, type] = STATIC[p];
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
    fs.createReadStream(path.join(PUBLIC_DIR, file)).pipe(res);
    return;
  }

  if (!p.startsWith('/api/')) { res.writeHead(404); res.end('not found'); return; }
  // 写操作必须是页面自己发的 JSON 请求
  if (req.method !== 'GET' && !/^application\/json/i.test(req.headers['content-type'] || '') && req.method !== 'DELETE') {
    return sendJson(res, 415, { error: 'bad content type' });
  }

  if (p === '/api/status' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, claudeLoggedIn: await claudeLoggedIn(), models: MODELS });
  }

  if (p === '/api/sessions' && req.method === 'GET') {
    const list = await listSessions({ dir: WORK_DIR, limit: 200 });
    return sendJson(res, 200, {
      sessions: list
        .sort((a, b) => b.lastModified - a.lastModified)
        .map((s) => ({
          id: s.sessionId,
          title: String(s.customTitle || s.summary || s.firstPrompt || '新对话').replace(FILE_TAG_RE, '').slice(0, 80),
          time: s.lastModified,
          busy: busySessions.has(s.sessionId),
        })),
    });
  }

  let m = /^\/api\/sessions\/([^/]+)$/.exec(p);
  if (m) {
    const id = m[1];
    if (!UUID_RE.test(id)) return sendJson(res, 400, { error: 'bad id' });
    if (req.method === 'GET') {
      const msgs = await getSessionMessages(id, { dir: WORK_DIR });
      return sendJson(res, 200, { messages: simplify(msgs), busy: busySessions.has(id) });
    }
    if (req.method === 'DELETE') {
      if (busySessions.has(id)) return sendJson(res, 409, { error: '这个对话还在回复中' });
      await deleteSession(id, { dir: WORK_DIR });
      return sendJson(res, 200, { ok: true });
    }
  }

  m = /^\/api\/sessions\/([^/]+)\/media\/(\d+)\/(\d+)$/.exec(p);
  if (m && req.method === 'GET') {
    if (!UUID_RE.test(m[1])) return sendJson(res, 400, { error: 'bad id' });
    const msgs = await getSessionMessages(m[1], { dir: WORK_DIR });
    const msg = msgs[+m[2]];
    const block = msg && msg.message && Array.isArray(msg.message.content) && msg.message.content[+m[3]];
    if (!block || block.type !== 'image' || !block.source || block.source.type !== 'base64') {
      res.writeHead(404); res.end(); return;
    }
    const type = /^image\/(jpeg|png|gif|webp)$/.test(block.source.media_type) ? block.source.media_type : 'image/jpeg';
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff' });
    res.end(Buffer.from(block.source.data, 'base64'));
    return;
  }

  if (p === '/api/stop' && req.method === 'POST') {
    const body = await readBody(req, 4096);
    const run = runs.get(String(body.runId || '')) || busySessions.get(String(body.sessionId || ''));
    if (run) run.abort.abort();
    return sendJson(res, 200, { ok: true });
  }

  if (p === '/api/chat' && req.method === 'POST') {
    const body = await readBody(req);
    const sessionId = body.sessionId ? String(body.sessionId) : '';
    if (sessionId && !UUID_RE.test(sessionId)) return sendJson(res, 400, { error: 'bad id' });
    if (sessionId && busySessions.has(sessionId)) return sendJson(res, 409, { error: '上一条还在回复中' });
    const attachments = Array.isArray(body.attachments) ? body.attachments.slice(0, MAX_ATTACHMENTS) : [];
    const model = MODELS.includes(body.model) ? body.model : DEFAULT_MODEL;
    if (!String(body.text || '').trim() && !attachments.length) return sendJson(res, 400, { error: '消息是空的' });
    const content = buildContent(body.text, attachments);

    const run = { id: crypto.randomUUID(), sessionId: sessionId || null, abort: new AbortController(), listeners: new Set() };
    runs.set(run.id, run);
    if (sessionId) busySessions.set(sessionId, run);

    res.writeHead(200, {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
    });
    run.listeners.add(res);
    // 手机锁屏或断网时不中断回复：回复会继续生成并保存，回来后刷新即可看到。
    res.on('close', () => run.listeners.delete(res));
    res.write(JSON.stringify({ type: 'run', id: run.id }) + '\n');
    runChat(run, { sessionId, content, model });
    return;
  }

  sendJson(res, 404, { error: 'not found' });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    const code = err && err.code === 413 ? 413 : err && err.code === 400 ? 400 : 500;
    if (code === 500) console.error('[错误]', err);
    if (!res.headersSent) sendJson(res, code, { error: code === 413 ? '文件太大' : String((err && err.message) || err) });
    else { try { res.end(); } catch {} }
  });
});
server.requestTimeout = 0;
server.headersTimeout = 60000;

server.on('error', (err) => {
  console.error(err.code === 'EADDRINUSE' ? `端口 ${config.port} 已被占用（服务可能已经在运行）。` : err);
  process.exit(1);
});

server.listen(config.port, '0.0.0.0', async () => {
  const ips = Object.values(os.networkInterfaces()).flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal && isPrivateIp(i.address))
    .map((i) => i.address);
  console.log('');
  console.log('  Claude 手机版已启动（关闭这个窗口即停止）');
  console.log('');
  for (const ip of ips) console.log(`  手机浏览器打开:  http://${ip}:${config.port}`);
  console.log('');
  if (config.allowedDevices.length) {
    console.log('  允许访问的设备（其他设备会被拒绝）:');
    for (const d of config.allowedDevices) console.log(`    ${d.name || '设备'}  ${d.ip}`);
  } else {
    console.log('  [注意] config.json 里没有登记任何设备，目前只有这台电脑自己能打开页面。');
  }
  console.log('');
  const ok = await claudeLoggedIn();
  if (ok === false) {
    console.log('  [注意] Claude Code 还没有登录，手机上发消息会提示未登录。');
    console.log('         登录方法见 使用说明.md');
    console.log('');
  }
});
