// stilAR upload Worker.
//
// The website cannot write to R2 directly without handing out bucket credentials, so every upload
// comes through here. The Worker checks the caller's Firebase ID token, then stores the file under
// that caller's own uid, so nobody can write into anyone else's folder whatever the request says.
//
// Routes (all except GET need "Authorization: Bearer <Firebase ID token>"):
//   PUT    /upload/{itemId}/{slot}   slot is model.glb, video.mp4 or thumb.png
//   DELETE /upload/{itemId}          removes every file for that item
//   GET    /files/{key}              serves a file; used for local dev, and as a fallback when the
//                                    bucket has no public URL

import { createRemoteJWKSet, jwtVerify } from 'jose';

export interface Env {
  BUCKET: R2Bucket;
  FIREBASE_PROJECT_ID: string;
  /** Comma-separated origins allowed to call the Worker, e.g. "http://localhost:5173,https://stylear-c025e.web.app". */
  ALLOWED_ORIGINS: string;
}

// Google rotates the keys that sign Firebase ID tokens; jose caches this set and refetches on a miss.
const JWKS = createRemoteJWKSet(
  new URL('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com'),
);

const MB = 1024 * 1024;

/** What each slot accepts. The magic bytes stop a renamed file of some other type being stored. */
const SLOTS: Record<string, { maxBytes: number; contentType: string; magic: (head: Uint8Array) => boolean }> = {
  'model.glb': {
    maxBytes: 50 * MB,
    contentType: 'model/gltf-binary',
    magic: (h) => h[0] === 0x67 && h[1] === 0x6c && h[2] === 0x54 && h[3] === 0x46, // "glTF"
  },
  'video.mp4': {
    maxBytes: 100 * MB,
    contentType: 'video/mp4',
    magic: (h) => h[4] === 0x66 && h[5] === 0x74 && h[6] === 0x79 && h[7] === 0x70, // "ftyp" at offset 4
  },
  'thumb.png': {
    maxBytes: 1 * MB,
    contentType: 'image/png',
    magic: (h) => h[0] === 0x89 && h[1] === 0x50 && h[2] === 0x4e && h[3] === 0x47, // "\x89PNG"
  },
};

// Firestore auto-generated ids are 20 alphanumerics. Holding the Worker to the same shape keeps
// keys predictable and stops path tricks like "..".
const ITEM_ID = /^[A-Za-z0-9]{20}$/;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const cors = corsHeaders(request, env);
    if (request.method === 'OPTIONS')
      return new Response(null, { status: 204, headers: cors });

    try {
      const response = await route(request, env);
      for (const [k, v] of Object.entries(cors))
        response.headers.set(k, v);
      return response;
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      const message = e instanceof Error ? e.message : String(e);
      if (status === 500)
        console.error(e);
      return json({ error: message }, status, cors);
    }
  },
};

async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const parts = url.pathname.split('/').filter(Boolean);

  if (request.method === 'GET' && parts[0] === 'files')
    return serveFile(env, parts.slice(1).join('/'));

  if (parts[0] !== 'upload')
    throw new HttpError(404, 'Not found');

  const uid = await verifyCaller(request, env);
  const itemId = parts[1];
  if (!itemId || !ITEM_ID.test(itemId))
    throw new HttpError(400, 'Bad item id');

  if (request.method === 'PUT' && parts.length === 3)
    return putFile(request, env, uid, itemId, parts[2]);

  if (request.method === 'DELETE' && parts.length === 2)
    return deleteItem(env, uid, itemId);

  throw new HttpError(405, 'Method not allowed');
}

/** Returns the uid of a valid Firebase ID token for this project, or throws 401. */
async function verifyCaller(request: Request, env: Env): Promise<string> {
  const header = request.headers.get('Authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token)
    throw new HttpError(401, 'Sign in first');

  try {
    const { payload } = await jwtVerify(token, JWKS, {
      issuer: `https://securetoken.google.com/${env.FIREBASE_PROJECT_ID}`,
      audience: env.FIREBASE_PROJECT_ID,
    });
    if (typeof payload.sub !== 'string' || payload.sub.length === 0)
      throw new Error('no subject');
    return payload.sub;
  } catch {
    throw new HttpError(401, 'Sign-in expired or invalid; sign in again');
  }
}

async function putFile(request: Request, env: Env, uid: string, itemId: string, slot: string): Promise<Response> {
  const rule = SLOTS[slot];
  if (!rule)
    throw new HttpError(400, `Unknown file slot "${slot}"`);

  // R2 needs the length up front to stream, and checking it here rejects an oversized file before
  // any of it is read.
  const length = Number(request.headers.get('Content-Length'));
  if (!Number.isFinite(length) || length <= 0)
    throw new HttpError(411, 'Content-Length required');
  if (length > rule.maxBytes)
    throw new HttpError(413, `File too large: limit is ${rule.maxBytes / MB} MB`);
  if (!request.body)
    throw new HttpError(400, 'Empty body');

  // Stream straight through to R2 rather than buffering, so a 100 MB video does not need 100 MB of
  // Worker memory. The first bytes are checked on the way past; a wrong type aborts the write.
  const head = new Uint8Array(8);
  let seen = 0;
  const check = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (seen < head.length) {
        const take = Math.min(head.length - seen, chunk.length);
        head.set(chunk.subarray(0, take), seen);
        seen += take;
        if (seen === head.length && !rule.magic(head))
          throw new HttpError(415, `That file is not a valid ${slot.split('.')[1].toUpperCase()}`);
      }
      controller.enqueue(chunk);
    },
  });

  const fixed = new FixedLengthStream(length);
  const key = `user-content/${uid}/${itemId}/${slot}`;
  const piping = request.body.pipeThrough(check).pipeTo(fixed.writable);
  const storing = env.BUCKET.put(key, fixed.readable, {
    httpMetadata: { contentType: rule.contentType, cacheControl: 'public, max-age=31536000, immutable' },
    customMetadata: { ownerUid: uid },
  });

  try {
    await Promise.all([piping, storing]);
  } catch (e) {
    // Do not leave a half-checked file behind.
    await env.BUCKET.delete(key).catch(() => {});
    throw e instanceof HttpError ? e : new HttpError(400, 'Upload failed or was interrupted');
  }

  return json({ key, size: length }, 201);
}

async function deleteItem(env: Env, uid: string, itemId: string): Promise<Response> {
  const prefix = `user-content/${uid}/${itemId}/`;
  const listed = await env.BUCKET.list({ prefix });
  const keys = listed.objects.map((o) => o.key);
  if (keys.length > 0)
    await env.BUCKET.delete(keys);
  return json({ deleted: keys.length }, 200);
}

async function serveFile(env: Env, key: string): Promise<Response> {
  if (!key.startsWith('user-content/') || key.includes('..'))
    throw new HttpError(404, 'Not found');

  const object = await env.BUCKET.get(key);
  if (!object)
    throw new HttpError(404, 'Not found');

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set('ETag', object.httpEtag);
  return new Response(object.body, { headers });
}

function corsHeaders(request: Request, env: Env): Record<string, string> {
  const origin = request.headers.get('Origin') ?? '';
  const allowed = env.ALLOWED_ORIGINS.split(',').map((s) => s.trim());
  const headers: Record<string, string> = {
    'Access-Control-Allow-Methods': 'GET, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
  if (allowed.includes(origin))
    headers['Access-Control-Allow-Origin'] = origin;
  return headers;
}

function json(body: unknown, status: number, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...extra },
  });
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}
