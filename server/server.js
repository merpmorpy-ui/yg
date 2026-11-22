// ===================================================================================================
// FILE MAP (server.js): how to read this file
//  1. Setup ............ settings, database connection, security layer (OWASP), fare rules
//  2. Accounts ......... register, login, password reset, discount application
//  3. Student .......... routes, seats, reservations, payment (sandbox), e-ticket, live fare
//  4. Crew ............. trips, GPS, scanning tickets, walk-in passengers, boarding
//  5. Admin ............ overview, routes, vehicles, accounts, fares, simulation, security log
//  6. Simulation ....... trips that run by themselves for the demo
//  7. Startup .......... error handling, demo data, timers, listening on the port
// Every route has a comment above it saying WHAT it does. Guards: auth() = any logged-in user, crew, admin.
// ===================================================================================================
// Student PUV Reservation System: backend v0.2 (Express + MySQL + Socket.IO)
const express = require('express'), http = require('http'), cors = require('cors'), mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs'), jwt = require('jsonwebtoken'), { Server } = require('socket.io');
// SECRET signs the login tokens and tickets. SPEED_KMH is the average speed used to estimate arrival times. Set JWT_SECRET to a long random text in real use.
const SECRET = process.env.JWT_SECRET || 'dev-secret-change-me', SPEED_KMH = 25; // assumptions; ETA uses average speed
// Online hosting: reads the usual DB_* variables, or the MYSQL* variables that Railway provides. PORT is set by the host.
// E = the environment variables (settings such as database address, port, secret key).
const E = process.env;
// Database connection pool (MySQL). The session time zone is set to Philippine time.
const pool = mysql.createPool({ host: E.DB_HOST || E.MYSQLHOST || 'localhost', port: +(E.DB_PORT || E.MYSQLPORT || 3306), user: E.DB_USER || E.MYSQLUSER || 'root',
  password: E.DB_PASS || E.MYSQLPASSWORD || '', database: E.DB_NAME || E.MYSQLDATABASE || 'puv_reservation' });
pool.pool.on('connection', c => c.query(`SET time_zone = '${E.TZ_OFFSET || '+08:00'}'`)); // a hosted database runs on UTC: keep "today", departure times and the 10-minute hold on Philippine time
// q(sql, values) runs one SQL query with ? placeholders (this is what prevents SQL injection) and returns the rows.
const q = async (sql, p = []) => (await pool.query(sql, p))[0];
// ======================= SECURITY LAYER (OWASP Top 10:2025) =======================
// A01 Broken Access Control  -> every route is guarded by auth()/crew/admin and checks that the record belongs to the caller (see each route).
// A02 Security Misconfiguration -> security headers, CORS allow-list, request size limits, startup checks of the secret key (this block).
// A03 Software Supply Chain  -> exact package versions in package.json, lock file, 'npm audit' (see SECURITY.md).
// A04 Cryptographic Failures -> bcrypt (cost 12) for passwords, HMAC-signed tickets, SHA-256 hashed reset codes, HS256 tokens that expire.
// A05 Injection              -> every SQL query uses ? placeholders; all free text is cleaned and length-limited here.
// A06 Insecure Design        -> rate limits, a cap on unpaid seats per student, 10-minute seat hold, fares re-computed on the server.
// A07 Authentication Failures-> password rules, login lockout, same answer for unknown email / wrong password, single-use 30-minute reset codes.
// A08 Software or Data Integrity -> the token algorithm is pinned, tickets are signed, money amounts are never taken from the phone.
// A09 Logging & Alerting     -> audit() writes security events to the audit_log table and the console; repeated failures raise an alert.
// A10 Exceptional Conditions -> unknown routes and bad requests get a short safe answer, errors never show internals, the server fails closed.
const PROD = E.NODE_ENV === 'production', RELAXED = E.SECURITY_RELAXED === '1'; // RELAXED = 1 switches the rate limits off (load tests only)
const ORIGINS = (E.CORS_ORIGIN || '').split(',').map(x => x.trim()).filter(Boolean); // A02: in production set CORS_ORIGIN to the web address of the app
if (SECRET === 'dev-secret-change-me') { if (PROD) { console.error('JWT_SECRET must be set in production.'); process.exit(1); } console.warn('[SECURITY WARNING] JWT_SECRET is not set: the development secret is in use.'); }
else if (SECRET.length < 32) console.warn('[SECURITY WARNING] JWT_SECRET is short. Use at least 32 random characters.');
const COST = 12, DUMMY_HASH = bcrypt.hashSync('not-a-real-password', COST); // COST = how slow it is to guess one password; DUMMY_HASH keeps login timing equal for unknown emails
const MAX_HELD = 3; // A06: one student can hold at most 3 unpaid seats at a time (stops seat hoarding)

// A05: removes control characters, trims spaces and cuts the text to a maximum length
const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
const goodEmail = e => e.length <= 120 && /^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/.test(e); // simple, safe email shape check
const isInt = v => Number.isInteger(+v) && +v > 0; // an id or seat number must be a whole number above 0
const COMMON = new Set(['password', 'password1', '12345678', 'qwerty123', '1234abcd', 'abcd1234', 'iloveyou1']);
function passwordProblem(p, email = '') { // A07: rules for NEW passwords. Returns the problem in words, or '' when the password is fine
  if (typeof p !== 'string' || p.length < 8) return 'Password: at least 8 characters.';
  if (p.length > 72) return 'Password: at most 72 characters.'; // bcrypt only reads the first 72 characters
  if (!/[A-Za-z]/.test(p) || !/\d/.test(p)) return 'Password: use at least one letter and one number.';
  if (COMMON.has(p.toLowerCase()) || (email && p.toLowerCase() === email.toLowerCase())) return 'That password is too easy to guess. Choose another.';
  return '';
}

// A09: writes a security event (login, failure, lockout, reset, admin change, blocked request) to the audit_log table and the console. Logging never breaks a request.
function audit(req, event, detail = '', userId = null) {
  const ip = String((req && req.ip) || ''), uid = userId || (req && req.user && req.user.id) || null;
  console.log(`[AUDIT] ${event} ${detail} ip=${ip}${uid ? ' user=' + uid : ''}`);
  pool.query('INSERT INTO audit_log(user_id,event,ip,detail) VALUES(?,?,?,?)', [uid, event, ip.slice(0, 45), String(detail).slice(0, 200)]).catch(() => {});
}
// A06/A07: refuses a caller (429) who sends too many requests of one kind in a short time. Example: rateLimit('login', 30, 15 * 60000) = 30 per 15 minutes per address
const hits = new Map();
function rateLimit(name, max, windowMs, keyOf) {
  return (req, res, next) => {
    if (RELAXED) return next();
    const now = Date.now(), key = name + ':' + (keyOf ? keyOf(req) : req.ip), arr = (hits.get(key) || []).filter(x => now - x < windowMs);
    if (arr.length >= max) { audit(req, 'RATE_LIMITED', name); return res.status(429).json({ error: 'Too many attempts. Please wait a few minutes and try again.' }); }
    arr.push(now); hits.set(key, arr); next();
  };
}
// A07: after 8 wrong passwords for one email the account is locked for 15 minutes, and an ALERT line is printed
const fails = new Map(), LOCK_AFTER = 8, LOCK_MIN = 15;
const lockedOut = email => { const f = fails.get(email); return !RELAXED && !!f && f.until > Date.now(); };
function failLogin(req, email, why) {
  const f = fails.get(email) || { n: 0, until: 0, last: 0 }; f.n++; f.last = Date.now();
  if (f.n >= LOCK_AFTER) { f.until = Date.now() + LOCK_MIN * 60000; f.n = 0; audit(req, 'LOGIN_LOCKED', email); console.warn(`[SECURITY ALERT] ${email} locked for ${LOCK_MIN} minutes after ${LOCK_AFTER} failed logins (ip ${req.ip})`); }
  fails.set(email, f); audit(req, 'LOGIN_FAIL', `${email} (${why})`);
}
setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (!v.length || now - v[v.length - 1] > 3600000) hits.delete(k); for (const [k, f] of fails) if (now - f.last > 3600000) fails.delete(k); }, 600000).unref(); // memory clean-up
const resetFails = new Map(); // A07: wrong reset codes per user; 5 wrong codes cancel every open code
// A02: headers that tell the browser to be careful (no guessing file types, no framing, no referrer, no caching of API answers)
function securityHeaders(req, res, next) {
  res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Permissions-Policy': 'geolocation=(self), camera=(self), microphone=()', 'Cross-Origin-Opener-Policy': 'same-origin', 'Cache-Control': 'no-store' });
  if (PROD) res.set('Strict-Transport-Security', 'max-age=15552000; includeSubDomains'); // HTTPS only (production)
  next();
}
const app = express(); app.disable('x-powered-by'); // A02: do not advertise the framework
app.use(securityHeaders); app.use(cors({ origin: ORIGINS.length ? ORIGINS : true })); app.use(express.json({ limit: '50kb' })); app.use('/api', rateLimit('api', 600, 60000)); // A02/A06: allowed origins, small request bodies, a general request limit
const server = http.createServer(app), io = new Server(server, { cors: { origin: ORIGINS.length ? ORIGINS : '*' }, maxHttpBufferSize: 1e5 });

// ---- Sprint 4 rules: discount verification, 10-minute seat hold, daily trips -----------------------------------
// The vehicle types the system knows. The app draws a different seat map for each.
const VTYPES = ['Jeepney', 'UV Express', 'Bus']; // the seat map in the app is drawn from the vehicle's type + seat count
// How long an unpaid reserved seat is held before it is released (10 minutes).
const HOLD_SEC = 600; // an unpaid ("Reserved") seat is held for 10 minutes, then released
// ONE place for the fare rules (Admin > Settings). Stored in the `settings` table, cached here, and sent to every app screen. Nothing else in the code holds a copy.
// Default fare rules, used the first time the server starts. The admin can change them later (they are stored in the settings table).
const SET_DEFAULT = { student_discount: 20, senior_discount: 20, min_fare: 10, base_km: 4, per_km: 2, rounding: 'ceil' }; // percent, percent, pesos (minimum fare), km it covers, pesos per extra km, ceil | nearest | none
// SET = the fare rules currently in force (kept in memory and in the settings table).
const SET = { ...SET_DEFAULT };
// Applies the admin's rounding rule to a fare.
const roundFare = x => { const v = +x.toFixed(6); return SET.rounding === 'none' ? Math.round(v * 100) / 100 : SET.rounding === 'nearest' ? Math.round(v) : Math.ceil(v); }; // toFixed(6) first: tiny floating-point noise (e.g. 28.000000000000004) must never push a whole-peso fare up by one
// Fare for a distance before discounts: the minimum fare covers the first km, then a price per extra full km.
const regularFare = km => SET.min_fare + Math.max(0, Math.floor(+km.toFixed(6) - SET.base_km)) * SET.per_km; // the minimum fare covers the first base_km; every further FULL kilometre passed adds per_km
// The fare a passenger pays for a distance after their discount rate (0 = regular). ALL fares are computed here on the server.
const fareOf = (km, rate) => roundFare(regularFare(km) * (1 - rate)); // km = distance the passenger travels, rate = discount as a fraction. The discount applies to the whole fare, minimum fare included.
// Returns the discount rate of a user: the student discount only if the admin approved it, otherwise 0.
const rateOf = async id => ((await q('SELECT discount_status FROM users WHERE id=?', [id]))[0] || {}).discount_status === 'approved' ? SET.student_discount / 100 : 0; // the student discount applies ONLY to admin-approved students
// Email domains counted as school emails (only a hint for the admin; any email can register).
const SCHOOL_DOMAINS = (E.SCHOOL_EMAIL_DOMAINS || 'mdci.edu.ph,mdc.edu.ph').toLowerCase().split(',').map(x => x.trim()).filter(Boolean); // a school email is only RECOMMENDED: the admin sees a 'School email' tag on discount requests (change with the SCHOOL_EMAIL_DOMAINS variable)
// True when an email ends with one of the school domains.
const isSchoolEmail = e => SCHOOL_DOMAINS.some(d => String(e || '').trim().toLowerCase().endsWith('@' + d));
// Upgrades an existing database to this version (adds missing columns and tables) so old data is not lost.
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
  await q(`CREATE TABLE IF NOT EXISTS audit_log (id BIGINT AUTO_INCREMENT PRIMARY KEY, at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, user_id INT NULL, event VARCHAR(40) NOT NULL, ip VARCHAR(45), detail VARCHAR(200), KEY by_time (at))`); // A09: security events
  for (const [tb, col, def] of [['reservations', 'disc_rate', 'DECIMAL(3,2) NOT NULL DEFAULT 0'], ['reservations', 'board_km', 'DOUBLE NULL'], ['reservations', 'cancelled_at', 'TIMESTAMP NULL'], ['reservations', 'drop_km', 'DOUBLE NULL'], ['payments', 'refund', 'DECIMAL(6,2) NOT NULL DEFAULT 0']])
    if (!(await has(tb, col))) await q(`ALTER TABLE ${tb} ADD COLUMN ${col} ${def}`); // distance-based fares: where the passenger boarded / got off, their discount rate, and any prepaid amount to give back
  for (const [tb, col, def] of [['vehicles', 'location', 'VARCHAR(80) NULL'], ['vehicles', 'day_loc', 'VARCHAR(80) NULL'], ['vehicles', 'day_date', 'DATE NULL']])
    if (!(await has(tb, col))) await q(`ALTER TABLE ${tb} ADD COLUMN ${col} ${def}`); // location = where the vehicle is now; day_loc = where it started today
  const [sv] = await q(`SELECT IS_NULLABLE AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='schedules' AND COLUMN_NAME='vehicle_id'`);
  if (sv && sv.n === 'NO') { // a departure time now belongs to the ROUTE; the system sends whichever vehicle is free each day
    await q('ALTER TABLE schedules MODIFY vehicle_id INT NULL');
    await q('UPDATE schedules SET vehicle_id=NULL');
  }
  for (const [k, v] of Object.entries(SET_DEFAULT)) await q('INSERT IGNORE INTO settings(k,v) VALUES(?,?)', [k, String(v)]);
  for (const r of await q('SELECT k, v FROM settings')) if (r.k in SET_DEFAULT) SET[r.k] = typeof SET_DEFAULT[r.k] === 'number' ? +r.v : r.v;
}
// Releases seats that were reserved but not paid within 10 minutes (and marks their payments).
async function expireUnpaid() { // frees every seat reserved but not paid within HOLD_SEC. Also called before seat/trip/payment lookups, so a stale hold can never block a seat.
  const rows = await q(`SELECT id, trip_id FROM reservations WHERE status='Reserved' AND created_at <= NOW() - INTERVAL ? SECOND`, [HOLD_SEC]);
  if (!rows.length) return;
  const ids = rows.map(r => r.id);
  await q(`UPDATE reservations SET status='Cancelled', cancel_reason='expired', cancelled_at=NOW() WHERE id IN (?) AND status='Reserved'`, [ids]);
  await q(`UPDATE payments SET status='Expired' WHERE reservation_id IN (?) AND status='Pending'`, [ids]);
  [...new Set(rows.map(r => r.trip_id))].forEach(t => io.to('trip:' + t).emit('seats', { tripId: t }));
}
// Creates today's trips from the schedules and closes yesterday's, so every day starts with empty seats.

let planning = null; // only one planning run at a time
function generateToday() { // DAILY RESET + DISPATCH: closes old trips, then gives every departure time of today a trip with the best vehicle
  if (!planning) planning = planDay().finally(() => { planning = null; });
  return planning;
}
const cmpKey = (a, b) => { for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i]; return 0; };
async function planDay() {
  await q(`UPDATE trips SET status='Ended' WHERE trip_date < CURDATE() AND status<>'Ended'`); // also un-sticks a vehicle whose crew forgot to end yesterday's trip
  await q(`UPDATE vehicles SET day_loc=location, day_date=CURDATE() WHERE day_date IS NULL OR day_date < CURDATE()`); // a new day: every vehicle starts where it stopped yesterday
  const slots = await q(`SELECT s.id AS schedule_id, s.route_id, s.depart_time, TIME_TO_SEC(s.depart_time) AS sec FROM schedules s
    WHERE s.active=1 AND NOT EXISTS (SELECT 1 FROM trips t WHERE t.schedule_id=s.id AND t.trip_date=CURDATE())`); // departure times that have no trip yet today
  if (!slots.length) return;
  const routes = new Map((await q(`SELECT id, origin, destination, origin_lat, origin_lng, dest_lat, dest_lng FROM routes WHERE active=1`)).map(r => [r.id, r]));
  const approved = new Map(); for (const a of await q('SELECT vehicle_id, route_id FROM vehicle_routes')) { if (!approved.has(a.vehicle_id)) approved.set(a.vehicle_id, []); approved.get(a.vehicle_id).push(a.route_id); }
  const fleet = new Map((await q('SELECT id, driver_id, day_loc FROM vehicles WHERE active=1 ORDER BY id')).map(v => {
    const mine = (approved.get(v.id) || []).filter(id => routes.has(id)).sort((a, b) => a - b), first = routes.get(mine[0]);
    return [v.id, { id: v.id, hasDriver: !!v.driver_id, ok: new Set(mine), loc: v.day_loc || (first ? first.origin : null), free: 0, count: 0 }]; // loc = where it is; free = minute of the day when it is ready again
  }));
  const speed = Math.max(1, simCfg.on ? simCfg.mult : 1), rest = simCfg.on ? simCfg.wait : 10; // minutes of rest at the end of a trip
  const dur = r => Math.max(1, routeKm(r) / SPEED_KMH * 60 / speed); // minutes one trip takes
  const mins = t => { const [h, m] = String(t).split(':'); return +h * 60 + +m; };
  const events = [ // the trips that already exist today (their vehicle is fixed) and the new departure times, in order of time
    ...(await q('SELECT vehicle_id, route_id, depart_time FROM trips WHERE trip_date=CURDATE()')).map(t => ({ min: mins(t.depart_time), route: routes.get(t.route_id), v: t.vehicle_id })),
    ...slots.map(s => ({ min: Math.floor(s.sec / 60), route: routes.get(s.route_id), slot: s }))].filter(e => e.route)
    .sort((a, b) => a.min - b.min || (a.slot ? 1 : 0) - (b.slot ? 1 : 0));
  const made = [];
  for (const e of events) {
    const o = e.route.origin, d = e.route.destination, len = dur(e.route);
    if (e.v) { const f = fleet.get(e.v); if (f) { f.free = Math.max(e.min, f.free) + len + rest; f.loc = d; f.count++; } continue; }
    let best = null, bestKey = null;
    for (const f of fleet.values()) { // who should go? 1) a vehicle already waiting at the start  2) one that can drive back in time  3) whoever is ready soonest (leaves late)
      if (!f.ok.has(e.slot.route_id)) continue;
      const here = f.loc === o, ready = f.free + (here ? 0 : len), tier = ready <= e.min ? (here ? 0 : 1) : 2;
      const key = [f.hasDriver ? 0 : 1, tier, tier === 2 ? ready : 0, f.count, ready]; // then the vehicle with the fewest trips today, so all vehicles get used
      if (!bestKey || cmpKey(key, bestKey) < 0) { best = f; bestKey = key; }
    }
    if (!best) continue; // no vehicle is approved for this route
    const here = best.loc === o;
    best.free = Math.max(e.min, best.free + (here ? 0 : len)) + len + rest; best.loc = d; best.count++;
    made.push([e.slot.schedule_id, e.slot.route_id, best.id, e.slot.depart_time]);
  }
  for (const m of made) await q('INSERT IGNORE INTO trips(schedule_id,route_id,vehicle_id,depart_time,trip_date) VALUES(?,?,?,?,CURDATE())', m);
  if (made.length) io.emit('trips', {});
}

// Creates the login token (valid 12 hours) and the small user record the app keeps.
const sign = u => ({ token: jwt.sign({ id: u.id, role: u.role, name: u.name }, SECRET, { algorithm: 'HS256', expiresIn: '12h' }), user: { id: u.id, name: u.name, role: u.role } });
// Guard for a route: checks the token and the user's role (student / driver / admin), blocks deactivated crew, and records denied access.
const auth = role => async (req, res, next) => {
  try { req.user = jwt.verify((req.headers.authorization || '').replace('Bearer ', ''), SECRET, { algorithms: ['HS256'] }); // A08: only our own algorithm is accepted
    if (role && ![].concat(role).includes(req.user.role)) { audit(req, 'ACCESS_DENIED', `${req.method} ${req.originalUrl.split('?')[0]} as ${req.user.role}`); return res.status(403).json({ error: 'Not allowed' }); } // A01 + A09
    if (req.user.role === 'admin' && req.method !== 'GET') res.on('finish', () => { if (res.statusCode < 400) audit(req, 'ADMIN_ACTION', `${req.method} ${req.originalUrl.split('?')[0]}`); }); // A09: every admin change is on record
    if (req.user.role !== 'student') { const [a] = await q('SELECT active FROM users WHERE id=?', [req.user.id]); if (!a || !a.active) return res.status(401).json({ error: 'This account is deactivated.' }); } // deactivated crew cannot keep using an old login
    next();
  } catch { res.status(401).json({ error: 'Please log in again' }); }
};
// Guard that allows drivers and conductors only.
const crew = auth(['driver', 'conductor']); // drivers AND conductors of a vehicle can use the crew functions
// Wraps a route so any unexpected error becomes a short "Server error" answer instead of crashing or leaking details.
const wrap = fn => (req, res) => fn(req, res).catch(e => { console.error(e); res.status(500).json({ error: 'Server error' }); });
// Distance in kilometres between two GPS points (haversine formula).
const km = (lat1, lng1, lat2, lng2) => { const r = x => x * Math.PI / 180, a = Math.sin(r(lat2 - lat1) / 2) ** 2 +
  Math.cos(r(lat1)) * Math.cos(r(lat2)) * Math.sin(r(lng2 - lng1) / 2) ** 2; return 12742 * Math.asin(Math.sqrt(a)); };

// Road geometry: the server asks the free OSRM demo server ONCE per route (policy: non-commercial, max 1 request/second),
// saves it to route-cache.json, and serves it from there. Students' phones never call OSRM, so usage stays tiny.
const fs = require('fs'), CACHE = __dirname + '/route-cache.json', rk = (a, b, c, d) => `${a},${b},${c},${d}`, sleep = ms => new Promise(r => setTimeout(r, ms));
// Length in km of a whole path made of GPS points.
const pathKm = p => p.reduce((s, c, i) => i ? s + km(p[i - 1][0], p[i - 1][1], c[0], c[1]) : 0, 0);
// The road path of a route (from the road cache, or a straight line if the road is not known yet).
const pathOf = r => roads[rk(r.origin_lat, r.origin_lng, r.dest_lat, r.dest_lng)] || Array.from({ length: 101 }, (_, i) => [r.origin_lat + (r.dest_lat - r.origin_lat) * i / 100, r.origin_lng + (r.dest_lng - r.origin_lng) * i / 100]); // straight line until the road is cached
// Finds the point on the route nearest to a GPS position and returns how many km along the route it is (used for ETA and fares).
const along = (path, lat, lng) => { let bd = 1e9, tt = 0, at = 0, total = 0; // nearest point on the road: km from the start, km off the road, total km
  path.forEach((p, i) => { if (i) tt += km(path[i - 1][0], path[i - 1][1], p[0], p[1]); const d = km(lat, lng, p[0], p[1]); if (d < bd) { bd = d; at = tt; } total = tt; });
  return { km: at, off: bd, total }; };
// Length of a whole route along its road.
const routeKm = r => pathKm(pathOf(r)); // length of a whole route along its road (straight line until the road is cached)
let roads = {}; try { roads = JSON.parse(fs.readFileSync(CACHE, 'utf8')); } catch {}
// Looks up the real road path of every route (OpenStreetMap routing) and saves it in route-cache.json so the vehicle follows roads.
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
// POST /api/register: Creates a student account (name, email, password) after checking the rules, then logs the student in.
app.post('/api/register', rateLimit('register', 10, 3600000), wrap(async (req, res) => {
  const name = clean(req.body.name, 100), email = clean(req.body.email, 120).toLowerCase(), pass = req.body.pass;
  if (name.length < 2 || !goodEmail(email)) return res.status(400).json({ error: 'Enter your full name and a valid email address.' });
  const bad = passwordProblem(pass, email); if (bad) return res.status(400).json({ error: bad });
  if ((await q('SELECT id FROM users WHERE email=?', [email])).length) return res.status(409).json({ error: 'Email already registered.' });
  const r = await q('INSERT INTO users(name,email,password_hash) VALUES(?,?,?)', [name, email, await bcrypt.hash(pass, COST)]);
  audit(req, 'REGISTER', email, r.insertId); res.json(sign({ id: r.insertId, name, role: 'student' }));
}));
// POST /api/login: Logs a user in. Checks the password, locks the account after 8 wrong tries, and returns a token that proves who the user is.
app.post('/api/login', rateLimit('login', 30, 15 * 60000), wrap(async (req, res) => {
  const email = clean(req.body.email, 120).toLowerCase(), pass = String(req.body.pass || '').slice(0, 200);
  if (lockedOut(email)) { audit(req, 'LOGIN_BLOCKED', email); return res.status(429).json({ error: 'Too many failed logins. This account is locked for 15 minutes.' }); }
  const [u] = await q('SELECT * FROM users WHERE email=?', [email]);
  const ok = u ? await bcrypt.compare(pass, u.password_hash) : (await bcrypt.compare(pass, DUMMY_HASH), false); // same work for unknown emails, so timing does not reveal who is registered
  if (!ok) { failLogin(req, email, u ? 'wrong password' : 'unknown email'); return res.status(401).json({ error: 'Wrong email or password.' }); }
  if (!u.active) return res.status(403).json({ error: 'This account is deactivated. Contact the administrator.' });
  fails.delete(email); audit(req, 'LOGIN_OK', email, u.id); res.json(sign(u));
}));

// Password reset: nobody (not even the admin) ever chooses or sees another person's password. A single-use code, valid 30 minutes and stored only as a hash, is "emailed".
// There is no mail server in this project, so the email is printed in the server console (DEMO EMAIL). A real deployment would send it with SMTP and rate-limit /api/reset.
// Creates a one-time code (valid 30 minutes) for password setup/reset. Only a hash is stored; older codes are cancelled.
async function issueCode(userId) {
  await q('UPDATE password_resets SET used=1 WHERE user_id=?', [userId]); // older codes stop working
  const code = crypto.randomBytes(6).toString('hex').toUpperCase().match(/.{4}/g).join('-');
  await q('INSERT INTO password_resets(user_id,token_hash,expires_at) VALUES(?,?,NOW() + INTERVAL 30 MINUTE)', [userId, crypto.createHash('sha256').update(code).digest('hex')]);
  return code;
}
// Stands in for sending an email: prints the message and code in the server console (no mail server in the demo).
const demoMail = (to, subject, code) => console.log(`\n[DEMO EMAIL] To: ${to}\n  Subject: ${subject}\n  Code: ${code}  (valid 30 minutes, single use)\n`);
// POST /api/forgot: Starts a password reset: sends a one-time code to the email. Always answers the same, so nobody can find out which emails exist.
app.post('/api/forgot', rateLimit('forgot', 5, 15 * 60000), wrap(async (req, res) => { // always the same answer, so nobody can test which emails exist
  const email = clean(req.body.email, 120).toLowerCase(), [u] = await q('SELECT id, email FROM users WHERE email=? AND active=1', [email]);
  if (u) { demoMail(u.email, 'Reset your password', await issueCode(u.id)); audit(req, 'RESET_REQUEST', email, u.id); }
  res.json({ ok: true });
}));
// POST /api/reset: Finishes a password reset with the emailed code and a new password. Also used by new drivers/conductors to set their first password.
app.post('/api/reset', rateLimit('reset', 10, 15 * 60000), wrap(async (req, res) => {
  const email = clean(req.body.email, 120).toLowerCase(), code = clean(req.body.code, 30).toUpperCase(), pass = req.body.pass;
  const bad = passwordProblem(pass, email); if (bad) return res.status(400).json({ error: bad });
  const [u] = await q('SELECT id FROM users WHERE email=?', [email]);
  const [tk] = u ? await q('SELECT id FROM password_resets WHERE user_id=? AND token_hash=? AND used=0 AND expires_at > NOW()', [u.id, crypto.createHash('sha256').update(code).digest('hex')]) : [];
  if (!tk) { // wrong or expired code: after 5 wrong tries every open code of that user is cancelled
    if (u) { const n = (resetFails.get(u.id) || 0) + 1; resetFails.set(u.id, n); if (n >= 5) { await q('UPDATE password_resets SET used=1 WHERE user_id=?', [u.id]); resetFails.delete(u.id); audit(req, 'RESET_CODE_LOCKED', email, u.id); } }
    audit(req, 'RESET_FAIL', email); return res.status(400).json({ error: 'Invalid or expired code.' });
  }
  await q('UPDATE users SET password_hash=? WHERE id=?', [await bcrypt.hash(pass, COST), u.id]); await q('UPDATE password_resets SET used=1 WHERE user_id=?', [u.id]); resetFails.delete(u.id);
  audit(req, 'RESET_DONE', email, u.id); res.json({ ok: true });
}));

// 1.1 Student discount: NOT automatic. The student applies with school + student ID number, the admin approves (see /api/admin/discounts).
// GET /api/me: Returns the logged-in student's own discount status and school details.
app.get('/api/me', auth(), wrap(async (req, res) => { const [u] = await q('SELECT discount_status, school, student_id_no FROM users WHERE id=?', [req.user.id]); res.json({ ...u, discount_pct: SET.student_discount }); }));
// GET /api/settings: Returns the fare rules (minimum fare, per-km price, discounts, rounding) that every screen uses to show fares.
app.get('/api/settings', auth(), (_, res) => res.json(SET)); // read by every screen that shows or calculates a fare
// POST /api/me/password: Lets a logged-in user change their own password (must give the current one first).
app.post('/api/me/password', auth(), rateLimit('pw', 10, 15 * 60000), wrap(async (req, res) => {
  const [u] = await q('SELECT password_hash FROM users WHERE id=?', [req.user.id]), pass = req.body.pass;
  if (!u || !(await bcrypt.compare(String(req.body.old || '').slice(0, 200), u.password_hash))) return res.status(400).json({ error: 'Your current password is wrong.' });
  const bad = passwordProblem(pass); if (bad) return res.status(400).json({ error: bad });
  await q('UPDATE users SET password_hash=? WHERE id=?', [await bcrypt.hash(pass, COST), req.user.id]); audit(req, 'PASSWORD_CHANGED'); res.json({ ok: true });
}));
// POST /api/discount/apply: A student applies for the student discount with school and student ID; the admin must approve it.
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
// GET /api/routes: Lists the active routes with distance and fares (regular, student, and what THIS user pays).
app.get('/api/routes', auth(), wrap(async (req, res) => { const rate = await rateOf(req.user.id); // student_fare = price for an approved student, my_fare = what THIS user pays
  res.json((await q(`SELECT id, origin, destination, vehicle_type, fare, origin_lat, origin_lng, dest_lat, dest_lng FROM routes WHERE active=1`)).map(r => ({ ...r, km: +routeKm(r).toFixed(1), fare: fareOf(routeKm(r), 0), student_fare: fareOf(routeKm(r), SET.student_discount / 100), my_fare: fareOf(routeKm(r), rate), discount: rate, path: roads[rk(r.origin_lat, r.origin_lng, r.dest_lat, r.dest_lng)] || null }))); }));
// GET /api/routes/:id/trips: Lists today's trips of one route with the VEHICLE (plate, type, driver), departure time, status and seats taken, so the student can choose a vehicle.
app.get('/api/routes/:id/trips', auth(), wrap(async (req, res) => { await expireUnpaid(); res.json(await q(
  `SELECT t.id, t.depart_time, t.status, v.id AS vehicle_id, v.plate, v.vehicle_type, v.capacity, dr.name AS driver_name, (SELECT COUNT(*) FROM reservations r WHERE r.trip_id=t.id AND r.status IN ('Reserved','Paid','Boarded')) AS taken
   FROM trips t JOIN vehicles v ON v.id=t.vehicle_id LEFT JOIN users dr ON dr.id=v.driver_id WHERE t.route_id=? AND t.trip_date=CURDATE() AND NOT (t.on_demand=1 AND t.status='Ended') ORDER BY t.depart_time`, [req.params.id])); }));
// GET /api/trips/:id/seats: Returns a trip's seat count, vehicle type and which seats are taken (used to draw the seat map).
app.get('/api/trips/:id/seats', auth(), wrap(async (req, res) => {
  await expireUnpaid();
  const [t] = await q('SELECT v.capacity, v.vehicle_type FROM trips t JOIN vehicles v ON v.id=t.vehicle_id WHERE t.id=?', [req.params.id]);
  const taken = (await q(`SELECT seat_no FROM reservations WHERE trip_id=? AND status IN ('Reserved','Paid','Boarded')`, [req.params.id])).map(r => r.seat_no);
  res.json({ capacity: t.capacity, type: t.vehicle_type, taken });
}));

// 3.0 Reservations (fare computed on the server, never trusted from the client)
// POST /api/reservations: A student reserves a seat. The server re-checks the seat and computes the fare itself; the seat is held for 10 minutes until paid.
app.post('/api/reservations', auth('student'), wrap(async (req, res) => {
  const { tripId, seat } = req.body, pickup = req.body.pickup;
  if (!isInt(tripId) || !isInt(seat)) return res.status(400).json({ error: 'Invalid trip or seat.' }); // A05: ids and seat numbers must be whole numbers
  await expireUnpaid(); // an expired hold must not block the seat
  const [held] = await q(`SELECT COUNT(*) AS n FROM reservations WHERE user_id=? AND status='Reserved'`, [req.user.id]);
  if (held.n >= MAX_HELD) return res.status(429).json({ error: `You already hold ${MAX_HELD} unpaid seats. Pay for or cancel one first.` }); // A06: no seat hoarding
  const rate = await rateOf(req.user.id); // only an approved student gets the discount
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
// GET /api/reservations: Lists the logged-in student's own reservations (with time left to pay, driver and plate).
app.get('/api/reservations', auth('student'), wrap(async (req, res) => { await expireUnpaid(); res.json(await q(
  `SELECT r.id, r.trip_id, r.seat_no, r.fare, r.status, r.pickup_km, r.cancel_reason, DATE_FORMAT(t.trip_date,'%b %e') AS trip_day,
    IF(r.status='Reserved', GREATEST(0, ${HOLD_SEC} - TIMESTAMPDIFF(SECOND, r.created_at, NOW())), NULL) AS seconds_left, t.depart_time, t.status AS trip_status, o.origin, o.destination, v.plate, dr.name AS driver_name
   FROM reservations r JOIN trips t ON t.id=r.trip_id JOIN routes o ON o.id=t.route_id JOIN vehicles v ON v.id=t.vehicle_id LEFT JOIN users dr ON dr.id=v.driver_id WHERE r.user_id=? ORDER BY r.id DESC`, [req.user.id])); }));
// DELETE /api/reservations/:id: A student cancels their own unpaid reservation, which frees the seat.
app.delete('/api/reservations/:id', auth('student'), wrap(async (req, res) => {
  const [r] = await q(`SELECT trip_id FROM reservations WHERE id=? AND user_id=? AND status='Reserved'`, [req.params.id, req.user.id]);
  if (!r) return res.status(404).json({ error: 'Reservation not found.' });
  await q(`UPDATE reservations SET status='Cancelled', cancel_reason='user', cancelled_at=NOW() WHERE id=?`, [req.params.id]);
  io.to('trip:' + r.trip_id).emit('seats', { tripId: r.trip_id }); res.json({ ok: true });
}));

// Driver: own trips and trip status (Start / End Trip)
// GET /api/driver/trips: Lists today's trips of the logged-in driver/conductor's vehicle, with the route path and whether a trip runs automatically.
app.get('/api/driver/trips', crew, wrap(async (req, res) => res.json((await q(
  `SELECT t.id, t.depart_time, t.status, r.origin, r.destination, r.origin_lat o_lat, r.origin_lng o_lng, r.dest_lat d_lat, r.dest_lng d_lng
   FROM trips t JOIN vehicles v ON v.id=t.vehicle_id JOIN routes r ON r.id=t.route_id WHERE ? IN (v.driver_id, v.conductor_id) AND t.trip_date=CURDATE() AND (t.on_demand=0 OR t.status<>'Ended') ORDER BY t.depart_time`, [req.user.id])).map(t => { const path = roads[rk(t.o_lat, t.o_lng, t.d_lat, t.d_lng)] || null; return { ...t, path, auto: !!simRuns[t.id], route_km: +(path ? pathKm(path) : km(t.o_lat, t.o_lng, t.d_lat, t.d_lng)).toFixed(1) }; }))));
// POST /api/trips/:id/status: The crew starts or ends a trip. Ending a trip fixes the fare of everyone still on board by the distance travelled.
app.post('/api/trips/:id/status', crew, wrap(async (req, res) => {
  if (!['Ongoing', 'Ended'].includes(req.body.status)) return res.status(400).json({ error: 'Bad status.' });
  if (req.body.status === 'Ongoing') { const [b] = await q(`SELECT o.id FROM trips t JOIN trips o ON o.vehicle_id=t.vehicle_id AND o.status='Ongoing' AND o.id<>t.id WHERE t.id=?`, [req.params.id]);
    if (b) return res.status(409).json({ error: 'This vehicle already has a trip in progress. End it first.' }); }
  const [was] = await q('SELECT status FROM trips WHERE id=?', [req.params.id]); // NEW: what the trip was before, so only a RUNNING trip moves the vehicle
  const r = await q('UPDATE trips t JOIN vehicles v ON v.id=t.vehicle_id SET t.status=? WHERE t.id=? AND ? IN (v.driver_id, v.conductor_id)', [req.body.status, req.params.id, req.user.id]);
  if (!r.affectedRows) return res.status(404).json({ error: 'Trip not found.' });
  if (req.body.status === 'Ended') {
    if (was && was.status === 'Ongoing') { const [tv] = await q('SELECT t.vehicle_id, r.destination FROM trips t JOIN routes r ON r.id=t.route_id WHERE t.id=?', [req.params.id]); if (tv) await q('UPDATE vehicles SET location=? WHERE id=?', [tv.destination, tv.vehicle_id]); } // NEW: same as finishTrip(): the vehicle is now at the destination, and stays there overnight
    const pos = await posOf(req.params.id); for (const p of await q(`SELECT id FROM reservations WHERE trip_id=? AND status='Boarded'`, [req.params.id])) await settleFare(p.id, { at: pos.total, total: pos.total }, 'Alighted'); // anyone still on board rode to the end of the route
  }
  io.to('trip:' + req.params.id).emit('tripStatus', { tripId: +req.params.id, status: req.body.status }); io.emit('trips', {}); res.json({ ok: true });
}));

// 5.0 Real-time tracking: driver pushes GPS, server logs it, computes ETA, broadcasts to the trip room
// last = the latest GPS position of each running trip; seen = which pickup alerts were already sent.
const last = {}, seen = {};
// Real-time (Socket.IO) connections must carry a valid login token.
io.use((socket, next) => { try { socket.user = jwt.verify(socket.handshake.auth.token, SECRET, { algorithms: ['HS256'] }); next(); } catch { next(new Error('auth')); } });
// What each real-time connection can do: join a trip room, join the crew room, send GPS.
io.on('connection', socket => {
  // Join the live room of a trip to receive its seat, location and status updates.
  socket.on('join', tripId => { socket.join('trip:' + tripId); if (last[tripId]) socket.emit('location', last[tripId]); });
  // Crew-only room (passenger names and pickup alerts); only the trip's own driver/conductor may join.
  socket.on('joinCrew', async tripId => { // crew-only room: passenger names and pickup alerts are never broadcast to students
    if (!['driver', 'conductor'].includes(socket.user.role)) return;
    const [ok] = await q(`SELECT t.id FROM trips t JOIN vehicles v ON v.id=t.vehicle_id WHERE t.id=? AND ? IN (v.driver_id, v.conductor_id)`, [tripId, socket.user.id]);
    if (ok) socket.join('crew:' + tripId);
  });
  // A driver's phone sends its GPS position. Only the driver or conductor of that ongoing trip is accepted.
  socket.on('gps', async ({ tripId, lat, lng }) => {
    if (!['driver', 'conductor'].includes(socket.user.role) || typeof lat !== 'number' || typeof lng !== 'number') return;
    const [t] = await q(`SELECT r.origin_lat, r.origin_lng, r.dest_lat, r.dest_lng FROM trips t JOIN vehicles v ON v.id=t.vehicle_id
      JOIN routes r ON r.id=t.route_id WHERE t.id=? AND ? IN (v.driver_id, v.conductor_id) AND t.status='Ongoing'`, [tripId, socket.user.id]);
    if (!t) return;
    await processGps(tripId, lat, lng, t);
  });
});

// Position update of a vehicle: ETA, broadcast, location log and pickup checks. Used by real drivers (socket 'gps') and by the automatic simulation.
// Handles one vehicle position: saves it, computes distance left and ETA, broadcasts it to students and checks pickups. Used by real drivers and by the simulation.
async function processGps(tripId, lat, lng, t) {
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
    if (distKm <= 0.05 && data.progress >= 0.9) { await finishTrip(tripId, total); return; } // the vehicle reached its destination (within 50 m): the trip ends by itself
    // Pickup reservations: alert the crew at 2 km and 500 m before each pickup point; if the bus passes it by 1 km and the passenger did not board, release the seat
    const busKm = along(pathOf(t), lat, lng).km;
    for (const p of await q(`SELECT x.id, x.seat_no, x.pickup_km, COALESCE(u.name,'Passenger') AS name FROM reservations x LEFT JOIN users u ON u.id=x.user_id WHERE x.trip_id=? AND x.pickup_km IS NOT NULL AND x.status IN ('Reserved','Paid')`, [tripId])) {
      const gap = p.pickup_km - busKm;
      if (gap < -1) {
        await q(`UPDATE reservations SET status='NoShow', cancel_reason='noshow', cancelled_at=NOW() WHERE id=? AND status IN ('Reserved','Paid')`, [p.id]);
        await q(`UPDATE payments SET status='Refund due' WHERE reservation_id=? AND status='Paid'`, [p.id]); // refund rule still to be defined for the thesis
        io.to('crew:' + tripId).emit('pickupMissed', { seat: p.seat_no, name: p.name }); io.to('trip:' + tripId).emit('seats', { tripId });
      } else if (gap >= -0.05 && gap <= 0.5 && !seen[p.id + 'c']) { seen[p.id + 'c'] = seen[p.id + 'n'] = 1; io.to('crew:' + tripId).emit('pickupNear', { seat: p.seat_no, name: p.name, gapKm: +gap.toFixed(1), stage: 'arriving' }); }
      else if (gap > 0.5 && gap <= 2 && !seen[p.id + 'n']) { seen[p.id + 'n'] = 1; io.to('crew:' + tripId).emit('pickupNear', { seat: p.seat_no, name: p.name, gapKm: +gap.toFixed(1), stage: 'near' }); }
    }
}

// 4.0 Payment and e-ticket. SANDBOX: simulates a gateway's test mode. A real provider (e.g. PayMongo test keys) would replace
// /checkout with its API call and /sandbox with its webhook; the reservation/ticket logic below stays the same.
const crypto = require('crypto'), QRCode = require('qrcode');
// Compares two secret texts in constant time so an attacker cannot learn them by timing.
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); }; // compares two secrets without leaking where they differ (A04)
// Signs a ticket number with the secret key, so a ticket cannot be forged.
const sig = id => crypto.createHmac('sha256', SECRET).update('ticket' + id).digest('hex').slice(0, 20);
// POST /api/payments/checkout: Starts a SANDBOX payment for the student's own unpaid reservation and returns a test reference (and a test QR).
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
// POST /api/payments/sandbox/:ref: Stands in for the payment gateway's result: marks the payment paid or failed. A real gateway would call this from its own server with a signed message.
app.post('/api/payments/sandbox/:ref', auth('student'), wrap(async (req, res) => { // stands in for the gateway's result callback
  await expireUnpaid();
  const [p] = await q(`SELECT p.id, p.reservation_id FROM payments p JOIN reservations x ON x.id=p.reservation_id WHERE p.reference=? AND x.user_id=? AND p.status IN ('Pending','Expired')`, [req.params.ref, req.user.id]);
  if (!p) return res.status(404).json({ error: 'Payment not found.' });
  if (req.body.result !== 'success') { await q(`UPDATE payments SET status='Failed' WHERE id=?`, [p.id]); return res.json({ ok: false }); }
  const u = await q(`UPDATE reservations SET status='Paid' WHERE id=? AND status='Reserved'`, [p.reservation_id]); // no rows changed = the 10-minute hold already ran out
  if (!u.affectedRows) { await q(`UPDATE payments SET status='Refund due' WHERE id=?`, [p.id]); return res.status(409).json({ error: 'This reservation expired before the payment finished, so the seat was released. The payment is marked for refund.' }); }
  await q(`UPDATE payments SET status='Paid' WHERE id=?`, [p.id]); res.json({ ok: true });
}));
// GET /api/reservations/:id/ticket: Returns the signed QR e-ticket of a PAID reservation owned by the student.
app.get('/api/reservations/:id/ticket', auth('student'), wrap(async (req, res) => {
  const [r] = await q(`SELECT id FROM reservations WHERE id=? AND user_id=? AND status IN ('Paid','Boarded')`, [req.params.id, req.user.id]);
  if (!r) return res.status(404).json({ error: 'No e-ticket yet. Complete payment first.' });
  const code = `${r.id}.${sig(r.id)}`; res.json({ code, qr: await QRCode.toDataURL(code, { width: 300, margin: 1 }) });
}));
// Driver: validate a scanned ticket (signature + must belong to this driver's ongoing trip + single use) and list passengers
// ---- Distance-based fares. The booked fare is the full-route estimate. While the vehicle runs, a boarded passenger's fare follows the kilometres travelled
// (boarding point -> current position); it is final when they get off or the trip ends. Prepaid money above the final fare is recorded as a refund to return.
// Where the vehicle of a trip is now, in km from the start of its route.
async function posOf(tripId) { // where the vehicle is now, in km from the start of its route (at = null while there is no GPS signal)
  const [t] = await q('SELECT r.origin_lat, r.origin_lng, r.dest_lat, r.dest_lng FROM trips x JOIN routes r ON r.id=x.route_id WHERE x.id=?', [tripId]);
  if (!t) return { at: null, total: 0 };
  const path = pathOf(t), b = last[tripId]; return { at: b ? along(path, b.lat, b.lng).km : null, total: pathKm(path) };
}
// Fixes a passenger's final fare from the distance travelled (boarding point to where they got off), and records any prepaid amount to return.
async function settleFare(id, pos, status) {
  const [r] = await q('SELECT status, board_km, disc_rate, fare FROM reservations WHERE id=?', [id]);
  if (!r || r.status !== 'Boarded') return r ? +r.fare : 0; // already settled: never settle twice (it would erase the refund)
  if (pos.at == null) { await q('UPDATE reservations SET status=? WHERE id=?', [status, id]); return +r.fare; } // no GPS signal: the booked fare stays
  const from = r.board_km || 0, drop = Math.min(pos.total, Math.max(from, pos.at)), fare = fareOf(drop - from, +r.disc_rate);
  await q('UPDATE reservations SET status=?, drop_km=?, fare=? WHERE id=?', [status, drop, fare, id]);
  await q(`UPDATE payments SET amount=? WHERE reservation_id=? AND method='Cash'`, [fare, id]);
  await q(`UPDATE payments SET refund=GREATEST(0, amount - ?), amount=LEAST(amount, ?) WHERE reservation_id=? AND method<>'Cash' AND status='Paid'`, [fare, fare, id]);
  return fare;
}
// Ends a trip at its destination: marks it Ended, fixes the fare of everyone still on board (they rode to the end) and tells every screen. Does nothing if the trip is not Ongoing.
async function finishTrip(tripId, total) {
  const u = await q(`UPDATE trips SET status='Ended' WHERE id=? AND status='Ongoing'`, [tripId]); if (!u.affectedRows) return false;
  const [tv] = await q('SELECT t.vehicle_id, r.destination FROM trips t JOIN routes r ON r.id=t.route_id WHERE t.id=?', [tripId]);
  if (tv) await q('UPDATE vehicles SET location=? WHERE id=?', [tv.destination, tv.vehicle_id]); // it is now at the destination, and stays there overnight
  for (const p of await q(`SELECT id FROM reservations WHERE trip_id=? AND status='Boarded'`, [tripId])) await settleFare(p.id, { at: total, total }, 'Alighted');
  delete last[tripId];
  io.to('trip:' + tripId).emit('tripStatus', { tripId, status: 'Ended' }); io.to('trip:' + tripId).emit('seats', { tripId }); io.emit('trips', {});
  return true;
}
// GET /api/reservations/:id/meter: Returns the student's live fare while riding (kilometres travelled so far and the fare now), or the final fare.
app.get('/api/reservations/:id/meter', auth('student'), wrap(async (req, res) => { // the student's live fare while riding
  const [r] = await q(`SELECT x.trip_id, x.status, x.fare, x.board_km, x.drop_km, x.disc_rate, COALESCE(p.refund,0) AS refund FROM reservations x LEFT JOIN payments p ON p.reservation_id=x.id WHERE x.id=? AND x.user_id=?`, [req.params.id, req.user.id]);
  if (!r) return res.status(404).json({ error: 'Not found.' });
  if (r.status === 'Alighted') return res.json({ status: r.status, km: +Math.max(0, (r.drop_km || 0) - (r.board_km || 0)).toFixed(1), fare: +r.fare, refund: +r.refund });
  if (r.status !== 'Boarded') return res.json({ status: r.status, fare: +r.fare });
  const pos = await posOf(r.trip_id), km = pos.at == null ? 0 : Math.max(0, pos.at - (r.board_km || 0));
  res.json({ status: r.status, km: +km.toFixed(1), fare: fareOf(km, +r.disc_rate) });
}));
// POST /api/tickets/validate: The crew scans a ticket: checks the signature, that it belongs to this crew's ongoing trip and was not used, then marks the student boarded.
app.post('/api/tickets/validate', crew, wrap(async (req, res) => {
  const [idStr, sg] = String(req.body.code || '').trim().split('.'), id = +idStr;
  if (!id || !safeEq(sg, sig(id))) return res.status(400).json({ error: 'Invalid ticket.' });
  const [r] = await q(`SELECT x.trip_id, x.status, x.seat_no, u.name FROM reservations x JOIN users u ON u.id=x.user_id JOIN trips t ON t.id=x.trip_id
    JOIN vehicles v ON v.id=t.vehicle_id WHERE x.id=? AND ? IN (v.driver_id, v.conductor_id) AND t.status='Ongoing'`, [id, req.user.id]);
  if (!r) return res.status(400).json({ error: 'This ticket is not for your ongoing trip.' });
  if (r.status === 'Boarded') return res.status(409).json({ error: `${r.name} already boarded (ticket already used).` });
  if (r.status !== 'Paid') return res.status(400).json({ error: 'Ticket is unpaid or cancelled.' });
  await q(`UPDATE reservations SET status='Boarded', board_km=? WHERE id=?`, [(await posOf(r.trip_id)).at, id]); res.json({ name: r.name, seat_no: r.seat_no });
}));
// GET /api/trips/:id/passengers: Lists everyone holding or occupying a seat on the crew's trip, with the live fare of those on board.
app.get('/api/trips/:id/passengers', crew, wrap(async (req, res) => { // everyone currently occupying or holding a seat (app + walk-in), with the live fare of those on board
  const rows = await q(`SELECT x.id, x.seat_no, x.status, x.source, x.fare, x.pickup_km, x.board_km, x.disc_rate, COALESCE(u.name,'Walk-in') AS name FROM reservations x LEFT JOIN users u ON u.id=x.user_id
   JOIN trips t ON t.id=x.trip_id JOIN vehicles v ON v.id=t.vehicle_id WHERE x.trip_id=? AND ? IN (v.driver_id, v.conductor_id) AND x.status IN ('Reserved','Paid','Boarded') ORDER BY x.seat_no`, [req.params.id, req.user.id]);
  const pos = await posOf(req.params.id);
  res.json(rows.map(r => { const km = r.status === 'Boarded' && pos.at != null ? Math.max(0, pos.at - (r.board_km || 0)) : 0; return { ...r, km_now: +km.toFixed(1), fare_now: r.status === 'Boarded' ? fareOf(km, +r.disc_rate) : +r.fare }; }));
}));
// POST /api/trips/:id/walkin: The crew marks seats as taken by walk-in (cash) passengers. The fare starts at the minimum and follows the distance travelled.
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
// POST /api/reservations/:id/crew: The crew marks a passenger boarded, or got off (which fixes the final fare by distance).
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
// Guard that allows the admin only.
const admin = auth('admin');
// GET /api/admin/overview: Admin: today's numbers (bookings, on board, unpaid, money collected, refunds) and the next departures.
app.get('/api/admin/overview', admin, wrap(async (_, res) => { // data for the admin dashboard cards, revenue chart, utilization, upcoming departures
  const [c] = await q(`SELECT
    (SELECT COUNT(*) FROM reservations WHERE DATE(created_at)=CURDATE() AND status NOT IN ('Cancelled','NoShow')) AS today_booked,
    (SELECT COUNT(*) FROM reservations x JOIN trips t ON t.id=x.trip_id WHERE t.trip_date=CURDATE() AND x.source='app' AND x.status NOT IN ('Cancelled','NoShow')) AS online_today,
    (SELECT COUNT(*) FROM reservations x JOIN trips t ON t.id=x.trip_id WHERE t.trip_date=CURDATE() AND x.source='walkin') AS walkins_today,
    (SELECT COUNT(*) FROM reservations x JOIN trips t ON t.id=x.trip_id WHERE t.trip_date=CURDATE() AND x.status IN ('Boarded','Alighted')) AS boarded_today,
    (SELECT COUNT(*) FROM reservations x JOIN trips t ON t.id=x.trip_id WHERE t.trip_date=CURDATE() AND x.status='Boarded') AS boarded,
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
// money collected in a period, with the bars for the chart
app.get('/api/admin/income', admin, wrap(async (req, res) => { 
  const period = ['today', 'week', 'month', 'year'].includes(req.query.period) ? req.query.period : 'today';
  const from = { today: 'CURDATE()', week: 'CURDATE() - INTERVAL 6 DAY', month: `DATE_FORMAT(CURDATE(), '%Y-%m-01')`, year: 'MAKEDATE(YEAR(CURDATE()), 1)' }[period];            // fixed SQL text, never user input
  const bucket = { today: 'HOUR(p.created_at)', week: `DATE_FORMAT(p.created_at, '%Y-%m-%d')`, month: 'DAY(p.created_at)', year: 'MONTH(p.created_at)' }[period];      // one bar per hour / day / day / month
  const [tot] = await q(`SELECT COALESCE(SUM(CASE WHEN p.status='Paid' THEN p.amount END), 0) AS total, COALESCE(SUM(p.refund), 0) AS refunds FROM payments p WHERE p.created_at >= ${from}`);
  const [bk] = await q(`SELECT COUNT(*) AS n FROM reservations WHERE created_at >= ${from} AND status NOT IN ('Cancelled','NoShow')`);
  const byRoute = await q(`SELECT r.id, r.origin, r.destination, COALESCE(SUM(p.amount), 0) AS revenue FROM routes r
    LEFT JOIN trips t ON t.route_id=r.id LEFT JOIN reservations x ON x.trip_id=t.id LEFT JOIN payments p ON p.reservation_id=x.id AND p.status='Paid' AND p.created_at >= ${from}
    GROUP BY r.id, r.origin, r.destination HAVING revenue > 0 ORDER BY revenue DESC`);
  const got = new Map((await q(`SELECT ${bucket} AS k, SUM(p.amount) AS total FROM payments p WHERE p.status='Paid' AND p.created_at >= ${from} GROUP BY k`)).map(r => [String(r.k), +r.total]));
  const now = new Date(), MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'], p2 = n => String(n).padStart(2, '0'), chart = [];
  if (period === 'today') for (let h = 0; h < 24; h++) chart.push({ label: `${h}h`, total: got.get(String(h)) || 0 });
  if (period === 'week') for (let i = 6; i >= 0; i--) { const d = new Date(now); d.setDate(d.getDate() - i); chart.push({ label: d.toLocaleDateString('en-US', { weekday: 'short' }), total: got.get(`${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`) || 0 }); }
  if (period === 'month') for (let d = 1; d <= now.getDate(); d++) chart.push({ label: String(d), total: got.get(String(d)) || 0 });
  if (period === 'year') for (let m = 1; m <= now.getMonth() + 1; m++) chart.push({ label: MON[m - 1], total: got.get(String(m)) || 0 });
  res.json({ period, total: +tot.total, refunds: +tot.refunds, bookings: bk.n, byRoute: byRoute.map(r => ({ ...r, revenue: +r.revenue })), chart });
}));
// GET /api/admin/report: Admin: money collected per route.
app.get('/api/admin/report', admin, wrap(async (_, res) => res.json(await q(
  `SELECT r.id, r.origin, r.destination,
    (SELECT COUNT(*) FROM trips t WHERE t.route_id=r.id) AS trips,
    (SELECT COALESCE(SUM(v.capacity),0) FROM trips t JOIN vehicles v ON v.id=t.vehicle_id WHERE t.route_id=r.id) AS seats,
    (SELECT COUNT(*) FROM reservations x JOIN trips t ON t.id=x.trip_id WHERE t.route_id=r.id AND x.status NOT IN ('Cancelled','NoShow')) AS booked,
    (SELECT COUNT(*) FROM reservations x JOIN trips t ON t.id=x.trip_id WHERE t.route_id=r.id AND x.status='Boarded') AS boarded,
    (SELECT COALESCE(SUM(p.amount),0) FROM payments p JOIN reservations x ON x.id=p.reservation_id JOIN trips t ON t.id=x.trip_id WHERE t.route_id=r.id AND p.status='Paid') AS revenue
   FROM routes r`))));
// GET /api/admin/reservations: Admin: the latest bookings with payment status.
app.get('/api/admin/reservations', admin, wrap(async (_, res) => res.json(await q(
  `SELECT x.id, COALESCE(u.name,'Walk-in') AS name, o.origin, o.destination, t.depart_time, DATE_FORMAT(t.trip_date,'%b %e') AS trip_day, x.cancel_reason, x.seat_no, x.fare, x.status, p.method, p.status AS pay_status, p.reference
   FROM reservations x LEFT JOIN users u ON u.id=x.user_id JOIN trips t ON t.id=x.trip_id JOIN routes o ON o.id=t.route_id
   LEFT JOIN payments p ON p.reservation_id=x.id ORDER BY x.id DESC LIMIT 100`))));
// (route edit / delete: see the Sprint 5 block below)

// POST /api/admin/trips: Admin: adds a daily departure time (schedule) for a route and creates today's trip.
app.post('/api/admin/trips', admin, wrap(async (req, res) => {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(req.body.time || '')) return res.status(400).json({ error: 'Time must be HH:MM (24-hour).' });
  const [v] = await q('SELECT vehicle_id FROM vehicle_routes WHERE route_id=? LIMIT 1', [req.body.routeId]);
  if (!v) return res.status(400).json({ error: 'No vehicle is on this route yet. Add one under Manage > Vehicles on this route.' });
  const [dup] = await q('SELECT id FROM schedules WHERE route_id=? AND depart_time=? AND active=1', [req.body.routeId, req.body.time]);
  if (dup) return res.status(409).json({ error: 'That departure time already exists for this route.' });
  await q('INSERT INTO schedules(route_id,vehicle_id,depart_time) VALUES(?,NULL,?)', [req.body.routeId, req.body.time]); // no fixed vehicle: whoever is free at the start goes
  await generateToday(); res.json({ ok: true }); // the time repeats every day; today's trip is created right away
}));

// Student discount review (Process 6.0): approve, reject or revoke
// GET /api/admin/discounts: Admin: lists student discount requests (waiting first), with a flag for school emails.
app.get('/api/admin/discounts', admin, wrap(async (_, res) => res.json((await q(
  `SELECT id, name, email, school, student_id_no, discount_status FROM users WHERE role='student' AND discount_status<>'none'
   ORDER BY FIELD(discount_status,'pending','approved','rejected'), id DESC LIMIT 100`)).map(u => ({ ...u, school_email: isSchoolEmail(u.email) })))));
// PUT /api/admin/discounts/:id: Admin: approves or rejects (or removes) a student's discount.
app.put('/api/admin/discounts/:id', admin, wrap(async (req, res) => {
  const r = await q(`UPDATE users SET discount_status=? WHERE id=? AND role='student' AND discount_status<>'none'`, [req.body.approved ? 'approved' : 'rejected', req.params.id]);
  if (!r.affectedRows) return res.status(404).json({ error: 'Application not found.' }); res.json({ ok: true });
}));

// ---- Sprint 5: settings, edit / delete for routes, terminals, vehicles and accounts, password reset -------------------
// Runs several database changes as ONE transaction: all succeed or none do.
const tx = async fn => { const c = await pool.getConnection(); try { await c.beginTransaction(); const out = await fn((sql, p = []) => c.query(sql, p).then(r => r[0])); await c.commit(); return out; } catch (e) { await c.rollback(); throw e; } finally { c.release(); } };
// True if a trip is running or has active bookings (blocks deleting things in use).
const busy = async (col, id) => (await q(`SELECT 1 AS x FROM trips t WHERE t.${col}=? AND (t.status='Ongoing' OR EXISTS (SELECT 1 FROM reservations x WHERE x.trip_id=t.id AND x.status IN ('Reserved','Paid','Boarded'))) LIMIT 1`, [id])).length > 0; // col is always 'route_id' or 'vehicle_id' (never user input)
// True if something already has booking history (so it is retired, not erased).
const hasHistory = async (col, id) => (await q(`SELECT 1 AS x FROM reservations x JOIN trips t ON t.id=x.trip_id WHERE t.${col}=? LIMIT 1`, [id])).length > 0;
const BUSY_MSG = 'There is an ongoing trip or an active booking. Try again when they are finished.';
// Deletes a route/vehicle completely if never booked, otherwise retires it (active=0) so reports and old tickets stay correct.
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
// PUT /api/admin/settings: Admin: saves the fare rules after checking every value, and pushes them to all open screens.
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
// PUT /api/admin/routes/:id: Admin: edits a route (vehicle type and stops).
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
// DELETE /api/admin/routes/:id: Admin: deletes a route, or retires it if it already has booking history.
app.delete('/api/admin/routes/:id', admin, wrap(async (req, res) => {
  const [r] = await q('SELECT id FROM routes WHERE id=? AND active=1', [req.params.id]); if (!r) return res.status(404).json({ error: 'Route not found.' });
  if (await busy('route_id', r.id)) return res.status(409).json({ error: BUSY_MSG });
  res.json({ ok: true, result: await removeWhere('route_id', 'routes', r.id) });
}));

// Terminals: rename / move (routes that use it follow) and delete (only when no route uses it)
// Finds the routes that use a terminal.
const usedBy = async t => q(`SELECT id, origin, destination FROM routes WHERE active=1 AND ((origin=? AND origin_lat=? AND origin_lng=?) OR (destination=? AND dest_lat=? AND dest_lng=?))`, [t.name, t.lat, t.lng, t.name, t.lat, t.lng]);
// PUT /api/admin/terminals/:id: Admin: renames or moves a terminal.
app.put('/api/admin/terminals/:id', admin, wrap(async (req, res) => {
  const [t] = await q('SELECT * FROM terminals WHERE id=?', [req.params.id]); if (!t) return res.status(404).json({ error: 'Terminal not found.' });
  const name = clean(req.body.name, 80), lat = +req.body.lat, lng = +req.body.lng;
  if (!name || req.body.lat == null || req.body.lng == null || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return res.status(400).json({ error: 'Enter a name and place the terminal on the map.' });
  const used = await usedBy(t);
  if ((lat !== t.lat || lng !== t.lng)) for (const r of used) if (await busy('route_id', r.id)) return res.status(409).json({ error: `Route ${r.origin} → ${r.destination} is busy, so the terminal cannot move now. ${BUSY_MSG}` });
  try { await tx(async x => { await x('UPDATE terminals SET name=?, lat=?, lng=? WHERE id=?', [name, lat, lng, t.id]);
    await x('UPDATE routes SET origin=?, origin_lat=?, origin_lng=? WHERE origin=? AND origin_lat=? AND origin_lng=?', [name, lat, lng, t.name, t.lat, t.lng]);
    await x('UPDATE routes SET destination=?, dest_lat=?, dest_lng=? WHERE destination=? AND dest_lat=? AND dest_lng=?', [name, lat, lng, t.name, t.lat, t.lng]); }); }
  catch (e) { if (e.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'A terminal with that name already exists.' }); throw e; }
  warmRoads().catch(() => {}); res.json({ ok: true });
}));
// DELETE /api/admin/terminals/:id: Admin: deletes a terminal that no route uses.
app.delete('/api/admin/terminals/:id', admin, wrap(async (req, res) => {
  const [t] = await q('SELECT * FROM terminals WHERE id=?', [req.params.id]); if (!t) return res.status(404).json({ error: 'Terminal not found.' });
  const [u] = await usedBy(t); if (u) return res.status(409).json({ error: `Route ${u.origin} → ${u.destination} uses this terminal. Edit or delete that route first.` });
  await q('DELETE FROM terminals WHERE id=?', [t.id]); res.json({ ok: true });
}));

// Vehicles: edit plate / seats and delete
// PUT /api/admin/vehicles/:id/details: Admin: changes a vehicle's plate, type or seat count (never below a seat that is in use).
app.put('/api/admin/vehicles/:id/details', admin, wrap(async (req, res) => {
  const plate = clean(req.body.plate, 20).toUpperCase(), cap = +req.body.capacity;
  if (!/^[A-Z0-9][A-Z0-9 -]{1,19}$/.test(plate) || !(cap >= 1 && cap <= 60)) return res.status(400).json({ error: 'Enter a plate number (letters, numbers, spaces, dashes) and a seat count (1-60).' });
  const [v] = await q('SELECT id FROM vehicles WHERE id=? AND active=1', [req.params.id]); if (!v) return res.status(404).json({ error: 'Vehicle not found.' });
  const [m] = await q(`SELECT MAX(x.seat_no) AS n FROM reservations x JOIN trips t ON t.id=x.trip_id WHERE t.vehicle_id=? AND x.status IN ('Reserved','Paid','Boarded')`, [v.id]);
  if (m.n > cap) return res.status(409).json({ error: `Seat ${m.n} is in use right now, so the vehicle cannot have fewer than ${m.n} seats yet.` });
  try { await q('UPDATE vehicles SET plate=?, capacity=?, vehicle_type=COALESCE(?, vehicle_type) WHERE id=?', [plate, cap, VTYPES.includes(req.body.vehicle_type) ? req.body.vehicle_type : null, v.id]); } catch (e) { if (e.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'That plate number already exists.' }); throw e; }
  io.emit('trips', {}); res.json({ ok: true });
}));
// DELETE /api/admin/vehicles/:id: Admin: removes a vehicle, or retires it if it has booking history.
app.delete('/api/admin/vehicles/:id', admin, wrap(async (req, res) => {
  const [v] = await q('SELECT id FROM vehicles WHERE id=? AND active=1', [req.params.id]); if (!v) return res.status(404).json({ error: 'Vehicle not found.' });
  if (await busy('vehicle_id', v.id)) return res.status(409).json({ error: BUSY_MSG });
  res.json({ ok: true, result: await removeWhere('vehicle_id', 'vehicles', v.id) });
}));

// Accounts: list, deactivate crew
// GET /api/admin/users: Admin: lists accounts (without passwords) for the Accounts tab.
app.get('/api/admin/users', admin, wrap(async (_, res) => res.json(await q(
  `SELECT u.id, u.name, u.email, u.role, u.active, u.discount_status, (SELECT COUNT(*) FROM reservations x WHERE x.user_id=u.id) AS bookings FROM users u
   ORDER BY FIELD(u.role,'admin','driver','conductor','student'), u.name LIMIT 500`))));
// The admin cannot edit emails, delete accounts or set passwords (privacy): the only account action is to deactivate or reactivate a driver/conductor. Students manage their own account.
// PUT /api/admin/users/:id/active: Admin: deactivates or reactivates a driver/conductor. Accounts are never deleted and passwords are never touched (privacy).
app.put('/api/admin/users/:id/active', admin, wrap(async (req, res) => {
  const [u] = await q('SELECT id, role FROM users WHERE id=?', [req.params.id]);
  if (!u || !['driver', 'conductor'].includes(u.role)) return res.status(400).json({ error: 'Only driver and conductor accounts can be deactivated here.' });
  await q('UPDATE users SET active=? WHERE id=?', [req.body.active ? 1 : 0, u.id]); res.json({ ok: true });
}));

// Option B: the admin sets up crew, vehicles and approved routes; the crew starts trips "now" only on routes approved for their vehicle.
// GET /api/crew/routes: Crew: the routes this crew's vehicle is approved to run, for starting an extra trip.
app.get('/api/crew/routes', crew, wrap(async (req, res) => res.json(await q(
  `SELECT r.id AS route_id, r.origin, r.destination, r.vehicle_type, v.id AS vehicle_id, v.plate FROM vehicle_routes vr JOIN vehicles v ON v.id=vr.vehicle_id
   JOIN routes r ON r.id=vr.route_id WHERE ? IN (v.driver_id, v.conductor_id) AND r.active=1 AND v.active=1 ORDER BY v.id, r.origin`, [req.user.id]))));
// POST /api/crew/trips: Crew: starts an extra trip right now on an approved route.
app.post('/api/crew/trips', crew, wrap(async (req, res) => { // "Start a trip now": vehicles usually leave when full, not at a fixed time
  const { vehicleId, routeId } = req.body;
  const [ok] = await q(`SELECT v.id FROM vehicles v JOIN vehicle_routes vr ON vr.vehicle_id=v.id WHERE v.id=? AND vr.route_id=? AND ? IN (v.driver_id, v.conductor_id)`, [vehicleId, routeId, req.user.id]);
  if (!ok) return res.status(403).json({ error: 'This vehicle is not approved for that route.' });
  const [busy] = await q(`SELECT id FROM trips WHERE vehicle_id=? AND status='Ongoing'`, [vehicleId]);
  if (busy) return res.status(409).json({ error: 'This vehicle already has a trip in progress. End it first.' });
  const r = await q(`INSERT INTO trips(route_id,vehicle_id,depart_time,trip_date,status,on_demand) VALUES(?,?,CURTIME(),CURDATE(),'Ongoing',1)`, [routeId, vehicleId]);
  io.emit('trips', { routeId: +routeId }); res.json({ id: r.insertId });
}));
// GET /api/admin/crew: Admin: lists drivers and conductors (for assigning them to vehicles).
app.get('/api/admin/crew', admin, wrap(async (_, res) => res.json(await q(`SELECT id, name, email, role, active FROM users WHERE role IN ('driver','conductor') ORDER BY name`))));
// POST /api/admin/crew: Admin: invites a driver/conductor. No password is entered; the person gets a one-time code and sets their own.
app.post('/api/admin/crew', admin, wrap(async (req, res) => { // the admin enters name, email and role only. The crew member receives a one-time code and sets their own password.
  const name = clean(req.body.name, 100), email = clean(req.body.email, 120).toLowerCase(), role = req.body.role === 'conductor' ? 'conductor' : 'driver';
  if (name.length < 2 || !goodEmail(email)) return res.status(400).json({ error: 'Enter the name and a valid email.' });
  if ((await q('SELECT id FROM users WHERE email=?', [email])).length) return res.status(409).json({ error: 'Email already registered.' });
  const r = await q('INSERT INTO users(name,email,password_hash,role) VALUES(?,?,?,?)', [name, email, await bcrypt.hash(crypto.randomBytes(16).toString('hex'), COST), role]); // unusable until the person sets a password
  demoMail(email, 'Welcome: set your password in the Student PUV app', await issueCode(r.insertId)); res.json({ ok: true });
}));
// GET /api/admin/vehicles: Admin: lists vehicles with type, seats, driver, conductor and approved routes.
app.get('/api/admin/vehicles', admin, wrap(async (_, res) => {
  const vs = await q(`SELECT v.id, v.plate, v.capacity, v.vehicle_type, v.driver_id, v.conductor_id, d.name AS driver_name, c.name AS conductor_name FROM vehicles v
    LEFT JOIN users d ON d.id=v.driver_id LEFT JOIN users c ON c.id=v.conductor_id WHERE v.active=1 ORDER BY v.id`);
  const vr = await q('SELECT vehicle_id, route_id FROM vehicle_routes');
  res.json(vs.map(x => ({ ...x, routes: vr.filter(y => y.vehicle_id === x.id).map(y => y.route_id) })));
}));
// POST /api/admin/vehicles: Admin: adds a vehicle (plate, type, number of passenger seats).
app.post('/api/admin/vehicles', admin, wrap(async (req, res) => {
  const plate = clean(req.body.plate, 20).toUpperCase(), cap = +req.body.capacity;
  if (!/^[A-Z0-9][A-Z0-9 -]{1,19}$/.test(plate) || !(cap >= 1 && cap <= 60)) return res.status(400).json({ error: 'Enter a plate number (letters, numbers, spaces, dashes) and a seat count (1-60).' });
  try { await q('INSERT INTO vehicles(plate,capacity,vehicle_type) VALUES(?,?,?)', [plate, cap, VTYPES.includes(req.body.vehicle_type) ? req.body.vehicle_type : 'Jeepney']); } catch (e) { if (e.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'That plate number already exists.' }); throw e; }
  res.json({ ok: true });
}));
// PUT /api/admin/vehicles/:id: Admin: assigns the driver and conductor of a vehicle.
app.put('/api/admin/vehicles/:id', admin, wrap(async (req, res) => { // assign driver and/or conductor (null = nobody)
  const d = req.body.driver_id || null, c = req.body.conductor_id || null, has = async (id, role) => !id || (await q('SELECT id FROM users WHERE id=? AND role=?', [id, role])).length > 0;
  if (!(await has(d, 'driver')) || !(await has(c, 'conductor'))) return res.status(400).json({ error: 'Pick a driver for the driver slot and a conductor for the conductor slot.' });
  for (const [pid, col] of [[d, 'driver_id'], [c, 'conductor_id']]) // col is a fixed word, never user input
    if (pid && (await q(`SELECT id FROM vehicles WHERE ${col}=? AND id<>? AND active=1`, [pid, req.params.id])).length)
      return res.status(409).json({ error: 'That person is already assigned to another vehicle.' });
  await q('UPDATE vehicles SET driver_id=?, conductor_id=? WHERE id=?', [d, c, req.params.id]); res.json({ ok: true });
}));
// PUT /api/admin/vehicles/:id/routes/:rid: Admin: approves or removes a route for a vehicle (crew can only run approved routes).

const busyPair = async (vehicleId, routeIds) => { // a trip is running, or a seat is still booked, for this vehicle on these routes
  const ph = routeIds.map(() => '?').join(','); // one ? per route id (numbers only)
  return (await q(`SELECT 1 AS x FROM trips t WHERE t.vehicle_id=? AND t.route_id IN (${ph}) AND (t.status='Ongoing' OR EXISTS
    (SELECT 1 FROM reservations x WHERE x.trip_id=t.id AND x.status IN ('Reserved','Paid','Boarded'))) LIMIT 1`, [vehicleId, ...routeIds])).length > 0;
};

async function setVehicleRoutes(vehicleId, routeIds, approved) { // add or remove ONE vehicle on a route (both directions together). Returns null when done, or { status, error }.
  const ids = (Array.isArray(routeIds) ? routeIds : []).map(Number).filter(Number.isInteger);
  if (!ids.length) return { status: 400, error: 'No route given.' };
  const [v] = await q('SELECT id FROM vehicles WHERE id=? AND active=1', [vehicleId]);
  if (!v) return { status: 404, error: 'Vehicle not found.' };
  const ph = ids.map(() => '?').join(',');
  if (approved) { for (const id of ids) await q('INSERT IGNORE INTO vehicle_routes(vehicle_id,route_id) VALUES(?,?)', [v.id, id]); return null; }
  if (await busyPair(v.id, ids)) return { status: 409, error: 'This vehicle has a trip running or seats booked on this route. Remove it after those trips are finished.' };
  await q(`DELETE t FROM trips t WHERE t.vehicle_id=? AND t.route_id IN (${ph}) AND t.trip_date=CURDATE() AND t.status='Scheduled' AND NOT EXISTS (SELECT 1 FROM reservations x WHERE x.trip_id=t.id)`, [v.id, ...ids]); // today's unbooked trips go back to the dispatcher
  await q(`UPDATE trips SET status='Ended' WHERE vehicle_id=? AND route_id IN (${ph}) AND status='Scheduled'`, [v.id, ...ids]);
  await q(`DELETE FROM vehicle_routes WHERE vehicle_id=? AND route_id IN (${ph})`, [v.id, ...ids]);
  await generateToday(); io.emit('trips', {}); // the freed departures get another vehicle
  return null;
}

app.put('/api/admin/vehicles/:id/routes', admin, wrap(async (req, res) => { // add/remove a vehicle on a route (both directions in one call)
  const err = await setVehicleRoutes(req.params.id, req.body.routeIds, !!req.body.approved);
  if (err) return res.status(err.status).json({ error: err.error });
  res.json({ ok: true });
}));

app.put('/api/admin/vehicles/:id/routes/:rid', admin, wrap(async (req, res) => { // approve / remove a route for a vehicle (single route, same safety check)
  const err = await setVehicleRoutes(req.params.id, [req.params.rid], !!req.body.approved);
  if (err) return res.status(err.status).json({ error: err.error });
  res.json({ ok: true });
}));
// Makes sure the terminal list exists and contains the terminals of existing routes.
async function ensureTerminals() { // list of terminals for the admin route picker. Created automatically from existing routes, so no re-import is needed.
  await q(`CREATE TABLE IF NOT EXISTS terminals (id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(80) NOT NULL UNIQUE, lat DOUBLE NOT NULL, lng DOUBLE NOT NULL)`);
  await q(`INSERT IGNORE INTO terminals(name,lat,lng) SELECT origin, origin_lat, origin_lng FROM routes WHERE active=1 UNION SELECT destination, dest_lat, dest_lng FROM routes WHERE active=1`);
}
// Remembers recent place searches and keeps to the search service's one-request-per-second rule.
const geoCache = new Map(); let lastGeo = 0;
// GET /api/admin/geocode: Admin: searches a place name on OpenStreetMap to find coordinates for a new terminal.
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
// GET /api/admin/terminals: Admin: lists terminals for the route picker.
app.get('/api/admin/terminals', admin, wrap(async (_, res) => res.json(await q('SELECT id, name, lat, lng FROM terminals ORDER BY name'))));
// POST /api/admin/terminals: Admin: saves a new terminal (name and coordinates).
app.post('/api/admin/terminals', admin, wrap(async (req, res) => {
  const name = clean(req.body.name, 80), lat = +req.body.lat, lng = +req.body.lng;
  if (!name || req.body.lat == null || req.body.lng == null || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return res.status(400).json({ error: 'Enter a name and click the map to place the terminal.' });
  try { await q('INSERT INTO terminals(name,lat,lng) VALUES(?,?,?)', [name, lat, lng]); } catch (e) { if (e.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'A terminal with that name already exists.' }); throw e; }
  res.json({ ok: true });
}));
// POST /api/admin/routes: Admin: creates a route from two terminals and a vehicle type. BOTH directions (A to B and B to A) are created together; the road paths are looked up and cached.
app.post('/api/admin/routes', admin, wrap(async (req, res) => { // a route = origin terminal + destination terminal + vehicle type. BOTH directions are created together (A to B and B to A); coordinates come from the terminals and the fare is computed from the distance (see Settings)
  const [o] = await q('SELECT * FROM terminals WHERE id=?', [req.body.originId]), [d] = await q('SELECT * FROM terminals WHERE id=?', [req.body.destinationId]);
  if (!o || !d) return res.status(400).json({ error: 'Pick an origin and a destination.' });
  if (o.id === d.id) return res.status(400).json({ error: 'Origin and destination must be different.' });
  const type = ['Jeepney', 'UV Express', 'Bus'].includes(req.body.vehicle_type) ? req.body.vehicle_type : 'Jeepney';
  const find = (a, b) => q('SELECT id FROM routes WHERE origin=? AND destination=? AND vehicle_type=? AND active=1', [a, b, type]);
  if ((await find(o.name, d.name)).length && (await find(d.name, o.name)).length) return res.status(409).json({ error: 'That route already exists (both directions).' });
  const ids = [];
  for (const [a, b] of [[o, d], [d, o]]) if (!(await find(a.name, b.name)).length) ids.push((await q('INSERT INTO routes(origin,destination,vehicle_type,fare,origin_lat,origin_lng,dest_lat,dest_lng) VALUES(?,?,?,?,?,?,?,?)', [a.name, b.name, type, 0, a.lat, a.lng, b.lat, b.lng])).insertId); // fare column is legacy (always 0)
  warmRoads().catch(() => {}); // fetch and cache the road paths of the new routes (free OSRM requests)
  res.json({ ok: true, ids });
}));

// ---- AUTOMATIC SIMULATION (demo). When a scheduled departure time arrives, the vehicle runs its route by itself with its assigned driver, at a random 30-50 km/h (sped up by a multiplier),
// paid students are boarded at departure and random walk-in passengers board and get off along the way; the trip ends at the destination and the vehicle waits before its next (return) trip.
// It uses the same position, fare and settlement code as a real trip. A real crew can still start or end trips by hand.
// Settings of the automatic simulation (on/off, speed multiplier, walk-ins per trip, wait between trips).
const simCfg = { on: false, mult: 10, walkMin: 5, walkMax: 10, wait: 1 }; // wait = real minutes before a vehicle may start its next trip
// simRuns = trips the simulation is driving now; simFree = when each vehicle may start its next trip.
const simRuns = {}, simFree = {};
const simBack = {}; // vehicle id -> { to, until }: a vehicle driving back, empty, to the terminal of its next departure
let simDay = '';
const backMs = r => Math.max(4000, routeKm(r) / (SPEED_KMH * simCfg.mult) * 3600000); // the way back takes as long as a normal trip (sped up the same way)

// The GPS point that is d km along a path (used to move the simulated vehicle).
function pointAt(P, cum, d) { // the point d km from the start of the route
  if (d <= 0) return P[0]; if (d >= cum[cum.length - 1]) return P[P.length - 1];
  let i = 1; while (cum[i] < d) i++;
  const f = (d - cum[i - 1]) / ((cum[i] - cum[i - 1]) || 1); return [P[i - 1][0] + (P[i][0] - P[i - 1][0]) * f, P[i - 1][1] + (P[i][1] - P[i - 1][1]) * f];
}
// Starts the simulation of a trip (by itself at its departure time, or when the crew asks): marks it Ongoing, boards the students who paid, and prepares random walk-in passengers.
async function simStart(tr) {
  const [cur] = await q('SELECT status FROM trips WHERE id=?', [tr.id]); if (!cur || cur.status === 'Ended' || simRuns[tr.id]) return false; // one run per trip
  const [r] = await q('SELECT origin_lat, origin_lng, dest_lat, dest_lng FROM routes WHERE id=?', [tr.route_id]); if (!r) return false;
  if (cur.status === 'Scheduled') { const u = await q(`UPDATE trips SET status='Ongoing' WHERE id=? AND status='Scheduled'`, [tr.id]); if (!u.affectedRows) return false; } // a trip the crew already started is simply taken over
  const path = pathOf(r), cum = [0]; for (let i = 1; i < path.length; i++) cum.push(cum[i - 1] + km(path[i - 1][0], path[i - 1][1], path[i][0], path[i][1]));
  const total = cum[cum.length - 1], n = simCfg.walkMin + Math.floor(Math.random() * (simCfg.walkMax - simCfg.walkMin + 1));
  const plan = Array.from({ length: n }, () => { const at = Math.random() * total * 0.8; return { at, drop: Math.min(total, at + 1 + Math.random() * (total - at)) }; }).sort((a, b) => a.at - b.at);
  simRuns[tr.id] = { id: tr.id, vehicle_id: tr.vehicle_id, route: r, path, cum, total, d: 0, speed: 40, tick: 0, plan, pax: [], busy: false };
  await q(`UPDATE reservations SET status='Boarded', board_km=0 WHERE trip_id=? AND status='Paid' AND source='app'`, [tr.id]); // students who reserved and paid board at the terminal
  io.to('trip:' + tr.id).emit('tripStatus', { tripId: tr.id, status: 'Ongoing' }); io.to('trip:' + tr.id).emit('seats', { tripId: tr.id }); io.emit('trips', {});
  return true;
}
// Ends a simulated trip at its destination: fixes everyone's fare, frees the vehicle after a short wait.
async function simEnd(run) {
  delete simRuns[run.id]; await finishTrip(run.id, run.total); // (does nothing if the arrival was already detected by processGps)
  simFree[run.vehicle_id] = Date.now() + simCfg.wait * 60000; // the vehicle waits before its next trip
}
// One second of a simulated trip: moves the vehicle at a random 30-50 km/h, boards and drops walk-ins, ends the trip at the destination.
async function simStep(run) {
  if (run.busy || !simRuns[run.id]) return; run.busy = true; // (a run that was stopped is no longer in simRuns)
  try {
    const [st] = await q('SELECT status FROM trips WHERE id=?', [run.id]); if (!st || st.status !== 'Ongoing') { delete simRuns[run.id]; return; } // ended by hand
    run.tick++; if (run.tick % 4 === 1) run.speed = 30 + Math.random() * 20; // a new speed every few seconds
    run.d = Math.min(run.total, run.d + run.speed * simCfg.mult / 3600);
    const [lat, lng] = pointAt(run.path, run.cum, run.d); await processGps(run.id, lat, lng, run.route);
    while (run.plan.length && run.plan[0].at <= run.d) { // a walk-in passenger boards on a random free seat
      const w = run.plan.shift(), [vh] = await q('SELECT v.capacity FROM trips t JOIN vehicles v ON v.id=t.vehicle_id WHERE t.id=?', [run.id]);
      const taken = (await q(`SELECT seat_no FROM reservations WHERE trip_id=? AND status IN ('Reserved','Paid','Boarded')`, [run.id])).map(x => x.seat_no), free = [];
      for (let i = 1; i <= vh.capacity; i++) if (!taken.includes(i)) free.push(i);
      if (!free.length) continue;
      const seat = free[Math.floor(Math.random() * free.length)], x = Math.random(), rate = x < 0.7 ? 0 : x < 0.9 ? SET.student_discount / 100 : SET.senior_discount / 100, fare = fareOf(0, rate);
      try {
        const ins = await q(`INSERT INTO reservations(trip_id,user_id,seat_no,fare,status,source,disc_rate,board_km) VALUES(?,NULL,?,?,'Boarded','walkin',?,?)`, [run.id, seat, fare, rate, run.d]);
        await q(`INSERT INTO payments(reservation_id,amount,method,reference,status) VALUES(?,?,'Cash',?,'Paid')`, [ins.insertId, fare, 'CASH-' + ins.insertId]);
        run.pax.push({ id: ins.insertId, drop: w.drop }); io.to('trip:' + run.id).emit('seats', { tripId: run.id });
      } catch (e) { if (e.code !== 'ER_DUP_ENTRY') throw e; }
    }
    const due = run.pax.filter(p => p.drop <= run.d); run.pax = run.pax.filter(p => p.drop > run.d);
    for (const p of due) { await settleFare(p.id, { at: run.d, total: run.total }, 'Alighted'); io.to('trip:' + run.id).emit('seats', { tripId: run.id }); } // getting off fixes the fare by distance travelled
    if (run.d >= run.total) await simEnd(run);
  } catch (e) { console.error('sim:', e.message); } finally { run.busy = false; }
}
let simBusy = false;
// Runs every second: starts trips whose time has come (one per vehicle) and advances all running simulated trips.

async function simTick() {
  if (simBusy) return; simBusy = true;
  try {
    const day = new Date().toDateString();
    if (day !== simDay) { simDay = day; await generateToday().catch(e => console.error('plan:', e.message)); } // a new day: new trips, and every vehicle starts where it stopped
    if (simCfg.on) {
      const rows = await q(`SELECT t.id, t.vehicle_id, t.route_id, r.origin, r.origin_lat, r.origin_lng, r.dest_lat, r.dest_lng, v.location, (t.depart_time <= CURTIME()) AS due
        FROM trips t JOIN vehicles v ON v.id=t.vehicle_id JOIN routes r ON r.id=t.route_id
        WHERE t.trip_date=CURDATE() AND t.status='Scheduled' AND t.on_demand=0 AND v.active=1 AND v.driver_id IS NOT NULL AND t.depart_time >= SUBTIME(CURTIME(), '01:00:00') ORDER BY t.depart_time`);
      const running = new Set((await q(`SELECT vehicle_id FROM trips WHERE status='Ongoing' AND trip_date=CURDATE()`)).map(x => x.vehicle_id)), seen = new Set();
      for (const tr of rows) {
        if (seen.has(tr.vehicle_id)) continue; seen.add(tr.vehicle_id); // only the NEXT departure of each vehicle matters
        if (simRuns[tr.id] || running.has(tr.vehicle_id) || (simFree[tr.vehicle_id] || 0) > Date.now()) continue; // still on the road, or resting at the end of the trip
        let back = simBack[tr.vehicle_id];
        if (back && back.until <= Date.now()) { // it has driven back: now it is at the start of its next trip
          await q('UPDATE vehicles SET location=? WHERE id=?', [back.to, tr.vehicle_id]); tr.location = back.to; delete simBack[tr.vehicle_id]; back = null; io.emit('trips', {});
        }
        if (back) continue; // still driving back
        if (tr.location && tr.location !== tr.origin) { simBack[tr.vehicle_id] = { to: tr.origin, until: Date.now() + backMs(tr) }; continue; } // it is at the other end: drive back first
        if (tr.due) { running.add(tr.vehicle_id); await simStart(tr); }
      }
    }
    await Promise.all(Object.values(simRuns).map(simStep));
  } finally { simBusy = false; }
}

// POST /api/trips/:id/simulate: the crew runs (or stops, with {stop:true}) the simulation of ONE OF THEIR trips right now, even when the automatic switch is off. It uses the same engine as the automatic simulation.
app.post('/api/trips/:id/simulate', crew, wrap(async (req, res) => {
  const [tr] = await q(`SELECT t.id, t.vehicle_id, t.route_id FROM trips t JOIN vehicles v ON v.id=t.vehicle_id WHERE t.id=? AND ? IN (v.driver_id, v.conductor_id) AND t.status<>'Ended'`, [req.params.id, req.user.id]);
  if (!tr) return res.status(404).json({ error: 'Trip not found.' });
  if (req.body && req.body.stop) { delete simRuns[tr.id]; return res.json({ ok: true, running: false }); } // stopping leaves the trip Ongoing; the crew can end it
  const [other] = await q(`SELECT id FROM trips WHERE vehicle_id=? AND status='Ongoing' AND id<>?`, [tr.vehicle_id, tr.id]);
  if (other) return res.status(409).json({ error: 'This vehicle already has a trip running.' });
  const ok = await simStart(tr); res.json({ ok, running: !!simRuns[tr.id] });
}));
// GET /api/admin/simulation: Admin: the automatic-simulation settings and today's trips per vehicle (waiting / running / finished).
app.get('/api/admin/simulation', admin, wrap(async (_, res) => {
  const rows = await q(`SELECT t.id, t.depart_time, t.status, v.plate, r.origin, r.destination FROM trips t JOIN vehicles v ON v.id=t.vehicle_id JOIN routes r ON r.id=t.route_id WHERE t.trip_date=CURDATE() AND v.active=1 AND t.on_demand=0 ORDER BY v.plate, t.depart_time`);
  const [rem] = await q(`SELECT COUNT(*) AS n FROM trips WHERE trip_date=CURDATE() AND on_demand=0 AND (status='Ongoing' OR (status='Scheduled' AND depart_time >= SUBTIME(CURTIME(), '01:00:00')))`);
  const fleet = (await q(`SELECT v.id, v.plate, v.location,
      (SELECT COUNT(*) FROM trips t WHERE t.vehicle_id=v.id AND t.trip_date=CURDATE() AND t.on_demand=0) AS trips_today,
      (SELECT COUNT(*) FROM trips t WHERE t.vehicle_id=v.id AND t.trip_date=CURDATE() AND t.on_demand=0 AND t.status='Ended') AS done_today,
      (SELECT CONCAT(r.origin, ' → ', r.destination) FROM trips t JOIN routes r ON r.id=t.route_id WHERE t.vehicle_id=v.id AND t.status='Ongoing' LIMIT 1) AS running,
      (SELECT TIME_FORMAT(MIN(t.depart_time), '%H:%i') FROM trips t WHERE t.vehicle_id=v.id AND t.trip_date=CURDATE() AND t.on_demand=0 AND t.status='Scheduled' AND t.depart_time >= SUBTIME(CURTIME(), '01:00:00')) AS next_at
    FROM vehicles v WHERE v.active=1 ORDER BY v.plate`)).map(v => ({ ...v,
      state: v.running ? `Running ${v.running}` : simBack[v.id] ? `Driving back to ${simBack[v.id].to}` : (simFree[v.id] || 0) > Date.now() ? 'Resting' : 'Ready' }));
  res.json({ ...simCfg, timeline: rows.map(r => ({ ...r, auto: !!simRuns[r.id] })), remaining: rem.n, done: rows.length > 0 && rem.n === 0, fleet });
}));

app.put('/api/admin/simulation', admin, wrap(async (req, res) => {
  const b = req.body, num = (v, lo, hi, d) => Math.max(lo, Math.min(hi, Number.isFinite(+v) ? Math.round(+v) : d));
  if (b.on !== undefined) simCfg.on = !!b.on;
  if (b.mult !== undefined) simCfg.mult = num(b.mult, 1, 50, 10);
  if (b.wait !== undefined) simCfg.wait = num(b.wait, 0, 30, 1); // minutes a vehicle rests at the end of a trip
  if (b.walkMin !== undefined && b.walkMax !== undefined) { simCfg.walkMin = num(b.walkMin, 0, 30, 5); simCfg.walkMax = Math.max(simCfg.walkMin, num(b.walkMax, 0, 30, 10)); }
  res.json(simCfg);
}));

app.post('/api/admin/replan', admin, wrap(async (_, res) => { // start today's dispatching again (for example after adding vehicles). Trips with bookings or already running are kept.
  const r = await q(`DELETE t FROM trips t WHERE t.trip_date=CURDATE() AND t.status='Scheduled' AND t.on_demand=0 AND NOT EXISTS (SELECT 1 FROM reservations x WHERE x.trip_id=t.id)`);
  await generateToday(); io.emit('trips', {}); res.json({ ok: true, cleared: r.affectedRows });
}));

// Makes sure the opposite direction of a route exists (same two places swapped, same vehicle type) and returns it. Routes are meant to exist as a back-and-forth pair.
async function ensureReturnRoute(a) {
  let [b] = await q('SELECT * FROM routes WHERE origin=? AND destination=? AND vehicle_type=? AND active=1', [a.destination, a.origin, a.vehicle_type]);
  if (!b) { const ins = await q('INSERT INTO routes(origin,destination,vehicle_type,fare,origin_lat,origin_lng,dest_lat,dest_lng) VALUES(?,?,?,?,?,?,?,?)', [a.destination, a.origin, a.vehicle_type, 0, a.dest_lat, a.dest_lng, a.origin_lat, a.origin_lng]); [b] = await q('SELECT * FROM routes WHERE id=?', [ins.insertId]); warmRoads().catch(() => {}); }
  return b;
}
// POST /api/admin/roundtrips: Admin: schedules outbound AND return trips for one vehicle; creates the return route if needed and approves the vehicle for both.
app.post('/api/admin/roundtrips', admin, wrap(async (req, res) => { // one vehicle, one route: schedules the outbound AND the return trips (the return route is created if it does not exist)
  const count = Math.max(1, Math.min(10, +req.body.count || 1)), wait = Math.max(1, Math.min(60, +req.body.turnaround || 5)), m = /^(\d{1,2}):(\d{2})/.exec(String(req.body.first || ''));
  if (!m || +m[1] > 23 || +m[2] > 59) return res.status(400).json({ error: 'Enter the first departure as HH:MM (24-hour), for example 07:30.' });
  const [v] = await q('SELECT id FROM vehicles WHERE id=? AND active=1', [req.body.vehicleId]), [a] = await q('SELECT * FROM routes WHERE id=? AND active=1', [req.body.routeId]);
  if (!v || !a) return res.status(400).json({ error: 'Pick a vehicle and a route.' });
  const b = await ensureReturnRoute(a); // routes normally exist in pairs already; this covers older single-direction routes
  await q('INSERT IGNORE INTO vehicle_routes(vehicle_id,route_id) VALUES(?,?),(?,?)', [v.id, a.id, v.id, b.id]); // the vehicle is approved for both directions
  const leg = Math.ceil(routeKm(a) / SPEED_KMH * 60) + 2, gap = leg + wait, t0 = +m[1] * 60 + +m[2]; let added = 0; // minutes for one trip (+2 of slack) and the wait at the end before the next trip
  for (let i = 0; i < count; i++) for (const [rt, off] of [[a, 0], [b, gap]]) {
    const mins = t0 + i * 2 * gap + off; if (mins >= 24 * 60) continue;
    const r = await q('INSERT IGNORE INTO schedules(route_id,vehicle_id,depart_time) VALUES(?,?,?)', [rt.id, v.id, `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}:00`]); added += r.affectedRows;
  }
  await generateToday(); res.json({ ok: true, added, returnRoute: `${b.origin} → ${b.destination}` });
}));

// GET /api/admin/security-log: Admin: the latest 60 security events (logins, lockouts, blocked requests, admin changes).
app.get('/api/admin/security-log', admin, wrap(async (_, res) => res.json(await q('SELECT id, at, event, ip, detail FROM audit_log ORDER BY id DESC LIMIT 60')))); // A09: the latest security events, for the admin
// A10: anything not handled above ends here with a short, safe answer (never a stack trace)
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.' }));
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid request.' });
  if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'Request too large.' });
  console.error(err); res.status(500).json({ error: 'Server error' });
});
process.on('unhandledRejection', e => console.error('[unhandledRejection]', e)); // logged, so a forgotten error cannot crash the demo unseen
process.on('uncaughtException', e => console.error('[uncaughtException]', e));

// Demo data on first run. Coordinates are approximate and fares are samples: replace with your real data.
// First-run demo data: demo accounts (password 1234), routes, a vehicle and schedules.
async function seed() {
  if ((await q('SELECT id FROM users LIMIT 1')).length) return;
  const h = await bcrypt.hash('1234', COST);
  await q(`INSERT INTO users(name,email,password_hash,role) VALUES ('Demo Student','student@mdc.edu.ph',?, 'student'), ('Demo Driver','driver@mdc.edu.ph',?, 'driver'), ('Demo Admin','admin@mdc.edu.ph',?, 'admin'), ('Demo Conductor','conductor@mdc.edu.ph',?, 'conductor'), ('New Student (not verified)','newstudent@mdc.edu.ph',?, 'student')`, [h, h, h, h, h]);
  await q(`UPDATE users SET discount_status='approved', school='Demo School', student_id_no='DEMO-0001' WHERE email='student@mdc.edu.ph'`); // demo student is already verified; newstudent@ shows the apply -> approve flow
  const [drv] = await q(`SELECT id FROM users WHERE role='driver'`), [cnd] = await q(`SELECT id FROM users WHERE role='conductor'`);
  const R = [['Zamboanguita', 'Dumaguete', 'UV Express', 60, 9.109, 123.199], ['Dauin', 'Dumaguete', 'Jeepney', 35, 9.193, 123.263],
    ['Sibulan', 'Dumaguete', 'Jeepney', 25, 9.357, 123.285], ['Valencia', 'Dumaguete', 'UV Express', 30, 9.281, 123.253]];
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
  setInterval(() => { expireUnpaid().catch(e => console.error('expire:', e.message)); generateToday().catch(e => console.error('daily trips:', e.message)); }, 30000);
  setInterval(() => q('DELETE FROM audit_log WHERE at < NOW() - INTERVAL 90 DAY').catch(() => {}), 3600000); // keep the security log for 90 days
  setInterval(() => simTick().catch(e => console.error('sim tick:', e.message)), 1000); // automatic simulation (switched on by the admin) // releases unpaid seats and rolls to a new day
}).catch(e => { console.error('Start-up failed. Is MySQL running and schema.sql imported?', e.message); process.exit(1); });