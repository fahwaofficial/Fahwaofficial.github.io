import { Hono } from 'hono';
const app = new Hono();
app.get('/health', (c) => c.json({ ok: true, test: 'hono-only', timestamp: Date.now() }));
export default app;
