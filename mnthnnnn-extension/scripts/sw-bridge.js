/**
 * mnthnnnn's Extension — Service Worker Bridge
 * Serverless & Real-Time Sync Edition
 * Handles: active | paused | expired | revoked | invalid
 * Instant reactivity for Pause, Resume, Delete & Extend
 */

// ── CONFIG — Serverless Backend URL ─────────────────────────────────────────
const DEFAULT_VPS_URL = 'https://extention-xi.vercel.app';

async function getVpsUrl() {
  return new Promise(resolve => {
    chrome.storage.local.get(['mnth_server_url'], r => {
      const url = r.mnth_server_url || DEFAULT_VPS_URL;
      resolve(url.replace(/\/$/, ''));
    });
  });
}

// ── Storage keys ──────────────────────────────────────────────────────────
const SK = {
  KEY:          'mnth_key',
  DEVICE:       'mnth_device_id',
  STATUS:       'mnth_status',       // active | paused | expired | revoked | invalid
  USERNAME:     'mnth_user_name',
  PLAN:         'mnth_plan',
  PLAN_LABEL:   'mnth_plan_label',
  EXPIRES:      'mnth_expires_at',
  REMAINING:    'mnth_remaining_sec',
  PAUSED_MSG:   'mnth_paused_msg',
  LAST_CHECK:   'mnth_last_check',
  // ── Activity tracking ──
  DEV_COUNT:    'mnth_device_count',   // how many devices on this key
  MAX_DEV:      'mnth_max_devices',    // max devices allowed
  CHAT_COUNT:   'mnth_chat_count',     // chats sent this session
  SESSION_START:'mnth_session_start',  // timestamp session began
  TOTAL_SECS:   'mnth_total_seconds',  // lifetime active seconds stored locally
  LAST_SEEN:    'mnth_last_seen',      // last heartbeat timestamp
};

// ── Freeze injection targets ───────────────────────────────────────────────
const FREEZE_MAIN = ['scripts/content/page-ws.js'];
const FREEZE_ISO  = [
  'scripts/shared/fingerprint.js',
  'scripts/shared/flow.js',
  'scripts/shared/translations.js',
  'scripts/content/content.js',
];

// ── Device ID ─────────────────────────────────────────────────────────────
function getDeviceId() {
  return new Promise(resolve => {
    chrome.storage.local.get([SK.DEVICE], r => {
      if (r[SK.DEVICE]) return resolve(r[SK.DEVICE]);
      const arr = new Uint8Array(16);
      crypto.getRandomValues(arr);
      const id = 'mnth_' + Array.from(arr).map(b => b.toString(16).padStart(2,'0')).join('').slice(0,24);
      chrome.storage.local.set({ [SK.DEVICE]: id }, () => resolve(id));
    });
  });
}

// ── Status helpers ────────────────────────────────────────────────────────
function getStoredStatus() {
  return new Promise(resolve =>
    chrome.storage.local.get(Object.values(SK), r => resolve(r))
  );
}

function isActiveByStorage(data) {
  if (!data) return false;
  if (!data[SK.KEY]) return false;
  const status = data[SK.STATUS];
  if (status && status !== 'active') return false;
  if (!data[SK.EXPIRES]) return true;
  const expiresMs = new Date(data[SK.EXPIRES]).getTime();
  if (isNaN(expiresMs)) return true;
  return Date.now() < expiresMs;
}

// ── Server Validate ──────────────────────────────────────────────────────────
async function validateWithServer(key, deviceId, userName) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 8000);
  try {
    const vps = await getVpsUrl();
    const res = await fetch(`${vps}/api/keys/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key, deviceId, userName: userName || 'User' }),
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    return await res.json().catch(() => null);
  } catch (e) {
    return null; // network error — caller decides fallback
  } finally {
    clearTimeout(t);
  }
}

// ── Apply response to storage ─────────────────────────────────────────────
async function applyResponse(data) {
  const patch = { [SK.LAST_CHECK]: Date.now() };

  if (data && data.notice !== undefined) {
    patch['mnth_notice'] = data.notice;
  }

  if (data && data.ok && data.status === 'active') {
    Object.assign(patch, {
      [SK.STATUS]:     'active',
      [SK.PLAN]:       data.plan          || '',
      [SK.PLAN_LABEL]: data.planLabel     || '',
      [SK.EXPIRES]:    data.expiresAt     || '',
      [SK.REMAINING]:  data.remainingSeconds || 0,
      [SK.USERNAME]:   data.userName      || 'User',
      [SK.PAUSED_MSG]: '',
      [SK.DEV_COUNT]:  data.deviceCount   ?? 1,
      [SK.MAX_DEV]:    data.maxDevices    ?? 1,
    });
    const existing = await new Promise(r => chrome.storage.local.get([SK.SESSION_START], r));
    if (!existing[SK.SESSION_START]) {
      patch[SK.SESSION_START] = Date.now();
    }
    patch[SK.LAST_SEEN] = Date.now();
    await chrome.storage.local.set(patch);
    return 'active';
  } else if (data && !data.ok) {
    const st = data.status || 'invalid';
    if (st === 'paused') {
      Object.assign(patch, {
        [SK.STATUS]:     'paused',
        [SK.PAUSED_MSG]: data.message || 'Subscription paused by Admin. Contact support to resume.',
        [SK.REMAINING]:  0,
      });
      await chrome.storage.local.set(patch);
      return 'paused';
    } else {
      // invalid / expired / revoked / device_limit
      if (st === 'revoked' || st === 'invalid' || st === 'expired') {
        await chrome.storage.local.remove([
          SK.KEY, SK.STATUS, SK.PLAN, SK.PLAN_LABEL, SK.EXPIRES,
          SK.REMAINING, SK.USERNAME, SK.PAUSED_MSG
        ]);
      } else {
        patch[SK.STATUS] = st;
        await chrome.storage.local.set(patch);
      }
      return st;
    }
  }

  return null;
}

// ── Broadcast status to popup / content scripts ───────────────────────────
async function broadcastStatus(status, data = {}) {
  const payload = {
    type: 'MNTH_STATUS_CHANGED',
    status,
    message: data.message || (status === 'paused' ? 'Subscription paused by Admin.' : ''),
    pausedBy: data.pausedBy || '',
    plan: data.plan,
    planLabel: data.planLabel,
    expiresAt: data.expiresAt,
    userName: data.userName,
    deviceCount: data.deviceCount,
    maxDevices: data.maxDevices,
    key: data.key,
    notice: data.notice,
  };
  try {
    chrome.runtime.sendMessage(payload).catch(() => {});
  } catch (_) {}
  try {
    const tabs = await chrome.tabs.query({ url: ['https://lovable.dev/*', 'https://*.lovable.dev/*'] });
    for (const tab of tabs) {
      if (tab.id) {
        chrome.tabs.sendMessage(tab.id, payload).catch(() => {});
      }
    }
  } catch (_) {}
}

// ── Freeze injection ──────────────────────────────────────────────────────
async function injectFreeze(tabId) {
  try {
    for (const file of FREEZE_MAIN) {
      await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: [file], world: 'MAIN' });
    }
  } catch (_) {}
  try {
    await chrome.scripting.executeScript({ target: { tabId, allFrames: false }, files: FREEZE_ISO, world: 'ISOLATED' });
  } catch (_) {}
}

async function injectFreezeAllTabs() {
  try {
    const tabs = await chrome.tabs.query({ url: ['https://lovable.dev/*', 'https://*.lovable.dev/*'] });
    for (const tab of tabs) if (tab.id) await injectFreeze(tab.id);
  } catch (_) {}
}

// ── Real-Time Status Sync (Immediate validation) ───────────────────────────
async function syncStatusWithServer(forceBroadcast = false) {
  const stored = await getStoredStatus();
  const key    = stored[SK.KEY];
  if (!key) return null;

  const deviceId   = await getDeviceId();
  const prevStatus = stored[SK.STATUS] || 'inactive';

  const data = await validateWithServer(key, deviceId, stored[SK.USERNAME]);
  if (!data) return null; // network down, keep cached

  data.key = key;
  const newStatus = await applyResponse(data);

  if (newStatus && (newStatus !== prevStatus || forceBroadcast)) {
    await broadcastStatus(newStatus, data);
    if (newStatus === 'active') {
      await injectFreezeAllTabs();
    }
  }

  // ── Send Heartbeat if active ───────────────────────────────────────────
  if (newStatus === 'active') {
    const totalSecs = (stored[SK.TOTAL_SECS] || 0) + 5;
    await chrome.storage.local.set({
      [SK.TOTAL_SECS]: totalSecs,
      [SK.LAST_SEEN]:  Date.now(),
    });
    try {
      const vps = await getVpsUrl();
      fetch(`${vps}/api/keys/heartbeat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key,
          deviceId,
          totalSeconds: totalSecs,
          chatCount: stored[SK.CHAT_COUNT] || 0,
          userName: stored[SK.USERNAME] || 'User',
        }),
      }).catch(() => {});
    } catch (_) {}
  }

  return data;
}

// ── Periodic check (alarm) ────────────────────────────────────────────────
chrome.alarms.create('mnth_periodic', { periodInMinutes: 1 });

chrome.alarms.onAlarm.addListener(async alarm => {
  if (alarm.name !== 'mnth_periodic') return;
  await syncStatusWithServer();
});

// ── Message handlers ──────────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg?.type) return false;

  // ── Validate (user enters key) ──────────────────────────────────────
  if (msg.type === 'MNTH_VALIDATE' || msg.type === 'TRIVIS_VALIDATE') {
    (async () => {
      const key      = String(msg.key || '').trim().toUpperCase();
      const userName = String(msg.userName || msg.name || 'User').trim().slice(0, 64);

      if (!/^MNTHNNNN-[A-Z0-9_-]{2,30}$/i.test(key)) {
        sendResponse({ ok: false, status: 'invalid', error: 'Invalid key format (e.g. MNTHNNNN-XXXX-XXXX-XXXX)', message: 'Invalid key format' });
        return;
      }

      const deviceId = await getDeviceId();
      const data     = await validateWithServer(key, deviceId, userName);

      if (!data) {
        sendResponse({ ok: false, status: 'error', error: 'Cannot reach license server. Check your connection.', message: 'Cannot reach license server.' });
        return;
      }

      if (data.ok) {
        await chrome.storage.local.set({ [SK.KEY]: key, [SK.USERNAME]: userName });
        await applyResponse(data);
        await injectFreezeAllTabs();
        data.key = key;
        await broadcastStatus('active', data);
      } else if (data && data.status === 'device_limit') {
        data.key = key;
      }

      sendResponse(data);
    })();
    return true;
  }

  // ── Status check (Instant Real-time Sync) ───────────────────────────
  if (msg.type === 'MNTH_STATUS' || msg.type === 'TRIVIS_STATUS') {
    (async () => {
      const stored = await getStoredStatus();
      const key    = stored[SK.KEY];

      if (!key) {
        sendResponse({ ok: false, status: 'none' });
        return;
      }

      const lastCheck = stored[SK.LAST_CHECK] || 0;
      const ageMs = Date.now() - lastCheck;

      // If requested with forceRefresh or cache is older than 3.5s, fetch live from server
      if (msg.forceRefresh || ageMs > 3500 || stored[SK.STATUS] === 'paused') {
        const liveData = await syncStatusWithServer();
        if (liveData) {
          liveData.key = key;
          sendResponse(liveData);
          return;
        }
      }

      // Return fast cached status with active remaining seconds
      if (stored[SK.STATUS] === 'active') {
        const expiresMs = stored[SK.EXPIRES] ? new Date(stored[SK.EXPIRES]).getTime() : null;
        const remaining = expiresMs ? Math.max(0, Math.floor((expiresMs - Date.now()) / 1000)) : 0;
        sendResponse({
          ok:               true,
          status:           'active',
          plan:             stored[SK.PLAN]       || 'Active',
          planLabel:        stored[SK.PLAN_LABEL] || 'Active',
          expiresAt:        stored[SK.EXPIRES]    || '',
          remainingSeconds: remaining,
          userName:         stored[SK.USERNAME]   || 'User',
          deviceCount:      stored[SK.DEV_COUNT]  || 1,
          maxDevices:       stored[SK.MAX_DEV]    || 1,
          key:              key,
        });
        return;
      }

      if (stored[SK.STATUS] === 'paused') {
        sendResponse({
          ok: false,
          status: 'paused',
          message: stored[SK.PAUSED_MSG] || 'Subscription paused by Admin. Contact support to resume.',
          key: key,
        });
        return;
      }

      sendResponse({
        ok: false,
        status: stored[SK.STATUS] || 'none',
        message: stored[SK.PAUSED_MSG] || '',
        key: key,
      });
    })();
    return true;
  }

  // ── Logout ──────────────────────────────────────────────────────────
  if (msg.type === 'MNTH_LOGOUT' || msg.type === 'TRIVIS_LOGOUT') {
    (async () => {
      await chrome.storage.local.remove(Object.values(SK));
      await broadcastStatus('none');
      sendResponse({ ok: true });
    })();
    return true;
  }

  // ── Set Server URL ──────────────────────────────────────────────────
  if (msg.type === 'MNTH_SET_SERVER_URL') {
    const url = String(msg.url || '').trim().replace(/\/$/, '');
    chrome.storage.local.set({ mnth_server_url: url }, () => {
      sendResponse({ ok: true, url });
    });
    return true;
  }

  // ── Chat increment ──────────────────────────────────────────────────
  if (msg.type === 'TRIVIS_CHAT_INCREMENT') {
    chrome.storage.local.get([SK.CHAT_COUNT], r => {
      const newCount = ((r[SK.CHAT_COUNT] || 0) + 1);
      chrome.storage.local.set({ [SK.CHAT_COUNT]: newCount });
      sendResponse({ ok: true, chatCount: newCount });
    });
    return true;
  }

  // ── Activity status ─────────────────────────────────────────────────
  if (msg.type === 'TRIVIS_ACTIVITY') {
    (async () => {
      const stored = await getStoredStatus();
      const sessionStart = stored[SK.SESSION_START] || null;
      const lastSeen     = stored[SK.LAST_SEEN]     || null;
      const totalSecs    = stored[SK.TOTAL_SECS]    || 0;
      const chatCount    = stored[SK.CHAT_COUNT]    || 0;
      const devCount     = stored[SK.DEV_COUNT]     || 1;
      const maxDev       = stored[SK.MAX_DEV]       || 1;
      const deviceId     = await getDeviceId();
      const isOnline     = lastSeen && (Date.now() - lastSeen) < 90_000;

      sendResponse({
        ok: true,
        sessionStart,
        lastSeen,
        totalSeconds: totalSecs,
        chatCount,
        deviceCount: devCount,
        maxDevices:  maxDev,
        deviceId,
        isOnline,
      });
    })();
    return true;
  }

  return false;
});

// ── Tab listeners ─────────────────────────────────────────────────────────
chrome.tabs.onUpdated.addListener(async (tabId, info, tab) => {
  if (info.status !== 'complete' || !tab.url) return;
  if (!/https:\/\/([a-z0-9-]+\.)?lovable\.dev\//i.test(tab.url)) return;

  const stored = await getStoredStatus();
  if (stored[SK.STATUS] === 'active' && isActiveByStorage(stored)) {
    injectFreeze(tabId);
  }
});

chrome.runtime.onInstalled.addListener(() => {
  injectFreezeAllTabs();
  syncStatusWithServer(true);
});

chrome.runtime.onStartup.addListener(() => {
  injectFreezeAllTabs();
  syncStatusWithServer(true);
});

// ── Load original background logic ───────────────────────────────────────
try {
  importScripts('background.js');
} catch (e) {
  console.warn('[mnthnnnn] background.js load failed', e);
}
