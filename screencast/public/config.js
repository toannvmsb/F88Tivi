// Cấu hình dùng chung cho trang gửi/nhận.
// - Chạy LAN (npm start): để WS_URL trống, trang sẽ kết nối tới chính máy chủ đã mở nó.
// - Khi đưa trang lên Netlify: điền địa chỉ server signaling trên Cloudflare Workers (thư mục ../worker).
window.SC_CONFIG = {
  WS_URL: 'wss://f88tivi-signal.echtoan.workers.dev/ws',
  // STUN mặc định. Thông tin TURN đặt ở secret trên server, không ghi vào file này.
  ICE_SERVERS: [{ urls: 'stun:stun.l.google.com:19302' }],
};

window.scWsUrl = function () {
  return window.SC_CONFIG.WS_URL || ('wss://' + location.host + '/ws');
};

// Chẩn đoán kết nối: đếm các loại địa chỉ (host / srflx / relay) mà máy này thu được và ghi lại lỗi TURN.
// relay = 0 nghĩa là máy này không tới được máy chủ TURN (mạng chặn). Gọi scDiagAttach(pc) ngay sau khi tạo RTCPeerConnection.
window.scDiagAttach = function (pc) {
  const d = { host: 0, srflx: 0, relay: 0, prflx: 0, errors: [] };
  pc._diag = d;
  pc.addEventListener('icecandidate', function (e) {
    if (!e.candidate) return;
    const t = e.candidate.type || ((/ typ (\w+)/.exec(e.candidate.candidate) || [])[1]);
    if (t in d) d[t]++;
  });
  pc.addEventListener('icecandidateerror', function (e) {
    const u = String(e.url || '').replace(/^(turns?|stuns?):/, '').replace(/\?.*/, '');
    const s = (u || '?') + ' (' + e.errorCode + ')';
    if (d.errors.indexOf(s) < 0 && d.errors.length < 4) d.errors.push(s);
  });
};
window.scDiagText = function (pc) {
  const d = pc && pc._diag;
  if (!d) return '';
  // Lỗi TURN chỉ đáng kể khi không lấy được địa chỉ relay nào; có relay thì các lỗi đó chỉ là cổng bị chặn, không phải nguyên nhân.
  return '[host ' + d.host + ' · srflx ' + d.srflx + ' · relay ' + d.relay + (d.relay === 0 && d.errors.length ? ' · lỗi: ' + d.errors.join(', ') : '') + ']';
};

// Nhịp ping để server biết kết nối còn sống (server Cloudflare tự trả {"type":"pong"}; hai trang bỏ qua tin này).
window.scKeepAlive = function (ws) {
  var timer = null;
  var ping = function () { if (ws.readyState === 1) ws.send('{"type":"ping"}'); };
  ws.addEventListener('open', function () { ping(); timer = setInterval(ping, 20000); });
  ws.addEventListener('close', function () { clearInterval(timer); });
};

// Mở sẵn kết nối tới server signaling (và đánh thức nếu server là loại tự ngủ).
window.scWake = function () {
  try {
    const u = new URL(window.scWsUrl());
    fetch('https://' + u.host + '/healthz', { mode: 'no-cors', cache: 'no-store' }).catch(function () {});
  } catch (e) {}
};
