export default {
  fetch(request: Request): Response {
    const url = new URL(request.url);
    return Response.json({ ok: true, test: "minimal-runtime", path: url.pathname, timestamp: Date.now() });
  }
};
