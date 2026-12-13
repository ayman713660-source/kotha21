'use strict';
/* Kotha21 web client — works in mobile and desktop browsers.
   A phone user and a computer user talk through the same server:
   messages over REST + WebSocket, calls over WebRTC with server signaling. */
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

let me = null;
let users = [];
let activePeer = null;
let ws = null;
let iceServers = [{ urls: ['stun:stun.l.google.com:19302'] }];
let pendingVerifyEmail = '';
let typingTimer = null;

const EMOJIS = ['😀','😁','😂','🤣','😊','😍','😘','😎','🤔','😴','😢','😭','😡','🥳','😇','🙏','👍','👎','👏','🙌','🤝','💪','❤️','💙','🔥','✨','🎉','🌙','☀️','🌧️','🍵','🍚','🐟','🌿','📞','🎥','📷','✉️','✅','❌','⭐','💯','🕌','🇧🇩'];

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function toast(text) {
  const el = $('#toast');
  el.textContent = text;
  el.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add('hidden'), 3400);
}
async function api(path, options = {}) {
  const res = await fetch(path, {
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || 'Something went wrong.'), { data, status: res.status });
  return data;
}
function initials(user) {
  if (!user) return '?';
  const name = user.name || `${user.firstName || ''} ${user.lastName || ''}`;
  return name.trim().split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase() || '?';
}
function paintAvatar(el, user) {
  if (user && user.avatar) {
    el.style.backgroundImage = `url("${user.avatar}")`;
    el.textContent = '';
  } else {
    el.style.backgroundImage = '';
    el.textContent = initials(user);
  }
}
function fmtTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const today = new Date();
  if (d.toDateString() === today.toDateString()) {
    return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }
  return d.toLocaleDateString([], { day: 'numeric', month: 'short' });
}
function lastSeenText(user) {
  if (user.online) return 'online';
  if (!user.lastSeen) return 'offline';
  return `last seen ${fmtTime(user.lastSeen)}`;
}

/* ---------- auth ---------- */
function showAuth(which) {
  $('#authView').classList.remove('hidden');
  $('#appView').classList.add('hidden');
  $('#signupForm').classList.toggle('hidden', which !== 'signup');
  $('#loginForm').classList.toggle('hidden', which !== 'login');
  $('#verifyForm').classList.toggle('hidden', which !== 'verify');
  $('#authError').classList.add('hidden');
}
function authError(err) {
  const el = $('#authError');
  el.textContent = err.message;
  el.classList.remove('hidden');
}
$('#showLogin').onclick = (e) => { e.preventDefault(); showAuth('login'); };
$('#showSignup').onclick = (e) => { e.preventDefault(); showAuth('signup'); };
$('#backToSignup').onclick = (e) => { e.preventDefault(); showAuth('signup'); };
$('#privacyLink1').onclick = (e) => { e.preventDefault(); $('#privacyModal').classList.remove('hidden'); };
$('#termsLink1').onclick = (e) => { e.preventDefault(); $('#termsModal').classList.remove('hidden'); };
$$('.close-modal').forEach((b) => { b.onclick = () => b.closest('.modal').classList.add('hidden'); });

function showVerify(email, devCode) {
  pendingVerifyEmail = email;
  $('#verifyEmailLabel').textContent = email;
  const notice = $('#devCodeNotice');
  if (devCode) {
    notice.textContent = `Local dev mode (no email server configured): your code is ${devCode}`;
    notice.classList.remove('hidden');
  } else {
    notice.classList.add('hidden');
  }
  $$('#otpBoxes input').forEach((i) => { i.value = ''; });
  showAuth('verify');
  $$('#otpBoxes input')[0].focus();
}

$('#signupForm').onsubmit = async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  try {
    const data = await api('/api/signup', {
      method: 'POST',
      body: {
        firstName: f.get('firstName'), lastName: f.get('lastName'),
        email: f.get('email'), phone: f.get('phone'),
        password: f.get('password'), agree: f.get('agree') === 'on',
      },
    });
    showVerify(data.email, data.devCode);
  } catch (err) { authError(err); }
};
$('#loginForm').onsubmit = async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  try {
    const data = await api('/api/login', { method: 'POST', body: { email: f.get('email'), password: f.get('password') } });
    await enterApp(data.user);
  } catch (err) {
    if (err.data && err.data.needsVerification) {
      try {
        const data = await api('/api/resend-otp', { method: 'POST', body: { email: err.data.email } });
        showVerify(err.data.email, data.devCode);
      } catch { showVerify(err.data.email); }
    } else authError(err);
  }
};
const otpInputs = $$('#otpBoxes input');
otpInputs.forEach((input, i) => {
  input.addEventListener('input', () => {
    input.value = input.value.replace(/\D/g, '').slice(0, 1);
    if (input.value && i < otpInputs.length - 1) otpInputs[i + 1].focus();
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Backspace' && !input.value && i > 0) otpInputs[i - 1].focus();
  });
  input.addEventListener('paste', (e) => {
    e.preventDefault();
    const text = (e.clipboardData.getData('text') || '').replace(/\D/g, '').slice(0, 6);
    text.split('').forEach((ch, j) => { if (otpInputs[j]) otpInputs[j].value = ch; });
    if (text.length) otpInputs[Math.min(text.length, 5)].focus();
  });
});
$('#verifyForm').onsubmit = async (e) => {
  e.preventDefault();
  const code = otpInputs.map((i) => i.value).join('');
  try {
    const data = await api('/api/verify-otp', { method: 'POST', body: { email: pendingVerifyEmail, code } });
    toast('Email verified. Welcome to Kotha21!');
    await enterApp(data.user);
  } catch (err) { authError(err); }
};
$('#resendOtp').onclick = async (e) => {
  e.preventDefault();
  try {
    const data = await api('/api/resend-otp', { method: 'POST', body: { email: pendingVerifyEmail } });
    toast('A new code was sent.');
    if (data.devCode) showVerify(pendingVerifyEmail, data.devCode);
  } catch (err) { authError(err); }
};
$('#logoutBtn').onclick = async () => {
  await api('/api/logout', { method: 'POST' }).catch(() => {});
  if (ws) ws.close();
  me = null; activePeer = null;
  document.body.classList.remove('chat-open');
  showAuth('login');
};

/* ---------- app ---------- */
async function enterApp(user) {
  me = user;
  $('#authView').classList.add('hidden');
  $('#appView').classList.remove('hidden');
  $('#myName').textContent = me.name;
  paintAvatar($('#myAvatar'), me);
  $('#shieldBtn').classList.toggle('hidden', me.role !== 'admin');
  const savedQuality = localStorage.getItem('kotha21-quality') || '720';
  $('#qualitySelect').value = savedQuality;
  $('#callQualitySelect').value = savedQuality;
  connectWs();
  await Promise.all([loadUsers(), loadStatuses(), loadCalls()]);
}

async function loadUsers() {
  const data = await api('/api/users');
  users = data.users;
  renderUsers();
  if (activePeer) {
    const fresh = users.find((u) => u.id === activePeer.id);
    if (fresh) { activePeer = fresh; renderPeerHead(); }
  }
}
function renderUsers() {
  const q = $('#searchInput').value.trim().toLowerCase();
  const list = users.filter((u) => !q || u.name.toLowerCase().includes(q) || u.email.includes(q));
  const el = $('#userList');
  if (!list.length) {
    el.innerHTML = '<div class="empty-list">No people yet.<br>When someone signs up, they will appear here.</div>';
    return;
  }
  el.innerHTML = list.map((u) => `
    <button class="user-row ${activePeer && activePeer.id === u.id ? 'active' : ''}" data-id="${u.id}">
      <span class="avatar-wrap"><span class="avatar" data-avatar="${u.id}">${esc(initials(u))}</span>${u.online ? '<span class="online-dot"></span>' : ''}</span>
      <span class="user-main">
        <span class="user-name">${esc(u.name)} <time>${u.lastMessage ? esc(fmtTime(u.lastMessage.createdAt)) : ''}</time></span>
        <span class="user-last">${u.lastMessage ? esc((u.lastMessage.mine ? 'You: ' : '') + u.lastMessage.body) : esc(lastSeenText(u))}</span>
      </span>
      ${u.unread ? `<span class="unread">${u.unread}</span>` : ''}
    </button>`).join('');
  el.querySelectorAll('.user-row').forEach((row) => {
    const u = users.find((x) => x.id === Number(row.dataset.id));
    paintAvatar(row.querySelector('[data-avatar]'), u);
    row.onclick = () => openChat(u);
  });
}
$('#searchInput').addEventListener('input', renderUsers);

$$('.tab').forEach((tab) => {
  tab.onclick = () => {
    $$('.tab').forEach((t) => t.classList.toggle('active', t === tab));
    $('#tabChats').classList.toggle('hidden', tab.dataset.tab !== 'chats');
    $('#tabStatus').classList.toggle('hidden', tab.dataset.tab !== 'status');
    $('#tabCalls').classList.toggle('hidden', tab.dataset.tab !== 'calls');
    if (tab.dataset.tab === 'status') loadStatuses();
    if (tab.dataset.tab === 'calls') loadCalls();
  };
});

function renderPeerHead() {
  if (!activePeer) return;
  $('#peerName').textContent = activePeer.name;
  paintAvatar($('#peerAvatar'), activePeer);
  const p = $('#peerPresence');
  p.textContent = lastSeenText(activePeer);
  p.classList.toggle('online', !!activePeer.online);
}
async function openChat(user) {
  activePeer = user;
  $('#emptyChat').classList.add('hidden');
  $('#activeChat').classList.remove('hidden');
  document.body.classList.add('chat-open'); // mobile: slide chat over the list
  renderPeerHead();
  renderUsers();
  const data = await api(`/api/messages/${user.id}`);
  $('#messages').innerHTML = '';
  data.messages.forEach(appendMessage);
  scrollMessages();
  const u = users.find((x) => x.id === user.id);
  if (u) u.unread = 0;
  renderUsers();
  $('#messageInput').focus();
}
$('#backBtn').onclick = () => document.body.classList.remove('chat-open');

function appendMessage(m) {
  const box = $('#messages');
  if (box.querySelector(`[data-mid="${m.id}"]`)) return;
  const div = document.createElement('div');
  div.className = 'bubble' + (m.senderId === me.id ? ' me' : '');
  div.dataset.mid = m.id;
  const ticks = m.senderId === me.id ? ` <span class="ticks">${m.readAt ? '✓✓' : '✓'}</span>` : '';
  div.innerHTML = `${esc(m.body)}<span class="meta">${esc(fmtTime(m.createdAt))}${ticks}</span>`;
  box.appendChild(div);
}
function scrollMessages() {
  const box = $('#messages');
  box.scrollTop = box.scrollHeight;
}
$('#composer').onsubmit = async (e) => {
  e.preventDefault();
  const input = $('#messageInput');
  const body = input.value.trim();
  if (!body || !activePeer) return;
  input.value = '';
  $('#emojiPicker').classList.add('hidden');
  try {
    const data = await api('/api/messages', { method: 'POST', body: { receiverId: activePeer.id, body } });
    appendMessage(data.message);
    scrollMessages();
    loadUsers();
  } catch (err) { toast(err.message); input.value = body; }
};
$('#messageInput').addEventListener('input', () => {
  if (!activePeer || !ws || ws.readyState !== 1) return;
  ws.send(JSON.stringify({ type: 'typing', to: activePeer.id, typing: true }));
  clearTimeout(typingTimer);
  typingTimer = setTimeout(() => {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'typing', to: activePeer.id, typing: false }));
  }, 1500);
});

/* emoji */
$('#emojiPicker').innerHTML = EMOJIS.map((e) => `<button type="button">${e}</button>`).join('');
$$('#emojiPicker button').forEach((b) => {
  b.onclick = () => { $('#messageInput').value += b.textContent; $('#messageInput').focus(); };
});
$('#emojiBtn').onclick = () => $('#emojiPicker').classList.toggle('hidden');

/* profile picture: resize in the browser, then upload */
$('#myAvatarBtn').onclick = () => $('#avatarInput').click();
$('#avatarInput').onchange = async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const dataUrl = await resizeImage(file, 256);
    const data = await api('/api/profile/avatar', { method: 'POST', body: { avatar: dataUrl } });
    me = data.user;
    paintAvatar($('#myAvatar'), me);
    toast('Profile picture updated.');
  } catch (err) { toast(err.message); }
  e.target.value = '';
};
function resizeImage(file, size) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = size; canvas.height = size;
      const ctx = canvas.getContext('2d');
      const side = Math.min(img.width, img.height);
      ctx.drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, size, size);
      URL.revokeObjectURL(img.src);
      resolve(canvas.toDataURL('image/jpeg', 0.85));
    };
    img.onerror = reject;
    img.src = URL.createObjectURL(file);
  });
}

/* status */
async function loadStatuses() {
  try {
    const data = await api('/api/status');
    const el = $('#statusList');
    if (!data.statuses.length) { el.innerHTML = '<div class="empty-list">No status updates in the last 24 hours.</div>'; return; }
    el.innerHTML = data.statuses.map((s) => `
      <div class="status-item"><span class="avatar" data-savatar="${s.id}">${esc(initials(s.user))}</span>
      <div><b>${esc(s.user.name)}</b><div>${esc(s.text)}</div><small>${esc(fmtTime(s.createdAt))}</small></div></div>`).join('');
    data.statuses.forEach((s) => paintAvatar(el.querySelector(`[data-savatar="${s.id}"]`), s.user));
  } catch { /* not logged in yet */ }
}
$('#statusForm').onsubmit = async (e) => {
  e.preventDefault();
  const text = $('#statusInput').value.trim();
  if (!text) return;
  try {
    await api('/api/status', { method: 'POST', body: { text } });
    $('#statusInput').value = '';
    loadStatuses();
  } catch (err) { toast(err.message); }
};

/* calls list */
async function loadCalls() {
  try {
    const data = await api('/api/calls');
    const el = $('#callList');
    if (!data.calls.length) { el.innerHTML = '<div class="empty-list">No calls yet.</div>'; return; }
    el.innerHTML = data.calls.map((c) => `
      <div class="call-item"><span class="avatar" data-cavatar="${c.id}">${esc(initials(c.peer))}</span>
      <div><b>${esc(c.peer ? c.peer.name : 'Unknown')}</b>
      <small>${c.outgoing ? '↗ Outgoing' : '↙ Incoming'} ${c.kind} call · ${esc(c.status)} · ${esc(fmtTime(c.startedAt))}</small></div></div>`).join('');
    data.calls.forEach((c) => paintAvatar(el.querySelector(`[data-cavatar="${c.id}"]`), c.peer));
  } catch { /* ignore */ }
}

/* ---------- realtime ---------- */
function connectWs() {
  if (ws) ws.close();
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${location.host}/ws`);
  ws.onmessage = (event) => {
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }
    switch (msg.type) {
      case 'hello': {
        const online = new Set(msg.online);
        users.forEach((u) => { u.online = online.has(u.id); });
        renderUsers();
        if (activePeer) { activePeer.online = online.has(activePeer.id); renderPeerHead(); }
        break;
      }
      case 'presence': {
        const u = users.find((x) => x.id === msg.userId);
        if (u) { u.online = msg.online; u.lastSeen = msg.lastSeen; }
        if (activePeer && activePeer.id === msg.userId) {
          activePeer.online = msg.online; activePeer.lastSeen = msg.lastSeen; renderPeerHead();
        }
        renderUsers();
        break;
      }
      case 'message': {
        if (activePeer && msg.message.senderId === activePeer.id) {
          appendMessage(msg.message);
          scrollMessages();
          api(`/api/messages/${activePeer.id}`).catch(() => {}); // mark read
        } else {
          toast(`New message from ${msg.from ? msg.from.name : 'someone'}`);
        }
        loadUsers();
        break;
      }
      case 'read':
        if (activePeer && msg.by === activePeer.id) {
          $$('#messages .bubble.me .ticks').forEach((t) => { t.textContent = '✓✓'; });
        }
        break;
      case 'typing':
        if (activePeer && msg.from === activePeer.id) {
          const p = $('#peerPresence');
          p.textContent = msg.typing ? 'typing…' : lastSeenText(activePeer);
          p.classList.toggle('online', !!msg.typing || !!activePeer.online);
        }
        break;
      case 'status':
        loadStatuses();
        break;
      case 'profile': {
        const u = users.find((x) => x.id === msg.user.id);
        if (u) Object.assign(u, msg.user);
        if (activePeer && activePeer.id === msg.user.id) { Object.assign(activePeer, msg.user); renderPeerHead(); }
        renderUsers();
        break;
      }
      case 'call:offer': onIncomingCall(msg); break;
      case 'call:answer': onCallAnswer(msg); break;
      case 'call:ice': onCallIce(msg); break;
      case 'call:reject': endCallUi('Call rejected'); break;
      case 'call:busy': endCallUi('Busy'); break;
      case 'call:unavailable': endCallUi('Not available'); break;
      case 'call:end': endCallUi('Call ended'); break;
      default: break;
    }
  };
  ws.onclose = () => {
    if (me) setTimeout(() => { if (me) connectWs(); }, 2500);
  };
}
function wsSend(obj) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
}

/* ---------- WebRTC calls (phone <-> desktop) ---------- */
let pc = null;
let localStream = null;
let callPeer = null;
let callId = null;
let callKind = 'video';
let pendingOffer = null;
let callTimerInt = null;
let callStartedAt = null;
let pendingIce = [];

function videoConstraints() {
  const q = $('#callQualitySelect').value || $('#qualitySelect').value || '720';
  return q === '1080'
    ? { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } }
    : { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } };
}
async function getMedia(kind) {
  // Camera/mic need HTTPS (or localhost) and the user's permission.
  return navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true },
    video: kind === 'video' ? videoConstraints() : false,
  });
}
function newPeerConnection() {
  const conn = new RTCPeerConnection({ iceServers });
  conn.onicecandidate = (e) => {
    if (e.candidate && callPeer) {
      wsSend({ type: 'call:ice', to: callPeer.id, callId, candidate: e.candidate });
    }
  };
  conn.ontrack = (e) => {
    $('#remoteVideo').srcObject = e.streams[0];
    $('#callAvatarWrap').style.opacity = callKind === 'video' ? '0' : '1';
    setCallState('Connected');
    startCallTimer();
  };
  conn.onconnectionstatechange = () => {
    if (['failed', 'disconnected', 'closed'].includes(conn.connectionState) && pc === conn) {
      if (conn.connectionState === 'failed') endCallUi('Call failed — check connection / TURN settings');
    }
  };
  return conn;
}
function showCallUi(peer, kind, state) {
  callPeer = peer; callKind = kind;
  $('#callOverlay').classList.remove('hidden');
  $('#callName').textContent = peer.name;
  paintAvatar($('#callAvatar'), peer);
  $('#callAvatarWrap').style.opacity = '1';
  setCallState(state);
  $('#callTimer').classList.add('hidden');
  $('#cameraBtn').style.display = kind === 'video' ? '' : 'none';
}
function setCallState(text) { $('#callState').textContent = text; }
function startCallTimer() {
  if (callTimerInt) return;
  callStartedAt = Date.now();
  $('#callTimer').classList.remove('hidden');
  callTimerInt = setInterval(() => {
    const s = Math.floor((Date.now() - callStartedAt) / 1000);
    $('#callTimer').textContent = `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  }, 500);
}
async function startCall(kind) {
  if (!activePeer) return;
  if (pc) { toast('You are already in a call.'); return; }
  try {
    localStream = await getMedia(kind);
  } catch {
    toast('Camera/microphone permission is needed for calls. Please allow it in your browser.');
    return;
  }
  showCallUi(activePeer, kind, kind === 'video' ? 'Video calling…' : 'Calling…');
  $('#localVideo').srcObject = localStream;
  $('#localVideo').style.display = kind === 'video' ? '' : 'none';
  pc = newPeerConnection();
  localStream.getTracks().forEach((t) => pc.addTrack(t, localStream));
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  wsSend({ type: 'call:offer', to: activePeer.id, kind, sdp: pc.localDescription });
}
function onIncomingCall(msg) {
  if (pc) { wsSend({ type: 'call:busy', to: msg.from, callId: msg.callId }); return; }
  pendingOffer = msg;
  callId = msg.callId;
  const caller = msg.caller || users.find((u) => u.id === msg.from) || { id: msg.from, name: 'Someone' };
  $('#incomingName').textContent = caller.name;
  paintAvatar($('#incomingAvatar'), caller);
  $('#incomingKind').textContent = msg.kind === 'video' ? 'Incoming video call' : 'Incoming audio call';
  $('#incomingCall').classList.remove('hidden');
}
$('#acceptCallBtn').onclick = async () => {
  const msg = pendingOffer;
  $('#incomingCall').classList.add('hidden');
  if (!msg) return;
  const caller = msg.caller || users.find((u) => u.id === msg.from) || { id: msg.from, name: 'Someone' };
  try {
    localStream = await getMedia(msg.kind);
  } catch {
    toast('Camera/microphone permission is needed for calls. Please allow it in your browser.');
    wsSend({ type: 'call:reject', to: msg.from, callId: msg.callId });
    pendingOffer = null;
    return;
  }
  showCallUi(caller, msg.kind, 'Connecting…');
  $('#localVideo').srcObject = localStream;
  $('#localVideo').style.display = msg.kind === 'video' ? '' : 'none';
  pc = newPeerConnection();
  localStream.getTracks().forEach((t) => pc.addTrack(t, localStream));
  await pc.setRemoteDescription(msg.sdp);
  for (const c of pendingIce) { try { await pc.addIceCandidate(c); } catch { /* ignore */ } }
  pendingIce = [];
  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);
  wsSend({ type: 'call:answer', to: msg.from, callId: msg.callId, sdp: pc.localDescription });
  pendingOffer = null;
};
$('#rejectCallBtn').onclick = () => {
  $('#incomingCall').classList.add('hidden');
  if (pendingOffer) wsSend({ type: 'call:reject', to: pendingOffer.from, callId: pendingOffer.callId });
  pendingOffer = null;
};
async function onCallAnswer(msg) {
  callId = msg.callId;
  if (!pc) return;
  await pc.setRemoteDescription(msg.sdp);
  for (const c of pendingIce) { try { await pc.addIceCandidate(c); } catch { /* ignore */ } }
  pendingIce = [];
  setCallState('Connecting…');
}
async function onCallIce(msg) {
  if (!msg.candidate) return;
  if (pc && pc.remoteDescription) {
    try { await pc.addIceCandidate(msg.candidate); } catch { /* ignore */ }
  } else {
    pendingIce.push(msg.candidate);
  }
}
function endCallUi(message) {
  if (pc) { pc.close(); pc = null; }
  if (localStream) { localStream.getTracks().forEach((t) => t.stop()); localStream = null; }
  $('#remoteVideo').srcObject = null;
  $('#localVideo').srcObject = null;
  $('#callOverlay').classList.add('hidden');
  $('#incomingCall').classList.add('hidden');
  clearInterval(callTimerInt); callTimerInt = null;
  callPeer = null; callId = null; pendingOffer = null; pendingIce = [];
  if (message) toast(message);
  loadCalls();
}
$('#endCallBtn').onclick = () => {
  if (callPeer) wsSend({ type: 'call:end', to: callPeer.id, callId });
  endCallUi('Call ended');
};
$('#muteBtn').onclick = (e) => {
  if (!localStream) return;
  const track = localStream.getAudioTracks()[0];
  if (!track) return;
  track.enabled = !track.enabled;
  e.currentTarget.classList.toggle('off', !track.enabled);
  e.currentTarget.textContent = track.enabled ? '🎤' : '🔇';
};
$('#cameraBtn').onclick = (e) => {
  if (!localStream) return;
  const track = localStream.getVideoTracks()[0];
  if (!track) return;
  track.enabled = !track.enabled;
  e.currentTarget.classList.toggle('off', !track.enabled);
};
async function applyQuality() {
  const q = $('#callQualitySelect').value;
  $('#qualitySelect').value = q;
  localStorage.setItem('kotha21-quality', q);
  if (localStream) {
    const track = localStream.getVideoTracks()[0];
    if (track) { try { await track.applyConstraints(videoConstraints()); } catch { /* device may not support it */ } }
  }
}
$('#callQualitySelect').onchange = applyQuality;
$('#qualitySelect').onchange = () => { $('#callQualitySelect').value = $('#qualitySelect').value; applyQuality(); };
$('#audioCallBtn').onclick = () => startCall('audio');
$('#videoCallBtn').onclick = () => startCall('video');

/* ---------- admin (discreet shield entry, server-side gated) ---------- */
$('#shieldBtn').onclick = async () => {
  $('#adminView').classList.remove('hidden');
  $('#adminMessages').classList.add('hidden');
  try {
    const [overview, conv] = await Promise.all([
      api('/api/admin/overview'),
      api('/api/admin/conversations'),
    ]);
    const s = overview.stats;
    $('#adminStats').innerHTML = `
      <div><b>${s.users}</b>Users</div><div><b>${s.online}</b>Online</div>
      <div><b>${s.messages}</b>Messages</div><div><b>${s.calls}</b>Calls</div>`;
    $('#adminUsers').innerHTML = overview.users.map((u) => `
      <div class="admin-row"><span class="avatar" data-au="${u.id}">${esc(initials(u))}</span>
        <span class="grow"><b>${esc(u.name)}</b> ${u.role === 'admin' ? '(admin)' : ''} ${u.online ? '· online' : ''}
        <small>${esc(u.email)} · ${esc(u.phone)}${u.verified ? '' : ' · not verified'}${u.disabled ? ' · disabled' : ''}</small></span>
        ${u.id !== me.id ? `<button class="btn" data-disable="${u.id}" data-state="${u.disabled ? '0' : '1'}">${u.disabled ? 'Enable' : 'Disable'}</button>` : ''}
      </div>`).join('');
    overview.users.forEach((u) => paintAvatar($(`[data-au="${u.id}"]`), u));
    $$('#adminUsers [data-disable]').forEach((btn) => {
      btn.onclick = async () => {
        await api(`/api/admin/users/${btn.dataset.disable}/disable`, {
          method: 'POST', body: { disabled: btn.dataset.state === '1' },
        });
        $('#shieldBtn').click();
      };
    });
    $('#adminConversations').innerHTML = conv.conversations.length
      ? conv.conversations.map((c) => `
        <button class="admin-row" data-conv="${c.a.id}:${c.b.id}">
          <span class="grow"><b>${esc(c.a.name)}</b> ↔ <b>${esc(c.b.name)}</b>
          <small>${c.count} messages · last ${esc(fmtTime(c.lastAt))}</small></span>
          <span>›</span>
        </button>`).join('')
      : '<div class="empty-list">No conversations yet.</div>';
    $$('#adminConversations [data-conv]').forEach((btn) => {
      btn.onclick = async () => {
        const [a, b] = btn.dataset.conv.split(':');
        const data = await api(`/api/admin/conversations/${a}/${b}`);
        const box = $('#adminMessages');
        box.classList.remove('hidden');
        box.innerHTML = data.messages.map((m) => `
          <div class="admin-msg"><span class="grow"><b>${esc(m.senderName)}</b> <small>${esc(fmtTime(m.createdAt))}</small><br>${esc(m.body)}</span>
          <button class="btn" data-delmsg="${m.id}">Delete</button></div>`).join('') || 'No messages.';
        box.querySelectorAll('[data-delmsg]').forEach((del) => {
          del.onclick = async () => {
            await api(`/api/admin/messages/${del.dataset.delmsg}`, { method: 'DELETE' });
            btn.click();
          };
        });
        box.scrollIntoView({ behavior: 'smooth' });
      };
    });
  } catch (err) {
    toast(err.message);
    $('#adminView').classList.add('hidden');
  }
};
$('#closeAdminBtn').onclick = () => $('#adminView').classList.add('hidden');

/* ---------- boot ---------- */
(async function boot() {
  try {
    const config = await api('/api/config');
    if (config.iceServers && config.iceServers.length) iceServers = config.iceServers;
    if (config.devOtpMode) {
      const n = $('#devNotice');
      n.textContent = 'Local dev mode: no email server is configured, so verification codes are shown on screen. Configure SMTP before going public.';
      n.classList.remove('hidden');
    }
  } catch { /* defaults */ }
  try {
    const data = await api('/api/me');
    await enterApp(data.user);
  } catch {
    showAuth('signup');
  }
})();
