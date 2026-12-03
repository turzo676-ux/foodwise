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
    const role = uRows[0]?.role || 'household';
    await oracleExec(`INSERT INTO fw_inventories (user_id, owner_type) VALUES (${esc(userId)}, ${esc(role)})`);
    const created = await oracleQuery(`SELECT id, owner_type FROM fw_inventories WHERE user_id = ${esc(userId)}`);
    inventory = created[0];
  }
  const restRows = await oracleQuery(`SELECT id, restaurant_name, address FROM fw_restaurants WHERE user_id = ${esc(userId)}`);
  const houseRows = await oracleQuery(`SELECT id, household_name, address FROM fw_households WHERE user_id = ${esc(userId)}`);
  return { inventory, restaurant: restRows[0] || null, household: houseRows[0] || null };
}

// --- Auth Routes ---
app.post('/api/auth/register', async (req, res) => {
  try {
    await ensureSeeded();
    const { name, email, password, role, orgName, address } = req.body;
    if (!name || !email || !password) return res.status(400).json({ error: 'Name, email, and password are required' });

    const cleanEmail = email.trim().toLowerCase();
    const userRole = ['restaurant', 'household'].includes(role) ? role : 'household';
    const existing = await oracleQuery(`SELECT id FROM fw_users WHERE LOWER(email) = ${esc(cleanEmail)}`);
    if (existing.length > 0) return res.status(409).json({ error: 'Email already registered' });

    const hash = bcrypt.hashSync(password, 10);
    await oracleExec(`
      INSERT INTO fw_users (name, email, password_hash, role, status)
      VALUES (${esc(name.trim())}, ${esc(cleanEmail)}, ${esc(hash)}, ${esc(userRole)}, 'active')
    `);

    const userRows = await oracleQuery(`SELECT id, name, email, role, status FROM fw_users WHERE LOWER(email) = ${esc(cleanEmail)}`);
    const user = userRows[0];

    await oracleExec(`INSERT INTO fw_inventories (user_id, owner_type) VALUES (${esc(user.id)}, ${esc(userRole)})`);
    if (userRole === 'restaurant') {
      await oracleExec(`
        INSERT INTO fw_restaurants (user_id, restaurant_name, address)
        VALUES (${esc(user.id)}, ${esc(orgName || name + ' Kitchen')}, ${esc(address || '')})
      `);
    } else {
      await oracleExec(`
        INSERT INTO fw_households (user_id, household_name, address)
        VALUES (${esc(user.id)}, ${esc(orgName || name + ' Home')}, ${esc(address || '')})
      `);
    }

    const token = jwt.sign({ id: user.id, email: user.email, role: user.role, name: user.name }, JWT_SECRET, { expiresIn: '7d' });
    res.json({ token, user });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    await ensureSeeded();
    const { email, password } = req.body;
    if (!email || !password) return res.status(400).json({ error: 'Email and password required' });

    const cleanEmail = email.trim().toLowerCase();
    const rows = await oracleQuery(`SELECT id, name, email, password_hash, role, status FROM fw_users WHERE LOWER(email) = ${esc(cleanEmail)}`);
    const user = rows[0];
    if (!user || !bcrypt.compareSync(password, user.password_hash)) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }
    if (user.status !== 'active') {
      return res.status(403).json({ error: 'Account is disabled by Admin' });
    }

    const payload = { id: user.id, email: user.email, role: user.role, name: user.name };
    const token = jwt.sign(payload, JWT_SECRET, { expiresIn: '7d' });
    res.json({ token, user: payload });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/auth/me', auth, async (req, res) => {
  try {
    const rows = await oracleQuery(`SELECT id, name, email, role, status FROM fw_users WHERE id = ${esc(req.user.id)}`);
    if (!rows[0]) return res.status(404).json({ error: 'User not found' });
    const ctx = await getUserContext(req.user.id);
    res.json({ user: rows[0], ...ctx });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Global Foods (Barcode & Common Catalog) ---
app.get('/api/global-foods', auth, async (req, res) => {
  try {
    await ensureSeeded();
    const items = await oracleQuery(`SELECT * FROM fw_global_foods ORDER BY name ASC`);
    res.json(items);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/global-foods', auth, async (req, res) => {
  try {
    const { name, category, unit, default_min_stock, default_price, barcode } = req.body;
    if (!name) return res.status(400).json({ error: 'Food name required' });
    await oracleExec(`
      INSERT INTO fw_global_foods (name, category, unit, default_min_stock, default_price, barcode)
      VALUES (${esc(name.trim())}, ${esc(category || 'General')}, ${esc(unit || 'pcs')}, ${esc(Number(default_min_stock || 1))}, ${esc(Number(default_price || 0))}, ${esc(barcode || '')})
    `);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Inventory & Batches
