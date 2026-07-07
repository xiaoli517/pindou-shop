const express = require('express');
const bodyParser = require('body-parser');
const cors = require('cors');
const Database = require('better-sqlite3');
const path = require('path');

const app = express();
const db = new Database('./shop.db');

app.use(cors());
app.use(bodyParser.json());
app.use(express.static(path.join(__dirname, 'public')));

// ========== 数据库初始化 ==========
db.exec(`
  CREATE TABLE IF NOT EXISTS staff (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE,
    password TEXT,
    role TEXT DEFAULT 'cashier',
    create_time DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  
  CREATE TABLE IF NOT EXISTS seats (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    seat_name TEXT,
    status TEXT DEFAULT 'idle',
    current_order_id INTEGER,
    price_per_min REAL DEFAULT 1
  );
  
  CREATE TABLE IF NOT EXISTS members (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT,
    phone TEXT UNIQUE,
    level TEXT DEFAULT '普通会员',
    balance REAL DEFAULT 0,
    points INTEGER DEFAULT 0,
    total_consume REAL DEFAULT 0,
    create_time DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  
  CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    seat_id INTEGER,
    seat_name TEXT,
    member_id INTEGER,
    member_phone TEXT,
    start_time DATETIME,
    end_time DATETIME,
    duration INTEGER,
    total_amount REAL,
    pay_type TEXT,
    status TEXT DEFAULT 'ongoing',
    create_time DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  
  CREATE TABLE IF NOT EXISTS groupon_packages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT,
    price REAL,
    description TEXT,
    status TEXT DEFAULT 'on'
  );
  
  CREATE TABLE IF NOT EXISTS groupon_codes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code TEXT UNIQUE,
    package_id INTEGER,
    package_name TEXT,
    buyer_phone TEXT,
    status TEXT DEFAULT 'unused',
    verify_time DATETIME,
    create_time DATETIME DEFAULT CURRENT_TIMESTAMP
  );
`);

// 初始化默认数据
const adminExist = db.prepare('SELECT id FROM staff WHERE username = ?').get('admin');
if (!adminExist) {
  db.prepare('INSERT INTO staff (username, password, role) VALUES (?, ?, ?)').run('admin', '123456', 'admin');
  db.prepare('INSERT INTO staff (username, password, role) VALUES (?, ?, ?)').run('cashier', '123456', 'cashier');
}

const seatCount = db.prepare('SELECT COUNT(*) as count FROM seats').get().count;
if (seatCount === 0) {
  ['A1','A2','A3','A4','B1','B2','B3','B4'].forEach(s => {
    db.prepare('INSERT INTO seats (seat_name) VALUES (?)').run(s);
  });
}

const pkgCount = db.prepare('SELECT COUNT(*) as count FROM groupon_packages').get().count;
if (pkgCount === 0) {
  db.prepare('INSERT INTO groupon_packages (name, price, description) VALUES (?, ?, ?)').run('单人基础套餐', 29.9, '含60分钟DIY体验+基础材料');
  db.prepare('INSERT INTO groupon_packages (name, price, description) VALUES (?, ?, ?)').run('双人进阶套餐', 49.9, '含120分钟双人体验+进阶材料包');
  db.prepare('INSERT INTO groupon_packages (name, price, description) VALUES (?, ?, ?)').run('亲子豪华套餐', 69.9, '含180分钟亲子体验+豪华材料包');
}

// ========== 通用工具接口 ==========
app.get('/api/health', (req, res) => {
  res.json({ success: true, msg: '系统运行正常' });
});

// ========== 登录接口 ==========
app.post('/api/login', (req, res) => {
  const { username, password } = req.body;
  const staff = db.prepare('SELECT id, username, role FROM staff WHERE username = ? AND password = ?').get(username, password);
  if (staff) res.json({ success: true, data: staff });
  else res.json({ success: false, msg: '账号密码错误' });
});

// ========== 台位接口 ==========
app.get('/api/seats', (req, res) => {
  const seats = db.prepare('SELECT * FROM seats').all();
  res.json({ success: true, data: seats });
});

app.post('/api/seats/open', (req, res) => {
  const { seatId, memberPhone } = req.body;
  const seat = db.prepare('SELECT * FROM seats WHERE id = ?').get(seatId);
  if (seat.status !== 'idle') return res.json({ success: false, msg: '台位已占用' });
  
  let memberId = null;
  if (memberPhone) {
    const member = db.prepare('SELECT id FROM members WHERE phone = ?').get(memberPhone);
    if (member) memberId = member.id;
  }
  
  const orderId = db.prepare(`
    INSERT INTO orders (seat_id, seat_name, member_id, member_phone, start_time, status)
    VALUES (?, ?, ?, ?, datetime('now', 'localtime'), 'ongoing')
  `).run(seatId, seat.seat_name, memberId, memberPhone || null).lastInsertRowid;
  
  db.prepare('UPDATE seats SET status = ?, current_order_id = ? WHERE id = ?').run('using', orderId, seatId);
  res.json({ success: true, orderId });
});

app.post('/api/seats/close', (req, res) => {
  const { seatId, payType, useBalance } = req.body;
  const seat = db.prepare('SELECT * FROM seats WHERE id = ?').get(seatId);
  if (!seat.current_order_id) return res.json({ success: false, msg: '无效订单' });
  
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(seat.current_order_id);
  const duration = Math.max(1, Math.floor((Date.now() - new Date(order.start_time).getTime()) / 60000));
  const totalAmount = Math.max(duration * seat.price_per_min, 5);
  
  if (useBalance && order.member_id) {
    const member = db.prepare('SELECT * FROM members WHERE id = ?').get(order.member_id);
    if (!member) return res.json({ success: false, msg: '会员不存在' });
    if (member.balance < totalAmount) return res.json({ success: false, msg: '余额不足' });
    db.prepare('UPDATE members SET balance = balance - ?, total_consume = total_consume + ?, points = points + ? WHERE id = ?')
      .run(totalAmount, totalAmount, Math.floor(totalAmount), order.member_id);
  } else if (order.member_id) {
    db.prepare('UPDATE members SET total_consume = total_consume + ?, points = points + ? WHERE id = ?')
      .run(totalAmount, Math.floor(totalAmount), order.member_id);
  }
  
  db.prepare(`
    UPDATE orders 
    SET end_time = datetime('now', 'localtime'), duration = ?, total_amount = ?, pay_type = ?, status = 'completed'
    WHERE id = ?
  `).run(duration, totalAmount, payType, order.id);
  
  db.prepare('UPDATE seats SET status = ?, current_order_id = NULL WHERE id = ?').run('idle', seatId);
  res.json({ success: true, data: { duration, totalAmount } });
});

// ========== 会员接口（管理端+用户端共用） ==========
app.get('/api/members', (req, res) => {
  const keyword = req.query.keyword || '';
  const members = db.prepare(`
    SELECT * FROM members 
    WHERE name LIKE ? OR phone LIKE ?
    ORDER BY create_time DESC
  `).all(`%${keyword}%`, `%${keyword}%`);
  res.json({ success: true, data: members });
});

// 用户端：会员自助查询
app.get('/api/member/info', (req, res) => {
  const { phone } = req.query;
  const member = db.prepare('SELECT id, name, phone, level, balance, points, total_consume, create_time FROM members WHERE phone = ?').get(phone);
  if (!member) return res.json({ success: false, msg: '未找到该会员' });
  res.json({ success: true, data: member });
});

// 用户端：会员注册
app.post('/api/member/register', (req, res) => {
  const { name, phone } = req.body;
  if (!name || !phone) return res.json({ success: false, msg: '请填写完整信息' });
  try {
    db.prepare('INSERT INTO members (name, phone) VALUES (?, ?)').run(name, phone);
    res.json({ success: true, msg: '注册成功' });
  } catch (e) {
    res.json({ success: false, msg: '该手机号已注册' });
  }
});

// 管理端：新增会员
app.post('/api/members/add', (req, res) => {
  const { name, phone } = req.body;
  try {
    db.prepare('INSERT INTO members (name, phone) VALUES (?, ?)').run(name, phone);
    res.json({ success: true });
  } catch (e) {
    res.json({ success: false, msg: '该手机号已注册' });
  }
});

// 会员充值
app.post('/api/members/recharge', (req, res) => {
  const { id, amount, gift } = req.body;
  db.prepare('UPDATE members SET balance = balance + ? WHERE id = ?').run(Number(amount) + Number(gift || 0), id);
  res.json({ success: true });
});

// 用户端：我的消费记录
app.get('/api/member/orders', (req, res) => {
  const { phone } = req.query;
  const orders = db.prepare(`
    SELECT seat_name, duration, total_amount, pay_type, end_time as time
    FROM orders 
    WHERE member_phone = ? AND status = 'completed'
    ORDER BY create_time DESC
    LIMIT 20
  `).all(phone);
  res.json({ success: true, data: orders });
});

// ========== 团购接口 ==========
// 用户端：获取团购套餐列表
app.get('/api/groupon/packages', (req, res) => {
  const packages = db.prepare('SELECT * FROM groupon_packages WHERE status = ?').all('on');
  res.json({ success: true, data: packages });
});

// 团购核销
app.post('/api/groupon/verify', (req, res) => {
  const { code } = req.body;
  const coupon = db.prepare('SELECT * FROM groupon_codes WHERE code = ?').get(code);
  if (!coupon) return res.json({ success: false, msg: '券码不存在' });
  if (coupon.status === 'used') return res.json({ success: false, msg: '该券已核销' });
  
  db.prepare(`
    UPDATE groupon_codes 
    SET status = 'used', verify_time = datetime('now', 'localtime') 
    WHERE code = ?
  `).run(code);
  res.json({ success: true, data: coupon });
});

// 管理端：添加团购券码
app.post('/api/groupon/add', (req, res) => {
  const { code, packageId, packageName } = req.body;
  try {
    db.prepare('INSERT INTO groupon_codes (code, package_id, package_name) VALUES (?, ?, ?)').run(code, packageId, packageName);
    res.json({ success: true });
  } catch (e) {
    res.json({ success: false, msg: '券码已存在' });
  }
});

// 核销记录
app.get('/api/groupon/records', (req, res) => {
  const records = db.prepare('SELECT * FROM groupon_codes ORDER BY create_time DESC LIMIT 50').all();
  res.json({ success: true, data: records });
});

// ========== 数据统计 ==========
app.get('/api/stats', (req, res) => {
  const today = db.prepare(`
    SELECT 
      COUNT(*) as orderCount,
      SUM(total_amount) as totalRevenue
    FROM orders 
    WHERE DATE(create_time) = DATE('now', 'localtime') AND status = 'completed'
  `).get();
  
  const memberCount = db.prepare('SELECT COUNT(*) as count FROM members').get().count;
  const usingSeats = db.prepare('SELECT COUNT(*) as count FROM seats WHERE status = ?').get('using').count;
  
  res.json({
    success: true,
    data: {
      todayOrder: today.orderCount || 0,
      todayRevenue: today.totalRevenue || 0,
      memberCount,
      usingSeats
    }
  });
});

// 订单列表
app.get('/api/orders', (req, res) => {
  const orders = db.prepare('SELECT * FROM orders WHERE status = ? ORDER BY create_time DESC LIMIT 50').all('completed');
  res.json({ success: true, data: orders });
});

// 启动服务
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`拼豆店双端系统已启动`);
  console.log(`顾客端：http://localhost:${PORT}/`);
  console.log(`收银端：http://localhost:${PORT}/cashier.html`);
  console.log(`管理端：http://localhost:${PORT}/admin.html`);
  console.log(`默认管理员：admin / 123456`);
});