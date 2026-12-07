import { Address } from '@ton/core';
export default {
  fetch(): Response {
    const sample = Address.parse('EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c');
    return Response.json({ ok: true, test: 'ton-core-only', parsed: sample.toRawString() });
  }
};
