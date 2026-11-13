// Student PUV Reservation System: backend v0.2 (Express + MySQL + Socket.IO)
const express = require('express'), http = require('http'), cors = require('cors'), mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs'), jwt = require('jsonwebtoken'), { Server } = require('socket.io');
const SECRET = process.env.JWT_SECRET || 'dev-secret-change-me', SPEED_KMH = 25; // assumptions; ETA uses average speed
// Online hosting: reads the usual DB_* variables, or the MYSQL* variables that Railway provides. PORT is set by the host.
const E = process.env;
const pool = mysql.createPool({ host: E.DB_HOST || E.MYSQLHOST || 'localhost', port: +(E.DB_PORT || E.MYSQLPORT || 3306), user: E.DB_USER || E.MYSQLUSER || 'root',
  password: E.DB_PASS || E.MYSQLPASSWORD || '', database: E.DB_NAME || E.MYSQLDATABASE || 'puv_reservation' });
pool.pool.on('connection', c => c.query(`SET time_zone = '${E.TZ_OFFSET || '+08:00'}'`)); // a hosted database runs on UTC: keep "today", departure times and the 10-minute hold on Philippine time
const q = async (sql, p = []) => (await pool.query(sql, p))[0];
const app = express(); app.use(cors()); app.use(express.json());
const server = http.createServer(app), io = new Server(server, { cors: { origin: '*' } });

// ---- Sprint 4 rules: discount verification, 10-minute seat hold, daily trips -----------------------------------
const VTYPES = ['Jeepney', 'UV Express', 'Bus']; // the seat map in the app is drawn from the vehicle's type + seat count
const HOLD_SEC = 600; // an unpaid ("Reserved") seat is held for 10 minutes, then released
// ONE place for the fare rules (Admin > Settings). Stored in the `settings` table, cached here, and sent to every app screen. Nothing else in the code holds a copy.
const SET_DEFAULT = { student_discount: 20, senior_discount: 20, min_fare: 10, base_km: 4, per_km: 2, rounding: 'ceil' }; // percent, percent, pesos (minimum fare), km it covers, pesos per extra km, ceil | nearest | none
const SET = { ...SET_DEFAULT };
const roundFare = x => { const v = +x.toFixed(6); return SET.rounding === 'none' ? Math.round(v * 100) / 100 : SET.rounding === 'nearest' ? Math.round(v) : Math.ceil(v); }; // toFixed(6) first: tiny floating-point noise (e.g. 28.000000000000004) must never push a whole-peso fare up by one
const regularFare = km => SET.min_fare + Math.max(0, Math.floor(+km.toFixed(6) - SET.base_km)) * SET.per_km; // the minimum fare covers the first base_km; every further FULL kilometre passed adds per_km
const fareOf = (km, rate) => roundFare(regularFare(km) * (1 - rate)); // km = distance the passenger travels, rate = discount as a fraction. The discount applies to the whole fare, minimum fare included.
const rateOf = async id => ((await q('SELECT discount_status FROM users WHERE id=?', [id]))[0] || {}).discount_status === 'approved' ? SET.student_discount / 100 : 0; // the student discount applies ONLY to admin-approved students
const SCHOOL_DOMAINS = (E.SCHOOL_EMAIL_DOMAINS || 'mdci.edu.ph,mdc.edu.ph').toLowerCase().split(',').map(x => x.trim()).filter(Boolean); // a school email is only RECOMMENDED: the admin sees a 'School email' tag on discount requests (change with the SCHOOL_EMAIL_DOMAINS variable)
const isSchoolEmail = e => SCHOOL_DOMAINS.some(d => String(e || '').trim().toLowerCase().endsWith('@' + d));
async function ensureSchema() { // adds what this version needs to an existing database, so no re-import is needed
  await q(`CREATE TABLE IF NOT EXISTS settings (k VARCHAR(40) PRIMARY KEY, v VARCHAR(40) NOT NULL)`);
  for (const t of ['routes', 'vehicles']) { // active=0 means "removed": hidden everywhere, but old bookings keep their records
    const [c] = await q(`SELECT 1 AS x FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME='active'`, [t]);
    if (!c) await q(`ALTER TABLE ${t} ADD COLUMN active TINYINT NOT NULL DEFAULT 1`);
  }
  const has = async (tb, col) => (await q(`SELECT 1 AS x FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME=?`, [tb, col])).length > 0;
  if (!(await has('vehicles', 'vehicle_type'))) { // seat layout depends on the vehicle type; existing vehicles take the type of the first route they are approved for
    await q(`ALTER TABLE vehicles ADD COLUMN vehicle_type VARCHAR(30) NOT NULL DEFAULT 'Jeepney'`);
    await q(`UPDATE vehicles v SET vehicle_type=COALESCE((SELECT r.vehicle_type FROM vehicle_routes vr JOIN routes r ON r.id=vr.route_id WHERE vr.vehicle_id=v.id LIMIT 1),'Jeepney')`);
  }
  if (!(await has('users', 'active'))) await q(`ALTER TABLE users ADD COLUMN active TINYINT NOT NULL DEFAULT 1`);
  await q(`CREATE TABLE IF NOT EXISTS password_resets (id INT AUTO_INCREMENT PRIMARY KEY, user_id INT NOT NULL, token_hash CHAR(64) NOT NULL, expires_at DATETIME NOT NULL, used TINYINT NOT NULL DEFAULT 0, FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE)`);
  for (const [tb, col, def] of [['reservations', 'disc_rate', 'DECIMAL(3,2) NOT NULL DEFAULT 0'], ['reservations', 'board_km', 'DOUBLE NULL'], ['reservations', 'drop_km', 'DOUBLE NULL'], ['payments', 'refund', 'DECIMAL(6,2) NOT NULL DEFAULT 0']])
    if (!(await has(tb, col))) await q(`ALTER TABLE ${tb} ADD COLUMN ${col} ${def}`); // distance-based fares: where the passenger boarded / got off, their discount rate, and any prepaid amount to give back
  for (const [k, v] of Object.entries(SET_DEFAULT)) await q('INSERT IGNORE INTO settings(k,v) VALUES(?,?)', [k, String(v)]);
  for (const r of await q('SELECT k, v FROM settings')) if (r.k in SET_DEFAULT) SET[r.k] = typeof SET_DEFAULT[r.k] === 'number' ? +r.v : r.v;
}
async function expireUnpaid() { // frees every seat reserved but not paid within HOLD_SEC. Also called before seat/trip/payment lookups, so a stale hold can never block a seat.
  const rows = await q(`SELECT id, trip_id FROM reservations WHERE status='Reserved' AND created_at <= NOW() - INTERVAL ? SECOND`, [HOLD_SEC]);
  if (!rows.length) return;
  const ids = rows.map(r => r.id);
  await q(`UPDATE reservations SET status='Cancelled', cancel_reason='expired' WHERE id IN (?) AND status='Reserved'`, [ids]);
  await q(`UPDATE payments SET status='Expired' WHERE reservation_id IN (?) AND status='Pending'`, [ids]);
  [...new Set(rows.map(r => r.trip_id))].forEach(t => io.to('trip:' + t).emit('seats', { tripId: t }));
}
async function generateToday() { // DAILY TRIP RESET: yesterday's trips are closed and every active schedule gets a fresh trip for today. UNIQUE(schedule_id, trip_date) makes repeating this harmless.
  await q(`UPDATE trips SET status='Ended' WHERE trip_date < CURDATE() AND status<>'Ended'`); // also un-sticks a vehicle whose crew forgot to end yesterday's trip
  const r = await q(`INSERT IGNORE INTO trips(schedule_id,route_id,vehicle_id,depart_time,trip_date) SELECT s.id,s.route_id,s.vehicle_id,s.depart_time,CURDATE() FROM schedules s JOIN routes r ON r.id=s.route_id JOIN vehicles v ON v.id=s.vehicle_id WHERE s.active=1 AND r.active=1 AND v.active=1`);
  if (r.affectedRows) io.emit('trips', {});
}

const sign = u => ({ token: jwt.sign({ id: u.id, role: u.role, name: u.name }, SECRET, { expiresIn: '12h' }), user: { id: u.id, name: u.name, role: u.role } });
const auth = role => async (req, res, next) => {
  try { req.user = jwt.verify((req.headers.authorization || '').replace('Bearer ', ''), SECRET);
    if (role && ![].concat(role).includes(req.user.role)) return res.status(403).json({ error: 'Not allowed' });
    if (req.user.role !== 'student') { const [a] = await q('SELECT active FROM users WHERE id=?', [req.user.id]); if (!a || !a.active) return res.status(401).json({ error: 'This account is deactivated.' }); } // deactivated crew cannot keep using an old login
    next();
  } catch { res.status(401).json({ error: 'Please log in again' }); }
};
const crew = auth(['driver', 'conductor']); // drivers AND conductors of a vehicle can use the crew functions
const wrap = fn => (req, res) => fn(req, res).catch(e => { console.error(e); res.status(500).json({ error: 'Server error' }); });
const km = (lat1, lng1, lat2, lng2) => { const r = x => x * Math.PI / 180, a = Math.sin(r(lat2 - lat1) / 2) ** 2 +
  Math.cos(r(lat1)) * Math.cos(r(lat2)) * Math.sin(r(lng2 - lng1) / 2) ** 2; return 12742 * Math.asin(Math.sqrt(a)); };

// Road geometry: the server asks the free OSRM demo server ONCE per route (policy: non-commercial, max 1 request/second),
// saves it to route-cache.json, and serves it from there. Students' phones never call OSRM, so usage stays tiny.
const fs = require('fs'), CACHE = __dirname + '/route-cache.json', rk = (a, b, c, d) => `${a},${b},${c},${d}`, sleep = ms => new Promise(r => setTimeout(r, ms));
const pathKm = p => p.reduce((s, c, i) => i ? s + km(p[i - 1][0], p[i - 1][1], c[0], c[1]) : 0, 0);
const pathOf = r => roads[rk(r.origin_lat, r.origin_lng, r.dest_lat, r.dest_lng)] || Array.from({ length: 101 }, (_, i) => [r.origin_lat + (r.dest_lat - r.origin_lat) * i / 100, r.origin_lng + (r.dest_lng - r.origin_lng) * i / 100]); // straight line until the road is cached
const along = (path, lat, lng) => { let bd = 1e9, tt = 0, at = 0, total = 0; // nearest point on the road: km from the start, km off the road, total km
  path.forEach((p, i) => { if (i) tt += km(path[i - 1][0], path[i - 1][1], p[0], p[1]); const d = km(lat, lng, p[0], p[1]); if (d < bd) { bd = d; at = tt; } total = tt; });
  return { km: at, off: bd, total }; };
const routeKm = r => pathKm(pathOf(r)); // length of a whole route along its road (straight line until the road is cached)
let roads = {}; try { roads = JSON.parse(fs.readFileSync(CACHE, 'utf8')); } catch {}
async function warmRoads() {
  for (const r of await q('SELECT origin_lat, origin_lng, dest_lat, dest_lng FROM routes')) {
    const key = rk(r.origin_lat, r.origin_lng, r.dest_lat, r.dest_lng); if (roads[key]) continue;
    try {
      const res = await fetch(`https://router.project-osrm.org/route/v1/driving/${r.origin_lng},${r.origin_lat};${r.dest_lng},${r.dest_lat}?overview=full&geometries=geojson`, { headers: { 'User-Agent': 'student-puv-reservation-thesis/0.4' } });
      const j = await res.json(); if (j.code !== 'Ok') throw new Error(j.code);
      const pts = j.routes[0].geometry.coordinates.map(([lng, lat]) => [+lat.toFixed(5), +lng.toFixed(5)]), step = Math.max(1, Math.ceil(pts.length / 600));
      roads[key] = pts.filter((_, i) => i % step === 0 || i === pts.length - 1); fs.writeFileSync(CACHE, JSON.stringify(roads)); console.log('Road route saved for', key);
    } catch (e) { console.log('Road routing unavailable (straight line used for now):', e.message); }
    await sleep(1500);
  }
}

// 1.0 Accounts
app.post('/api/register', wrap(async (req, res) => {
  const { name, email, pass } = req.body;
  if (!name || !email || !pass || pass.length < 4) return res.status(400).json({ error: 'Fill all fields (password: 4+ characters).' });
  if ((await q('SELECT id FROM users WHERE email=?', [email])).length) return res.status(409).json({ error: 'Email already registered.' });
  const r = await q('INSERT INTO users(name,email,password_hash) VALUES(?,?,?)', [name, email, await bcrypt.hash(pass, 10)]);
  res.json(sign({ id: r.insertId, name, role: 'student' }));
}));
app.post('/api/login', wrap(async (req, res) => {
  const [u] = await q('SELECT * FROM users WHERE email=?', [req.body.email]);
  if (!u || !(await bcrypt.compare(req.body.pass || '', u.password_hash))) return res.status(401).json({ error: 'Wrong email or password.' });
  if (!u.active) return res.status(403).json({ error: 'This account is deactivated. Contact the administrator.' });
  res.json(sign(u));
}));

// Password reset: nobody (not even the admin) ever chooses or sees another person's password. A single-use code, valid 30 minutes and stored only as a hash, is "emailed".
// There is no mail server in this project, so the email is printed in the server console (DEMO EMAIL). A real deployment would send it with SMTP and rate-limit /api/reset.
async function issueCode(userId) {
  await q('UPDATE password_resets SET used=1 WHERE user_id=?', [userId]); // older codes stop working
  const code = crypto.randomBytes(6).toString('hex').toUpperCase().match(/.{4}/g).join('-');
  await q('INSERT INTO password_resets(user_id,token_hash,expires_at) VALUES(?,?,NOW() + INTERVAL 30 MINUTE)', [userId, crypto.createHash('sha256').update(code).digest('hex')]);
  return code;
}
const demoMail = (to, subject, code) => console.log(`\n[DEMO EMAIL] To: ${to}\n  Subject: ${subject}\n  Code: ${code}  (valid 30 minutes, single use)\n`);
app.post('/api/forgot', wrap(async (req, res) => { // always the same answer, so nobody can test which emails exist
  const [u] = await q('SELECT id, email FROM users WHERE email=? AND active=1', [String(req.body.email || '')]);
  if (u) demoMail(u.email, 'Reset your password', await issueCode(u.id));
  res.json({ ok: true });
}));
app.post('/api/reset', wrap(async (req, res) => {
  const { email, code, pass } = req.body; if (!pass || pass.length < 4) return res.status(400).json({ error: 'Password: 4+ characters.' });
  const [u] = await q('SELECT id FROM users WHERE email=?', [String(email || '')]);
  const [tk] = u ? await q('SELECT id FROM password_resets WHERE user_id=? AND token_hash=? AND used=0 AND expires_at > NOW()', [u.id, crypto.createHash('sha256').update(String(code || '').trim().toUpperCase()).digest('hex')]) : [];
  if (!tk) return res.status(400).json({ error: 'Invalid or expired code.' });
  await q('UPDATE users SET password_hash=? WHERE id=?', [await bcrypt.hash(pass, 10), u.id]); await q('UPDATE password_resets SET used=1 WHERE user_id=?', [u.id]); res.json({ ok: true });
}));

// 1.1 Student discount: NOT automatic. The student applies with school + student ID number, the admin approves (see /api/admin/discounts).
app.get('/api/me', auth(), wrap(async (req, res) => { const [u] = await q('SELECT discount_status, school, student_id_no FROM users WHERE id=?', [req.user.id]); res.json({ ...u, discount_pct: SET.student_discount }); }));
app.get('/api/settings', auth(), (_, res) => res.json(SET)); // read by every screen that shows or calculates a fare
app.post('/api/me/password', auth(), wrap(async (req, res) => {
  const [u] = await q('SELECT password_hash FROM users WHERE id=?', [req.user.id]), pass = String(req.body.pass || '');
  if (!u || !(await bcrypt.compare(String(req.body.old || ''), u.password_hash))) return res.status(400).json({ error: 'Your current password is wrong.' });
  if (pass.length < 4) return res.status(400).json({ error: 'New password: 4+ characters.' });
  await q('UPDATE users SET password_hash=? WHERE id=?', [await bcrypt.hash(pass, 10), req.user.id]); res.json({ ok: true });
}));
app.post('/api/discount/apply', auth('student'), wrap(async (req, res) => {
  const school = String(req.body.school || '').trim().slice(0, 100), sid = String(req.body.studentId || '').trim().slice(0, 40);
  if (!school || !sid) return res.status(400).json({ error: 'Enter your school and your student ID number.' });
  const [me] = await q('SELECT discount_status FROM users WHERE id=?', [req.user.id]);
  if (['pending', 'approved'].includes(me.discount_status)) return res.status(409).json({ error: 'You already have an application on file.' });
  if ((await q(`SELECT id FROM users WHERE id<>? AND LOWER(school)=LOWER(?) AND student_id_no=? AND discount_status IN ('pending','approved')`, [req.user.id, school, sid])).length)
    return res.status(409).json({ error: 'That student ID is already used by another account.' });
  await q(`UPDATE users SET discount_status='pending', school=?, student_id_no=? WHERE id=?`, [school, sid, req.user.id]); res.json({ ok: true });
}));

// 2.0 Routes, trips, availability, fare
app.get('/api/routes', auth(), wrap(async (req, res) => { const rate = await rateOf(req.user.id); // student_fare = price for an approved student, my_fare = what THIS user pays
  res.json((await q(`SELECT id, origin, destination, vehicle_type, fare, origin_lat, origin_lng, dest_lat, dest_lng FROM routes WHERE active=1`)).map(r => ({ ...r, km: +routeKm(r).toFixed(1), fare: fareOf(routeKm(r), 0), student_fare: fareOf(routeKm(r), SET.student_discount / 100), my_fare: fareOf(routeKm(r), rate), discount: rate, path: roads[rk(r.origin_lat, r.origin_lng, r.dest_lat, r.dest_lng)] || null }))); }));
app.get('/api/routes/:id/trips', auth(), wrap(async (req, res) => { await expireUnpaid(); res.json(await q(
  `SELECT t.id, t.depart_time, t.status, v.capacity, (SELECT COUNT(*) FROM reservations r WHERE r.trip_id=t.id AND r.status IN ('Reserved','Paid','Boarded')) AS taken
   FROM trips t JOIN vehicles v ON v.id=t.vehicle_id WHERE t.route_id=? AND t.trip_date=CURDATE() AND NOT (t.on_demand=1 AND t.status='Ended') ORDER BY t.depart_time`, [req.params.id])); }));
app.get('/api/trips/:id/seats', auth(), wrap(async (req, res) => {
  await expireUnpaid();
  const [t] = await q('SELECT v.capacity, v.vehicle_type FROM trips t JOIN vehicles v ON v.id=t.vehicle_id WHERE t.id=?', [req.params.id]);
  const taken = (await q(`SELECT seat_no FROM reservations WHERE trip_id=? AND status IN ('Reserved','Paid','Boarded')`, [req.params.id])).map(r => r.seat_no);
  res.json({ capacity: t.capacity, type: t.vehicle_type, taken });
}));

// 3.0 Reservations (fare computed on the server, never trusted from the client)
app.post('/api/reservations', auth('student'), wrap(async (req, res) => {
  const { tripId, seat } = req.body, pickup = req.body.pickup;
  await expireUnpaid(); const rate = await rateOf(req.user.id); // an expired hold must not block the seat; only an approved student gets the discount
  const [t] = await q(`SELECT t.status, v.capacity, r.origin_lat, r.origin_lng, r.dest_lat, r.dest_lng FROM trips t JOIN vehicles v ON v.id=t.vehicle_id JOIN routes r ON r.id=t.route_id WHERE t.id=? AND t.trip_date=CURDATE()`, [tripId]);
  if (!t || t.status === 'Ended') return res.status(400).json({ error: 'Trip not available.' });
  if (!(seat >= 1 && seat <= t.capacity)) return res.status(400).json({ error: 'Invalid seat.' });
  let fare = fareOf(routeKm(t), rate), pk = null;
  if (pickup) { // PICKUP reservation: the student boards along the road, so the fare covers only pickup point -> destination. Everything is re-checked here, never trusted from the phone.
    const lat = +pickup.lat, lng = +pickup.lng;
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return res.status(400).json({ error: 'Invalid pickup location.' });
    const path = pathOf(t), me = along(path, lat, lng);
    if (me.off > 0.3) return res.status(400).json({ error: `You are ${me.off.toFixed(1)} km from this route. A pickup must be within 300 m of the route.` });
    if (t.status === 'Ongoing') {
      const b = last[tripId];
      if (!b) return res.status(400).json({ error: 'This bus is not sharing its location yet, so a pickup cannot be reserved.' });
      if (along(path, b.lat, b.lng).km > me.km - 0.3) return res.status(400).json({ error: 'This bus has already passed (or is about to pass) that point. Choose a later trip.' });
    }
    fare = fareOf(Math.max(0, me.total - me.km), rate); // only the kilometres from the pickup point to the destination
    pk = { lat, lng, km: me.km };
  }
  let ins; try { ins = await q('INSERT INTO reservations(trip_id,user_id,seat_no,fare,pickup_lat,pickup_lng,pickup_km,disc_rate) VALUES(?,?,?,?,?,?,?,?)', [tripId, req.user.id, seat, fare, pk && pk.lat, pk && pk.lng, pk && pk.km, rate]); }
  catch (e) { if (e.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: `Seat ${seat} was just taken. Please pick another.` }); throw e; }
  io.to('trip:' + tripId).emit('seats', { tripId }); res.json({ ok: true, id: ins.insertId, fare });
}));
app.get('/api/reservations', auth('student'), wrap(async (req, res) => { await expireUnpaid(); res.json(await q(
  `SELECT r.id, r.trip_id, r.seat_no, r.fare, r.status, r.pickup_km, r.cancel_reason, DATE_FORMAT(t.trip_date,'%b %e') AS trip_day,
    IF(r.status='Reserved', GREATEST(0, ${HOLD_SEC} - TIMESTAMPDIFF(SECOND, r.created_at, NOW())), NULL) AS seconds_left, t.depart_time, t.status AS trip_status, o.origin, o.destination, v.plate, dr.name AS driver_name
   FROM reservations r JOIN trips t ON t.id=r.trip_id JOIN routes o ON o.id=t.route_id JOIN vehicles v ON v.id=t.vehicle_id LEFT JOIN users dr ON dr.id=v.driver_id WHERE r.user_id=? ORDER BY r.id DESC`, [req.user.id])); }));
app.delete('/api/reservations/:id', auth('student'), wrap(async (req, res) => {
  const [r] = await q(`SELECT trip_id FROM reservations WHERE id=? AND user_id=? AND status='Reserved'`, [req.params.id, req.user.id]);
  if (!r) return res.status(404).json({ error: 'Reservation not found.' });
  await q(`UPDATE reservations SET status='Cancelled', cancel_reason='user' WHERE id=?`, [req.params.id]);
  io.to('trip:' + r.trip_id).emit('seats', { tripId: r.trip_id }); res.json({ ok: true });
}));

// Driver: own trips and trip status (Start / End Trip)
app.get('/api/driver/trips', crew, wrap(async (req, res) => res.json((await q(
  `SELECT t.id, t.depart_time, t.status, r.origin, r.destination, r.origin_lat o_lat, r.origin_lng o_lng, r.dest_lat d_lat, r.dest_lng d_lng
   FROM trips t JOIN vehicles v ON v.id=t.vehicle_id JOIN routes r ON r.id=t.route_id WHERE ? IN (v.driver_id, v.conductor_id) AND t.trip_date=CURDATE() AND (t.on_demand=0 OR t.status<>'Ended') ORDER BY t.depart_time`, [req.user.id])).map(t => { const path = roads[rk(t.o_lat, t.o_lng, t.d_lat, t.d_lng)] || null; return { ...t, path, route_km: +(path ? pathKm(path) : km(t.o_lat, t.o_lng, t.d_lat, t.d_lng)).toFixed(1) }; }))));
app.post('/api/trips/:id/status', crew, wrap(async (req, res) => {
  if (!['Ongoing', 'Ended'].includes(req.body.status)) return res.status(400).json({ error: 'Bad status.' });
  if (req.body.status === 'Ongoing') { const [b] = await q(`SELECT o.id FROM trips t JOIN trips o ON o.vehicle_id=t.vehicle_id AND o.status='Ongoing' AND o.id<>t.id WHERE t.id=?`, [req.params.id]);
    if (b) return res.status(409).json({ error: 'This vehicle already has a trip in progress. End it first.' }); }
  const r = await q('UPDATE trips t JOIN vehicles v ON v.id=t.vehicle_id SET t.status=? WHERE t.id=? AND ? IN (v.driver_id, v.conductor_id)', [req.body.status, req.params.id, req.user.id]);
  if (!r.affectedRows) return res.status(404).json({ error: 'Trip not found.' });
  if (req.body.status === 'Ended') { const pos = await posOf(req.params.id); for (const p of await q(`SELECT id FROM reservations WHERE trip_id=? AND status='Boarded'`, [req.params.id])) await settleFare(p.id, { at: pos.total, total: pos.total }, 'Alighted'); } // anyone still on board rode to the end of the route
  io.to('trip:' + req.params.id).emit('tripStatus', { tripId: +req.params.id, status: req.body.status }); io.emit('trips', {}); res.json({ ok: true });
}));

// 5.0 Real-time tracking: driver pushes GPS, server logs it, computes ETA, broadcasts to the trip room
const last = {}, seen = {};
io.use((socket, next) => { try { socket.user = jwt.verify(socket.handshake.auth.token, SECRET); next(); } catch { next(new Error('auth')); } });
io.on('connection', socket => {
  socket.on('join', tripId => { socket.join('trip:' + tripId); if (last[tripId]) socket.emit('location', last[tripId]); });
  socket.on('joinCrew', async tripId => { // crew-only room: passenger names and pickup alerts are never broadcast to students
    if (!['driver', 'conductor'].includes(socket.user.role)) return;
    const [ok] = await q(`SELECT t.id FROM trips t JOIN vehicles v ON v.id=t.vehicle_id WHERE t.id=? AND ? IN (v.driver_id, v.conductor_id)`, [tripId, socket.user.id]);
    if (ok) socket.join('crew:' + tripId);
  });
  socket.on('gps', async ({ tripId, lat, lng }) => {
    if (!['driver', 'conductor'].includes(socket.user.role) || typeof lat !== 'number' || typeof lng !== 'number') return;
    const [t] = await q(`SELECT r.origin_lat, r.origin_lng, r.dest_lat, r.dest_lng FROM trips t JOIN vehicles v ON v.id=t.vehicle_id
      JOIN routes r ON r.id=t.route_id WHERE t.id=? AND ? IN (v.driver_id, v.conductor_id) AND t.status='Ongoing'`, [tripId, socket.user.id]);
    if (!t) return;
    let distKm = km(lat, lng, t.dest_lat, t.dest_lng), total = km(t.origin_lat, t.origin_lng, t.dest_lat, t.dest_lng);
    const path = roads[rk(t.origin_lat, t.origin_lng, t.dest_lat, t.dest_lng)];
    if (path) { // distance left ALONG THE ROAD (nearest road point + the rest of the road), so the ETA is realistic
      let bi = 0, bd = 1e9; path.forEach(([a, b], i) => { const dd = km(lat, lng, a, b); if (dd < bd) { bd = dd; bi = i; } });
      const seg = from => { let s = 0; for (let i = from; i < path.length - 1; i++) s += km(path[i][0], path[i][1], path[i + 1][0], path[i + 1][1]); return s; };
      distKm = bd + seg(bi); total = seg(0);
    }
    const data = { tripId, lat, lng, distKm: +distKm.toFixed(2), etaMin: Math.ceil(distKm / SPEED_KMH * 60), progress: Math.max(0, Math.min(1, 1 - distKm / total)) };
    last[tripId] = data; io.to('trip:' + tripId).emit('location', data);
    await q('INSERT INTO location_logs(trip_id,lat,lng) VALUES(?,?,?)', [tripId, lat, lng]);
    // Pickup reservations: alert the crew at 2 km and 500 m before each pickup point; if the bus passes it by 1 km and the passenger did not board, release the seat
    const busKm = along(pathOf(t), lat, lng).km;
    for (const p of await q(`SELECT x.id, x.seat_no, x.pickup_km, COALESCE(u.name,'Passenger') AS name FROM reservations x LEFT JOIN users u ON u.id=x.user_id WHERE x.trip_id=? AND x.pickup_km IS NOT NULL AND x.status IN ('Reserved','Paid')`, [tripId])) {
      const gap = p.pickup_km - busKm;
      if (gap < -1) {
        await q(`UPDATE reservations SET status='NoShow' WHERE id=? AND status IN ('Reserved','Paid')`, [p.id]);
        await q(`UPDATE payments SET status='Refund due' WHERE reservation_id=? AND status='Paid'`, [p.id]); // refund rule still to be defined for the thesis
        io.to('crew:' + tripId).emit('pickupMissed', { seat: p.seat_no, name: p.name }); io.to('trip:' + tripId).emit('seats', { tripId });
      } else if (gap >= -0.05 && gap <= 0.5 && !seen[p.id + 'c']) { seen[p.id + 'c'] = seen[p.id + 'n'] = 1; io.to('crew:' + tripId).emit('pickupNear', { seat: p.seat_no, name: p.name, gapKm: +gap.toFixed(1), stage: 'arriving' }); }
      else if (gap > 0.5 && gap <= 2 && !seen[p.id + 'n']) { seen[p.id + 'n'] = 1; io.to('crew:' + tripId).emit('pickupNear', { seat: p.seat_no, name: p.name, gapKm: +gap.toFixed(1), stage: 'near' }); }
    }
  });
});


// 4.0 Payment and e-ticket. SANDBOX: simulates a gateway's test mode. A real provider (e.g. PayMongo test keys) would replace
// /checkout with its API call and /sandbox with its webhook; the reservation/ticket logic below stays the same.
const crypto = require('crypto'), QRCode = require('qrcode');
const sig = id => crypto.createHmac('sha256', SECRET).update('ticket' + id).digest('hex').slice(0, 10);
app.post('/api/payments/checkout', auth('student'), wrap(async (req, res) => {
  const method = ['GCash', 'QR Ph'].includes(req.body.method) ? req.body.method : 'GCash';
  await expireUnpaid();
  const [r] = await q(`SELECT id, fare FROM reservations WHERE id=? AND user_id=? AND status='Reserved'`, [req.body.reservationId, req.user.id]);
  if (!r) return res.status(404).json({ error: 'Reservation not found, already paid, or expired (unpaid seats are released after 10 minutes).' });
  const reference = 'SBX-' + crypto.randomBytes(5).toString('hex').toUpperCase();
  await q(`INSERT INTO payments(reservation_id,amount,method,reference,status) VALUES(?,?,?,?,'Pending')
    ON DUPLICATE KEY UPDATE amount=VALUES(amount), method=VALUES(method), reference=VALUES(reference), status='Pending'`, [r.id, r.fare, method, reference]);
  const qr = method === 'QR Ph' ? await QRCode.toDataURL(`PUV-SANDBOX|${reference}|${r.fare}`, { width: 260, margin: 1 }) : null; // sandbox QR Ph code
  res.json({ reference, amount: r.fare, method, qr });
}));
app.post('/api/payments/sandbox/:ref', auth('student'), wrap(async (req, res) => { // stands in for the gateway's result callback
  await expireUnpaid();
  const [p] = await q(`SELECT p.id, p.reservation_id FROM payments p JOIN reservations x ON x.id=p.reservation_id WHERE p.reference=? AND x.user_id=? AND p.status IN ('Pending','Expired')`, [req.params.ref, req.user.id]);
  if (!p) return res.status(404).json({ error: 'Payment not found.' });
  if (req.body.result !== 'success') { await q(`UPDATE payments SET status='Failed' WHERE id=?`, [p.id]); return res.json({ ok: false }); }
  const u = await q(`UPDATE reservations SET status='Paid' WHERE id=? AND status='Reserved'`, [p.reservation_id]); // no rows changed = the 10-minute hold already ran out
  if (!u.affectedRows) { await q(`UPDATE payments SET status='Refund due' WHERE id=?`, [p.id]); return res.status(409).json({ error: 'This reservation expired before the payment finished, so the seat was released. The payment is marked for refund.' }); }
  await q(`UPDATE payments SET status='Paid' WHERE id=?`, [p.id]); res.json({ ok: true });
}));
app.get('/api/reservations/:id/ticket', auth('student'), wrap(async (req, res) => {
  const [r] = await q(`SELECT id FROM reservations WHERE id=? AND user_id=? AND status IN ('Paid','Boarded')`, [req.params.id, req.user.id]);
  if (!r) return res.status(404).json({ error: 'No e-ticket yet. Complete payment first.' });
  const code = `${r.id}.${sig(r.id)}`; res.json({ code, qr: await QRCode.toDataURL(code, { width: 300, margin: 1 }) });
}));
// Driver: validate a scanned ticket (signature + must belong to this driver's ongoing trip + single use) and list passengers
// ---- Distance-based fares. The booked fare is the full-route estimate. While the vehicle runs, a boarded passenger's fare follows the kilometres travelled
// (boarding point -> current position); it is final when they get off or the trip ends. Prepaid money above the final fare is recorded as a refund to return.
async function posOf(tripId) { // where the vehicle is now, in km from the start of its route (at = null while there is no GPS signal)
  const [t] = await q('SELECT r.origin_lat, r.origin_lng, r.dest_lat, r.dest_lng FROM trips x JOIN routes r ON r.id=x.route_id WHERE x.id=?', [tripId]);
  if (!t) return { at: null, total: 0 };
  const path = pathOf(t), b = last[tripId]; return { at: b ? along(path, b.lat, b.lng).km : null, total: pathKm(path) };
}
async function settleFare(id, pos, status) {
  const [r] = await q('SELECT board_km, disc_rate, fare FROM reservations WHERE id=?', [id]);
  if (pos.at == null) { await q('UPDATE reservations SET status=? WHERE id=?', [status, id]); return +r.fare; } // no GPS signal: the booked fare stays
  const from = r.board_km || 0, drop = Math.min(pos.total, Math.max(from, pos.at)), fare = fareOf(drop - from, +r.disc_rate);
  await q('UPDATE reservations SET status=?, drop_km=?, fare=? WHERE id=?', [status, drop, fare, id]);
  await q(`UPDATE payments SET amount=? WHERE reservation_id=? AND method='Cash'`, [fare, id]);
  await q(`UPDATE payments SET refund=GREATEST(0, amount - ?), amount=LEAST(amount, ?) WHERE reservation_id=? AND method<>'Cash' AND status='Paid'`, [fare, fare, id]);
  return fare;
}
app.get('/api/reservations/:id/meter', auth('student'), wrap(async (req, res) => { // the student's live fare while riding
  const [r] = await q(`SELECT x.trip_id, x.status, x.fare, x.board_km, x.drop_km, x.disc_rate, COALESCE(p.refund,0) AS refund FROM reservations x LEFT JOIN payments p ON p.reservation_id=x.id WHERE x.id=? AND x.user_id=?`, [req.params.id, req.user.id]);
  if (!r) return res.status(404).json({ error: 'Not found.' });
  if (r.status === 'Alighted') return res.json({ status: r.status, km: +Math.max(0, (r.drop_km || 0) - (r.board_km || 0)).toFixed(1), fare: +r.fare, refund: +r.refund });
  if (r.status !== 'Boarded') return res.json({ status: r.status, fare: +r.fare });
  const pos = await posOf(r.trip_id), km = pos.at == null ? 0 : Math.max(0, pos.at - (r.board_km || 0));
  res.json({ status: r.status, km: +km.toFixed(1), fare: fareOf(km, +r.disc_rate) });
}));
app.post('/api/tickets/validate', crew, wrap(async (req, res) => {
  const [idStr, sg] = String(req.body.code || '').trim().split('.'), id = +idStr;
  if (!id || sg !== sig(id)) return res.status(400).json({ error: 'Invalid ticket.' });
  const [r] = await q(`SELECT x.trip_id, x.status, x.seat_no, u.name FROM reservations x JOIN users u ON u.id=x.user_id JOIN trips t ON t.id=x.trip_id
    JOIN vehicles v ON v.id=t.vehicle_id WHERE x.id=? AND ? IN (v.driver_id, v.conductor_id) AND t.status='Ongoing'`, [id, req.user.id]);
  if (!r) return res.status(400).json({ error: 'This ticket is not for your ongoing trip.' });
  if (r.status === 'Boarded') return res.status(409).json({ error: `${r.name} already boarded (ticket already used).` });
  if (r.status !== 'Paid') return res.status(400).json({ error: 'Ticket is unpaid or cancelled.' });
  await q(`UPDATE reservations SET status='Boarded', board_km=? WHERE id=?`, [(await posOf(r.trip_id)).at, id]); res.json({ name: r.name, seat_no: r.seat_no });
}));
app.get('/api/trips/:id/passengers', crew, wrap(async (req, res) => { // everyone currently occupying or holding a seat (app + walk-in), with the live fare of those on board
  const rows = await q(`SELECT x.id, x.seat_no, x.status, x.source, x.fare, x.pickup_km, x.board_km, x.disc_rate, COALESCE(u.name,'Walk-in') AS name FROM reservations x LEFT JOIN users u ON u.id=x.user_id
   JOIN trips t ON t.id=x.trip_id JOIN vehicles v ON v.id=t.vehicle_id WHERE x.trip_id=? AND ? IN (v.driver_id, v.conductor_id) AND x.status IN ('Reserved','Paid','Boarded') ORDER BY x.seat_no`, [req.params.id, req.user.id]);
  const pos = await posOf(req.params.id);
  res.json(rows.map(r => { const km = r.status === 'Boarded' && pos.at != null ? Math.max(0, pos.at - (r.board_km || 0)) : 0; return { ...r, km_now: +km.toFixed(1), fare_now: r.status === 'Boarded' ? fareOf(km, +r.disc_rate) : +r.fare }; }));
}));
app.post('/api/trips/:id/walkin', crew, wrap(async (req, res) => { // crew marks one OR SEVERAL seats occupied by passengers who are not using the app (cash). The fare starts at the minimum and follows the distance travelled.
  const seats = [...new Set([].concat(req.body.seats || req.body.seat || []).map(Number))], rate = +req.body.rate || 0;
  if (![0, SET.student_discount / 100, SET.senior_discount / 100].includes(rate)) return res.status(400).json({ error: 'Invalid passenger type.' });
  const [t] = await q(`SELECT v.capacity FROM trips t JOIN vehicles v ON v.id=t.vehicle_id WHERE t.id=? AND ? IN (v.driver_id, v.conductor_id) AND t.status<>'Ended'`, [req.params.id, req.user.id]);
  if (!t) return res.status(404).json({ error: 'Trip not found.' });
  if (!seats.length || seats.some(n => !(n >= 1 && n <= t.capacity))) return res.status(400).json({ error: 'Invalid seats.' });
  const fare = fareOf(0, rate), at = (await posOf(req.params.id)).at;
  const c = await pool.getConnection(); // all seats are saved together, or none (if one was just taken)
  try {
    await c.beginTransaction();
    for (const n of seats) {
      const [ins] = await c.query(`INSERT INTO reservations(trip_id,user_id,seat_no,fare,status,source,disc_rate,board_km) VALUES(?,NULL,?,?,'Boarded','walkin',?,?)`, [req.params.id, n, fare, rate, at]);
      await c.query(`INSERT INTO payments(reservation_id,amount,method,reference,status) VALUES(?,?,'Cash',?,'Paid')`, [ins.insertId, fare, 'CASH-' + ins.insertId]);
    }
    await c.commit();
  } catch (e) { await c.rollback(); if (e.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'One of those seats was just taken. Seats refreshed, please pick again.' }); throw e; }
  finally { c.release(); }
  io.to('trip:' + req.params.id).emit('seats', { tripId: +req.params.id }); res.json({ ok: true, count: seats.length });
}));
app.post('/api/reservations/:id/crew', crew, wrap(async (req, res) => { // crew: mark a paid passenger as boarded, or free the seat when a passenger gets off
  const [r] = await q(`SELECT x.trip_id, x.status, x.source FROM reservations x JOIN trips t ON t.id=x.trip_id JOIN vehicles v ON v.id=t.vehicle_id
    WHERE x.id=? AND ? IN (v.driver_id, v.conductor_id) AND x.status IN ('Reserved','Paid','Boarded')`, [req.params.id, req.user.id]);
  if (!r) return res.status(404).json({ error: 'Passenger not found.' });
  const next = req.body.action === 'alight' ? 'Alighted' : req.body.action === 'board' && r.status === 'Paid' ? 'Boarded' : null;
  if (!next) return res.status(400).json({ error: 'Action not allowed.' });
  const pos = await posOf(r.trip_id);
  const fare = next === 'Alighted' && r.status === 'Boarded' ? await settleFare(req.params.id, pos, next) : undefined; // getting off fixes the fare by distance travelled
  if (next === 'Boarded') await q('UPDATE reservations SET status=?, board_km=? WHERE id=?', [next, pos.at, req.params.id]); else if (fare === undefined) await q('UPDATE reservations SET status=? WHERE id=?', [next, req.params.id]);
  io.to('trip:' + r.trip_id).emit('seats', { tripId: r.trip_id }); res.json({ ok: true, fare, cash: r.source === 'walkin' });
}));

// 6.0 Administrator: reports, booking/payment monitoring, fares, trip schedules
const admin = auth('admin');
app.get('/api/admin/overview', admin, wrap(async (_, res) => { // data for the admin dashboard cards, revenue chart, utilization, upcoming departures
  const [c] = await q(`SELECT
    (SELECT COUNT(*) FROM reservations WHERE DATE(created_at)=CURDATE() AND status NOT IN ('Cancelled','NoShow')) AS today_booked,
    (SELECT COUNT(*) FROM reservations WHERE status='Boarded') AS boarded,
    (SELECT COUNT(*) FROM reservations WHERE status='Reserved') AS unpaid,
    (SELECT COALESCE(SUM(amount),0) FROM payments WHERE status='Paid') AS revenue,
    (SELECT COALESCE(SUM(refund),0) FROM payments) AS refunds,
    (SELECT COUNT(*) FROM reservations WHERE status NOT IN ('Cancelled','NoShow')) AS booked,
    (SELECT COALESCE(SUM(v.capacity),0) FROM trips t JOIN vehicles v ON v.id=t.vehicle_id) AS seats`);
  const days = await q(`SELECT DATE_FORMAT(DATE(created_at),'%b %e') AS d, SUM(amount) AS total FROM payments
    WHERE status='Paid' AND created_at >= CURDATE() - INTERVAL 6 DAY GROUP BY DATE(created_at) ORDER BY DATE(created_at)`);
  const upcoming = await q(`SELECT t.id, t.depart_time, t.status, r.origin, r.destination, v.capacity,
    (SELECT COUNT(*) FROM reservations x WHERE x.trip_id=t.id AND x.status IN ('Reserved','Paid','Boarded')) AS booked
    FROM trips t JOIN routes r ON r.id=t.route_id JOIN vehicles v ON v.id=t.vehicle_id WHERE t.status<>'Ended' AND t.trip_date=CURDATE() ORDER BY t.depart_time LIMIT 6`);
  res.json({ ...c, days, upcoming });
}));
app.get('/api/admin/report', admin, wrap(async (_, res) => res.json(await q(
  `SELECT r.id, r.origin, r.destination,
    (SELECT COUNT(*) FROM trips t WHERE t.route_id=r.id) AS trips,
    (SELECT COALESCE(SUM(v.capacity),0) FROM trips t JOIN vehicles v ON v.id=t.vehicle_id WHERE t.route_id=r.id) AS seats,
    (SELECT COUNT(*) FROM reservations x JOIN trips t ON t.id=x.trip_id WHERE t.route_id=r.id AND x.status NOT IN ('Cancelled','NoShow')) AS booked,
    (SELECT COUNT(*) FROM reservations x JOIN trips t ON t.id=x.trip_id WHERE t.route_id=r.id AND x.status='Boarded') AS boarded,
    (SELECT COALESCE(SUM(p.amount),0) FROM payments p JOIN reservations x ON x.id=p.reservation_id JOIN trips t ON t.id=x.trip_id WHERE t.route_id=r.id AND p.status='Paid') AS revenue
   FROM routes r`))));
app.get('/api/admin/reservations', admin, wrap(async (_, res) => res.json(await q(
  `SELECT x.id, COALESCE(u.name,'Walk-in') AS name, o.origin, o.destination, t.depart_time, DATE_FORMAT(t.trip_date,'%b %e') AS trip_day, x.cancel_reason, x.seat_no, x.fare, x.status, p.method, p.status AS pay_status, p.reference
   FROM reservations x LEFT JOIN users u ON u.id=x.user_id JOIN trips t ON t.id=x.trip_id JOIN routes o ON o.id=t.route_id
   LEFT JOIN payments p ON p.reservation_id=x.id ORDER BY x.id DESC LIMIT 100`))));
// (route edit / delete: see the Sprint 5 block below)

app.post('/api/admin/trips', admin, wrap(async (req, res) => {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(req.body.time || '')) return res.status(400).json({ error: 'Time must be HH:MM (24-hour).' });
  const [v] = await q('SELECT vehicle_id FROM vehicle_routes WHERE route_id=? LIMIT 1', [req.body.routeId]);
  if (!v) return res.status(400).json({ error: 'No vehicle is approved for this route yet (Vehicles tab).' });
  try { await q('INSERT INTO schedules(route_id,vehicle_id,depart_time) VALUES(?,?,?)', [req.body.routeId, v.vehicle_id, req.body.time]); }
  catch (e) { if (e.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'That departure time already exists for this route.' }); throw e; }
  await generateToday(); res.json({ ok: true }); // the time repeats every day; today's trip is created right away
}));

// Student discount review (Process 6.0): approve, reject or revoke
app.get('/api/admin/discounts', admin, wrap(async (_, res) => res.json((await q(
  `SELECT id, name, email, school, student_id_no, discount_status FROM users WHERE role='student' AND discount_status<>'none'
   ORDER BY FIELD(discount_status,'pending','approved','rejected'), id DESC LIMIT 100`)).map(u => ({ ...u, school_email: isSchoolEmail(u.email) })))));
app.put('/api/admin/discounts/:id', admin, wrap(async (req, res) => {
  const r = await q(`UPDATE users SET discount_status=? WHERE id=? AND role='student' AND discount_status<>'none'`, [req.body.approved ? 'approved' : 'rejected', req.params.id]);
  if (!r.affectedRows) return res.status(404).json({ error: 'Application not found.' }); res.json({ ok: true });
}));

// ---- Sprint 5: settings, edit / delete for routes, terminals, vehicles and accounts, password reset -------------------
const tx = async fn => { const c = await pool.getConnection(); try { await c.beginTransaction(); const out = await fn((sql, p = []) => c.query(sql, p).then(r => r[0])); await c.commit(); return out; } catch (e) { await c.rollback(); throw e; } finally { c.release(); } };
const busy = async (col, id) => (await q(`SELECT 1 AS x FROM trips t WHERE t.${col}=? AND (t.status='Ongoing' OR EXISTS (SELECT 1 FROM reservations x WHERE x.trip_id=t.id AND x.status IN ('Reserved','Paid','Boarded'))) LIMIT 1`, [id])).length > 0; // col is always 'route_id' or 'vehicle_id' (never user input)
const hasHistory = async (col, id) => (await q(`SELECT 1 AS x FROM reservations x JOIN trips t ON t.id=x.trip_id WHERE t.${col}=? LIMIT 1`, [id])).length > 0;
const BUSY_MSG = 'There is an ongoing trip or an active booking. Try again when they are finished.';
async function removeWhere(col, table, id) { // never booked: erase completely. Has booking history: keep the records and just retire it (active=0), so reports and old tickets stay correct.
  if (await hasHistory(col, id)) {
    await q(`UPDATE schedules SET active=0 WHERE ${col}=?`, [id]); await q(`UPDATE trips SET status='Ended' WHERE ${col}=? AND status<>'Ended'`, [id]);
    await q(`DELETE FROM vehicle_routes WHERE ${col}=?`, [id]);
    if (table === 'vehicles') await q('UPDATE vehicles SET driver_id=NULL, conductor_id=NULL WHERE id=?', [id]);
    await q(`UPDATE ${table} SET active=0 WHERE id=?`, [id]); io.emit('trips', {}); return 'archived';
  }
  await tx(async t => { await t('DELETE FROM location_logs WHERE trip_id IN (SELECT id FROM trips WHERE ' + col + '=?)', [id]); await t(`DELETE FROM trips WHERE ${col}=?`, [id]);
    await t(`DELETE FROM schedules WHERE ${col}=?`, [id]); await t(`DELETE FROM vehicle_routes WHERE ${col}=?`, [id]); await t(`DELETE FROM ${table} WHERE id=?`, [id]); });
  io.emit('trips', {}); return 'deleted';
}
app.put('/api/admin/settings', admin, wrap(async (req, res) => {
  const b = req.body, sd = +b.student_discount, pd = +b.senior_discount, mf = +b.min_fare, bk = +b.base_km, pk = +b.per_km;
  if (![sd, pd].every(x => Number.isFinite(x) && x >= 0 && x <= 100) || b.student_discount === '' || b.senior_discount === '') return res.status(400).json({ error: 'Discounts must be between 0 and 100 percent.' });
  if (!Number.isFinite(mf) || mf < 0 || mf > 1000 || b.min_fare === '') return res.status(400).json({ error: 'Minimum fare must be between 0 and 1000 pesos.' });
  if (![bk, pk].every(x => Number.isFinite(x) && x >= 0 && x <= 100) || b.base_km === '' || b.per_km === '') return res.status(400).json({ error: 'Kilometres and the rate per kilometre must be between 0 and 100.' });
  if (!['ceil', 'nearest', 'none'].includes(b.rounding)) return res.status(400).json({ error: 'Pick a rounding rule.' });
  const next = { student_discount: Math.round(sd * 100) / 100, senior_discount: Math.round(pd * 100) / 100, min_fare: Math.round(mf * 100) / 100, base_km: Math.round(bk * 100) / 100, per_km: Math.round(pk * 100) / 100, rounding: b.rounding };
  for (const [k, v] of Object.entries(next)) await q('INSERT INTO settings(k,v) VALUES(?,?) ON DUPLICATE KEY UPDATE v=VALUES(v)', [k, String(v)]);
  Object.assign(SET, next); io.emit('settings', SET); io.emit('trips', {}); res.json(SET); // open student and crew screens pick the new values up immediately
}));

// Routes: edit (vehicle type, stops) and delete
app.put('/api/admin/routes/:id', admin, wrap(async (req, res) => {
  const [r] = await q('SELECT * FROM routes WHERE id=? AND active=1', [req.params.id]); if (!r) return res.status(404).json({ error: 'Route not found.' });
  const b = req.body, type = b.vehicle_type == null ? r.vehicle_type : b.vehicle_type;
  if (!['Jeepney', 'UV Express', 'Bus'].includes(type)) return res.status(400).json({ error: 'Pick a vehicle type.' });
  let o = { name: r.origin, lat: r.origin_lat, lng: r.origin_lng }, d = { name: r.destination, lat: r.dest_lat, lng: r.dest_lng };
  if (b.originId) { const [t] = await q('SELECT * FROM terminals WHERE id=?', [b.originId]); if (!t) return res.status(400).json({ error: 'Origin terminal not found.' }); o = t; }
  if (b.destinationId) { const [t] = await q('SELECT * FROM terminals WHERE id=?', [b.destinationId]); if (!t) return res.status(400).json({ error: 'Destination terminal not found.' }); d = t; }
  if (o.name === d.name) return res.status(400).json({ error: 'Origin and destination must be different.' });
  const moved = o.name !== r.origin || d.name !== r.destination;
  if (moved && await busy('route_id', r.id)) return res.status(409).json({ error: 'The stops cannot change now. ' + BUSY_MSG }); // pickup points are measured along the old road
  if ((await q('SELECT id FROM routes WHERE origin=? AND destination=? AND vehicle_type=? AND active=1 AND id<>?', [o.name, d.name, type, r.id])).length) return res.status(409).json({ error: 'That route already exists.' });
  await q('UPDATE routes SET origin=?, destination=?, vehicle_type=?, origin_lat=?, origin_lng=?, dest_lat=?, dest_lng=? WHERE id=?', [o.name, d.name, type, o.lat, o.lng, d.lat, d.lng, r.id]);
  if (moved) warmRoads().catch(() => {}); io.emit('trips', {}); res.json({ ok: true });
}));
app.delete('/api/admin/routes/:id', admin, wrap(async (req, res) => {
  const [r] = await q('SELECT id FROM routes WHERE id=? AND active=1', [req.params.id]); if (!r) return res.status(404).json({ error: 'Route not found.' });
  if (await busy('route_id', r.id)) return res.status(409).json({ error: BUSY_MSG });
  res.json({ ok: true, result: await removeWhere('route_id', 'routes', r.id) });
}));

// Terminals: rename / move (routes that use it follow) and delete (only when no route uses it)
const usedBy = async t => q(`SELECT id, origin, destination FROM routes WHERE active=1 AND ((origin=? AND origin_lat=? AND origin_lng=?) OR (destination=? AND dest_lat=? AND dest_lng=?))`, [t.name, t.lat, t.lng, t.name, t.lat, t.lng]);
app.put('/api/admin/terminals/:id', admin, wrap(async (req, res) => {
  const [t] = await q('SELECT * FROM terminals WHERE id=?', [req.params.id]); if (!t) return res.status(404).json({ error: 'Terminal not found.' });
  const name = String(req.body.name || '').trim(), lat = +req.body.lat, lng = +req.body.lng;
  if (!name || req.body.lat == null || req.body.lng == null || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return res.status(400).json({ error: 'Enter a name and place the terminal on the map.' });
  const used = await usedBy(t);
  if ((lat !== t.lat || lng !== t.lng)) for (const r of used) if (await busy('route_id', r.id)) return res.status(409).json({ error: `Route ${r.origin} → ${r.destination} is busy, so the terminal cannot move now. ${BUSY_MSG}` });
  try { await tx(async x => { await x('UPDATE terminals SET name=?, lat=?, lng=? WHERE id=?', [name, lat, lng, t.id]);
    await x('UPDATE routes SET origin=?, origin_lat=?, origin_lng=? WHERE origin=? AND origin_lat=? AND origin_lng=?', [name, lat, lng, t.name, t.lat, t.lng]);
    await x('UPDATE routes SET destination=?, dest_lat=?, dest_lng=? WHERE destination=? AND dest_lat=? AND dest_lng=?', [name, lat, lng, t.name, t.lat, t.lng]); }); }
  catch (e) { if (e.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'A terminal with that name already exists.' }); throw e; }
  warmRoads().catch(() => {}); res.json({ ok: true });
}));
app.delete('/api/admin/terminals/:id', admin, wrap(async (req, res) => {
  const [t] = await q('SELECT * FROM terminals WHERE id=?', [req.params.id]); if (!t) return res.status(404).json({ error: 'Terminal not found.' });
  const [u] = await usedBy(t); if (u) return res.status(409).json({ error: `Route ${u.origin} → ${u.destination} uses this terminal. Edit or delete that route first.` });
  await q('DELETE FROM terminals WHERE id=?', [t.id]); res.json({ ok: true });
}));

// Vehicles: edit plate / seats and delete
app.put('/api/admin/vehicles/:id/details', admin, wrap(async (req, res) => {
  const plate = String(req.body.plate || '').trim().toUpperCase(), cap = +req.body.capacity;
  if (!plate || !(cap >= 1 && cap <= 60)) return res.status(400).json({ error: 'Enter a plate number and a seat count (1-60).' });
  const [v] = await q('SELECT id FROM vehicles WHERE id=? AND active=1', [req.params.id]); if (!v) return res.status(404).json({ error: 'Vehicle not found.' });
  const [m] = await q(`SELECT MAX(x.seat_no) AS n FROM reservations x JOIN trips t ON t.id=x.trip_id WHERE t.vehicle_id=? AND x.status IN ('Reserved','Paid','Boarded')`, [v.id]);
  if (m.n > cap) return res.status(409).json({ error: `Seat ${m.n} is in use right now, so the vehicle cannot have fewer than ${m.n} seats yet.` });
  try { await q('UPDATE vehicles SET plate=?, capacity=?, vehicle_type=COALESCE(?, vehicle_type) WHERE id=?', [plate, cap, VTYPES.includes(req.body.vehicle_type) ? req.body.vehicle_type : null, v.id]); } catch (e) { if (e.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'That plate number already exists.' }); throw e; }
  io.emit('trips', {}); res.json({ ok: true });
}));
app.delete('/api/admin/vehicles/:id', admin, wrap(async (req, res) => {
  const [v] = await q('SELECT id FROM vehicles WHERE id=? AND active=1', [req.params.id]); if (!v) return res.status(404).json({ error: 'Vehicle not found.' });
  if (await busy('vehicle_id', v.id)) return res.status(409).json({ error: BUSY_MSG });
  res.json({ ok: true, result: await removeWhere('vehicle_id', 'vehicles', v.id) });
}));

// Accounts: list, deactivate crew
app.get('/api/admin/users', admin, wrap(async (_, res) => res.json(await q(
  `SELECT u.id, u.name, u.email, u.role, u.active, u.discount_status, (SELECT COUNT(*) FROM reservations x WHERE x.user_id=u.id) AS bookings FROM users u
   ORDER BY FIELD(u.role,'admin','driver','conductor','student'), u.name LIMIT 500`))));
// The admin cannot edit emails, delete accounts or set passwords (privacy): the only account action is to deactivate or reactivate a driver/conductor. Students manage their own account.
app.put('/api/admin/users/:id/active', admin, wrap(async (req, res) => {
  const [u] = await q('SELECT id, role FROM users WHERE id=?', [req.params.id]);
  if (!u || !['driver', 'conductor'].includes(u.role)) return res.status(400).json({ error: 'Only driver and conductor accounts can be deactivated here.' });
  await q('UPDATE users SET active=? WHERE id=?', [req.body.active ? 1 : 0, u.id]); res.json({ ok: true });
}));

// Option B: the admin sets up crew, vehicles and approved routes; the crew starts trips "now" only on routes approved for their vehicle.
app.get('/api/crew/routes', crew, wrap(async (req, res) => res.json(await q(
  `SELECT r.id AS route_id, r.origin, r.destination, r.vehicle_type, v.id AS vehicle_id, v.plate FROM vehicle_routes vr JOIN vehicles v ON v.id=vr.vehicle_id
   JOIN routes r ON r.id=vr.route_id WHERE ? IN (v.driver_id, v.conductor_id) AND r.active=1 AND v.active=1 ORDER BY v.id, r.origin`, [req.user.id]))));
app.post('/api/crew/trips', crew, wrap(async (req, res) => { // "Start a trip now": vehicles usually leave when full, not at a fixed time
  const { vehicleId, routeId } = req.body;
  const [ok] = await q(`SELECT v.id FROM vehicles v JOIN vehicle_routes vr ON vr.vehicle_id=v.id WHERE v.id=? AND vr.route_id=? AND ? IN (v.driver_id, v.conductor_id)`, [vehicleId, routeId, req.user.id]);
  if (!ok) return res.status(403).json({ error: 'This vehicle is not approved for that route.' });
  const [busy] = await q(`SELECT id FROM trips WHERE vehicle_id=? AND status='Ongoing'`, [vehicleId]);
  if (busy) return res.status(409).json({ error: 'This vehicle already has a trip in progress. End it first.' });
  const r = await q(`INSERT INTO trips(route_id,vehicle_id,depart_time,trip_date,status,on_demand) VALUES(?,?,CURTIME(),CURDATE(),'Ongoing',1)`, [routeId, vehicleId]);
  io.emit('trips', { routeId: +routeId }); res.json({ id: r.insertId });
}));
app.get('/api/admin/crew', admin, wrap(async (_, res) => res.json(await q(`SELECT id, name, email, role, active FROM users WHERE role IN ('driver','conductor') ORDER BY name`))));
app.post('/api/admin/crew', admin, wrap(async (req, res) => { // the admin enters name, email and role only. The crew member receives a one-time code and sets their own password.
  const { name, email } = req.body, role = req.body.role === 'conductor' ? 'conductor' : 'driver';
  if (!name || !email) return res.status(400).json({ error: 'Enter the name and the email.' });
  if ((await q('SELECT id FROM users WHERE email=?', [email])).length) return res.status(409).json({ error: 'Email already registered.' });
  const r = await q('INSERT INTO users(name,email,password_hash,role) VALUES(?,?,?,?)', [name, email, await bcrypt.hash(crypto.randomBytes(16).toString('hex'), 10), role]); // unusable until the person sets a password
  demoMail(email, 'Welcome: set your password in the Student PUV app', await issueCode(r.insertId)); res.json({ ok: true });
}));
app.get('/api/admin/vehicles', admin, wrap(async (_, res) => {
  const vs = await q(`SELECT v.id, v.plate, v.capacity, v.vehicle_type, v.driver_id, v.conductor_id, d.name AS driver_name, c.name AS conductor_name FROM vehicles v
    LEFT JOIN users d ON d.id=v.driver_id LEFT JOIN users c ON c.id=v.conductor_id WHERE v.active=1 ORDER BY v.id`);
  const vr = await q('SELECT vehicle_id, route_id FROM vehicle_routes');
  res.json(vs.map(x => ({ ...x, routes: vr.filter(y => y.vehicle_id === x.id).map(y => y.route_id) })));
}));
app.post('/api/admin/vehicles', admin, wrap(async (req, res) => {
  const plate = String(req.body.plate || '').trim().toUpperCase(), cap = +req.body.capacity;
  if (!plate || !(cap >= 1 && cap <= 60)) return res.status(400).json({ error: 'Enter a plate number and a seat count (1-60).' });
  try { await q('INSERT INTO vehicles(plate,capacity,vehicle_type) VALUES(?,?,?)', [plate, cap, VTYPES.includes(req.body.vehicle_type) ? req.body.vehicle_type : 'Jeepney']); } catch (e) { if (e.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'That plate number already exists.' }); throw e; }
  res.json({ ok: true });
}));
app.put('/api/admin/vehicles/:id', admin, wrap(async (req, res) => { // assign driver and/or conductor (null = nobody)
  const d = req.body.driver_id || null, c = req.body.conductor_id || null, has = async (id, role) => !id || (await q('SELECT id FROM users WHERE id=? AND role=?', [id, role])).length > 0;
  if (!(await has(d, 'driver')) || !(await has(c, 'conductor'))) return res.status(400).json({ error: 'Pick a driver for the driver slot and a conductor for the conductor slot.' });
  await q('UPDATE vehicles SET driver_id=?, conductor_id=? WHERE id=?', [d, c, req.params.id]); res.json({ ok: true });
}));
app.put('/api/admin/vehicles/:id/routes/:rid', admin, wrap(async (req, res) => { // approve / remove a route for a vehicle
  if (req.body.approved) await q('INSERT IGNORE INTO vehicle_routes(vehicle_id,route_id) VALUES(?,?)', [req.params.id, req.params.rid]);
  else await q('DELETE FROM vehicle_routes WHERE vehicle_id=? AND route_id=?', [req.params.id, req.params.rid]);
  res.json({ ok: true });
}));
async function ensureTerminals() { // list of terminals for the admin route picker. Created automatically from existing routes, so no re-import is needed.
  await q(`CREATE TABLE IF NOT EXISTS terminals (id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(80) NOT NULL UNIQUE, lat DOUBLE NOT NULL, lng DOUBLE NOT NULL)`);
  await q(`INSERT IGNORE INTO terminals(name,lat,lng) SELECT origin, origin_lat, origin_lng FROM routes WHERE active=1 UNION SELECT destination, dest_lat, dest_lng FROM routes WHERE active=1`);
}
const geoCache = new Map(); let lastGeo = 0;
app.get('/api/admin/geocode', admin, wrap(async (req, res) => { // free OSM Nominatim place search. Policy: only when the admin taps Search (no autocomplete), max 1 request/second, identifying User-Agent, results cached.
  const text = String(req.query.q || '').trim().slice(0, 100), key = text.toLowerCase();
  if (text.length < 3) return res.json([]);
  if (geoCache.has(key)) return res.json(geoCache.get(key));
  const wait = lastGeo + 1100 - Date.now(); if (wait > 0) await sleep(wait); lastGeo = Date.now();
  try {
    const r = await fetch(`https://nominatim.openstreetmap.org/search?format=jsonv2&limit=6&countrycodes=ph&q=${encodeURIComponent(text)}`, { headers: { 'User-Agent': 'student-puv-reservation-thesis/0.4 (school project)' } });
    if (!r.ok) throw new Error('status ' + r.status);
    const out = (await r.json()).map(x => ({ name: x.display_name, lat: +x.lat, lng: +x.lon })); geoCache.set(key, out); res.json(out);
  } catch (e) { console.log('Place search failed:', e.message); res.status(502).json({ error: 'Place search is unavailable right now. Drag the pin on the map instead.' }); }
}));
app.get('/api/admin/terminals', admin, wrap(async (_, res) => res.json(await q('SELECT id, name, lat, lng FROM terminals ORDER BY name'))));
app.post('/api/admin/terminals', admin, wrap(async (req, res) => {
  const name = String(req.body.name || '').trim(), lat = +req.body.lat, lng = +req.body.lng;
  if (!name || req.body.lat == null || req.body.lng == null || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return res.status(400).json({ error: 'Enter a name and click the map to place the terminal.' });
  try { await q('INSERT INTO terminals(name,lat,lng) VALUES(?,?,?)', [name, lat, lng]); } catch (e) { if (e.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'A terminal with that name already exists.' }); throw e; }
  res.json({ ok: true });
}));
app.post('/api/admin/routes', admin, wrap(async (req, res) => { // a route = origin terminal + destination terminal + vehicle type (coordinates come from the terminals; the fare is computed from the distance, see Settings)
  const [o] = await q('SELECT * FROM terminals WHERE id=?', [req.body.originId]), [d] = await q('SELECT * FROM terminals WHERE id=?', [req.body.destinationId]);
  if (!o || !d) return res.status(400).json({ error: 'Pick an origin and a destination.' });
  if (o.id === d.id) return res.status(400).json({ error: 'Origin and destination must be different.' });
  const type = ['Jeepney', 'UV Express', 'Bus'].includes(req.body.vehicle_type) ? req.body.vehicle_type : 'Jeepney';
  if ((await q('SELECT id FROM routes WHERE origin=? AND destination=? AND vehicle_type=? AND active=1', [o.name, d.name, type])).length) return res.status(409).json({ error: 'That route already exists.' });
  const r = await q('INSERT INTO routes(origin,destination,vehicle_type,fare,origin_lat,origin_lng,dest_lat,dest_lng) VALUES(?,?,?,?,?,?,?,?)', [o.name, d.name, type, 0, o.lat, o.lng, d.lat, d.lng]); // fare column is legacy (always 0): fares are computed from the distance
  warmRoads().catch(() => {}); // fetch and cache the road path for the new route (one free OSRM request)
  res.json({ ok: true, id: r.insertId });
}));

// Demo data on first run. Coordinates are approximate and fares are samples: replace with your real data.
async function seed() {
  if ((await q('SELECT id FROM users LIMIT 1')).length) return;
  const h = await bcrypt.hash('1234', 10);
  await q(`INSERT INTO users(name,email,password_hash,role) VALUES ('Demo Student','student@mdc.edu.ph',?, 'student'), ('Demo Driver','driver@mdc.edu.ph',?, 'driver'), ('Demo Admin','admin@mdc.edu.ph',?, 'admin'), ('Demo Conductor','conductor@mdc.edu.ph',?, 'conductor'), ('New Student (not verified)','newstudent@mdc.edu.ph',?, 'student')`, [h, h, h, h, h]);
  await q(`UPDATE users SET discount_status='approved', school='Demo School', student_id_no='DEMO-0001' WHERE email='student@mdc.edu.ph'`); // demo student is already verified; newstudent@ shows the apply -> approve flow
  const [drv] = await q(`SELECT id FROM users WHERE role='driver'`), [cnd] = await q(`SELECT id FROM users WHERE role='conductor'`);
  const R = [['Zamboanguita', 'Dumaguete (MDC)', 'UV Express', 60, 9.109, 123.199], ['Dauin', 'Dumaguete (MDC)', 'Jeepney', 35, 9.193, 123.263],
    ['Sibulan', 'Dumaguete (MDC)', 'Jeepney', 25, 9.357, 123.285], ['Valencia', 'Dumaguete (MDC)', 'UV Express', 30, 9.281, 123.253]];
  for (const [i, [o, d, type, fare, lat, lng]] of R.entries()) {
    const rr = await q('INSERT INTO routes(origin,destination,vehicle_type,fare,origin_lat,origin_lng,dest_lat,dest_lng) VALUES(?,?,?,?,?,?,9.2985,123.2995)', [o, d, type, fare, lat, lng]);
    const vv = await q('INSERT INTO vehicles(plate,capacity,vehicle_type,driver_id,conductor_id) VALUES(?,?,?,?,?)', ['DEMO-00' + (i + 1), type === 'Jeepney' ? 16 : 14, type, drv.id, cnd.id]);
    await q('INSERT INTO vehicle_routes(vehicle_id,route_id) VALUES(?,?)', [vv.insertId, rr.insertId]);
    for (const time of ['06:30', '07:30', '12:00', '16:30']) await q('INSERT INTO schedules(route_id,vehicle_id,depart_time) VALUES(?,?,?)', [rr.insertId, vv.insertId, time]);
  }
  console.log('Demo data created.');
}
ensureSchema().then(seed).then(ensureTerminals).then(generateToday).then(() => {
  const PORT = +E.PORT || 4000; server.listen(PORT, () => console.log('API + Socket.IO on port ' + PORT)); warmRoads();
  setInterval(() => { expireUnpaid().catch(e => console.error('expire:', e.message)); generateToday().catch(e => console.error('daily trips:', e.message)); }, 30000); // releases unpaid seats and rolls to a new day
}).catch(e => { console.error('Start-up failed. Is MySQL running and schema.sql imported?', e.message); process.exit(1); });