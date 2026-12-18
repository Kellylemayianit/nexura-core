import { ApiError } from './errors.js';

export const cors = () => ({
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
  'access-control-allow-headers': 'content-type,x-api-key,x-admin-key,authorization',
});

export const json = (data, status = 200, extraHeaders = {}) =>
  new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { 'content-type': 'application/json', ...cors(), ...extraHeaders },
  });

const MAX_BODY = 1_000_000; // 1 MB

// Strict JSON body reader for the product APIs: empty body = {}, bad JSON = 400.
export async function readJson(request) {
  const text = await request.text();
  if (text.length > MAX_BODY) throw new ApiError(413, 'BODY_TOO_LARGE', 'request body is limited to 1 MB');
  if (!text.trim()) return {};
  let v;
  try { v = JSON.parse(text); } catch { throw new ApiError(400, 'BAD_JSON', 'request body must be valid JSON'); }
  if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new ApiError(400, 'BAD_JSON', 'request body must be a JSON object');
  return v;
}
