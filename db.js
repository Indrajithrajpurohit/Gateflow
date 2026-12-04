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
      check_out_time TEXT
    );

    CREATE TABLE IF NOT EXISTS assets (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      category TEXT NOT NULL,
      requires_compliance INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'Available',
      current_holder TEXT,
      destination TEXT,
      due_time TEXT
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      action TEXT NOT NULL,
      compliance_json TEXT
    );
  `);

  seedIfEmpty();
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
      INSERT INTO assets (id, name, category, requires_compliance, status, current_holder, destination, due_time)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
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

      // 3 assets: 2 Available (1 requires_compliance=1, 1 requires_compliance=0), 1 Checked Out (overdue)
      insertAsset.run(
        'AST-101',
        'Tektronix Oscilloscope #4',
        'Lab Instrumentation',
        1,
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
        'Checked Out',
        'R. Patel',
        'High-Voltage Bay B',
        threeHoursAgo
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
