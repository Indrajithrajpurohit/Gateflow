const path = require('path');
const Database = require('better-sqlite3');

const dbPath = path.join(__dirname, 'gateflow.db');
const db = new Database(dbPath);

db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

function initDb() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS visitors (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      phone TEXT NOT NULL,
      host TEXT NOT NULL,
      purpose TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'Pending',
      check_in_time TEXT,
      check_out_time TEXT,
      photo_data TEXT
    );

    CREATE TABLE IF NOT EXISTS assets (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      category TEXT NOT NULL,
      requires_compliance INTEGER NOT NULL DEFAULT 0,
      calibration_status TEXT DEFAULT 'Valid',
      status TEXT NOT NULL DEFAULT 'Available',
      current_holder TEXT,
      visitor_id TEXT,
      destination TEXT,
      due_time TEXT,
      checked_out_at TEXT
    );

    CREATE TABLE IF NOT EXISTS equipment_usage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      visitor_id TEXT NOT NULL,
      asset_id TEXT NOT NULL,
      asset_name TEXT NOT NULL,
      destination TEXT,
      check_out_time TEXT NOT NULL,
      check_in_time TEXT,
      status TEXT NOT NULL DEFAULT 'Checked Out'
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      action TEXT NOT NULL,
      compliance_json TEXT,
      condition_photo TEXT
    );

    CREATE TABLE IF NOT EXISTS watchlist (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      phone TEXT NOT NULL,
      reason TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);

  migrateSchema();
  seedIfEmpty();
}

function migrateSchema() {
  const visitorCols = db.prepare('PRAGMA table_info(visitors)').all();
  const hasPhotoData = visitorCols.some((col) => col.name === 'photo_data');
  if (!hasPhotoData) {
    db.exec(`ALTER TABLE visitors ADD COLUMN photo_data TEXT;`);
  }

  const assetCols = db.prepare('PRAGMA table_info(assets)').all();
  const hasCalibration = assetCols.some((col) => col.name === 'calibration_status');
  if (!hasCalibration) {
    db.exec(`ALTER TABLE assets ADD COLUMN calibration_status TEXT DEFAULT 'Valid';`);
    db.exec(`UPDATE assets SET calibration_status = 'Valid' WHERE calibration_status IS NULL;`);
  }
  const hasVisitorId = assetCols.some((col) => col.name === 'visitor_id');
  if (!hasVisitorId) {
    db.exec(`ALTER TABLE assets ADD COLUMN visitor_id TEXT;`);
  }
  const hasCheckedOutAt = assetCols.some((col) => col.name === 'checked_out_at');
  if (!hasCheckedOutAt) {
    db.exec(`ALTER TABLE assets ADD COLUMN checked_out_at TEXT;`);
  }

  const auditCols = db.prepare('PRAGMA table_info(audit_logs)').all();
  const hasConditionPhoto = auditCols.some((col) => col.name === 'condition_photo');
  if (!hasConditionPhoto) {
    db.exec(`ALTER TABLE audit_logs ADD COLUMN condition_photo TEXT;`);
  }

  // Ensure the expired-calibration demo asset exists on existing databases
  const expiredAsset = db.prepare('SELECT id FROM assets WHERE id = ?').get('AST-104');
  if (!expiredAsset) {
    const existingCount = db.prepare('SELECT COUNT(*) AS count FROM assets').get().count;
    if (existingCount > 0) {
      db.prepare(`
        INSERT INTO assets (id, name, category, requires_compliance, calibration_status, status, current_holder, destination, due_time)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        'AST-104',
        'Fluke Thermal Imager',
        'Thermal Diagnostics',
        1,
        'Expired',
        'Available',
        null,
        null,
        null
      );
    }
  }
}

function seedIfEmpty() {
  const visitorCount = db.prepare('SELECT COUNT(*) AS count FROM visitors').get().count;
  const assetCount = db.prepare('SELECT COUNT(*) AS count FROM assets').get().count;

  if (visitorCount === 0 && assetCount === 0) {
    const now = new Date();
    const twoHoursAgo = new Date(now.getTime() - 2 * 60 * 60 * 1000).toISOString();
    const threeHoursAgo = new Date(now.getTime() - 3 * 60 * 60 * 1000).toISOString();

    const insertVisitor = db.prepare(`
      INSERT INTO visitors (id, name, phone, host, purpose, status, check_in_time, check_out_time)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const insertAsset = db.prepare(`
      INSERT INTO assets (id, name, category, requires_compliance, calibration_status, status, current_holder, destination, due_time)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const insertAudit = db.prepare(`
      INSERT INTO audit_logs (timestamp, entity_type, entity_id, action, compliance_json)
      VALUES (?, ?, ?, ?, ?)
    `);

    const seedTx = db.transaction(() => {
      // 2 visitors: 1 Checked In (with timestamp), 1 Pending
      insertVisitor.run(
        'VIS-4A19',
        'Elena Rostova',
        '+1-555-0142',
        'Dr. Marcus Chen',
        'Optical Bench Calibration',
        'Checked In',
        twoHoursAgo,
        null
      );
      insertVisitor.run(
        'VIS-7C82',
        'David Park',
        '+1-555-0198',
        'Sarah Jenkins',
        'Vendor Hardware Delivery',
        'Pending',
        null,
        null
      );

      // 4 assets: 2 Available (Valid), 1 Checked Out (overdue), 1 Available (Calibration Expired)
      insertAsset.run(
        'AST-101',
        'Tektronix Oscilloscope #4',
        'Lab Instrumentation',
        1,
        'Valid',
        'Available',
        null,
        null,
        null
      );
      insertAsset.run(
        'AST-102',
        'Dell Latitude 5420',
        'Field Computing',
        0,
        'Valid',
        'Available',
        null,
        null,
        null
      );
      insertAsset.run(
        'AST-103',
        'Fluke 87V Multimeter',
        'Electrical Diagnostics',
        1,
        'Valid',
        'Checked Out',
        'R. Patel',
        'High-Voltage Bay B',
        threeHoursAgo
      );
      insertAsset.run(
        'AST-104',
        'Fluke Thermal Imager',
        'Thermal Diagnostics',
        1,
        'Expired',
        'Available',
        null,
        null,
        null
      );

      // Initial audit entries for the seeded active records
      insertAudit.run(
        twoHoursAgo,
        'visitor',
        'VIS-4A19',
        'CHECK_IN',
        null
      );
      insertAudit.run(
        new Date(now.getTime() - 6 * 60 * 60 * 1000).toISOString(),
        'asset',
        'AST-103',
        'CHECK_OUT',
        JSON.stringify({
          holder: 'R. Patel',
          destination: 'High-Voltage Bay B',
          ppe_verified: true,
          equipment_inspected: true,
          supervisor_authorized: true
        })
      );
    });

    seedTx();
  }
}

module.exports = {
  db,
  initDb
};
