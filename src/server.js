import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EventStore } from './store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml'
};

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

export function createServer(store = new EventStore()) {
  return http.createServer((req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

    // REST API routes
    if (pathname === '/api/health' && req.method === 'GET') {
      return sendJson(res, 200, { status: 'ok', synced_at: store.state.synced_at });
    }

    if (pathname === '/api/meetings' && req.method === 'GET') {
      const result = store.getAll({
        source: url.searchParams.get('source'),
        hasConflicts: url.searchParams.get('hasConflicts'),
        status: url.searchParams.get('status'),
        search: url.searchParams.get('search')
      });
      return sendJson(res, 200, result);
    }

    if (pathname.startsWith('/api/meetings/') && req.method === 'GET') {
      const id = decodeURIComponent(pathname.slice('/api/meetings/'.length));
      const meeting = store.getById(id);
      if (!meeting) {
        return sendJson(res, 404, { error: `Meeting "${id}" not found` });
      }
      return sendJson(res, 200, meeting);
    }

    if (pathname === '/api/sync' && req.method === 'POST') {
      const state = store.sync();
      return sendJson(res, 200, {
        message: 'Re-sync completed',
        synced_at: state.synced_at,
        summary: state.summary
      });
    }

    if (pathname.startsWith('/api/')) {
      return sendJson(res, 404, { error: 'Not found' });
    }

    // Static frontend serving
    const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const filePath = path.resolve(PUBLIC_DIR, relPath);
    if (!filePath.startsWith(PUBLIC_DIR)) {
      res.writeHead(403);
      return res.end('Forbidden');
    }

    fs.readFile(filePath, (err, content) => {
      if (err) {
        res.writeHead(404);
        return res.end('Not found');
      }
      const ext = path.extname(filePath);
      res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
      res.end(content);
    });
  });
}

// Start server when run directly
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const PORT = Number(process.env.PORT) || 3000;
  const server = createServer();
  server.listen(PORT, () => {
    console.log(`Event Sync Service running at http://localhost:${PORT}`);
  });
}
