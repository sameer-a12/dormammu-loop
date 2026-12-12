import http from 'node:http';
import express from 'express';

export const MAX_SLOW_MS = 60_000;

const CITIES = new Map([
  ['delhi', { city: 'Delhi', temperature: 40 }],
  ['dubai', { city: 'Dubai', temperature: 38 }],
  ['london', { city: 'London', temperature: 18 }],
  ['oslo', { city: 'Oslo', temperature: 5 }],
]);

const SUPPLIERS = [
  { path: '/supplier-a/price', supplier: 'supplierA', price: 120 },
  { path: '/supplier-b/price', supplier: 'supplierB', price: 110 },
];

function readText(req, name) {
  const value = req.query[name];
  if (value === undefined) return { error: `${name} is required` };
  if (typeof value !== 'string') return { error: `${name} must be given once` };
  const text = value.trim();
  if (text === '') return { error: `${name} is required` };
  return { text };
}

export function createMockApi() {
  const app = express();

  app.get('/weather', (req, res) => {
    const { text, error } = readText(req, 'city');
    if (error) return res.status(400).json({ error });
    const found = CITIES.get(text.toLowerCase());
    if (!found) return res.status(404).json({ error: `unknown city "${text}"` });
    return res.json({ ...found, unit: 'C' });
  });

  for (const { path, supplier, price } of SUPPLIERS) {
    app.get(path, (req, res) => {
      const { text, error } = readText(req, 'product');
      if (error) return res.status(400).json({ error });
      return res.json({ supplier, product: text, price });
    });
  }

  app.get('/slow', (req, res) => {
    const raw = req.query.ms;
    const ms = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!(ms <= MAX_SLOW_MS)) {
      return res.status(400).json({ error: `ms must be a whole number from 0 to ${MAX_SLOW_MS}` });
    }
    const timer = setTimeout(() => res.json({ waitedMs: ms }), ms);
    res.on('close', () => clearTimeout(timer));
  });

  app.use((req, res) => {
    res.status(404).json({ error: 'not found' });
  });

  return app;
}

export function startMockApi({ port, host = '127.0.0.1' }) {
  const server = http.createServer(createMockApi());
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.once('listening', () => {
      server.off('error', reject);
      const url = `http://${host}:${server.address().port}`;
      function close() {
        return new Promise((done, fail) => {
          server.close((err) => (err ? fail(err) : done()));
          server.closeAllConnections();
        });
      }
      resolve({ server, url, close });
    });
    server.listen(port, host);
  });
}
