// ============================================
// P2P Messenger — Main App Logic
// ============================================

firebase.initializeApp(firebaseConfig);
const auth = firebase.auth();
const db = firebase.database();

// ---------- Global state ----------
let currentUid = null;
let currentName = null;
let currentUsername = null;
let peer = null;
let peerInitAttempts = 0;
let peerFallbackUsed = false;
let peerInitializing = false;
const MAX_PEER_RETRIES = 3;

const peerConnections = {};   // uid -> DataConnection
let contactsMap = {};         // uid -> { username, name, addedAt }
let usersCache = {};          // uid -> { name, username, online, peerId }
let currentChatUid = null;
let currentChatName = null;
let currentChatUsername = null;
let historyRef = null;
let currentMessages = {};     // key -> msg object
let selectedMsg = null;
const sentSeenAckIds = new Set();
const processedMsgIds = new Set();

const baseTitle = document.title || 'P2P Messenger';
let unreadCount = 0;

// Call state
let callState = 'idle';       // idle | calling | incoming | in-call
let currentCall = null;
let currentCallPeerUid = null;
let currentCallPeerName = null;
let remoteStreamReceived = false;
let callTimeoutId = null;
let callStartedAt = null;
let callTimerInterval = null;
let callLoggedForSession = false;
let pendingIncomingCall = null;
let pendingIncomingFrom = null;
let pendingIncomingName = null;
let localStream = null;
let isMuted = false;
let isSpeakerOn = false;
let wakeLockSentinel = null;
let proximitySensor = null;

// ---------- Helpers ----------
const $ = id => document.getElementById(id);

function normalizeUsername(raw) {
  return String(raw || '').trim().toLowerCase().replace(/^@+/, '');
}

function isValidUsername(u) {
  return /^[a-z0-9_]{3,20}$/.test(u);
}

function formatTime(ts) {
  return new Date(ts || Date.now()).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function formatDuration(sec) {
  const total = Math.max(0, Math.floor(sec || 0));
  const m = Math.floor(total / 60);
  const s = total % 60;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function formatCallClock(sec) {
  const total = Math.max(0, Math.floor(sec || 0));
  const m = String(Math.floor(total / 60)).padStart(2, '0');
  const s = String(total % 60).padStart(2, '0');
  return `${m}:${s}`;
}

function formatSeenInfo(seenAt) {
  if (!seenAt) return '';
  const d = new Date(seenAt);
  const isToday = d.toDateString() === new Date().toDateString();
  const timeStr = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return isToday ? `Seen ${timeStr}` : `Seen ${d.toLocaleDateString()} ${timeStr}`;
}

function toast(message) {
  const t = document.createElement('div');
  t.className = 'toast';
  t.textContent = message;
  document.body.appendChild(t);
  setTimeout(() => {
    t.style.opacity = '0';
    t.style.transition = 'opacity .3s';
    setTimeout(() => t.remove(), 300);
  }, 3200);
}

function playBeep() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = 880;
    gain.gain.value = 0.04;
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    setTimeout(() => { osc.stop(); ctx.close(); }, 140);
  } catch {}
}

function notify(message, fromUid = null) {
  toast(message);

  const shouldAlert = document.hidden || (fromUid && fromUid !== currentChatUid);
  if (shouldAlert) {
    unreadCount++;
    document.title = `(${unreadCount}) ${baseTitle}`;
    playBeep();
  }

  if ('Notification' in window && Notification.permission === 'granted' && shouldAlert) {
    try {
      const n = new Notification('P2P Messenger', {
        body: message,
        tag: fromUid ? `chat_${fromUid}` : 'p2p_msg',
        renotify: true
      });
      n.onclick = () => {
        window.focus();
        if (fromUid && contactsMap[fromUid]) {
          const info = contactsMap[fromUid];
          openChat(fromUid, usersCache[fromUid]?.name || info.name, info.username || '');
        }
        n.close();
      };
    } catch {}
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => (
    { '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]
  ));
}

function initials(name) {
  return (name || '?').trim().slice(0, 2).toUpperCase();
}

function setMobileChatOpen(open) {
  $('app-screen').classList.toggle('chat-open', Boolean(open));
}

function getRemotePeerId(uid) {
  return usersCache[uid]?.peerId || ('u_' + uid);
}

// Close dropdown on outside click
document.addEventListener('click', e => {
  const menu = $('chat-menu-dropdown');
  const btn = $('btn-chat-menu');
  if (!menu.contains(e.target) && !btn.contains(e.target)) {
    menu.classList.remove('active');
  }
});

// ---------- Auth Tabs ----------
$('tab-login').onclick = () => {
  $('tab-login').classList.add('active');
  $('tab-signup').classList.remove('active');
  $('form-login').classList.add('active');
  $('form-signup').classList.remove('active');
  $('auth-error').textContent = '';
};

$('tab-signup').onclick = () => {
  $('tab-signup').classList.add('active');
  $('tab-login').classList.remove('active');
  $('form-signup').classList.add('active');
  $('form-login').classList.remove('active');
  $('auth-error').textContent = '';
};

$('form-login').onsubmit = async e => {
  e.preventDefault();
  const email = $('login-email').value.trim();
  const password = $('login-password').value;
  $('auth-error').textContent = '';
  try {
    await auth.signInWithEmailAndPassword(email, password);
  } catch (err) {
    $('auth-error').textContent = err.message;
  }
};

$('form-signup').onsubmit = async e => {
  e.preventDefault();
  const name = $('signup-name').value.trim();
  const username = normalizeUsername($('signup-username').value);
  const email = $('signup-email').value.trim();
  const password = $('signup-password').value;

  if (!name) return ($('auth-error').textContent = 'Full name is required.');
  if (!isValidUsername(username)) {
    return ($('auth-error').textContent = 'Username must be 3-20 characters using only a-z, 0-9, and _.');
  }
  if (password.length < 6) {
    return ($('auth-error').textContent = 'Password must be at least 6 characters long.');
  }

  $('auth-error').textContent = '';
  let cred = null;

  try {
    cred = await auth.createUserWithEmailAndPassword(email, password);
    const uid = cred.user.uid;

    const unameRef = db.ref(`usernames/${username}`);
    const tx = await unameRef.transaction(curr => {
      if (curr === null) return uid;
      return;
    });

    if (!tx.committed) {
      await cred.user.delete().catch(() => {});
      $('auth-error').textContent = 'This username is already taken. Please try another one.';
      return;
    }

    await db.ref(`users/${uid}`).set({
      name,
      username,
      email,
      online: true,
      createdAt: Date.now()
    });
  } catch (err) {
    if (cred?.user) await cred.user.delete().catch(() => {});
    $('auth-error').textContent = err.message;
  }
};

$('btn-logout').onclick = async () => {
  if (currentUid) {
    try { await db.ref(`users/${currentUid}/online`).set(false); } catch {}
  }
  if (peer) { try { peer.destroy(); } catch {} peer = null; }
  await auth.signOut();
};

auth.onAuthStateChanged(async user => {
  if (!user) {
    if (historyRef) { historyRef.off(); historyRef = null; }
    $('auth-screen').style.display = 'flex';
    $('app-screen').classList.remove('active', 'chat-open');
    currentUid = null;
    currentName = null;
    currentUsername = null;
    currentChatUid = null;
    currentChatName = null;
    currentChatUsername = null;
    contactsMap = {};
    currentMessages = {};
    peerFallbackUsed = false;
    peerInitAttempts = 0;
    unreadCount = 0;
    document.title = baseTitle;
    return;
  }

  if (currentUid === user.uid && peer && !peer.destroyed) return;

  currentUid = user.uid;
  const snap = await db.ref(`users/${currentUid}`).once('value');
  const profile = snap.val() || {};
  currentName = profile.name || user.email;

  const emailHandle = (user.email || '').split('@')[0].toLowerCase().replace(/[^a-z0-9_]/g, '');
  currentUsername = profile.username || emailHandle;

  $('auth-screen').style.display = 'none';
  $('app-screen').classList.add('active');
  $('my-name').textContent = user.email || currentName;
  $('my-username').textContent = currentUsername ? `@${currentUsername}` : '';

  requestNotificationPermission();
  setupPresence();
  initPeer();
  watchUsersPresence();
  watchContacts();
  watchFriendRequests();
  watchIncomingMessages();
  watchMissedCalls();
});

// ---------- Presence ----------
function setupPresence() {
  const statusRef = db.ref(`users/${currentUid}/online`);
  db.ref('.info/connected').on('value', snap => {
    if (snap.val() === true) {
      statusRef.onDisconnect().set(false);
      statusRef.set(true);
      flushUndeliveredOutbox().catch(() => {});
    }
  });
}

function watchUsersPresence() {
  db.ref('users').on('value', snap => {
    usersCache = snap.val() || {};
    renderContactsList();
    updateChatHeaderStatus();
    flushUndeliveredOutbox().catch(() => {});
  });
}

// ---------- PeerJS ----------
function initPeer(forceFallback = false) {
  if (peerInitializing) return;
  if (peerInitAttempts >= MAX_PEER_RETRIES && !forceFallback) {
    $('peer-status').textContent = '❌ PeerJS failed — please refresh the page';
    return;
  }

  peerInitializing = true;
  peerInitAttempts++;

  if (peer) {
    try { peer.removeAllListeners?.(); } catch {}
    try { peer.destroy(); } catch {}
    peer = null;
  }
  Object.keys(peerConnections).forEach(k => delete peerConnections[k]);

  const suffix = forceFallback ? `_m${Math.random().toString(36).slice(2, 6)}` : '';
  const peerId = 'u_' + currentUid + suffix;

  peer = new Peer(peerId, {
    config: {
      iceServers: [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' }
      ]
    }
  });

  peer.on('open', openId => {
    peerInitializing = false;
    peerInitAttempts = 0;
    $('peer-status').textContent = forceFallback ? '🟢 Connected (alt ID)' : '🟢 Connected';
    db.ref(`users/${currentUid}/peerId`).set(openId).catch(() => {});
    flushUndeliveredOutbox().catch(() => {});
  });

  peer.on('connection', conn => {
    const remoteUid = conn.peer.replace('u_', '').split('_')[0];
    peerConnections[remoteUid] = conn;
    conn.on('data', data => handleIncomingData(remoteUid, data));
    conn.on('close', () => { if (peerConnections[remoteUid] === conn) delete peerConnections[remoteUid]; });
    conn.on('error', () => { if (peerConnections[remoteUid] === conn) delete peerConnections[remoteUid]; });
  });

  peer.on('call', handleIncomingCall);

  peer.on('error', err => {
    peerInitializing = false;
    console.error('PeerJS error:', err);
    const type = err?.type || '';

    if (type === 'unavailable-id') {
      $('peer-status').textContent = '⚠️ ID in use — switching ID...';
      peerFallbackUsed = true;
      setTimeout(() => initPeer(true), 1200);
      return;
    }

    if (peerInitAttempts >= MAX_PEER_RETRIES) {
      $('peer-status').textContent = '❌ PeerJS failed — please refresh the page';
    } else {
      $('peer-status').textContent = `⚠️ Peer error (${type || 'retry'})`;
    }
  });

  peer.on('disconnected', () => {
    $('peer-status').textContent = '⚪ Reconnecting...';
    setTimeout(() => { if (peer && !peer.destroyed) peer.reconnect(); }, 2000);
  });
}

function connectToPeer(toUid, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const existing = peerConnections[toUid];
    if (existing && existing.open) return resolve(existing);
    if (existing && !existing.open) delete peerConnections[toUid];

    if (!peer || peer.destroyed || !peer.open) return reject(new Error('Peer connection is not ready'));

    const targetPeerId = getRemotePeerId(toUid);
    const conn = peer.connect(targetPeerId, { reliable: true });
    const timer = setTimeout(() => {
      try { conn.close(); } catch {}
      reject(new Error('Connection timed out'));
    }, timeoutMs);

    conn.on('open', () => {
      clearTimeout(timer);
      peerConnections[toUid] = conn;
      conn.on('data', data => handleIncomingData(toUid, data));
      resolve(conn);
    });
    conn.on('error', err => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function sendControlPacket(toUid, packet) {
  try {
    const conn = await connectToPeer(toUid, 2500);
    conn.send(packet);
  } catch {
    try {
      const key = packet.msgId ? `${packet.type}_${packet.msgId}` : undefined;
      if (key) {
        await db.ref(`messages/${toUid}/${key}`).set(packet);
      } else {
        await db.ref(`messages/${toUid}`).push(packet);
      }
    } catch {}
  }
}

// ---------- Add Contact & Friend Requests ----------
$('btn-open-add-contact').onclick = () => {
  requestNotificationPermission();
  $('add-username-input').value = '';
  $('add-contact-modal').classList.add('active');
  $('add-username-input').focus();
};
$('btn-close-add').onclick = () => $('add-contact-modal').classList.remove('active');

$('btn-open-requests').onclick = () => {
  requestNotificationPermission();
  $('requests-modal').classList.add('active');
};
$('btn-close-requests').onclick = () => $('requests-modal').classList.remove('active');

$('btn-send-request').onclick = async () => {
  const targetUsername = normalizeUsername($('add-username-input').value);
  if (!isValidUsername(targetUsername)) {
    return toast('Please enter a valid username (a-z, 0-9, _).');
  }
  if (targetUsername === currentUsername) {
    return toast('You cannot add your own username.');
  }

  const snap = await db.ref(`usernames/${targetUsername}`).once('value');
  const targetUid = snap.val();
  if (!targetUid) return toast('No user found with this username.');

  if (contactsMap[targetUid]) {
    return toast('This user is already in your contacts.');
  }

  await db.ref(`friendRequests/${targetUid}/${currentUid}`).set({
    from_uid: currentUid,
    from_name: currentName,
    from_username: currentUsername,
    timestamp: Date.now()
  });

  $('add-contact-modal').classList.remove('active');
  toast(`Contact request sent to @${targetUsername}.`);
};

function watchFriendRequests() {
  db.ref(`friendRequests/${currentUid}`).on('value', snap => {
    const reqs = snap.val() || {};
    const entries = Object.values(reqs);
    const badge = $('req-badge');
    badge.textContent = entries.length;
    badge.classList.toggle('hidden', entries.length === 0);

    const list = $('request-list');
    list.innerHTML = '';

    if (!entries.length) {
      list.innerHTML = '<div class="empty-state">No pending requests</div>';
      return;
    }

    entries.forEach(req => {
      const div = document.createElement('div');
      div.className = 'request-item';
      div.innerHTML = `
        <div>
          <div style="font-weight:700;font-size:14px;">${escapeHtml(req.from_name || 'User')}</div>
          <div style="color:var(--muted);font-size:12px;">@${escapeHtml(req.from_username || '')}</div>
        </div>
        <div class="request-actions">
          <button class="btn success sm" data-accept="${escapeHtml(req.from_uid)}">Accept</button>
          <button class="btn danger sm" data-decline="${escapeHtml(req.from_uid)}">Decline</button>
        </div>
      `;
      div.querySelector('[data-accept]').onclick = () => acceptRequest(req);
      div.querySelector('[data-decline]').onclick = () => declineRequest(req.from_uid);
      list.appendChild(div);
    });
  });
}

async function acceptRequest(req) {
  const fromUid = req.from_uid;
  const now = Date.now();

  const senderSnap = await db.ref(`users/${fromUid}`).once('value');
  const sender = senderSnap.val() || {};

  await db.ref(`contacts/${currentUid}/${fromUid}`).set({
    name: sender.name || req.from_name || fromUid,
    username: sender.username || req.from_username || '',
    addedAt: now
  });

  await db.ref(`contacts/${fromUid}/${currentUid}`).set({
    name: currentName,
    username: currentUsername,
    addedAt: now
  });

  await db.ref(`friendRequests/${currentUid}/${fromUid}`).remove();
  toast(`${sender.name || req.from_name || 'User'} has been added to your contacts.`);
}

async function declineRequest(fromUid) {
  await db.ref(`friendRequests/${currentUid}/${fromUid}`).remove();
  toast('Request declined.');
}

// ---------- Contacts ----------
function watchContacts() {
  db.ref(`contacts/${currentUid}`).on('value', snap => {
    contactsMap = snap.val() || {};
    renderContactsList();
  });
}

function renderContactsList() {
  const list = $('contact-list');
  if (!list) return;
  list.innerHTML = '';

  const entries = Object.entries(contactsMap)
    .filter(([uid]) => uid !== currentUid)
    .sort((a, b) => (a[1].name || '').localeCompare(b[1].name || ''));

  if (!entries.length) {
    list.innerHTML = '<div class="empty-state">No contacts yet.<br/>Click "+ Add Contact" to add someone by username.</div>';
    return;
  }

  entries.forEach(([uid, info]) => {
    const live = usersCache[uid] || {};
    const displayName = live.name || info.name || uid;
    const uname = live.username || info.username || '';
    const online = Boolean(live.online);

    const li = document.createElement('li');
    li.className = 'contact' + (currentChatUid === uid ? ' active' : '');
    li.innerHTML = `
      <div class="avatar">${escapeHtml(initials(displayName))}</div>
      <div class="contact-info">
        <div class="contact-name">${escapeHtml(displayName)}</div>
        <div class="contact-sub">
          <span class="dot ${online ? 'green' : 'gray'}"></span>
          <span>${uname ? '@' + escapeHtml(uname) : (online ? 'Online' : 'Offline')}</span>
        </div>
      </div>
    `;
    li.onclick = () => openChat(uid, displayName, uname);
    list.appendChild(li);
  });
}

function updateChatHeaderStatus() {
  if (!currentChatUid) return;
  const live = usersCache[currentChatUid] || {};
  const uname = live.username || currentChatUsername || '';
  const status = live.online ? '🟢 Online' : '⚪ Offline';
  $('chat-sub').textContent = uname ? `@${uname} • ${status}` : status;
}

// ---------- Chat Menu ----------
$('btn-chat-menu').onclick = e => {
  e.stopPropagation();
  if (!currentChatUid) return toast('Please select a contact first.');
  $('chat-menu-dropdown').classList.toggle('active');
};

$('btn-clear-chat').onclick = async () => {
  $('chat-menu-dropdown').classList.remove('active');
  if (!currentChatUid) return toast('Please select a contact first.');
  if (!confirm(`Clear all messages with ${currentChatName}?`)) return;

  await db.ref(`history/${currentUid}/${currentChatUid}`).remove();
  currentMessages = {};
  $('chat-messages').innerHTML = '';
  toast('All chat messages cleared.');
};

$('btn-export-chat').onclick = () => {
  $('chat-menu-dropdown').classList.remove('active');
  if (!currentChatUid) return toast('Please select a contact first.');

  const list = Object.values(currentMessages).sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
  if (!list.length) return toast('No messages to export.');

  const lines = [
    `P2P Messenger Chat Export`,
    `Contact: ${currentChatName}${currentChatUsername ? ` (@${currentChatUsername})` : ''}`,
    `Exported at: ${new Date().toLocaleString()}`,
    `----------------------------------------`
  ];

  list.forEach(m => {
    if (m.deleted) return;
    const dt = new Date(m.timestamp || Date.now()).toLocaleString();
    if (m.kind === 'call') {
      lines.push(`[${dt}] ${m.text}`);
    } else {
      const tag = m.edited ? ' (edited)' : '';
      lines.push(`[${dt}] ${m.from_name || 'User'}: ${m.text}${tag}`);
    }
  });

  const blob = new Blob([lines.join('\n')], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `chat_${(currentChatUsername || currentChatName || 'export').replace(/[^a-z0-9_-]/gi, '_')}.txt`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  toast('Chat exported successfully.');
};

// ---------- Chat, Seen, Edit & Permanent Delete ----------
function openChat(uid, name, username = '') {
  requestNotificationPermission();
  currentChatUid = uid;
  currentChatName = name;
  currentChatUsername = username;
  currentMessages = {};
  unreadCount = 0;
  document.title = baseTitle;

  $('chat-title').textContent = name;
  updateChatHeaderStatus();
  $('chat-messages').innerHTML = '';
  renderContactsList();
  setMobileChatOpen(true);
  $('message-input').focus();

  if (historyRef) { historyRef.off(); historyRef = null; }
  historyRef = db.ref(`history/${currentUid}/${uid}`);

  historyRef.on('child_added', snap => {
    const msg = { key: snap.key, ...snap.val() };
    if (msg.deleted) {
      snap.ref.remove().catch(() => {});
      return;
    }
    currentMessages[snap.key] = msg;
    upsertMessageBubble(msg);
    if (msg.kind !== 'call' && msg.from_uid !== currentUid && !msg.seenAt) {
      markMessageAsSeen(msg);
    }
  });

  historyRef.on('child_changed', snap => {
    const msg = { key: snap.key, ...snap.val() };
    if (msg.deleted) {
      delete currentMessages[snap.key];
      const el = document.getElementById('msg_' + snap.key);
      if (el) el.remove();
      snap.ref.remove().catch(() => {});
      return;
    }
    currentMessages[snap.key] = msg;
    upsertMessageBubble(msg);
  });

  historyRef.on('child_removed', snap => {
    delete currentMessages[snap.key];
    const el = document.getElementById('msg_' + snap.key);
    if (el) el.remove();
  });
}

$('btn-back').onclick = () => {
  setMobileChatOpen(false);
  currentChatUid = null;
};

window.addEventListener('focus', () => {
  unreadCount = 0;
  document.title = baseTitle;
  if (!currentChatUid || document.hidden) return;
  document.querySelectorAll('.msg.theirs[data-unseen="1"]').forEach(el => {
    markMessageAsSeen({
      key: el.dataset.key,
      msgId: el.dataset.msgId,
      from_uid: currentChatUid
    });
  });
});

$('btn-send').onclick = sendMessage;
$('message-input').addEventListener('keydown', e => {
  if (e.key === 'Enter') sendMessage();
});

async function deliverMessageReliable(toUid, msg, histEntryRef) {
  let p2pSent = false;
  try {
    const conn = await connectToPeer(toUid, 2500);
    conn.send({ type: 'message', ...msg });
    p2pSent = true;
  } catch {
    p2pSent = false;
  }

  // Always write to recipient inbox when P2P isn't confirmed open, so offline peers receive it
  if (!p2pSent) {
    try {
      await db.ref(`messages/${toUid}/${msg.msgId}`).set({ ...msg, type: 'message' });
      if (histEntryRef) await histEntryRef.update({ queued: true });
    } catch (err) {
      console.error('Inbox queue failed:', err);
    }
  }
}

async function flushUndeliveredOutbox() {
  if (!currentUid || !peer || !peer.open) return;
  const contactIds = Object.keys(contactsMap);

  for (const peerUid of contactIds) {
    if (!usersCache[peerUid]?.online) continue;
    const histSnap = await db.ref(`history/${currentUid}/${peerUid}`).once('value');
    const entries = histSnap.val() || {};

    for (const [key, msg] of Object.entries(entries)) {
      if (!msg || msg.kind === 'call' || msg.from_uid !== currentUid) continue;
      if (msg.delivered || msg.seenAt || !msg.msgId) continue;
      await deliverMessageReliable(peerUid, msg, db.ref(`history/${currentUid}/${peerUid}/${key}`));
    }
  }
}

async function sendMessage() {
  requestNotificationPermission();
  if (!currentChatUid) return toast('Please select a contact first.');
  if (!contactsMap[currentChatUid]) return toast('You can only message accepted contacts.');

  const input = $('message-input');
  const text = input.value.trim();
  if (!text) return;
  input.value = '';

  const msgId = `m_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const msg = {
    msgId,
    from_uid: currentUid,
    from_name: currentName,
    text,
    timestamp: Date.now(),
    delivered: false,
    queued: false,
    seenAt: null,
    edited: false,
    deleted: false
  };

  const histEntryRef = await db.ref(`history/${currentUid}/${currentChatUid}`).push(msg);
  processedMsgIds.add(msgId);

  await deliverMessageReliable(currentChatUid, msg, histEntryRef);
}

$('btn-close-msg-action').onclick = () => $('msg-action-modal').classList.remove('active');
$('btn-close-edit-msg').onclick = () => $('edit-msg-modal').classList.remove('active');

function openMessageActionModal(msg) {
  selectedMsg = msg;
  if (msg.seenAt) {
    $('msg-action-info').textContent = formatSeenInfo(msg.seenAt);
  } else if (msg.delivered) {
    $('msg-action-info').textContent = 'Delivered — not seen yet';
  } else if (msg.queued) {
    $('msg-action-info').textContent = 'Queued — waiting for recipient to come online';
  } else {
    $('msg-action-info').textContent = 'Sent — waiting for delivery';
  }
  $('btn-msg-edit').style.display = 'block';
  $('msg-action-modal').classList.add('active');
}

$('btn-msg-edit').onclick = () => {
  if (!selectedMsg || !currentChatUid) return;
  $('msg-action-modal').classList.remove('active');
  $('edit-msg-input').value = selectedMsg.text || '';
  $('edit-msg-modal').classList.add('active');
  $('edit-msg-input').focus();
};

$('btn-save-edit-msg').onclick = async () => {
  if (!selectedMsg || !currentChatUid) return;
  const newText = $('edit-msg-input').value.trim();
  if (!newText) return toast('Message cannot be empty.');

  const editedAt = Date.now();
  await db.ref(`history/${currentUid}/${currentChatUid}/${selectedMsg.key}`).update({
    text: newText,
    edited: true,
    editedAt
  });

  await sendControlPacket(currentChatUid, {
    type: 'edit',
    by_uid: currentUid,
    msgId: selectedMsg.msgId,
    text: newText,
    editedAt
  });

  $('edit-msg-modal').classList.remove('active');
  toast('Message updated.');
};

$('btn-msg-delete').onclick = async () => {
  if (!selectedMsg || !currentChatUid) return;
  $('msg-action-modal').classList.remove('active');

  if (selectedMsg.key) {
    await db.ref(`history/${currentUid}/${currentChatUid}/${selectedMsg.key}`).remove();
    delete currentMessages[selectedMsg.key];
    const el = document.getElementById('msg_' + selectedMsg.key);
    if (el) el.remove();
  }

  await sendControlPacket(currentChatUid, {
    type: 'delete',
    by_uid: currentUid,
    msgId: selectedMsg.msgId
  });

  toast('Message deleted.');
};

async function applyEditMessage(senderUid, msgId, newText, editedAt) {
  if (!msgId) return;
  const snap = await db.ref(`history/${currentUid}/${senderUid}`)
    .orderByChild('msgId')
    .equalTo(msgId)
    .once('value');
  snap.forEach(child => {
    child.ref.update({ text: newText, edited: true, editedAt }).catch(() => {});
  });
}

async function applyDeleteMessage(senderUid, msgId) {
  if (!msgId) return;
  const snap = await db.ref(`history/${currentUid}/${senderUid}`)
    .orderByChild('msgId')
    .equalTo(msgId)
    .once('value');
  snap.forEach(child => {
    delete currentMessages[child.key];
    const el = document.getElementById('msg_' + child.key);
    if (el) el.remove();
    child.ref.remove().catch(() => {});
  });
}

async function applyDeliveredAck(senderUid, msgId) {
  if (!msgId) return;
  const snap = await db.ref(`history/${currentUid}/${senderUid}`)
    .orderByChild('msgId')
    .equalTo(msgId)
    .once('value');
  snap.forEach(child => {
    child.ref.update({ delivered: true }).catch(() => {});
  });
}

async function markMessageAsSeen(msg) {
  if (!msg || !msg.msgId || !msg.from_uid) return;
  const seenAt = Date.now();

  if (msg.key) {
    db.ref(`history/${currentUid}/${msg.from_uid}/${msg.key}/seenAt`).set(seenAt).catch(() => {});
  }

  if (sentSeenAckIds.has(msg.msgId)) return;
  sentSeenAckIds.add(msg.msgId);

  await sendControlPacket(msg.from_uid, {
    type: 'seen',
    msgId: msg.msgId,
    by_uid: currentUid,
    seenAt
  });
}

async function applySeenReceipt(senderUid, msgId, seenAt) {
  if (!msgId) return;
  const snap = await db.ref(`history/${currentUid}/${senderUid}`)
    .orderByChild('msgId')
    .equalTo(msgId)
    .once('value');

  snap.forEach(child => {
    const curr = child.val()?.seenAt;
    if (!curr || seenAt < curr) {
      child.ref.update({ seenAt, delivered: true }).catch(() => {});
    }
  });
}

function handleIncomingPayload(payload, fallbackFromUid = null) {
  if (!payload) return;
  const fromUid = payload.from_uid || payload.by_uid || fallbackFromUid;

  if (payload.type === 'delivered_ack') {
    applyDeliveredAck(fromUid, payload.msgId);
    return;
  }
  if (payload.type === 'seen') {
    applySeenReceipt(fromUid, payload.msgId, payload.seenAt || Date.now());
    return;
  }
  if (payload.type === 'edit') {
    applyEditMessage(fromUid, payload.msgId, payload.text, payload.editedAt || Date.now());
    return;
  }
  if (payload.type === 'delete') {
    applyDeleteMessage(fromUid, payload.msgId);
    return;
  }

  const msgId = payload.msgId || `m_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  if (processedMsgIds.has(msgId)) return;
  processedMsgIds.add(msgId);

  const incomingMsg = {
    msgId,
    from_uid: fromUid,
    from_name: payload.from_name || 'User',
    text: payload.text,
    timestamp: payload.timestamp || Date.now(),
    delivered: true,
    seenAt: null,
    edited: false,
    deleted: false
  };

  db.ref(`history/${currentUid}/${fromUid}`).push(incomingMsg);

  sendControlPacket(fromUid, {
    type: 'delivered_ack',
    by_uid: currentUid,
    msgId
  });

  if (currentChatUid === fromUid && !document.hidden) {
    markMessageAsSeen(incomingMsg);
  } else {
    notify(`${incomingMsg.from_name}: ${incomingMsg.text}`, fromUid);
  }
}

function handleIncomingData(fromUid, data) {
  if (!data) return;
  handleIncomingPayload(data, fromUid);
}

function watchIncomingMessages() {
  const inboxRef = db.ref(`messages/${currentUid}`);
  inboxRef.off();

  const processSnap = snap => {
    const payload = snap.val();
    if (!payload) return;
    handleIncomingPayload(payload);
    snap.ref.remove().catch(() => {});
  };

  inboxRef.once('value').then(snap => {
    snap.forEach(processSnap);
  });

  inboxRef.on('child_added', processSnap);
}

function upsertMessageBubble(msg) {
  const box = $('chat-messages');
  const domId = 'msg_' + (msg.key || msg.msgId);

  let div = document.getElementById(domId);
  if (msg.deleted) {
    if (div) div.remove();
    return;
  }

  if (!div) {
    div = document.createElement('div');
    div.id = domId;
    box.appendChild(div);
  }

  if (msg.kind === 'call') {
    div.className = 'msg call-log' + (msg.missed ? ' missed' : '');
    div.innerHTML = `${escapeHtml(msg.text)} • <span style="opacity:.75">${escapeHtml(formatTime(msg.timestamp))}</span>`;
    div.onclick = null;
    box.scrollTop = box.scrollHeight;
    return;
  }

  const mine = msg.from_uid === currentUid;
  div.className = 'msg ' + (mine ? 'mine' : 'theirs');
  div.dataset.key = msg.key || '';
  div.dataset.msgId = msg.msgId || '';
  div.dataset.unseen = (!mine && !msg.seenAt) ? '1' : '0';

  let statusHtml = '';
  if (mine) {
    const isSeen = Boolean(msg.seenAt);
    const ticks = isSeen ? '✓✓' : (msg.delivered ? '✓✓' : '✓');
    const statusText = isSeen
      ? formatSeenInfo(msg.seenAt)
      : (msg.delivered ? 'Delivered' : (msg.queued ? 'Queued' : 'Sent'));
    statusHtml = `
      <span class="seen-label">${escapeHtml(statusText)}</span>
      <span class="ticks ${isSeen ? 'seen' : ''}">${ticks}</span>
    `;
  }

  const editedHtml = msg.edited ? `<span style="opacity:.75">• edited</span>` : '';

  div.innerHTML = `
    <div>${escapeHtml(msg.text)}</div>
    <div class="msg-meta">
      ${editedHtml}
      <span>${escapeHtml(formatTime(msg.timestamp))}</span>
      ${statusHtml}
    </div>
  `;

  div.onclick = () => {
    if (!mine) return;
    openMessageActionModal(msg);
  };

  box.scrollTop = box.scrollHeight;
}

// ---------- In-Chat Call Logs ----------
async function logCallInHistory(peerUid, text, missed = false) {
  if (!peerUid) return;
  try {
    await db.ref(`history/${currentUid}/${peerUid}`).push({
      kind: 'call',
      missed,
      from_uid: currentUid,
      from_name: currentName,
      text,
      timestamp: Date.now()
    });
  } catch (e) {
    console.error('Failed to log call:', e);
  }
}

// ---------- Wake Lock & Proximity Helpers ----------
async function acquireWakeLock() {
  try {
    if ('wakeLock' in navigator && !wakeLockSentinel) {
      wakeLockSentinel = await navigator.wakeLock.request('screen');
    }
  } catch {}
}

async function releaseWakeLock() {
  try {
    if (wakeLockSentinel) {
      await wakeLockSentinel.release();
      wakeLockSentinel = null;
    }
  } catch {}
}

function startProximityGuard() {
  stopProximityGuard();
  if (!('ProximitySensor' in window)) return;
  try {
    proximitySensor = new window.ProximitySensor();
    proximitySensor.onreading = () => {
      if (isSpeakerOn) {
        $('proximity-overlay').classList.remove('active');
        return;
      }
      if (proximitySensor.near && callState === 'in-call') {
        $('proximity-overlay').classList.add('active');
      } else {
        $('proximity-overlay').classList.remove('active');
      }
    };
    proximitySensor.start();
  } catch {}
}

function stopProximityGuard() {
  $('proximity-overlay').classList.remove('active');
  if (proximitySensor) {
    try { proximitySensor.stop(); } catch {}
    proximitySensor = null;
  }
}

$('btn-wake-screen').onclick = () => $('proximity-overlay').classList.remove('active');

function resetCallControls() {
  isMuted = false;
  isSpeakerOn = false;
  $('btn-mute').textContent = '🎙️ Mute';
  $('btn-mute').classList.remove('active-toggle');
  $('btn-speaker').textContent = '🔊 Speaker Off';
  $('btn-speaker').classList.remove('active-toggle');
  $('call-timer').textContent = '00:00';
}

function startCallTimer() {
  stopCallTimer();
  callStartedAt = Date.now();
  callTimerInterval = setInterval(() => {
    const sec = (Date.now() - callStartedAt) / 1000;
    $('call-timer').textContent = formatCallClock(sec);
  }, 1000);
}

function stopCallTimer() {
  if (callTimerInterval) {
    clearInterval(callTimerInterval);
    callTimerInterval = null;
  }
}

$('btn-mute').onclick = () => {
  if (!localStream) return toast('Microphone stream not ready yet.');
  isMuted = !isMuted;
  localStream.getAudioTracks().forEach(t => { t.enabled = !isMuted; });
  $('btn-mute').textContent = isMuted ? '🔇 Unmute' : '🎙️ Mute';
  $('btn-mute').classList.toggle('active-toggle', isMuted);
  toast(isMuted ? 'Microphone muted.' : 'Microphone unmuted.');
};

$('btn-speaker').onclick = async () => {
  isSpeakerOn = !isSpeakerOn;
  $('btn-speaker').textContent = isSpeakerOn ? '🔊 Speaker On' : '🔊 Speaker Off';
  $('btn-speaker').classList.toggle('active-toggle', isSpeakerOn);

  if (isSpeakerOn) {
    $('proximity-overlay').classList.remove('active');
  }

  const audioEl = $('remote-audio');
  if (typeof audioEl.setSinkId === 'function' && navigator.mediaDevices?.enumerateDevices) {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const outputs = devices.filter(d => d.kind === 'audiooutput');
      const speaker = outputs.find(d => /speaker|loud/i.test(d.label));
      const earpiece = outputs.find(d => /earpiece|receiver|handset/i.test(d.label));
      const target = isSpeakerOn ? (speaker || outputs[0]) : (earpiece || outputs[0]);
      if (target?.deviceId) await audioEl.setSinkId(target.deviceId);
      toast(isSpeakerOn ? 'Loudspeaker enabled.' : 'Earpiece audio enabled.');
      return;
    } catch {}
  }

  toast(isSpeakerOn
    ? 'Loudspeaker selected (mobile browser hardware routing is limited).'
    : 'Earpiece selected (mobile browser hardware routing is limited).');
};

// ---------- Calls ----------
$('btn-call').onclick = startCall;

async function startCall() {
  requestNotificationPermission();
  if (!currentChatUid) return toast('Please select a contact first.');
  if (callState !== 'idle') return toast('You are already in a call.');

  try {
    if (!localStream) localStream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch { return toast('Microphone permission is required.'); }

  resetCallControls();
  currentCallPeerUid = currentChatUid;
  currentCallPeerName = currentChatName;
  remoteStreamReceived = false;
  callStartedAt = null;
  callLoggedForSession = false;

  try {
    await connectToPeer(currentChatUid, 4000);
  } catch {
    await recordMissedCall(currentChatUid);
    await logCallInHistory(currentChatUid, `📵 Missed outgoing call to ${currentChatName}`, true);
    toast('User is offline — missed-call alert sent.');
    return;
  }

  callState = 'calling';
  const targetPeerId = getRemotePeerId(currentChatUid);
  const call = peer.call(targetPeerId, localStream);
  currentCall = call;

  acquireWakeLock();
  showCallModal('calling', currentChatName, 'Calling...');

  call.on('stream', remote => {
    remoteStreamReceived = true;
    callState = 'in-call';
    startCallTimer();
    startProximityGuard();
    $('remote-audio').srcObject = remote;
    $('call-status').textContent = '🔊 In call';
  });

  call.on('close', () => endCall());
  call.on('error', err => {
    console.error('Call error:', err);
    endCall();
  });

  callTimeoutId = setTimeout(() => {
    if (!remoteStreamReceived) {
      recordMissedCall(currentCallPeerUid);
      endCall();
    }
  }, 30000);
}

function handleIncomingCall(call) {
  const remoteUid = call.peer.replace('u_', '').split('_')[0];
  if (callState !== 'idle') { call.close(); return; }

  resetCallControls();
  pendingIncomingCall = call;
  pendingIncomingFrom = remoteUid;
  callState = 'incoming';
  callStartedAt = null;
  callLoggedForSession = false;

  db.ref(`users/${remoteUid}`).once('value').then(snap => {
    pendingIncomingName = snap.val()?.name || remoteUid;
    acquireWakeLock();
    showCallModal('incoming', pendingIncomingName, '📞 Incoming call');
    notify(`📞 Incoming call from ${pendingIncomingName}`, remoteUid);
  });

  call.on('close', () => {
    if (callState === 'incoming') {
      logCallInHistory(remoteUid, `📵 Missed call from ${pendingIncomingName || 'Unknown'}`, true);
      pendingIncomingCall = null;
      pendingIncomingFrom = null;
      pendingIncomingName = null;
      callState = 'idle';
      stopProximityGuard();
      releaseWakeLock();
      $('call-modal').classList.remove('active');
    }
  });
}

$('btn-accept').onclick = async () => {
  requestNotificationPermission();
  if (!pendingIncomingCall) return;
  try {
    if (!localStream) localStream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch {
    toast('Microphone permission is required.');
    pendingIncomingCall.close();
    return;
  }

  currentCall = pendingIncomingCall;
  currentCallPeerUid = pendingIncomingFrom;
  currentCallPeerName = pendingIncomingName;
  remoteStreamReceived = false;
  callState = 'in-call';

  currentCall.answer(localStream);

  currentCall.on('stream', remote => {
    remoteStreamReceived = true;
    startCallTimer();
    startProximityGuard();
    $('remote-audio').srcObject = remote;
    $('call-status').textContent = '🔊 In call';
  });
  currentCall.on('close', () => endCall());

  $('btn-accept').style.display = 'none';
  $('btn-reject').style.display = 'none';
  $('btn-hangup').style.display = 'inline-block';
  $('call-status').textContent = '🔊 Connecting...';

  pendingIncomingCall = null;
};

$('btn-reject').onclick = () => {
  if (pendingIncomingFrom) {
    logCallInHistory(pendingIncomingFrom, `📵 Declined call from ${pendingIncomingName || 'Unknown'}`, true);
  }
  if (pendingIncomingCall) {
    try { pendingIncomingCall.close(); } catch {}
    pendingIncomingCall = null;
  }
  pendingIncomingFrom = null;
  pendingIncomingName = null;
  callState = 'idle';
  stopProximityGuard();
  releaseWakeLock();
  $('call-modal').classList.remove('active');
};

$('btn-hangup').onclick = () => endCall();

function showCallModal(state, name, status) {
  $('call-modal').classList.add('active');
  $('call-avatar').textContent = initials(name);
  $('call-peer-name').textContent = name;
  $('call-status').textContent = status;
  $('btn-accept').style.display = state === 'incoming' ? 'inline-block' : 'none';
  $('btn-reject').style.display = state === 'incoming' ? 'inline-block' : 'none';
  $('btn-hangup').style.display = state !== 'incoming' ? 'inline-block' : 'none';
}

function endCall() {
  stopCallTimer();
  stopProximityGuard();
  releaseWakeLock();

  if (currentCallPeerUid && !callLoggedForSession) {
    callLoggedForSession = true;
    if (remoteStreamReceived && callStartedAt) {
      const durationSec = (Date.now() - callStartedAt) / 1000;
      logCallInHistory(currentCallPeerUid, `📞 Voice call • ${formatDuration(durationSec)}`, false);
    } else if (callState === 'calling') {
      recordMissedCall(currentCallPeerUid);
      logCallInHistory(currentCallPeerUid, `📵 Missed outgoing call to ${currentCallPeerName || 'User'}`, true);
    }
  }

  if (localStream) {
    localStream.getAudioTracks().forEach(t => { t.enabled = true; });
  }
  resetCallControls();

  callState = 'idle';
  if (callTimeoutId) { clearTimeout(callTimeoutId); callTimeoutId = null; }

  if (currentCall) {
    try { currentCall.removeAllListeners?.(); } catch {}
    try { currentCall.close(); } catch {}
    currentCall = null;
  }
  if (pendingIncomingCall) {
    try { pendingIncomingCall.removeAllListeners?.(); } catch {}
    try { pendingIncomingCall.close(); } catch {}
    pendingIncomingCall = null;
  }

  $('remote-audio').srcObject = null;
  $('call-modal').classList.remove('active');
  currentCallPeerUid = null;
  currentCallPeerName = null;
  pendingIncomingFrom = null;
  pendingIncomingName = null;
  remoteStreamReceived = false;
  callStartedAt = null;
}

async function recordMissedCall(toUid) {
  if (!toUid) return;
  try {
    await db.ref(`calls/${toUid}`).push({
      from_uid: currentUid,
      from_name: currentName,
      timestamp: Date.now()
    });
  } catch (e) { console.error('recordMissedCall failed:', e); }
}

function watchMissedCalls() {
  db.ref(`calls/${currentUid}`).on('child_added', snap => {
    const c = snap.val();
    snap.ref.remove().catch(() => {});
    if (c.from_uid) {
      logCallInHistory(c.from_uid, `📵 Missed call from ${c.from_name || 'Unknown'}`, true);
    }
    notify(`📞 Missed call from ${c.from_name || 'Unknown'}`, c.from_uid || null);
  });
}

// ---------- Notification ----------
function requestNotificationPermission() {
  if ('Notification' in window && Notification.permission === 'default') {
    Notification.requestPermission().catch(() => {});
  }
}
