const express = require('express');
const path = require('path');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const app = express();
const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'foodwise-secret-key-2026';
const ORDS_BASE = (process.env.APEX_ORDS_URL || 'https://oracleapex.com/ords/foorwise/foodwise').replace(/\/+$/, '');

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// --- Oracle APEX ORDS Helper Functions ---
function esc(val) {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'number') return Number.isFinite(val) ? String(val) : 'NULL';
  if (typeof val === 'boolean') return val ? '1' : '0';
  return `'${String(val).replace(/'/g, "''")}'`;
}

async function callOracle(payload) {
  const res = await fetch(`${ORDS_BASE}/query`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Origin': 'https://oracleapex.com',
      'Referer': 'https://oracleapex.com/'
    },
    body: JSON.stringify(payload)
  });
  const text = await res.text();
  if (!res.ok || text.trim().startsWith('<')) {
    const detail = text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 180);
    throw new Error(`ORDS (${res.status}): ${detail || 'Empty response'}`);
  }
  const data = JSON.parse(text);
  if (data.err) throw new Error(data.err);
  return data;
}

async function oracleQuery(sql) {
  const data = await callOracle({ op: 'select', sql });
  return data.items || [];
}

async function oracleExec(sql) {
  return await callOracle({ op: 'exec', sql });
}

const todayStr = () => new Date().toISOString().split('T')[0];

// --- Seed Initial Admin & Global Foods in Oracle ---
let seeded = false;
async function ensureSeeded() {
  if (seeded) return;
  try {
    const admins = await oracleQuery(`SELECT id FROM fw_users WHERE email = 'admin@foodwise.com'`);
    if (admins.length === 0) {
      const hash = bcrypt.hashSync('admin123', 10);
      await oracleExec(`
        INSERT INTO fw_users (name, email, password_hash, role, status)
        VALUES ('System Admin', 'admin@foodwise.com', ${esc(hash)}, 'admin', 'active')
      `);
    }

    const gCount = await oracleQuery(`SELECT COUNT(*) AS cnt FROM fw_global_foods`);
    if ((gCount[0]?.cnt || 0) === 0) {
      const defaults = [
        ['Basmati Rice', 'Grains', 'kg', 5, 110, '8901001'],
        ['Fresh Milk', 'Dairy', 'L', 3, 95, '8901002'],
        ['Chicken Breast', 'Meat & Poultry', 'kg', 4, 340, '8901003'],
        ['Tomatoes', 'Vegetables', 'kg', 3, 60, '8901004'],
        ['Eggs', 'Dairy', 'pcs', 12, 13, '8901005'],
        ['Soybean Oil', 'Oils & Spices', 'L', 2, 175, '8901006']
      ];
      for (const [name, category, unit, minStock, price, barcode] of defaults) {
        await oracleExec(`
          INSERT INTO fw_global_foods (name, category, unit, default_min_stock, default_price, barcode)
          VALUES (${esc(name)}, ${esc(category)}, ${esc(unit)}, ${esc(minStock)}, ${esc(price)}, ${esc(barcode)})
        `);
      }
    }
    seeded = true;
  } catch (err) {
    console.error('Oracle seed check error:', err.message);
  }
}

// --- Auth Middleware ---
function auth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Unauthorized' });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: 'Invalid or expired token' });
  }
}

function adminOnly(req, res, next) {
  if (req.user?.role !== 'admin') return res.status(403).json({ error: 'Admin access required' });
  next();
}

async function getUserContext(userId) {
  const invRows = await oracleQuery(`SELECT id, owner_type FROM fw_inventories WHERE user_id = ${esc(userId)}`);
  let inventory = invRows[0];
  if (!inventory) {
    const uRows = await oracleQuery(`SELECT role FROM fw_users WHERE id = ${esc(userId)}`);
    const role = u
