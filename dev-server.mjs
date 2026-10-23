// Local test server: serves public/ and sends /api/* to the Worker's fetch handler.
// Usage: node dev-server.mjs   then open http://localhost:8787
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import worker from './src/index.js';

const PORT = Number(process.env.PORT) || 8787;
const publicDir = new URL('./public/', import.meta.url);
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };

http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  if (url.pathname.startsWith('/api/')) {
    try {
      const response = await worker.fetch(new Request(url, { method: req.method }));
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(await response.text());
    } catch (e) {
      // An uncaught rejection here would stop the whole dev server
      console.error(e);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Dev server error: ' + e.message }));
    }
    return;
  }
  // Only plain file names directly inside public/, so no path can reach outside it
  const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
  const ext = name.slice(name.lastIndexOf('.'));
  if (!/^[\w.-]+$/.test(name) || !TYPES[ext]) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }
  try {
    const body = await readFile(new URL(name, publicDir));
    res.writeHead(200, { 'Content-Type': TYPES[ext] });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end('Not found');
  }
}).listen(PORT, () => console.log(`Trailblazer Cert Counter on http://localhost:${PORT}`));
