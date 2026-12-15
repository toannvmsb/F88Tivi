// F88Tivi: server signaling chạy trên Cloudflare Workers + Durable Object (thay cho Render).
// Giao thức giữ nguyên như ../../server.js (server.js vẫn dùng cho chế độ LAN) — sửa giao thức thì sửa cả hai.
//
// Biến (wrangler.jsonc):  ALLOWED_ORIGINS
// Secret (wrangler secret put ...):  CF_TURN_KEY_ID, CF_TURN_API_TOKEN, CF_TURN_KEY_ID_2, CF_TURN_API_TOKEN_2,
//                                    ICE_SERVERS_JSON (tùy chọn, dự phòng cuối)
//
// Durable Object được "ngủ đông" giữa các tin nhắn (không mất kết nối, không tốn thời lượng), nên bộ nhớ có thể bị xóa
// bất cứ lúc nào: trạng thái phòng nằm trong attachment của từng WebSocket, phần còn lại nằm trong storage.
import { DurableObject } from 'cloudflare:workers';
import { getIceServers } from './ice.js';

const MAX_SENDERS = 8;
const MAX_MESSAGE = 64 * 1024;
const MAX_FAILS = 8, FAIL_WINDOW_MS = 60_000;   // chống dò mã 6 số
const SWEEP_MS = 60_000;
const STALE_MS = 150_000;   // trang web ping mỗi 20 giây; tab chạy ngầm có thể bị giãn tới 60 giây

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/healthz') {
      return new Response('ok', { headers: { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' } });
    }
    if (url.pathname !== '/ws') return new Response('Not found', { status: 404 });
    if (request.headers.get('Upgrade') !== 'websocket') return new Response('Cần kết nối WebSocket', { status: 426 });

    const allowed = (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (allowed.length && !allowed.includes(request.headers.get('Origin') || '')) {
      return new Response('Forbidden', { status: 403 });
    }
    // Một Durable Object duy nhất giữ mọi phòng.
    const id = env.HUB.idFromName('main');
    return env.HUB.get(id, { locationHint: 'apac' }).fetch(request);
  },
};

const info = (ws) => ws.deserializeAttachment() || {};
const isOpen = (ws) => ws.readyState === 1;
const send = (ws, msg) => {
  if (!ws || !isOpen(ws)) return;
  try { ws.send(JSON.stringify(msg)); } catch {}
};

export class Hub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // Ping của trang web được trả lời tự động, không đánh thức Durable Object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}'));
  }

  async fetch(request) {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ ip: request.headers.get('CF-Connecting-IP') || '?' });
    await this.scheduleSweep();
    return new Response(null, { status: 101, webSocket: client });
  }

  // ---- Truy vấn phòng ----
  sockets(role, code) {
    return this.ctx.getWebSockets().filter((w) => {
      if (!isOpen(w)) return false;
      const a = info(w);
      return a.role === role && (code === undefined || a.code === code);
    });
  }
  receiver(code) { return this.sockets('receiver', code)[0]; }
  senders(code) { return this.sockets('sender', code).sort((a, b) => Number(info(a).id) - Number(info(b).id)); }
  sender(code, id) { return this.senders(code).find((w) => info(w).id === String(id)); }
  active(code) { return this.senders(code).find((w) => info(w).active); }
  setActive(ws, value) { ws.serializeAttachment({ ...info(ws), active: value }); }

  // gone: vì sao một máy vừa rời phòng — { gone: 'lost' (rớt kết nối) | 'ended' (hết chia sẻ, giữ mã) | 'left' (chủ động thoát), id }
  pushRoster(code, gone) {
    const active = this.active(code);
    send(this.receiver(code), {
      ...gone,
      type: 'roster',
      list: this.senders(code).map((w) => ({ id: info(w).id, name: info(w).name })),
      active: active ? info(active).id : null,
    });
  }

  newCode() {
    const used = new Set(this.ctx.getWebSockets().map((w) => info(w).code));
    let c;
    do { c = String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000)); } while (used.has(c));
    return c;
  }

  cleanName(raw, code) {
    let n = String(raw || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 24);
    if (!n) n = 'Khách';
    const taken = new Set(this.senders(code).map((w) => info(w).name));
    if (!taken.has(n)) return n;
    for (let i = 2; ; i++) { const c = `${n} (${i})`; if (!taken.has(c)) return c; }
  }

  async nextSenderId() {
    const n = ((await this.ctx.storage.get('seq')) || 0) + 1;
    await this.ctx.storage.put('seq', n);
    return n;
  }

  async tooManyFails(ip) {
    const f = await this.ctx.storage.get('fail:' + ip);
    return !!f && f.reset > Date.now() && f.count >= MAX_FAILS;
  }
  async addFail(ip) {
    const now = Date.now(), f = await this.ctx.storage.get('fail:' + ip);
    await this.ctx.storage.put('fail:' + ip, !f || f.reset <= now ? { count: 1, reset: now + FAIL_WINDOW_MS } : { count: f.count + 1, reset: f.reset });
  }

  // ---- Tin nhắn ----
  async webSocketMessage(ws, raw) {
    if (typeof raw !== 'string') return;
    if (raw.length > MAX_MESSAGE) { this.leave(ws); ws.close(1009, 'too large'); return; }
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== 'object') return;

    // Lấy danh sách STUN/TURN trước khi đụng tới trạng thái phòng.
    const joining = (m.type === 'register' || m.type === 'join') && !info(ws).role;
    const ice = joining ? await getIceServers(this.env, this.ctx.storage) : null;
    const limited = joining && m.type === 'join' ? await this.tooManyFails(info(ws).ip) : false;
    const seq = joining && m.type === 'join' ? await this.nextSenderId() : 0;
    if (!isOpen(ws)) return;

    // Từ đây tới hết phần register/join không có await trước khi ghi trạng thái, nên không bị tin nhắn khác chen ngang.
    const me = info(ws);

    const key = typeof m.key === 'string' ? m.key.slice(0, 64) : '';

    if (m.type === 'register' && !me.role) {
      let code = /^\d{6}$/.test(m.code || '') ? m.code : null;
      const old = code && this.receiver(code);
      if (old) {
        if (key && info(old).key === key) this.discard(old);   // chính TV này nối lại, kết nối cũ đã chết
        else code = null;                                      // đang bị TV khác dùng
      }
      if (!code) code = this.newCode();
      ws.serializeAttachment({ ip: me.ip, role: 'receiver', code, key });
      send(ws, { type: 'registered', code, iceServers: ice });
      this.pushRoster(code);
      return;
    }

    if (m.type === 'join' && !me.role) {
      if (limited) return send(ws, { type: 'error', reason: 'rate_limited' });
      const code = String(m.code || '');
      if (!this.receiver(code)) {
        send(ws, { type: 'error', reason: 'not_found' });
        await this.addFail(me.ip);
        return;
      }
      // resume: máy gửi tự vào lại sau khi rớt kết nối — giữ số thứ tự cũ và quyền đang chiếu nếu chưa ai khác chiếu.
      const resume = m.resume === true;
      const ghost = resume && key ? this.senders(code).find((w) => info(w).key === key) : null;
      const prev = ghost ? info(ghost) : null;
      if (ghost) this.discard(ghost);
      const others = this.senders(code);
      if (others.length >= MAX_SENDERS) return send(ws, { type: 'error', reason: 'full' });
      let id = String(seq);
      if (prev) id = prev.id;
      else if (resume && /^\d+$/.test(m.id || '') && Number(m.id) < seq && !this.sender(code, m.id)) id = String(m.id);
      const name = this.cleanName(m.name, code);
      // Chỉ có một người và chưa ai chiếu: chiếu luôn, không cần TV chọn. Từ người thứ hai trở đi mới phải chờ.
      const activate = resume ? m.presenting === true && !this.active(code) : others.length === 0;
      ws.serializeAttachment({ ip: me.ip, role: 'sender', code, id, name, key, active: activate });
      send(ws, { type: 'joined', id, name, iceServers: ice, resumed: resume });
      if (activate && !resume) send(ws, { type: 'activated' });
      if (resume && m.presenting === true && !activate) send(ws, { type: 'deactivated' });
      this.pushRoster(code);
      return;
    }

    const { role, code } = me;
    if (m.type === 'leave' && role) {               // chủ động rời (keep: giữ mã trên TV thêm một lúc)
      this.leave(ws, m.keep ? 'ended' : 'left');
      ws.close(1000, 'leave');
      return;
    }
    if (role === 'receiver') {
      // TV chọn người được chiếu / dừng người đang chiếu / mời người ra khỏi phòng.
      if (m.type === 'select') {
        const s = this.sender(code, m.id);
        if (!s || this.active(code)) return;        // chỉ chọn khi chưa có ai đang chiếu
        this.setActive(s, true);
        send(s, { type: 'activated' });
        this.pushRoster(code);
      } else if (m.type === 'stop') {
        const s = this.active(code);
        if (s) { this.setActive(s, false); send(s, { type: 'deactivated' }); }
        this.pushRoster(code);
      } else if (m.type === 'kick') {
        const s = this.sender(code, m.id);
        if (!s) return;
        send(s, { type: 'kicked' });
        const goneId = info(s).id;
        this.discard(s, 'kicked');
        this.pushRoster(code, { gone: 'left', id: goneId });
      } else if (m.type === 'signal') {
        send(this.active(code), { type: 'signal', data: m.data });
      }
    } else if (role === 'sender') {
      if (m.type === 'release') {                   // người chiếu tự dừng, quay lại danh sách chờ
        if (me.active) { this.setActive(ws, false); this.pushRoster(code); }
      } else if (m.type === 'signal') {
        if (me.active) send(this.receiver(code), { type: 'signal', data: m.data });
      }
    }
  }

  // ---- Rời phòng ----
  discard(ws, reason = 'replaced') {                 // bỏ một kết nối mà không báo ai
    ws.serializeAttachment({ ip: info(ws).ip });
    try { ws.close(1000, reason); } catch {}
  }

  leave(ws, why = 'lost') {
    const { ip, role, code, id } = info(ws);
    if (!role) return;
    ws.serializeAttachment({ ip });                  // không còn thuộc phòng nào
    if (role === 'sender') {
      this.pushRoster(code, { gone: why, id });
    } else if (!this.receiver(code)) {
      for (const s of this.senders(code)) {
        send(s, { type: 'receiver-left', final: why === 'left' });   // không final: TV rớt mạng, máy gửi tự thử vào lại
        s.serializeAttachment({ ip: info(s).ip });
      }
    }
  }

  webSocketClose(ws) {
    this.leave(ws);
    try { ws.close(1000, 'bye'); } catch {}
  }
  webSocketError(ws) { this.leave(ws); }

  // ---- Dọn kết nối chết (máy mất mạng, tắt đột ngột) và bộ đếm nhập sai đã hết hạn ----
  async scheduleSweep() {
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + (Number(this.env.SWEEP_MS) || SWEEP_MS));
  }

  async alarm() {
    const now = Date.now();
    for (const ws of this.ctx.getWebSockets()) {
      const seen = this.ctx.getWebSocketAutoResponseTimestamp(ws);
      if (isOpen(ws) && seen && now - seen.getTime() > (Number(this.env.STALE_MS) || STALE_MS)) {
        this.leave(ws);
        try { ws.close(1001, 'timeout'); } catch {}
      }
    }
    const fails = await this.ctx.storage.list({ prefix: 'fail:' });
    for (const [k, v] of fails) if (v.reset <= now) await this.ctx.storage.delete(k);
    if (this.ctx.getWebSockets().length) await this.ctx.storage.setAlarm(now + (Number(this.env.SWEEP_MS) || SWEEP_MS));
  }
}
