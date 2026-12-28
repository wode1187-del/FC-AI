/**
 * FC-AI 生图工作台 · NAS 配置同步服务
 *
 * 作用：把工作台的 API 配置（baseUrl / apiKey / 已验证模型 / 提示词优化 API / 云端换色 API）
 * 以一份 JSON 存在 NAS 上，任何电脑打开工作台都会自动拉回，不必重新配置。
 *
 * 依赖：Node 18+，零第三方依赖（只用 node:http / node:fs）。
 *
 * 接口：
 *   GET  /health   → { ok, hasConfig, updatedAt }
 *   GET  /config   → 配置 JSON（文件不存在时返回 {}）
 *   PUT  /config   → 覆盖写入（原子写：先写 .tmp 再 rename）
 *
 * 环境变量：
 *   PORT     监听端口，默认 8080
 *   DATA_DIR 数据目录，默认 /data（容器内挂 volume）
 *   FC_TOKEN 可选访问令牌；设置后所有请求需带 X-FC-Token 头
 */
import http from 'node:http';
import fsp from 'node:fs/promises';
import path from 'node:path';

const PORT = Number(process.env.PORT || 8080);
const DATA_DIR = process.env.DATA_DIR || '/data';
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const TOKEN = (process.env.FC_TOKEN || '').trim();
const MAX_BODY = 2 * 1024 * 1024; // 2MB，配置远小于此

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,PUT,POST,OPTIONS,HEAD');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,X-FC-Token');
  res.setHeader('Access-Control-Max-Age', '86400');
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(text),
  });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  setCors(res);
  const url = new URL(req.url || '/', 'http://localhost');
  const route = url.pathname.replace(/\/+$/, '') || '/';

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  if (TOKEN && req.headers['x-fc-token'] !== TOKEN) {
    sendJson(res, 401, { ok: false, error: 'unauthorized' });
    return;
  }

  if (route === '/health') {
    let updatedAt = null;
    try {
      const raw = await fsp.readFile(CONFIG_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      updatedAt = parsed.updatedAt || null;
    } catch (e) {
      if (e && e.code !== 'ENOENT') {
        console.error('[health] read failed:', e.message);
      }
    }
    sendJson(res, 200, { ok: true, hasConfig: !!updatedAt, updatedAt });
    return;
  }

  if (route === '/config' || route === '/') {
    if (req.method === 'GET' || req.method === 'HEAD') {
      try {
        const raw = await fsp.readFile(CONFIG_FILE, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(raw);
      } catch (e) {
        if (e && e.code === 'ENOENT') {
          sendJson(res, 200, {});
        } else {
          console.error('[get] read failed:', e && e.message);
          sendJson(res, 500, { ok: false, error: String((e && e.message) || e) });
        }
      }
      return;
    }

    if (req.method === 'PUT' || req.method === 'POST') {
      try {
        const raw = await readBody(req);
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('配置必须是 JSON 对象');
        }
        await fsp.mkdir(DATA_DIR, { recursive: true });
        const tmpFile = `${CONFIG_FILE}.tmp`;
        await fsp.writeFile(tmpFile, JSON.stringify(parsed, null, 2), 'utf8');
        await fsp.rename(tmpFile, CONFIG_FILE);
        console.log(`[config] saved ${new Date().toISOString()} bytes=${Buffer.byteLength(raw)}`);
        sendJson(res, 200, { ok: true, updatedAt: parsed.updatedAt || null });
      } catch (e) {
        console.error('[put] failed:', e && e.message);
        sendJson(res, 400, { ok: false, error: String((e && e.message) || e) });
      }
      return;
    }

    sendJson(res, 405, { ok: false, error: 'method not allowed' });
    return;
  }

  sendJson(res, 404, { ok: false, error: 'not found' });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[fc-ai-config] listening on :${PORT} data=${CONFIG_FILE} auth=${TOKEN ? 'token' : 'none'}`);
});
