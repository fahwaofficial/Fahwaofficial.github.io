import { Hono } from 'hono';
import { Address } from '@ton/core';
const app = new Hono();
app.get('/health', (c) => {
  const sample = Address.parse('EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c');
  return c.json({ ok: true, test: 'hono-plus-ton-core', parsed: sample.toRawString(), timestamp: Date.now() });
});
export default app;
