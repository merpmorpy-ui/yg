// Student PUV Reservation System: simplified DEMO UI. Same Express/MySQL/Socket.IO backend (server.js and schema.sql are unchanged).
import { CameraView, useCameraPermissions } from 'expo-camera';
import Constants from 'expo-constants';
import React, { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { Image, Modal, Platform, SafeAreaView, ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { io } from 'socket.io-client';

const host = Platform.OS === 'web' ? 'localhost' : ((Constants.expoConfig && Constants.expoConfig.hostUri) || '').split(':')[0] || '10.0.2.2';
let API = 'http://' + host + ':4000'; // port 4000 must stay here
let socket = null, tokenNow = null; const NOOP = { on() {}, off() {}, emit() {} };
const S = () => socket || (tokenNow ? (socket = io(API, { auth: { token: tokenNow } })) : NOOP);
const peso = n => `₱${Number(n).toFixed(2)}`, hm = t => String(t).slice(0, 5);

// ---- fare rules: ONE place (Admin > Settings). Every screen reads them from here; the server re-checks every fare.
const DEFAULT_CFG = { student_discount: 20, senior_discount: 20, min_fare: 10, base_km: 4, per_km: 2, rounding: 'ceil' };
const Cfg = React.createContext(DEFAULT_CFG);
const roundFare = (x, mode) => { const v = +x.toFixed(6); return mode === 'none' ? Math.round(v * 100) / 100 : mode === 'nearest' ? Math.round(v) : Math.ceil(v); };
const regularFare = (km, cfg) => cfg.min_fare + Math.max(0, Math.floor(+km.toFixed(6) - cfg.base_km)) * cfg.per_km; // minimum fare covers the first base_km, then per_km for each further full km
const fareCalc = (km, rate, cfg) => roundFare(regularFare(km, cfg) * (1 - rate), cfg.rounding);

const useApi = token => useCallback((path, method = 'GET', body) => fetch(API + path, {
  method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, body: body && JSON.stringify(body),
}).then(async r => { const d = await r.json(); if (!r.ok) throw new Error(d.error || 'Error'); return d; }), [token]);

function useLoad(call, path) {
  const [data, setData] = useState(null), [err, setErr] = useState('');
  const load = useCallback(() => call(path).then(setData).catch(e => setErr(e.message)), [call, path]);
  useEffect(() => { load(); }, [load]);
  return [data, load, err];
}

// ---- small shared pieces (one look for every role)
const Btn = ({ t, onPress, off, ghost }) => <TouchableOpacity disabled={off} onPress={onPress} style={[s.btn, ghost && s.ghost, off && { opacity: 0.4 }]}><Text style={[s.btnTxt, ghost && { color: C.ink }]}>{t}</Text></TouchableOpacity>;
const Link = ({ t, onPress, danger }) => <TouchableOpacity onPress={onPress}><Text style={danger ? s.err : s.link}>{t}</Text></TouchableOpacity>;
const Field = p => <TextInput placeholderTextColor={C.mute} autoCapitalize="none" {...p} style={s.in} />;
const Pills = ({ items, value, onPick }) => <View style={s.pills}>{items.map(([k, l]) => <TouchableOpacity key={String(k)} style={[s.pill, value === k && s.pillOn]} onPress={() => onPick(k)}><Text style={value === k ? s.pillTxtOn : s.pillTxt}>{l}</Text></TouchableOpacity>)}</View>;
function ConfirmLink({ label, onConfirm }) { // two taps, so nothing is deleted by accident
  const [ask, setAsk] = useState(false);
  useEffect(() => { if (!ask) return; const id = setTimeout(() => setAsk(false), 4000); return () => clearTimeout(id); }, [ask]);
  return <Link danger t={ask ? `Tap again: ${label}` : label} onPress={() => { if (ask) { setAsk(false); onConfirm(); } else setAsk(true); }} />;
}

// ---- seat maps: each vehicle type has its own arrangement, drawn from the front (driver) to the back
const VT = ['Jeepney', 'UV Express', 'Bus'], PRESETS = { Jeepney: [14, 16, 18, 22], 'UV Express': [12, 14, 16], Bus: [30, 40, 50] };
const nth = i => i + (i % 100 >= 11 && i % 100 <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' }[i % 10] || 'th'));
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
function seatInfo(type, cap, n) { // plain words for "where is my seat?"
  for (const row of buildRows(type, cap).rows) for (const c of row) if (c && c !== 'gap' && c !== 'driver' && c.n === n) return type === 'Jeepney' ? `${nth(c.row)} from the front, ${c.side} bench` : `${nth(c.row)} row from the front, ${c.side} side${c.pos === 'next to the driver' ? ', next to the driver' : ', ' + c.pos}`;
  return '';
}
function SeatMap({ type, capacity, look, onTap }) { // look(n) returns [seatStyle, textColor]
  const { rows, back } = buildRows(type, capacity);
  return (<View style={s.bus}><Text style={s.busTag}>FRONT</Text>
    {rows.map((row, i) => <View key={i} style={s.busRow}>{row.map((c, j) => c === 'gap' ? <View key={j} style={s.aisle} /> : c === 'driver' ? <View key={j} style={[s.seat, s.driver]}><Text style={s.mut}>Driver</Text></View>
      : c ? (() => { const [st, col] = look(c.n); return <TouchableOpacity key={j} onPress={() => onTap(c.n)} style={[s.seat, st]}><Text style={{ color: col, fontWeight: '700' }}>{c.n}</Text></TouchableOpacity>; })() : <View key={j} style={s.seat0} />)}</View>)}
    <Text style={s.busTag}>{back}</Text></View>);
}
const Who = ({ r }) => r.plate ? <Text style={s.mut}>Vehicle {r.plate} · Driver {r.driver_name || 'not assigned yet'}</Text> : null;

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

function Shell({ user, onLogout, tabs, tab, setTab, children }) { // phone-sized column, tabs on top, logout asks first
  const [askOut, setAskOut] = useState(false);
  return (<SafeAreaView style={s.page}><View style={s.frame}>
    <View style={s.top}><View><Text style={s.title}>Student PUV</Text><Text style={s.mut}>{user.name} · {user.role}</Text></View><Link t="Log out" onPress={() => setAskOut(true)} /></View>
    <View style={s.tabs}>{tabs.map(([k, l]) => <TouchableOpacity key={k} style={[s.tab, tab === k && s.tabOn]} onPress={() => setTab(k)}><Text style={tab === k ? s.tabTxtOn : s.tabTxt}>{l}</Text></TouchableOpacity>)}</View>
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 16, paddingBottom: 40 }}>{children}</ScrollView>
    <Modal transparent animationType="fade" visible={askOut} onRequestClose={() => setAskOut(false)}>
      <View style={s.overlay}><View style={s.dialog}><Text style={s.h}>Log out?</Text><Text style={s.mut}>You will need to sign in again to use the app.</Text>
        <Btn ghost t="Stay signed in" onPress={() => setAskOut(false)} /><Btn t="Log out" onPress={() => { setAskOut(false); onLogout(); }} /></View></View></Modal>
  </View></SafeAreaView>);
}

// ================= STUDENT =================
function Student({ call, user, onLogout }) {
  const [screen, setScreen] = useState('search'), [route, setRoute] = useState(null), [trip, setTrip] = useState(null), [rsv, setRsv] = useState(null);
  const open = (k, r) => { setRsv(r); setScreen(k); }, tab = ['search', 'seats'].includes(screen) ? 'search' : 'history';
  return (<Shell user={user} onLogout={onLogout} tab={tab} setTab={setScreen} tabs={[['search', 'Routes'], ['history', 'My trips']]}>
    {screen === 'search' && <Explore call={call} pick={(r, t) => { setRoute(r); setTrip(t); setScreen('seats'); }} />}
    {screen === 'seats' && <Seats call={call} route={route} trip={trip} done={r => r ? open('confirm', r) : setScreen('history')} />}
    {screen === 'confirm' && <Confirm rsv={rsv} open={open} go={setScreen} />}
    {screen === 'history' && <History call={call} open={open} />}
    {screen === 'track' && <Track rsv={rsv} />}
    {screen === 'pay' && <Pay call={call} rsv={rsv} />}
    {screen === 'ticket' && <Ticket call={call} rsv={rsv} />}
  </Shell>);
}

function Explore({ call, pick }) { // route, live vehicles + ETA, departure times, seats left, fare
  const cfg = useContext(Cfg), [routes, , err] = useLoad(call, '/api/routes'), [selId, setSelId] = useState(null), [slotId, setSlotId] = useState(null), [buses, setBuses] = useState({}), [showMap, setShowMap] = useState(false);
  const r = routes && (routes.find(x => x.id === selId) || routes[0]);
  const [trips, loadTrips] = useLoad(call, `/api/routes/${r ? r.id : 0}/trips`);
  useEffect(() => { S().on('trips', loadTrips); return () => S().off('trips', loadTrips); }, [loadTrips]);
  useEffect(() => { // the server pushes each driver's GPS + ETA for every ongoing trip of this route
    setBuses({});
    const ongoing = (trips || []).filter(t => t.status === 'Ongoing'), on = d => ongoing.some(t => t.id === d.tripId) && setBuses(b => ({ ...b, [d.tripId]: d }));
    S().on('location', on); ongoing.forEach(t => S().emit('join', t.id));
    return () => S().off('location', on);
  }, [trips]);
  if (!r) return <Text style={s.mut}>{err || 'Loading…'}</Text>;
  const list = trips || [], t = list.find(x => x.id === slotId) || list.find(x => x.status !== 'Ended'), left = t ? t.capacity - t.taken : 0, busList = Object.values(buses);
  return (<><DiscountCard call={call} />
    <Pills items={routes.map(x => [x.id, `${x.origin} → ${x.destination}`])} value={r.id} onPick={id => { setSelId(id); setSlotId(null); }} />
    {Platform.OS === 'web' && <Btn ghost t={showMap ? 'Hide map' : 'Show map'} onPress={() => setShowMap(!showMap)} />}
    {showMap && Platform.OS === 'web' ? <RouteMap route={r} buses={busList} /> : <ProgressLine route={r} buses={busList} />}
    <View style={s.card}>
      <Text style={s.mut}>You pay</Text><Text style={s.fare}>{peso(r.discount ? r.my_fare : r.fare)}</Text>
      <Text style={s.mut}>{r.vehicle_type} · {r.km} km</Text>
      <Text style={s.b}>Regular {peso(r.fare)} · Student {peso(r.student_fare)} ({cfg.student_discount}% off){r.discount ? ' · applied to you' : ' · after verification'}</Text>
      <Text style={[s.b, { marginTop: 14 }]}>Departures</Text>
      <View style={s.pills}>{list.map(x => <TouchableOpacity key={x.id} disabled={x.status === 'Ended'} style={[s.pill, t && t.id === x.id && s.pillOn, x.status === 'Ended' && { opacity: 0.4 }]} onPress={() => setSlotId(x.id)}>
        <Text style={t && t.id === x.id ? s.pillTxtOn : s.pillTxt}>{hm(x.depart_time)}</Text></TouchableOpacity>)}</View>
      {t && <Text style={left ? s.ok : s.err}>{t.status === 'Ongoing' ? 'On the way · ' : ''}{left ? `${left} of ${t.capacity} seats left` : 'Full'}</Text>}
      {busList.map(b => <Text key={b.tripId} style={s.b}>Arrives in about {b.etaMin} min · {b.distKm} km to go</Text>)}
      <Btn t="Choose a seat" off={!t || !left} onPress={() => pick(r, t)} /></View></>);
}

function DiscountCard({ call }) { // the discount is NOT automatic: the student applies, the admin approves
  const cfg = useContext(Cfg), [me, load] = useLoad(call, '/api/me'), [open, setOpen] = useState(false), [f, setF] = useState({ school: '', studentId: '' }), [msg, setMsg] = useState('');
  if (!me || me.discount_status === 'approved') return null;
  const apply = () => call('/api/discount/apply', 'POST', f).then(() => { setMsg(''); setOpen(false); load(); }).catch(e => setMsg(e.message));
  return (<View style={s.card}><Text style={s.b}>Student discount ({cfg.student_discount}% off)</Text>
    {me.discount_status === 'pending'
      ? <><Text style={s.mut}>Waiting for admin approval ({me.school}, ID {me.student_id_no}). You pay the regular fare until then.</Text><Link t="Check status" onPress={load} /></>
      : <><Text style={s.mut}>{me.discount_status === 'rejected' ? 'Your last application was not approved. Check your details and apply again. ' : 'You pay the regular fare until the admin verifies that you are a student.'}</Text>
        {open ? <><Field placeholder="School" value={f.school} onChangeText={v => setF({ ...f, school: v })} /><Field placeholder="Student ID number" value={f.studentId} onChangeText={v => setF({ ...f, studentId: v })} />
          {!!msg && <Text style={s.err}>{msg}</Text>}<Btn t="Submit application" onPress={apply} /></> : <Btn t="Apply for the discount" onPress={() => setOpen(true)} />}</>}</View>);
}

function RouteMap({ route, buses }) { // web only, opened with "Show map": Leaflet + OpenStreetMap (Chapter 2)
  const el = useRef(null), st = useRef({}), [bad, setBad] = useState(false), [ready, setReady] = useState(0);
  useEffect(() => {
    if (Platform.OS !== 'web' || route.origin_lat == null) return;
    let dead = false;
    import('leaflet').then(mod => {
      const L = mod.default || mod; if (dead || !el.current) return;
      if (!document.getElementById('leaflet-css')) { const l = document.createElement('link'); l.id = 'leaflet-css'; l.rel = 'stylesheet'; l.href = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css'; document.head.appendChild(l); }
      const o = [route.origin_lat, route.origin_lng], d = [route.dest_lat, route.dest_lng], road = route.path && route.path.length > 1, map = L.map(el.current);
      L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 18, attribution: '© OpenStreetMap contributors · Routing: OSRM' }).addTo(map).once('tileerror', () => setBad(true));
      const line = L.polyline(road ? route.path : [o, d], { color: C.accent, weight: 5 }).addTo(map);
      const fit = () => { if (dead) return; try { map.invalidateSize(); map.fitBounds(line.getBounds(), { padding: [40, 40] }); } catch (e) {} };
      fit(); setTimeout(fit, 300); setTimeout(fit, 1000);
      [[o, route.origin], [d, route.destination]].forEach(([p, n]) => L.circleMarker(p, { radius: 8, color: C.ink, fillColor: C.ink, fillOpacity: 1 }).bindTooltip(n, { permanent: true, direction: 'bottom' }).addTo(map));
      st.current = { L, map }; setReady(x => x + 1);
    });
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
  if (Platform.OS === 'web') return (<>{React.createElement('div', { ref: el, style: { height: 260, width: '100%', borderRadius: 12, overflow: 'hidden', background: C.line, marginBottom: 12 } })}{bad && <Text style={s.err}>Map tiles could not load. Check your internet connection.</Text>}</>);
  return null;
}

function ProgressLine({ route, buses }) { // light view (no map download): the vehicle dot moves from origin to destination
  return (<View style={[s.card, { marginTop: 10 }]}><View style={s.rowBetween}><Text style={s.b}>{route.origin}</Text><Text style={s.b}>{route.destination}</Text></View>
    <View style={s.line}>{buses.map(b => <View key={b.tripId} style={[s.dot, { left: `${b.progress * 94}%` }]} />)}</View>
    {!buses.length && <Text style={s.mut}>No vehicle is running on this route right now.</Text>}</View>);
}

function Countdown({ secs, onEnd }) { // time left to pay (the server decides when the hold really ends)
  const [left, setLeft] = useState(secs);
  useEffect(() => { setLeft(secs); const id = setInterval(() => setLeft(x => x - 1), 1000); return () => clearInterval(id); }, [secs]);
  const over = left <= 0, t = Math.max(0, left);
  useEffect(() => { if (!over || !onEnd) return; const id = setTimeout(onEnd, 1500); return () => clearTimeout(id); }, [over]);
  return <Text style={t <= 60 ? s.err : s.ok}>{over ? 'Time is up. Releasing the seat…' : `Pay within ${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')} or the seat is released`}</Text>;
}

function Seats({ call, route, trip, done }) { // seat vacancy updates live when anyone else reserves or cancels
  const [d, load] = useLoad(call, `/api/trips/${trip.id}/seats`), [seat, setSeat] = useState(null), [msg, setMsg] = useState('');
  useEffect(() => { S().emit('join', trip.id); S().on('seats', load); return () => S().off('seats', load); }, [trip.id, load]);
  useEffect(() => { if (d && seat == null) { const free = Array.from({ length: d.capacity }, (_, i) => i + 1).find(n => !d.taken.includes(n)); if (free) setSeat(free); } }, [d]); // first free seat is already selected
  if (!d) return <Text style={s.mut}>Loading…</Text>;
  const reserve = () => call('/api/reservations', 'POST', { tripId: trip.id, seat }).then(() => call('/api/reservations').then(list => done(list.find(x => x.trip_id === trip.id && x.seat_no === seat && x.status === 'Reserved')))).catch(e => { setMsg(e.message); setSeat(null); load(); });
  return (<><Text style={s.h}>Pick a seat · {hm(trip.depart_time)}</Text>
    <Text style={s.mut}>Fare {peso(route.my_fare)} · {d.type}. We picked the first free seat; tap another to change it. Pay within 10 minutes or the seat is released.</Text>
    {!!msg && <Text style={s.err}>{msg}</Text>}
    <SeatMap type={d.type} capacity={d.capacity} onTap={n => { if (!d.taken.includes(n)) setSeat(n); }} look={n => d.taken.includes(n) ? [s.taken, C.mute] : seat === n ? [s.pick, '#fff'] : [null, C.ink]} />
    <View style={s.row}><Text style={s.mut}>□ free</Text><Text style={s.mut}>▩ taken</Text><Text style={s.b}>■ your seat</Text></View>
    {seat && <Text style={[s.b, { marginTop: 8 }]}>Seat {seat}: {seatInfo(d.type, d.capacity, seat)}</Text>}
    <Btn off={!seat} t={seat ? `Reserve seat ${seat} · ${peso(route.my_fare)}` : 'Select a seat'} onPress={reserve} /></>);
}

function Confirm({ rsv, open, go }) { // shown right after reserving: reference code, details, then pay
  if (!rsv) return null;
  return (<><Text style={s.ok}>Seat reserved ✔</Text>
    <View style={s.card}><Text style={s.fare}>RSV{1000 + rsv.id}</Text><Text style={s.b}>{rsv.origin} → {rsv.destination}</Text>
      <Text style={s.mut}>{rsv.trip_day} {hm(rsv.depart_time)} · Seat {rsv.seat_no} · {peso(rsv.fare)}</Text>
      <Who r={rsv} />{rsv.seconds_left != null && <Countdown secs={rsv.seconds_left} />}</View>
    <Btn t={`Pay ${peso(rsv.fare)} now`} onPress={() => open('pay', rsv)} /><Btn ghost t="Pay later (My trips)" onPress={() => go('history')} /></>);
}

function History({ call, open }) {
  const [d, load] = useLoad(call, '/api/reservations');
  const label = { Reserved: 'Awaiting payment', Paid: 'Paid', Boarded: 'Boarded', Alighted: 'Completed', NoShow: 'Missed pickup', Cancelled: 'Cancelled' };
  return (<><Text style={s.h}>My reservations</Text>{d && !d.length && <Text style={s.mut}>No reservations yet.</Text>}
    {(d || []).map(r => <View key={r.id} style={s.card}>
      <Text style={s.b}>RSV{1000 + r.id} · {r.origin} → {r.destination}</Text>
      <Text style={s.mut}>{r.trip_day} {hm(r.depart_time)} · Seat {r.seat_no} · {peso(r.fare)} · {r.status === 'Cancelled' && r.cancel_reason === 'expired' ? 'Expired (not paid in 10 minutes)' : label[r.status]}</Text>
      {r.status === 'Reserved' && r.seconds_left != null && <Countdown secs={r.seconds_left} onEnd={load} />}
      {['Reserved', 'Paid'].includes(r.status) && <View style={s.row}>
        {r.status === 'Reserved' ? <Link t="Pay now" onPress={() => open('pay', r)} /> : <Link t="E-ticket" onPress={() => open('ticket', r)} />}
        <Link t="Track vehicle" onPress={() => open('track', r)} />
        {r.status === 'Reserved' && <Link danger t="Cancel" onPress={() => call('/api/reservations/' + r.id, 'DELETE').then(load)} />}</View>}
    </View>)}</>);
}

function Pay({ call, rsv }) { // SANDBOX gateway: simulated test mode, no real money
  const [method, setMethod] = useState('GCash'), [pay, setPay] = useState(null), [msg, setMsg] = useState(''), [paid, setPaid] = useState(false);
  const checkout = () => call('/api/payments/checkout', 'POST', { reservationId: rsv.id, method }).then(p => { setMsg(''); setPay(p); }).catch(e => setMsg(e.message));
  const result = (ref, r) => call('/api/payments/sandbox/' + ref, 'POST', { result: r })
    .then(() => { if (r === 'success') setPaid(true); else { setPay(null); setMsg('Payment declined. You can try again.'); } }).catch(e => { setPay(null); setMsg(e.message); });
  if (paid) return (<><Text style={s.ok}>Payment approved. Here is your e-ticket:</Text><Ticket call={call} rsv={rsv} /></>);
  return (<><Text style={s.h}>Pay {peso(rsv.fare)}</Text><Text style={s.mut}>{rsv.origin} → {rsv.destination} · Seat {rsv.seat_no}</Text>
    {!!msg && <Text style={s.err}>{msg}</Text>}
    {!pay ? <><Pills items={[['GCash', 'GCash'], ['QR Ph', 'QR Ph']]} value={method} onPick={setMethod} /><Btn t={`Continue to ${method} (sandbox)`} onPress={checkout} /></>
      : <View style={s.card}><Text style={s.b}>Sandbox {pay.method} checkout</Text><Text style={s.mut}>Ref {pay.reference} · {peso(pay.amount)} · test mode, no real money</Text>
        {pay.qr && <View style={{ alignItems: 'center', marginVertical: 10 }}><Image source={{ uri: pay.qr }} style={{ width: 200, height: 200 }} /></View>}
        <Btn t="Approve payment" onPress={() => result(pay.reference, 'success')} /><Link danger t="Decline payment" onPress={() => result(pay.reference, 'failed')} /></View>}</>);
}

function Ticket({ call, rsv }) {
  const [t, , err] = useLoad(call, `/api/reservations/${rsv.id}/ticket`);
  return (<><Text style={s.h}>E-ticket</Text>{!!err && <Text style={s.err}>{err}</Text>}
    {t && <View style={{ alignItems: 'center' }}><Image source={{ uri: t.qr }} style={{ width: 220, height: 220 }} /><Text style={s.b}>{t.code}</Text>
      <Text style={s.mut}>{rsv.origin} → {rsv.destination} · {hm(rsv.depart_time)} · Seat {rsv.seat_no}</Text><Who r={rsv} /><Text style={s.mut}>Show this QR to the driver when boarding. It works once.</Text></View>}</>);
}

function Track({ rsv }) { // the driver's GPS position and the server-computed ETA arrive over Socket.IO
  const [p, setP] = useState(null), [status, setStatus] = useState(rsv.trip_status), [now, setNow] = useState(Date.now());
  useEffect(() => { const id = setInterval(() => setNow(Date.now()), 30000); return () => clearInterval(id); }, []);
  useEffect(() => {
    const onLoc = d => d.tripId === rsv.trip_id && setP(d), onStatus = d => d.tripId === rsv.trip_id && setStatus(d.status);
    S().on('location', onLoc); S().on('tripStatus', onStatus); S().emit('join', rsv.trip_id);
    return () => { S().off('location', onLoc); S().off('tripStatus', onStatus); };
  }, [rsv.trip_id]);
  const mins = Math.round((new Date(`${String(rsv.trip_day).slice(0, 10)}T${hm(rsv.depart_time)}:00`) - now) / 60000); // NaN (no banner) if the date cannot be read
  const note = status === 'Scheduled' && mins > 0 && mins <= 15 ? `Reminder: your trip leaves in ${mins} min. Head to ${rsv.origin} now.` : status === 'Ongoing' && p && p.etaMin > 0 && p.etaMin <= 5 ? `Almost there: arriving at ${rsv.destination} in about ${p.etaMin} min.` : null;
  return (<><Text style={s.h}>Live tracking · {hm(rsv.depart_time)} trip</Text>{!!note && <View style={s.alert}><Text style={s.alertTxt}>{note}</Text></View>}<Who r={rsv} />
    {status === 'Scheduled' && <Text style={s.mut}>The driver has not started this trip yet.</Text>}
    {status === 'Ended' && <Text style={s.b}>This trip has ended.</Text>}
    {status === 'Ongoing' && !p && <Text style={s.mut}>Waiting for the first GPS signal…</Text>}
    {p && <View style={s.card}><View style={s.line}><View style={[s.dot, { left: `${p.progress * 94}%` }]} /></View>
      <View style={s.rowBetween}><Text style={s.mut}>{rsv.origin}</Text><Text style={s.mut}>{rsv.destination}</Text></View>
      <Text style={s.fare}>{p.etaMin ? `Arrives in ~${p.etaMin} min` : 'Arriving now'}</Text><Text style={s.mut}>{p.distKm} km to go</Text></View>}</>);
}

// ================= DRIVER / CONDUCTOR =================
const PAX = cfg => [['Regular', 0], ['Student', cfg.student_discount / 100], ['Senior/PWD', cfg.senior_discount / 100]];

function Crew({ call, user, onLogout }) {
  const [trips, load] = useLoad(call, '/api/driver/trips'), [opts] = useLoad(call, '/api/crew/routes'), [activeId, setActiveId] = useState(null), [sharing, setSharing] = useState(null), [err, setErr] = useState(''), [tab, setTab] = useState('trip');
  const active = trips && trips.find(x => x.id === activeId);
  useEffect(() => { // demo GPS: the vehicle drives along the road while the trip is Ongoing
    if (!sharing) return;
    const P = sharing.path && sharing.path.length > 1 ? sharing.path : [[sharing.o_lat, sharing.o_lng], [sharing.d_lat, sharing.d_lng]]; let t = 0;
    const id = setInterval(() => { t = Math.min(1, t + 0.02); const k = t * (P.length - 1), i = Math.min(Math.floor(k), P.length - 2), f = k - i;
      S().emit('gps', { tripId: sharing.id, lat: P[i][0] + (P[i + 1][0] - P[i][0]) * f, lng: P[i][1] + (P[i + 1][1] - P[i][1]) * f }); }, 2000);
    return () => clearInterval(id);
  }, [sharing]);
  const setStatus = (t, status) => call(`/api/trips/${t.id}/status`, 'POST', { status }).then(() => { if (status === 'Ongoing') { setActiveId(t.id); setSharing(t); } else { setSharing(null); setActiveId(null); } load(); }).catch(e => setErr(e.message));
  const startNow = o => call('/api/crew/trips', 'POST', { vehicleId: o.vehicle_id, routeId: o.route_id }).then(r => call('/api/driver/trips').then(list => {
    const t = list.find(x => x.id === r.id); load(); setActiveId(r.id); setErr(''); if (t) setSharing(t); })).catch(e => setErr(e.message));
  return (<Shell user={user} onLogout={onLogout} tab={tab} setTab={setTab} tabs={[['trip', 'Trip'], ['seats', 'Seats'], ['scan', 'Scan']]}>
    {tab === 'trip' ? <>
      {!!err && <Text style={s.err}>{err}</Text>}{sharing && <Text style={s.ok}>Sharing vehicle location (demo GPS)</Text>}
      <Text style={s.h}>Start a trip now</Text>{opts && !opts.length && <Text style={s.mut}>No approved routes for your vehicle yet. Ask the admin to approve one.</Text>}
      {(opts || []).map(o => <View key={o.vehicle_id + '-' + o.route_id} style={s.card}><Text style={s.b}>{o.origin} → {o.destination}</Text><Text style={s.mut}>{o.vehicle_type} · {o.plate}</Text><Btn t="Start now" onPress={() => startNow(o)} /></View>)}
      <Text style={[s.h, { marginTop: 8 }]}>Today's trips</Text>
      {(trips || []).map(t => <View key={t.id} style={s.card}><Text style={s.b}>{hm(t.depart_time)} · {t.origin} → {t.destination}</Text><Text style={s.mut}>{t.status} · {t.route_km} km</Text>
        {t.status !== 'Ended' && <View style={s.row}><Link t={activeId === t.id ? '✔ Working on this trip' : 'Work on this trip'} onPress={() => setActiveId(t.id)} />
          {t.status === 'Scheduled' && <Link t="Start trip" onPress={() => setStatus(t, 'Ongoing')} />}{t.status === 'Ongoing' && <Link danger t="End trip" onPress={() => setStatus(t, 'Ended')} />}</View>}</View>)}</>
    : !active ? <Text style={s.mut}>Open a trip first: Trip tab, then "Work on this trip".</Text>
    : <><Text style={s.mut}>{hm(active.depart_time)} · {active.origin} → {active.destination} · {active.status}</Text>
      {tab === 'seats' ? <SeatManager key={active.id} call={call} trip={active} /> : <Scan call={call} live={active} />}</>}
  </Shell>);
}

function SeatManager({ call, trip }) { // tap free seats = walk-in passengers (cash); tap an occupied seat = board / get off
  const cfg = useContext(Cfg), PX = PAX(cfg), total = Math.max(1, trip.route_km || 1);
  const [seats, loadS] = useLoad(call, `/api/trips/${trip.id}/seats`), [pax, loadP] = useLoad(call, `/api/trips/${trip.id}/passengers`);
  const [picked, setPicked] = useState([]), [occ, setOcc] = useState(null), [type, setType] = useState(0), [km, setKm] = useState(total), [msg, setMsg] = useState('');
  const reload = useCallback(() => { loadS(); loadP(); }, [loadS, loadP]);
  useEffect(() => { S().emit('join', trip.id); S().on('seats', reload); return () => S().off('seats', reload); }, [trip.id, reload]);
  if (!seats || !pax) return <Text style={s.mut}>Loading…</Text>;
  const by = {}; pax.forEach(p => { by[p.seat_no] = p; });
  const mine = picked.filter(n => !by[n]), p = occ && by[occ], per = fareCalc(km, PX[type][1], cfg);
  const done = pr => pr.then(() => { setPicked([]); setOcc(null); setMsg(''); reload(); }).catch(e => { setPicked([]); setMsg(e.message); reload(); });
  const tap = n => { setMsg(''); if (by[n]) { setPicked([]); setOcc(n); } else { setOcc(null); setPicked(cur => cur.includes(n) ? cur.filter(x => x !== n) : [...cur, n].sort((x, y) => x - y)); } };
  const look = n => { const st = by[n] && by[n].status; return [[st === 'Boarded' ? s.pick : st === 'Paid' ? s.paidSeat : st ? s.held : null, mine.includes(n) || occ === n ? s.sel : null], st === 'Boarded' ? '#fff' : C.ink]; };
  return (<><Text style={s.h}>{pax.length} occupied · {seats.capacity - pax.length} free</Text>
    <Text style={s.mut}>Tap free seats for walk-ins. White = free, dark = on board, yellow = paid online, dashed = reserved and unpaid.</Text>
    {!!msg && <Text style={s.err}>{msg}</Text>}
    <SeatMap type={seats.type} capacity={seats.capacity} onTap={tap} look={look} />
    {mine.length > 0 && <View style={s.card}><Text style={s.b}>Walk-in · seat{mine.length > 1 ? 's' : ''} {mine.join(', ')}</Text>
      <Pills items={PX.map(([l], i) => [i, l])} value={type} onPick={setType} />
      <View style={s.row}><Text style={s.mut}>Distance: <Text style={s.b}>{km} km</Text> of {+total.toFixed(1)} km</Text><Link t="−" onPress={() => setKm(Math.max(1, Math.floor(km) - 1))} /><Link t="+" onPress={() => setKm(Math.min(total, Math.floor(km) + 1))} /><Link t="Full route" onPress={() => setKm(total)} /></View>
      <Text style={s.fare}>{peso(per * mine.length)}</Text><Text style={s.mut}>{mine.length} × {peso(per)} · {PX[type][0]}</Text>
      <Btn t={`Mark ${mine.length} seat${mine.length > 1 ? 's' : ''} occupied`} onPress={() => done(call(`/api/trips/${trip.id}/walkin`, 'POST', { seats: mine, fare: per }))} /></View>}
    {p && <View style={s.card}><Text style={s.b}>Seat {occ} · {p.name}</Text><Text style={s.mut}>{p.source === 'walkin' ? 'Walk-in, paid cash' : 'Booked online'} · {p.status} · {peso(p.fare)}</Text>
      {p.status === 'Paid' && <Btn t="Mark boarded" onPress={() => done(call(`/api/reservations/${p.id}/crew`, 'POST', { action: 'board' }))} />}
      <Btn ghost t="Passenger got off · free this seat" onPress={() => done(call(`/api/reservations/${p.id}/crew`, 'POST', { action: 'alight' }))} /></View>}</>);
}

function Scan({ call, live }) { // validates QR e-tickets: camera (web or phone) or type the code
  const [list, load] = useLoad(call, `/api/trips/${live.id}/passengers`), [code, setCode] = useState(''), [res, setRes] = useState(null), [cam, setCam] = useState(false);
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
    <Field placeholder="Or type the ticket code" value={code} onChangeText={setCode} /><Btn ghost t="Validate code" onPress={() => check(code)} />
    {res && <Text style={[res.ok ? s.ok : s.err, { fontSize: 16, marginTop: 10 }]}>{res.t}</Text>}
    <Text style={[s.h, { marginTop: 20 }]}>Passengers</Text>{list && !list.length && <Text style={s.mut}>No reservations on this trip.</Text>}
    {(list || []).map(p => <Text key={p.seat_no} style={s.mut}>Seat {p.seat_no} · {p.name} · {p.status}</Text>)}</>);
}

// ================= ADMIN =================
function Admin({ call, user, onLogout }) {
  const [tab, setTab] = useState('overview');
  return (<Shell user={user} onLogout={onLogout} tab={tab} setTab={setTab} tabs={[['overview', 'Overview'], ['fares', 'Fares'], ['veh', 'Vehicles'], ['acct', 'Accounts']]}>
    {tab === 'overview' ? <Overview call={call} /> : tab === 'fares' ? <Fares call={call} /> : tab === 'acct' ? <Accounts call={call} /> : <Vehicles call={call} />}</Shell>);
}

function Overview({ call }) {
  const [d] = useLoad(call, '/api/admin/overview'), [rep] = useLoad(call, '/api/admin/report'), [bk] = useLoad(call, '/api/admin/reservations');
  if (!d) return <Text style={s.mut}>Loading…</Text>;
  const stats = [['Booked today', d.today_booked], ['Boarded', d.boarded], ['Awaiting payment', d.unpaid], ['Collected', peso(d.revenue)]];
  return (<><View style={s.pills}>{stats.map(([l, n]) => <View key={l} style={s.stat}><Text style={s.statNum}>{n}</Text><Text style={s.mut}>{l}</Text></View>)}</View>
    <Text style={s.h}>Upcoming departures</Text>
    {d.upcoming.slice(0, 4).map(t => <View key={t.id} style={s.item}><View><Text style={s.b}>{hm(t.depart_time)} · {t.origin} → {t.destination}</Text><Text style={s.mut}>{t.status}</Text></View><Text style={s.b}>{t.booked}/{t.capacity}</Text></View>)}
    <Text style={[s.h, { marginTop: 16 }]}>Collected by route</Text>
    {(rep || []).map(r => <View key={r.id} style={s.item}><Text style={s.b}>{r.origin} → {r.destination}</Text><Text style={s.b}>{peso(r.revenue)}</Text></View>)}
    <Text style={[s.h, { marginTop: 16 }]}>Recent bookings</Text>
    {(bk || []).slice(0, 8).map(r => <View key={r.id} style={s.item}><View style={{ flex: 1 }}><Text style={s.b}>RSV{1000 + r.id} · {r.name} · Seat {r.seat_no}</Text>
      <Text style={s.mut}>{r.origin} → {r.destination} · {hm(r.depart_time)} · {peso(r.fare)}</Text></View><Text style={s.mut}>{r.status}{r.pay_status ? ' · paid' : ''}</Text></View>)}</>);
}

function Fares({ call }) { // fare rules (Settings) + routes with daily departure times
  const cfg = useContext(Cfg), [cur, loadCur] = useLoad(call, '/api/settings'), [routes, loadR] = useLoad(call, '/api/routes'), [f, setF] = useState(null), [msg, setMsg] = useState('');
  useEffect(() => { if (cur) setF({ student_discount: String(cur.student_discount), senior_discount: String(cur.senior_discount), min_fare: String(cur.min_fare), base_km: String(cur.base_km), per_km: String(cur.per_km), rounding: cur.rounding }); }, [cur]);
  if (!f) return <Text style={s.mut}>Loading…</Text>;
  const save = () => call('/api/admin/settings', 'PUT', f).then(() => { setMsg('Saved. New fares apply right away; existing reservations keep their fare.'); loadCur(); loadR(); }).catch(e => setMsg(e.message));
  const num = (k, lbl) => <><Text style={s.lbl}>{lbl}</Text><Field keyboardType="numeric" value={f[k]} onChangeText={v => setF({ ...f, [k]: v })} /></>;
  const fc = { min_fare: +f.min_fare || 0, base_km: +f.base_km || 0, per_km: +f.per_km || 0, rounding: f.rounding }, ex = km => peso(fareCalc(km, 0, fc));
  return (<><Text style={s.h}>Fare rules</Text><View style={s.card}>
    {num('student_discount', 'Student discount (%)')}{num('senior_discount', 'Senior / PWD discount (%)')}{num('min_fare', 'Minimum fare (₱)')}{num('base_km', 'Kilometres covered by the minimum fare')}{num('per_km', 'Rate per additional km (₱)')}
    <Text style={s.lbl}>Rounding</Text><Pills items={[['ceil', 'Round up'], ['nearest', 'Nearest peso'], ['none', 'Centavos']]} value={f.rounding} onPick={k => setF({ ...f, rounding: k })} />
    <Text style={[s.b, { marginTop: 10 }]}>Regular fare: 4 km {ex(4)} · 5 km {ex(5)} · 10 km {ex(10)} · 20 km {ex(20)}</Text>
    {!!msg && <Text style={s.mut}>{msg}</Text>}<Btn t="Save fare rules" onPress={save} /></View>
    <Text style={s.h}>Routes</Text><AddRoute call={call} reload={loadR} />{(routes || []).map(r => <RouteRow key={r.id + '-' + r.fare} call={call} r={r} reload={loadR} />)}</>);
}
function AddRoute({ call, reload }) { // a route = two terminals + a vehicle type; the fare is computed from the distance
  const [terms, loadT] = useLoad(call, '/api/admin/terminals'), [o, setO] = useState(null), [d, setD] = useState(null), [type, setType] = useState('Jeepney'), [msg, setMsg] = useState(''), [open, setOpen] = useState(false);
  const add = () => call('/api/admin/routes', 'POST', { originId: o, destinationId: d, vehicle_type: type }).then(() => { setMsg('Route added.'); setO(null); setD(null); reload(); }).catch(e => setMsg(e.message));
  const items = (terms || []).map(x => [x.id, x.name]);
  return (<View style={s.card}><Text style={s.b}>Add a route</Text>
    <Text style={s.lbl}>From</Text><Pills items={items} value={o} onPick={setO} /><Text style={s.lbl}>To</Text><Pills items={items} value={d} onPick={setD} />
    <Text style={s.lbl}>Vehicle type</Text><Pills items={VT.map(x => [x, x])} value={type} onPick={setType} />
    {!!msg && <Text style={s.mut}>{msg}</Text>}<Btn t="Add route" off={!o || !d} onPress={add} />
    <View style={s.row}><Link t={open ? 'Close' : 'Terminal not in the list? Add one'} onPress={() => setOpen(!open)} /></View>
    {open && <NewTerminal call={call} done={() => { setOpen(false); loadT(); }} />}</View>);
}
function NewTerminal({ call, done }) { // search a place by name, pick the result, name the terminal
  const [text, setText] = useState(''), [res, setRes] = useState([]), [pt, setPt] = useState(null), [name, setName] = useState(''), [msg, setMsg] = useState('');
  const search = () => call('/api/admin/geocode?q=' + encodeURIComponent(text)).then(r => { setRes(r); setMsg(r.length ? '' : 'No place found. Try a more specific name.'); }).catch(e => setMsg(e.message));
  const save = () => call('/api/admin/terminals', 'POST', { name, lat: pt.lat, lng: pt.lng }).then(done).catch(e => setMsg(e.message));
  return (<View style={{ marginTop: 8 }}><Field placeholder="Search a place, e.g. Bacong town proper" value={text} onChangeText={setText} /><Btn ghost t="Search" onPress={search} />
    {res.map((x, i) => <TouchableOpacity key={i} onPress={() => { setPt(x); setName(x.name.split(',')[0]); }}><Text style={[s.mut, pt === x && { color: C.accent, fontWeight: '700' }]}>• {x.name}</Text></TouchableOpacity>)}
    {pt && <><Field placeholder="Terminal name" value={name} onChangeText={setName} /><Btn t="Save terminal" off={!name.trim()} onPress={save} /></>}{!!msg && <Text style={s.err}>{msg}</Text>}</View>);
}
function RouteRow({ call, r, reload }) {
  const [time, setTime] = useState('07:00'), [msg, setMsg] = useState('');
  const run = (path, method, body, ok) => call(path, method, body).then(() => { setMsg(ok); reload(); }).catch(e => setMsg(e.message));
  return (<View style={s.card}><Text style={s.b}>{r.origin} → {r.destination}</Text><Text style={s.mut}>{r.km} km · regular {peso(r.fare)} · student {peso(r.student_fare)}</Text>
    <Text style={[s.lbl, { marginTop: 10 }]}>Add a daily departure (24-hour, e.g. 07:30)</Text><Field value={time} onChangeText={setTime} />
    <Btn t={`Add daily trip at ${time}`} onPress={() => run('/api/admin/trips', 'POST', { routeId: r.id, time }, 'Daily trip added.')} />
    <View style={s.row}><ConfirmLink label="Delete route" onConfirm={() => run('/api/admin/routes/' + r.id, 'DELETE', undefined, 'Route removed.')} /></View>
    {!!msg && <Text style={s.mut}>{msg}</Text>}</View>);
}

function Vehicles({ call }) {
  const [vs, load] = useLoad(call, '/api/admin/vehicles'), [crew] = useLoad(call, '/api/admin/crew'), [routes] = useLoad(call, '/api/routes');
  const [plate, setPlate] = useState(''), [type, setType] = useState('Jeepney'), [cap, setCap] = useState(String(PRESETS.Jeepney[1])), [msg, setMsg] = useState('');
  const pickType = x => { setType(x); setCap(String(PRESETS[x][1])); };
  const add = () => call('/api/admin/vehicles', 'POST', { plate, capacity: cap, vehicle_type: type }).then(() => { setMsg('Vehicle added.'); setPlate(''); load(); }).catch(e => setMsg(e.message));
  return (<><Text style={s.h}>Add a vehicle</Text><View style={s.card}><Field autoCapitalize="characters" placeholder="Plate number, e.g. NAB 1234" value={plate} onChangeText={setPlate} />
    <Text style={s.lbl}>Vehicle type</Text><Pills items={VT.map(x => [x, x])} value={type} onPick={pickType} />
    <Text style={s.lbl}>Passenger seats (not counting the driver): pick one or type your own</Text>
    <Pills items={PRESETS[type].map(x => [x, String(x)])} value={+cap} onPick={x => setCap(String(x))} /><Field keyboardType="numeric" placeholder="Seats (1-60)" value={cap} onChangeText={setCap} />
    <Text style={s.lbl}>Seat map students will see</Text><SeatMap type={type} capacity={Math.max(0, Math.min(60, +cap || 0))} look={() => [null, C.ink]} onTap={() => {}} />
    {!!msg && <Text style={s.mut}>{msg}</Text>}<Btn t="Add vehicle" onPress={add} /></View>
    <Text style={s.h}>Vehicles</Text>{(vs || []).map(v => <VehicleCard key={v.id} call={call} v={v} crew={crew || []} routes={routes || []} reload={load} />)}</>);
}
function VehicleCard({ call, v, crew, routes, reload }) {
  const [msg, setMsg] = useState(''), [edit, setEdit] = useState(false), [type, setType] = useState(v.vehicle_type), [cap, setCap] = useState(String(v.capacity)), [plate, setPlate] = useState(v.plate);
  const run = (path, method, body) => call(path, method, body).then(() => { setMsg(''); reload(); return true; }).catch(e => { setMsg(e.message); return false; });
  const pick = (role, k) => <Pills value={v[k]} onPick={id => run('/api/admin/vehicles/' + v.id, 'PUT', { driver_id: v.driver_id, conductor_id: v.conductor_id, [k]: id })}
    items={[[null, 'None'], ...crew.filter(c => c.role === role && c.active).map(c => [c.id, c.name])]} />;
  return (<View style={s.card}><View style={s.rowBetween}><Text style={s.b}>{v.plate} · {v.vehicle_type} · {v.capacity} seats</Text><Link t={edit ? 'Close' : 'Edit'} onPress={() => setEdit(!edit)} /></View>
    {edit && <View style={{ marginTop: 6 }}><Field autoCapitalize="characters" value={plate} onChangeText={setPlate} /><Pills items={VT.map(x => [x, x])} value={type} onPick={setType} />
      <Pills items={PRESETS[type].map(x => [x, String(x)])} value={+cap} onPick={x => setCap(String(x))} /><Field keyboardType="numeric" value={cap} onChangeText={setCap} />
      <SeatMap type={type} capacity={Math.max(0, Math.min(60, +cap || 0))} look={() => [null, C.ink]} onTap={() => {}} />
      <Btn t="Save changes" onPress={() => run(`/api/admin/vehicles/${v.id}/details`, 'PUT', { plate, capacity: cap, vehicle_type: type }).then(ok => ok && setEdit(false))} /></View>}
    <Text style={[s.lbl, { marginTop: 10 }]}>Driver</Text>{pick('driver', 'driver_id')}<Text style={s.lbl}>Conductor</Text>{pick('conductor', 'conductor_id')}
    <Text style={s.lbl}>Approved routes (tap to add or remove)</Text>
    <View style={s.pills}>{routes.map(r => { const on = v.routes.includes(r.id); return <TouchableOpacity key={r.id} style={[s.pill, on && s.pillOn]} onPress={() => run(`/api/admin/vehicles/${v.id}/routes/${r.id}`, 'PUT', { approved: !on })}><Text style={on ? s.pillTxtOn : s.pillTxt}>{r.origin} → {r.destination}</Text></TouchableOpacity>; })}</View>
    <View style={s.row}><ConfirmLink label="Remove vehicle" onConfirm={() => run('/api/admin/vehicles/' + v.id, 'DELETE')} /></View>{!!msg && <Text style={s.err}>{msg}</Text>}</View>);
}

function Accounts({ call }) { // discount applications, new crew (invitation), and deactivation. The admin never sees, sets or resets a password.
  const cfg = useContext(Cfg), [apps, loadApps] = useLoad(call, '/api/admin/discounts'), [users, load] = useLoad(call, '/api/admin/users'), [msg, setMsg] = useState('');
  const [nc, setNc] = useState({ name: '', email: '', role: 'driver' }), [cm, setCm] = useState('');
  const decide = (id, approved) => call('/api/admin/discounts/' + id, 'PUT', { approved }).then(() => { setMsg(''); loadApps(); load(); }).catch(e => setMsg(e.message));
  const addCrew = () => call('/api/admin/crew', 'POST', nc).then(() => { setCm('Invitation sent. The person receives a one-time code by email and sets their own password. (Demo: the email is printed in the server console.)'); setNc({ name: '', email: '', role: nc.role }); load(); }).catch(e => setCm(e.message));
  const setActive = (u, active) => call(`/api/admin/users/${u.id}/active`, 'PUT', { active }).then(load).catch(e => setMsg(e.message));
  return (<><Text style={s.h}>Student discount applications</Text>{!!msg && <Text style={s.err}>{msg}</Text>}{apps && !apps.length && <Text style={s.mut}>No applications yet.</Text>}
    {(apps || []).map(u => <View key={u.id} style={s.card}><Text style={s.b}>{u.name} · {u.email}</Text><Text style={s.mut}>{u.school} · ID {u.student_id_no} · {u.discount_status === 'approved' ? `Approved (${cfg.student_discount}% off)` : u.discount_status}</Text>
      <View style={s.row}>{u.discount_status !== 'approved' && <Link t="Approve" onPress={() => decide(u.id, true)} />}{u.discount_status !== 'rejected' && <Link danger t={u.discount_status === 'approved' ? 'Revoke' : 'Reject'} onPress={() => decide(u.id, false)} />}</View></View>)}
    <Text style={[s.h, { marginTop: 16 }]}>Add a driver or conductor</Text><View style={s.card}>
      <Field autoCapitalize="words" placeholder="Full name" value={nc.name} onChangeText={v => setNc({ ...nc, name: v })} /><Field placeholder="Email" value={nc.email} onChangeText={v => setNc({ ...nc, email: v })} />
      <Pills items={[['driver', 'Driver'], ['conductor', 'Conductor']]} value={nc.role} onPick={r => setNc({ ...nc, role: r })} />
      <Text style={s.mut}>No password is entered here. Only accounts created by the admin can be drivers or conductors.</Text>{!!cm && <Text style={s.mut}>{cm}</Text>}<Btn t="Send invitation" off={!nc.name || !nc.email} onPress={addCrew} /></View>
    <Text style={[s.h, { marginTop: 16 }]}>All accounts</Text>
    {(users || []).map(u => <View key={u.id} style={s.card}><Text style={s.b}>{u.name} · {u.role}{u.active ? '' : ' · deactivated'}</Text><Text style={s.mut}>{u.email}</Text>
      {['driver', 'conductor'].includes(u.role) && <View style={s.row}>{u.active ? <ConfirmLink label="Deactivate" onConfirm={() => setActive(u, false)} /> : <Link t="Reactivate" onPress={() => setActive(u, true)} />}</View>}</View>)}
    <Text style={s.mut}>Passwords: people reset their own from the login screen ("Forgot password?"). Deactivated crew cannot log in, but their trip history is kept.</Text></>);
}

// ================= LOGIN =================
function Auth({ onLogin }) { // login, register, forgot password (code by email) and "I have a code" (new drivers/conductors)
  const [mode, setMode] = useState('login'), [f, setF] = useState({ name: '', email: '', pass: '', code: '' }), [err, setErr] = useState(''), [info, setInfo] = useState(''), [server, setServer] = useState(API), [showConn, setShowConn] = useState(false);
  const post = (path, body) => fetch(API + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(async r => { const d = await r.json(); if (!r.ok) throw new Error(d.error); return d; });
  const go = m => { setMode(m); setErr(''); setInfo(''); };
  const submit = () => {
    const done = p => p.catch(e => setErr(/fetch|Network request|Connect/i.test(e.message) ? 'Cannot reach the server at ' + API + '. Check the server address below.' : e.message));
    if (mode === 'forgot') return done(post('/api/forgot', { email: f.email }).then(() => { setMode('reset'); setErr(''); setInfo('If that email is registered, a code was sent. (Demo: the email is printed in the server console.)'); }));
    if (mode === 'reset') return done(post('/api/reset', { email: f.email, code: f.code, pass: f.pass }).then(() => { setMode('login'); setErr(''); setInfo('Password saved. You can log in now.'); setF({ ...f, pass: '', code: '' }); }));
    return done(post(mode === 'register' ? '/api/register' : '/api/login', f).then(onLogin));
  };
  const label = { login: 'Log in', register: 'Register', forgot: 'Send me a code', reset: 'Save new password' }[mode];
  return (<SafeAreaView style={s.page}><View style={[s.frame, { padding: 24, justifyContent: 'center' }]}>
    <Text style={s.title}>Student PUV Reservation</Text>
    <Text style={s.mut}>{mode === 'register' ? 'Create your student account' : mode === 'forgot' ? 'Enter your email and we will send a one-time code.' : mode === 'reset' ? 'Enter the code from your email and choose a new password. New drivers and conductors use this to set their first password.' : 'Demo accounts (password 1234): student@, newstudent@, driver@, conductor@, admin@mdc.edu.ph'}</Text>
    {mode === 'register' && <Field autoCapitalize="words" placeholder="Full name" value={f.name} onChangeText={v => setF({ ...f, name: v })} />}
    <Field placeholder="Email" value={f.email} onChangeText={v => setF({ ...f, email: v })} />
    {mode === 'reset' && <Field autoCapitalize="characters" placeholder="Code (XXXX-XXXX-XXXX)" value={f.code} onChangeText={v => setF({ ...f, code: v })} />}
    {mode !== 'forgot' && <Field placeholder={mode === 'reset' ? 'New password' : 'Password'} secureTextEntry value={f.pass} onChangeText={v => setF({ ...f, pass: v })} />}
    {!!info && <Text style={s.ok}>{info}</Text>}{!!err && <Text style={s.err}>{err}</Text>}<Btn t={label} onPress={submit} />
    <View style={[s.row, { marginTop: 14 }]}>{mode === 'login' ? <><Link t="New student? Register" onPress={() => go('register')} /><Link t="Forgot password?" onPress={() => go('forgot')} /><Link t="I have a code" onPress={() => go('reset')} /></> : <Link t="Back to log in" onPress={() => go('login')} />}
      <Link t="Server address" onPress={() => setShowConn(!showConn)} /></View>
    {showConn && <Field value={server} onChangeText={v => { setServer(v); API = v.trim().replace(/\/+$/, '') || API; }} />}
  </View></SafeAreaView>);
}

// ================= STYLES: one quiet theme for every role =================
const C = { bg: '#F5F6F8', card: '#FFFFFF', ink: '#1F2937', mute: '#6B7280', line: '#E5E7EB', accent: '#0F766E', bad: '#B91C1C' };
const s = StyleSheet.create({
  page: { flex: 1, backgroundColor: C.bg, alignItems: 'center' }, frame: { flex: 1, width: '100%', maxWidth: 720, backgroundColor: C.bg },
  top: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', padding: 16, paddingBottom: 6 }, title: { fontSize: 22, fontWeight: '800', color: C.ink },
  tabs: { flexDirection: 'row', gap: 8, paddingHorizontal: 16, paddingVertical: 8 }, tab: { paddingHorizontal: 14, paddingVertical: 8, borderRadius: 18, backgroundColor: C.card, borderWidth: 1, borderColor: C.line }, tabOn: { backgroundColor: C.accent, borderColor: C.accent },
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