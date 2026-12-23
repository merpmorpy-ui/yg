// ===================================================================================================
// FILE MAP (PuvApp.js): how to read this file
//  1. Setup & helpers ....... server address, live connection, fare math, small UI parts, seat maps
//  2. App & Shell ........... root component, login state, shared layout
//  3. STUDENT ............... Explore (book), Seats, Confirm, History, Pay, Ticket, Track
//  4. DRIVER / CONDUCTOR .... Crew (trips, run/stop simulation), SeatManager (who is on board), Scan (tickets)
//  5. ADMIN ................. Overview, Routes (+ round trips), Vehicles, Simulation, Accounts, SecurityLog
//  6. LOGIN ................. Auth
//  7. STYLES ................ colours and sizes (one theme for every role)
// Security: the app keeps the login token in memory only; the SERVER does all checks and fare calculations.
// ===================================================================================================
// Student PUV Reservation System: simplified DEMO UI. Same Express/MySQL/Socket.IO backend (see server.js and schema.sql).
import { CameraView, useCameraPermissions } from 'expo-camera';
import Constants from 'expo-constants';
import React, { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { Image, Modal, Platform, SafeAreaView, ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { io } from 'socket.io-client';

const host = Platform.OS === 'web' ? 'localhost' : ((Constants.expoConfig && Constants.expoConfig.hostUri) || '').split(':')[0] || '10.0.2.2';
const API = process.env.EXPO_PUBLIC_API_URL || 'http://' + host + ':4000'; // online: set EXPO_PUBLIC_API_URL to the https address of the hosted server; local: port 4000
let socket = null, tokenNow = null; const NOOP = { on() {}, off() {}, emit() {} };
// S() = the live (Socket.IO) connection to the server, created on first use. Carries seat changes, vehicle location and ETA in real time.
const S = () => socket || (tokenNow ? (socket = io(API, { auth: { token: tokenNow } })) : NOOP);
// peso(n) shows a number as pesos (₱12.00). hm(t) shortens a time such as 07:30:00 to 07:30.
const peso = n => `₱${Number(n).toFixed(2)}`, hm = t => String(t).slice(0, 5);

// ---- fare rules: ONE place (Admin > Settings). Every screen reads them from here; the server re-checks every fare.
// Fare rules used until the real ones arrive from the server (the admin sets the real ones).
const DEFAULT_CFG = { student_discount: 20, senior_discount: 20, min_fare: 10, base_km: 4, per_km: 2, rounding: 'ceil' };
// Shared holder of the fare rules, so every screen shows the same fares.
const Cfg = React.createContext(DEFAULT_CFG);
// Fare math: applies the admin's rounding rule. (The server re-checks every fare; this is only for showing amounts.)
const roundFare = (x, mode) => { const v = +x.toFixed(6); return mode === 'none' ? Math.round(v * 100) / 100 : mode === 'nearest' ? Math.round(v) : Math.ceil(v); };
// Fare for a distance before discounts: the minimum fare covers the first km, then a price per extra full km.
const regularFare = (km, cfg) => cfg.min_fare + Math.max(0, Math.floor(+km.toFixed(6) - cfg.base_km)) * cfg.per_km; // minimum fare covers the first base_km, then per_km for each further full km
// Fare after a discount rate (0 = regular, 0.2 = 20% off), rounded.
const fareCalc = (km, rate, cfg) => roundFare(regularFare(km, cfg) * (1 - rate), cfg.rounding);

// Gives screens call(path, method, body): sends a request to the server with the login token and turns errors into readable messages.
const useApi = token => useCallback((path, method = 'GET', body) => fetch(API + path, {
  method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, body: body && JSON.stringify(body),
}).then(async r => { const d = await r.json(); if (!r.ok) throw new Error(d.error || 'Error'); return d; }), [token]);

// Loads data from the server when a screen opens. Returns [data, reload, errorText].
function useLoad(call, path) {
  const [data, setData] = useState(null), [err, setErr] = useState('');
  const load = useCallback(() => call(path).then(setData).catch(e => setErr(e.message)), [call, path]);
  useEffect(() => { load(); }, [load]);
  return [data, load, err];
}

// ---- small shared pieces (one look for every role)
// Standard button (ghost = light style, off = disabled).
const Btn = ({ t, onPress, off, ghost }) => <TouchableOpacity disabled={off} onPress={onPress} style={[s.btn, ghost && s.ghost, off && { opacity: 0.4 }]}><Text style={[s.btnTxt, ghost && { color: C.ink }]}>{t}</Text></TouchableOpacity>;
// Small text link (danger = red).
const Link = ({ t, onPress, danger }) => <TouchableOpacity onPress={onPress}><Text style={danger ? s.err : s.link}>{t}</Text></TouchableOpacity>;
// Standard text box.
const Field = p => <TextInput placeholderTextColor={C.mute} autoCapitalize="none" {...p} style={s.in} />;
// Row of tappable choices; the chosen one is highlighted.
const Pills = ({ items, value, onPick }) => <View style={s.pills}>{items.map(([k, l]) => <TouchableOpacity key={String(k)} style={[s.pill, value === k && s.pillOn]} onPress={() => onPick(k)}><Text style={[value === k ? s.pillTxtOn : s.pillTxt, { fontWeight: '600' }]}>{l}</Text></TouchableOpacity>)}</View>;
const hit = (q, ...parts) => !q.trim() || parts.join(' ').toLowerCase().includes(q.trim().toLowerCase()); // does the search text match any of these words?
const STEP = 8; // cards shown before "Show more"
function useMore() { const [n, setN] = useState(STEP); return [n, () => setN(n + STEP), () => setN(STEP)]; } // [how many to show, show more, start over]
const More = ({ total, n, onMore }) => total > n ? <View style={s.row}><Link t={`Show more (${total - n} left)`} onPress={onMore} /></View> : null;
function useLive(load, ms = 10000) { // refreshes a list by itself: every few seconds, and at once when the server says the trips changed
  useEffect(() => { const id = setInterval(load, ms); S().on('trips', load); return () => { clearInterval(id); S().off('trips', load); }; }, [load, ms]);
}
// A red link that needs two taps, so nothing is deleted by accident.
function ConfirmLink({ label, onConfirm }) { // two taps, so nothing is deleted by accident
  const [ask, setAsk] = useState(false);
  useEffect(() => { if (!ask) return; const id = setTimeout(() => setAsk(false), 4000); return () => clearTimeout(id); }, [ask]);
  return <Link danger t={ask ? `Tap again: ${label}` : label} onPress={() => { if (ask) { setAsk(false); onConfirm(); } else setAsk(true); }} />;
}

// ---- seat maps: each vehicle type has its own arrangement, drawn from the front (driver) to the back
// Vehicle types and the common seat counts offered when adding a vehicle.
const VT = ['Jeepney', 'UV Express', 'Bus'], PRESETS = { Jeepney: [14, 16, 18, 22], 'UV Express': [12, 14, 16], Bus: [30, 40, 50] };
// 1 -> 1st, 2 -> 2nd, 3 -> 3rd ... (used in seat descriptions).
const nth = i => i + (i % 100 >= 11 && i % 100 <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' }[i % 10] || 'th'));
// Builds the seat arrangement of a vehicle type (jeepney, UV Express, bus) from the front to the back.
function buildRows(type, n) { // cells: seat object | 'gap' (aisle) | 'driver' | null (empty). Seats are numbered from the front.
  const rows = []; let k = 0;
  const seat = (side, pos, row) => (k < n ? { n: ++k, side, pos, row } : null);
  if (type === 'Jeepney') { // two long benches facing each other, entrance at the back
    const left = Math.ceil(n / 2); rows.push(['driver', 'gap', null]);
    for (let i = 1; i <= left; i++) rows.push([{ n: i, side: 'left', pos: 'bench', row: i }, 'gap', left + i <= n ? { n: left + i, side: 'right', pos: 'bench', row: i } : null]);
    return { rows, back: 'BACK · ENTRANCE' };
  }
  if (type === 'Bus') { rows.push(['driver', null, 'gap', null]); for (let r = 1; k < n; r++) rows.push([seat('left', 'window', r), seat('left', 'aisle', r), 'gap', seat('right', 'aisle', r), seat('right', 'window', r)]); return { rows, back: 'BACK' }; }
  rows.push(['driver', seat('left', 'next to the driver', 1), 'gap', seat('right', 'window', 1)]); // UV Express: front row, then 2 + aisle + 1
  for (let r = 2; k < n; r++) rows.push([seat('left', 'window', r), seat('left', 'aisle', r), 'gap', seat('right', 'window', r)]);
  return { rows, back: 'BACK' };
}
// Describes where a seat is in words, e.g. "2nd row from the front, left side, window".
function seatInfo(type, cap, n) { // plain words for "where is my seat?"
  for (const row of buildRows(type, cap).rows) for (const c of row) if (c && c !== 'gap' && c !== 'driver' && c.n === n) return type === 'Jeepney' ? `${nth(c.row)} from the front, ${c.side} bench` : `${nth(c.row)} row from the front, ${c.side} side${c.pos === 'next to the driver' ? ', next to the driver' : ', ' + c.pos}`;
  return '';
}
// Groups the one-way routes into back-and-forth pairs ("A ⇄ B") so the admin sees one entry per pair. fwd = routes A to B, back = routes B to A, ids = all of them.
function routePairs(routes) {
  const map = new Map();
  (routes || []).forEach(r => { const key = r.vehicle_type + '|' + [r.origin, r.destination].sort().join('|'); if (!map.has(key)) map.set(key, { key, a: r.origin, b: r.destination, type: r.vehicle_type, fwd: [], back: [], ids: [] }); const g = map.get(key); (r.origin === g.a ? g.fwd : g.back).push(r); g.ids.push(r.id); });
  return [...map.values()];
}

// Draws the seat map of a vehicle. Used for booking (students), boarding (crew) and the admin preview.
function SeatMap({ type, capacity, look, onTap }) { // look(n) returns [seatStyle, textColor]
  const { rows, back } = buildRows(type, capacity);
  return (<View style={s.bus}><Text style={s.busTag}>FRONT</Text>
    {rows.map((row, i) => <View key={i} style={s.busRow}>{row.map((c, j) => c === 'gap' ? <View key={j} style={s.aisle} /> : c === 'driver' ? <View key={j} style={[s.seat, s.driver]}><Text style={s.mut}>Driver</Text></View>
      : c ? (() => { const [st, col] = look(c.n); return <TouchableOpacity key={j} onPress={() => onTap(c.n)} style={[s.seat, st]}><Text style={{ color: col, fontWeight: '700' }}>{c.n}</Text></TouchableOpacity>; })() : <View key={j} style={s.seat0} />)}</View>)}
    <Text style={s.busTag}>{back}</Text></View>);
}
// Shows the vehicle plate and the driver's name, so riders can see who they board with.
const Who = ({ r }) => r.plate ? <Text style={s.mut}>Vehicle {r.plate} · Driver {r.driver_name || 'not assigned yet'}</Text> : null;

// ROOT of the app: keeps the login, loads the fare rules, and shows the Student, Crew or Admin screens by role.
export default function App() {
  const [auth, setAuth] = useState(null), [cfg, setCfg] = useState(DEFAULT_CFG), call = useApi(auth && auth.token);
  tokenNow = auth ? auth.token : null;
  useEffect(() => { if (!auth) return; call('/api/settings').then(setCfg).catch(() => {}); S().on('settings', setCfg); return () => S().off('settings', setCfg); }, [call]);
  const login = a => { tokenNow = a.token; setAuth(a); };
  const logout = () => { if (socket) socket.disconnect(); socket = null; tokenNow = null; setAuth(null); };
  if (!auth) return <Auth onLogin={login} />;
  const p = { call, user: auth.user, onLogout: logout }, role = auth.user.role;
  return <Cfg.Provider value={cfg}>{role === 'admin' ? <Admin {...p} /> : role === 'student' ? <Student {...p} /> : <Crew {...p} />}</Cfg.Provider>;
}

// Common layout of every logged-in screen: title, tabs, scrolling area, and a log-out confirmation.
function Shell({ user, onLogout, tabs, tab, setTab, back, overlay, children }) { // phone-sized column, tabs on top, back button, logout asks first
  const [askOut, setAskOut] = useState(false);
  return (<SafeAreaView style={s.page}><View style={s.frame}>
    <View style={s.top}><View><Text style={s.title}>Student PUV</Text><Text style={s.mut}>{user.name} · {user.role}</Text></View><Link t="Log out" onPress={() => setAskOut(true)} /></View>
    <View style={s.tabs}>{tabs.map(([k, l]) => <TouchableOpacity key={k} style={[s.tab, tab === k && s.tabOn]} onPress={() => setTab(k)}><Text style={tab === k ? s.tabTxtOn : s.tabTxt}>{l}</Text></TouchableOpacity>)}</View>
    {back !== undefined && <View style={{ minHeight: 34, paddingHorizontal: 16, justifyContent: 'center' }}>{!!back && <Link t="← Back" onPress={back} />}</View>}
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 16, paddingBottom: 40 }}>{children}</ScrollView>
    {overlay}
    <Modal transparent animationType="fade" visible={askOut} onRequestClose={() => setAskOut(false)}>
      <View style={s.overlay}><View style={s.dialog}><Text style={s.h}>Log out?</Text><Text style={s.mut}>You will need to sign in again to use the app.</Text>
        <Btn ghost t="Stay signed in" onPress={() => setAskOut(false)} /><Btn t="Log out" onPress={() => { setAskOut(false); onLogout(); }} /></View></View></Modal>
  </View></SafeAreaView>);
}

// ================= STUDENT =================

function Reminders({ call, onOpen }) {
  const [d, load] = useLoad(call, '/api/reminders'), [gone, setGone] = useState({}), [fired] = useState(() => ({})), [later, setLater] = useState(false);
  const canNote = Platform.OS === 'web' && typeof Notification !== 'undefined', [perm, setPerm] = useState(canNote ? Notification.permission : 'unsupported');
  useLive(load, 15000);
  const items = d ? d.items : [];
  const msg = x => x.state === 'soon' ? [`Your vehicle leaves in ${x.mins} min`, `${x.at} · ${x.origin} → ${x.destination} · ${x.plate} · Seat ${x.seat_no}`]
    : x.state === 'due' ? ['Departure time reached', `${x.at} · ${x.origin} → ${x.destination}. Waiting for the driver to start the trip.`]
    : ['Your vehicle has left', `${x.origin} → ${x.destination} · ${x.plate}. Open My trips to track it.`];
  useEffect(() => { // optional device notification, once for each reminder
    if (perm !== 'granted') return;
    items.forEach(x => { const k = `${x.id}:${x.state}`; if (fired[k]) return; fired[k] = true; try { const [title, body] = msg(x); new Notification(title, { body }); } catch (e) { /* some phones only allow notifications from an installed app */ } });
  }, [d, perm]);
  const show = items.find(x => !gone[`${x.id}:${x.state}`]), ask = canNote && perm === 'default' && !later && !!d && d.upcoming > 0 && !show;
  if (!show && !ask) return null;
  return (<View pointerEvents="box-none" style={{ position: 'absolute', left: 12, right: 12, bottom: 12, zIndex: 20 }}>
    <View style={[s.card, { marginBottom: 0, borderWidth: 1, borderColor: '#0f766e' }]}>
      {show ? <><Text style={s.b}>{msg(show)[0]}</Text><Text style={s.mut}>{msg(show)[1]}</Text>
        <View style={s.row}><Link t="My trips" onPress={onOpen} /><Link t="Dismiss" onPress={() => setGone({ ...gone, [`${show.id}:${show.state}`]: true })} /></View></>
      : <><Text style={s.b}>Get a notification before your trip leaves?</Text><Text style={s.mut}>Your browser will ask once. The reminders still show in the app without it.</Text>
        <View style={s.row}><Link t="Turn on" onPress={() => Notification.requestPermission().then(setPerm)} /><Link t="Not now" onPress={() => setLater(true)} /></View></>}
    </View></View>);
}
// Student screens: Book a seat (search, seat map) and My trips (pay, ticket, track).
function Student({ call, user, onLogout }) {
  const [screen, setScreen] = useState('search'), [trail, setTrail] = useState([]), [route, setRoute] = useState(null), [trip, setTrip] = useState(null), [rsv, setRsv] = useState(null);
  const go = (k, replace) => { if (!replace) setTrail(t => [...t.slice(-9), screen]); setScreen(k); }; // forward: remember where we came from (replace = do not remember this screen)
  const open = (k, r, replace) => { setRsv(r); go(k, replace); }, tab = ['search', 'seats'].includes(screen) ? 'search' : 'history';
  const back = trail.length ? () => { setScreen(trail[trail.length - 1]); setTrail(trail.slice(0, -1)); } : null;
  return (<Shell user={user} onLogout={onLogout} tab={tab} setTab={k => { setTrail([]); setScreen(k); }} back={back} tabs={[['search', 'Book a seat'], ['history', 'My trips']]}
    overlay={<Reminders call={call} onOpen={() => { setTrail([]); setScreen('history'); }} />}>
    {screen === 'search' && <Explore call={call} pick={(r, t) => { setRoute(r); setTrip(t); go('seats'); }} />}
    {screen === 'seats' && <Seats call={call} route={route} trip={trip} done={r => r ? open('confirm', r, true) : go('history', true)} />}
    {screen === 'confirm' && <Confirm rsv={rsv} open={open} go={k => go(k, true)} />}
    {screen === 'history' && <History call={call} open={open} />}
    {screen === 'track' && <Track call={call} rsv={rsv} />}
    {screen === 'pay' && <Pay call={call} rsv={rsv} onPaid={() => setTrail(['history'])} />}
    {screen === 'ticket' && <Ticket call={call} rsv={rsv} />}
  </Shell>);
}

// Student "Book a seat" page: choose a route, then the VEHICLE and its departure time, see seats left, ETA and fare, then choose a seat.
function Explore({ call, pick }) { // 1) where to  2) choose the vehicle  3) departure time  4) fare + seats left  5) choose a seat
  const [routes, , err] = useLoad(call, '/api/routes'), [selId, setSelId] = useState(null), [vehId, setVehId] = useState(null), [slotId, setSlotId] = useState(null), [buses, setBuses] = useState({}), [showMap, setShowMap] = useState(false);
  const sorted = routes ? [...routes].sort((a, b) => `${a.origin} ${a.destination} ${a.vehicle_type}`.localeCompare(`${b.origin} ${b.destination} ${b.vehicle_type}`)) : []; // same order every time
  const r = routes && (routes.find(x => x.id === selId) || sorted[0]);
  const [trips, loadTrips] = useLoad(call, `/api/routes/${r ? r.id : 0}/trips`);
  useEffect(() => { const id = setInterval(loadTrips, 30000); S().on('trips', loadTrips); return () => { clearInterval(id); S().off('trips', loadTrips); }; }, [loadTrips]); // also every 30 s, so passed times grey out by themselves
  useEffect(() => { // the server pushes each vehicle's position + ETA for every ongoing trip of this route
    setBuses({});
    const ongoing = (trips || []).filter(t => t.status === 'Ongoing'), on = d => ongoing.some(t => t.id === d.tripId) && setBuses(b => ({ ...b, [d.tripId]: d }));
    S().on('location', on); ongoing.forEach(t => S().emit('join', t.id));
    return () => S().off('location', on);
  }, [trips]);
  if (!r) return <Text style={s.mut}>{err || 'Loading…'}</Text>;
  const closed = x => x.status === 'Ended' || !!x.late; // finished, or its departure time has passed: it cannot be chosen
  const list = trips || [], vehs = [...new Map(list.map(x => [x.vehicle_id, x])).values()].sort((a, b) => String(a.plate).localeCompare(String(b.plate))); // the vehicles that run this route today, always in the same order
  const veh = vehs.find(x => x.vehicle_id === vehId) || vehs.find(x => list.some(y => y.vehicle_id === x.vehicle_id && !closed(y))) || vehs[0];
  const mine = veh ? list.filter(x => x.vehicle_id === veh.vehicle_id).sort((a, b) => String(a.depart_time).localeCompare(String(b.depart_time))) : [], t = mine.find(x => x.id === slotId && !closed(x)) || mine.find(x => !closed(x)), left = t ? t.capacity - t.taken : 0, busList = Object.values(buses);
  const passed = mine.length > 0 && !t; // every time of this vehicle has passed
  return (<><Text style={s.h}>Where are you going?</Text>
    <Pills items={sorted.map(x => [x.id, `${x.origin} → ${x.destination} · ${x.vehicle_type}`])} value={r.id} onPick={id => { setSelId(id); setVehId(null); setSlotId(null); }} />
    <DiscountCard call={call} />
    <View style={s.card}><Text style={s.b}>Choose your vehicle</Text>
      {!vehs.length && <Text style={s.mut}>No vehicle is scheduled on this route today.</Text>}
      <Pills items={vehs.map(x => [x.vehicle_id, `${x.plate} · ${x.vehicle_type}`])} value={veh ? veh.vehicle_id : null} onPick={id => { setVehId(id); setSlotId(null); }} />
      <View style={{ minHeight: 22 }}>{veh && <Text style={s.mut}>Driver: {veh.driver_name || 'not assigned yet'} · {veh.capacity} seats</Text>}</View>
      <Text style={[s.b, { marginTop: 12 }]}>Pick a departure time</Text>
      <View style={s.pills}>{mine.map(x => <TouchableOpacity key={x.id} disabled={closed(x)} style={[s.pill, t && t.id === x.id && s.pillOn, closed(x) && { backgroundColor: '#e5e7eb', borderColor: '#e5e7eb' }]} onPress={() => { if (!closed(x)) setSlotId(x.id); }}>
        <Text style={[t && t.id === x.id ? s.pillTxtOn : s.pillTxt, { fontWeight: '600' }, closed(x) && { color: '#9ca3af' }]}>{hm(x.depart_time)}</Text></TouchableOpacity>)}</View>
      <View style={{ minHeight: 48 }}>
        {passed && <Text style={s.err}>All departure times of this vehicle have passed today.</Text>}
        {!!mine.some(closed) && !passed && <Text style={s.mut}>Grey times have already passed.</Text>}
        {t && <Text style={left ? s.ok : s.err}>{left ? `${left} of ${t.capacity} seats left` : 'Full'}</Text>}
        {t && buses[t.id] && <Text style={s.b}>Reaches {r.destination} in about {buses[t.id].etaMin} min</Text>}
      </View>
      <View style={[s.rowBetween, { marginTop: 12 }]}><View><Text style={s.mut}>You pay</Text><Text style={s.fare}>{peso(r.discount ? r.my_fare : r.fare)}</Text></View><Text style={s.mut}>{r.vehicle_type} · {r.km} km</Text></View>
      <View style={{ minHeight: 36 }}><Text style={s.mut}>Regular {peso(r.fare)} · Student {peso(r.student_fare)}{r.discount ? ' · discount applied' : ''}. The final fare follows the distance you travel.</Text></View>
      <Btn t="Choose a seat" off={!t || closed(t) || !left} onPress={() => pick(r, t)} /></View>
    {busList.length > 0 && !showMap && <ProgressLine route={r} buses={busList} />}
    {Platform.OS === 'web' && <View style={s.row}><Link t={showMap ? 'Hide map' : 'Show route map'} onPress={() => setShowMap(!showMap)} /></View>}
    {showMap && Platform.OS === 'web' && <RouteMap route={r} buses={busList} />}
    </>);
}

// Student discount box: apply with school and student ID (the admin approves) or see the status.
function DiscountCard({ call }) { // the discount is NOT automatic: the student applies, the admin approves
  const cfg = useContext(Cfg), [me, load] = useLoad(call, '/api/me'), [open, setOpen] = useState(false), [f, setF] = useState({ school: '', studentId: '' }), [msg, setMsg] = useState('');
  if (!me || me.discount_status === 'approved') return null;
  const apply = () => call('/api/discount/apply', 'POST', f).then(() => { setMsg(''); setOpen(false); load(); }).catch(e => setMsg(e.message));
  if (me.discount_status === 'pending') return (<View style={s.card}><Text style={s.b}>Student discount: waiting for approval</Text><Text style={s.mut}>{me.school}, ID {me.student_id_no}. You pay the regular fare until it is approved.</Text><View style={s.row}><Link t="Check status" onPress={load} /></View></View>);
  return (<View style={s.card}><View style={s.rowBetween}><Text style={s.b}>Student? Get {cfg.student_discount}% off</Text><Link t={open ? 'Close' : 'Apply'} onPress={() => setOpen(!open)} /></View>
    {me.discount_status === 'rejected' && <Text style={s.err}>Your last request was not approved. Check your details and apply again.</Text>}
    {open && <><Field placeholder="School" value={f.school} onChangeText={v => setF({ ...f, school: v })} /><Field placeholder="Student ID number" value={f.studentId} onChangeText={v => setF({ ...f, studentId: v })} />
      {!!msg && <Text style={s.err}>{msg}</Text>}<Btn t="Send request" onPress={apply} /></>}</View>);
}

// Route map (web only) using Leaflet + OpenStreetMap, with the live vehicles on it.
function RouteMap({ route, buses }) { // web only, opened with "Show map": Leaflet + OpenStreetMap (Chapter 2)
  const el = useRef(null), st = useRef({}), [bad, setBad] = useState(false), [ready, setReady] = useState(0);
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    if (![route.origin_lat, route.origin_lng, route.dest_lat, route.dest_lng].every(Number.isFinite)) { setBad(true); return; } // a route without coordinates has no map
    let dead = false;
    import('leaflet').then(mod => {
      const L = mod.default || mod; if (dead || !el.current) return;
      if (!document.getElementById('leaflet-css')) { const l = document.createElement('link'); l.id = 'leaflet-css'; l.rel = 'stylesheet'; l.href = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css'; document.head.appendChild(l); }
      const o = [route.origin_lat, route.origin_lng], d = [route.dest_lat, route.dest_lng], pts = (route.path || []).filter(c => Array.isArray(c) && Number.isFinite(c[0]) && Number.isFinite(c[1])), road = pts.length > 1, map = L.map(el.current);
      L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 18, attribution: '© OpenStreetMap contributors · Routing: OSRM' }).addTo(map).once('tileerror', () => setBad(true));
      const line = L.polyline(road ? pts : [o, d], { color: C.accent, weight: 5 }).addTo(map);
      const fit = () => { if (dead) return; try { map.invalidateSize(); map.fitBounds(line.getBounds(), { padding: [40, 40] }); } catch (e) {} };
      fit(); setTimeout(fit, 300); setTimeout(fit, 1000);
      [[o, route.origin], [d, route.destination]].forEach(([p, n]) => L.circleMarker(p, { radius: 8, color: C.ink, fillColor: C.ink, fillOpacity: 1 }).bindTooltip(n, { permanent: true, direction: 'bottom' }).addTo(map));
      st.current = { L, map }; setReady(x => x + 1);
    }).catch(() => setBad(true));
    return () => { dead = true; if (st.current.map) st.current.map.remove(); st.current = {}; };
  }, [route.id]);
  useEffect(() => { // one marker per running vehicle
    const { L, map } = st.current; if (!map) return;
    try {
      const seen = {}, vehs = st.current.vehs || (st.current.vehs = {});
      buses.forEach(b => { seen[b.tripId] = 1;
        if (vehs[b.tripId]) { vehs[b.tripId].setLatLng([b.lat, b.lng]); vehs[b.tripId].setTooltipContent(`ETA ${b.etaMin} min`); }
        else vehs[b.tripId] = L.circleMarker([b.lat, b.lng], { radius: 10, color: C.ink, weight: 3, fillColor: '#F59E0B', fillOpacity: 1 }).bindTooltip(`ETA ${b.etaMin} min`, { permanent: true, direction: 'top' }).addTo(map); });
      Object.keys(vehs).forEach(k => { if (!seen[k]) { vehs[k].remove(); delete vehs[k]; } });
    } catch (e) {}
  }, [buses, ready]);
  if (Platform.OS === 'web') return (<>{React.createElement('div', { ref: el, style: { height: 260, width: '100%', borderRadius: 12, overflow: 'hidden', background: C.line, marginBottom: 12 } })}{bad && <Text style={s.err}>The map could not be shown. Check your internet connection.</Text>}</>);
  return null;
}

// Light progress line from start to destination with the vehicle dot (no map download).
function ProgressLine({ route, buses }) { // light view (no map download): the vehicle dot moves from origin to destination
  return (<View style={[s.card, { marginTop: 10 }]}><View style={s.rowBetween}><Text style={s.b}>{route.origin}</Text><Text style={s.b}>{route.destination}</Text></View>
    <View style={s.line}>{buses.map(b => <View key={b.tripId} style={[s.dot, { left: `${b.progress * 94}%` }]} />)}</View>
    {!buses.length && <Text style={s.mut}>No vehicle is running on this route right now.</Text>}</View>);
}

// Counts down the 10 minutes left to pay before the seat is released.
function Countdown({ secs, onEnd }) { // time left to pay (the server decides when the hold really ends)
  const [left, setLeft] = useState(secs);
  useEffect(() => { setLeft(secs); const id = setInterval(() => setLeft(x => x - 1), 1000); return () => clearInterval(id); }, [secs]);
  const over = left <= 0, t = Math.max(0, left);
  useEffect(() => { if (!over || !onEnd) return; const id = setTimeout(onEnd, 1500); return () => clearTimeout(id); }, [over]);
  return <Text style={t <= 60 ? s.err : s.ok}>{over ? 'Time is up. Releasing the seat…' : `Pay within ${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')} or the seat is released`}</Text>;
}

// Seat picking screen: draws the seat map and reserves the chosen seat.
function Seats({ call, route, trip, done }) { // seat vacancy updates live when anyone else reserves or cancels
  const [d, load] = useLoad(call, `/api/trips/${trip.id}/seats`), [seat, setSeat] = useState(null), [msg, setMsg] = useState('');
  useEffect(() => { S().emit('join', trip.id); S().on('seats', load); return () => S().off('seats', load); }, [trip.id, load]);
  useEffect(() => { if (d && seat == null) { const free = Array.from({ length: d.capacity }, (_, i) => i + 1).find(n => !d.taken.includes(n)); if (free) setSeat(free); } }, [d]); // first free seat is already selected
  if (!d) return <Text style={s.mut}>Loading…</Text>;
  const reserve = () => call('/api/reservations', 'POST', { tripId: trip.id, seat }).then(() => call('/api/reservations').then(list => done(list.find(x => x.trip_id === trip.id && x.seat_no === seat && x.status === 'Reserved')))).catch(e => { setMsg(e.message); setSeat(null); load(); });
  return (<><Text style={s.h}>Pick a seat · {hm(trip.depart_time)}</Text>
    <Text style={s.b}>{route.origin} → {route.destination} · {trip.plate}</Text>
    <Text style={s.mut}>Estimated fare {peso(route.my_fare)} · {d.type} · pay within 10 minutes or the seat is released.</Text>
    {!!msg && <Text style={s.err}>{msg}</Text>}
    <SeatMap type={d.type} capacity={d.capacity} onTap={n => { if (!d.taken.includes(n)) setSeat(n); }} look={n => d.taken.includes(n) ? [s.taken, C.mute] : seat === n ? [s.pick, '#fff'] : [null, C.ink]} />
    <View style={s.row}>{[['Free', null], ['Taken', s.taken], ['Your seat', s.pick]].map(([label, look]) => <View key={label} style={{ flexDirection: 'row', alignItems: 'center', marginRight: 12 }}><View style={[s.seat, look, { width: 18, height: 18, marginRight: 6 }]} /><Text style={s.mut}>{label}</Text></View>)}</View>
    {seat && <Text style={[s.b, { marginTop: 8 }]}>Seat {seat}: {seatInfo(d.type, d.capacity, seat)}</Text>}
    <Btn off={!seat} t={seat ? `Reserve seat ${seat} · ${peso(route.my_fare)}` : 'Select a seat'} onPress={reserve} /></>);
}

// Shown right after reserving: reference code, details and the pay button.
function Confirm({ rsv, open, go }) { // shown right after reserving: reference code, details, then pay
  if (!rsv) return null;
  return (<><Text style={s.ok}>Seat reserved ✔</Text>
    <View style={s.card}><Text style={s.fare}>RSV{1000 + rsv.id}</Text><Text style={s.b}>{rsv.origin} → {rsv.destination}</Text>
      <Text style={s.mut}>{rsv.trip_day} {hm(rsv.depart_time)} · Seat {rsv.seat_no} · {peso(rsv.fare)}</Text>
      <Who r={rsv} />{rsv.seconds_left != null && <Countdown secs={rsv.seconds_left} />}</View>
    <Btn t={`Pay ${peso(rsv.fare)} now`} onPress={() => open('pay', rsv)} /><Btn ghost t="Pay later (My trips)" onPress={() => go('history')} /></>);
}

// "My trips": active reservations first (pay, show ticket, track, cancel), past trips on request.
function History({ call, open }) { // active reservations first with ONE clear action; past trips are one tap away
  const [d, load] = useLoad(call, '/api/reservations'), [showPast, setShowPast] = useState(false);
  useLive(load, 10000);
  const label = { Reserved: 'Waiting for payment', Paid: 'Paid. Ready to board', Boarded: 'On board', Alighted: 'Completed', NoShow: 'Missed trip', Cancelled: 'Cancelled' };
  const live = (d || []).filter(r => ['Reserved', 'Paid', 'Boarded'].includes(r.status) && r.trip_status !== 'Ended'), past = (d || []).filter(r => !live.includes(r)); // a trip that has ended is never "current"
  const pastLabel = r => (r.status === 'Cancelled' && r.cancel_reason === 'expired' ? 'Expired (not paid in 10 minutes)' : ['Reserved', 'Paid'].includes(r.status) ? 'Trip ended without boarding' : r.status === 'Boarded' ? 'Trip ended' : label[r.status]) + (r.pay_status === 'Refund due' ? ' · Refund due' : '');
  const head = r => <><Text style={s.b}>{r.origin} → {r.destination}</Text><Text style={s.mut}>{r.trip_day} {hm(r.depart_time)} · Seat {r.seat_no} · {peso(r.fare)}</Text></>;
  return (<><Text style={s.h}>My trips</Text>{d && !d.length && <Text style={s.mut}>No reservations yet. Tap "Book a seat" to start.</Text>}
    {live.map(r => <View key={r.id} style={s.card}>{head(r)}<Text style={r.status === 'Reserved' ? s.err : s.ok}>{label[r.status]}</Text>
      {r.status === 'Reserved' && <>{r.seconds_left != null && <Countdown secs={r.seconds_left} onEnd={load} />}<Btn t="Pay now" onPress={() => open('pay', r)} /></>}
      {r.status === 'Paid' && <Btn t="Show e-ticket" onPress={() => open('ticket', r)} />}
      <View style={s.row}><Link t="Track vehicle" onPress={() => open('track', r)} />{r.status === 'Reserved' && <ConfirmLink label="Cancel" onConfirm={() => call('/api/reservations/' + r.id, 'DELETE').then(load)} />}</View></View>)}
    {past.length > 0 && <View style={s.row}><Link t={showPast ? 'Hide past trips' : `Show past trips (${past.length})`} onPress={() => setShowPast(!showPast)} /></View>}
    {showPast && past.map(r => <View key={r.id} style={s.card}>{head(r)}<Text style={s.mut}>{pastLabel(r)}</Text></View>)}</>);
}

// SANDBOX payment screen (test mode, no real money): choose GCash or QR Ph, then approve or decline.
function Pay({ call, rsv, onPaid }) { // SANDBOX gateway (test mode, no real money): the QR code shows at once, and NOTHING is approved until the student taps Approve
  const [method, setMethod] = useState('GCash'), [pay, setPay] = useState(null), [msg, setMsg] = useState(''), [paid, setPaid] = useState(false), [busy, setBusy] = useState(false), [tries, setTries] = useState(0);
  useEffect(() => { // opening the screen (or changing the method, or declining) only creates a checkout and its QR code; it never marks anything paid
    let alive = true; setPay(null);
    call('/api/payments/checkout', 'POST', { reservationId: rsv.id, method }).then(p => { if (alive) setPay(p); }).catch(e => { if (alive) setMsg(e.message); });
    return () => { alive = false; };
  }, [method, rsv.id, tries]);
  const finish = result => { // result 'success' = the student approved the payment; anything else = declined
    if (!pay || busy) return; setBusy(true); setMsg('');
    call('/api/payments/sandbox/' + pay.reference, 'POST', { result }).then(r => {
      setBusy(false);
      if (r.ok) { setPaid(true); if (onPaid) onPaid(); } else { setMsg('Payment declined. A new QR code was made, so you can try again.'); setTries(n => n + 1); }
    }).catch(e => { setBusy(false); setMsg(e.message); });
  };
  if (paid) return (<><Text style={s.ok}>Payment received. Here is your e-ticket:</Text><Ticket call={call} rsv={rsv} /></>);
  return (<><Text style={s.h}>Pay {peso(rsv.fare)}</Text><Text style={s.mut}>{rsv.origin} → {rsv.destination} · Seat {rsv.seat_no}</Text>
    {!!msg && <Text style={s.err}>{msg}</Text>}
    <Pills items={[['GCash', 'GCash'], ['QR Ph', 'QR Ph']]} value={method} onPick={m => { setMsg(''); setMethod(m); }} />
      <View style={s.card}><Text style={s.b}>Test payment with {method}</Text>
      <Text style={s.mut}>{pay ? `Ref ${pay.reference} · ${peso(pay.amount)} · test mode, no real money` : 'Preparing your QR code…'}</Text>
      <View style={{ alignItems: 'center', justifyContent: 'center', marginVertical: 10, height: 200 }}>{pay && pay.qr ? <Image source={{ uri: pay.qr }} style={{ width: 200, height: 200 }} /> : null}</View>
      <Text style={s.mut}>Test mode: you don't need to scan. Tap "Approve payment". Nothing is paid until you do.</Text>
      <Btn t="Approve payment (test mode)" off={!pay || busy} onPress={() => finish('success')} />
      <Btn ghost t="Decline" off={!pay || busy} onPress={() => finish('failed')} /></View></>);
}

// Shows the QR e-ticket the driver scans when the student boards.
function Ticket({ call, rsv }) {
  const [t, , err] = useLoad(call, `/api/reservations/${rsv.id}/ticket`);
  return (<><Text style={s.h}>E-ticket</Text>{!!err && <Text style={s.err}>{err}</Text>}
    {t && <View style={{ alignItems: 'center' }}><Image source={{ uri: t.qr }} style={{ width: 220, height: 220 }} /><Text style={s.b}>{t.code}</Text>
      <Text style={s.mut}>{rsv.origin} → {rsv.destination} · {hm(rsv.depart_time)} · Seat {rsv.seat_no}</Text><Who r={rsv} /><Text style={s.mut}>Show this QR to the driver when boarding. It works once.</Text></View>}</>);
}

// Live tracking: vehicle position, arrival time, reminders and the live fare while riding.
function Track({ call, rsv }) { // the driver's GPS position and the server-computed ETA arrive over Socket.IO
  const [p, setP] = useState(null), [status, setStatus] = useState(rsv.trip_status), [now, setNow] = useState(Date.now()), [m, setM] = useState(null);
  const loadM = useCallback(() => call(`/api/reservations/${rsv.id}/meter`).then(setM).catch(() => {}), [call, rsv.id]);
  useEffect(() => { loadM(); const id = setInterval(loadM, 5000); return () => clearInterval(id); }, [loadM]); // live fare while riding
  useEffect(() => { const id = setInterval(() => setNow(Date.now()), 30000); return () => clearInterval(id); }, []);
  useEffect(() => {
    const onLoc = d => d.tripId === rsv.trip_id && setP(d), onStatus = d => d.tripId === rsv.trip_id && setStatus(d.status);
    S().on('location', onLoc); S().on('tripStatus', onStatus); S().emit('join', rsv.trip_id);
    return () => { S().off('location', onLoc); S().off('tripStatus', onStatus); };
  }, [rsv.trip_id]);
  const mins = Math.round((new Date(`${String(rsv.trip_day).slice(0, 10)}T${hm(rsv.depart_time)}:00`) - now) / 60000); // NaN (no banner) if the date cannot be read
  const note = status === 'Scheduled' && mins > 0 && mins <= 15 ? `Reminder: your trip leaves in ${mins} min. Head to ${rsv.origin} now.` : status === 'Ongoing' && p && p.etaMin > 0 && p.etaMin <= 5 ? `Almost there: arriving at ${rsv.destination} in about ${p.etaMin} min.` : null;
  return (<><Text style={s.h}>Live tracking · {hm(rsv.depart_time)} trip</Text>{!!note && <View style={s.alert}><Text style={s.alertTxt}>{note}</Text></View>}<Who r={rsv} />
    {m && m.status === 'Boarded' && <View style={s.card}><Text style={s.mut}>Your fare so far</Text><Text style={s.fare}>{peso(m.fare)}</Text><Text style={s.mut}>{m.km} km travelled. The fare grows with the distance and is final when you get off.</Text></View>}
    {m && m.status === 'Alighted' && <View style={s.card}><Text style={s.b}>Trip complete</Text><Text style={s.fare}>{peso(m.fare)}</Text><Text style={s.mut}>{m.km} km travelled{m.refund > 0 ? `. ${peso(m.refund)} of your prepaid fare will be returned.` : '.'}</Text></View>}
    {status === 'Scheduled' && <Text style={s.mut}>The driver has not started this trip yet.</Text>}
    {status === 'Ended' && <Text style={s.b}>This trip has ended.</Text>}
    {status === 'Ongoing' && !p && <Text style={s.mut}>Waiting for the first GPS signal…</Text>}
    {p && <View style={s.card}><View style={s.line}><View style={[s.dot, { left: `${p.progress * 94}%` }]} /></View>
      <View style={s.rowBetween}><Text style={s.mut}>{rsv.origin}</Text><Text style={s.mut}>{rsv.destination}</Text></View>
      <Text style={s.fare}>{p.etaMin ? `Arrives in ~${p.etaMin} min` : 'Arriving now'}</Text><Text style={s.mut}>{p.distKm} km to go</Text></View>}</>);
}

// ================= DRIVER / CONDUCTOR =================
// Passenger types a crew can pick for a walk-in, with their discount rates.
const PAX = cfg => [['Regular', 0], ['Student', cfg.student_discount / 100], ['Senior/PWD', cfg.senior_discount / 100]];

// Driver/conductor screens (Trip, Seats, Scan tickets). Running a simulation is done by the SERVER (same engine as the automatic simulation); the crew only starts or stops it.
function Crew({ call, user, onLogout }) {
  const [trips, load] = useLoad(call, '/api/driver/trips'), [opts] = useLoad(call, '/api/crew/routes'), [activeId, setActiveId] = useState(null), [err, setErr] = useState(''), [tab, setTab] = useState('trip'), [extra, setExtra] = useState(false), [trail, setTrail] = useState([]);
  const active = trips && trips.find(x => x.id === activeId);
  const go = k => { if (k !== tab) setTrail(t => [...t.slice(-9), tab]); setTab(k); }; // moving to another tab remembers where we were
  const back = trail.length ? () => { setTab(trail[trail.length - 1]); setTrail(trail.slice(0, -1)); } : null;
  useEffect(() => { const id = setInterval(load, 5000); S().on('trips', load); return () => { clearInterval(id); S().off('trips', load); }; }, [load]); // keeps the trip list up to date (Running, Finished)
  const openTrip = t => { setActiveId(t.id); go('seats'); };
  const setStatus = (t, status) => call(`/api/trips/${t.id}/status`, 'POST', { status }).then(() => { setErr(''); if (status === 'Ongoing') openTrip({ ...t, status }); else { setActiveId(null); setTab('trip'); setTrail([]); } load(); }).catch(e => setErr(e.message));
  const startNow = o => call('/api/crew/trips', 'POST', { vehicleId: o.vehicle_id, routeId: o.route_id }).then(r => call('/api/driver/trips').then(list => {
    const t = list.find(x => x.id === r.id); load(); setErr(''); setExtra(false); if (t) openTrip(t); })).catch(e => setErr(e.message));
  return (<Shell user={user} onLogout={onLogout} tab={tab} setTab={go} back={back} tabs={[['trip', 'Trip'], ['seats', 'Seats'], ['scan', 'Scan tickets']]}>
    {tab === 'trip' ? <>
      {!!err && <Text style={s.err}>{err}</Text>}
      <Text style={s.h}>Today's trips</Text><Text style={s.mut}>When you start a trip, the vehicle drives the route by itself and its location is shared with the students.</Text>
      {trips && !trips.length && <Text style={s.mut}>No trips scheduled for you today.</Text>}
      {(trips || []).map(t => <View key={t.id} style={s.card}><Text style={s.b}>{hm(t.depart_time)} · {t.origin} → {t.destination}</Text><Text style={s.mut}>{t.status === 'Scheduled' ? 'Not started' : t.status === 'Ongoing' ? 'Running' : 'Finished'} · {t.route_km} km</Text>
        {t.status === 'Scheduled' && <Btn t="Start trip" onPress={() => setStatus(t, 'Ongoing')} />}
        {t.status === 'Ongoing' && <Btn t="Open seats" onPress={() => openTrip(t)} />}
        {t.status === 'Ongoing' && <View style={s.row}><ConfirmLink label="End trip" onConfirm={() => setStatus(t, 'Ended')} /></View>}</View>)}
      <View style={s.row}><Link t={extra ? 'Close' : 'Start an extra trip now'} onPress={() => setExtra(!extra)} /></View>
      {extra && <>{opts && !opts.length && <Text style={s.mut}>No approved routes for your vehicle yet. Ask the admin to approve one.</Text>}
        {(opts || []).map(o => <View key={o.vehicle_id + '-' + o.route_id} style={s.card}><Text style={s.b}>{o.origin} → {o.destination}</Text><Text style={s.mut}>{o.vehicle_type} · {o.plate}</Text><Btn t="Start now" onPress={() => startNow(o)} /></View>)}</>}</>
    : !active ? <Text style={s.mut}>Start a trip first: go to the Trip tab and tap "Start trip".</Text>
    : <><View style={s.rowBetween}><Text style={s.b}>{hm(active.depart_time)} · {active.origin} → {active.destination}</Text>{active.status === 'Ongoing' && <ConfirmLink label="End trip" onConfirm={() => setStatus(active, 'Ended')} />}</View>
      {active.status === 'Ongoing' && <Text style={s.ok}>Trip running. The vehicle's location is shared automatically.</Text>}
      {tab === 'seats' ? <SeatManager key={active.id} call={call} trip={active} /> : <Scan call={call} live={active} />}</>}
  </Shell>);
}


// Crew seat map: mark walk-ins, board or drop passengers, see live fares of those on board.
function SeatManager({ call, trip }) { // tap free seats = walk-in passengers (cash); tap an occupied seat = board / get off. Every fare follows the distance that passenger travels.
  const cfg = useContext(Cfg), PX = PAX(cfg);
  const [seats, loadS] = useLoad(call, `/api/trips/${trip.id}/seats`), [pax, loadP] = useLoad(call, `/api/trips/${trip.id}/passengers`);
  const [picked, setPicked] = useState([]), [occ, setOcc] = useState(null), [type, setType] = useState(0), [msg, setMsg] = useState(''), [note, setNote] = useState('');
  const reload = useCallback(() => { loadS(); loadP(); }, [loadS, loadP]);
  useEffect(() => { S().emit('join', trip.id); S().on('seats', reload); const id = setInterval(loadP, 5000); return () => { S().off('seats', reload); clearInterval(id); }; }, [trip.id, reload, loadP]); // live fares refresh every 5 seconds
  if (!seats || !pax) return <Text style={s.mut}>Loading…</Text>;
  const by = {}; pax.forEach(p => { by[p.seat_no] = p; });
  const mine = picked.filter(n => !by[n]), p = occ && by[occ], pid = p ? p.id : null; // pid: read the id only when a seat is selected
  const done = pr => pr.then(() => { setPicked([]); setOcc(null); setMsg(''); setNote(''); reload(); }).catch(e => { setPicked([]); setMsg(e.message); reload(); });
  const getOff = () => call(`/api/reservations/${pid}/crew`, 'POST', { action: 'alight' }).then(r => { setPicked([]); setOcc(null); setMsg(''); setNote(r.fare != null ? (r.cash ? `Collect ${peso(r.fare)} in cash: final fare for the distance travelled.` : `Final fare ${peso(r.fare)} for the distance travelled.`) : ''); reload(); }).catch(e => { setMsg(e.message); reload(); });
  const tap = n => { setMsg(''); setNote(''); if (by[n]) { setPicked([]); setOcc(n); } else { setOcc(null); setPicked(cur => cur.includes(n) ? cur.filter(x => x !== n) : [...cur, n].sort((x, y) => x - y)); } };
  const look = n => { const st = by[n] && by[n].status; return [[st === 'Boarded' ? s.pick : st === 'Paid' ? s.paidSeat : st ? s.held : null, mine.includes(n) || occ === n ? s.sel : null], st === 'Boarded' ? '#fff' : C.ink]; };
  return (<><Text style={s.h}>{pax.length} occupied · {seats.capacity - pax.length} free</Text>
    <Text style={s.mut}>White = free · dark = on board · yellow = paid · dashed = unpaid</Text>
    {!!msg && <Text style={s.err}>{msg}</Text>}{!!note && <Text style={s.ok}>{note}</Text>}
    <SeatMap type={seats.type} capacity={seats.capacity} onTap={tap} look={look} />
    {mine.length > 0 && <View style={s.card}><Text style={s.b}>Walk-in · seat{mine.length > 1 ? 's' : ''} {mine.join(', ')}</Text>
      <Pills items={PX.map(([l], i) => [i, l])} value={type} onPick={setType} />
      <Text style={s.mut}>Starts at {peso(fareCalc(0, PX[type][1], cfg))}, then grows with the distance travelled.</Text>
      <Btn t={`Mark ${mine.length} seat${mine.length > 1 ? 's' : ''} occupied`} onPress={() => done(call(`/api/trips/${trip.id}/walkin`, 'POST', { seats: mine, rate: PX[type][1] }))} /></View>}
    {p && <View style={s.card}><Text style={s.b}>Seat {occ} · {p.name}</Text><Text style={s.mut}>{p.source === 'walkin' ? 'Walk-in, pays cash' : 'Booked online'} · {p.status}</Text>
      <Text style={s.fare}>{peso(p.status === 'Boarded' ? p.fare_now : p.fare)}</Text>
      <Text style={s.mut}>{p.status === 'Boarded' ? `${p.km_now} km travelled so far` : 'Booked fare. It follows the distance after boarding.'}</Text>
      {p.status === 'Paid' && <Btn t="Mark boarded" onPress={() => done(call(`/api/reservations/${pid}/crew`, 'POST', { action: 'board' }))} />}
      <Btn ghost t="Passenger got off · free this seat" onPress={getOff} /></View>}</>);
}

// Checks QR e-tickets with the camera (or a typed code) and lists the passengers.
function Scan({ call, live }) { // validates QR e-tickets: camera (web or phone) or type the code
  const [list, load] = useLoad(call, `/api/trips/${live.id}/passengers`), [code, setCode] = useState(''), [res, setRes] = useState(null), [cam, setCam] = useState(false), [typing, setTyping] = useState(false);
  const check = c => call('/api/tickets/validate', 'POST', { code: c }).then(d => { setRes({ ok: true, t: `✔ ${d.name} · Seat ${d.seat_no} boarded` }); load(); }).catch(e => setRes({ ok: false, t: '✖ ' + e.message }));
  const chk = useRef(), last = useRef({ c: '', t: 0 }); chk.current = check;
  const [perm, askPerm] = useCameraPermissions();
  const onScan = txt => { const l = last.current; if (txt === l.c && Date.now() - l.t < 4000) return; last.current = { c: txt, t: Date.now() }; chk.current(txt); };
  const toggleCam = async () => { if (Platform.OS !== 'web' && !cam && !(perm && perm.granted)) { const r = await askPerm(); if (!r.granted) { setRes({ ok: false, t: 'Allow camera access to scan tickets.' }); return; } } setCam(!cam); };
  useEffect(() => {
    if (!cam || Platform.OS !== 'web') return;
    let sc;
    import('html5-qrcode').then(({ Html5Qrcode }) => { sc = new Html5Qrcode('qr-reader'); return sc.start({ facingMode: 'environment' }, { fps: 10, qrbox: 220 }, onScan); }).catch(e => setRes({ ok: false, t: 'Camera error: ' + (e.message || e) }));
    return () => { sc && sc.isScanning && sc.stop().catch(() => {}); };
  }, [cam]);
  return (<><Text style={s.h}>Scan e-tickets</Text><Btn t={cam ? 'Stop camera' : 'Scan QR with camera'} onPress={toggleCam} />
    {Platform.OS !== 'web' && cam && <CameraView style={{ height: 280, borderRadius: 12, overflow: 'hidden', marginTop: 8 }} facing="back" barcodeScannerSettings={{ barcodeTypes: ['qr'] }} onBarcodeScanned={({ data }) => onScan(data)} />}
    {Platform.OS === 'web' && cam && React.createElement('div', { id: 'qr-reader', style: { width: '100%', marginTop: 8 } })}
    <View style={s.row}><Link t={typing ? 'Hide typing' : 'Type the ticket code instead'} onPress={() => setTyping(!typing)} /></View>
    {typing && <><Field placeholder="Ticket code" value={code} onChangeText={setCode} /><Btn ghost t="Check code" onPress={() => check(code)} /></>}
    {res && <Text style={[res.ok ? s.ok : s.err, { fontSize: 16, marginTop: 10 }]}>{res.t}</Text>}
    <Text style={[s.h, { marginTop: 20 }]}>Passengers</Text>{list && !list.length && <Text style={s.mut}>No reservations on this trip.</Text>}
    {(list || []).map(p => <Text key={p.seat_no} style={s.mut}>Seat {p.seat_no} · {p.name} · {p.status}</Text>)}</>);
}

// ================= ADMIN =================
// Admin screens: Overview, Routes, Vehicles, Simulation, Accounts.
function Admin({ call, user, onLogout }) {
  const [tab, setTab] = useState('overview'), [trail, setTrail] = useState([]);
  const go = k => { if (k === tab) return; setTrail(t => [...t.slice(-9), tab]); setTab(k); }; // moving to another tab remembers where we were
  const back = trail.length ? () => { setTab(trail[trail.length - 1]); setTrail(trail.slice(0, -1)); } : null;
  return (<Shell user={user} onLogout={onLogout} tab={tab} setTab={go} back={back} tabs={[['overview', 'Overview'], ['routes', 'Routes'], ['veh', 'Vehicles'], ['acct', 'Accounts']]}>
    {tab === 'overview' ? <Overview call={call} /> : tab === 'routes' ? <Routes call={call} /> : tab === 'acct' ? <Accounts call={call} /> : <Vehicles call={call} />}</Shell>);
}
// simple bars: one per hour, day or month. The area has a fixed height, so the page never jumps when the period changes.
function IncomeChart({ data }) { 
  const max = Math.max(1, ...data.map(x => x.total)), every = data.length > 12 ? Math.ceil(data.length / 8) : 1;
  return (<View>
    <View style={{ height: 124, flexDirection: 'row', alignItems: 'flex-end', marginTop: 10 }}>
      {data.map((x, i) => <View key={i} style={{ flex: 1, alignItems: 'center', justifyContent: 'flex-end' }}>
        <View style={{ width: '70%', height: x.total ? Math.max(3, Math.round(x.total / max * 100)) : 1, backgroundColor: x.total ? '#0f766e' : '#d1d5db', borderRadius: 3 }} />
        <Text numberOfLines={1} style={{ fontSize: 10, color: '#6b7280', height: 16, width: 36, textAlign: 'center', marginTop: 2 }}>{i % every === 0 ? x.label : ''}</Text></View>)}
    </View>
    <Text style={s.mut}>{max > 1 ? `Highest bar: ${peso(max)}` : 'No money collected in this period yet.'}</Text></View>);
}

// Admin overview: today's numbers and next departures; income and bookings on request.
function Overview({ call }) { // today at a glance; the money part follows the period chosen
  const [d, loadD] = useLoad(call, '/api/admin/overview'), [bk, loadB] = useLoad(call, '/api/admin/reservations'), [more, setMore] = useState(false);
  const [period, setPeriod] = useState('today'), [inc, loadI] = useLoad(call, `/api/admin/income?period=${period}`), [last, setLast] = useState(null);
  useLive(loadD, 10000); useLive(loadB, 10000); useLive(loadI, 15000);
  useEffect(() => { if (inc && inc.period === period) setLast(inc); }, [inc, period]); // keep showing the old numbers until the new ones arrive, so nothing flickers
  if (!d) return <Text style={s.mut}>Loading…</Text>;
  const PERIODS = [['today', 'Today'], ['week', 'This week'], ['month', 'This month'], ['year', 'This year']], words = { today: 'today', week: 'in the last 7 days', month: 'this month', year: 'this year' };
  const stats = [['Reserved online today', d.online_today], ['Walk-ins today', d.walkins_today], ['Boarded today', d.boarded_today], ['On board now', d.boarded], ['Waiting to pay', d.unpaid]];
  return (<><View style={s.pills}>{stats.map(([l, n]) => <View key={l} style={s.stat}><Text style={s.statNum}>{n}</Text><Text style={s.mut}>{l}</Text></View>)}</View>
    <Text style={[s.h, { marginTop: 12 }]}>Money collected</Text>
    <Pills items={PERIODS} value={period} onPick={setPeriod} />
    <View style={s.card}>
      <View style={s.rowBetween}><View><Text style={s.mut}>Collected {words[period]}</Text><Text style={s.fare}>{last ? peso(last.total) : '…'}</Text></View>
        <View><Text style={s.mut}>Bookings</Text><Text style={s.b}>{last ? last.bookings : '…'}</Text></View></View>
      <View style={{ minHeight: 20 }}>{!!last && last.refunds > 0 && <Text style={s.mut}>{peso(last.refunds)} to return to students after shorter rides.</Text>}</View>
      {last ? <IncomeChart data={last.chart} /> : <View style={{ height: 150 }} />}</View>
    <Text style={[s.h, { marginTop: 12 }]}>Next departures</Text>{!d.upcoming.length && <Text style={s.mut}>No departures scheduled.</Text>}
    {d.upcoming.slice(0, 4).map(t => <View key={t.id} style={s.item}><View><Text style={s.b}>{hm(t.depart_time)} · {t.origin} → {t.destination}</Text><Text style={s.mut}>{t.status}</Text></View><Text style={s.b}>{t.booked}/{t.capacity} seats</Text></View>)}
    <View style={s.row}><Link t={more ? 'Hide details' : 'Show income by route and recent bookings'} onPress={() => setMore(!more)} /></View>
    {more && <><Text style={[s.h, { marginTop: 12 }]}>Money collected by route ({PERIODS.find(p => p[0] === period)[1].toLowerCase()})</Text>
      {last && !last.byRoute.length && <Text style={s.mut}>No money collected {words[period]}.</Text>}
      {(last ? last.byRoute : []).map(r => <View key={r.id} style={s.item}><Text style={s.b}>{r.origin} → {r.destination}</Text><Text style={s.b}>{peso(r.revenue)}</Text></View>)}
      <Text style={[s.h, { marginTop: 16 }]}>Recent bookings</Text>
      {(bk || []).slice(0, 8).map(r => <View key={r.id} style={s.item}><View style={{ flex: 1 }}><Text style={s.b}>RSV{1000 + r.id} · {r.name} · Seat {r.seat_no}</Text>
        <Text style={s.mut}>{r.origin} → {r.destination} · {hm(r.depart_time)} · {peso(r.fare)}</Text></View><Text style={s.mut}>{r.status}{r.pay_status ? ' · paid' : ''}</Text></View>)}</>}</>);
}


// Admin: schedules the outbound AND return trips of one vehicle on one route (round trips) in one step; the return route is added if needed.
function RoundTrips({ call, done }) {
  const [vs] = useLoad(call, '/api/admin/vehicles'), [routes] = useLoad(call, '/api/routes');
  const [veh, setVeh] = useState(null), [rt, setRt] = useState(null), [first, setFirst] = useState(''), [count, setCount] = useState(2), [wait, setWait] = useState(5), [msg, setMsg] = useState('');
  const soon = () => { const x = new Date(Date.now() + 2 * 60000); setFirst(`${String(x.getHours()).padStart(2, '0')}:${String(x.getMinutes()).padStart(2, '0')}`); };
  const plan = () => call('/api/admin/roundtrips', 'POST', { vehicleId: veh, routeId: rt, first, count, turnaround: wait }).then(r => { setMsg(`Added ${r.added} departures (outbound and return: ${r.returnRoute}).`); done(); }).catch(e => setMsg(e.message));
  return (<View style={s.card}><Text style={s.b}>Round trips for a vehicle</Text>
    <Text style={s.lbl}>Vehicle</Text><Pills items={(vs || []).map(v => [v.id, v.plate])} value={veh} onPick={setVeh} />
    <Text style={s.lbl}>Route (the return route is added automatically)</Text><Pills items={(routes || []).map(r => [r.id, `${r.origin} → ${r.destination} · ${r.vehicle_type}`])} value={rt} onPick={setRt} />
    <Text style={s.lbl}>First departure (24-hour, e.g. 07:30)</Text><Field value={first} onChangeText={setFirst} placeholder="07:30" /><View style={s.row}><Link t="In 2 minutes" onPress={soon} /></View>
    <Text style={s.lbl}>Round trips</Text><Pills items={[[1, '1'], [2, '2'], [3, '3'], [5, '5']]} value={count} onPick={setCount} />
    <Text style={s.lbl}>Wait at each end (minutes)</Text><Pills items={[[2, '2'], [5, '5'], [10, '10']]} value={wait} onPick={setWait} />
    {!!msg && <Text style={s.mut}>{msg}</Text>}<Btn t="Create schedule" off={!veh || !rt || !first} onPress={plan} /></View>);
}

// Admin routes: list, add a route, make round trips, and the fare rules.
function Routes({ call }) { // routes first: one short card per route; the fare rules are a one-line summary at the bottom
  const [routes, loadR] = useLoad(call, '/api/routes'), [vs, loadV] = useLoad(call, '/api/admin/vehicles'), [adding, setAdding] = useState(false), [rounds, setRounds] = useState(false);
  useLive(loadR, 15000); useLive(loadV, 15000);
  const [q, setQ] = useState(''), [type, setType] = useState('all'), [n, more, reset] = useMore();
  const all = routePairs(routes), types = [...new Set(all.map(g => g.type))];
  const list = all.filter(g => (type === 'all' || g.type === type) && hit(q, g.a, g.b, g.type));
  const reload = () => { loadR(); loadV(); }; // a vehicle added to a route changes both lists
  return (<><Text style={s.h}>Routes</Text><View style={s.row}><Link t={adding ? 'Close' : '+ Add route'} onPress={() => setAdding(!adding)} /><Link t={rounds ? 'Close' : '+ Round trips'} onPress={() => setRounds(!rounds)} /></View>
    {adding && <AddRoute call={call} done={() => { setAdding(false); reload(); }} />}
    {rounds && <RoundTrips call={call} done={reload} />}
    {routes && !routes.length && <Text style={s.mut}>No routes yet. Tap "+ Add route".</Text>}
    {all.length > 4 && <><Field placeholder="Search a place or vehicle type" value={q} onChangeText={t => { setQ(t); reset(); }} />
      {types.length > 1 && <Pills items={[['all', 'All types'], ...types.map(t => [t, t])]} value={type} onPick={t => { setType(t); reset(); }} />}</>}
    {!!routes && !!all.length && !list.length && <Text style={s.mut}>No route matches your search.</Text>}
    {list.slice(0, n).map(g => <RouteRow key={g.key} call={call} g={g} vs={vs || []} reload={reload} />)}
    <More total={list.length} n={n} onMore={more} />
    <FareRules call={call} reload={loadR} /></>);
}

// Admin: shows and edits how fares are worked out (minimum fare, price per km, discounts, rounding).
function FareRules({ call, reload }) { // how fares are worked out (applies to every route), and how early students are reminded
  const cfg = useContext(Cfg), [open, setOpen] = useState(false), [f, setF] = useState(null), [msg, setMsg] = useState('');
  useEffect(() => { setF({ student_discount: String(cfg.student_discount), senior_discount: String(cfg.senior_discount), min_fare: String(cfg.min_fare), base_km: String(cfg.base_km), per_km: String(cfg.per_km), rounding: cfg.rounding, reminder_min: String(cfg.reminder_min == null ? 10 : cfg.reminder_min) }); }, [cfg]);
  const save = () => call('/api/admin/settings', 'PUT', f).then(() => { setMsg('Saved. New fares and reminders apply right away.'); reload(); }).catch(e => setMsg(e.message));
  const num = (k, lbl) => <><Text style={s.lbl}>{lbl}</Text><Field keyboardType="numeric" value={f[k]} onChangeText={v => setF({ ...f, [k]: v })} /></>;
  const fc = f && { min_fare: +f.min_fare || 0, base_km: +f.base_km || 0, per_km: +f.per_km || 0, rounding: f.rounding }, ex = km => peso(fareCalc(km, 0, fc));
  return (<View style={[s.card, { marginTop: 8 }]}><View style={s.rowBetween}><Text style={s.b}>How fares work</Text><Link t={open ? 'Close' : 'Change'} onPress={() => setOpen(!open)} /></View>
    <Text style={s.mut}>{peso(cfg.min_fare)} for the first {cfg.base_km} km, then {peso(cfg.per_km)} for each extra km. Student discount {cfg.student_discount}%, senior/PWD {cfg.senior_discount}%. Students are reminded {cfg.reminder_min == null ? 10 : cfg.reminder_min} min before departure.</Text>
    {open && f && <View>{num('min_fare', 'Minimum fare (₱)')}{num('base_km', 'Kilometres covered by the minimum fare')}{num('per_km', 'Price for each extra km (₱)')}{num('student_discount', 'Student discount (%)')}{num('senior_discount', 'Senior / PWD discount (%)')}
      <Text style={s.lbl}>Rounding</Text><Pills items={[['ceil', 'Round up'], ['nearest', 'Nearest peso'], ['none', 'Centavos']]} value={f.rounding} onPick={k => setF({ ...f, rounding: k })} />
      {num('reminder_min', 'Remind students before departure (minutes, 1 to 60)')}
      <Text style={[s.b, { marginTop: 10 }]}>Example: 4 km {ex(4)} · 10 km {ex(10)} · 20 km {ex(20)}</Text>{!!msg && <Text style={s.mut}>{msg}</Text>}<Btn t="Save" onPress={save} /></View>}</View>);
}
// Admin: creates a route from two terminals and a vehicle type.
function AddRoute({ call, done }) { // a route = a start, an end and a vehicle type; the distance and fare are worked out for you
  const [terms, loadT] = useLoad(call, '/api/admin/terminals'), [o, setO] = useState(null), [d, setD] = useState(null), [type, setType] = useState('Jeepney'), [msg, setMsg] = useState(''), [open, setOpen] = useState(false);
  const add = () => call('/api/admin/routes', 'POST', { originId: o, destinationId: d, vehicle_type: type }).then(done).catch(e => setMsg(e.message));
  const items = (terms || []).map(x => [x.id, x.name]), nm = id => { const x = (terms || []).find(y => y.id === id); return x ? x.name : ''; };
  return (<View style={s.card}><Text style={s.b}>New route</Text>
    <Text style={s.lbl}>1. Where does it start?</Text><Pills items={items} value={o} onPick={setO} />
    <Text style={s.lbl}>2. Where does it end?</Text><Pills items={items} value={d} onPick={setD} />
    <Text style={s.lbl}>3. What vehicle runs it?</Text><Pills items={VT.map(x => [x, x])} value={type} onPick={setType} />
    {o && d && o !== d && <Text style={s.b}>{nm(o)} → {nm(d)} · {type}</Text>}{o && o === d && <Text style={s.err}>The start and the end must be different places.</Text>}
    <Text style={s.mut}>The way back is added automatically.</Text>{!!msg && <Text style={s.err}>{msg}</Text>}<Btn t="Save route" off={!o || !d || o === d} onPress={add} />
    <View style={s.row}><Link t={open ? 'Close' : 'Place not in the list? Add it'} onPress={() => setOpen(!open)} /></View>
    {open && <NewTerminal call={call} done={() => { setOpen(false); loadT(); }} />}</View>);
}
// Admin: finds a place by name and saves it as a new terminal.
function NewTerminal({ call, done }) { // search a place by name, pick the result, name the terminal
  const [text, setText] = useState(''), [res, setRes] = useState([]), [pt, setPt] = useState(null), [name, setName] = useState(''), [msg, setMsg] = useState('');
  const search = () => call('/api/admin/geocode?q=' + encodeURIComponent(text)).then(r => { setRes(r); setMsg(r.length ? '' : 'No place found. Try a more specific name.'); }).catch(e => setMsg(e.message));
  const lat = pt ? pt.lat : null, lng = pt ? pt.lng : null; // read only when a place is picked
  const save = () => call('/api/admin/terminals', 'POST', { name, lat, lng }).then(done).catch(e => setMsg(e.message));
  return (<View style={{ marginTop: 8 }}><Field placeholder="Search a place, e.g. Bacong town proper" value={text} onChangeText={setText} /><Btn ghost t="Search" onPress={search} />
    {res.map((x, i) => <TouchableOpacity key={i} onPress={() => { setPt(x); setName(x.name.split(',')[0]); }}><Text style={[s.mut, pt === x && { color: C.accent, fontWeight: '700' }]}>• {x.name}</Text></TouchableOpacity>)}
    {pt && <><Field placeholder="Terminal name" value={name} onChangeText={setName} /><Btn t="Save terminal" off={!name.trim()} onPress={save} /></>}{!!msg && <Text style={s.err}>{msg}</Text>}</View>);
}
// One card per back-and-forth route pair (A ⇄ B): fares, add a daily departure in either direction, delete both directions.
function RouteRow({ call, g, vs, reload }) { // one card per back-and-forth pair: both directions share the same places, distance, fares and vehicles
  const r = g.fwd[0] || g.back[0], dirs = [g.fwd[0], g.back[0]].filter(Boolean);
  const [open, setOpen] = useState(false), [time, setTime] = useState('07:00'), [dir, setDir] = useState(null), [msg, setMsg] = useState(''), [q, setQ] = useState(''), [gone, setGone] = useState(false);
  const chosen = dir || dirs[0].id, LIMIT = 6;
  const same = vs.filter(v => v.vehicle_type === g.type); // only vehicles of the route's type (the seat map depends on it)
  const onRoute = same.filter(v => g.ids.every(id => v.routes.includes(id)));
  const others = same.filter(v => !onRoute.includes(v) && hit(q, v.plate, v.driver_name));
  const setVehicle = (v, approved) => call(`/api/admin/vehicles/${v.id}/routes`, 'PUT', { routeIds: g.ids, approved }).then(() => { setMsg(`${v.plate} ${approved ? 'added to' : 'removed from'} this route.`); reload(); }).catch(e => setMsg(e.message));
  const addTrip = () => call('/api/admin/trips', 'POST', { routeId: chosen, time }).then(() => { setMsg('Departure added. The system sends the vehicle that is free at the start.'); reload(); }).catch(e => setMsg(e.message));
  const del = async () => { let ok = true; for (const id of g.ids) await call('/api/admin/routes/' + id, 'DELETE').catch(e => { ok = false; setMsg(e.message); }); if (ok) setGone(true); reload(); }; // deletes (or retires) both directions; the card vanishes at once
  if (gone) return null;
  return (<View style={s.card}><View style={s.rowBetween}><View style={{ flex: 1 }}><Text style={s.b}>{g.a} ⇄ {g.b}</Text>
      <Text style={s.mut}>{g.type} · {r.km} km · full fare {peso(r.fare)} (student {peso(r.student_fare)}) · {onRoute.length} vehicle{onRoute.length === 1 ? '' : 's'}</Text></View><Link t={open ? 'Close' : 'Manage'} onPress={() => setOpen(!open)} /></View>
    {open && <View style={{ marginTop: 8 }}>
      <Text style={s.lbl}>Vehicles on this route</Text>
      {!onRoute.length && <Text style={s.mut}>None yet. Add a {g.type} below.</Text>}
      {onRoute.map(v => <View key={v.id} style={s.rowBetween}><Text style={[s.mut, { flex: 1 }]}>{v.plate} · {v.capacity} seats · {v.driver_name || 'no driver'}</Text><ConfirmLink label="Remove" onConfirm={() => setVehicle(v, false)} /></View>)}
      <Text style={s.lbl}>Add a vehicle</Text>
      {others.length === 0 && !q && <Text style={s.mut}>All {g.type} vehicles are already on this route.</Text>}
      {same.length - onRoute.length > LIMIT && <Field placeholder="Type a plate or driver to find a vehicle" value={q} onChangeText={setQ} />}
      {others.length > 0 && <Pills items={others.slice(0, LIMIT).map(v => [v.id, `${v.plate} · ${v.capacity} seats`])} value={null} onPick={id => setVehicle(others.find(v => v.id === id), true)} />}
      {others.length > LIMIT && <Text style={s.mut}>{others.length - LIMIT} more. Type a plate to narrow the list.</Text>}
      <Text style={s.lbl}>Add a daily departure (24-hour, e.g. 07:30)</Text>
      <Pills items={dirs.map(x => [x.id, `${x.origin} → ${x.destination}`])} value={chosen} onPick={setDir} /><Field value={time} onChangeText={setTime} />
      <Btn t={`Add the ${time} departure`} off={!onRoute.length} onPress={addTrip} /><View style={s.row}><ConfirmLink label="Delete this route (both directions)" onConfirm={del} /></View></View>}
    {!!msg && <Text style={s.mut}>{msg}</Text>}</View>);
}



// Admin vehicles: list and add.
function Vehicles({ call }) { // one short card per vehicle; everything else opens under "Manage"
  const [vs, load] = useLoad(call, '/api/admin/vehicles'), [crew] = useLoad(call, '/api/admin/crew'), [routes] = useLoad(call, '/api/routes'), [adding, setAdding] = useState(false);
  useLive(load, 15000);
  const [q, setQ] = useState(''), [f, setF] = useState('all'), [n, more, reset] = useMore();
  const all = vs || [], taken = new Set(all.flatMap(v => [v.driver_id, v.conductor_id]).filter(Boolean)); // people already on a vehicle
  const noDriver = all.filter(v => !v.driver_id).length, noRoute = all.filter(v => !v.routes.length).length;
  const list = all.filter(v => hit(q, v.plate, v.vehicle_type, v.driver_name, v.conductor_name) && (f === 'all' || (f === 'nodriver' && !v.driver_id) || (f === 'noroute' && !v.routes.length) || v.vehicle_type === f));
  return (<><View style={s.rowBetween}><Text style={s.h}>Vehicles</Text><Link t={adding ? 'Close' : '+ Add vehicle'} onPress={() => setAdding(!adding)} /></View>
    {adding && <AddVehicle call={call} done={() => { setAdding(false); load(); }} />}
    {vs && !vs.length && <Text style={s.mut}>No vehicles yet. Tap "+ Add vehicle".</Text>}
    {all.length > 4 && <><Field placeholder="Search a plate, type or driver" value={q} onChangeText={t => { setQ(t); reset(); }} />
      <Pills items={[['all', `All (${all.length})`], ['nodriver', `No driver (${noDriver})`], ['noroute', `No route (${noRoute})`], ...VT.map(t => [t, t])]} value={f} onPick={x => { setF(x); reset(); }} /></>}
    {all.length > 0 && !list.length && <Text style={s.mut}>No vehicle matches.</Text>}
    {list.slice(0, n).map(v => <VehicleCard key={v.id} call={call} v={v} crew={crew || []} taken={taken} routes={routes || []} reload={load} />)}
    <More total={list.length} n={n} onMore={more} /></>);
}

// Admin: adds a vehicle (plate, type, seat count) with a seat-map preview.
function AddVehicle({ call, done }) {
  const [plate, setPlate] = useState(''), [type, setType] = useState('Jeepney'), [cap, setCap] = useState(String(PRESETS.Jeepney[1])), [msg, setMsg] = useState(''), [prev, setPrev] = useState(false);
  const pickType = x => { setType(x); setCap(String(PRESETS[x][1])); };
  const add = () => call('/api/admin/vehicles', 'POST', { plate, capacity: cap, vehicle_type: type }).then(done).catch(e => setMsg(e.message));
  return (<View style={s.card}><Text style={s.b}>New vehicle</Text>
    <Text style={s.lbl}>1. Plate number</Text><Field autoCapitalize="characters" placeholder="e.g. NAB 1234" value={plate} onChangeText={setPlate} />
    <Text style={s.lbl}>2. Type of vehicle</Text><Pills items={VT.map(x => [x, x])} value={type} onPick={pickType} />
    <Text style={s.lbl}>3. How many passengers can it carry? (not counting the driver)</Text>
    <Pills items={PRESETS[type].map(x => [x, String(x)])} value={+cap} onPick={x => setCap(String(x))} /><Field keyboardType="numeric" placeholder="or type a number (1-60)" value={cap} onChangeText={setCap} />
    <View style={s.row}><Link t={prev ? 'Hide seat map' : 'Preview the seat map students will see'} onPress={() => setPrev(!prev)} /></View>
    {prev && <SeatMap type={type} capacity={Math.max(0, Math.min(60, +cap || 0))} look={() => [null, C.ink]} onTap={() => {}} />}
    {!!msg && <Text style={s.err}>{msg}</Text>}<Btn t="Save vehicle" off={!plate.trim()} onPress={add} /></View>);
}

function CrewPick({ role, current, crew, taken, onPick }) { // shows the current person and, under "Change", only the people who are free (a person can be on one vehicle only)
  const [q, setQ] = useState(''), [show, setShow] = useState(false), LIMIT = 6;
  const free = crew.filter(c => c.role === role && c.active && (c.id === current || !taken.has(c.id))), shown = free.filter(c => hit(q, c.name, c.email)), cur = crew.find(c => c.id === current);
  return (<View><View style={s.rowBetween}><Text style={s.mut}>{cur ? cur.name : 'Not assigned'}</Text><Link t={show ? 'Close' : 'Change'} onPress={() => setShow(!show)} /></View>
    {show && <View>{free.length > LIMIT && <Field placeholder={`Type a ${role}'s name`} value={q} onChangeText={setQ} />}
      <Pills items={[[null, 'None'], ...shown.slice(0, LIMIT).map(c => [c.id, c.name])]} value={current} onPick={id => { setShow(false); setQ(''); onPick(id); }} />
      {shown.length > LIMIT && <Text style={s.mut}>{shown.length - LIMIT} more. Type a name to narrow the list.</Text>}
      {!free.length && <Text style={s.mut}>No free {role}s. Add one under Accounts.</Text>}</View>}</View>);
}
// One vehicle card: driver, conductor, approved routes, edit details, remove.
function VehicleCard({ call, v, crew, taken, routes, reload }) {
  const [msg, setMsg] = useState(''), [open, setOpen] = useState(false), [type, setType] = useState(v.vehicle_type), [cap, setCap] = useState(String(v.capacity)), [plate, setPlate] = useState(v.plate), [gone, setGone] = useState(false);
  const run = (path, method, body) => call(path, method, body).then(() => { setMsg(''); reload(); return true; }).catch(e => { setMsg(e.message); return false; });
  const who = id => { const c = crew.find(x => x.id === id); return c ? c.name : 'not assigned'; }, allowed = routePairs(routes).filter(g => g.ids.some(id => v.routes.includes(id))).map(g => `${g.a} ⇄ ${g.b}`);
  const pick = (role, k) => <CrewPick role={role} current={v[k]} crew={crew} taken={taken} onPick={id => run('/api/admin/vehicles/' + v.id, 'PUT', { driver_id: v.driver_id, conductor_id: v.conductor_id, [k]: id })} />;
  if (gone) return null;
  return (<View style={s.card}><View style={s.rowBetween}><Text style={s.b}>{v.plate} · {v.vehicle_type} · {v.capacity} seats</Text><Link t={open ? 'Close' : 'Manage'} onPress={() => setOpen(!open)} /></View>
    <Text style={s.mut}>Driver: {who(v.driver_id)} · Conductor: {who(v.conductor_id)}</Text>
    <Text style={s.mut}>Runs: {allowed.length ? allowed.slice(0, 2).join(', ') + (allowed.length > 2 ? ` +${allowed.length - 2} more` : '') : 'no route yet (add it from the Routes tab)'}</Text>
    {open && <View style={{ marginTop: 8 }}>
      <Text style={s.lbl}>Who drives it?</Text>{pick('driver', 'driver_id')}<Text style={s.lbl}>Who is the conductor?</Text>{pick('conductor', 'conductor_id')}
      <Text style={s.lbl}>Routes this vehicle runs</Text>
      <Text style={s.mut}>{allowed.length ? allowed.join(', ') : 'None.'} To add or remove one, open the Routes tab and tap Manage on that route.</Text>
      <Text style={s.lbl}>Change plate, type or seats</Text><Field autoCapitalize="characters" value={plate} onChangeText={setPlate} /><Pills items={VT.map(x => [x, x])} value={type} onPick={setType} />
      <Pills items={PRESETS[type].map(x => [x, String(x)])} value={+cap} onPick={x => setCap(String(x))} /><Field keyboardType="numeric" value={cap} onChangeText={setCap} />
      <Btn t="Save changes" onPress={() => run(`/api/admin/vehicles/${v.id}/details`, 'PUT', { plate, capacity: cap, vehicle_type: type })} />
      <View style={s.row}><ConfirmLink label="Remove this vehicle" onConfirm={() => run('/api/admin/vehicles/' + v.id, 'DELETE').then(ok => ok && setGone(true))} /></View></View>}
    {!!msg && <Text style={s.err}>{msg}</Text>}</View>);
}

// Admin accounts: student discount requests, drivers and conductors (invite, deactivate) and the security log. The admin never sees or sets passwords.
function Accounts({ call }) { // 1) student discount requests  2) drivers and conductors. The admin never sees, sets or resets a password.
  const cfg = useContext(Cfg), [apps, loadApps] = useLoad(call, '/api/admin/discounts'), [users, load] = useLoad(call, '/api/admin/users'), [msg, setMsg] = useState('');
  useLive(loadApps, 15000); useLive(load, 15000);
  const [nc, setNc] = useState({ name: '', email: '', role: 'driver' }), [cm, setCm] = useState(''), [adding, setAdding] = useState(false), [old, setOld] = useState(false), [showLog, setShowLog] = useState(false);
  const [cq, setCq] = useState(''), [cr, setCr] = useState('all'), [showOff, setShowOff] = useState(false), [cn, cmore, creset] = useMore();
  const pending = (apps || []).filter(u => u.discount_status === 'pending'), reviewed = (apps || []).filter(u => u.discount_status !== 'pending');
  const allCrew = (users || []).filter(u => ['driver', 'conductor'].includes(u.role)), students = (users || []).filter(u => u.role === 'student').length;
  const crew = allCrew.filter(u => (showOff || u.active) && (cr === 'all' || u.role === cr) && hit(cq, u.name, u.email)), offCount = allCrew.filter(u => !u.active).length;
  const decide = (id, approved) => call('/api/admin/discounts/' + id, 'PUT', { approved }).then(() => { setMsg(''); loadApps(); load(); }).catch(e => setMsg(e.message));
  const addCrew = () => call('/api/admin/crew', 'POST', nc).then(() => { setCm('Invitation sent. The person gets a one-time code by email and sets their own password. (Demo: see the server console.)'); setNc({ name: '', email: '', role: nc.role }); load(); }).catch(e => setCm(e.message));
  const setActive = (u, active) => call(`/api/admin/users/${u.id}/active`, 'PUT', { active }).then(load).catch(e => setMsg(e.message));
  const Req = ({ u }) => <View style={s.card}><Text style={s.b}>{u.name}</Text><Text style={s.mut}>{u.email} · {u.school} · ID {u.student_id_no} · {u.school_email ? 'School email' : 'Personal email'}</Text>
    <View style={s.row}>{u.discount_status !== 'approved' && <Link t="Approve" onPress={() => decide(u.id, true)} />}{u.discount_status !== 'rejected' && <Link danger t={u.discount_status === 'approved' ? 'Remove discount' : 'Reject'} onPress={() => decide(u.id, false)} />}</View></View>;
  return (<><Text style={s.h}>Student discount requests{pending.length ? ` (${pending.length} waiting)` : ''}</Text>
    {!!msg && <Text style={s.err}>{msg}</Text>}
    {apps && !pending.length && <Text style={[s.mut, { marginVertical: 8 }]}>No requests waiting.</Text>}{pending.map(u => <Req key={u.id} u={u} />)}
    {reviewed.length > 0 && <View style={s.row}><Link t={old ? 'Hide reviewed requests' : `Show reviewed requests (${reviewed.length})`} onPress={() => setOld(!old)} /></View>}
    {old && reviewed.map(u => <View key={u.id}><Text style={[s.mut, { marginTop: 10 }]}>{u.discount_status === 'approved' ? 'Approved' : 'Rejected'}</Text><Req u={u} /></View>)}
    <View style={[s.rowBetween, { marginTop: 20 }]}><Text style={s.h}>Drivers and conductors</Text><Link t={adding ? 'Close' : '+ Add person'} onPress={() => setAdding(!adding)} /></View>
    {adding && <View style={s.card}><Field autoCapitalize="words" placeholder="Full name" value={nc.name} onChangeText={v => setNc({ ...nc, name: v })} /><Field placeholder="Email" value={nc.email} onChangeText={v => setNc({ ...nc, email: v })} />
      <Pills items={[['driver', 'Driver'], ['conductor', 'Conductor']]} value={nc.role} onPick={r => setNc({ ...nc, role: r })} />
      {!!cm && <Text style={s.mut}>{cm}</Text>}<Btn t="Send invitation" off={!nc.name || !nc.email} onPress={addCrew} /></View>}
    {allCrew.length > 5 && <><Field placeholder="Search a name or email" value={cq} onChangeText={t => { setCq(t); creset(); }} />
      <Pills items={[['all', 'All'], ['driver', 'Drivers'], ['conductor', 'Conductors']]} value={cr} onPick={x => { setCr(x); creset(); }} />
      {offCount > 0 && <View style={s.row}><Link t={showOff ? 'Hide deactivated' : `Show deactivated (${offCount})`} onPress={() => { setShowOff(!showOff); creset(); }} /></View>}</>}
    {!allCrew.length && <Text style={s.mut}>No drivers or conductors yet.</Text>}
    {!!allCrew.length && !crew.length && <Text style={s.mut}>No one matches.</Text>}
    {crew.slice(0, cn).map(u => <View key={u.id} style={s.card}><View style={s.rowBetween}><View style={{ flex: 1 }}><Text style={s.b}>{u.name} · {u.role}{u.active ? '' : ' · deactivated'}</Text><Text style={s.mut}>{u.email}</Text></View>
      {u.active ? <ConfirmLink label="Deactivate" onConfirm={() => setActive(u, false)} /> : <Link t="Reactivate" onPress={() => setActive(u, true)} />}</View></View>)}
    <More total={crew.length} n={cn} onMore={cmore} />
    <Text style={[s.mut, { marginTop: 12 }]}>{students} students registered.</Text>
    <View style={s.row}><Link t={showLog ? 'Hide security log' : 'Show security log'} onPress={() => setShowLog(!showLog)} /></View>{showLog && <SecurityLog call={call} />}</>);
}

// Shows the latest security events (logins, lockouts, blocked requests, admin changes).
function SecurityLog({ call }) { // the latest security events (logins, lockouts, blocked requests, admin changes), newest first
  const [rows, , err] = useLoad(call, '/api/admin/security-log'), red = ['LOGIN_LOCKED', 'ACCESS_DENIED', 'RATE_LIMITED', 'RESET_CODE_LOCKED'];
  return (<View style={s.card}><Text style={s.b}>Security log</Text>{!!err && <Text style={s.err}>{err}</Text>}{rows && !rows.length && <Text style={s.mut}>Nothing recorded yet.</Text>}
    {(rows || []).map(r => <View key={r.id} style={s.item}><View style={{ flex: 1 }}><Text style={red.includes(r.event) ? s.err : s.b}>{r.event}</Text><Text style={s.mut}>{r.detail}</Text></View><Text style={s.mut}>{String(r.at).slice(5, 16).replace('T', ' ')}</Text></View>)}</View>);
}

// ================= LOGIN =================
// Login, register, "Forgot password?" and "I already have a code" screens.
function Auth({ onLogin }) { // login, register, forgot password (code by email) and "I have a code" (new drivers/conductors)
  const [mode, setMode] = useState('login'), [f, setF] = useState({ name: '', email: '', pass: '', code: '' }), [err, setErr] = useState(''), [info, setInfo] = useState('');
  const post = (path, body) => fetch(API + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(async r => { const d = await r.json(); if (!r.ok) throw new Error(d.error); return d; });
  const go = m => { setMode(m); setErr(''); setInfo(''); };
  const submit = () => {
    const done = p => p.catch(e => setErr(/fetch|Network request|Connect/i.test(e.message) ? 'Cannot reach the server. Check your internet connection and try again.' : e.message));
    if (mode === 'forgot') return done(post('/api/forgot', { email: f.email }).then(() => { setMode('reset'); setErr(''); setInfo('If that email is registered, a code was sent.'); }));
    if (mode === 'reset') return done(post('/api/reset', { email: f.email, code: f.code, pass: f.pass }).then(() => { setMode('login'); setErr(''); setInfo('Password saved. You can log in now.'); setF({ ...f, pass: '', code: '' }); }));
    return done(post(mode === 'register' ? '/api/register' : '/api/login', f).then(onLogin));
  };
  const label = { login: 'Log in', register: 'Register', forgot: 'Send me a code', reset: 'Save new password' }[mode];
  return (<SafeAreaView style={s.page}><View style={[s.frame, { padding: 24, justifyContent: 'center' }]}>
    <Text style={s.title}>Student PUV Reservation</Text>
    {mode === 'register' && <Field autoCapitalize="words" placeholder="Full name" value={f.name} onChangeText={v => setF({ ...f, name: v })} />}
    <Field placeholder="Email" value={f.email} onChangeText={v => setF({ ...f, email: v })} />
    {mode === 'register' && <Text style={s.mut}>A school email is recommended for faster discount approval.</Text>}
    {mode === 'reset' && <Field autoCapitalize="characters" placeholder="Code (XXXX-XXXX-XXXX)" value={f.code} onChangeText={v => setF({ ...f, code: v })} />}
    {mode !== 'forgot' && <Field placeholder={mode === 'reset' ? 'New password' : 'Password'} secureTextEntry value={f.pass} onChangeText={v => setF({ ...f, pass: v })} />}
    {(mode === 'register' || mode === 'reset') && <Text style={s.mut}>Password: 8 or more characters with a letter and a number.</Text>}
    {!!info && <Text style={s.ok}>{info}</Text>}{!!err && <Text style={s.err}>{err}</Text>}<Btn t={label} onPress={submit} />
    <View style={[s.row, { marginTop: 14 }]}>{mode === 'login' ? <><Link t="New student? Register" onPress={() => go('register')} /><Link t="Forgot password?" onPress={() => go('forgot')} /></>
      : <>{mode === 'forgot' && <Link t="I already have a code" onPress={() => go('reset')} />}<Link t="Back to log in" onPress={() => go('login')} /></>}</View>
  </View></SafeAreaView>);
}

// ================= STYLES: one quiet theme for every role =================
const C = { bg: '#F5F6F8', card: '#FFFFFF', ink: '#1F2937', mute: '#6B7280', line: '#E5E7EB', accent: '#0F766E', bad: '#B91C1C' };
const s = StyleSheet.create({
  page: { flex: 1, backgroundColor: C.bg, alignItems: 'center' }, frame: { flex: 1, width: '100%', maxWidth: 720, backgroundColor: C.bg },
  top: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', padding: 16, paddingBottom: 6 }, title: { fontSize: 22, fontWeight: '800', color: C.ink },
  tabs: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, paddingHorizontal: 16, paddingVertical: 8 }, tab: { paddingHorizontal: 14, paddingVertical: 8, borderRadius: 18, backgroundColor: C.card, borderWidth: 1, borderColor: C.line }, tabOn: { backgroundColor: C.accent, borderColor: C.accent },
  tabTxt: { color: C.ink, fontWeight: '600' }, tabTxtOn: { color: '#fff', fontWeight: '700' },
  h: { fontSize: 17, fontWeight: '800', color: C.ink, marginBottom: 10 }, b: { fontWeight: '700', color: C.ink }, lbl: { fontWeight: '700', color: C.ink, fontSize: 13, marginTop: 12 },
  mut: { color: C.mute, marginTop: 2 }, ok: { color: '#15803D', marginTop: 4, fontWeight: '600' }, err: { color: C.bad, marginVertical: 4, fontWeight: '600' }, link: { color: C.accent, fontWeight: '700' },
  card: { backgroundColor: C.card, borderRadius: 12, borderWidth: 1, borderColor: C.line, padding: 14, marginBottom: 12 }, fare: { fontSize: 24, fontWeight: '800', color: C.ink },
  item: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8, paddingVertical: 10, borderBottomWidth: 1, borderColor: C.line },
  stat: { flexGrow: 1, flexBasis: 140, backgroundColor: C.card, borderRadius: 12, borderWidth: 1, borderColor: C.line, padding: 14 }, statNum: { fontSize: 24, fontWeight: '800', color: C.ink },
  row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 16, marginTop: 10 }, rowBetween: { flexDirection: 'row', justifyContent: 'space-between' },
  pills: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginVertical: 8 }, pill: { paddingHorizontal: 12, paddingVertical: 7, borderRadius: 16, backgroundColor: C.card, borderWidth: 1, borderColor: C.line },
  pillOn: { backgroundColor: C.accent, borderColor: C.accent }, pillTxt: { color: C.ink, fontWeight: '600', fontSize: 13 }, pillTxtOn: { color: '#fff', fontWeight: '700', fontSize: 13 },
  btn: { backgroundColor: C.accent, padding: 13, borderRadius: 10, alignItems: 'center', marginTop: 10 }, ghost: { backgroundColor: C.card, borderWidth: 1, borderColor: C.line }, btnTxt: { color: '#fff', fontWeight: '700' },
  in: { borderWidth: 1, borderColor: C.line, backgroundColor: '#fff', borderRadius: 10, padding: 12, marginTop: 10, color: C.ink },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginVertical: 14 }, seat: { width: 56, height: 48, borderRadius: 10, borderWidth: 1.5, borderColor: C.ink, backgroundColor: '#fff', alignItems: 'center', justifyContent: 'center' },
  driver: { backgroundColor: C.bg, borderStyle: 'dashed', borderColor: C.mute }, taken: { backgroundColor: C.line, borderColor: C.line }, pick: { backgroundColor: C.ink },
  held: { backgroundColor: C.bg, borderStyle: 'dashed' }, paidSeat: { backgroundColor: '#FDE68A', borderColor: '#D97706' }, sel: { borderColor: C.bad, borderWidth: 3 },
  line: { height: 8, backgroundColor: C.line, borderRadius: 4, marginVertical: 22 }, dot: { position: 'absolute', top: -6, width: 20, height: 20, borderRadius: 10, backgroundColor: '#F59E0B', borderWidth: 2, borderColor: C.ink },
  alert: { backgroundColor: C.ink, borderRadius: 10, padding: 12, marginBottom: 12 }, alertTxt: { color: '#fff', fontWeight: '700' },
  bus: { alignSelf: 'center', alignItems: 'center', backgroundColor: '#fff', borderWidth: 2, borderColor: C.ink, borderRadius: 22, paddingVertical: 12, paddingHorizontal: 14, marginVertical: 10 },
  busRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 8 }, busTag: { color: C.mute, fontWeight: '800', fontSize: 11, letterSpacing: 1, marginBottom: 8 },
  aisle: { width: 22 }, seat0: { width: 56, height: 48 },
  overlay: { flex: 1, backgroundColor: 'rgba(15,23,42,0.45)', alignItems: 'center', justifyContent: 'center', padding: 24 }, dialog: { backgroundColor: '#fff', borderRadius: 14, padding: 20, width: '100%', maxWidth: 340 },
});