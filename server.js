function _DB(f){const d=new(require('node:sqlite').DatabaseSync)(f);let t=0;d.pragma=s=>d.exec('PRAGMA '+s);d.transaction=fn=>(...a)=>{const s='s'+(++t);d.exec('SAVEPOINT '+s);try{const r=fn(...a);d.exec('RELEASE '+s);t--;return r}catch(e){d.exec('ROLLBACK TO '+s+';RELEASE '+s);t--;throw e}};return d};
const express = require('express'), Database = _DB, bcrypt = require('bcryptjs'), jwt = require('jsonwebtoken'), path = require('path');
const PORT = process.env.PORT || 3000, SECRET = process.env.JWT_SECRET || 'dev-secret-change-me';
const db = new Database(process.env.DB_FILE || path.join(__dirname, 'foodwise.db'));
db.pragma('journal_mode = WAL'); db.pragma('foreign_keys = ON');

// Migrate old schema to Final Class Diagram Schema if needed
try {
  const cols = db.prepare("PRAGMA table_info(food_batches)").all();
  if (!cols.length) {
    db.exec(`
      DROP TABLE IF EXISTS donations; DROP TABLE IF EXISTS waste; DROP TABLE IF EXISTS waste_records;
      DROP TABLE IF EXISTS consumptions; DROP TABLE IF EXISTS batches; DROP TABLE IF EXISTS food_batches;
      DROP TABLE IF EXISTS purchases; DROP TABLE IF EXISTS suppliers; DROP TABLE IF EXISTS foods;
      DROP TABLE IF EXISTS global_foods; DROP TABLE IF EXISTS inventories; DROP TABLE IF EXISTS restaurants;
      DROP TABLE IF EXISTS households; DROP TABLE IF EXISTS members; DROP TABLE IF EXISTS users;
    `);
  }
} catch (e) {}

db.exec(`
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT UNIQUE NOT NULL COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'household',
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS restaurants(
  id INTEGER PRIMARY KEY,
  user_id INTEGER UNIQUE NOT NULL REFERENCES users(id),
  restaurant_name TEXT NOT NULL,
  address TEXT DEFAULT ''
);

CREATE TABLE IF NOT EXISTS households(
  id INTEGER PRIMARY KEY,
  user_id INTEGER UNIQUE NOT NULL REFERENCES users(id),
  household_name TEXT NOT NULL,
  address TEXT DEFAULT ''
);

CREATE TABLE IF NOT EXISTS inventories(
  id INTEGER PRIMARY KEY,
  user_id INTEGER UNIQUE NOT NULL REFERENCES users(id),
  owner_type TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS global_foods(
  id INTEGER PRIMARY KEY,
  name TEXT UNIQUE NOT NULL COLLATE NOCASE,
  category TEXT DEFAULT 'General',
  unit TEXT DEFAULT 'pcs',
  default_min_stock REAL DEFAULT 1,
  default_price REAL DEFAULT 0,
  barcode TEXT
);

CREATE TABLE IF NOT EXISTS foods(
  id INTEGER PRIMARY KEY,
  inventory_id INTEGER NOT NULL REFERENCES inventories(id),
  name TEXT NOT NULL COLLATE NOCASE,
  category TEXT DEFAULT 'General',
  unit TEXT DEFAULT 'pcs',
  min_stock REAL DEFAULT 1,
  unit_price REAL DEFAULT 0,
  barcode TEXT,
  UNIQUE(inventory_id, name)
);

CREATE TABLE IF NOT EXISTS suppliers(
  id INTEGER PRIMARY KEY,
  restaurant_id INTEGER NOT NULL REFERENCES restaurants(id),
  name TEXT NOT NULL,
  phone TEXT DEFAULT '',
  category TEXT DEFAULT 'General',
  address TEXT DEFAULT ''
);

CREATE TABLE IF NOT EXISTS purchases(
  id INTEGER PRIMARY KEY,
  inventory_id INTEGER NOT NULL REFERENCES inventories(id),
  food_id INTEGER NOT NULL REFERENCES foods(id),
  supplier_id INTEGER REFERENCES suppliers(id),
  qty REAL NOT NULL,
  unit_price REAL NOT NULL,
  total_cost REAL NOT NULL,
  expiry_date TEXT NOT NULL,
  purchased_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS food_batches(
  id INTEGER PRIMARY KEY,
  inventory_id INTEGER NOT NULL REFERENCES inventories(id),
  food_id INTEGER NOT NULL REFERENCES foods(id),
  purchase_id INTEGER REFERENCES purchases(id),
  qty REAL NOT NULL,
  unit_price REAL NOT NULL,
  purchase_date TEXT NOT NULL,
  expiry_date TEXT NOT NULL,
  storage_location TEXT NOT NULL DEFAULT 'Pantry / Shelf'
);

CREATE TABLE IF NOT EXISTS consumptions(
  id INTEGER PRIMARY KEY,
  inventory_id INTEGER NOT NULL REFERENCES inventories(id),
  food_id INTEGER NOT NULL,
  batch_id INTEGER,
  qty REAL NOT NULL,
  used_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS waste_records(
  id INTEGER PRIMARY KEY,
  inventory_id INTEGER NOT NULL REFERENCES inventories(id),
  food_id INTEGER NOT NULL,
  batch_id INTEGER,
  qty REAL NOT NULL,
  cost REAL NOT NULL,
  reason TEXT,
  wasted_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS donations(
  id INTEGER PRIMARY KEY,
  inventory_id INTEGER NOT NULL REFERENCES inventories(id),
  food_id INTEGER NOT NULL,
  qty REAL NOT NULL,
  value REAL NOT NULL,
  organization TEXT,
  donated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS members(
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  member_type TEXT NOT NULL,
  name TEXT NOT NULL,
  role_or_relation TEXT NOT NULL,
  contact_or_note TEXT DEFAULT ''
);

CREATE INDEX IF NOT EXISTS ix_batches_exp ON food_batches(expiry_date);
`);

// Seed default Admin & Common Food Database
if (!db.prepare("SELECT 1 FROM users WHERE role='admin'").get()) {
  const email = process.env.ADMIN_EMAIL || 'admin@foodwise.com';
  const pass = process.env.ADMIN_PASS || 'admin123';
  db.prepare('INSERT INTO users(name,email,password_hash,role,status) VALUES(?,?,?,?,?)')
    .run('System Admin', email, bcrypt.hashSync(pass, 10), 'admin', 'active');
}

if (!db.prepare("SELECT 1 FROM global_foods").get()) {
  const GF = [
    ['Milk', 'Dairy', 'L', 2, 90, '8901234567890'],
    ['Egg', 'Protein', 'pcs', 6, 14, '8901234500011'],
    ['Tomato', 'Vegetables', 'kg', 1, 60, '8901234500022'],
    ['Chicken', 'Meat', 'kg', 1, 220, '8901234500033'],
    ['Rice', 'Grains', 'kg', 5, 75, '8901234500044'],
    ['Onion', 'Vegetables', 'kg', 2, 50, '8901234500055'],
    ['Potato', 'Vegetables', 'kg', 2, 40, '8901234500066'],
    ['Bread', 'Bakery', 'pcs', 1, 50, '8901234500077']
  ];
  const ins = db.prepare('INSERT INTO global_foods(name,category,unit,default_min_stock,default_price,barcode) VALUES(?,?,?,?,?,?)');
  GF.forEach(r => ins.run(...r));
}

const ds = d => new Date(d.getTime() - d.getTimezoneOffset() * 6e4).toISOString().slice(0, 10);
const addDays = n => { const d = new Date(); d.setDate(d.getDate() + n); return ds(d); };
const today = () => addDays(0);
const httpErr = (status, error) => Object.assign(new Error(error), { status });
const num = (v, name) => { const n = Number(v); if (!Number.isFinite(n) || n < 0) throw httpErr(400, name + ' is invalid'); return n; };

function provisionUserEntities(userId, name, role) {
  if (role === 'restaurant') {
    db.prepare('INSERT OR IGNORE INTO restaurants(user_id, restaurant_name) VALUES(?,?)').run(userId, name);
    db.prepare('INSERT OR IGNORE INTO inventories(user_id, owner_type) VALUES(?,?)').run(userId, 'restaurant');
  } else if (role === 'household') {
    db.prepare('INSERT OR IGNORE INTO households(user_id, household_name) VALUES(?,?)').run(userId, name + "'s Household");
    db.prepare('INSERT OR IGNORE INTO inventories(user_id, owner_type) VALUES(?,?)').run(userId, 'household');
  }
}

function getContext(userId) {
  const inv = db.prepare('SELECT * FROM inventories WHERE user_id=?').get(userId);
  const rest = db.prepare('SELECT * FROM restaurants WHERE user_id=?').get(userId);
  const house = db.prepare('SELECT * FROM households WHERE user_id=?').get(userId);
  return { inv, rest, house };
}

const app = express();
app.use(express.json());

// ===== AUTH ROUTES =====
app.post('/api/auth/register', (req, res) => {
  const { name, email, password, role } = req.body || {};
  const cleanName = String(name || '').trim();
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!cleanName || !cleanEmail || !password) return res.status(400).json({ error: 'সব তথ্য পূরণ করুন' });
  const cleanRole = role === 'restaurant' ? 'restaurant' : 'household';

  if (db.prepare('SELECT id FROM users WHERE email=?').get(cleanEmail)) {
    return res.status(400).json({ error: 'এই Email দিয়ে আগেই অ্যাকাউন্ট খোলা আছে' });
  }

  const user = db.transaction(() => {
    const r = db.prepare('INSERT INTO users(name,email,password_hash,role,status) VALUES(?,?,?,?,?)')
      .run(cleanName, cleanEmail, bcrypt.hashSync(String(password), 10), cleanRole, 'active');
    const id = Number(r.lastInsertRowid);
    provisionUserEntities(id, cleanName, cleanRole);
    return { id, name: cleanName, email: cleanEmail, role: cleanRole };
  })();

  res.status(201).json({ token: jwt.sign(user, SECRET, { expiresIn: '7d' }), user });
});

app.post('/api/auth/login', (req, res) => {
  const { email, username, password } = req.body || {};
  let loginId = String(email || username || '').trim().toLowerCase();
  if (loginId === 'admin') loginId = 'admin@foodwise.com';

  const u = db.prepare('SELECT * FROM users WHERE email=?').get(loginId);
  if (!u || !bcrypt.compareSync(String(password || ''), u.password_hash)) {
    return res.status(401).json({ error: 'ভুল Email বা Password' });
  }
  if (u.status === 'disabled') {
    return res.status(403).json({ error: 'আপনার অ্যাকাউন্টটি Admin কর্তৃক নিষ্ক্রিয় (Disabled) করা হয়েছে' });
  }
  const user = { id: u.id, name: u.name, email: u.email, role: u.role };
  res.json({ token: jwt.sign(user, SECRET, { expiresIn: '7d' }), user });
});

// ===== AUTH MIDDLEWARE =====
app.use('/api', (req, res, next) => {
  try {
    const payload = jwt.verify((req.headers.authorization || '').replace('Bearer ', ''), SECRET);
    const u = db.prepare('SELECT id, name, email, role, status FROM users WHERE id=?').get(payload.id);
    if (!u || u.status === 'disabled') return res.status(401).json({ error: 'Account disabled or invalid' });
    req.user = u;
    next();
  } catch (e) {
    res.status(401).json({ error: 'Unauthorized' });
  }
});

app.get('/api/auth/me', (req, res) => res.json(req.user));

// ===== ADMIN ROUTES =====
function requireAdmin(req) {
  if (req.user.role !== 'admin') throw httpErr(403, 'Admin access required');
}

app.get('/api/admin/overview', (req, res) => {
  requireAdmin(req);
  const users = db.prepare('SELECT id, name, email, role, status, created_at FROM users ORDER BY id DESC').all();
  const households = db.prepare(`
    SELECT u.id, u.name, u.email, u.status, h.household_name,
      (SELECT COUNT(*) FROM food_batches fb JOIN inventories i ON fb.inventory_id=i.id WHERE i.user_id=u.id AND fb.qty>0) AS active_items,
      (SELECT COALESCE(SUM(w.cost),0) FROM waste_records w JOIN inventories i ON w.inventory_id=i.id WHERE i.user_id=u.id) AS waste_cost
    FROM users u LEFT JOIN households h ON h.user_id=u.id WHERE u.role='household' ORDER BY u.id DESC
  `).all();
  const restaurants = db.prepare(`
    SELECT u.id, u.name, u.email, u.status, r.restaurant_name,
      (SELECT COUNT(*) FROM food_batches fb JOIN inventories i ON fb.inventory_id=i.id WHERE i.user_id=u.id AND fb.qty>0) AS active_items,
      (SELECT COALESCE(SUM(w.cost),0) FROM waste_records w JOIN inventories i ON w.inventory_id=i.id WHERE i.user_id=u.id) AS waste_cost
    FROM users u LEFT JOIN restaurants r ON r.user_id=u.id WHERE u.role='restaurant' ORDER BY u.id DESC
  `).all();

  const stats = {
    total_users: users.length,
    total_households: households.length,
    total_restaurants: restaurants.length,
    total_food_items: db.prepare('SELECT COUNT(*) AS c FROM food_batches WHERE qty>0').get().c,
    total_food_waste: db.prepare('SELECT COALESCE(SUM(cost),0) AS s FROM waste_records').get().s
  };
  const wasteByType = db.prepare(`
    SELECT i.owner_type, COALESCE(SUM(w.cost),0) AS total_cost, COUNT(w.id) AS entries
    FROM inventories i LEFT JOIN waste_records w ON w.inventory_id=i.id GROUP BY i.owner_type
  `).all();

  res.json({ users, households, restaurants, stats, wasteByType });
});

app.post('/api/admin/users', (req, res) => {
  requireAdmin(req);
  const { name, email, password, role } = req.body || {};
  const cleanName = String(name || '').trim();
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!cleanName || !cleanEmail || !password) throw httpErr(400, 'সব তথ্য দিন');
  const validRole = ['admin', 'restaurant', 'household'].includes(role) ? role : 'household';
  if (db.prepare('SELECT id FROM users WHERE email=?').get(cleanEmail)) throw httpErr(400, 'Email আগেই ব্যবহৃত হয়েছে');

  db.transaction(() => {
    const r = db.prepare('INSERT INTO users(name,email,password_hash,role,status) VALUES(?,?,?,?,?)')
      .run(cleanName, cleanEmail, bcrypt.hashSync(String(password), 10), validRole, 'active');
    provisionUserEntities(Number(r.lastInsertRowid), cleanName, validRole);
  })();
  res.status(201).json({ ok: true });
});

app.put('/api/admin/users/:id', (req, res) => {
  requireAdmin(req);
  const uid = Number(req.params.id);
  const target = db.prepare('SELECT * FROM users WHERE id=?').get(uid);
  if (!target) throw httpErr(404, 'User not found');

  const { name, role, status } = req.body || {};
  // Prevent Admin from changing own role or disabling self
  if (uid === req.user.id) {
    if (role && role !== 'admin') throw httpErr(400, 'নিজের Admin Role পরিবর্তন করা যাবে না');
    if (status === 'disabled') throw httpErr(400, 'নিজের Admin অ্যাকাউন্ট Disable করা যাবে না');
  }

  const nextRole = ['admin', 'restaurant', 'household'].includes(role) ? role : target.role;
  const nextStatus = ['active', 'disabled'].includes(status) ? status : target.status;
  const nextName = String(name || target.name).trim();

  db.transaction(() => {
    db.prepare('UPDATE users SET name=?, role=?, status=? WHERE id=?').run(nextName, nextRole, nextStatus, uid);
    provisionUserEntities(uid, nextName, nextRole);
  })();
  res.json({ ok: true });
});

// Common Food Database (Admin)
app.get('/api/global-foods', (req, res) => {
  res.json(db.prepare('SELECT * FROM global_foods ORDER BY name').all());
});

app.post('/api/global-foods', (req, res) => {
  requireAdmin(req);
  const b = req.body || {}, name = String(b.name || '').trim();
  if (!name) throw httpErr(400, 'Food name is required');
  db.prepare(`INSERT INTO global_foods(name,category,unit,default_min_stock,default_price,barcode)
    VALUES(?,?,?,?,?,?) ON CONFLICT(name) DO UPDATE SET
    category=excluded.category, unit=excluded.unit, default_min_stock=excluded.default_min_stock,
    default_price=excluded.default_price, barcode=COALESCE(NULLIF(excluded.barcode,''),global_foods.barcode)`)
    .run(name, b.category || 'General', b.unit || 'pcs', num(b.default_min_stock || 1, 'min_stock'), num(b.default_price || 0, 'price'), b.barcode || '');
  res.status(201).json({ ok: true });
});

app.delete('/api/global-foods/:id', (req, res) => {
  requireAdmin(req);
  db.prepare('DELETE FROM global_foods WHERE id=?').run(req.params.id);
  res.json({ ok: true });
});

// Barcode Lookup (User Inventory -> Common Food DB -> OpenFoodFacts API)
app.get('/api/barcode/:code', async (req, res) => {
  const code = String(req.params.code || '').trim();
  if (!code) return res.json({ found: false });

  const ctx = getContext(req.user.id);
  if (ctx.inv) {
    const local = db.prepare('SELECT * FROM foods WHERE inventory_id=? AND barcode=?').get(ctx.inv.id, code);
    if (local) return res.json({ found: true, source: 'inventory', item: local });
  }
  const gf = db.prepare('SELECT * FROM global_foods WHERE barcode=?').get(code);
  if (gf) {
    return res.json({
      found: true, source: 'global_db',
      item: { name: gf.name, category: gf.category, unit: gf.unit, min_stock: gf.default_min_stock, unit_price: gf.default_price, barcode: gf.barcode }
    });
  }
  try {
    const r = await fetch(`https://world.openfoodfacts.org/api/v0/product/${encodeURIComponent(code)}.json`);
    const j = await r.json();
    if (j && j.status === 1 && j.product && j.product.product_name) {
      return res.json({
        found: true, source: 'openfoodfacts',
        item: { name: j.product.product_name, category: 'Packaged', unit: 'pcs', min_stock: 1, unit_price: 0, barcode: code }
      });
    }
  } catch (e) {}
  res.json({ found: false });
});

// ===== RESTAURANT & HOUSEHOLD INVENTORY ROUTES =====
function requireInv(req) {
  const ctx = getContext(req.user.id);
  if (!ctx.inv) throw httpErr(403, 'Inventory access is for Restaurant or Household accounts');
  return ctx;
}

app.get('/api/foods', (req, res) => {
  const { inv } = requireInv(req);
  res.json(db.prepare('SELECT * FROM foods WHERE inventory_id=? ORDER BY name').all(inv.id));
});

app.post('/api/foods', (req, res) => {
  const { inv } = requireInv(req);
  const b = req.body || {}, name = String(b.name || '').trim();
  if (!name) throw httpErr(400, 'name is required');

  // Also save verified item into Common Food Database if new
  db.prepare(`INSERT OR IGNORE INTO global_foods(name,category,unit,default_min_stock,default_price,barcode) VALUES(?,?,?,?,?,?)`)
    .run(name, b.category || 'General', b.unit || 'pcs', num(b.min_stock || 1, 'min_stock'), num(b.unit_price || 0, 'unit_price'), b.barcode || '');

  const ex = db.prepare('SELECT id FROM foods WHERE inventory_id=? AND name=?').get(inv.id, name);
  if (ex) {
    db.prepare("UPDATE foods SET category=COALESCE(?,category), unit=COALESCE(?,unit), min_stock=COALESCE(?,min_stock), unit_price=COALESCE(?,unit_price), barcode=COALESCE(NULLIF(?,''),barcode) WHERE id=?")
      .run(b.category ?? null, b.unit ?? null, b.min_stock ?? null, b.unit_price ?? null, b.barcode ?? null, ex.id);
    return res.json(db.prepare('SELECT * FROM foods WHERE id=?').get(ex.id));
  }
  const r = db.prepare('INSERT INTO foods(inventory_id,name,category,unit,min_stock,unit_price,barcode) VALUES(?,?,?,?,?,?,?)')
    .run(inv.id, name, b.category || 'General', b.unit || 'pcs', num(b.min_stock || 1, 'min_stock'), num(b.unit_price || 0, 'unit_price'), b.barcode || null);
  res.status(201).json(db.prepare('SELECT * FROM foods WHERE id=?').get(r.lastInsertRowid));
});

app.get('/api/inventory', (req, res) => {
  const { inv } = requireInv(req);
  res.json(db.prepare(`
    SELECT fb.id, fb.food_id, f.name, f.category, f.unit, f.min_stock AS min, fb.unit_price AS price,
           fb.qty, fb.purchase_date, fb.expiry_date AS exp, fb.storage_location, f.barcode AS code
    FROM food_batches fb JOIN foods f ON f.id=fb.food_id
    WHERE fb.inventory_id=? AND fb.qty>0
    ORDER BY fb.expiry_date, f.name
  `).all(inv.id));
});

app.put('/api/batches/:id', (req, res) => {
  const { inv } = requireInv(req);
  const b = db.prepare('SELECT * FROM food_batches WHERE id=? AND inventory_id=?').get(req.params.id, inv.id);
  if (!b) throw httpErr(404, 'Batch not found');
  const q = req.body.qty != null ? num(req.body.qty, 'qty') : b.qty;
  const e = req.body.expiry_date || b.expiry_date;
  const loc = req.body.storage_location || b.storage_location;
  db.prepare('UPDATE food_batches SET qty=?, expiry_date=?, storage_location=? WHERE id=?').run(q, e, loc, b.id);
  res.json({ ok: true });
});

app.delete('/api/batches/:id', (req, res) => {
  const { inv } = requireInv(req);
  db.prepare('DELETE FROM food_batches WHERE id=? AND inventory_id=?').run(req.params.id, inv.id);
  res.json({ ok: true });
});

app.get('/api/expiry-alerts', (req, res) => {
  const { inv } = requireInv(req), days = Number(req.query.days) || 3;
  const q = `SELECT fb.id, fb.food_id, f.name, f.unit, f.min_stock AS min, fb.qty, fb.expiry_date AS exp, fb.storage_location
             FROM food_batches fb JOIN foods f ON f.id=fb.food_id WHERE fb.inventory_id=? AND fb.qty>0 AND `;
  res.json({
    expired: db.prepare(q + 'fb.expiry_date < ? ORDER BY fb.expiry_date').all(inv.id, today()),
    expiring: db.prepare(q + 'fb.expiry_date >= ? AND fb.expiry_date <= ? ORDER BY fb.expiry_date').all(inv.id, today(), addDays(days)),
    low: db.prepare(`SELECT f.id, f.id AS food_id, f.name, f.unit, f.min_stock AS min, COALESCE(SUM(fb.qty),0) AS qty
      FROM foods f LEFT JOIN food_batches fb ON fb.food_id=f.id AND fb.qty>0
      WHERE f.inventory_id=? GROUP BY f.id HAVING qty <= f.min_stock ORDER BY f.name`).all(inv.id)
  });
});

// ---- Purchase & FoodBatch Creation ----
app.post('/api/purchases', (req, res) => {
  const { inv } = requireInv(req), b = req.body || {};
  const f = db.prepare('SELECT * FROM foods WHERE id=? AND inventory_id=?').get(b.food_id, inv.id);
  if (!f) throw httpErr(404, 'Food not found');
  const q = num(b.qty, 'qty'), p = num(b.unit_price ?? f.unit_price, 'unit_price');
  if (!q) throw httpErr(400, 'qty must be greater than 0');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(b.expiry_date || '')) throw httpErr(400, 'expiry_date must be YYYY-MM-DD');

  const validLocs = ['Fridge', 'Freezer', 'Pantry / Shelf'];
  const loc = validLocs.includes(b.storage_location) ? b.storage_location : 'Pantry / Shelf';
  const supId = b.supplier_id ? Number(b.supplier_id) : null;

  const id = db.transaction(() => {
    const pr = db.prepare('INSERT INTO purchases(inventory_id,food_id,supplier_id,qty,unit_price,total_cost,expiry_date,purchased_at) VALUES(?,?,?,?,?,?,?,?)')
      .run(inv.id, f.id, supId, q, p, q * p, b.expiry_date, today());
    return db.prepare('INSERT INTO food_batches(inventory_id,food_id,purchase_id,qty,unit_price,purchase_date,expiry_date,storage_location) VALUES(?,?,?,?,?,?,?,?)')
      .run(inv.id, f.id, pr.lastInsertRowid, q, p, today(), b.expiry_date, loc).lastInsertRowid;
  })();
  res.status(201).json({ batch_id: Number(id) });
});

app.get('/api/purchases', (req, res) => {
  const { inv } = requireInv(req);
  res.json(db.prepare(`
    SELECT p.*, f.name AS food_name, f.unit, s.name AS supplier_name
    FROM purchases p JOIN foods f ON f.id=p.food_id LEFT JOIN suppliers s ON s.id=p.supplier_id
    WHERE p.inventory_id=? ORDER BY p.id DESC LIMIT 200
  `).all(inv.id));
});

// ---- Consumption (FEFO) ----
app.post('/api/consumptions', (req, res) => {
  const { inv } = requireInv(req), { batch_id, food_id } = req.body || {}, q = num(req.body.qty, 'qty');
  if (!q) throw httpErr(400, 'qty must be greater than 0');
  const used = db.transaction(() => {
    const rows = batch_id ? db.prepare('SELECT * FROM food_batches WHERE id=? AND inventory_id=? AND qty>0').all(batch_id, inv.id)
      : food_id ? db.prepare('SELECT * FROM food_batches WHERE food_id=? AND inventory_id=? AND qty>0 ORDER BY expiry_date').all(food_id, inv.id)
      : (() => { throw httpErr(400, 'batch_id or food_id is required'); })();
    if (!rows.length) throw httpErr(404, 'No stock found');
    let left = q, total = 0;
    for (const b of rows) {
      if (left <= 0) break;
      const t = Math.min(left, b.qty);
      db.prepare('UPDATE food_batches SET qty=ROUND(qty-?,4) WHERE id=?').run(t, b.id);
      db.prepare('INSERT INTO consumptions(inventory_id,food_id,batch_id,qty,used_at) VALUES(?,?,?,?,?)').run(inv.id, b.food_id, b.id, t, today());
      left -= t; total += t;
    }
    return total;
  })();
  res.status(201).json({ consumed: used });
});

app.get('/api/consumptions', (req, res) => {
  const { inv } = requireInv(req);
  res.json(db.prepare(`SELECT c.id, f.name AS n, f.unit AS u, c.qty AS q, c.used_at AS d
    FROM consumptions c JOIN foods f ON f.id=c.food_id
    WHERE c.inventory_id=? AND c.used_at >= ? ORDER BY c.id DESC`).all(inv.id, addDays(-(Number(req.query.days) || 30))));
});

// ---- Waste & Analytics ----
app.post('/api/waste', (req, res) => {
  const { inv } = requireInv(req), b = db.prepare('SELECT * FROM food_batches WHERE id=? AND inventory_id=?').get((req.body || {}).batch_id, inv.id);
  if (!b || b.qty <= 0) throw httpErr(404, 'Batch not found');
  const q = Math.min(req.body.qty != null ? num(req.body.qty, 'qty') : b.qty, b.qty);
  db.transaction(() => {
    db.prepare('UPDATE food_batches SET qty=ROUND(qty-?,4) WHERE id=?').run(q, b.id);
    db.prepare('INSERT INTO waste_records(inventory_id,food_id,batch_id,qty,cost,reason,wasted_at) VALUES(?,?,?,?,?,?,?)')
      .run(inv.id, b.food_id, b.id, q, q * b.unit_price, req.body.reason || (b.expiry_date < today() ? 'Expired' : 'Spoiled / Damaged'), today());
  })();
  res.status(201).json({ wasted: q, cost: q * b.unit_price });
});

app.get('/api/waste/analytics', (req, res) => {
  const { inv } = requireInv(req);
  const t = db.prepare('SELECT COALESCE(SUM(cost),0) AS total, COUNT(*) AS count FROM waste_records WHERE inventory_id=?').get(inv.id);
  const monthPrefix = today().slice(0, 7);
  const monthly = db.prepare("SELECT COALESCE(SUM(cost),0) AS m FROM waste_records WHERE inventory_id=? AND substr(wasted_at,1,7)=?").get(inv.id, monthPrefix).m;
  res.json({
    total: t.total, count: t.count, monthly_cost: monthly,
    byFood: db.prepare('SELECT f.name, SUM(w.qty) AS qty, SUM(w.cost) AS cost FROM waste_records w JOIN foods f ON f.id=w.food_id WHERE w.inventory_id=? GROUP BY f.id ORDER BY cost DESC').all(inv.id),
    byMonth: db.prepare("SELECT substr(wasted_at,1,7) AS month, SUM(cost) AS cost FROM waste_records WHERE inventory_id=? GROUP BY month ORDER BY month").all(inv.id),
    entries: db.prepare('SELECT w.id, f.name AS n, f.unit AS u, w.qty AS q, w.cost AS c, w.wasted_at AS d, w.reason FROM waste_records w JOIN foods f ON f.id=w.food_id WHERE w.inventory_id=? ORDER BY w.id DESC').all(inv.id)
  });
});

// ---- Donation ----
app.post('/api/donations', (req, res) => {
  const { inv } = requireInv(req), b = db.prepare('SELECT * FROM food_batches WHERE id=? AND inventory_id=?').get((req.body || {}).batch_id, inv.id);
  if (!b || b.qty <= 0) throw httpErr(404, 'Batch not found');
  const q = Math.min(req.body.qty != null ? num(req.body.qty, 'qty') : b.qty, b.qty);
  db.transaction(() => {
    db.prepare('UPDATE food_batches SET qty=ROUND(qty-?,4) WHERE id=?').run(q, b.id);
    db.prepare('INSERT INTO donations(inventory_id,food_id,qty,value,organization,donated_at) VALUES(?,?,?,?,?,?)')
      .run(inv.id, b.food_id, q, q * b.unit_price, req.body.organization || 'Local Community', today());
  })();
  res.status(201).json({ donated: q });
});

app.get('/api/donations', (req, res) => {
  const { inv } = requireInv(req);
  res.json(db.prepare('SELECT d.id, f.name AS n, d.qty AS q, f.unit AS u, d.value AS c, d.donated_at AS d, d.organization FROM donations d JOIN foods f ON f.id=d.food_id WHERE d.inventory_id=? ORDER BY d.id DESC').all(inv.id));
});

// ---- Suppliers (Restaurant Manager Only) ----
app.get('/api/suppliers', (req, res) => {
  const { rest } = getContext(req.user.id);
  if (!rest) throw httpErr(403, 'Restaurant Manager access required');
  res.json(db.prepare('SELECT * FROM suppliers WHERE restaurant_id=? ORDER BY id DESC').all(rest.id));
});

app.post('/api/suppliers', (req, res) => {
  const { rest } = getContext(req.user.id);
  if (!rest) throw httpErr(403, 'Restaurant Manager access required');
  const { name, phone, category, address } = req.body || {};
  if (!String(name || '').trim()) throw httpErr(400, 'Supplier name is required');
  db.prepare('INSERT INTO suppliers(restaurant_id,name,phone,category,address) VALUES(?,?,?,?,?)')
    .run(rest.id, String(name).trim(), phone || '', category || 'General', address || '');
  res.status(201).json({ ok: true });
});

app.delete('/api/suppliers/:id', (req, res) => {
  const { rest } = getContext(req.user.id);
  if (!rest) throw httpErr(403, 'Restaurant Manager access required');
  db.prepare('DELETE FROM suppliers WHERE id=? AND restaurant_id=?').run(req.params.id, rest.id);
  res.json({ ok: true });
});

// ---- Staff List (Restaurant) & Family Member List (Household) ----
app.get('/api/members', (req, res) => {
  res.json(db.prepare('SELECT * FROM members WHERE user_id=? ORDER BY id DESC').all(req.user.id));
});

app.post('/api/members', (req, res) => {
  const { name, role_or_relation, contact_or_note } = req.body || {};
  if (!String(name || '').trim() || !String(role_or_relation || '').trim()) {
    throw httpErr(400, 'নাম এবং পদবি/সম্পর্ক দিন');
  }
  const type = req.user.role === 'restaurant' ? 'staff' : 'family';
  db.prepare('INSERT INTO members(user_id,member_type,name,role_or_relation,contact_or_note) VALUES(?,?,?,?,?)')
    .run(req.user.id, type, String(name).trim(), String(role_or_relation).trim(), contact_or_note || '');
  res.status(201).json({ ok: true });
});

app.delete('/api/members/:id', (req, res) => {
  db.prepare('DELETE FROM members WHERE id=? AND user_id=?').run(req.params.id, req.user.id);
  res.json({ ok: true });
});

// ---- Demo Data (Per User) ----
app.post('/api/seed', (req, res) => {
  const { inv } = requireInv(req);
  if (db.prepare('SELECT 1 FROM foods WHERE inventory_id=?').get(inv.id)) return res.json({ skipped: true });
  const F = [
    ['Milk', 'Dairy', 'L', 2, 90, 2, 6, '8901234567890', 'Fridge'],
    ['Egg', 'Protein', 'pcs', 6, 14, -1, 18, '8901234500011', 'Fridge'],
    ['Tomato', 'Vegetables', 'kg', 1, 60, 1, 2, '8901234500022', 'Fridge'],
    ['Chicken', 'Meat', 'kg', 1, 220, 2, 3, '8901234500033', 'Freezer'],
    ['Rice', 'Grains', 'kg', 5, 75, 180, 10, '8901234500044', 'Pantry / Shelf'],
    ['Onion', 'Vegetables', 'kg', 2, 50, 30, 5, '8901234500055', 'Pantry / Shelf']
  ];
  db.transaction(() => {
    F.forEach(([n, cat, u, m, p, d, q, code, loc], i) => {
      const id = db.prepare('INSERT INTO foods(inventory_id,name,category,unit,min_stock,unit_price,barcode) VALUES(?,?,?,?,?,?,?)')
        .run(inv.id, n, cat, u, m, p, code).lastInsertRowid;
      const pr = db.prepare('INSERT INTO purchases(inventory_id,food_id,qty,unit_price,total_cost,expiry_date,purchased_at) VALUES(?,?,?,?,?,?,?)')
        .run(inv.id, id, q, p, q * p, addDays(d), addDays(-3)).lastInsertRowid;
      db.prepare('INSERT INTO food_batches(inventory_id,food_id,purchase_id,qty,unit_price,purchase_date,expiry_date,storage_location) VALUES(?,?,?,?,?,?,?,?)')
        .run(inv.id, id, pr, q, p, addDays(-3), addDays(d), loc);
      for (let k = 1; k <= 7; k++) {
        db.prepare('INSERT INTO consumptions(inventory_id,food_id,qty,used_at) VALUES(?,?,?,?,?)')
          .run(inv.id, id, +(m * 0.35 * (0.7 + ((k + i) % 3) / 4)).toFixed(2), addDays(-k));
      }
    });
    [['Milk', 1, 90, 10], ['Tomato', 1.5, 90, 4]].forEach(([n, q, c, ago]) =>
      db.prepare('INSERT INTO waste_records(inventory_id,food_id,qty,cost,reason,wasted_at) SELECT ?,id,?,?,?,? FROM foods WHERE inventory_id=? AND name=?')
        .run(inv.id, q, c, 'Expired', addDays(-ago), inv.id, n));
  })();
  res.status(201).json({ seeded: true });
});

app.use(express.static(path.join(__dirname, 'public')));
app.use((err, req, res, next) => { if (!err.status) console.error(err); res.status(err.status || 500).json({ error: err.status ? err.message : 'Server error' }); });
app.listen(PORT, () => console.log(`FoodWise running on http://localhost:${PORT}`));
