const path = require('path');
const crypto = require('crypto');
const express = require('express');
const QRCode = require('qrcode');
const { db, initDb } = require('./db');

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';

const GUARD_PIN = '1234';
const ADMIN_PIN = '9999';

initDb();

app.use(express.json({ limit: '5mb' }));

function requireLocalhost(req, res, next) {
  const host = String(req.hostname || '').toLowerCase();
  const isLocalHost = host === 'localhost' || host === '127.0.0.1';
  const hasTunnelHeaders =
    req.headers['cf-connecting-ip'] !== undefined ||
    req.headers['x-forwarded-for'] !== undefined;

  if (!isLocalHost || hasTunnelHeaders) {
    if (req.path.startsWith('/api/')) {
      return res.status(403).json({
        error: '403 Forbidden — Admin Console is restricted to the local host server.'
      });
    }
    return res
      .status(403)
      .type('text/plain; charset=utf-8')
      .send('403 Forbidden — Admin Console is restricted to the local host server.');
  }

  return next();
}

app.get('/admin.html', requireLocalhost, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

app.use(express.static(path.join(__dirname, 'public')));

function resolveRoleFromPin(pin) {
  const value = String(pin || '').trim();
  if (value === ADMIN_PIN) return 'admin';
  if (value === GUARD_PIN) return 'guard';
  return null;
}

function requireRole(allowedRoles) {
  return (req, res, next) => {
    const pin = req.get('x-pin');
    const role = resolveRoleFromPin(pin);
    if (!role) {
      return res.status(401).json({ error: 'Authentication required. Invalid or missing PIN.' });
    }
    if (!allowedRoles.includes(role)) {
      return res.status(403).json({ error: 'Insufficient permissions for this action.' });
    }
    req.authRole = role;
    return next();
  };
}

// PIN Authentication
app.post('/api/auth', (req, res) => {
  const { pin, role: requiredRole } = req.body || {};
  const role = resolveRoleFromPin(pin);

  if (!role) {
    return res.status(401).json({ error: 'Invalid PIN.' });
  }

  if (requiredRole === 'admin' && role !== 'admin') {
    return res.status(403).json({ error: 'Admin PIN required.' });
  }

  return res.json({
    ok: true,
    role,
    pin: String(pin).trim()
  });
});

// Clean page routes
app.get('/', (req, res) => {
  res.redirect('/kiosk');
});

app.get('/kiosk', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'kiosk.html'));
});

app.get('/visit', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'visit.html'));
});

app.get('/scanner', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'scanner.html'));
});

app.get('/admin', requireLocalhost, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

// Generate QR code PNG using QRCode.toDataURL()
app.get('/api/qr', async (req, res) => {
  const text = String(req.query.text || '').trim();
  if (!text) {
    return res.status(400).json({ error: 'Missing required "text" query parameter.' });
  }

  try {
    const dataUrl = await QRCode.toDataURL(text, {
      width: 260,
      margin: 1,
      color: {
        dark: '#0F172A',
        light: '#FFFFFF'
      }
    });
    const base64 = dataUrl.split(',')[1];
    const buffer = Buffer.from(base64, 'base64');
    res.setHeader('Content-Type', 'image/png');
    return res.send(buffer);
  } catch (err) {
    return res.status(500).json({ error: 'Failed to generate QR code.' });
  }
});

function generateVisitorId() {
  let id;
  let exists;
  do {
    const code = crypto.randomBytes(2).toString('hex').toUpperCase();
    id = `VIS-${code}`;
    exists = db.prepare('SELECT 1 FROM visitors WHERE id = ?').get(id);
  } while (exists);
  return id;
}

function parseScanTarget(rawInput) {
  const trimmed = String(rawInput || '').trim();
  if (!trimmed) return null;

  const upper = trimmed.toUpperCase();
  if (upper.startsWith('VISITOR:')) {
    return { type: 'visitor', id: trimmed.slice(8).trim().toUpperCase() };
  }
  if (upper.startsWith('ASSET:')) {
    return { type: 'asset', id: trimmed.slice(6).trim().toUpperCase() };
  }
  if (upper.startsWith('VIS-')) {
    return { type: 'visitor', id: upper };
  }
  if (upper.startsWith('AST-')) {
    return { type: 'asset', id: upper };
  }

  // Fallback lookup by ID across tables
  const visitor = db.prepare('SELECT id FROM visitors WHERE UPPER(id) = ?').get(upper);
  if (visitor) return { type: 'visitor', id: visitor.id };

  const asset = db.prepare('SELECT id FROM assets WHERE UPPER(id) = ?').get(upper);
  if (asset) return { type: 'asset', id: asset.id };

  return { type: 'unknown', id: upper };
}

function isAssetOverdue(asset, nowMs = Date.now()) {
  if (!asset || asset.status === 'Available' || !asset.due_time) return false;
  const dueMs = Date.parse(asset.due_time);
  return Number.isFinite(dueMs) && dueMs < nowMs;
}

function normalizePhone(phone) {
  return String(phone || '').replace(/[\s\-().+]/g, '').toLowerCase();
}

function findWatchlistMatch(phone) {
  const trimmed = String(phone || '').trim();
  const norm = normalizePhone(trimmed);
  if (!norm) return null;

  const entries = db.prepare('SELECT * FROM watchlist ORDER BY id DESC').all();
  return entries.find((entry) => {
    const entryNorm = normalizePhone(entry.phone);
    return entry.phone.trim().toLowerCase() === trimmed.toLowerCase() || (entryNorm && entryNorm === norm);
  }) || null;
}

// Create new visitor pass (Pending, or Watchlist Blocked if matched)
app.post('/api/visitors', (req, res) => {
  const { name, phone, host, purpose, photo_data } = req.body || {};

  if (!name || !phone || !host || !purpose) {
    return res.status(400).json({ error: 'All fields (name, phone, host, purpose) are required.' });
  }

  let cleanPhoto = null;
  if (typeof photo_data === 'string' && photo_data.startsWith('data:image/')) {
    cleanPhoto = photo_data;
  }

  const id = generateVisitorId();
  const cleanName = name.trim();
  const cleanPhone = phone.trim();
  const cleanHost = host.trim();
  const cleanPurpose = purpose.trim();
  const watchlistMatch = findWatchlistMatch(cleanPhone);

  if (watchlistMatch) {
    const now = new Date().toISOString();
    const tx = db.transaction(() => {
      db.prepare(`
        INSERT INTO visitors (id, name, phone, host, purpose, status, check_in_time, check_out_time, photo_data)
        VALUES (?, ?, ?, ?, ?, 'Watchlist Blocked', NULL, NULL, ?)
      `).run(id, cleanName, cleanPhone, cleanHost, cleanPurpose, cleanPhoto);

      db.prepare(`
        INSERT INTO audit_logs (timestamp, entity_type, entity_id, action, compliance_json)
        VALUES (?, 'visitor', ?, 'WATCHLIST_ALERT', ?)
      `).run(
        now,
        id,
        JSON.stringify({
          name: cleanName,
          phone: cleanPhone,
          host: cleanHost,
          watchlist_id: watchlistMatch.id,
          watchlist_name: watchlistMatch.name,
          reason: watchlistMatch.reason
        })
      );
    });
    tx();

    const visitor = db.prepare('SELECT * FROM visitors WHERE id = ?').get(id);
    return res.status(201).json({
      ...visitor,
      watchlist_match: true,
      security_notice: 'Security Notice: Registration flagged on facility watchlist. Security verification required at reception.'
    });
  }

  db.prepare(`
    INSERT INTO visitors (id, name, phone, host, purpose, status, check_in_time, check_out_time, photo_data)
    VALUES (?, ?, ?, ?, ?, 'Pending', NULL, NULL, ?)
  `).run(id, cleanName, cleanPhone, cleanHost, cleanPurpose, cleanPhoto);

  const visitor = db.prepare('SELECT * FROM visitors WHERE id = ?').get(id);
  return res.status(201).json(visitor);
});

function getVisitorEquipmentState(visitor) {
  const nowMs = Date.now();
  const activeRaw = db.prepare(`
    SELECT * FROM assets
    WHERE status != 'Available'
      AND (
        UPPER(COALESCE(visitor_id, '')) = UPPER(?)
        OR (visitor_id IS NULL AND LOWER(TRIM(COALESCE(current_holder, ''))) = LOWER(TRIM(?)))
      )
    ORDER BY COALESCE(checked_out_at, due_time, '') DESC, id ASC
  `).all(visitor.id, visitor.name);

  const equipment_active = activeRaw.map((a) => ({
    ...a,
    overdue: isAssetOverdue(a, nowMs)
  }));

  const equipment_history = db.prepare(`
    SELECT * FROM equipment_usage
    WHERE UPPER(visitor_id) = UPPER(?)
    ORDER BY id DESC
    LIMIT 50
  `).all(visitor.id);

  return { equipment_active, equipment_history };
}

// Lookup single visitor
app.get('/api/visitors/:id', (req, res) => {
  const visitor = db.prepare('SELECT * FROM visitors WHERE UPPER(id) = ?').get(req.params.id.toUpperCase());
  if (!visitor) {
    return res.status(404).json({ error: 'Visitor not found.' });
  }
  const { equipment_active, equipment_history } = getVisitorEquipmentState(visitor);
  return res.json({
    ...visitor,
    equipment_active,
    equipment_history
  });
});

// Visitor-facing lab equipment lookup (assets only)
app.post('/api/equipment/scan', (req, res) => {
  const { code, visitor_id } = req.body || {};
  const target = parseScanTarget(code);
  if (!target || !target.id) {
    return res.status(400).json({ error: 'Invalid or empty equipment scan code.' });
  }

  if (target.type === 'visitor') {
    return res.status(400).json({
      error: 'That is a Visitor Pass QR code. Please scan a Lab Equipment QR code (e.g., AST-101).'
    });
  }

  if (target.type !== 'asset') {
    return res.status(404).json({ error: `Unrecognized equipment QR or ID: ${target.id}` });
  }

  const asset = db.prepare('SELECT * FROM assets WHERE UPPER(id) = ?').get(target.id);
  if (!asset) {
    return res.status(404).json({ error: `Lab equipment ${target.id} not found.` });
  }

  let usedByThisVisitor = false;
  if (visitor_id && asset.status !== 'Available') {
    const cleanVisitorId = String(visitor_id).trim().toUpperCase();
    if (asset.visitor_id && asset.visitor_id.toUpperCase() === cleanVisitorId) {
      usedByThisVisitor = true;
    } else if (!asset.visitor_id) {
      const visitor = db.prepare('SELECT name FROM visitors WHERE UPPER(id) = ?').get(cleanVisitorId);
      if (visitor && asset.current_holder && asset.current_holder.trim().toLowerCase() === visitor.name.trim().toLowerCase()) {
        usedByThisVisitor = true;
      }
    }
  }

  return res.json({
    type: 'asset',
    action: 'LOOKUP',
    asset: {
      ...asset,
      overdue: isAssetOverdue(asset),
      used_by_this_visitor: usedByThisVisitor
    }
  });
});

// Revoke visitor pass (Admin + localhost only)
app.post('/api/visitors/:id/revoke', requireLocalhost, requireRole(['admin']), (req, res) => {
  const visitorId = req.params.id.toUpperCase();
  const visitor = db.prepare('SELECT * FROM visitors WHERE UPPER(id) = ?').get(visitorId);

  if (!visitor) {
    return res.status(404).json({ error: `Visitor ${visitorId} not found.` });
  }
  if (visitor.status === 'Revoked') {
    return res.status(409).json({ error: `Visitor ${visitor.id} is already Revoked.` });
  }

  const now = new Date().toISOString();
  const previousStatus = visitor.status;

  const tx = db.transaction(() => {
    db.prepare(`
      UPDATE visitors
      SET status = 'Revoked'
      WHERE id = ?
    `).run(visitor.id);

    db.prepare(`
      INSERT INTO audit_logs (timestamp, entity_type, entity_id, action, compliance_json)
      VALUES (?, 'visitor', ?, 'REVOKE', ?)
    `).run(now, visitor.id, JSON.stringify({ previous_status: previousStatus }));
  });
  tx();

  const updated = db.prepare('SELECT * FROM visitors WHERE id = ?').get(visitor.id);
  return res.json({
    message: `Visitor pass ${updated.id} (${updated.name}) has been revoked.`,
    visitor: updated
  });
});

// Universal scan lookup & visitor toggle
app.post('/api/scan', requireRole(['guard', 'admin']), (req, res) => {
  const target = parseScanTarget(req.body?.code);
  if (!target || !target.id) {
    return res.status(400).json({ error: 'Invalid or empty scan code.' });
  }

  if (target.type === 'visitor') {
    const visitor = db.prepare('SELECT * FROM visitors WHERE UPPER(id) = ?').get(target.id);
    if (!visitor) {
      return res.status(404).json({ error: `Visitor ${target.id} not found.` });
    }

    if (visitor.status === 'Watchlist Blocked') {
      return res.status(403).json({
        type: 'visitor',
        action: 'WATCHLIST_BLOCKED',
        error: 'SECURITY ALERT — WATCHLIST MATCH',
        message: 'SECURITY ALERT — WATCHLIST MATCH',
        visitor
      });
    }

    if (visitor.status === 'Revoked') {
      return res.status(403).json({
        type: 'visitor',
        action: 'REVOKED',
        error: 'ACCESS DENIED — PASS REVOKED',
        message: 'ACCESS DENIED — PASS REVOKED',
        visitor
      });
    }

    const now = new Date().toISOString();

    if (visitor.status === 'Pending') {
      const tx = db.transaction(() => {
        db.prepare(`
          UPDATE visitors
          SET status = 'Checked In', check_in_time = ?
          WHERE id = ?
        `).run(now, visitor.id);

        db.prepare(`
          INSERT INTO audit_logs (timestamp, entity_type, entity_id, action, compliance_json)
          VALUES (?, 'visitor', ?, 'CHECK_IN', NULL)
        `).run(now, visitor.id);
      });
      tx();

      const updated = db.prepare('SELECT * FROM visitors WHERE id = ?').get(visitor.id);
      return res.json({
        type: 'visitor',
        action: 'CHECK_IN',
        message: `${updated.name} (${updated.id}) checked in.`,
        visitor: updated
      });
    }

    if (visitor.status === 'Checked In') {
      const tx = db.transaction(() => {
        db.prepare(`
          UPDATE visitors
          SET status = 'Checked Out', check_out_time = ?
          WHERE id = ?
        `).run(now, visitor.id);

        db.prepare(`
          INSERT INTO audit_logs (timestamp, entity_type, entity_id, action, compliance_json)
          VALUES (?, 'visitor', ?, 'CHECK_OUT', NULL)
        `).run(now, visitor.id);
      });
      tx();

      const updated = db.prepare('SELECT * FROM visitors WHERE id = ?').get(visitor.id);
      return res.json({
        type: 'visitor',
        action: 'CHECK_OUT',
        message: `${updated.name} (${updated.id}) checked out.`,
        visitor: updated
      });
    }

    return res.json({
      type: 'visitor',
      action: 'ALREADY_CHECKED_OUT',
      message: `${visitor.name} (${visitor.id}) is already checked out.`,
      visitor
    });
  }

  if (target.type === 'asset') {
    const asset = db.prepare('SELECT * FROM assets WHERE UPPER(id) = ?').get(target.id);
    if (!asset) {
      return res.status(404).json({ error: `Asset ${target.id} not found.` });
    }
    return res.json({
      type: 'asset',
      action: 'LOOKUP',
      asset: {
        ...asset,
        overdue: isAssetOverdue(asset)
      }
    });
  }

  return res.status(404).json({ error: `Unrecognized QR or ID: ${target.id}` });
});

// Asset checkout
app.post('/api/assets/:id/checkout', (req, res) => {
  const assetId = req.params.id.toUpperCase();
  const asset = db.prepare('SELECT * FROM assets WHERE UPPER(id) = ?').get(assetId);

  if (!asset) {
    return res.status(404).json({ error: `Asset ${assetId} not found.` });
  }
  if (asset.calibration_status === 'Expired') {
    return res.status(403).json({
      error: 'COMPLIANCE LOCKOUT: Calibration Expired — Maintenance Required'
    });
  }
  if (asset.status !== 'Available') {
    return res.status(409).json({ error: `Asset ${asset.id} is currently ${asset.status}.` });
  }

  const { holder, destination, due_hours, compliance, condition_photo, visitor_id } = req.body || {};

  let resolvedVisitor = null;
  if (visitor_id) {
    const cleanVisitorId = String(visitor_id).trim().toUpperCase();
    resolvedVisitor = db.prepare('SELECT * FROM visitors WHERE UPPER(id) = ?').get(cleanVisitorId);
    if (!resolvedVisitor) {
      return res.status(404).json({ error: `Visitor ${cleanVisitorId} not found.` });
    }
    if (
      resolvedVisitor.status === 'Revoked' ||
      resolvedVisitor.status === 'Watchlist Blocked' ||
      resolvedVisitor.status === 'Checked Out'
    ) {
      return res.status(403).json({
        error: `Visitor pass status (${resolvedVisitor.status}) cannot check out lab equipment.`
      });
    }
  }

  const holderName = String(holder || (resolvedVisitor ? resolvedVisitor.name : '')).trim();
  const destName = String(destination || '').trim();
  if (!holderName || !destName) {
    return res.status(400).json({ error: 'Holder name and destination are required.' });
  }

  let cleanConditionPhoto = null;
  if (typeof condition_photo === 'string' && condition_photo.startsWith('data:image/')) {
    cleanConditionPhoto = condition_photo;
  }

  if (asset.requires_compliance === 1) {
    if (
      !compliance ||
      compliance.ppe_verified !== true ||
      compliance.equipment_inspected !== true ||
      compliance.supervisor_authorized !== true
    ) {
      return res.status(400).json({
        error: 'All 3 Lab Compliance Checklist items must be verified before checkout.'
      });
    }
    if (typeof compliance.signature !== 'string' || !compliance.signature.startsWith('data:image/') || compliance.signature.length < 50) {
      return res.status(400).json({
        error: 'A signed compliance signature is required before checkout.'
      });
    }
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const hours = Number(due_hours) > 0 ? Number(due_hours) : 8;
  const dueIso = new Date(now.getTime() + hours * 60 * 60 * 1000).toISOString();
  const resolvedVisitorId = resolvedVisitor ? resolvedVisitor.id : null;

  const auditPayload = {
    holder: holderName,
    destination: destName,
    due_time: dueIso,
    ...(resolvedVisitorId ? { visitor_id: resolvedVisitorId } : {}),
    ...(asset.requires_compliance === 1
      ? {
          ppe_verified: true,
          equipment_inspected: true,
          supervisor_authorized: true,
          signature: compliance.signature
        }
      : {})
  };

  const tx = db.transaction(() => {
    db.prepare(`
      UPDATE assets
      SET status = 'Checked Out', current_holder = ?, visitor_id = ?, destination = ?, due_time = ?, checked_out_at = ?
      WHERE id = ?
    `).run(holderName, resolvedVisitorId, destName, dueIso, nowIso, asset.id);

    if (resolvedVisitorId) {
      db.prepare(`
        INSERT INTO equipment_usage (visitor_id, asset_id, asset_name, destination, check_out_time, check_in_time, status)
        VALUES (?, ?, ?, ?, ?, NULL, 'Checked Out')
      `).run(resolvedVisitorId, asset.id, asset.name, destName, nowIso);
    }

    db.prepare(`
      INSERT INTO audit_logs (timestamp, entity_type, entity_id, action, compliance_json, condition_photo)
      VALUES (?, 'asset', ?, 'CHECK_OUT', ?, ?)
    `).run(nowIso, asset.id, JSON.stringify(auditPayload), cleanConditionPhoto);
  });
  tx();

  const updated = db.prepare('SELECT * FROM assets WHERE id = ?').get(asset.id);
  return res.json({
    message: `${updated.name} (${updated.id}) checked out to ${updated.current_holder}.`,
    asset: {
      ...updated,
      overdue: false,
      used_by_this_visitor: Boolean(resolvedVisitorId)
    }
  });
});

// Asset return
app.post('/api/assets/:id/return', (req, res) => {
  const assetId = req.params.id.toUpperCase();
  const asset = db.prepare('SELECT * FROM assets WHERE UPPER(id) = ?').get(assetId);

  if (!asset) {
    return res.status(404).json({ error: `Asset ${assetId} not found.` });
  }
  if (asset.status === 'Available') {
    return res.status(409).json({ error: `Asset ${asset.id} is already Available.` });
  }

  const requestedVisitorId = req.body?.visitor_id ? String(req.body.visitor_id).trim().toUpperCase() : null;
  if (requestedVisitorId) {
    if (asset.visitor_id && asset.visitor_id.toUpperCase() !== requestedVisitorId) {
      return res.status(403).json({ error: 'This equipment is currently checked out by another visitor.' });
    }
    if (!asset.visitor_id) {
      const visitor = db.prepare('SELECT name FROM visitors WHERE UPPER(id) = ?').get(requestedVisitorId);
      if (
        !visitor ||
        !asset.current_holder ||
        asset.current_holder.trim().toLowerCase() !== visitor.name.trim().toLowerCase()
      ) {
        return res.status(403).json({ error: 'This equipment is currently checked out by another holder.' });
      }
    }
  }

  const nowIso = new Date().toISOString();
  const previousHolder = asset.current_holder;
  const previousDestination = asset.destination;
  const previousVisitorId = asset.visitor_id;

  const tx = db.transaction(() => {
    db.prepare(`
      UPDATE assets
      SET status = 'Available', current_holder = NULL, visitor_id = NULL, destination = NULL, due_time = NULL, checked_out_at = NULL
      WHERE id = ?
    `).run(asset.id);

    db.prepare(`
      UPDATE equipment_usage
      SET check_in_time = ?, status = 'Checked In'
      WHERE UPPER(asset_id) = ? AND check_in_time IS NULL
    `).run(nowIso, asset.id);

    db.prepare(`
      INSERT INTO audit_logs (timestamp, entity_type, entity_id, action, compliance_json)
      VALUES (?, 'asset', ?, 'RETURN', ?)
    `).run(
      nowIso,
      asset.id,
      JSON.stringify({
        returned_from_holder: previousHolder,
        returned_from_destination: previousDestination,
        ...(previousVisitorId ? { visitor_id: previousVisitorId } : {})
      })
    );
  });
  tx();

  const updated = db.prepare('SELECT * FROM assets WHERE id = ?').get(asset.id);
  return res.json({
    message: `${updated.name} (${updated.id}) checked in and marked Available.`,
    asset: {
      ...updated,
      overdue: false,
      used_by_this_visitor: false
    }
  });
});

// Create new lab asset (Admin + localhost only)
app.post('/api/assets', requireLocalhost, requireRole(['admin']), (req, res) => {
  const { id, name, category, calibration_status, requires_compliance } = req.body || {};
  const assetId = String(id || '').trim().toUpperCase();
  const assetName = String(name || '').trim();
  const assetCategory = String(category || '').trim();
  const calStatus = calibration_status === 'Expired' ? 'Expired' : 'Valid';
  const reqCompliance = requires_compliance ? 1 : 0;

  if (!assetId || !assetName || !assetCategory) {
    return res.status(400).json({ error: 'Asset ID, name, and category are required.' });
  }

  const existing = db.prepare('SELECT id FROM assets WHERE UPPER(id) = ?').get(assetId);
  if (existing) {
    return res.status(409).json({ error: `Asset ${assetId} already exists.` });
  }

  const now = new Date().toISOString();
  const tx = db.transaction(() => {
    db.prepare(`
      INSERT INTO assets (id, name, category, requires_compliance, calibration_status, status, current_holder, destination, due_time)
      VALUES (?, ?, ?, ?, ?, 'Available', NULL, NULL, NULL)
    `).run(assetId, assetName, assetCategory, reqCompliance, calStatus);

    db.prepare(`
      INSERT INTO audit_logs (timestamp, entity_type, entity_id, action, compliance_json)
      VALUES (?, 'asset', ?, 'ASSET_CREATED', ?)
    `).run(
      now,
      assetId,
      JSON.stringify({
        name: assetName,
        category: assetCategory,
        calibration_status: calStatus,
        requires_compliance: reqCompliance === 1
      })
    );
  });
  tx();

  const created = db.prepare('SELECT * FROM assets WHERE id = ?').get(assetId);
  return res.status(201).json({
    message: `Asset ${created.name} (${created.id}) added.`,
    asset: {
      ...created,
      overdue: false
    }
  });
});

// Watchlist management (Admin + localhost only)
app.get('/api/watchlist', requireLocalhost, requireRole(['admin']), (req, res) => {
  const entries = db.prepare('SELECT * FROM watchlist ORDER BY id DESC').all();
  return res.json(entries);
});

app.post('/api/watchlist', requireLocalhost, requireRole(['admin']), (req, res) => {
  const { name, phone, reason } = req.body || {};
  const cleanName = String(name || '').trim();
  const cleanPhone = String(phone || '').trim();
  const cleanReason = String(reason || 'Security Watchlist').trim();

  if (!cleanName || !cleanPhone) {
    return res.status(400).json({ error: 'Name and phone number are required.' });
  }

  const now = new Date().toISOString();
  const result = db.prepare(`
    INSERT INTO watchlist (name, phone, reason, created_at)
    VALUES (?, ?, ?, ?)
  `).run(cleanName, cleanPhone, cleanReason, now);

  const created = db.prepare('SELECT * FROM watchlist WHERE id = ?').get(result.lastInsertRowid);
  return res.status(201).json(created);
});

app.delete('/api/watchlist/:id', requireLocalhost, requireRole(['admin']), (req, res) => {
  const entryId = Number(req.params.id);
  if (!Number.isInteger(entryId) || entryId <= 0) {
    return res.status(400).json({ error: 'Invalid watchlist entry ID.' });
  }

  const info = db.prepare('DELETE FROM watchlist WHERE id = ?').run(entryId);
  if (info.changes === 0) {
    return res.status(404).json({ error: 'Watchlist entry not found.' });
  }
  return res.json({ ok: true, id: entryId });
});

// Live dashboard state (Admin + localhost only)
app.get('/api/dashboard', requireLocalhost, requireRole(['admin']), (req, res) => {
  const nowMs = Date.now();
  const visitors = db.prepare(`
    SELECT * FROM visitors
    ORDER BY
      CASE status WHEN 'Checked In' THEN 1 WHEN 'Pending' THEN 2 ELSE 3 END,
      COALESCE(check_in_time, '') DESC,
      id DESC
  `).all();

  const latestCheckoutPhotoStmt = db.prepare(`
    SELECT condition_photo
    FROM audit_logs
    WHERE entity_type = 'asset' AND entity_id = ? AND action = 'CHECK_OUT'
    ORDER BY id DESC
    LIMIT 1
  `);

  const rawAssets = db.prepare('SELECT * FROM assets ORDER BY id ASC').all();
  const assets = rawAssets.map((a) => {
    let conditionPhoto = null;
    if (a.status !== 'Available') {
      const latestLog = latestCheckoutPhotoStmt.get(a.id);
      if (latestLog && latestLog.condition_photo) {
        conditionPhoto = latestLog.condition_photo;
      }
    }
    return {
      ...a,
      overdue: isAssetOverdue(a, nowMs),
      condition_photo: conditionPhoto
    };
  });

  const auditLogs = db.prepare(`
    SELECT * FROM audit_logs
    ORDER BY id DESC
    LIMIT 50
  `).all();

  const watchlist = db.prepare('SELECT * FROM watchlist ORDER BY id DESC').all();

  const activeVisitors = visitors.filter((v) => v.status === 'Checked In').length;
  const checkedOutAssets = assets.filter((a) => a.status !== 'Available').length;
  const overdueItems = assets.filter((a) => a.overdue).length;
  const watchlistAlerts = visitors.filter((v) => v.status === 'Watchlist Blocked').length;

  return res.json({
    kpis: {
      activeVisitors,
      checkedOutAssets,
      overdueItems,
      watchlistCount: watchlist.length,
      watchlistAlerts
    },
    visitors,
    assets,
    auditLogs,
    watchlist,
    serverTime: new Date(nowMs).toISOString()
  });
});

// CSV export of audit logs + active status
function csvCell(value) {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

app.get('/api/export.csv', requireLocalhost, (req, res) => {
  const nowMs = Date.now();
  const visitors = db.prepare('SELECT * FROM visitors ORDER BY id ASC').all();
  const assets = db.prepare('SELECT * FROM assets ORDER BY id ASC').all();
  const auditLogs = db.prepare('SELECT * FROM audit_logs ORDER BY id DESC').all();

  const lines = [];
  lines.push(['section', 'id_or_log_id', 'timestamp_or_due', 'entity_type', 'name_or_entity_id', 'status_or_action', 'details'].join(','));

  for (const v of visitors) {
    lines.push([
      'ACTIVE_VISITOR_STATUS',
      csvCell(v.id),
      csvCell(v.check_in_time || ''),
      'visitor',
      csvCell(v.name),
      csvCell(v.status),
      csvCell(`Host: ${v.host} | Purpose: ${v.purpose} | Phone: ${v.phone} | CheckOut: ${v.check_out_time || '-'}`)
    ].join(','));
  }

  for (const a of assets) {
    const overdue = isAssetOverdue(a, nowMs);
    const statusLabel = overdue ? `${a.status} (OVERDUE)` : a.status;
    lines.push([
      'ACTIVE_ASSET_STATUS',
      csvCell(a.id),
      csvCell(a.due_time || ''),
      'asset',
      csvCell(a.name),
      csvCell(statusLabel),
      csvCell(`Category: ${a.category} | Calibration: ${a.calibration_status || 'Valid'} | ComplianceReq: ${a.requires_compliance} | Holder: ${a.current_holder || '-'} | Dest: ${a.destination || '-'}`)
    ].join(','));
  }

  for (const log of auditLogs) {
    lines.push([
      'AUDIT_LOG',
      csvCell(log.id),
      csvCell(log.timestamp),
      csvCell(log.entity_type),
      csvCell(log.entity_id),
      csvCell(log.action),
      csvCell(log.compliance_json || '')
    ].join(','));
  }

  const filename = `gateflow-export-${new Date().toISOString().slice(0, 10)}.csv`;
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(lines.join('\r\n'));
});

app.listen(PORT, HOST, () => {
  console.log(`GateFlow Admin: http://localhost:${PORT}/admin`);
});
