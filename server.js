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

// --- Inventory & Batches ---
app.get('/api/inventory', auth, async (req, res) => {
  try {
    const { inventory } = await getUserContext(req.user.id);
    const foods = await oracleQuery(`SELECT * FROM fw_foods WHERE inventory_id = ${esc(inventory.id)} ORDER BY name ASC`);
    const batches = await oracleQuery(`SELECT * FROM fw_food_batches WHERE inventory_id = ${esc(inventory.id)} AND qty > 0 ORDER BY expiry_date ASC`);
    res.json({ inventory, foods, batches });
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

    let foodRows = await oracleQuery(`SELECT * FROM fw_foods WHERE inventory_id = ${esc(inventory.id)} AND LOWER(name) = ${esc(cleanName.toLowerCase())}`);
    if (foodRows.length === 0) {
      await oracleExec(`
        INSERT INTO fw_foods (inventory_id, name, category, unit, min_stock, unit_price, barcode)
        VALUES (${esc(inventory.id)}, ${esc(cleanName)}, ${esc(category || 'General')}, ${esc(unit || 'pcs')}, ${esc(numMin)}, ${esc(numPrice)}, ${esc(barcode || '')})
      `);
      foodRows = await oracleQuery(`SELECT * FROM fw_foods WHERE inventory_id = ${esc(inventory.id)} AND LOWER(name) = ${esc(cleanName.toLowerCase())}`);
    } else if (numPrice > 0) {
      await oracleExec(`UPDATE fw_foods SET unit_price = ${esc(numPrice)} WHERE id = ${esc(foodRows[0].id)}`);
    }

    const food = foodRows[0];
    const totalCost = numQty * numPrice;
    const today = todayStr();

    await oracleExec(`
      INSERT INTO fw_purchases (inventory_id, food_id, supplier_id, qty, unit_price, total_cost, expiry_date, purchased_at)
      VALUES (${esc(inventory.id)}, ${esc(food.id)}, ${esc(supplier_id || null)}, ${esc(numQty)}, ${esc(numPrice)}, ${esc(totalCost)}, ${esc(expiry_date)}, ${esc(today)})
    `);
    const pRows = await oracleQuery(`SELECT MAX(id) AS id FROM fw_purchases WHERE inventory_id = ${esc(inventory.id)}`);

    await oracleExec(`
      INSERT INTO fw_food_batches (inventory_id, food_id, purchase_id, qty, unit_price, purchase_date, expiry_date, storage_location)
      VALUES (${esc(inventory.id)}, ${esc(food.id)}, ${esc(pRows[0]?.id || null)}, ${esc(numQty)}, ${esc(numPrice)}, ${esc(today)}, ${esc(expiry_date)}, ${esc(storage_location || 'Pantry / Shelf')})
    `);

    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Consume / Waste / Donate (FIFO Batch Deduction) ---
async function deductFIFO(inventoryId, foodId, amount) {
  let remaining = Number(amount);
  const batches = await oracleQuery(`
    SELECT id, qty, unit_price FROM fw_food_batches
    WHERE inventory_id = ${esc(inventoryId)} AND food_id = ${esc(foodId)} AND qty > 0
    ORDER BY expiry_date ASC, id ASC
  `);
  let totalValue = 0;
  let lastBatchId = null;

  for (const b of batches) {
    if (remaining <= 0) break;
    const take = Math.min(Number(b.qty), remaining);
    const newQty = Number(b.qty) - take;
    totalValue += take * Number(b.unit_price || 0);
    lastBatchId = b.id;
    await oracleExec(`UPDATE fw_food_batches SET qty = ${esc(newQty)} WHERE id = ${esc(b.id)}`);
    remaining -= take;
  }
  return { totalValue, lastBatchId };
}

app.post('/api/inventory/consume', auth, async (req, res) => {
  try {
    const { inventory } = await getUserContext(req.user.id);
    const { food_id, qty } = req.body;
    const { lastBatchId } = await deductFIFO(inventory.id, food_id, qty);
    await oracleExec(`
      INSERT INTO fw_consumptions (inventory_id, food_id, batch_id, qty, used_at)
      VALUES (${esc(inventory.id)}, ${esc(food_id)}, ${esc(lastBatchId)}, ${esc(Number(qty))}, ${esc(todayStr())})
    `);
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
    await oracleExec(`
      INSERT INTO fw_waste_records (inventory_id, food_id, batch_id, qty, cost, reason, wasted_at)
      VALUES (${esc(inventory.id)}, ${esc(food_id)}, ${esc(lastBatchId)}, ${esc(Number(qty))}, ${esc(totalValue)}, ${esc(reason || 'Expired / Spoiled')}, ${esc(todayStr())})
    `);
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
    await oracleExec(`
      INSERT INTO fw_donations (inventory_id, food_id, qty, value, organization, donated_at)
      VALUES (${esc(inventory.id)}, ${esc(food_id)}, ${esc(Number(qty))}, ${esc(totalValue)}, ${esc(organization || 'Community Food Bank')}, ${esc(todayStr())})
    `);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Reports & Logs ---
app.get('/api/reports', auth, async (req, res) => {
  try {
    const { inventory } = await getUserContext(req.user.id);
    const purchases = await oracleQuery(`
      SELECT p.*, f.name AS food_name, f.unit FROM fw_purchases p
      JOIN fw_foods f ON f.id = p.food_id
      WHERE p.inventory_id = ${esc(inventory.id)} ORDER BY p.id DESC
    `);
    const consumptions = await oracleQuery(`
      SELECT c.*, f.name AS food_name, f.unit FROM fw_consumptions c
      JOIN fw_foods f ON f.id = c.food_id
      WHERE c.inventory_id = ${esc(inventory.id)} ORDER BY c.id DESC
    `);
    const wastes = await oracleQuery(`
      SELECT w.*, f.name AS food_name, f.unit FROM fw_waste_records w
      JOIN fw_foods f ON f.id = w.food_id
      WHERE w.inventory_id = ${esc(inventory.id)} ORDER BY w.id DESC
    `);
    const donations = await oracleQuery(`
      SELECT d.*, f.name AS food_name, f.unit FROM fw_donations d
      JOIN fw_foods f ON f.id = d.food_id
      WHERE d.inventory_id = ${esc(inventory.id)} ORDER BY d.id DESC
    `);
    res.json({ purchases, consumptions, wastes, donations });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Suppliers (Restaurant) & Members (Staff / Family) ---
app.get('/api/suppliers', auth, async (req, res) => {
  try {
    const { restaurant } = await getUserContext(req.user.id);
    if (!restaurant) return res.json([]);
    const list = await oracleQuery(`SELECT * FROM fw_suppliers WHERE restaurant_id = ${esc(restaurant.id)} ORDER BY id DESC`);
    res.json(list);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/suppliers', auth, async (req, res) => {
  try {
    const { restaurant } = await getUserContext(req.user.id);
    if (!restaurant) return res.status(400).json({ error: 'Restaurant profile required' });
    const { name, phone, category, address } = req.body;
    await oracleExec(`
      INSERT INTO fw_suppliers (restaurant_id, name, phone, category, address)
      VALUES (${esc(restaurant.id)}, ${esc(name)}, ${esc(phone || '')}, ${esc(category || 'General')}, ${esc(address || '')})
    `);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/members', auth, async (req, res) => {
  try {
    const list = await oracleQuery(`SELECT * FROM fw_members WHERE user_id = ${esc(req.user.id)} ORDER BY id DESC`);
    res.json(list);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/members', auth, async (req, res) => {
  try {
    const { name, role_or_relation, contact_or_note } = req.body;
    const mType = req.user.role === 'restaurant' ? 'staff' : 'family';
    await oracleExec(`
      INSERT INTO fw_members (user_id, member_type, name, role_or_relation, contact_or_note)
      VALUES (${esc(req.user.id)}, ${esc(mType)}, ${esc(name)}, ${esc(role_or_relation)}, ${esc(contact_or_note || '')})
    `);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Admin Management ---
app.get('/api/admin/overview', auth, adminOnly, async (req, res) => {
  try {
    const users = await oracleQuery(`SELECT id, name, email, role, status, created_at FROM fw_users ORDER BY id DESC`);
    const wasteStats = await oracleQuery(`SELECT COALESCE(SUM(cost), 0) AS total_loss, COALESCE(SUM(qty), 0) AS total_qty FROM fw_waste_records`);
    const donationStats = await oracleQuery(`SELECT COALESCE(SUM(value), 0) AS total_value, COALESCE(SUM(qty), 0) AS total_qty FROM fw_donations`);
    const batchCount = await oracleQuery(`SELECT COUNT(*) AS cnt FROM fw_food_batches WHERE qty > 0`);
    res.json({
      users,
      stats: {
        totalUsers: users.length,
        activeBatches: batchCount[0]?.cnt || 0,
        wasteLoss: wasteStats[0]?.total_loss || 0,
        donationValue: donationStats[0]?.total_value || 0
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch('/api/admin/users/:id', auth, adminOnly, async (req, res) => {
  try {
    const { role, status } = req.body;
    if (role) await oracleExec(`UPDATE fw_users SET role = ${esc(role)} WHERE id = ${esc(req.params.id)}`);
    if (status) await oracleExec(`UPDATE fw_users SET status = ${esc(status)} WHERE id = ${esc(req.params.id)}`);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- SPA Fallback & Server Start ---
app.use((req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`FoodWise running on port ${PORT} -> Oracle APEX (${ORDS_BASE})`);
  ensureSeeded().catch(err => console.error('Seed error:', err.message));
});
