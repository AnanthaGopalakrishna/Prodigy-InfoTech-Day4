/* =========================================================================
   PulseChat — Real-Time Chat Demo
   -------------------------------------------------------------------------
   This runs fully client-side. A MockSocket class simulates a WebSocket
   connection (open/message/close events, send()) backed by BroadcastChannel
   so that MULTIPLE BROWSER TABS on the same origin can actually chat with
   each other in real time — a genuine multi-client demo without a server.

   TO GO FULLY PRODUCTION: replace MockSocket with:
     const socket = new WebSocket("wss://your-server.com/ws");
   and point a real backend (Node/ws, Socket.IO, etc.) at the same event
   protocol used below (see the `send()` calls and `handleServerEvent()`).
   ========================================================================= */

// ---------- "Server" simulation over BroadcastChannel ----------
class MockSocket {
  constructor(url) {
    this.url = url;
    this.channel = new BroadcastChannel('pulsechat');
    this.onopen = null;
    this.onmessage = null;
    this.onclose = null;
    this.channel.onmessage = (e) => {
      if (this.onmessage) this.onmessage({ data: JSON.stringify(e.data) });
    };
    setTimeout(() => this.onopen && this.onopen(), 150);
  }
  send(data) {
    // Echo to self (server would normally not echo to sender for some events,
    // but our handlers are idempotent/id-checked) + broadcast to other tabs.
    const payload = JSON.parse(data);
    this.channel.postMessage(payload);
    if (this.onmessage) this.onmessage({ data });
  }
  close() { this.channel.close(); this.onclose && this.onclose(); }
}

// ---------- State ----------
const DB_USERS = 'pulsechat_users';
const DB_ROOMS = 'pulsechat_rooms';
const DB_MSGS  = 'pulsechat_messages';

const AVATAR_COLORS = ['#6c5ce7','#00b894','#0984e3','#e17055','#e84393','#fdcb6e','#00cec9','#d63031'];

let state = {
  me: null,
  users: {},        // username -> {username, name, color, status, lastSeen}
  rooms: {},        // roomId -> {id, name, isDM, members:[usernames]}
  messages: {},      // roomId -> [ {id, from, text, type, fileMeta, ts} ]
  currentRoom: 'general',
  unread: {},        // roomId -> count
  typingUsers: {},   // roomId -> Set of usernames currently typing
};

let socket;
let typingTimeout = null;
let pendingFile = null;

// ---------- Persistence helpers (localStorage = shared "DB" across tabs) ----------
function loadDB(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) || fallback; }
  catch { return fallback; }
}
function saveDB(key, val) { localStorage.setItem(key, JSON.stringify(val)); }

function initData() {
  state.users = loadDB(DB_USERS, {});
  state.rooms = loadDB(DB_ROOMS, {
    general: { id: 'general', name: 'general', isDM: false, members: [] },
    random:  { id: 'random',  name: 'random',  isDM: false, members: [] },
  });
  state.messages = loadDB(DB_MSGS, {
    general: [{ id: cryptoId(), from: 'system', type: 'system', text: 'Welcome to #general! 👋', ts: Date.now() }],
    random: [],
  });
  saveDB(DB_ROOMS, state.rooms);
  saveDB(DB_MSGS, state.messages);
}

function cryptoId() { return Math.random().toString(36).slice(2) + Date.now().toString(36); }

// ---------- Auth ----------
function renderColorPicker() {
  const wrap = document.getElementById('color-picker');
  wrap.innerHTML = '';
  AVATAR_COLORS.forEach((c, i) => {
    const sw = document.createElement('div');
    sw.className = 'color-swatch' + (i === 0 ? ' selected' : '');
    sw.style.background = c;
    sw.dataset.color = c;
    sw.onclick = () => {
      document.querySelectorAll('.color-swatch').forEach(s => s.classList.remove('selected'));
      sw.classList.add('selected');
    };
    wrap.appendChild(sw);
  });
}

function initials(name) {
  return name.split(' ').map(w => w[0]).slice(0, 2).join('').toUpperCase();
}

function switchAuthTab(tab) {
  document.querySelectorAll('.tab-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  document.querySelectorAll('.auth-form').forEach(f => f.classList.remove('active'));
  document.getElementById(tab + '-form').classList.add('active');
}

function handleLogin(e) {
  e.preventDefault();
  const username = document.getElementById('login-username').value.trim().toLowerCase();
  if (!username) return;
  let user = state.users[username];
  if (!user) {
    // Auto-provision for demo convenience
    user = {
      username, name: username, color: AVATAR_COLORS[Math.floor(Math.random() * AVATAR_COLORS.length)],
      status: 'online', lastSeen: Date.now()
    };
    state.users[username] = user;
    saveDB(DB_USERS, state.users);
  }
  loginAs(user);
}

function handleSignup(e) {
  e.preventDefault();
  const name = document.getElementById('signup-name').value.trim();
  const username = document.getElementById('signup-username').value.trim().toLowerCase();
  const color = document.querySelector('.color-swatch.selected').dataset.color;
  if (!name || !username) return;
  if (state.users[username]) { alert('Username already taken — please log in instead.'); return; }
  const user = { username, name, color, status: 'online', lastSeen: Date.now() };
  state.users[username] = user;
  saveDB(DB_USERS, state.users);
  loginAs(user);
}

function loginAs(user) {
  state.me = user;
  user.status = 'online';
  saveDB(DB_USERS, state.users);
  document.getElementById('auth-screen').classList.remove('active');
  document.getElementById('app-screen').classList.add('active');
  document.getElementById('my-name').textContent = user.name;
  const av = document.getElementById('my-avatar');
  av.style.background = user.color;
  av.textContent = initials(user.name);
  connectSocket();
  renderAll();
  sendEvent({ type: 'presence', username: user.username, status: 'online' });
  sendEvent({ type: 'user_joined', user });
}

function logout() {
  sendEvent({ type: 'presence', username: state.me.username, status: 'offline' });
  socket.close();
  state.me = null;
  document.getElementById('app-screen').classList.remove('active');
  document.getElementById('auth-screen').classList.add('active');
}

// ---------- Socket wiring ----------
function connectSocket() {
  socket = new MockSocket('wss://mock/pulsechat');
  socket.onopen = () => console.log('[socket] connected');
  socket.onmessage = (evt) => handleServerEvent(JSON.parse(evt.data));
  window.addEventListener('beforeunload', () => {
    if (state.me) sendEvent({ type: 'presence', username: state.me.username, status: 'offline' });
  });
}

function sendEvent(payload) {
  socket.send(JSON.stringify({ ...payload, _sender: state.me?.username, _ts: Date.now() }));
}

function handleServerEvent(payload) {
  switch (payload.type) {
    case 'message': {
      const { roomId, message } = payload;
      state.messages[roomId] = state.messages[roomId] || [];
      if (!state.messages[roomId].some(m => m.id === message.id)) {
        state.messages[roomId].push(message);
        saveDB(DB_MSGS, state.messages);
        if (roomId === state.currentRoom) {
          appendMessage(message);
          scrollToBottom();
        } else if (message.from !== state.me.username) {
          state.unread[roomId] = (state.unread[roomId] || 0) + 1;
          renderRoomList(); renderDMList();
        }
        if (message.from !== state.me.username) {
          notify(displayNameFor(message.from), message.type === 'text' ? message.text : '📎 sent a file');
        }
      }
      break;
    }
    case 'presence': {
      if (state.users[payload.username]) {
        state.users[payload.username].status = payload.status;
        state.users[payload.username].lastSeen = Date.now();
        saveDB(DB_USERS, state.users);
        renderUserList(); renderDMList(); updateHeaderSubtitle();
      }
      break;
    }
    case 'user_joined': {
      state.users[payload.user.username] = payload.user;
      saveDB(DB_USERS, state.users);
      renderUserList();
      if (payload.user.username !== state.me.username) {
        toast('New user', `${payload.user.name} joined PulseChat`);
      }
      break;
    }
    case 'room_created': {
      state.rooms[payload.room.id] = payload.room;
      saveDB(DB_ROOMS, state.rooms);
      state.messages[payload.room.id] = state.messages[payload.room.id] || [];
      renderRoomList();
      break;
    }
    case 'typing': {
      const { roomId, username, isTyping } = payload;
      if (username === state.me.username) break;
      state.typingUsers[roomId] = state.typingUsers[roomId] || new Set();
      if (isTyping) state.typingUsers[roomId].add(username);
      else state.typingUsers[roomId].delete(username);
      if (roomId === state.currentRoom) renderTypingIndicator();
      break;
    }
  }
}

// ---------- Rendering ----------
function displayNameFor(username) {
  if (username === 'system') return 'System';
  return state.users[username]?.name || username;
}

function avatarEl(username, size) {
  const u = state.users[username];
  const el = document.createElement('div');
  el.className = 'avatar';
  el.style.background = u ? u.color : '#555';
  el.textContent = u ? initials(u.name) : '?';
  if (size) { el.style.width = size + 'px'; el.style.height = size + 'px'; }
  return el;
}

function dmRoomId(userA, userB) {
  return 'dm_' + [userA, userB].sort().join('_');
}

function renderAll() {
  renderRoomList();
  renderDMList();
  renderUserList();
  renderMessages();
  updateHeaderSubtitle();
}

function renderRoomList() {
  const list = document.getElementById('room-list');
  list.innerHTML = '';
  Object.values(state.rooms).filter(r => !r.isDM).forEach(room => {
    const li = document.createElement('li');
    li.className = 'list-item' + (room.id === state.currentRoom ? ' active' : '');
    const unread = state.unread[room.id] || 0;
    li.innerHTML = `<span class="room-hash">#</span><span class="list-item-name">${escapeHtml(room.name)}</span>` +
      (unread ? `<span class="unread-badge">${unread}</span>` : '');
    li.onclick = () => openRoom(room.id);
    list.appendChild(li);
  });
}

function renderDMList() {
  const list = document.getElementById('dm-list');
  list.innerHTML = '';
  const myDMs = Object.values(state.rooms).filter(r => r.isDM && r.members.includes(state.me.username));
  if (myDMs.length === 0) {
    list.innerHTML = '<li style="color:var(--text-dim);font-size:12px;padding:6px 10px;">Click a user below to start a DM</li>';
    return;
  }
  myDMs.forEach(room => {
    const other = room.members.find(m => m !== state.me.username);
    const u = state.users[other];
    if (!u) return;
    const li = document.createElement('li');
    li.className = 'list-item' + (room.id === state.currentRoom ? ' active' : '');
    const unread = state.unread[room.id] || 0;
    li.appendChild(avatarEl(other, 28));
    const nameSpan = document.createElement('span');
    nameSpan.className = 'list-item-name';
    nameSpan.textContent = u.name;
    li.appendChild(nameSpan);
    const dot = document.createElement('span');
    dot.className = 'presence-dot';
    dot.style.background = statusColor(u.status);
    li.appendChild(dot);
    if (unread) {
      const badge = document.createElement('span');
      badge.className = 'unread-badge';
      badge.textContent = unread;
      li.appendChild(badge);
    }
    li.onclick = () => openRoom(room.id);
    list.appendChild(li);
  });
}

function renderUserList() {
  const list = document.getElementById('user-list');
  list.innerHTML = '';
  Object.values(state.users)
    .filter(u => u.username !== state.me.username)
    .sort((a, b) => (a.status === 'online' ? -1 : 1) - (b.status === 'online' ? -1 : 1))
    .forEach(u => {
      const li = document.createElement('li');
      li.className = 'list-item';
      li.appendChild(avatarEl(u.username, 28));
      const nameSpan = document.createElement('span');
      nameSpan.className = 'list-item-name';
      nameSpan.textContent = u.name;
      li.appendChild(nameSpan);
      const dot = document.createElement('span');
      dot.className = 'presence-dot';
      dot.style.background = statusColor(u.status);
      li.appendChild(dot);
      li.onclick = () => startDM(u.username);
      list.appendChild(li);
    });
  if (Object.keys(state.users).length <= 1) {
    list.innerHTML = '<li style="color:var(--text-dim);font-size:12px;padding:6px 10px;">Open this app in another tab and sign up as someone else to see them here.</li>';
  }
}

function statusColor(status) {
  return status === 'online' ? '#2ecc71' : status === 'away' ? '#f1c40f' : status === 'busy' ? '#e74c3c' : '#555';
}

function openRoom(roomId) {
  state.currentRoom = roomId;
  state.unread[roomId] = 0;
  renderAll();
}

function startDM(username) {
  const roomId = dmRoomId(state.me.username, username);
  if (!state.rooms[roomId]) {
    const room = { id: roomId, name: displayNameFor(username), isDM: true, members: [state.me.username, username] };
    state.rooms[roomId] = room;
    saveDB(DB_ROOMS, state.rooms);
    state.messages[roomId] = [];
    sendEvent({ type: 'room_created', room });
  }
  openRoom(roomId);
}

function updateHeaderSubtitle() {
  const room = state.rooms[state.currentRoom];
  if (!room) return;
  document.getElementById('chat-title').textContent = room.isDM ? room.name : '#' + room.name;
  if (room.isDM) {
    const other = room.members.find(m => m !== state.me.username);
    const u = state.users[other];
    document.getElementById('chat-subtitle').textContent = u ? capitalize(u.status) : '';
  } else {
    document.getElementById('chat-subtitle').textContent = `${Object.keys(state.users).length} member(s)`;
  }
}
function capitalize(s) { return s.charAt(0).toUpperCase() + s.slice(1); }

function renderMessages() {
  const box = document.getElementById('messages');
  box.innerHTML = '';
  (state.messages[state.currentRoom] || []).forEach(appendMessage);
  scrollToBottom();
}

function appendMessage(msg) {
  const box = document.getElementById('messages');
  const wrap = document.createElement('div');

  if (msg.type === 'system') {
    wrap.className = 'msg system';
    wrap.innerHTML = `<div class="msg-bubble">${escapeHtml(msg.text)}</div>`;
    box.appendChild(wrap);
    return;
  }

  const mine = msg.from === state.me.username;
  wrap.className = 'msg' + (mine ? ' mine' : '');
  wrap.appendChild(avatarEl(msg.from));

  const body = document.createElement('div');
  body.className = 'msg-body';

  const meta = document.createElement('div');
  meta.className = 'msg-meta';
  meta.innerHTML = `<strong>${escapeHtml(displayNameFor(msg.from))}</strong> · ${formatTime(msg.ts)}`;
  body.appendChild(meta);

  const bubble = document.createElement('div');
  bubble.className = 'msg-bubble';

  if (msg.type === 'text') {
    bubble.textContent = msg.text;
  } else if (msg.type === 'image') {
    bubble.innerHTML = `<img class="img-bubble" src="${msg.fileMeta.dataUrl}" alt="${escapeHtml(msg.fileMeta.name)}">`;
  } else if (msg.type === 'file') {
    bubble.innerHTML = `<div class="file-bubble"><span class="file-icon">📄</span>
      <div class="file-info"><span class="file-name">${escapeHtml(msg.fileMeta.name)}</span>
      <span class="file-size">${formatBytes(msg.fileMeta.size)}</span></div></div>`;
  }
  body.appendChild(bubble);
  wrap.appendChild(body);
  box.appendChild(wrap);
}

function formatTime(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}
function formatBytes(b) {
  if (b < 1024) return b + ' B';
  if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
  return (b / (1024 * 1024)).toFixed(1) + ' MB';
}
function escapeHtml(s) {
  const d = document.createElement('div'); d.textContent = s; return d.innerHTML;
}
function scrollToBottom() {
  const box = document.getElementById('messages');
  box.scrollTop = box.scrollHeight;
}

function renderTypingIndicator() {
  const set = state.typingUsers[state.currentRoom];
  const el = document.getElementById('typing-indicator');
  if (!set || set.size === 0) { el.textContent = ''; return; }
  const names = [...set].map(displayNameFor);
  el.textContent = names.join(', ') + (names.length > 1 ? ' are typing…' : ' is typing…');
}

// ---------- Sending messages ----------
function sendMessage() {
  const input = document.getElementById('message-input');
  const text = input.value.trim();
  if (!text && !pendingFile) return;

  if (pendingFile) {
    const message = {
      id: cryptoId(), from: state.me.username, ts: Date.now(),
      type: pendingFile.type.startsWith('image/') ? 'image' : 'file',
      fileMeta: pendingFile
    };
    sendEvent({ type: 'message', roomId: state.currentRoom, message });
    clearFilePreview();
  }
  if (text) {
    const message = { id: cryptoId(), from: state.me.username, ts: Date.now(), type: 'text', text };
    sendEvent({ type: 'message', roomId: state.currentRoom, message });
  }
  input.value = '';
  sendEvent({ type: 'typing', roomId: state.currentRoom, username: state.me.username, isTyping: false });
}

function handleTyping() {
  sendEvent({ type: 'typing', roomId: state.currentRoom, username: state.me.username, isTyping: true });
  clearTimeout(typingTimeout);
  typingTimeout = setTimeout(() => {
    sendEvent({ type: 'typing', roomId: state.currentRoom, username: state.me.username, isTyping: false });
  }, 1500);
}

// ---------- File handling ----------
function handleFileSelect(e) {
  const file = e.target.files[0];
  if (!file) return;
  if (file.size > 5 * 1024 * 1024) { alert('Max file size is 5MB for this demo.'); return; }
  const reader = new FileReader();
  reader.onload = () => {
    pendingFile = { name: file.name, size: file.size, type: file.type, dataUrl: reader.result };
    renderFilePreview();
  };
  reader.readAsDataURL(file);
}

function renderFilePreview() {
  const el = document.getElementById('file-preview');
  el.innerHTML = '';
  if (!pendingFile) return;
  const span = document.createElement('span');
  span.innerHTML = `📎 ${escapeHtml(pendingFile.name)} <button id="clear-file-btn">✕</button>`;
  el.appendChild(span);
  document.getElementById('clear-file-btn').onclick = clearFilePreview;
}
function clearFilePreview() {
  pendingFile = null;
  document.getElementById('file-input').value = '';
  renderFilePreview();
}

// ---------- Notifications (toast + browser Notification API) ----------
function notify(title, body) {
  toast(title, body);
  if ('Notification' in window && Notification.permission === 'granted' && document.hidden) {
    new Notification(title, { body });
  }
}
function toast(title, body) {
  const container = document.getElementById('toast-container');
  const el = document.createElement('div');
  el.className = 'toast';
  el.innerHTML = `<strong>${escapeHtml(title)}</strong><p>${escapeHtml(body)}</p>`;
  container.appendChild(el);
  setTimeout(() => el.remove(), 4000);
}

// ---------- Emoji panel ----------
const EMOJIS = ['😀','😂','😍','🥳','😎','🤔','😢','😡','👍','🙏','🔥','🎉','❤️','👀','🚀','💯'];
function renderEmojiPanel() {
  const panel = document.getElementById('emoji-panel');
  panel.innerHTML = '';
  EMOJIS.forEach(e => {
    const span = document.createElement('span');
    span.textContent = e;
    span.onclick = () => {
      const input = document.getElementById('message-input');
      input.value += e;
      input.focus();
    };
    panel.appendChild(span);
  });
}

// ---------- Room creation modal ----------
function openRoomModal() { document.getElementById('room-modal').classList.add('show'); }
function closeRoomModal() {
  document.getElementById('room-modal').classList.remove('show');
  document.getElementById('room-name-input').value = '';
}
function createRoom() {
  const name = document.getElementById('room-name-input').value.trim().toLowerCase().replace(/\s+/g, '-');
  if (!name) return;
  const id = 'room_' + name + '_' + cryptoId().slice(0, 4);
  const room = { id, name, isDM: false, members: [] };
  state.rooms[id] = room;
  saveDB(DB_ROOMS, state.rooms);
  state.messages[id] = [];
  sendEvent({ type: 'room_created', room });
  closeRoomModal();
  openRoom(id);
}

// ---------- Search filter ----------
function handleSearch(e) {
  const q = e.target.value.toLowerCase();
  document.querySelectorAll('#room-list .list-item, #dm-list .list-item, #user-list .list-item').forEach(li => {
    const name = li.querySelector('.list-item-name')?.textContent.toLowerCase() || '';
    li.style.display = name.includes(q) ? 'flex' : 'none';
  });
}

// ---------- Init ----------
document.addEventListener('DOMContentLoaded', () => {
  initData();
  renderColorPicker();

  document.querySelectorAll('.tab-btn').forEach(b => b.onclick = () => switchAuthTab(b.dataset.tab));
  document.getElementById('login-form').onsubmit = handleLogin;
  document.getElementById('signup-form').onsubmit = handleSignup;
  document.getElementById('logout-btn').onclick = logout;

  document.getElementById('send-btn').onclick = sendMessage;
  document.getElementById('message-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') sendMessage();
    else handleTyping();
  });

  document.getElementById('attach-btn').onclick = () => document.getElementById('file-input').click();
  document.getElementById('file-input').addEventListener('change', handleFileSelect);

  document.getElementById('emoji-btn').onclick = () => {
    document.getElementById('emoji-panel').classList.toggle('show');
  };
  renderEmojiPanel();

  document.getElementById('new-room-btn').onclick = openRoomModal;
  document.getElementById('cancel-room-btn').onclick = closeRoomModal;
  document.getElementById('create-room-btn').onclick = createRoom;

  document.getElementById('status-select').onchange = (e) => {
    state.me.status = e.target.value;
    saveDB(DB_USERS, state.users);
    sendEvent({ type: 'presence', username: state.me.username, status: e.target.value });
    document.querySelector('.status-dot').className = 'status-dot ' + e.target.value;
  };

  document.getElementById('search-input').addEventListener('input', handleSearch);

  // Cross-tab sync fallback: react to localStorage changes (in case BroadcastChannel unsupported)
  window.addEventListener('storage', (e) => {
    if (!state.me) return;
    if (e.key === DB_USERS) { state.users = loadDB(DB_USERS, {}); renderUserList(); renderDMList(); }
    if (e.key === DB_ROOMS) { state.rooms = loadDB(DB_ROOMS, {}); renderRoomList(); renderDMList(); }
    if (e.key === DB_MSGS) {
      const fresh = loadDB(DB_MSGS, {});
      if (JSON.stringify(fresh[state.currentRoom]) !== JSON.stringify(state.messages[state.currentRoom])) {
        state.messages = fresh;
        renderMessages();
      } else {
        state.messages = fresh;
      }
    }
  });

  if ('Notification' in window && Notification.permission === 'default') {
    Notification.requestPermission();
  }
});
