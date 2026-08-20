// Force IPv4 DNS — Render free tier doesn't support IPv6
const dns = require('dns');
dns.setDefaultResultOrder('ipv4first');

require('dotenv').config();
const express = require('express');
const cors    = require('cors');
const path    = require('path');
const { pool, initDb } = require('./db');
const { generateKey, PLANS } = require('./keygen');

const app            = express();
const PORT           = process.env.PORT          || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '123';

// ── Middleware ─────────────────────────────────────────────────────────────
app.use(cors({
  origin: '*',   // Allow Netlify admin panel + Chrome extension
  methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'x-admin-password'],
}));
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

let dbInitialized = false;
let initPromise = null;
app.use(async (_req, _res, next) => {
  if (!dbInitialized) {
    if (!initPromise) {
      initPromise = initDb().then(() => {
        dbInitialized = true;
        if (process.env.NODE_ENV !== 'production' || !process.env.VERCEL) {
          setInterval(() => { autoExpire().catch(() => {}); }, 30_000);
        }
      }).catch(e => {
        console.error('DB init warning:', e.message);
        initPromise = null;
      });
    }
    await initPromise;
  }
  next();
});

app.get('/', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));

// ── Admin Auth ─────────────────────────────────────────────────────────────
function adminAuth(req, res, next) {
  const pw = req.headers['x-admin-password'] || req.body?.adminPassword;
  if (pw !== ADMIN_PASSWORD) return res.status(401).json({ ok: false, error: 'Unauthorized' });
  next();
}

// ── Helpers ────────────────────────────────────────────────────────────────
async function autoExpire() {
  try {
    await pool.query("DELETE FROM key_devices WHERE key_id IN (SELECT id FROM keys WHERE status='expired' OR (expires_at IS NOT NULL AND expires_at < NOW()))");
    await pool.query("DELETE FROM key_logs WHERE key_id IN (SELECT id FROM keys WHERE status='expired' OR (expires_at IS NOT NULL AND expires_at < NOW()))");
    await pool.query("DELETE FROM key_sessions WHERE key_id IN (SELECT id FROM keys WHERE status='expired' OR (expires_at IS NOT NULL AND expires_at < NOW()))");
    await pool.query("DELETE FROM keys WHERE status='expired' OR (expires_at IS NOT NULL AND expires_at < NOW())");
  } catch (e) {
    console.error('[autoExpire error]', e.message);
  }
}

async function logAction(keyId, keyStr, action, adminName, note) {
  await pool.query(
    'INSERT INTO key_logs (key_id, key_string, action, admin_name, note) VALUES ($1,$2,$3,$4,$5)',
    [keyId, keyStr, action, adminName || null, note || null]
  );
}

// ── System Notice Helper ───────────────────────────────────────────────────
async function getActiveNotice() {
  try {
    const { rows } = await pool.query('SELECT * FROM system_notices WHERE active = true ORDER BY updated_at DESC LIMIT 1');
    if (!rows.length) return null;
    return {
      id: rows[0].id,
      message: rows[0].message,
      type: rows[0].type || 'info',
      active: true,
      updatedAt: rows[0].updated_at,
    };
  } catch (_) {
    return null;
  }
}

// ── Health check ───────────────────────────────────────────────────────────
app.get('/health', (_req, res) => res.json({ ok: true, ts: Date.now() }));

/** GET /api/notice - Public active notice for extension */
app.get('/api/notice', async (_req, res) => {
  const notice = await getActiveNotice();
  res.json({ ok: true, notice });
});

// ══════════════════════════════════════════════════════════════════════════
// PUBLIC API  (Chrome Extension)
// ══════════════════════════════════════════════════════════════════════════

/** POST /api/keys/validate */
app.post('/api/keys/validate', async (req, res) => {
  const { key, deviceId, userName = 'User' } = req.body || {};
  const activeNotice = await getActiveNotice();

  if (!key || !deviceId)
    return res.json({ ok: false, status: 'invalid', message: 'Missing key or device ID.', notice: activeNotice });

  const keyStr = String(key).trim().toUpperCase();
  const devId  = String(deviceId).trim();

  try {
    const { rows } = await pool.query('SELECT * FROM keys WHERE key_string=$1', [keyStr]);
    const rec = rows[0];
    if (!rec) return res.json({ ok: false, status: 'invalid', message: 'Invalid license key.', notice: activeNotice });

    // ── Revoked ──
    if (rec.status === 'revoked') {
      await logAction(rec.id, keyStr, 'validate_rejected', null, 'revoked');
      return res.json({ ok: false, status: 'revoked', message: 'This key has been revoked.', notice: activeNotice });
    }

    // ── Paused ──
    if (rec.status === 'paused') {
      await logAction(rec.id, keyStr, 'validate_rejected', null, 'paused');
      return res.json({
        ok: false, status: 'paused',
        message: `This subscription has been stopped by ${rec.admin_action_by || 'Admin'}. Contact support to resume.`,
        pausedBy: rec.admin_action_by || 'Admin',
        notice: activeNotice,
      });
    }

    // ── Inactive → Activate ──
    if (rec.status === 'inactive') {
      const { rows: devRows } = await pool.query(
        'SELECT COUNT(*) AS c FROM key_devices WHERE key_id=$1', [rec.id]
      );
      if (rec.max_devices > 0 && parseInt(devRows[0].c) >= rec.max_devices)
        return res.json({ ok: false, status: 'device_limit', message: 'Maximum device limit reached.', notice: activeNotice });

      const now       = new Date();
      const expiresAt = new Date(now.getTime() + rec.duration_minutes * 60_000);

      await pool.query(
        "UPDATE keys SET status='active', activated_at=$1, expires_at=$2, device_count=device_count+1 WHERE id=$3",
        [now, expiresAt, rec.id]
      );
      await pool.query(
        'INSERT INTO key_devices (key_id, device_id, user_name) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
        [rec.id, devId, userName]
      );
      await logAction(rec.id, keyStr, 'activated', null, `Device: ${devId}`);

      return res.json({
        ok: true, status: 'active',
        plan: rec.plan, planLabel: PLANS[rec.plan]?.label || rec.plan,
        expiresAt: expiresAt.toISOString(),
        remainingSeconds: Math.floor((expiresAt - now) / 1000),
        userName,
        deviceCount: rec.device_count + 1,
        maxDevices:  rec.max_devices,
        notice: activeNotice,
      });
    }

    // ── Active ──
    if (rec.status === 'active') {
      const now       = new Date();
      const expiresAt = new Date(rec.expires_at);

      if (now >= expiresAt) {
        await pool.query("DELETE FROM key_devices WHERE key_id=$1", [rec.id]);
        await pool.query("DELETE FROM key_logs WHERE key_id=$1", [rec.id]);
        await pool.query("DELETE FROM key_sessions WHERE key_id=$1", [rec.id]);
        await pool.query("DELETE FROM keys WHERE id=$1", [rec.id]);
        return res.json({ ok: false, status: 'expired', message: 'Your access key has expired.', notice: activeNotice });
      }

      // Register device if new
      const { rows: devCheck } = await pool.query(
        'SELECT id FROM key_devices WHERE key_id=$1 AND device_id=$2', [rec.id, devId]
      );
      if (!devCheck.length) {
        if (rec.max_devices > 0 && rec.device_count >= rec.max_devices)
          return res.json({ ok: false, status: 'device_limit', message: 'Maximum device limit reached.', notice: activeNotice });
        await pool.query(
          'INSERT INTO key_devices (key_id, device_id, user_name) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
          [rec.id, devId, userName]
        );
        await pool.query('UPDATE keys SET device_count=device_count+1 WHERE id=$1', [rec.id]);
      }

      await logAction(rec.id, keyStr, 'validated', null, `Device: ${devId}`);
      return res.json({
        ok: true, status: 'active',
        plan: rec.plan, planLabel: PLANS[rec.plan]?.label || rec.plan,
        expiresAt: rec.expires_at,
        remainingSeconds: Math.floor((expiresAt - now) / 1000),
        userName,
        deviceCount: rec.device_count,
        maxDevices:  rec.max_devices,
        notice: activeNotice,
      });
    }

    // ── Expired ──
    if (rec.status === 'expired')
      return res.json({ ok: false, status: 'expired', message: 'Your access key has expired. Please renew your plan.', notice: activeNotice });

    return res.json({ ok: false, status: 'invalid', message: 'Invalid license key.', notice: activeNotice });

  } catch (e) {
    console.error('[validate]', e.message);
    return res.json({ ok: false, status: 'error', message: 'Server error. Try again.', notice: activeNotice });
  }
});

/** POST /api/keys/heartbeat */
app.post('/api/keys/heartbeat', async (req, res) => {
  const { key, deviceId, totalSeconds = 0, chatCount = 0, userName = 'User' } = req.body || {};

  if (!key || !deviceId)
    return res.json({ ok: false, message: 'Missing key or device ID.' });

  const keyStr = String(key).trim().toUpperCase();
  const devId  = String(deviceId).trim();

  try {
    const { rows } = await pool.query('SELECT id FROM keys WHERE key_string=$1', [keyStr]);
    if (!rows.length) return res.json({ ok: false, message: 'Key not found.' });

    const keyId = rows[0].id;

    await pool.query(`
      INSERT INTO key_sessions (key_id, key_string, device_id, user_name, session_start, last_seen, total_seconds, chat_count, is_online)
      VALUES ($1, $2, $3, $4, NOW(), NOW(), $5, $6, true)
      ON CONFLICT (key_id, device_id)
      DO UPDATE SET last_seen=NOW(), total_seconds=$5, chat_count=$6, user_name=$4, is_online=true
    `, [keyId, keyStr, devId, String(userName).slice(0, 64), parseInt(totalSeconds) || 0, parseInt(chatCount) || 0]);

    return res.json({ ok: true });
  } catch (e) {
    console.error('[heartbeat]', e.message);
    return res.json({ ok: false, message: 'Server error.' });
  }
});

/** GET /api/keys/:key/activity */
app.get('/api/keys/:key/activity', async (req, res) => {
  const param = String(req.params.key || '').trim();
  if (!param) return res.json({ ok: false, message: 'Missing key parameter.' });

  try {
    const { rows } = await pool.query(`
      SELECT s.*, k.key_string, k.plan, k.status AS key_status
      FROM key_sessions s
      JOIN keys k ON s.key_id = k.id
      WHERE k.key_string = $1 OR k.id::text = $1
      ORDER BY s.last_seen DESC
    `, [param.toUpperCase()]);

    const now = Date.now();
    const sessions = rows.map(r => ({
      ...r,
      is_online: r.last_seen && (now - new Date(r.last_seen).getTime()) < 90000,
    }));

    return res.json({ ok: true, sessions, activity: sessions });
  } catch (e) {
    console.error('[activity]', e.message);
    return res.json({ ok: false, message: 'Server error.' });
  }
});

// ══════════════════════════════════════════════════════════════════════════
// ADMIN API  (password-protected, called by Admin Panel)
// ══════════════════════════════════════════════════════════════════════════

/** GET /api/admin/notice - Get current notice settings */
app.get('/api/admin/notice', adminAuth, async (_req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM system_notices ORDER BY updated_at DESC LIMIT 1');
    const notice = rows[0] || null;
    res.json({ ok: true, notice });
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});

/** POST /api/admin/notice - Create or update announcement notice */
app.post('/api/admin/notice', adminAuth, async (req, res) => {
  const { message = '', type = 'info', active = true } = req.body;
  try {
    const { rows } = await pool.query('SELECT id FROM system_notices LIMIT 1');
    if (rows.length) {
      await pool.query(
        'UPDATE system_notices SET message=$1, type=$2, active=$3, updated_at=NOW() WHERE id=$4',
        [message.trim(), type, Boolean(active), rows[0].id]
      );
    } else {
      await pool.query(
        'INSERT INTO system_notices (message, type, active) VALUES ($1,$2,$3)',
        [message.trim(), type, Boolean(active)]
      );
    }
    const notice = await getActiveNotice();
    res.json({ ok: true, notice });
  } catch (e) {
    res.json({ ok: false, error: e.message });
  }
});

/** POST /api/keys/generate */
app.post('/api/keys/generate', adminAuth, async (req, res) => {
  const {
    plan, count = 1, maxDevices = 1, note = '',
    customDays = 0, customHours = 0, customMinutes = 0,
    customKey = ''
  } = req.body;

  if (!PLANS[plan] && plan !== 'custom')
    return res.json({ ok: false, error: `Invalid plan. Valid: ${Object.keys(PLANS).join(', ')}, custom` });

  let durationMinutes = PLANS[plan]?.minutes || 1440;
  let planLabel = PLANS[plan]?.label || plan;

  if (plan === 'custom') {
    const d = parseFloat(customDays) || 0;
    const h = parseFloat(customHours) || 0;
    const m = parseFloat(customMinutes) || 0;
    durationMinutes = Math.round(d * 1440 + h * 60 + m);
    if (durationMinutes <= 0)
      return res.json({ ok: false, error: 'Custom duration must be greater than 0 minutes.' });

    const parts = [];
    if (d > 0) parts.push(`${d}d`);
    if (h > 0) parts.push(`${h}h`);
    if (m > 0 && d === 0) parts.push(`${m}m`);
    planLabel = `Custom (${parts.join(' ') || durationMinutes + 'm'})`;
  }

  const customKeyInput = String(customKey || '').trim().toUpperCase();
  const n = customKeyInput ? 1 : Math.min(Math.max(parseInt(count) || 1, 1), 200);
  const keys = [];
  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    for (let i = 0; i < n; i++) {
      let k;
      if (customKeyInput) {
        k = customKeyInput.replace(/[^A-Z0-9_-]/g, '').slice(0, 48);
        if (k.length < 2) {
          await client.query('ROLLBACK');
          return res.json({ ok: false, error: 'Custom key must be at least 2 characters long.' });
        }
        const { rows } = await client.query('SELECT id FROM keys WHERE UPPER(key_string)=UPPER($1)', [k]);
        if (rows.length) {
          await client.query('ROLLBACK');
          return res.json({ ok: false, error: `Key '${k}' already exists. Choose a different custom key string.` });
        }
      } else {
        let attempts = 0;
        do {
          k = generateKey();
          const { rows } = await client.query('SELECT id FROM keys WHERE key_string=$1', [k]);
          if (!rows.length) break;
          attempts++;
        } while (attempts < 20);
      }

      const { rows: ins } = await client.query(
        'INSERT INTO keys (key_string, plan, duration_minutes, max_devices, note) VALUES ($1,$2,$3,$4,$5) RETURNING id',
        [k, plan, durationMinutes, maxDevices, note]
      );
      await client.query(
        'INSERT INTO key_logs (key_id, key_string, action, note) VALUES ($1,$2,$3,$4)',
        [ins[0].id, k, 'generated', `Plan:${plan} Duration:${durationMinutes}min MaxDevices:${maxDevices}${customKeyInput ? ' (Custom Key)' : ''}`]
      );
      keys.push(k);
    }
    await client.query('COMMIT');
    res.json({ ok: true, keys, plan, planLabel });
  } catch (e) {
    await client.query('ROLLBACK');
    console.error('[generate]', e.message);
    res.json({ ok: false, error: 'Generation failed: ' + e.message });
  } finally {
    client.release();
  }
});

/** POST /api/keys/unbind - Unbind one or all devices from a key */
app.post('/api/keys/unbind', adminAuth, async (req, res) => {
  const { keyId, deviceId, adminName = 'Admin' } = req.body;
  if (!keyId) return res.json({ ok: false, error: 'Missing keyId' });

  try {
    const { rows } = await pool.query('SELECT * FROM keys WHERE id=$1', [keyId]);
    const rec = rows[0];
    if (!rec) return res.json({ ok: false, error: 'Key not found' });

    if (deviceId) {
      // Unbind specific device
      await pool.query('DELETE FROM key_devices WHERE key_id=$1 AND device_id=$2', [keyId, String(deviceId).trim()]);
      await pool.query('DELETE FROM key_sessions WHERE key_id=$1 AND device_id=$2', [keyId, String(deviceId).trim()]);
    } else {
      // Unbind all devices
      await pool.query('DELETE FROM key_devices WHERE key_id=$1', [keyId]);
      await pool.query('DELETE FROM key_sessions WHERE key_id=$1', [keyId]);
    }

    // Recalculate remaining device count
    const { rows: cnt } = await pool.query('SELECT COUNT(*) AS c FROM key_devices WHERE key_id=$1', [keyId]);
    const newCount = parseInt(cnt[0]?.c || 0);
    await pool.query('UPDATE keys SET device_count=$1 WHERE id=$2', [newCount, keyId]);

    await logAction(keyId, rec.key_string, 'unbound', adminName, deviceId ? `Device unbound: ${deviceId}` : 'All devices unbound');

    return res.json({ ok: true, deviceCount: newCount, maxDevices: rec.max_devices });
  } catch (e) {
    console.error('[unbind]', e.message);
    return res.json({ ok: false, error: 'DB error: ' + e.message });
  }
});

/** GET /api/keys */
app.get('/api/keys', adminAuth, async (req, res) => {
  try {
    await autoExpire();
    const { rows } = await pool.query(`
      SELECT k.*,
             STRING_AGG(DISTINCT kd.user_name || '|' || kd.device_id, ';;') AS device_list,
             COALESCE(SUM(ks.total_seconds), 0)::INTEGER AS total_active_seconds,
             COALESCE(SUM(ks.chat_count), 0)::INTEGER AS total_chat_count,
             MAX(ks.last_seen) AS last_seen,
             BOOL_OR(ks.is_online AND ks.last_seen > NOW() - INTERVAL '90 seconds') AS is_online
      FROM keys k
      LEFT JOIN key_devices kd ON k.id = kd.key_id
      LEFT JOIN key_sessions ks ON k.id = ks.key_id
      GROUP BY k.id
      ORDER BY k.created_at DESC
    `);
    res.json({ ok: true, keys: rows });
  } catch (e) {
    console.error('[keys list]', e.message);
    res.json({ ok: false, error: 'DB error' });
  }
});

/** GET /api/keys/stats */
app.get('/api/keys/stats', adminAuth, async (req, res) => {
  try {
    await autoExpire();
    const { rows } = await pool.query('SELECT status, COUNT(*) AS count FROM keys GROUP BY status');
    const stats = { total: 0, active: 0, paused: 0, expired: 0, revoked: 0, inactive: 0 };
    rows.forEach(r => { stats[r.status] = parseInt(r.count); stats.total += parseInt(r.count); });
    res.json({ ok: true, stats });
  } catch (e) {
    res.json({ ok: false, error: 'DB error' });
  }
});

/** POST /api/keys/status */
app.post('/api/keys/status', adminAuth, async (req, res) => {
  const { keyId, action, adminName = 'Admin', note = '', extendDays = 0, deltaMinutes, setExpiry } = req.body;

  try {
    const { rows } = await pool.query('SELECT * FROM keys WHERE id=$1', [keyId]);
    const rec = rows[0];
    if (!rec) return res.json({ ok: false, error: 'Key not found' });

    const now = new Date();

    if (action === 'pause') {
      if (rec.status !== 'active') return res.json({ ok: false, error: 'Key is not active' });
      const remaining = Math.max(0, Math.floor((new Date(rec.expires_at) - now) / 1000));
      await pool.query(
        "UPDATE keys SET status='paused', paused_at=$1, paused_remaining_seconds=$2, admin_action_by=$3 WHERE id=$4",
        [now, remaining, adminName, keyId]
      );
      await logAction(keyId, rec.key_string, 'paused', adminName, note || `Paused by ${adminName}`);
      return res.json({ ok: true });
    }

    if (action === 'resume') {
      if (rec.status !== 'paused') return res.json({ ok: false, error: 'Key is not paused' });
      const newExpiry = new Date(now.getTime() + (rec.paused_remaining_seconds || 0) * 1000);
      await pool.query(
        "UPDATE keys SET status='active', expires_at=$1, paused_at=NULL, paused_remaining_seconds=NULL, admin_action_by=NULL WHERE id=$2",
        [newExpiry, keyId]
      );
      await logAction(keyId, rec.key_string, 'resumed', adminName, note || `Resumed by ${adminName}`);
      return res.json({ ok: true });
    }

    if (action === 'revoke') {
      await pool.query("UPDATE keys SET status='revoked', admin_action_by=$1 WHERE id=$2", [adminName, keyId]);
      await logAction(keyId, rec.key_string, 'revoked', adminName, note || `Revoked by ${adminName}`);
      return res.json({ ok: true });
    }

    // Time Adjustment (Add, Decrease, or Set Expiry)
    if (action === 'adjust_time' || action === 'extend' || action === 'decrease') {
      let dMin = 0;
      if (deltaMinutes !== undefined) {
        dMin = parseInt(deltaMinutes) || 0;
      } else if (extendDays !== undefined) {
        dMin = Math.round(parseFloat(extendDays || 0) * 1440);
        if (action === 'decrease') dMin = -Math.abs(dMin);
      }

      if (setExpiry) {
        const targetDate = new Date(setExpiry);
        if (isNaN(targetDate.getTime())) return res.json({ ok: false, error: 'Invalid expiry date format' });
        
        if (rec.status === 'paused') {
          const newRemaining = Math.max(0, Math.floor((targetDate.getTime() - now.getTime()) / 1000));
          await pool.query('UPDATE keys SET paused_remaining_seconds=$1 WHERE id=$2', [newRemaining, keyId]);
        } else {
          const st = targetDate <= now ? 'expired' : (rec.status === 'inactive' ? 'active' : rec.status);
          await pool.query(
            "UPDATE keys SET expires_at=$1, status=$2 WHERE id=$3",
            [targetDate, st, keyId]
          );
        }
        await logAction(keyId, rec.key_string, 'adjusted_time', adminName, `Set expiry to ${targetDate.toISOString()}`);
        return res.json({ ok: true });
      }

      if (dMin === 0) return res.json({ ok: false, error: 'No time change specified' });
      const deltaMs = dMin * 60 * 1000;

      if (rec.status === 'paused') {
        const currentSecs = rec.paused_remaining_seconds || 0;
        const newRemaining = Math.max(0, currentSecs + Math.floor(dMin * 60));
        await pool.query('UPDATE keys SET paused_remaining_seconds=$1 WHERE id=$2', [newRemaining, keyId]);
      } else {
        const base = rec.expires_at && new Date(rec.expires_at) > now ? new Date(rec.expires_at) : now;
        const newExpiry = new Date(base.getTime() + deltaMs);
        const newStatus = newExpiry <= now ? 'expired' : (rec.status === 'inactive' ? 'active' : rec.status);
        await pool.query(
          "UPDATE keys SET expires_at=$1, status=$2 WHERE id=$3",
          [newExpiry, newStatus, keyId]
        );
      }

      const sign = dMin > 0 ? '+' : '';
      await logAction(keyId, rec.key_string, 'adjusted_time', adminName, `${sign}${dMin}m (${(dMin/1440).toFixed(2)}d)`);
      return res.json({ ok: true });
    }

    if (action === 'delete') {
      await pool.query('DELETE FROM key_devices WHERE key_id=$1', [keyId]);
      await pool.query('DELETE FROM key_logs WHERE key_id=$1', [keyId]);
      await pool.query('DELETE FROM key_sessions WHERE key_id=$1', [keyId]);
      await pool.query('DELETE FROM keys WHERE id=$1', [keyId]);
      return res.json({ ok: true });
    }

    return res.json({ ok: false, error: 'Unknown action' });

  } catch (e) {
    console.error('[status]', e.message);
    res.json({ ok: false, error: 'Server error' });
  }
});

/** GET /api/keys/:id/logs */
app.get('/api/keys/:id/logs', adminAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT * FROM key_logs WHERE key_id=$1 ORDER BY timestamp DESC LIMIT 100',
      [req.params.id]
    );
    res.json({ ok: true, logs: rows });
  } catch (e) {
    res.json({ ok: false, error: 'DB error' });
  }
});

/** GET /api/plans */
app.get('/api/plans', (_req, res) => res.json({ ok: true, plans: PLANS }));

module.exports = app;

if (require.main === module) {
  (async () => {
    try {
      await initDb();
      dbInitialized = true;
      app.listen(PORT, () => {
        console.log(`\n✅  mnthnnnn Key Server  →  http://localhost:${PORT}`);
        console.log(`🔑  Admin panel         →  http://localhost:${PORT}/admin.html\n`);
      });
    } catch (e) {
      console.error('❌ Failed to start:', e.message);
      process.exit(1);
    }
  })();
}
