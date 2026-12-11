// Danh sách STUN/TURN gửi cho client (cùng cách làm với ../../server.js).
// Cloudflare Realtime TURN: xin credential tạm thời; tài khoản 1 lỗi CF_ATTEMPTS lần liên tiếp thì chuyển sang tài khoản 2,
// rồi dùng tạm credential cũ, cuối cùng mới tới ICE_SERVERS_JSON.
const CF_TTL = 86400;
const CF_RETRY_MS = 5 * 60 * 1000;
const CF_ATTEMPTS = 3;
const CF_ATTEMPT_GAP_MS = 400;

function accounts(env) {
  return ['', '_2']
    .map((suffix, i) => ({ n: i + 1, keyId: env['CF_TURN_KEY_ID' + suffix], token: env['CF_TURN_API_TOKEN' + suffix] }))
    .filter((a) => a.keyId && a.token);
}

function fallback(env) {
  if (!env.ICE_SERVERS_JSON) return null;
  try { return JSON.parse(env.ICE_SERVERS_JSON); }
  catch { console.error('ICE_SERVERS_JSON không phải JSON hợp lệ, bỏ qua.'); return null; }
}

async function fetchCf(env, acc) {
  const base = env.CF_TURN_API_BASE || 'https://rtc.live.cloudflare.com';
  const r = await fetch(`${base}/v1/turn/keys/${encodeURIComponent(acc.keyId)}/credentials/generate-ice-servers`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${acc.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ttl: CF_TTL }),
    signal: AbortSignal.timeout(5000),
  });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const j = await r.json();
  const servers = Array.isArray(j.iceServers) ? j.iceServers : j.iceServers ? [j.iceServers] : null;
  if (!servers || !servers.length) throw new Error('phản hồi không có iceServers');
  return servers;
}

export async function getIceServers(env, storage) {
  let stale = null;
  for (const acc of accounts(env)) {
    const key = 'turn:' + acc.n;
    const state = (await storage.get(key)) || {};
    const now = Date.now();
    const age = now - (state.at || 0);
    if (state.servers && state.keyId === acc.keyId && age < (CF_TTL * 1000) / 2) return state.servers;
    if (state.servers && !stale && age < CF_TTL * 1000) stale = state.servers;
    if (state.retryAt > now) continue;                 // đang tạm nghỉ vì vừa lỗi

    let lastErr;
    for (let k = 1; k <= CF_ATTEMPTS; k++) {
      try {
        const servers = await fetchCf(env, acc);
        await storage.put(key, { servers, at: Date.now(), keyId: acc.keyId, retryAt: 0 });
        console.log(`Cloudflare TURN: đang dùng tài khoản ${acc.n}`);
        return servers;
      } catch (e) {
        lastErr = e;
        if (k < CF_ATTEMPTS) await new Promise((r) => setTimeout(r, CF_ATTEMPT_GAP_MS));
      }
    }
    await storage.put(key, { ...state, retryAt: Date.now() + CF_RETRY_MS });
    console.error(`Cloudflare TURN tài khoản ${acc.n} lỗi ${CF_ATTEMPTS}/${CF_ATTEMPTS} lần (${lastErr.message}).`);
  }
  return stale || fallback(env);
}
