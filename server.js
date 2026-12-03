const express = require('express');
const path = require('path');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { createClient } = require('@libsql/client');

const app = express();
const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'foodwise-secret-key-2026';

// Admin credentials from Render Environment Variables (or defaults)
const ADMIN_EMAIL = (process.env.ADMIN_USER || 'admin@foodwise.com').trim().toLowerCase();
const ADMIN_PASSWORD = process.env.ADMIN_PASS || 'admin123';

const db = createClient({
  url: process.env.TURSO_DATABASE_URL || 'libsql://foodwise-turso676-ux.aws-ap-south-1.turso.io',
  authToken: process.env.TURSO_AUTH_TOKEN
});

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const todayStr = () => new Date().toISOString().split('T')[0];

// --- Initialize SQLite Schema & Default Seed Data ---
let initialized = false;
async function ensureInit() {
  if (initialized) return;

  const tables = [
    `CREATE TABLE IF NOT EXISTS fw_users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'household',
      status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS fw_inventories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      owner_type TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS fw_restaurants (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      restaurant_name TEXT NOT NULL,
      address TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS fw_households (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      household_name TEXT NOT NULL,
      address TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS fw_global_foods (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      category TEXT,
      unit TEXT,
      default_min_stock REAL DEFAULT 1,
      default_price REAL DEFAULT 0,
      barcode TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS fw_foods (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      inventory_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      category TEXT,
      unit TEXT,
      min_stock REAL DEFAULT 1,
      unit_price REAL DEFAULT 0,
      barcode TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS fw_purchases (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      inventory_id INTEGER NOT NULL,
      food_id INTEGER NOT NULL,
      supplier_id INTEGER,
      qty REAL NOT NULL,
      unit_price REAL DEFAULT 0,
      total_cost REAL DEFAULT 0,
      expiry_date TEXT,
      purchased_at TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS fw_food_batches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      inventory_id INTEGER NOT NULL,
      food_id INTEGER NOT NULL,
      purchase_id INTEGER,
      qty REAL NOT NULL,
      unit_price REAL DEFAULT 0,
      purchase_date TEXT,
      expiry_date TEXT,
      storage_location TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS fw_consumptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      inventory_id INTEGER NOT NULL,
      food_id INTEGER NOT NULL,
      batch_id INTEGER,
      qty REAL NOT NULL,
      used_at TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS fw_waste_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      inventory_id INTEGER NOT NULL,
      food_id INTEGER NOT NULL,
      batch_id INTEGER,
      qty REAL NOT NULL,
      cost REAL DEFAULT 0,
      reason TEXT,
      wasted_at TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS fw_donations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      inventory_id INTEGER NOT NULL,
      food_id INTEGER NOT NULL,
      qty REAL NOT NULL,
      value REAL DEFAULT 0,
      organization TEXT,
      donated_at TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS fw_suppliers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      restaurant_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      phone TEXT,
      category TEXT,
      address TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS fw_members (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      member_type TEXT NOT NULL,
      name TEXT NOT NULL,
      role_or_relation TEXT,
      contact_or_note TEXT
    )`
  ];

  for (const sql of tables) {
    await db.execute(sql);
  }

  // Seed default Admin
  const adminCheck = await db.execute({
    sql: `SELECT id FROM fw_users WHERE LOWER(email) = ?`,
    args: [ADMIN_EMAIL]
  });
  if (adminCheck.rows.length === 0) {
    const hash = bcrypt.hashSync(ADMIN_PASSWORD, 10);
    await db.execute({
      sql: `INSERT INTO fw_users (name, email, password_hash, role, status) VALUES (?, ?, ?, 'admin', 'active')`,
      args: ['System Admin', ADMIN_EMAIL, hash]
    });
  }

  // Seed Global Foods catalog
  const gCheck = await db.execute(`SELECT COUNT(*) AS cnt FROM fw_global_foods`);
  if (Number(gCheck.rows[0]?.cnt || 0) === 0) {
    const defaults = [
      ['Basmati Rice', 'Grains', 'kg', 5, 110, '8901001'],
      ['Fresh Milk', 'Dairy', 'L', 3, 95, '8901002'],
      ['Chicken Breast', 'Meat & Poultry', 'kg', 4, 340, '8901003'],
      ['Tomatoes', 'Vegetables', 'kg', 3, 60, '8901004'],
      ['Eggs', 'Dairy', 'pcs', 12, 13, '8901005'],
      ['Soybean Oil', 'Oils & Spices', 'L', 2, 175, '8901006']
    ];
    for (const item of defaults) {
      await db.execute({
        sql: `INSERT INTO fw_global_foods (name, category, unit, default_min_stock, default_price, barcode) VALUES (?, ?, ?, ?, ?, ?)`,
        args: item
      });
    }
  }

  initialized = true;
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
  const invRes = await db.execute({ sql: `SELECT id, owner_type FROM fw_inventories WHERE user_id = ?`, args: [userId] });
  let inventory = invRes.rows[0];
  if (!inventory) {
    const uRes = await db.execute({ sql: `SELECT role FROM fw_users WHERE id = ?`, args: [userId] });
    const role = uRes.rows[0]?.role || 'household';
    const ins = await db.execute({ sql: `INSERT INTO fw_inventories (user_id, owner_type) VALUES (?, ?)`, args: [userId, role] });
    inventory = { id: Number(ins.lastInsertRowid), owner_type: role };
  }
  const restRes = await db.execute({ sql: `SELECT id, restaurant_name, address FROM fw_restaurants WHERE user_id = ?`, args: [userId] });
  const houseRes = await db.execute({ sql: `SELECT id, household_name, address FROM fw_households WHERE user_id = ?`, args: [userId] });
  return { inventory, restaurant: restRes.rows[0] || null, household: houseRes.rows[0] || null };
}

// --- Auth Routes ---
app.post('/api/auth/register', async (req, res) => {
  try {
    await ensureInit();
    const { name, email, password, role, orgName, address } = req.body;
    if (!name || !email || !password) return res.status(400).json({ error: 'Name, email, and password are required' });

    const cleanEmail = email.trim().toLowerCase();
    const userRole = ['restaurant', 'household'].includes(role) ? role : 'household';
    const existing = await db.execute({ sql: `SELECT id FROM fw_users WHERE LOWER(email) = ?`, args: [cleanEmail] });
    if (existing.rows.length > 0) return res.status(409).json({ error: 'Email already registered' });

    const hash = bcrypt.hashSync(password, 10);
    const insUser = await db.execute({
      sql: `INSERT INTO fw_users (name, email, password_hash, role, status) VALUES (?, ?, ?, ?, 'active')`,
      args: [name.trim(), cleanEmail, hash, userRole]
    });
    const userId = Number(insUser.lastInsertRowid);

    await db.execute({ sql: `INSERT INTO fw_inventories (user_id, owner_type) VALUES (?, ?)`, args: [userId, userRole] });
    if (userRole === 'restaurant') {
      await db.execute({
        sql: `INSERT INTO fw_restaurants (user_id, restaurant_name, address) VALUES (?, ?, ?)`,
        args: [userId, orgName || `${name.trim()} Kitchen`, address || '']
      });
    } else {
      await db.execute({
        sql: `INSERT INTO fw_households (user_id, household_name, address) VALUES (?, ?, ?)`,
        args: [userId, orgName || `${name.trim()} Home`, address || '']
      });
    }

    const user = { id: userId, name: name.trim(), email: cleanEmail, role: userRole, status: 'active' };
    const token = jwt.sign({ id: user.id, email: user.email, role: user.role, name: user.name }, JWT_SECRET, { expiresIn: '7d' });
    res.json({ token, user });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    await ensureInit();
    const { email, password } = req.body;
    if (!email || !password) return res.status(400).json({ error: 'Email and password required' });

    const cleanEmail = email.trim().toLowerCase();
    const result = await db.execute({
      sql: `SELECT id, name, email, password_hash, role, status FROM fw_users WHERE LOWER(email) = ?`,
      args: [cleanEmail]
    });
    const user = result.rows[0];
    if (!user || !bcrypt.compareSync(password, user.password_hash)) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }
    if (user.status !== 'active') {
      return res.status(403).json({ error: 'Account is disabled by Admin' });
    }

    const payload = { id: Number(user.id), email: user.email, role: user.role, name: user.name };
    const token = jwt.sign(payload, JWT_SECRET, { expiresIn: '7d' });
    res.json({ token, user: payload });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/auth/me', auth, async (req, res) => {
  try {
    await ensureInit();
    const resUser = await db.execute({ sql: `SELECT id, name, email, role, status FROM fw_users WHERE id = ?`, args: [req.user.id] });
    if (!resUser.rows[0]) return res.status(404).json({ error: 'User not found' });
    const ctx = await getUserContext(req.user.id);
    res.json({ user: resUser.rows[0], ...ctx });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Global Foods ---
app.get('/api/global-foods', auth, async (req, res) => {
  try {
    await ensureInit();
    const result = await db.execute(`SELECT * FROM fw_global_foods ORDER BY name ASC`);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/global-foods', auth, async (req, res) => {
  try {
    const { name, category, unit, default_min_stock, default_price, barcode } = req.body;
    if (!name) return res.status(400).json({ error: 'Food name required' });
    await db.execute({
      sql: `INSERT INTO fw_global_foods (name, category, unit, default_min_stock, default_price, barcode) VALUES (?, ?, ?, ?, ?, ?)`,
      args: [name.trim(), category || 'General', unit || 'pcs', Number(default_min_stock || 1), Number(default_price || 0), barcode || '']
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Inventory & Batches ---
app.get('/api/inventory', auth, async (req, res) => {
  try {
    const { inventory } = await getUserContext(req.user.id);
    const foods = await db.execute({ sql: `SELECT * FROM fw_foods WHERE inventory_id = ? ORDER BY name ASC`, args: [inventory.id] });
    const batches = await db.execute({ sql: `SELECT * FROM fw_food_batches WHERE inventory_id = ? AND qty > 0 ORDER BY expiry_date ASC`, args: [inventory.id] });
    res.json({ inventory, foods: foods.rows, batches: batches.rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/inventory/add-stock', auth, async (req, res) => {
  try {
    const { inventory } = await getUserContext(req.user.id);
    const { name, category, unit, qty, unit_price, expiry_date, storage_location, min_stock, barcode, supplier_id } = req.body;
    if (!name || !qty || !expiry_date) return res.status(400).json({ error: 'Name, quantity, and expiry date are required' });

    const cleanName = name.trim();
    const numQty = Number(qty);
    const numPrice = Number(unit_price || 0);
    const numMin = Number(min_stock || 1);

    let foodRes = await db.execute({
      sql: `SELECT * FROM fw_foods WHERE inventory_id = ? AND LOWER(name) = ?`,
      args: [inventory.id, cleanName.toLowerCase()]
    });

    let foodId;
    if (foodRes.rows.length === 0) {
      const insFood = await db.execute({
        sql: `INSERT INTO fw_foods (inventory_id, name, category, unit, min_stock, unit_price, barcode) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        args: [inventory.id, cleanName, category || 'General', unit || 'pcs', numMin, numPrice, barcode || '']
      });
      foodId = Number(insFood.lastInsertRowid);
    } else {
      foodId = Number(foodRes.rows[0].id);
      if (numPrice > 0) {
        await db.execute({ sql: `UPDATE fw_foods SET unit_price = ? WHERE id = ?`, args: [numPrice, foodId] });
      }
    }

    const totalCost = numQty * numPrice;
    const today = todayStr();

    const insPurchase = await db.execute({
      sql: `INSERT INTO fw_purchases (inventory_id, food_id, supplier_id, qty, unit_price, total_cost, expiry_date, purchased_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [inventory.id, foodId, supplier_id || null, numQty, numPrice, totalCost, expiry_date, today]
    });

    await db.execute({
      sql: `INSERT INTO fw_food_batches (inventory_id, food_id, purchase_id, qty, unit_price, purchase_date, expiry_date, storage_location) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [inventory.id, foodId, Number(insPurchase.lastInsertRowid), numQty, numPrice, today, expiry_date, storage_location || 'Pantry / Shelf']
    });

    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Consume / Waste / Donate (FIFO Deduction) ---
async function deductFIFO(inventoryId, foodId, amount) {
  let remaining = Number(amount);
  const batchesRes = await db.execute({
    sql: `SELECT id, qty, unit_price FROM fw_food_batches WHERE inventory_id = ? AND food_id = ? AND qty > 0 ORDER BY expiry_date ASC, id ASC`,
    args: [inventoryId, foodId]
  });

  let totalValue = 0;
  let lastBatchId = null;

  for (const b of batchesRes.rows) {
    if (remaining <= 0) break;
    const take = Math.min(Number(b.qty), remaining);
    const newQty = Number(b.qty) - take;
    totalValue += take * Number(b.unit_price || 0);
    lastBatchId = Number(b.id);
    await db.execute({ sql: `UPDATE fw_food_batches SET qty = ? WHERE id = ?`, args: [newQty, b.id] });
    remaining -= take;
  }
  return { totalValue, lastBatchId };
}

app.post('/api/inventory/consume', auth, async (req, res) => {
  try {
    const { inventory } = await getUserContext(req.user.id);
    const { food_id, qty } = req.body;
    const { lastBatchId } = await deductFIFO(inventory.id, food_id, qty);
    await db.execute({
      sql: `INSERT INTO fw_consumptions (inventory_id, food_id, batch_id, qty, used_at) VALUES (?, ?, ?, ?, ?)`,
      args: [inventory.id, food_id, lastBatchId, Number(qty), todayStr()]
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/inventory/waste', auth, async (req, res) => {
  try {
    const { inventory } = await getUserContext(req.user.id);
    const { food_id, qty, reason } = req.body;
    const { totalValue, lastBatchId } = await deductFIFO(inventory.id, food_id, qty);
    await db.execute({
      sql: `INSERT INTO fw_waste_records (inventory_id, food_id, batch_id, qty, cost, reason, wasted_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      args: [inventory.id, food_id, lastBatchId, Number(qty), totalValue, reason || 'Expired / Spoiled', todayStr()]
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/inventory/donate', auth, async (req, res) => {
  try {
    const { inventory } = await getUserContext(req.user.id);
    const { food_id, qty, organization } = req.body;
    const { totalValue } = await deductFIFO(inventory.id, food_id, qty);
    await db.execute({
      sql: `INSERT INTO fw_donations (inventory_id, food_id, qty, value, organization, donated_at) VALUES (?, ?, ?, ?, ?, ?)`,
      args: [inventory.id, food_id, Number(qty), totalValue, organization || 'Community Food Bank', todayStr()]
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Reports & Logs ---
app.get('/api/reports', auth, async (req, res) => {
  try {
    const { inventory } = await getUserContext(req.user.id);
    const purchases = await db.execute({
      sql: `SELECT p.*, f.name AS food_name, f.unit FROM fw_purchases p JOIN fw_foods f ON f.id = p.food_id WHERE p.inventory_id = ? ORDER BY p.id DESC`,
      args: [inventory.id]
    });
    const consumptions = await db.execute({
      sql: `SELECT c.*, f.name AS food_name, f.unit FROM fw_consumptions c JOIN fw_foods f ON f.id = c.food_id WHERE c.inventory_id = ? ORDER BY c.id DESC`,
      args: [inventory.id]
    });
    const wastes = await db.execute({
      sql: `SELECT w.*, f.name AS food_name, f.unit FROM fw_waste_records w JOIN fw_foods f ON f.id = w.food_id WHERE w.inventory_id = ? ORDER BY w.id DESC`,
      args: [inventory.id]
    });
    const donations = await db.execute({
      sql: `SELECT d.*, f.name AS food_name, f.unit FROM fw_donations d JOIN fw_foods f ON f.id = d.food_id WHERE d.inventory_id = ? ORDER BY d.id DESC`,
      args: [inventory.id]
    });
    res.json({
      purchases: purchases.rows,
      consumptions: consumptions.rows,
      wastes: wastes.rows,
      donations: donations.rows
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Suppliers & Members ---
app.get('/api/suppliers', auth, async (req, res) => {
  try {
    const { restaurant } = await getUserContext(req.user.id);
    if (!restaurant) return res.json([]);
    const list = await db.execute({ sql: `SELECT * FROM fw_suppliers WHERE restaurant_id = ? ORDER BY id DESC`, args: [restaurant.id] });
    res.json(list.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/suppliers', auth, async (req, res) => {
  try {
    const { restaurant } = await getUserContext(req.user.id);
    if (!restaurant) return res.status(400).json({ error: 'Restaurant profile required' });
    const { name, phone, category, address } = req.body;
    await db.execute({
      sql: `INSERT INTO fw_suppliers (restaurant_id, name, phone, category, address) VALUES (?, ?, ?, ?, ?)`,
      args: [restaurant.id, name, phone || '', category || 'General', address || '']
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/members', auth, async (req, res) => {
  try {
    const list = await db.execute({ sql: `SELECT * FROM fw_members WHERE user_id = ? ORDER BY id DESC`, args: [req.user.id] });
    res.json(list.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/members', auth, async (req, res) => {
  try {
    const { name, role_or_relation, contact_or_note } = req.body;
    const mType = req.user.role === 'restaurant' ? 'staff' : 'family';
    await db.execute({
      sql: `INSERT INTO fw_members (user_id, member_type, name, role_or_relation, contact_or_note) VALUES (?, ?, ?, ?, ?)`,
      args: [req.user.id, mType, name, role_or_relation, contact_or_note || '']
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Admin Management ---
app.get('/api/admin/overview', auth, adminOnly, async (req, res) => {
  try {
    const users = await db.execute(`SELECT id, name, email, role, status, created_at FROM fw_users ORDER BY id DESC`);
    const wasteStats = await db.execute(`SELECT COALESCE(SUM(cost), 0) AS total_loss, COALESCE(SUM(qty), 0) AS total_qty FROM fw_waste_records`);
    const donationStats = await db.execute(`SELECT COALESCE(SUM(value), 0) AS total_value, COALESCE(SUM(qty), 0) AS total_qty FROM fw_donations`);
    const batchCount = await db.execute(`SELECT COUNT(*) AS cnt FROM fw_food_batches WHERE qty > 0`);
    res.json({
      users: users.rows,
      stats: {
        totalUsers: users.rows.length,
        activeBatches: Number(batchCount.rows[0]?.cnt || 0),
        wasteLoss: Number(wasteStats.rows[0]?.total_loss || 0),
        donationValue: Number(donationStats.rows[0]?.total_value || 0)
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/admin/users/:id', auth, adminOnly, async (req, res) => {
  try {
    const { role, status } = req.body;
    if (role) await db.execute({ sql: `UPDATE fw_users SET role = ? WHERE id = ?`, args: [role, req.params.id] });
    if (status) await db.execute({ sql: `UPDATE fw_users SET status = ? WHERE id = ?`, args: [status, req.params.id] });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- SPA Fallback & Server Start ---
app.use((req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, '0.0.0.0', async () => {
  console.log(`FoodWise running on port ${PORT} -> Turso Cloud SQLite`);
  try {
    await ensureInit();
    console.log('Turso SQLite schema & default seed ready!');
  } catch (err) {
    console.error('Turso init error:', err.message);
  }
});
