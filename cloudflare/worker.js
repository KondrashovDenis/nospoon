/**
 * NoSpoon relay v2 — Cloudflare Worker
 *
 * Клиент не знает ключа хранилища: загрузка и скачивание идут через relay,
 * ключ Pinata лежит секретом в Cloudflare.
 * Relay не знает ключей досок: доска адресуется хешем ключа (32 hex),
 * содержимое зашифровано на клиенте (конверт NSP2).
 * Срок жизни считает relay по своим часам: по истечении запись исчезает
 * из KV, а файл снимается с пина в IPFS.
 *
 * Запасной режим: если Pinata недоступна, отказала в загрузке или ключ не
 * задан, сообщение всё равно принимается и живёт только в KV до истечения
 * срока (storage: "relay", идентификатор "kv…" вместо CID). Отправка не
 * зависит от стороннего хранилища; счётчик relay_only в /stats показывает,
 * сколько раз это случилось.
 *
 * KV (SPOON_KV):
 *   board:<id>  — JSON [{cid, published_at, expires_at}], живёт до истечения последнего сообщения
 *   blob:<cid>  — зашифрованный конверт, живёт до expires_at
 *   pin:<cid>   — маркер для уборки (metadata.e = expires_at), удаляется после unpin
 *   stats       — счётчики
 *
 * Secrets:  PINATA_JWT
 * Bindings: PUBLISH_LIMITER, READ_LIMITER (rate limiting)
 *
 * Endpoints:
 *   POST /v2/board/:id/publish?ttl=<sec>   тело — байты конверта → {cid, expires_at}
 *   GET  /v2/board/:id/feed                список активных сообщений
 *   GET  /v2/board/:id/blob/:cid           байты конверта
 *   GET  /stats                            агрегированная статистика
 *   GET  /health                           состояние хранилища для мониторинга
 *   POST /track/download                   счётчик кликов «скачать» на лендинге
 *
 * Здоровье хранилища (KV-ключ health): cron дважды в час закрепляет и тут же
 * снимает пробный конверт — проверяется ровно то, что нужно сообщениям.
 * Отказ при настоящей публикации записывается сразу, не дожидаясь пробы.
 */

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

const MAGIC = [0x4e, 0x53, 0x50, 0x32]; // "NSP2"
const MIN_BLOB_BYTES = 4 + 1 + 24 + 12 + 5 + 16; // magic, flags, nonce, заголовок, минимальный .bin, mac
const MAX_BLOB_BYTES = 64 * 1024;
const MIN_TTL_SECONDS = 60;
const MAX_TTL_SECONDS = 7 * 24 * 60 * 60;
const MAX_ENTRIES_PER_BOARD = 100;
const SWEEP_BATCH = 15; // unpin за один запуск cron — с запасом до лимита подзапросов
const RELAY_ONLY_PREFIX = 'kv'; // идентификатор сообщения, которого нет в IPFS
const PIN_TIMEOUT_MS = 12000;

const BOARD_ID_RE = /^[0-9a-f]{32}$/;
const CID_RE = /^[A-Za-z0-9]{32,80}$/;

const PUBLISH_RE = /^\/v2\/board\/([^/]+)\/publish$/;
const FEED_RE = /^\/v2\/board\/([^/]+)\/feed$/;
const BLOB_RE = /^\/v2\/board\/([^/]+)\/blob\/([^/]+)$/;

class HttpError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

/** Хранилище не приняло файл; reason — короткий код причины для мониторинга. */
class StorageError extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const path = url.pathname;
    const ip = request.headers.get('cf-connecting-ip') || 'unknown';

    try {
      let m;

      if (request.method === 'POST' && (m = path.match(PUBLISH_RE))) {
        await limit(env.PUBLISH_LIMITER, `pub:${ip}`);
        return await handlePublish(request, env, ctx, url, boardId(m[1]));
      }

      if (request.method === 'GET' && (m = path.match(FEED_RE))) {
        await limit(env.READ_LIMITER, `read:${ip}`);
        return await handleFeed(env, boardId(m[1]));
      }

      if (request.method === 'GET' && (m = path.match(BLOB_RE))) {
        await limit(env.READ_LIMITER, `read:${ip}`);
        return await handleBlob(env, boardId(m[1]), m[2]);
      }

      if (request.method === 'GET' && path === '/stats') {
        await limit(env.READ_LIMITER, `read:${ip}`);
        return await handleStats(env);
      }

      if (request.method === 'GET' && path === '/health') {
        await limit(env.READ_LIMITER, `read:${ip}`);
        return await handleHealth(env);
      }

      if (request.method === 'POST' && path === '/track/download') {
        await limit(env.PUBLISH_LIMITER, `track:${ip}`);
        ctx.waitUntil(incrementStats(env, ['downloads']));
        return json({ success: true });
      }

      return json({ error: 'not_found' }, 404);
    } catch (error) {
      if (error instanceof HttpError) {
        return json({ error: error.code }, error.status);
      }
      console.error('unhandled', error && error.message);
      return json({ error: 'internal_error' }, 500);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(Promise.allSettled([sweepExpired(env), probeStorage(env)]));
  },
};

function boardId(raw) {
  if (!BOARD_ID_RE.test(raw)) throw new HttpError(400, 'bad_board_id');
  return raw;
}

async function limit(limiter, key) {
  if (!limiter) return; // binding не настроен — не блокируем
  const { success } = await limiter.limit({ key });
  if (!success) throw new HttpError(429, 'rate_limited');
}

async function handlePublish(request, env, ctx, url, id) {
  const ttl = Number(url.searchParams.get('ttl'));
  if (!Number.isInteger(ttl) || ttl < MIN_TTL_SECONDS || ttl > MAX_TTL_SECONDS) {
    throw new HttpError(400, 'bad_ttl');
  }

  const declared = Number(request.headers.get('content-length') || 0);
  if (declared > MAX_BLOB_BYTES) throw new HttpError(413, 'too_large');

  const buf = await request.arrayBuffer();
  if (buf.byteLength > MAX_BLOB_BYTES) throw new HttpError(413, 'too_large');
  if (buf.byteLength < MIN_BLOB_BYTES) throw new HttpError(400, 'bad_envelope');

  const head = new Uint8Array(buf, 0, MAGIC.length);
  if (!MAGIC.every((b, i) => head[i] === b)) throw new HttpError(400, 'bad_envelope');

  const now = Date.now();
  const expiresAt = now + ttl * 1000;

  const { cid, storage } = await storeEnvelope(env, ctx, buf, expiresAt);

  await env.SPOON_KV.put(`blob:${cid}`, buf, { expirationTtl: ttl + 60 });
  if (storage === 'ipfs') {
    await env.SPOON_KV.put(`pin:${cid}`, '1', { metadata: { e: expiresAt } });
  }

  const key = `board:${id}`;
  const existing = (await env.SPOON_KV.get(key, 'json')) || [];
  const active = existing.filter((e) => e.expires_at > now && e.cid !== cid);
  const entry = { cid, published_at: now, expires_at: expiresAt, storage };
  const updated = [entry, ...active].slice(0, MAX_ENTRIES_PER_BOARD);
  const lastExpiry = Math.max(...updated.map((e) => e.expires_at));

  await env.SPOON_KV.put(key, JSON.stringify(updated), {
    expirationTtl: Math.max(60, Math.ceil((lastExpiry - now) / 1000) + 60),
  });

  ctx.waitUntil(
    incrementStats(env, storage === 'ipfs' ? ['total_messages'] : ['total_messages', 'relay_only']),
  );

  return json({ success: true, ...entry });
}

/**
 * Закрепить конверт в IPFS; если не вышло — принять в запасном режиме,
 * когда единственная копия лежит в KV relay.
 */
async function storeEnvelope(env, ctx, buf, expiresAt) {
  let reason = 'no_key';
  if (env.PINATA_JWT) {
    try {
      return { cid: await pinToIpfs(env, buf, expiresAt), storage: 'ipfs' };
    } catch (error) {
      reason = error.reason || 'pin_error';
      console.error('ipfs unavailable, storing on relay only:', reason);
    }
  }
  // Мониторинг узнаёт об отказе сразу, не дожидаясь очередной пробы
  ctx.waitUntil(recordHealth(env, 'fail', reason));

  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
  const hex = Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
  return { cid: `${RELAY_ONLY_PREFIX}${hex.slice(0, 44)}`, storage: 'relay' };
}

async function activeEntries(env, id) {
  const entries = (await env.SPOON_KV.get(`board:${id}`, 'json')) || [];
  const now = Date.now();
  return entries.filter((e) => e.expires_at > now);
}

async function handleFeed(env, id) {
  const entries = await activeEntries(env, id);
  return json({ count: entries.length, entries }, 200, { 'Cache-Control': 'no-store' });
}

async function handleBlob(env, id, cid) {
  if (!CID_RE.test(cid)) throw new HttpError(400, 'bad_cid');

  // Отдаём только то, что числится в активной ленте этой доски:
  // истёкшее сообщение через relay не скачать, даже зная CID.
  const entries = await activeEntries(env, id);
  const entry = entries.find((e) => e.cid === cid);
  if (!entry) throw new HttpError(404, 'not_found');

  let buf = await env.SPOON_KV.get(`blob:${cid}`, 'arrayBuffer');
  // Копии в KV нет (не успела разойтись по регионам) — берём из IPFS,
  // если сообщение там есть
  if (!buf && entry.storage !== 'relay' && !cid.startsWith(RELAY_ONLY_PREFIX)) {
    buf = await fetchFromIpfs(env, cid);
  }
  if (!buf) throw new HttpError(502, 'storage_error');

  return new Response(buf, {
    headers: {
      'Content-Type': 'application/octet-stream',
      'Cache-Control': 'no-store',
      ...CORS_HEADERS,
    },
  });
}

async function handleStats(env) {
  const stats = (await env.SPOON_KV.get('stats', 'json')) || {};
  const list = await env.SPOON_KV.list({ prefix: 'board:' });

  return json(
    {
      total_messages: stats.total_messages || 0,
      boards: list.keys.length,
      downloads: stats.downloads || 0,
      relay_only: stats.relay_only || 0,
      updated_at: Date.now(),
    },
    200,
    { 'Cache-Control': 'public, max-age=60' },
  );
}

// ── Хранилище: Pinata ────────────────────────────────────────

function pinataApi(env) {
  return env.PINATA_API || 'https://api.pinata.cloud';
}

function pinataGateway(env) {
  return env.PINATA_GATEWAY || 'https://gateway.pinata.cloud';
}

async function pinToIpfs(env, buf, expiresAt, name = 'message.bin') {
  const form = new FormData();
  form.append('file', new Blob([buf], { type: 'application/octet-stream' }), name);
  form.append(
    'pinataMetadata',
    JSON.stringify({ name, keyvalues: { expires_at: String(expiresAt) } }),
  );

  let response;
  try {
    response = await fetch(`${pinataApi(env)}/pinning/pinFileToIPFS`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.PINATA_JWT}` },
      body: form,
      signal: AbortSignal.timeout(PIN_TIMEOUT_MS),
    });
  } catch (error) {
    throw new StorageError(error && error.name === 'TimeoutError' ? 'pin_timeout' : 'pin_network');
  }

  if (!response.ok) {
    throw new StorageError(`pin_http_${response.status}`);
  }

  let data;
  try {
    data = await response.json();
  } catch (error) {
    throw new StorageError('pin_bad_response');
  }
  if (!data.IpfsHash || !CID_RE.test(data.IpfsHash)) {
    throw new StorageError('pin_bad_response');
  }
  return data.IpfsHash;
}

// ── Здоровье хранилища ───────────────────────────────────────

/** Записать состояние хранилища; since — с какого момента оно такое. */
async function recordHealth(env, storage, detail) {
  const previous = (await env.SPOON_KV.get('health', 'json')) || {};
  const now = Date.now();
  await env.SPOON_KV.put(
    'health',
    JSON.stringify({
      storage,
      detail,
      checked_at: now,
      since: previous.storage === storage && previous.since ? previous.since : now,
    }),
  );
}

/** Cron: закрепить и сразу снять пробный конверт — того же вида, что сообщения. */
async function probeStorage(env) {
  if (!env.PINATA_JWT) return recordHealth(env, 'fail', 'no_key');

  const probe = new Uint8Array(MIN_BLOB_BYTES + 32);
  crypto.getRandomValues(probe);
  probe.set(MAGIC, 0);
  probe[MAGIC.length] = 0;

  let cid;
  try {
    cid = await pinToIpfs(env, probe.buffer, Date.now(), 'healthcheck.bin');
  } catch (error) {
    return recordHealth(env, 'fail', error.reason || 'pin_error');
  }

  // Не удалось снять сразу — оставляем маркер, уборка доделает
  if (!(await unpin(env, cid))) {
    await env.SPOON_KV.put(`pin:${cid}`, '1', { metadata: { e: Date.now() } });
  }
  return recordHealth(env, 'ok', '');
}

async function handleHealth(env) {
  const [health, stats] = await Promise.all([
    env.SPOON_KV.get('health', 'json'),
    env.SPOON_KV.get('stats', 'json'),
  ]);

  return json(
    {
      relay: 'ok',
      storage: (health && health.storage) || 'unknown',
      detail: (health && health.detail) || '',
      checked_at: (health && health.checked_at) || 0,
      since: (health && health.since) || 0,
      relay_only: (stats && stats.relay_only) || 0,
      now: Date.now(),
    },
    200,
    { 'Cache-Control': 'no-store' },
  );
}

async function fetchFromIpfs(env, cid) {
  try {
    const response = await fetch(`${pinataGateway(env)}/ipfs/${cid}`, {
      headers: env.PINATA_JWT ? { Authorization: `Bearer ${env.PINATA_JWT}` } : {},
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) return null;
    const buf = await response.arrayBuffer();
    return buf.byteLength <= MAX_BLOB_BYTES ? buf : null;
  } catch (error) {
    return null;
  }
}

/** true — файл снят с пина либо его там уже нет; false — повторить позже. */
async function unpin(env, cid) {
  try {
    const response = await fetch(`${pinataApi(env)}/pinning/unpin/${cid}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${env.PINATA_JWT}` },
      signal: AbortSignal.timeout(10000),
    });
    if (response.ok) return true;
    // 400/404 — не закреплён или неизвестен: убирать больше нечего
    return response.status === 400 || response.status === 404;
  } catch (error) {
    return false;
  }
}

/** Cron: снять с пина файлы истёкших сообщений. */
async function sweepExpired(env) {
  if (!env.PINATA_JWT) return 0;

  const now = Date.now();
  let cursor;
  let removed = 0;

  do {
    const page = await env.SPOON_KV.list({ prefix: 'pin:', cursor });
    for (const key of page.keys) {
      const expiresAt = key.metadata && key.metadata.e;
      if (expiresAt && expiresAt > now) continue;

      if (await unpin(env, key.name.slice('pin:'.length))) {
        await env.SPOON_KV.delete(key.name);
        removed++;
      }
      if (removed >= SWEEP_BATCH) return removed;
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);

  return removed;
}

// ── Служебное ────────────────────────────────────────────────

async function incrementStats(env, fields) {
  const stats = (await env.SPOON_KV.get('stats', 'json')) || {};
  for (const field of fields) {
    stats[field] = (stats[field] || 0) + 1;
  }
  await env.SPOON_KV.put('stats', JSON.stringify(stats));
}

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}
