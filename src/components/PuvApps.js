// Student PUV Reservation System: Prototype v0.2 (talks to the Express/MySQL/Socket.IO backend in /server)
import { CameraView, useCameraPermissions } from 'expo-camera';
import Constants from 'expo-constants';
import * as Location from 'expo-location';
import React, { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { Image, Modal, Platform, SafeAreaView, ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, Vibration, View, useWindowDimensions } from 'react-native';
import { io } from 'socket.io-client';

const host = Platform.OS === 'web' ? 'localhost' : ((Constants.expoConfig && Constants.expoConfig.hostUri) || '').split(':')[0] || '10.0.2.2';
let API = 'http://' + host + ':4000'; // port 4000 must stay here
let socket = null, tokenNow = null; const NOOP = { on() {}, off() {}, emit() {} };
const S = () => socket || (tokenNow ? (socket = io(API, { auth: { token: tokenNow } })) : NOOP); // module variables reset on Fast Refresh, React state does not: re-create when missing
const peso = n => `₱${Number(n).toFixed(2)}`, hm = t => String(t).slice(0, 5);
const DEFAULT_CFG = { student_discount: 20, senior_discount: 20, min_fare: 10, base_km: 4, per_km: 2, rounding: 'ceil' }; // placeholder until the server's Settings arrive after login
const Cfg = React.createContext(DEFAULT_CFG); // every screen that shows or calculates a fare reads this: no discount, minimum fare or rounding rule is hard-coded anywhere else
const roundFare = (x, mode) => { const v = +x.toFixed(6); return mode === 'none' ? Math.round(v * 100) / 100 : mode === 'nearest' ? Math.round(v) : Math.ceil(v); };
const regularFare = (km, cfg) => cfg.min_fare + Math.max(0, Math.floor(+km.toFixed(6) - cfg.base_km)) * cfg.per_km; // the minimum fare covers the first base_km; every further FULL km passed adds per_km
const fareCalc = (km, rate, cfg) => roundFare(regularFare(km, cfg) * (1 - rate), cfg.rounding); // same rule as fareOf in server.js; used for previews, the server re-checks every fare

const useApi = token => useCallback((path, method = 'GET', body) => fetch(API + path, {
  method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, body: body && JSON.stringify(body),
}).then(async r => { const d = await r.json(); if (!r.ok) throw new Error(d.error || 'Error'); return d; }), [token]);

function useLoad(call, path) {
  const [data, setData] = useState(null), [err, setErr] = useState('');
  const load = useCallback(() => call(path).then(setData).catch(e => setErr(e.message)), [call, path]);
  useEffect(() => { load(); }, [load]);
  return [data, load, err];
}

export default function App() {
  const [auth, setAuth] = useState(null);
  const call = useApi(auth && auth.token);
  tokenNow = auth ? auth.token : null;
  const [cfg, setCfg] = useState(DEFAULT_CFG);
  useEffect(() => { if (!auth) return; call('/api/settings').then(setCfg).catch(() => {}); S().on('settings', setCfg); return () => S().off('settings', setCfg); }, [call]); // the admin changes a rule: every open screen follows
  const login = a => { tokenNow = a.token; setAuth(a); };
  const logout = () => { if (socket) socket.disconnect(); socket = null; tokenNow = null; setAuth(null); };
  if (!auth) return <Auth onLogin={login} />;
  const p = { call, user: auth.user, onLogout: logout };
  return <Cfg.Provider value={cfg}>{['driver', 'conductor'].includes(auth.user.role) ? <Shell user={auth.user} onLogout={logout} scroll={false}><Crew call={call} /></Shell>
    : auth.user.role === 'admin' ? <Admin {...p} /> : <Student {...p} />}</Cfg.Provider>;
}

// Responsive shell: sidebar on desktop (>= 900px wide), bottom navigation on phones. admin = blue dashboard theme, otherwise cream theme.
function Shell({ user, onLogout, nav, tab, setTab, admin, scroll = true, children }) {
  const desk = useWindowDimensions().width >= 900, T = admin ? a : s, first = (user.name || 'User').split(' ')[0];
  const items = nav ? [...nav, ['out', '⎋', 'Logout']] : [];
  const [askOut, setAskOut] = useState(false), crewUser = ['driver', 'conductor'].includes(user.role); // logging out always asks first
  const go = k => (k === 'out' ? setAskOut(true) : setTab(k));
  return (<SafeAreaView style={T.page}><View style={[T.frame, desk && { flexDirection: 'row' }]}>
    {nav && desk && <View style={T.side}>
      <Text style={T.logo}>{admin ? 'PUV' : 'Student PUV'}</Text>
      {items.map(([k, ic, lb]) => <TouchableOpacity key={k} style={[T.navItem, tab === k && T.navOn]} onPress={() => go(k)}>
        <Text style={{ fontSize: 20 }}>{ic}</Text>{!admin && <Text style={tab === k ? T.navTxtOn : T.navTxt}>{lb}</Text>}</TouchableOpacity>)}</View>}
    <View style={{ flex: 1 }}>
      <View style={T.top}><View><Text style={T.hi}>{admin ? 'Admin dashboard' : `Hi ${first},`}</Text><Text style={T.hiSub}>{admin ? `Signed in as ${user.name}` : 'Welcome back'}</Text></View>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
          {!nav && <TouchableOpacity onPress={() => setAskOut(true)}><Text style={T.link}>Logout</Text></TouchableOpacity>}
          <View style={T.avatar}><Text style={T.avTxt}>{first[0]}</Text></View></View></View>
      {scroll ? <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: desk ? 28 : 16, paddingBottom: 24 }}>
          <View style={{ width: '100%', maxWidth: 1100, alignSelf: 'center' }}>{children}</View></ScrollView>
        : <View style={{ flex: 1 }}>{children}</View>}
      {nav && !desk && <View style={T.bottom}>{items.map(([k, ic, lb]) =>
        <TouchableOpacity key={k} style={T.bn} onPress={() => go(k)}><Text style={T.bnIc}>{ic}</Text><Text style={[T.bnTxt, tab === k && T.bnOn]}>{lb}</Text></TouchableOpacity>)}</View>}
    </View></View>
    <Modal transparent animationType="fade" visible={askOut} onRequestClose={() => setAskOut(false)}>
      <View style={{ flex: 1, backgroundColor: 'rgba(15,23,42,0.45)', alignItems: 'center', justifyContent: 'center', padding: 24 }}>
        <View style={{ backgroundColor: '#fff', borderRadius: 20, padding: 22, width: '100%', maxWidth: 360 }}>
          <Text style={{ fontSize: 18, fontWeight: '800', color: '#0F172A' }}>Log out?</Text>
          <Text style={{ color: '#64748B', marginTop: 6 }}>{crewUser ? 'If a trip is in progress, sharing the vehicle location stops when you log out. ' : ''}You will need to sign in again to use the app.</Text>
          <View style={{ flexDirection: 'row', gap: 10, marginTop: 18 }}>
            <TouchableOpacity style={{ flex: 1, borderWidth: 1, borderColor: '#CBD5E1', borderRadius: 14, paddingVertical: 12, alignItems: 'center' }} onPress={() => setAskOut(false)}><Text style={{ color: '#0F172A', fontWeight: '700' }}>Stay signed in</Text></TouchableOpacity>
            <TouchableOpacity style={{ flex: 1, backgroundColor: '#DC2626', borderRadius: 14, paddingVertical: 12, alignItems: 'center' }} onPress={() => { setAskOut(false); onLogout(); }}><Text style={{ color: '#fff', fontWeight: '700' }}>Log out</Text></TouchableOpacity></View>
        </View></View></Modal>
  </SafeAreaView>);
}

function Student({ call, user, onLogout }) {
  const [screen, setScreen] = useState('search'), [route, setRoute] = useState(null), [trip, setTrip] = useState(null), [rsv, setRsv] = useState(null), [pickup, setPickup] = useState(null);
  const open = (k, r) => { setRsv(r); setScreen(k); };
  const tab = ['search', 'trips', 'seats'].includes(screen) ? 'search' : 'history';
  return (<Shell user={user} onLogout={onLogout} tab={tab} setTab={setScreen} nav={[['search', '🏠', 'Routes'], ['history', '🎫', 'My Trips']]}>
    {screen === 'search' && <Explore call={call} pick={(r, t, pu) => { setRoute(r); setTrip(t); setPickup(pu || null); setScreen('seats'); }} />}
    {screen === 'seats' && <Seats call={call} route={route} trip={trip} pickup={pickup} done={() => setScreen('history')} />}
    {screen === 'history' && <History call={call} open={open} />}
    {screen === 'track' && <Track rsv={rsv} />}
    {screen === 'pay' && <Pay call={call} rsv={rsv} done={() => open('ticket', rsv)} />}
    {screen === 'ticket' && <Ticket call={call} rsv={rsv} />}
  </Shell>);
}

const ping = () => { if (Platform.OS === 'web') { try { const ac = new (window.AudioContext || window.webkitAudioContext)(), o = ac.createOscillator(); o.frequency.value = 880; o.connect(ac.destination); o.start(); o.stop(ac.currentTime + 0.3); } catch (e) {} } else Vibration.vibrate([0, 400, 200, 400]); };
// ---- distances measured ALONG the road path (not in a straight line)
const hav = (a, b, c, d) => { const r = x => x * Math.PI / 180, q = Math.sin(r(c - a) / 2) ** 2 + Math.cos(r(a)) * Math.cos(r(c)) * Math.sin(r(d - b) / 2) ** 2; return 12742 * Math.asin(Math.sqrt(q)); };
const roadOf = r => r.path && r.path.length > 1 ? r.path : Array.from({ length: 101 }, (_, i) => [r.origin_lat + (r.dest_lat - r.origin_lat) * i / 100, r.origin_lng + (r.dest_lng - r.origin_lng) * i / 100]); // straight line until the road is cached
const along = (path, lat, lng) => { // nearest point on the road: km from the start, km off the road, total km
  let bd = 1e9, t = 0, at = 0, total = 0;
  path.forEach((p, i) => { if (i) t += hav(path[i - 1][0], path[i - 1][1], p[0], p[1]); const d = hav(lat, lng, p[0], p[1]); if (d < bd) { bd = d; at = t; } total = t; });
  return { km: at, off: bd, total };
};

function Explore({ call, pick }) { // route map + live vehicles + departure times + seats left + MY location (private) + "bus is near" alerts
  const cfg = useContext(Cfg), [routes, , err] = useLoad(call, '/api/routes'), [selId, setSelId] = useState(null), [slotId, setSlotId] = useState(null), [buses, setBuses] = useState({});
  const [loc, setLoc] = useState('off'), [me, setMe] = useState(null), [alertKm, setAlertKm] = useState(2), [banner, setBanner] = useState(null), fired = useRef({});
  const desk = useWindowDimensions().width >= 900, r = routes && (routes.find(x => x.id === selId) || routes[0]);
  const [trips, loadTrips] = useLoad(call, `/api/routes/${r ? r.id : 0}/trips`);
  useEffect(() => { S().on('trips', loadTrips); return () => S().off('trips', loadTrips); }, [loadTrips]); // a crew just started or ended a trip
  useEffect(() => { // follow every ongoing trip of this route: the server pushes each driver's GPS + ETA
    setBuses({});
    const ongoing = (trips || []).filter(t => t.status === 'Ongoing'), on = d => ongoing.some(t => t.id === d.tripId) && setBuses(b => ({ ...b, [d.tripId]: d }));
    S().on('location', on); ongoing.forEach(t => S().emit('join', t.id));
    return () => S().off('location', on);
  }, [trips]);
  useEffect(() => { // my own location: stays on THIS device only and is never sent to the server
    if (loc !== 'on') { setMe(null); return; }
    let sub, dead = false;
    Location.requestForegroundPermissionsAsync().then(p => {
      if (dead) return; if (!p.granted) { setLoc('denied'); return; }
      return Location.watchPositionAsync({ accuracy: Location.Accuracy.Balanced, distanceInterval: 15, timeInterval: 3000 }, pos => setMe({ lat: pos.coords.latitude, lng: pos.coords.longitude }))
        .then(sb => { if (dead) sb.remove(); else sub = sb; });
    }).catch(() => setLoc('denied'));
    return () => { dead = true; if (sub) sub.remove(); };
  }, [loc]);
  const notify = (title, body) => { // banner + vibration/sound (+ browser notification on the web). Works while the app is open.
    setBanner(`${title}: ${body}`);
    if (Platform.OS === 'web') {
      try { if (window.Notification && Notification.permission === 'granted') new Notification(title, { body }); } catch (e) {}
      try { const ac = new (window.AudioContext || window.webkitAudioContext)(), o = ac.createOscillator(); o.frequency.value = 880; o.connect(ac.destination); o.start(); o.stop(ac.currentTime + 0.3); } catch (e) {}
    } else Vibration.vibrate([0, 400, 200, 400]);
  };
  const road = r ? roadOf(r) : null, busList = Object.values(buses);
  const mine = me && road ? along(road, me.lat, me.lng) : null, onRoute = !!mine && mine.off <= 0.3; // alerts only when I am within about 300 m of the route
  const coming = mine ? busList.map(b => ({ b, gap: mine.km - along(road, b.lat, b.lng).km })).filter(g => g.gap >= -0.05).sort((x, y) => x.gap - y.gap) : [], ahead = coming[0]; // buses that have NOT passed me yet
  useEffect(() => { fired.current = {}; }, [alertKm, r && r.id]);
  useEffect(() => { // one alert at the chosen distance and one at 500 m, per bus; re-armed if the bus gets more than 1 km farther
    if (!onRoute || !ahead) return;
    const id = ahead.b.tripId, f = fired.current[id] || (fired.current[id] = { far: false, close: false });
    if (ahead.gap > alertKm + 1) { f.far = false; f.close = false; return; }
    if (ahead.gap <= 0.5 && !f.close) { f.close = true; f.far = true; notify('Your PUV is arriving', `About ${Math.round(ahead.gap * 1000)} m away. Get ready to flag it down.`); }
    else if (ahead.gap <= alertKm && !f.far) { f.far = true; notify('A PUV is near', `About ${ahead.gap.toFixed(1)} km away (${r.origin} → ${r.destination}).`); }
  }, [ahead ? ahead.gap : null, onRoute, alertKm]);
  if (!r) return <Text style={s.mut}>{err || 'Loading…'}</Text>;
  const list = trips || [], t = list.find(x => x.id === slotId) || list.find(x => x.status !== 'Ended'), left = t ? t.capacity - t.taken : 0;
  const busT = t && buses[t.id], remaining = mine ? Math.max(0, mine.total - mine.km) : 0;
  const puFare = mine ? fareCalc(remaining, r.discount || 0, cfg) : 0; // same distance-based fare rule the server re-checks
  const puState = !onRoute || !t || !left ? null : t.status === 'Scheduled' ? 'ok' : t.status !== 'Ongoing' ? null : !busT ? 'nogps' : along(road, busT.lat, busT.lng).km <= mine.km - 0.3 ? 'ok' : 'passed';
  const status = loc === 'off' ? 'Turn on your location to get bus alerts.' : loc === 'denied' ? 'Location permission was denied. Allow it in your phone or browser settings, then try again.' : !me ? 'Finding you…'
    : !onRoute ? `You are about ${mine.off.toFixed(1)} km from this route, so alerts are paused.` : !busList.length ? 'No bus is running on this route right now.'
    : ahead ? `Nearest bus is ${ahead.gap.toFixed(1)} km away (about ${Math.max(1, Math.round(ahead.gap / 25 * 60))} min). Alert at ${alertKm} km.` : 'The bus has already passed you.';
  return (<><Text style={s.h}>PICK A ROUTE, WATCH THE VEHICLES MOVE</Text><DiscountCard call={call} />
    {banner && <View style={s.alert}><Text style={s.alertTxt}>{banner}</Text><TouchableOpacity onPress={() => setBanner(null)}><Text style={s.alertX}>Dismiss</Text></TouchableOpacity></View>}
    <View style={desk ? { flexDirection: 'row', gap: 18, alignItems: 'flex-start' } : null}>
      <View style={desk ? { flex: 1 } : { marginBottom: 14 }}><RouteMap route={r} buses={busList} me={me} height={desk ? 460 : 240} /></View>
      <View style={desk ? { width: 330 } : null}>
        <View style={s.card}><View style={s.pill}><Text style={s.pillTxt}>{r.vehicle_type}</Text></View>
          <Text style={s.fare}>{r.origin} → {r.destination}</Text><Text style={s.mut}>{r.discount ? `${r.km} km · Your fare ${peso(r.my_fare)} (${cfg.student_discount}% student discount) · regular ${peso(r.fare)}` : `${r.km} km · Regular fare ${peso(r.fare)} · student fare ${peso(r.student_fare)} after verification`}</Text>
          <View style={s.slots}>{list.map(x => <TouchableOpacity key={x.id} disabled={x.status === 'Ended'} style={[s.slot, t && t.id === x.id && s.slotOn, x.status === 'Ended' && { opacity: 0.4 }]} onPress={() => setSlotId(x.id)}>
            <Text style={t && t.id === x.id ? s.tabTxtOn : s.tabTxt}>{hm(x.depart_time)}</Text></TouchableOpacity>)}</View>
          {t && <Text style={left ? s.ok : s.err}>{t.status === 'Ongoing' ? 'On the way · ' : ''}{left ? `${left} of ${t.capacity} seats left` : 'FULL'}</Text>}
          {busList.map(b => <Text key={b.tripId} style={s.b}>Vehicle ETA ~{b.etaMin} min · {b.distKm} km to its destination</Text>)}
          <TouchableOpacity disabled={!t || !left} style={[s.btn, (!t || !left) && { opacity: 0.4 }]} onPress={() => pick(r, t)}><Text style={s.btnTxt}>Choose seat</Text></TouchableOpacity></View>
        <View style={s.card}><Text style={s.b}>📍 My location (private)</Text><Text style={s.mut}>Shown only on your own map. It stays on your phone and is never sent to the server.</Text>
          <TouchableOpacity style={s.btn} onPress={() => { if (loc !== 'on' && Platform.OS === 'web' && window.Notification && Notification.permission === 'default') Notification.requestPermission(); setLoc(loc === 'on' ? 'off' : 'on'); }}>
            <Text style={s.btnTxt}>{loc === 'on' ? 'Hide my location' : 'Show my location'}</Text></TouchableOpacity>
          <Text style={[s.mut, { marginTop: 12 }]}>Alert me when a bus is within</Text>
          <View style={[s.tabs, { paddingHorizontal: 0 }]}>{[1, 2, 3].map(k => <TouchableOpacity key={k} style={[s.tab, alertKm === k && s.tabOn]} onPress={() => setAlertKm(k)}><Text style={alertKm === k ? s.tabTxtOn : s.tabTxt}>{k} km</Text></TouchableOpacity>)}</View>
          <Text style={loc === 'denied' ? s.err : s.mut}>{status}</Text>
          {puState === 'ok' && <TouchableOpacity style={s.btn} onPress={() => pick(r, t, { lat: me.lat, lng: me.lng, km: mine.km, fare: puFare })}><Text style={s.btnTxt}>Reserve a pickup here · {peso(puFare)}</Text></TouchableOpacity>}
          {puState === 'passed' && <Text style={s.err}>The selected bus has already passed you. Pick a later trip.</Text>}
          {puState === 'nogps' && <Text style={s.mut}>The selected bus is not sharing its location yet, so a pickup cannot be reserved.</Text>}</View>
        {routes.filter(x => x.id !== r.id).map(x => <TouchableOpacity key={x.id} style={s.card} onPress={() => { setSelId(x.id); setSlotId(null); }}>
          <Text style={s.b}>{x.origin} → {x.destination}</Text><Text style={s.mut}>{x.vehicle_type} · your fare {peso(x.my_fare)}</Text></TouchableOpacity>)}
      </View></View></>);
}

function DiscountCard({ call }) { // the student discount is NOT automatic: apply with school + student ID number, then the admin approves
  const cfg = useContext(Cfg), [me, load] = useLoad(call, '/api/me'), [open, setOpen] = useState(false), [f, setF] = useState({ school: '', studentId: '' }), [msg, setMsg] = useState('');
  if (!me || me.discount_status === 'approved') return null;
  const apply = () => call('/api/discount/apply', 'POST', f).then(() => { setMsg(''); setOpen(false); load(); }).catch(e => setMsg(e.message));
  return (<View style={s.card}><Text style={s.b}>🎓 Student discount ({cfg.student_discount}% off)</Text>
    {me.discount_status === 'pending'
      ? <><Text style={s.mut}>Waiting for admin approval ({me.school}, ID {me.student_id_no}). Until then you pay the regular fare.</Text>
        <TouchableOpacity onPress={load}><Text style={s.link}>Check status</Text></TouchableOpacity></>
      : <><Text style={s.mut}>{me.discount_status === 'rejected' ? 'Your last application was not approved. Check your details and apply again. ' : ''}You pay the regular fare until the admin verifies that you are a student.</Text>
        {open ? <>
          <TextInput style={s.in} placeholder="School" value={f.school} onChangeText={v => setF({ ...f, school: v })} />
          <TextInput style={s.in} placeholder="Student ID number" autoCapitalize="none" value={f.studentId} onChangeText={v => setF({ ...f, studentId: v })} />
          {!!msg && <Text style={s.err}>{msg}</Text>}
          <TouchableOpacity style={s.btn} onPress={apply}><Text style={s.btnTxt}>Submit application</Text></TouchableOpacity></>
          : <TouchableOpacity style={s.btn} onPress={() => setOpen(true)}><Text style={s.btnTxt}>Apply for the student discount</Text></TouchableOpacity>}</>}
  </View>);
}

function Countdown({ secs, onEnd }) { // time left to pay. The server decides when the hold really ends; this is only the display.
  const [left, setLeft] = useState(secs);
  useEffect(() => { setLeft(secs); const id = setInterval(() => setLeft(x => x - 1), 1000); return () => clearInterval(id); }, [secs]);
  const over = left <= 0, t = Math.max(0, left);
  useEffect(() => { if (!over || !onEnd) return; const id = setTimeout(onEnd, 1500); return () => clearTimeout(id); }, [over]); // small delay so the server has already released the seat
  return <Text style={t <= 60 ? s.err : s.ok}>{over ? 'Time is up. Releasing the seat…' : `Pay within ${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')} or the seat is released`}</Text>;
}

function RouteMap({ route, buses, me, height }) { // web: Leaflet + OpenStreetMap (Chapter 2). phone: simple route line, same data.
  const el = useRef(null), st = useRef({}), [bad, setBad] = useState(false), [ready, setReady] = useState(0);
  useEffect(() => {
    if (Platform.OS !== 'web' || !route || route.origin_lat == null) return;
    let dead = false;
    import('leaflet').then(mod => {
      const L = mod.default || mod; if (dead || !el.current) return;
      if (!document.getElementById('leaflet-css')) { const l = document.createElement('link'); l.id = 'leaflet-css'; l.rel = 'stylesheet'; l.href = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css'; document.head.appendChild(l); }
      const o = [route.origin_lat, route.origin_lng], d = [route.dest_lat, route.dest_lng], road = route.path && route.path.length > 1;
      const map = L.map(el.current), ro = window.ResizeObserver ? new window.ResizeObserver(() => fit()) : null;
      const base = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 18, attribution: '© OpenStreetMap contributors · Routing: OSRM' }).addTo(map);
      base.once('tileerror', () => setBad(true));
      const line = L.polyline(road ? route.path : [o, d], road ? { color: '#3E362E', weight: 5 } : { color: '#3E362E', weight: 5, dashArray: '2 10' }).addTo(map); // follows the road when the server has it
      function fit() { if (dead) return; try { map.invalidateSize(); map.fitBounds(line.getBounds(), { padding: [50, 50] }); } catch (e) {} } // a map made while its box is still size 0 shows only grey
      fit(); setTimeout(fit, 300); setTimeout(fit, 1000); if (ro) ro.observe(el.current);
      [[o, route.origin], [d, route.destination]].forEach(([p, name]) => L.circleMarker(p, { radius: 9, color: '#3E362E', fillColor: '#3E362E', fillOpacity: 1 }).bindTooltip(name, { permanent: true, direction: 'bottom' }).addTo(map));
      st.current = { L, map, ro }; setReady(x => x + 1); // tell the marker effects below that the map now exists
    });
    return () => { dead = true; if (st.current.ro) st.current.ro.disconnect(); if (st.current.map) st.current.map.remove(); st.current = {}; };
  }, [route && route.id]);
  useEffect(() => { // gold dots: every running vehicle of this route
    const { L, map } = st.current; if (!map) return;
    try {
      const seen = {}, vehs = st.current.vehs || (st.current.vehs = {});
      (buses || []).forEach(b => { seen[b.tripId] = 1;
        if (vehs[b.tripId]) { vehs[b.tripId].setLatLng([b.lat, b.lng]); vehs[b.tripId].setTooltipContent(`ETA ${b.etaMin} min`); }
        else vehs[b.tripId] = L.circleMarker([b.lat, b.lng], { radius: 11, color: '#3E362E', weight: 3, fillColor: '#E6A92B', fillOpacity: 1 }).bindTooltip(`ETA ${b.etaMin} min`, { permanent: true, direction: 'top' }).addTo(map); });
      Object.keys(vehs).forEach(k => { if (!seen[k]) { vehs[k].remove(); delete vehs[k]; } });
    } catch (e) {}
  }, [buses, ready]);
  useEffect(() => { // blue dot: me (only drawn on my own screen)
    const { L, map } = st.current; if (!map) return;
    try { if (st.current.me) { st.current.me.remove(); st.current.me = null; }
      if (me) st.current.me = L.circleMarker([me.lat, me.lng], { radius: 9, color: '#fff', weight: 3, fillColor: '#2563EB', fillOpacity: 1 }).bindTooltip('You', { permanent: true, direction: 'top' }).addTo(map); } catch (e) {}
  }, [me, ready]);
  if (Platform.OS === 'web') return (<>{React.createElement('div', { ref: el, style: { height, width: '100%', borderRadius: 20, overflow: 'hidden', background: '#EDE6CC' } })}{bad && <Text style={s.err}>Map tiles could not load. Check your internet connection.</Text>}</>);
  const mk = me ? along(roadOf(route), me.lat, me.lng) : null, b0 = (buses || [])[0];
  return (<View style={[s.mapBox, { height }]}><Text style={s.b}>{route.origin}</Text>
    <View style={s.line}>{(buses || []).map(b => <View key={b.tripId} style={[s.dot, { left: `${b.progress * 94}%` }]} />)}{mk && mk.total > 0 && <View style={[s.dot, { left: `${Math.min(1, mk.km / mk.total) * 94}%`, backgroundColor: '#2563EB', top: 10 }]} />}</View>
    <Text style={[s.b, { textAlign: 'right' }]}>{route.destination}</Text>{b0 && <Text style={s.fare}>ETA {b0.etaMin} min</Text>}{me && <Text style={s.mut}>Blue dot = you, gold dot = bus</Text>}</View>);
}

function Seats({ call, route, trip, pickup, done }) { // seat vacancy updates live when anyone else reserves or cancels
  const cfg = useContext(Cfg), [d, load] = useLoad(call, `/api/trips/${trip.id}/seats`), [seat, setSeat] = useState(null), [msg, setMsg] = useState('');
  useEffect(() => { S().emit('join', trip.id); S().on('seats', load); return () => S().off('seats', load); }, [trip.id, load]);
  if (!d) return <Text style={s.mut}>Loading…</Text>;
  const reserve = () => call('/api/reservations', 'POST', { tripId: trip.id, seat, pickup: pickup ? { lat: pickup.lat, lng: pickup.lng } : undefined }).then(done).catch(e => { setMsg(e.message); setSeat(null); load(); });
  return (<><Text style={s.h}>Pick a seat · {hm(trip.depart_time)}</Text>
    {pickup && <View style={s.card}><Text style={s.b}>📍 Pickup reservation</Text><Text style={s.mut}>You will board along the road, {pickup.km.toFixed(1)} km from {route.origin}. Your fare covers only the distance from there to {route.destination}. The crew is alerted when the bus is 2 km before you. If the bus passes you by 1 km and you did not board, the seat is released.</Text></View>}
    <Text style={s.mut}>Fare shown before you reserve: <Text style={s.b}>{peso(pickup ? pickup.fare : route.my_fare)}</Text> ({route.discount ? `${cfg.student_discount}% student discount applied` : 'regular fare: student discount not verified yet'}). Pay within 10 minutes or the seat is released.</Text>
    {!!msg && <Text style={s.err}>{msg}</Text>}
    <View style={s.grid}><View style={[s.seat, s.driver]}><Text style={s.mut}>Driver</Text></View>
      {Array.from({ length: d.capacity }, (_, i) => i + 1).map(n => { const taken = d.taken.includes(n); return (
        <TouchableOpacity key={n} disabled={taken} onPress={() => setSeat(n)} style={[s.seat, taken && s.taken, seat === n && s.pick]}>
          <Text style={{ color: taken ? '#999' : seat === n ? '#fff' : '#111' }}>{n}</Text></TouchableOpacity>); })}</View>
    <TouchableOpacity disabled={!seat} style={[s.btn, !seat && { opacity: 0.4 }]} onPress={reserve}>
      <Text style={s.btnTxt}>{seat ? `Reserve seat ${seat} · ${peso(pickup ? pickup.fare : route.my_fare)}` : 'Select a seat'}</Text></TouchableOpacity></>);
}

function History({ call, open }) {
  const [d, load] = useLoad(call, '/api/reservations');
  const label = { Reserved: 'Awaiting payment', Paid: 'Paid', Boarded: 'Boarded', Alighted: 'Completed', NoShow: 'Missed pickup · seat released (refund due if paid)', Cancelled: 'Cancelled' };
  return (<><Text style={s.h}>My reservations</Text>{d && !d.length && <Text style={s.mut}>No reservations yet.</Text>}
    {(d || []).map(r => <View key={r.id} style={s.card}>
      <Text style={s.b}>RSV{1000 + r.id} · {r.origin} → {r.destination}</Text>
      <Text style={s.mut}>Departs {r.trip_day} {hm(r.depart_time)} · Seat {r.seat_no} · {peso(r.fare)} · {r.status === 'Cancelled' && r.cancel_reason === 'expired' ? 'Expired · not paid within 10 minutes, seat released' : label[r.status]}{r.pickup_km != null ? ` · Pickup at km ${r.pickup_km.toFixed(1)}` : ''}</Text>
      {r.status === 'Reserved' && r.seconds_left != null && <Countdown secs={r.seconds_left} onEnd={load} />}
      {['Reserved', 'Paid'].includes(r.status) && <View style={s.row}>
        {r.status === 'Reserved'
          ? <TouchableOpacity onPress={() => open('pay', r)}><Text style={s.link}>Pay now</Text></TouchableOpacity>
          : <TouchableOpacity onPress={() => open('ticket', r)}><Text style={s.link}>View e-ticket</Text></TouchableOpacity>}
        <TouchableOpacity onPress={() => open('track', r)}><Text style={s.link}>Track vehicle</Text></TouchableOpacity>
        {r.status === 'Reserved' && <TouchableOpacity onPress={() => call('/api/reservations/' + r.id, 'DELETE').then(load)}><Text style={s.err}>Cancel</Text></TouchableOpacity>}
      </View>}
    </View>)}<ChangePassword call={call} /></>);
}

function Pay({ call, rsv, done }) { // Process 4.0 against the SANDBOX gateway (simulated test mode, no real money)
  const [method, setMethod] = useState('GCash'), [pay, setPay] = useState(null), [msg, setMsg] = useState(''), [paid, setPaid] = useState(false);
  const checkout = () => call('/api/payments/checkout', 'POST', { reservationId: rsv.id, method }).then(p => { setMsg(''); setPay(p); }).catch(e => setMsg(e.message));
  const result = (ref, r) => call('/api/payments/sandbox/' + ref, 'POST', { result: r })
    .then(() => { if (r === 'success') setPaid(true); else { setPay(null); setMsg('Payment declined. You can try again.'); } }).catch(e => { setPay(null); setMsg(e.message); });
  if (paid) return (<><Text style={s.ok}>Payment approved. Here is your e-ticket:</Text><Ticket call={call} rsv={rsv} /></>);
  return (<><Text style={s.h}>Pay fare · {peso(rsv.fare)}</Text>
    <Text style={s.mut}>{rsv.origin} → {rsv.destination} · Seat {rsv.seat_no}</Text>
    {!!msg && <Text style={s.err}>{msg}</Text>}
    {!pay ? <>
      <View style={[s.tabs, { paddingHorizontal: 0 }]}>{['GCash', 'QR Ph'].map(m => <TouchableOpacity key={m} style={[s.tab, method === m && s.tabOn]} onPress={() => setMethod(m)}><Text style={method === m ? s.tabTxtOn : s.tabTxt}>{m}</Text></TouchableOpacity>)}</View>
      <TouchableOpacity style={s.btn} onPress={checkout}><Text style={s.btnTxt}>Continue to {method} (sandbox)</Text></TouchableOpacity></>
    : <View style={s.card}><Text style={s.b}>SANDBOX {pay.method} checkout</Text><Text style={s.mut}>Ref {pay.reference} · {peso(pay.amount)} · test mode, no real money</Text>
        {pay.qr && <View style={{ alignItems: 'center', marginVertical: 10 }}><Image source={{ uri: pay.qr }} style={{ width: 220, height: 220 }} /><Text style={s.mut}>Scan this QR Ph code with your e-wallet or bank app. Sandbox: tap Approve to simulate it.</Text></View>}
        <TouchableOpacity style={s.btn} onPress={() => result(pay.reference, 'success')}><Text style={s.btnTxt}>Approve payment</Text></TouchableOpacity>
        <TouchableOpacity onPress={() => result(pay.reference, 'failed')}><Text style={[s.err, { marginTop: 10 }]}>Decline payment</Text></TouchableOpacity></View>}</>);
}

function Ticket({ call, rsv }) {
  const [t, , err] = useLoad(call, `/api/reservations/${rsv.id}/ticket`);
  return (<><Text style={s.h}>E-ticket</Text>{!!err && <Text style={s.err}>{err}</Text>}
    {t && <View style={{ alignItems: 'center' }}><Image source={{ uri: t.qr }} style={{ width: 240, height: 240 }} />
      <Text style={s.b}>{t.code}</Text><Text style={s.mut}>{rsv.origin} → {rsv.destination} · {hm(rsv.depart_time)} · Seat {rsv.seat_no}</Text>
      <Text style={s.mut}>Show this QR to the driver when boarding. It works once.</Text></View>}</>);
}

function Track({ rsv }) { // receives the driver's real GPS position and the server-computed ETA over Socket.IO
  const [p, setP] = useState(null), [status, setStatus] = useState(rsv.trip_status);
  useEffect(() => {
    const onLoc = d => d.tripId === rsv.trip_id && setP(d), onStatus = d => d.tripId === rsv.trip_id && setStatus(d.status);
    S().on('location', onLoc); S().on('tripStatus', onStatus); S().emit('join', rsv.trip_id);
    return () => { S().off('location', onLoc); S().off('tripStatus', onStatus); };
  }, [rsv.trip_id]);
  return (<><Text style={s.h}>Live tracking · {hm(rsv.depart_time)} trip</Text>
    {status === 'Scheduled' && <Text style={s.mut}>The driver has not started this trip yet.</Text>}
    {status === 'Ended' && <Text style={s.b}>This trip has ended.</Text>}
    {p && <><View style={s.line}><View style={[s.dot, { left: `${p.progress * 94}%` }]} /></View>
      <View style={s.row}><Text style={s.mut}>{rsv.origin}</Text><Text style={s.mut}>{rsv.destination}</Text></View>
      <Text style={[s.b, { fontSize: 22, marginTop: 16 }]}>{p.etaMin ? `Arrives in ~${p.etaMin} min` : 'Arriving now'}</Text>
      <Text style={s.mut}>{p.distKm} km to go · GPS {p.lat.toFixed(5)}, {p.lng.toFixed(5)}</Text></>}
    {status === 'Ongoing' && !p && <Text style={s.mut}>Waiting for the first GPS signal…</Text>}</>);
}

const PAX = cfg => [['Regular', 0], ['Student', cfg.student_discount / 100], ['Senior/PWD', cfg.senior_discount / 100]]; // discounts come from Admin > Settings

function Crew({ call }) { // drivers AND conductors: they use the vehicles assigned to them. Trip control, seat updates, QR scan, fare calculator.
  const [trips, load] = useLoad(call, '/api/driver/trips'), [opts] = useLoad(call, '/api/crew/routes'), [activeId, setActiveId] = useState(null), [gps, setGps] = useState('sim'), [sharing, setSharing] = useState(null), [pos, setPos] = useState(null), [err, setErr] = useState(''), [tab, setTab] = useState('trip');
  const active = trips && trips.find(x => x.id === activeId), [banner, setBanner] = useState(null);
  useEffect(() => { // crew-only alerts for pickup passengers (names are not sent to students)
    if (!activeId) return;
    S().emit('joinCrew', activeId);
    const near = d => { setBanner(d.stage === 'arriving' ? `Pickup NOW: ${d.name}, seat ${d.seat}, about ${Math.round(d.gapKm * 1000)} m ahead.` : `Pickup in about ${d.gapKm} km: ${d.name}, seat ${d.seat}.`); ping(); };
    const missed = d => { setBanner(`Seat ${d.seat} released: ${d.name} did not board.`); ping(); };
    S().on('pickupNear', near); S().on('pickupMissed', missed);
    return () => { S().off('pickupNear', near); S().off('pickupMissed', missed); };
  }, [activeId]);
  useEffect(() => { // only the phone that started the trip shares GPS (simulated GPS drives along the road)
    if (!sharing || gps === 'off') return;
    const send = (lat, lng) => { setPos({ lat, lng }); S().emit('gps', { tripId: sharing.id, lat, lng }); };
    if (gps === 'sim') { let t = 0; const P = sharing.path && sharing.path.length > 1 ? sharing.path : [[sharing.o_lat, sharing.o_lng], [sharing.d_lat, sharing.d_lng]];
      const id = setInterval(() => { t = Math.min(1, t + 0.02); const k = t * (P.length - 1), i = Math.min(Math.floor(k), P.length - 2), f = k - i;
        send(P[i][0] + (P[i + 1][0] - P[i][0]) * f, P[i][1] + (P[i + 1][1] - P[i][1]) * f); }, 2000); return () => clearInterval(id); }
    if (!navigator.geolocation) return setErr('This device has no GPS.');
    const w = navigator.geolocation.watchPosition(p => send(p.coords.latitude, p.coords.longitude), e => setErr(e.message), { enableHighAccuracy: true });
    return () => navigator.geolocation.clearWatch(w);
  }, [sharing, gps]);
  const setStatus = (t, status) => call(`/api/trips/${t.id}/status`, 'POST', { status }).then(() => {
    if (status === 'Ongoing') { setActiveId(t.id); if (gps !== 'off') setSharing(t); } else { setSharing(null); setActiveId(null); } load(); }).catch(e => setErr(e.message));
  const startNow = o => call('/api/crew/trips', 'POST', { vehicleId: o.vehicle_id, routeId: o.route_id }).then(r => call('/api/driver/trips').then(list => {
    const t = list.find(x => x.id === r.id); load(); setActiveId(r.id); setErr(''); if (t && gps !== 'off') setSharing(t); })).catch(e => setErr(e.message));
  return (<><View style={s.tabs}>{[['trip', 'Trip'], ['seats', 'Seats'], ['scan', 'Scan']].map(([k, l]) =>
      <TouchableOpacity key={k} style={[s.tab, tab === k && s.tabOn]} onPress={() => setTab(k)}><Text style={tab === k ? s.tabTxtOn : s.tabTxt}>{l}</Text></TouchableOpacity>)}</View>
    <ScrollView contentContainerStyle={{ padding: 16 }}>
      {banner && <View style={s.alert}><Text style={s.alertTxt}>{banner}</Text><TouchableOpacity onPress={() => setBanner(null)}><Text style={s.alertX}>Dismiss</Text></TouchableOpacity></View>}
      {tab === 'trip' ? <>
        <Text style={s.h}>Crew · my vehicle's trips</Text>
        <TouchableOpacity onPress={() => setGps(gps === 'sim' ? 'real' : gps === 'real' ? 'off' : 'sim')} disabled={!!sharing}><Text style={s.link}>GPS from this phone: {gps === 'sim' ? 'Simulated (desk test)' : gps === 'real' ? 'Real device GPS' : 'Off (the other crew phone shares it)'} (tap to change)</Text></TouchableOpacity>
        {!!err && <Text style={s.err}>{err}</Text>}
        {sharing && pos && <Text style={s.ok}>Sharing GPS: {pos.lat.toFixed(5)}, {pos.lng.toFixed(5)}</Text>}
        <Text style={[s.h, { marginTop: 14 }]}>Start a trip now</Text>
        {opts && !opts.length && <Text style={s.mut}>No approved routes for your vehicle yet. Ask the admin to approve one.</Text>}
        <View style={s.list}>{(opts || []).map(o => <TouchableOpacity key={o.vehicle_id + '-' + o.route_id} style={s.tile} onPress={() => startNow(o)}>
          <Text style={s.b}>{o.origin} → {o.destination}</Text><Text style={s.mut}>{o.vehicle_type} · vehicle {o.plate}</Text><View style={s.pill}><Text style={s.pillTxt}>START NOW</Text></View></TouchableOpacity>)}</View>
        <Text style={[s.h, { marginTop: 14 }]}>Scheduled and current trips</Text>
        {(trips || []).map(t => <View key={t.id} style={s.card}>
          <Text style={s.b}>{hm(t.depart_time)} · {t.origin} → {t.destination}</Text><Text style={s.mut}>{t.status} · {t.route_km} km</Text>
          {t.status !== 'Ended' && <View style={s.row}>
            <TouchableOpacity onPress={() => setActiveId(t.id)}><Text style={s.link}>{activeId === t.id ? '✔ Working on this trip' : 'Work on this trip'}</Text></TouchableOpacity>
            {t.status === 'Scheduled' && <TouchableOpacity onPress={() => setStatus(t, 'Ongoing')}><Text style={s.link}>Start trip</Text></TouchableOpacity>}
            {t.status === 'Ongoing' && <TouchableOpacity onPress={() => setStatus(t, 'Ended')}><Text style={s.err}>End trip</Text></TouchableOpacity>}</View>}
        </View>)}<ChangePassword call={call} /></>
      : !active ? <Text style={s.mut}>Open a trip first: Trip tab, then "Work on this trip".</Text>
      : <><Text style={s.mut}>Working on: {hm(active.depart_time)} · {active.origin} → {active.destination} · {active.status}</Text>
          {tab === 'seats' && <SeatManager key={active.id} call={call} trip={active} />}
          {tab === 'scan' && <Scan call={call} live={active} />}</>}
    </ScrollView></>);
}

function FareCalc({ trip, single, fixed, cta, onCta }) { // fare for any passenger, with or without the app. fixed = number of passengers already chosen (seats picked)
  const cfg = useContext(Cfg), PX = PAX(cfg), total = Math.max(1, trip.route_km || 1), [type, setType] = useState(0), [km, setKm] = useState(total), [n, setN] = useState(1);
  const per = fareCalc(km, PX[type][1], cfg), count = fixed || (single ? 1 : n), step = d => setKm(Math.max(1, Math.min(total, Math.floor(km) + d)));
  return (<><View style={[s.tabs, { paddingHorizontal: 0, flexWrap: 'wrap' }]}>{PX.map(([l], i) => <TouchableOpacity key={l} style={[s.tab, type === i && s.tabOn]} onPress={() => setType(i)}><Text style={type === i ? s.tabTxtOn : s.tabTxt}>{l}</Text></TouchableOpacity>)}</View>
    <Text style={s.mut}>Distance travelled: <Text style={s.b}>{+km.toFixed(1)} km</Text> of {+total.toFixed(1)} km</Text>
    <Text style={s.mut}>{peso(cfg.min_fare)} minimum for the first {cfg.base_km} km, then +{peso(cfg.per_km)} for each additional km.</Text>
    <View style={[s.tabs, { paddingHorizontal: 0, flexWrap: 'wrap' }]}>{[-5, -1, 1, 5].map(d => <TouchableOpacity key={d} style={s.tab} onPress={() => step(d)}><Text style={s.tabTxt}>{d > 0 ? '+' : ''}{d}</Text></TouchableOpacity>)}
      <TouchableOpacity style={s.tab} onPress={() => setKm(total)}><Text style={s.tabTxt}>Full route</Text></TouchableOpacity></View>
    {!single && !fixed && <View style={[s.tabs, { paddingHorizontal: 0, alignItems: 'center' }]}><Text style={s.b}>Passengers: {n}</Text>
      <TouchableOpacity style={s.tab} onPress={() => setN(Math.max(1, n - 1))}><Text style={s.tabTxt}>−</Text></TouchableOpacity><TouchableOpacity style={s.tab} onPress={() => setN(n + 1)}><Text style={s.tabTxt}>+</Text></TouchableOpacity></View>}
    <Text style={s.fare}>{peso(per * count)}</Text><Text style={s.mut}>{count > 1 ? `${count} × ` : ''}{peso(per)} per person · {PX[type][0]}</Text>
    {cta && <TouchableOpacity style={s.btn} onPress={() => onCta(per)}><Text style={s.btnTxt}>{cta} · {peso(per * count)}</Text></TouchableOpacity>}</>);
}

function SeatManager({ call, trip }) { // tap free seats to select SEVERAL at once (a group of walk-ins), or tap an occupied seat to manage it. Works while moving.
  const [seats, loadS] = useLoad(call, `/api/trips/${trip.id}/seats`), [pax, loadP] = useLoad(call, `/api/trips/${trip.id}/passengers`);
  const [picked, setPicked] = useState([]), [occ, setOcc] = useState(null), [quote, setQuote] = useState(false), [msg, setMsg] = useState('');
  const reload = useCallback(() => { loadS(); loadP(); }, [loadS, loadP]);
  useEffect(() => { S().emit('join', trip.id); S().on('seats', reload); return () => S().off('seats', reload); }, [trip.id, reload]);
  if (!seats || !pax) return <Text style={s.mut}>Loading…</Text>;
  const by = {}; pax.forEach(p => { by[p.seat_no] = p; });
  const all = Array.from({ length: seats.capacity }, (_, i) => i + 1), free = all.filter(n => !by[n]);
  const mine = picked.filter(n => !by[n]), p = occ && by[occ]; // a picked seat that someone else just took drops out of the selection
  const done = pr => pr.then(() => { setPicked([]); setOcc(null); setMsg(''); reload(); }).catch(e => { setPicked([]); setMsg(e.message); reload(); });
  const tap = n => { setMsg(''); setQuote(false); if (by[n]) { setPicked([]); setOcc(n); } else { setOcc(null); setPicked(cur => { const keep = cur.filter(x => !by[x]); return keep.includes(n) ? keep.filter(x => x !== n) : [...keep, n].sort((x, y) => x - y); }); } };
  const style = n => !by[n] ? null : by[n].status === 'Boarded' ? s.pick : by[n].status === 'Paid' ? s.paidSeat : s.held;
  return (<><Text style={s.h}>Seats · {pax.length} occupied, {seats.capacity - pax.length} free</Text>
    <Text style={s.mut}>Tap free seats to select several, then mark them occupied. White = free · dark = on board · gold = paid online, not boarded · dashed = reserved, unpaid</Text>
    {!!msg && <Text style={s.err}>{msg}</Text>}
    <View style={s.grid}>{all.map(n => <TouchableOpacity key={n} onPress={() => tap(n)} style={[s.seat, { width: 72, height: 64 }, style(n), mine.includes(n) && s.pickedFree, occ === n && s.selSeat]}>
      <Text style={{ fontWeight: '700', color: by[n] && by[n].status === 'Boarded' ? '#fff' : '#111' }}>{n}</Text>
      {mine.includes(n) && <Text style={{ fontSize: 12 }}>✔</Text>}
      {by[n] && <Text style={{ fontSize: 9, color: by[n].status === 'Boarded' ? '#fff' : '#555' }}>{by[n].source === 'walkin' ? 'WALK-IN' : by[n].pickup_km != null ? 'PICKUP' : 'ONLINE'}</Text>}</TouchableOpacity>)}</View>
    <View style={s.row}><Text style={s.b}>{mine.length ? `${mine.length} seat${mine.length > 1 ? 's' : ''} selected` : 'No seats selected'}</Text>
      <TouchableOpacity onPress={() => { setOcc(null); setPicked(free); }}><Text style={s.link}>Select all free seats</Text></TouchableOpacity></View>
    {mine.length > 0 && <View style={s.card}><Text style={s.b}>Walk-ins · seat{mine.length > 1 ? 's' : ''} {mine.join(', ')}</Text>
      <FareCalc trip={trip} fixed={mine.length} cta={`Mark ${mine.length} seat${mine.length > 1 ? 's' : ''} occupied`} onCta={fare => done(call(`/api/trips/${trip.id}/walkin`, 'POST', { seats: mine, fare }))} />
      <TouchableOpacity onPress={() => setPicked([])}><Text style={[s.link, { marginTop: 10 }]}>Clear selection</Text></TouchableOpacity></View>}
    {p && <View style={s.card}><Text style={s.b}>Seat {occ} · {p.name}</Text><Text style={s.mut}>{p.source === 'walkin' ? 'Walk-in, paid cash' : p.pickup_km != null ? `Pickup at km ${p.pickup_km.toFixed(1)}` : 'Booked online'} · {p.status} · {peso(p.fare)}</Text>
      {p.status === 'Paid' && <TouchableOpacity style={s.btn} onPress={() => done(call(`/api/reservations/${p.id}/crew`, 'POST', { action: 'board' }))}><Text style={s.btnTxt}>Mark boarded</Text></TouchableOpacity>}
      <TouchableOpacity style={s.btn} onPress={() => done(call(`/api/reservations/${p.id}/crew`, 'POST', { action: 'alight' }))}><Text style={s.btnTxt}>Passenger got off · free this seat</Text></TouchableOpacity></View>}
    <TouchableOpacity onPress={() => { setQuote(!quote); setPicked([]); setOcc(null); }}><Text style={s.link}>{quote ? 'Hide fare calculator' : 'Quote a fare (no seat needed)'}</Text></TouchableOpacity>
    {quote && <View style={s.card}><FareCalc trip={trip} /></View>}</>);
}

function Scan({ call, live }) { // validates QR e-tickets; camera scanning works in a web browser (html5-qrcode), manual entry works everywhere
  const [list, load] = useLoad(call, `/api/trips/${live ? live.id : 0}/passengers`), [code, setCode] = useState(''), [res, setRes] = useState(null), [cam, setCam] = useState(false);
  const check = c => call('/api/tickets/validate', 'POST', { code: c }).then(d => { setRes({ ok: true, t: `✔ ${d.name} · Seat ${d.seat_no} boarded` }); load(); }).catch(e => setRes({ ok: false, t: '✖ ' + e.message }));
  const chk = useRef(), lastScan = useRef({ c: '', t: 0 }); chk.current = check;
  const [perm, askPerm] = useCameraPermissions();
  const onScan = txt => { const l = lastScan.current; if (txt === l.c && Date.now() - l.t < 4000) return; lastScan.current = { c: txt, t: Date.now() }; chk.current(txt); }; // same QR seen again within 4 s is ignored
  const toggleCam = async () => { if (Platform.OS !== 'web' && !cam && !(perm && perm.granted)) { const r = await askPerm(); if (!r.granted) { setRes({ ok: false, t: 'Allow camera access to scan tickets.' }); return; } } setCam(!cam); };
  useEffect(() => {
    if (!cam || Platform.OS !== 'web') return;
    let sc;
    import('html5-qrcode').then(({ Html5Qrcode }) => { sc = new Html5Qrcode('qr-reader');
      return sc.start({ facingMode: 'environment' }, { fps: 10, qrbox: 220 }, txt => { const l = lastScan.current; if (txt === l.c && Date.now() - l.t < 4000) return; lastScan.current = { c: txt, t: Date.now() }; chk.current(txt); }); })
      .catch(e => setRes({ ok: false, t: 'Camera error: ' + (e.message || e) }));
    return () => { sc && sc.isScanning && sc.stop().catch(() => {}); };
  }, [cam]);
  if (!live) return <Text style={s.mut}>Open a trip first (Trip tab). Tickets are only accepted for an ongoing trip of your vehicle.</Text>;
  return (<><Text style={s.h}>Scan e-tickets · {hm(live.depart_time)} trip</Text>
    <TouchableOpacity style={s.btn} onPress={toggleCam}><Text style={s.btnTxt}>{cam ? 'Stop camera' : 'Scan QR with camera'}</Text></TouchableOpacity>
    {Platform.OS !== 'web' && cam && <CameraView style={{ height: 300, borderRadius: 16, overflow: 'hidden', marginTop: 8 }} facing="back" barcodeScannerSettings={{ barcodeTypes: ['qr'] }} onBarcodeScanned={({ data }) => onScan(data)} />}
    {Platform.OS === 'web' && cam && React.createElement('div', { id: 'qr-reader', style: { width: '100%', marginTop: 8 } })}
    <TextInput style={s.in} placeholder="Or type/paste the ticket code (e.g. 12.ab12cd34ef)" autoCapitalize="none" value={code} onChangeText={setCode} />
    <TouchableOpacity style={s.btn} onPress={() => check(code)}><Text style={s.btnTxt}>Validate code</Text></TouchableOpacity>
    {res && <Text style={[res.ok ? s.ok : s.err, { fontSize: 16, marginTop: 10 }]}>{res.t}</Text>}
    <Text style={[s.h, { marginTop: 20 }]}>Passengers</Text>{list && !list.length && <Text style={s.mut}>No reservations on this trip.</Text>}
    {(list || []).map(p => <Text key={p.seat_no} style={s.mut}>Seat {p.seat_no} · {p.name} · {p.status}</Text>)}</>);
}

function Admin({ call, user, onLogout }) { // Process 6.0 Manage Operations and Reports
  const [tab, setTab] = useState('overview');
  return (<Shell admin user={user} onLogout={onLogout} tab={tab} setTab={setTab} nav={[['overview', '📊', 'Overview'], ['book', '🎫', 'Bookings'], ['fares', '₱', 'Fares'], ['veh', '🚐', 'Vehicles'], ['acct', '👤', 'Accounts'], ['set', '⚙️', 'Settings']]}>
    {tab === 'overview' ? <Overview call={call} /> : tab === 'book' ? <Bookings call={call} /> : tab === 'fares' ? <Fares call={call} /> : tab === 'acct' ? <Accounts call={call} /> : tab === 'set' ? <SettingsPage call={call} /> : <Vehicles call={call} />}</Shell>);
}
function Overview({ call }) { // fits one desktop screen: stats row, revenue + upcoming departures, collected by route
  const [d] = useLoad(call, '/api/admin/overview'), desk = useWindowDimensions().width >= 900;
  if (!d) return <Text style={a.mut}>Loading…</Text>;
  const max = Math.max(1, ...d.days.map(x => +x.total)), ch = desk ? 130 : 150;
  const stats = [['Booked today', d.today_booked, '#F59E42', '🎫'], ['Boarded', d.boarded, '#8B5CF6', '🚐'], ['Awaiting payment', d.unpaid, '#38BDF8', '⏳'], ['Total collected', peso(d.revenue), '#22C55E', '₱']];
  return (<><Text style={a.title}>Overview</Text>
    <View style={a.statRow}>{stats.map(([l, n, c, ic]) => <View key={l} style={a.stat}><View style={[a.ico, { backgroundColor: c }]}><Text>{ic}</Text></View><Text style={a.statNum}>{n}</Text><Text style={a.mut}>{l}</Text></View>)}</View>
    <View style={desk ? { flexDirection: 'row', gap: 16, alignItems: 'stretch' } : null}>
      <View style={[a.card, desk && { flex: 2, marginBottom: 0 }]}><Text style={a.h}>Revenue Stat · last 7 days</Text>
        {d.days.length ? <View style={[a.chart, { height: ch }]}>{d.days.map(x => <View key={x.d} style={a.barWrap}><Text style={a.barLbl}>{Math.round(x.total)}</Text><View style={[a.bar, { height: 10 + (ch - 50) * (+x.total / max) }]} /><Text style={a.barLbl}>{x.d}</Text></View>)}</View>
          : <Text style={a.mut}>No payments in the last 7 days yet.</Text>}</View>
      <View style={[a.card, desk && { flex: 1, marginBottom: 0 }]}><Text style={a.h}>Upcoming Departures</Text>
        {d.upcoming.slice(0, 4).map(t => <View key={t.id} style={a.up}><View><Text style={a.b}>{hm(t.depart_time)} · {t.origin}</Text><Text style={a.mut}>to {t.destination} · {t.status}</Text></View><Text style={a.b}>{t.booked}/{t.capacity}</Text></View>)}</View>
    </View>
    <Report call={call} /></>);
}
function Report({ call }) { // collections per route (utilization removed)
  const [d] = useLoad(call, '/api/admin/report');
  return (<><Text style={[a.h, { marginTop: 16 }]}>Collected by route</Text>
    <View style={a.list}>{(d || []).map(r => <View key={r.id} style={a.chip}><Text style={a.mut}>{r.origin} → {r.destination}</Text><Text style={a.chipAmt}>{peso(r.revenue)}</Text></View>)}</View></>);
}
function Bookings({ call }) {
  const [d, load] = useLoad(call, '/api/admin/reservations');
  return (<><Text style={a.h}>Reservations and payments</Text><TouchableOpacity onPress={load}><Text style={a.link}>Refresh</Text></TouchableOpacity>
    {(d || []).map(r => <View key={r.id} style={a.card}><Text style={a.b}>RSV{1000 + r.id} · {r.name} · Seat {r.seat_no}</Text>
      <Text style={a.mut}>{r.origin} → {r.destination} · {r.trip_day} {hm(r.depart_time)} · {peso(r.fare)}</Text>
      <Text style={a.mut}>{r.status}{r.cancel_reason ? ` (${r.cancel_reason})` : ''} · Payment: {r.pay_status ? `${r.pay_status} (${r.method}, ${r.reference})` : 'none'}</Text></View>)}</>);
}
function ConfirmLink({ label, onConfirm, danger = true }) { // two taps: the second one confirms, so nothing is deleted or reset by accident
  const [ask, setAsk] = useState(false);
  useEffect(() => { if (!ask) return; const id = setTimeout(() => setAsk(false), 4000); return () => clearTimeout(id); }, [ask]);
  return <TouchableOpacity onPress={() => { if (ask) { setAsk(false); onConfirm(); } else setAsk(true); }}><Text style={danger ? a.err : a.link}>{ask ? `Tap again to confirm: ${label}` : label}</Text></TouchableOpacity>;
}
function ChangePassword({ call, admin }) { // any signed-in user changes their own password
  const T = admin ? a : s, [open, setOpen] = useState(false), [f, setF] = useState({ old: '', pass: '' }), [msg, setMsg] = useState('');
  const save = () => call('/api/me/password', 'POST', f).then(() => { setMsg('Password changed.'); setF({ old: '', pass: '' }); setOpen(false); }).catch(e => setMsg(e.message));
  return (<View style={T.card}><TouchableOpacity onPress={() => setOpen(!open)}><Text style={T.link}>{open ? '− Close' : 'Change my password'}</Text></TouchableOpacity>
    {!!msg && <Text style={T.mut}>{msg}</Text>}
    {open && <><TextInput style={T.in} placeholder="Current password" secureTextEntry value={f.old} onChangeText={v => setF({ ...f, old: v })} />
      <TextInput style={T.in} placeholder="New password (4+ characters)" secureTextEntry value={f.pass} onChangeText={v => setF({ ...f, pass: v })} />
      <TouchableOpacity style={T.btn} onPress={save}><Text style={T.btnTxt}>Save password</Text></TouchableOpacity></>}</View>);
}
function SettingsPage({ call }) { // ONE place for the fare rules. The server and every app screen read these values, so they cannot drift apart.
  const [cur, load] = useLoad(call, '/api/settings'), [f, setF] = useState(null), [msg, setMsg] = useState('');
  useEffect(() => { if (cur) setF({ student_discount: String(cur.student_discount), senior_discount: String(cur.senior_discount), min_fare: String(cur.min_fare), base_km: String(cur.base_km), per_km: String(cur.per_km), rounding: cur.rounding }); }, [cur]);
  if (!f) return <Text style={a.mut}>Loading…</Text>;
  const save = () => call('/api/admin/settings', 'PUT', f).then(() => { setMsg('Saved. New fares apply right away. Existing reservations keep the fare they were booked at.'); load(); }).catch(e => setMsg(e.message));
  const num = (k, lbl, hint) => <><Text style={a.lbl}>{lbl}</Text><TextInput style={a.in} keyboardType="numeric" value={f[k]} onChangeText={v => setF({ ...f, [k]: v })} /><Text style={a.mut}>{hint}</Text></>;
  const fc = { min_fare: +f.min_fare || 0, base_km: +f.base_km || 0, per_km: +f.per_km || 0, rounding: f.rounding }, ex = km => peso(fareCalc(km, 0, fc)), modes = [['ceil', 'Round up to the next peso'], ['nearest', 'Nearest peso'], ['none', 'No rounding (centavos)']];
  return (<><Text style={a.title}>Settings</Text><View style={a.card}><Text style={a.h}>Fare rules</Text>
    {num('student_discount', 'Student discount (%)', 'Given only to students whose application you approved (Accounts tab).')}
    {num('senior_discount', 'Senior / PWD discount (%)', 'Used by the crew fare calculator for walk-in passengers.')}
    {num('min_fare', 'Minimum fare (₱)', 'What a passenger pays for a short trip, up to the kilometres below.')}
    {num('base_km', 'Kilometres covered by the minimum fare (km)', 'Example: 4 means the first 4 km cost only the minimum fare.')}
    {num('per_km', 'Rate for each additional kilometre (₱)', 'Added for every further full kilometre passed after that.')}
    <Text style={a.lbl}>Rounding</Text><View style={a.list}>{modes.map(([k, l]) => <TouchableOpacity key={k} style={[a.pill, f.rounding === k && a.pillOn]} onPress={() => setF({ ...f, rounding: k })}><Text style={f.rounding === k ? a.pillTxtOn : a.pillTxt}>{l}</Text></TouchableOpacity>)}</View>
    <Text style={a.mut}>Rounding is applied after the discount.</Text>
    <Text style={[a.b, { marginTop: 10 }]}>Regular fare preview: 4 km {ex(4)} · 5 km {ex(5)} · 10 km {ex(10)} · 20 km {ex(20)}</Text>
    <Text style={a.mut}>Every fare is worked out from the distance the passenger travels: online reservations (full route or from a pickup point), and the crew calculator. All routes use this one rule. Discounts apply to the whole fare, minimum fare included.</Text>
    {!!msg && <Text style={a.mut}>{msg}</Text>}<TouchableOpacity style={a.btn} onPress={save}><Text style={a.btnTxt}>Save settings</Text></TouchableOpacity></View>
    <ChangePassword call={call} admin /></>);
}
function DiscountReview({ call, reload }) { // Process 6.0: the admin checks each applicant against the school's records / the ID shown, then approves or rejects. Only approved students get the discount.
  const cfg = useContext(Cfg), [d, load] = useLoad(call, '/api/admin/discounts'), [msg, setMsg] = useState('');
  const decide = (id, approved) => call('/api/admin/discounts/' + id, 'PUT', { approved }).then(() => { setMsg(''); load(); reload && reload(); }).catch(e => setMsg(e.message));
  const word = { pending: 'Waiting for review', approved: `Approved (${cfg.student_discount}% off)`, rejected: 'Rejected' };
  return (<View style={a.card}><Text style={a.h}>Student discount applications</Text><TouchableOpacity onPress={load}><Text style={a.link}>Refresh</Text></TouchableOpacity>
    {!!msg && <Text style={a.err}>{msg}</Text>}{d && !d.length && <Text style={a.mut}>No applications yet.</Text>}
    {(d || []).map(u => <View key={u.id} style={a.up}><View style={{ flex: 1 }}><Text style={a.b}>{u.name} · {u.email}</Text>
      <Text style={a.mut}>{u.school} · ID {u.student_id_no} · {word[u.discount_status]}</Text></View>
      <View style={{ gap: 6 }}>{u.discount_status !== 'approved' && <TouchableOpacity onPress={() => decide(u.id, true)}><Text style={a.link}>Approve</Text></TouchableOpacity>}
        {u.discount_status !== 'rejected' && <TouchableOpacity onPress={() => decide(u.id, false)}><Text style={a.err}>{u.discount_status === 'approved' ? 'Revoke' : 'Reject'}</Text></TouchableOpacity>}</View></View>)}</View>);
}
function Accounts({ call }) { // every account: edit, reset password, delete. Student discount applications are reviewed at the top.
  const [d, load] = useLoad(call, '/api/admin/users'), [role, setRole] = useState('all'), [find, setFind] = useState('');
  const list = (d || []).filter(u => (role === 'all' || u.role === role) && `${u.name} ${u.email}`.toLowerCase().includes(find.trim().toLowerCase()));
  return (<><Text style={a.title}>Accounts</Text><DiscountReview call={call} reload={load} />
    <Text style={[a.h, { marginTop: 16 }]}>All accounts ({list.length})</Text>
    <TextInput style={a.in} placeholder="Search name or email" autoCapitalize="none" value={find} onChangeText={setFind} />
    <View style={[a.list, { marginVertical: 10 }]}>{['all', 'student', 'driver', 'conductor', 'admin'].map(r => <TouchableOpacity key={r} style={[a.pill, role === r && a.pillOn]} onPress={() => setRole(r)}><Text style={role === r ? a.pillTxtOn : a.pillTxt}>{r}</Text></TouchableOpacity>)}</View>
    <View style={a.list}>{list.map(u => <AccountRow key={u.id + u.name + u.email + u.role} call={call} u={u} reload={load} />)}</View></>);
}
function AccountRow({ call, u, reload }) {
  const [edit, setEdit] = useState(false), [f, setF] = useState({ name: u.name, email: u.email, role: u.role }), [msg, setMsg] = useState(''), [tmp, setTmp] = useState(''), crewRole = ['driver', 'conductor'].includes(u.role);
  const save = () => call('/api/admin/users/' + u.id, 'PUT', f).then(() => { setEdit(false); setMsg(''); reload(); }).catch(e => setMsg(e.message));
  const reset = () => call(`/api/admin/users/${u.id}/password`, 'PUT', {}).then(r => { setTmp(r.pass); setMsg(''); }).catch(e => setMsg(e.message));
  const del = () => call('/api/admin/users/' + u.id, 'DELETE').then(reload).catch(e => setMsg(e.message));
  return (<View style={[a.card, a.tile]}><Text style={a.b}>{u.name} · {u.role}</Text>
    <Text style={a.mut}>{u.email}{u.role === 'student' ? ` · ${u.bookings} booking${u.bookings === 1 ? '' : 's'}` : ''}</Text>
    {!!tmp && <Text style={a.b}>New password: {tmp}  (tell the user. It is shown only once.)</Text>}
    {!!msg && <Text style={a.err}>{msg}</Text>}
    {edit && <><Text style={a.lbl}>Full name</Text><TextInput style={a.in} value={f.name} onChangeText={v => setF({ ...f, name: v })} />
      <Text style={a.lbl}>Email (used to log in)</Text><TextInput style={a.in} autoCapitalize="none" value={f.email} onChangeText={v => setF({ ...f, email: v })} />
      {crewRole && <View style={[a.list, { marginTop: 10 }]}>{['driver', 'conductor'].map(r => <TouchableOpacity key={r} style={[a.pill, f.role === r && a.pillOn]} onPress={() => setF({ ...f, role: r })}><Text style={f.role === r ? a.pillTxtOn : a.pillTxt}>{r}</Text></TouchableOpacity>)}</View>}
      <TouchableOpacity style={a.btn} onPress={save}><Text style={a.btnTxt}>Save changes</Text></TouchableOpacity></>}
    <View style={[a.row, { marginTop: 12 }]}><TouchableOpacity onPress={() => setEdit(!edit)}><Text style={a.link}>{edit ? 'Cancel' : 'Edit'}</Text></TouchableOpacity>
      <ConfirmLink label="Reset password" danger={false} onConfirm={reset} /><ConfirmLink label="Delete" onConfirm={del} /></View></View>);
}
function EditRoute({ call, r, onDone }) { // change the vehicle type or the stops of an existing route
  const [terms] = useLoad(call, '/api/admin/terminals'), [type, setType] = useState(r.vehicle_type), [o, setO] = useState(null), [d, setD] = useState(null), [msg, setMsg] = useState('');
  const cur = n => ((terms || []).find(t => t.name === n) || {}).id, oid = o || cur(r.origin), did = d || cur(r.destination);
  const pills = (val, set) => <View style={a.list}>{(terms || []).map(t => <TouchableOpacity key={t.id} style={[a.pill, val === t.id && a.pillOn]} onPress={() => set(t.id)}><Text style={val === t.id ? a.pillTxtOn : a.pillTxt}>{t.name}</Text></TouchableOpacity>)}</View>;
  const save = () => call('/api/admin/routes/' + r.id, 'PUT', { vehicle_type: type, originId: o || undefined, destinationId: d || undefined }).then(onDone).catch(e => setMsg(e.message));
  return (<View style={{ marginTop: 8 }}><Text style={a.mut}>From</Text>{pills(oid, setO)}<Text style={[a.mut, { marginTop: 10 }]}>To</Text>{pills(did, setD)}
    <Text style={[a.mut, { marginTop: 10 }]}>Vehicle type</Text><View style={a.list}>{['Jeepney', 'UV Express', 'Bus'].map(t => <TouchableOpacity key={t} style={[a.pill, type === t && a.pillOn]} onPress={() => setType(t)}><Text style={type === t ? a.pillTxtOn : a.pillTxt}>{t}</Text></TouchableOpacity>)}</View>
    {!!msg && <Text style={a.err}>{msg}</Text>}<TouchableOpacity style={a.btn} onPress={save}><Text style={a.btnTxt}>Save route</Text></TouchableOpacity></View>);
}
function ManageTerminals({ call, onChange }) { // rename, move or delete a terminal. Routes that use it follow automatically; a terminal still used by a route cannot be deleted.
  const [terms, load] = useLoad(call, '/api/admin/terminals'), [open, setOpen] = useState(false), [ed, setEd] = useState(null), [name, setName] = useState(''), [pt, setPt] = useState(null), [msg, setMsg] = useState('');
  const start = t => { setEd(t.id); setName(t.name); setPt([t.lat, t.lng]); setMsg(''); };
  const save = () => call('/api/admin/terminals/' + ed, 'PUT', { name, lat: pt && pt[0], lng: pt && pt[1] }).then(() => { setEd(null); setMsg('Terminal updated. Routes that use it were updated too.'); load(); onChange && onChange(); }).catch(e => setMsg(e.message));
  const del = id => call('/api/admin/terminals/' + id, 'DELETE').then(() => { setMsg('Terminal deleted.'); load(); }).catch(e => setMsg(e.message));
  return (<View style={a.card}><TouchableOpacity onPress={() => setOpen(!open)}><Text style={a.link}>{open ? '− Close' : 'Manage terminals (rename, move, delete)'}</Text></TouchableOpacity>
    {!!msg && <Text style={a.mut}>{msg}</Text>}
    {open && (terms || []).map(t => <View key={t.id}><View style={[a.up, { alignItems: 'center' }]}><Text style={[a.b, { flex: 1 }]}>{t.name}</Text>
        <TouchableOpacity onPress={() => (ed === t.id ? setEd(null) : start(t))}><Text style={[a.link, { marginRight: 14 }]}>{ed === t.id ? 'Cancel' : 'Edit'}</Text></TouchableOpacity><ConfirmLink label="Delete" onConfirm={() => del(t.id)} /></View>
      {ed === t.id && <><Text style={a.lbl}>Name</Text><TextInput style={a.in} value={name} onChangeText={setName} />
        <Text style={a.lbl}>Drag the pin, or click the map, to move it.</Text><PickMap key={ed} terms={terms} pt={pt} onPick={(la, lo) => setPt([la, lo])} />
        <TouchableOpacity style={a.btn} onPress={save}><Text style={a.btnTxt}>Save terminal</Text></TouchableOpacity></>}</View>)}</View>);
}
function Fares({ call }) {
  const [d, load] = useLoad(call, '/api/routes');
  return (<><Text style={a.h}>Routes and trip schedules</Text><Text style={a.mut}>Fares are worked out from each route's distance using the rules in Settings (minimum fare for the first km, then a rate per additional km).</Text><AddRoute call={call} reload={load} /><ManageTerminals call={call} onChange={load} /><View style={a.list}>{(d || []).map(r => <FareRow key={r.id + '-' + r.fare} call={call} r={r} reload={load} />)}</View></>);
}
function TimePick({ value, onChange }) { // choose the time with + / − buttons and AM/PM: no typing
  const [h24, m] = value.split(':').map(Number), pm = h24 >= 12, h12 = h24 % 12 || 12, pad = n => String(n).padStart(2, '0');
  const set = (h, mm, p) => onChange(pad((h % 12) + (p ? 12 : 0)) + ':' + pad(mm));
  const btn = (label, fn) => <TouchableOpacity style={a.pill} onPress={fn}><Text style={a.pillTxt}>{label}</Text></TouchableOpacity>;
  return (<View style={[a.list, { alignItems: 'center', marginVertical: 8 }]}>
    {btn('−', () => set(h12 === 1 ? 12 : h12 - 1, m, pm))}<Text style={[a.b, { fontSize: 18 }]}>{h12}</Text>{btn('+', () => set(h12 === 12 ? 1 : h12 + 1, m, pm))}
    <Text style={a.b}>:</Text>
    {btn('−', () => set(h12, (m + 55) % 60, pm))}<Text style={[a.b, { fontSize: 18 }]}>{pad(m)}</Text>{btn('+', () => set(h12, (m + 5) % 60, pm))}
    {['AM', 'PM'].map(l => <TouchableOpacity key={l} style={[a.pill, (l === 'PM') === pm && a.pillOn]} onPress={() => set(h12, m, l === 'PM')}><Text style={(l === 'PM') === pm ? a.pillTxtOn : a.pillTxt}>{l}</Text></TouchableOpacity>)}</View>);
}
function FareRow({ call, r, reload }) {
  const [time, setTime] = useState('07:00'), [msg, setMsg] = useState(''), [edit, setEdit] = useState(false);
  const run = (path, method, body) => call(path, method, body).then(() => { setMsg('Saved.'); reload(); }).catch(e => setMsg(e.message));
  const [hh, mm] = time.split(':').map(Number), label = `${hh % 12 || 12}:${String(mm).padStart(2, '0')} ${hh >= 12 ? 'PM' : 'AM'}`;
  return (<View style={[a.card, a.tile]}><Text style={a.b}>{r.origin} → {r.destination}</Text>
    <Text style={a.mut}>{r.km} km · regular fare <Text style={a.b}>{peso(r.fare)}</Text> · student fare <Text style={a.b}>{peso(r.student_fare)}</Text></Text>
    <Text style={[a.mut, { marginTop: 10 }]}>Add a daily departure time (a new trip is created every day)</Text><TimePick value={time} onChange={setTime} />
    <TouchableOpacity style={a.btn} onPress={() => run('/api/admin/trips', 'POST', { routeId: r.id, time })}><Text style={a.btnTxt}>Add daily trip at {label}</Text></TouchableOpacity>
    <View style={[a.row, { marginTop: 12 }]}><TouchableOpacity onPress={() => setEdit(!edit)}><Text style={a.link}>{edit ? 'Close editor' : 'Edit stops / vehicle type'}</Text></TouchableOpacity>
      <ConfirmLink label="Delete route" onConfirm={() => call('/api/admin/routes/' + r.id, 'DELETE').then(res => { setMsg(res.result === 'archived' ? 'Route removed. Its booking history is kept.' : 'Route deleted.'); reload(); }).catch(e => setMsg(e.message))} /></View>
    {edit && <EditRoute call={call} r={r} onDone={() => { setEdit(false); reload(); }} />}
    {!!msg && <Text style={a.mut}>{msg}</Text>}</View>);
}

function AddRoute({ call, reload }) { // pick terminals from a list (new ones are placed by clicking the map): no typing coordinates
  const [terms, loadT] = useLoad(call, '/api/admin/terminals'), [o, setO] = useState(null), [d, setD] = useState(null), [type, setType] = useState('Jeepney'), [msg, setMsg] = useState(''), [open, setOpen] = useState(false);
  const save = () => call('/api/admin/routes', 'POST', { originId: o, destinationId: d, vehicle_type: type })
    .then(() => { setMsg('Route added. Next: approve a vehicle for it in the Vehicles tab.'); setO(null); setD(null); setOpen(false); reload(); }).catch(e => setMsg(e.message));
  const pills = (val, set) => <View style={a.list}>{(terms || []).map(t => <TouchableOpacity key={t.id} style={[a.pill, val === t.id && a.pillOn]} onPress={() => set(t.id)}><Text style={val === t.id ? a.pillTxtOn : a.pillTxt}>{t.name}</Text></TouchableOpacity>)}</View>;
  return (<View style={a.card}><TouchableOpacity onPress={() => setOpen(!open)}><Text style={a.link}>{open ? '− Close' : '+ Add a new route'}</Text></TouchableOpacity>
    {!!msg && <Text style={a.mut}>{msg}</Text>}
    {open && <><Text style={[a.mut, { marginTop: 10 }]}>From (origin terminal)</Text>{pills(o, setO)}
      <Text style={[a.mut, { marginTop: 10 }]}>To (destination terminal)</Text>{pills(d, setD)}
      <Text style={[a.mut, { marginTop: 10 }]}>Vehicle type</Text><View style={a.list}>{['Jeepney', 'UV Express', 'Bus'].map(t => <TouchableOpacity key={t} style={[a.pill, type === t && a.pillOn]} onPress={() => setType(t)}><Text style={type === t ? a.pillTxtOn : a.pillTxt}>{t}</Text></TouchableOpacity>)}</View>
      <TouchableOpacity style={a.btn} onPress={save}><Text style={a.btnTxt}>Add route</Text></TouchableOpacity>
      <NewTerminal call={call} terms={terms || []} reload={loadT} /></>}</View>);
}
function NewTerminal({ call, terms, reload }) { // 1) search the place by name, 2) drag the pin to the exact spot, 3) name it. No exact clicking needed.
  const [open, setOpen] = useState(false), [name, setName] = useState(''), [q, setQ] = useState(''), [hits, setHits] = useState(null), [pt, setPt] = useState(null), [msg, setMsg] = useState('');
  const search = () => { setMsg('Searching…'); call('/api/admin/geocode?q=' + encodeURIComponent(q)).then(r => { setHits(r); setMsg(r.length ? '' : 'No places found. Try another spelling, or click the map.'); }).catch(e => setMsg(e.message)); };
  const choose = h => { setPt([h.lat, h.lng]); if (!name) setName(h.name.split(',')[0]); setHits(null); setMsg(''); };
  const here = () => navigator.geolocation ? navigator.geolocation.getCurrentPosition(p => setPt([p.coords.latitude, p.coords.longitude]), e => setMsg('Could not get your location: ' + e.message), { enableHighAccuracy: true }) : setMsg('This device has no GPS.');
  const save = () => call('/api/admin/terminals', 'POST', { name, lat: pt && pt[0], lng: pt && pt[1] }).then(() => { setMsg('Terminal saved. You can now pick it above.'); setName(''); setQ(''); setPt(null); setOpen(false); reload(); }).catch(e => setMsg(e.message));
  return (<View style={{ marginTop: 14 }}><TouchableOpacity onPress={() => setOpen(!open)}><Text style={a.link}>{open ? '− Close' : 'Terminal not listed? + Add a terminal'}</Text></TouchableOpacity>
    {!!msg && <Text style={a.mut}>{msg}</Text>}
    {open && <><Text style={a.lbl}>1. Find the place by name</Text>
      <View style={[a.row, { alignItems: 'center' }]}><TextInput style={[a.in, { flex: 1, marginRight: 12 }]} placeholder="e.g. Dauin public market" value={q} onChangeText={setQ} /><TouchableOpacity onPress={search}><Text style={a.link}>Search</Text></TouchableOpacity></View>
      {(hits || []).map((h, i) => <TouchableOpacity key={i} style={a.up} onPress={() => choose(h)}><Text style={a.b}>{h.name.split(',').slice(0, 3).join(',')}</Text></TouchableOpacity>)}
      {Platform.OS === 'web' && <TouchableOpacity onPress={here}><Text style={[a.link, { marginTop: 8 }]}>Or use my current location (when you are at the terminal)</Text></TouchableOpacity>}
      <Text style={a.lbl}>2. Check the pin. Drag it, or click the map, to the exact spot.</Text>
      <PickMap terms={terms} pt={pt} onPick={(lat, lng) => setPt([lat, lng])} />
      <Text style={a.lbl}>3. Name the terminal</Text><TextInput style={a.in} placeholder="e.g. Dauin Terminal" value={name} onChangeText={setName} />
      <TouchableOpacity style={a.btn} onPress={save}><Text style={a.btnTxt}>Save terminal</Text></TouchableOpacity></>}</View>);
}
function PickMap({ terms, pt, onPick }) { // web map with a draggable pin. Existing terminals show as blue dots. The pin jumps here when a search result is chosen.
  const el = useRef(null), st = useRef({}), pick = useRef(onPick), start = useRef(pt); pick.current = onPick;
  const place = (lat, lng, zoom) => {
    const { L, map } = st.current; if (!map) return;
    if (st.current.pin) st.current.pin.setLatLng([lat, lng]);
    else {
      st.current.pin = L.marker([lat, lng], { draggable: true, icon: L.divIcon({ className: '', html: '<div style="width:22px;height:22px;border-radius:50%;background:#EF4444;border:3px solid #fff;box-shadow:0 0 5px rgba(0,0,0,.6)"></div>', iconSize: [22, 22], iconAnchor: [11, 11] }) }).addTo(map);
      st.current.pin.on('dragend', e => { const p = e.target.getLatLng(); st.current.skip = true; pick.current(p.lat, p.lng); });
    }
    if (zoom) map.setView([lat, lng], zoom);
  };
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    let dead = false;
    import('leaflet').then(mod => {
      const L = mod.default || mod; if (dead || !el.current) return;
      if (!document.getElementById('leaflet-css')) { const l = document.createElement('link'); l.id = 'leaflet-css'; l.rel = 'stylesheet'; l.href = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css'; document.head.appendChild(l); }
      const map = L.map(el.current).setView([9.3, 123.3], 10);
      L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 18, attribution: '© OpenStreetMap contributors' }).addTo(map);
      terms.forEach(t => L.circleMarker([t.lat, t.lng], { radius: 6, color: '#2563EB', fillColor: '#93B4FF', fillOpacity: 1 }).bindTooltip(t.name).addTo(map));
      if (terms.length > 1) map.fitBounds(L.latLngBounds(terms.map(t => [t.lat, t.lng])), { padding: [30, 30] });
      map.on('click', e => { st.current.skip = true; place(e.latlng.lat, e.latlng.lng, 0); pick.current(e.latlng.lat, e.latlng.lng); });
      st.current.map = map; st.current.L = L; if (start.current) place(start.current[0], start.current[1], 16); setTimeout(() => { if (!dead) map.invalidateSize(); }, 300);
    });
    return () => { dead = true; if (st.current.map) st.current.map.remove(); st.current = {}; };
  }, []);
  useEffect(() => { if (!pt) return; if (st.current.skip) { st.current.skip = false; return; } place(pt[0], pt[1], 16); }, [pt]); // changed from outside (search / my location): move the pin and zoom in
  if (Platform.OS !== 'web') return <Text style={a.err}>Placing a terminal on the map works in the web version. Open the admin dashboard on a computer.</Text>;
  return React.createElement('div', { ref: el, style: { height: 320, width: '100%', borderRadius: 16, overflow: 'hidden', background: '#E3E9F6', marginTop: 8 } });
}

function Vehicles({ call }) { // Process 6.0: crew accounts, vehicles, driver/conductor assignment, approved routes
  const [vs, load] = useLoad(call, '/api/admin/vehicles'), [crew, loadCrew] = useLoad(call, '/api/admin/crew'), [routes] = useLoad(call, '/api/routes');
  return (<><Text style={a.title}>Vehicles and crew</Text><Text style={a.mut}>Assign a driver and conductor to each vehicle and approve the routes it may run. Crew can only start trips on approved routes.</Text>
    <CrewForm call={call} crew={crew || []} reload={loadCrew} /><VehicleForm call={call} reload={load} />
    <View style={a.list}>{(vs || []).map(v => <VehicleCard key={v.id} call={call} v={v} crew={crew || []} routes={routes || []} reload={load} />)}</View></>);
}
function CrewForm({ call, crew, reload }) {
  const empty = { name: '', email: '', pass: '', role: 'driver' }, [f, setF] = useState(empty), [msg, setMsg] = useState('');
  const save = () => call('/api/admin/crew', 'POST', f).then(() => { setMsg('Account created.'); setF(empty); reload(); }).catch(e => setMsg(e.message));
  return (<View style={[a.card, { marginTop: 14 }]}><Text style={a.h}>Crew accounts</Text>
    {crew.map(c => <Text key={c.id} style={a.mut}>{c.name} · {c.role} · {c.email}</Text>)}
    <Text style={a.lbl}>Full name</Text><TextInput style={a.in} placeholder="e.g. Juan Dela Cruz" value={f.name} onChangeText={v => setF({ ...f, name: v })} />
    <Text style={a.lbl}>Email (used to log in)</Text><TextInput style={a.in} placeholder="e.g. juan@mdc.edu.ph" autoCapitalize="none" value={f.email} onChangeText={v => setF({ ...f, email: v })} />
    <Text style={a.lbl}>Password</Text><TextInput style={a.in} placeholder="At least 4 characters" value={f.pass} onChangeText={v => setF({ ...f, pass: v })} />
    <Text style={a.lbl}>Role</Text>
    <View style={[a.list, { marginTop: 10 }]}>{['driver', 'conductor'].map(r => <TouchableOpacity key={r} style={[a.pill, f.role === r && a.pillOn]} onPress={() => setF({ ...f, role: r })}><Text style={f.role === r ? a.pillTxtOn : a.pillTxt}>{r}</Text></TouchableOpacity>)}</View>
    {!!msg && <Text style={a.mut}>{msg}</Text>}<TouchableOpacity style={a.btn} onPress={save}><Text style={a.btnTxt}>Create crew account</Text></TouchableOpacity></View>);
}
function VehicleForm({ call, reload }) {
  const [plate, setPlate] = useState(''), [cap, setCap] = useState('14'), [msg, setMsg] = useState('');
  const save = () => call('/api/admin/vehicles', 'POST', { plate, capacity: cap }).then(() => { setMsg('Vehicle added.'); setPlate(''); reload(); }).catch(e => setMsg(e.message));
  return (<View style={a.card}><Text style={a.h}>Add a vehicle</Text><Text style={a.lbl}>Plate number</Text><TextInput style={a.in} placeholder="e.g. NAB 1234" autoCapitalize="characters" value={plate} onChangeText={setPlate} />
    <Text style={a.lbl}>Number of passenger seats</Text><TextInput style={a.in} placeholder="e.g. 14" keyboardType="numeric" value={cap} onChangeText={setCap} />
    <Text style={a.mut}>Passenger seats only, not counting the driver.</Text>
    {!!msg && <Text style={a.mut}>{msg}</Text>}<TouchableOpacity style={a.btn} onPress={save}><Text style={a.btnTxt}>Add vehicle</Text></TouchableOpacity></View>);
}
function VehicleCard({ call, v, crew, routes, reload }) {
  const [msg, setMsg] = useState(''), [edit, setEdit] = useState(false), [plate, setPlate] = useState(v.plate), [cap, setCap] = useState(String(v.capacity));
  const run = (path, method, body) => call(path, method, body).then(() => { setMsg(''); reload(); }).catch(e => setMsg(e.message));
  const assign = (k, id) => run('/api/admin/vehicles/' + v.id, 'PUT', { driver_id: v.driver_id, conductor_id: v.conductor_id, [k]: id });
  const pick = (role, k) => <View style={a.list}>{[{ id: null, name: 'None' }, ...crew.filter(c => c.role === role)].map(c =>
    <TouchableOpacity key={String(c.id)} style={[a.pill, v[k] === c.id && a.pillOn]} onPress={() => assign(k, c.id)}><Text style={v[k] === c.id ? a.pillTxtOn : a.pillTxt}>{c.name}</Text></TouchableOpacity>)}</View>;
  return (<View style={[a.card, a.tile]}><Text style={a.b}>{v.plate} · {v.capacity} seats</Text>
    <Text style={[a.mut, { marginTop: 10 }]}>Driver</Text>{pick('driver', 'driver_id')}<Text style={a.mut}>Conductor</Text>{pick('conductor', 'conductor_id')}
    <Text style={[a.mut, { marginTop: 10 }]}>Approved routes (tap to add or remove)</Text>
    <View style={a.list}>{routes.map(r => { const on = v.routes.includes(r.id); return (<TouchableOpacity key={r.id} style={[a.pill, on && a.pillOn]} onPress={() => run(`/api/admin/vehicles/${v.id}/routes/${r.id}`, 'PUT', { approved: !on })}>
      <Text style={on ? a.pillTxtOn : a.pillTxt}>{r.origin} → {r.destination}</Text></TouchableOpacity>); })}</View>
    <View style={[a.row, { marginTop: 12 }]}><TouchableOpacity onPress={() => setEdit(!edit)}><Text style={a.link}>{edit ? 'Close editor' : 'Edit plate / seats'}</Text></TouchableOpacity>
      <ConfirmLink label="Remove vehicle" onConfirm={() => call('/api/admin/vehicles/' + v.id, 'DELETE').then(reload).catch(e => setMsg(e.message))} /></View>
    {edit && <><Text style={a.lbl}>Plate number</Text><TextInput style={a.in} autoCapitalize="characters" value={plate} onChangeText={setPlate} />
      <Text style={a.lbl}>Number of passenger seats</Text><TextInput style={a.in} keyboardType="numeric" value={cap} onChangeText={setCap} />
      <TouchableOpacity style={a.btn} onPress={() => run(`/api/admin/vehicles/${v.id}/details`, 'PUT', { plate, capacity: cap }).then(() => setEdit(false))}><Text style={a.btnTxt}>Save changes</Text></TouchableOpacity></>}
    {!!msg && <Text style={a.err}>{msg}</Text>}</View>);
}

function Auth({ onLogin }) {
  const [reg, setReg] = useState(false), [f, setF] = useState({ name: '', email: '', pass: '' }), [err, setErr] = useState(''), [server, setServer] = useState(API), [showConn, setShowConn] = useState(false), [conn, setConn] = useState('');
  const changeServer = v => { setServer(v); API = v.trim().replace(/\/+$/, '') || API; }; // lets you type your computer's current IP when the automatic one is wrong
  const test = () => { setConn('Testing…'); fetch(API + '/api/routes').then(r => setConn(r.status === 401 ? '✔ Server reachable. You can log in.' : 'Reached something, but status ' + r.status))
    .catch(e => setConn('✖ Cannot reach ' + API + '. Check: backend running, same Wi-Fi, IP correct, firewall. (' + (e.message || e) + ')')); };
  const submit = () => fetch(API + (reg ? '/api/register' : '/api/login'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(f) })
    .then(async r => { const d = await r.json(); if (!r.ok) throw new Error(d.error); onLogin(d); })
    .catch(e => setErr(/fetch|Network request|Connect/i.test(e.message) ? 'Cannot reach the server at ' + API + '. Open Connection settings below to test or change the address.' : e.message));
  return (<SafeAreaView style={s.page}><View style={[s.wrap, { padding: 24, justifyContent: 'center' }]}>
    <Text style={s.title}>Student PUV Reservation</Text>
    <Text style={s.mut}>{reg ? 'Create your account' : 'Demo (password 1234): student@, newstudent@ (not yet verified), driver@, conductor@ or admin@mdc.edu.ph'}</Text>
    {reg && <TextInput style={s.in} placeholder="Full name" value={f.name} onChangeText={v => setF({ ...f, name: v })} />}
    <TextInput style={s.in} placeholder="Email" autoCapitalize="none" value={f.email} onChangeText={v => setF({ ...f, email: v })} />
    <TextInput style={s.in} placeholder="Password" secureTextEntry value={f.pass} onChangeText={v => setF({ ...f, pass: v })} />
    {!!err && <Text style={s.err}>{err}</Text>}
    <TouchableOpacity style={s.btn} onPress={submit}><Text style={s.btnTxt}>{reg ? 'Register' : 'Log in'}</Text></TouchableOpacity>
    {!reg && <Text style={[s.mut, { marginTop: 8 }]}>Forgot your password? Ask the administrator to reset it.</Text>}
    <TouchableOpacity onPress={() => { setReg(!reg); setErr(''); }}><Text style={[s.link, { marginTop: 12 }]}>{reg ? 'Have an account? Log in' : 'New student? Register'}</Text></TouchableOpacity>
    <TouchableOpacity onPress={() => setShowConn(!showConn)}><Text style={[s.link, { marginTop: 12 }]}>Connection settings</Text></TouchableOpacity>
    {showConn && <View><Text style={s.mut}>Server address (your computer's IPv4 address, port 4000)</Text>
      <TextInput style={s.in} autoCapitalize="none" value={server} onChangeText={changeServer} />
      <TouchableOpacity style={s.btn} onPress={test}><Text style={s.btnTxt}>Test connection</Text></TouchableOpacity>{!!conn && <Text style={s.mut}>{conn}</Text>}</View>}
  </View></SafeAreaView>);
}

const C = { bg: '#FBF8EE', cream: '#F3EAC8', brown: '#3E362E', gold: '#E6A92B', line: '#E2D8B4', mute: '#7B7261' }; // student/driver theme (cream + brown)
const s = StyleSheet.create({
  page: { flex: 1, backgroundColor: '#ECE6D2', alignItems: 'center' }, wrap: { flex: 1, width: '100%', maxWidth: 480, backgroundColor: C.bg }, frame: { flex: 1, width: '100%', backgroundColor: C.bg },
  top: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingHorizontal: 20, paddingTop: 18, paddingBottom: 8 },
  hi: { fontSize: 22, fontWeight: '700', color: C.brown }, hiSub: { color: C.mute, marginTop: 2 },
  avatar: { width: 42, height: 42, borderRadius: 21, backgroundColor: C.brown, alignItems: 'center', justifyContent: 'center' }, avTxt: { color: '#fff', fontWeight: '700' },
  side: { width: 220, backgroundColor: C.cream, padding: 16, paddingTop: 28 }, logo: { fontSize: 18, fontWeight: '800', color: C.brown, marginBottom: 24 },
  navItem: { flexDirection: 'row', alignItems: 'center', gap: 10, padding: 12, borderRadius: 14, marginBottom: 6 }, navOn: { backgroundColor: C.brown },
  navTxt: { color: C.brown, fontWeight: '600' }, navTxtOn: { color: '#fff', fontWeight: '700' },
  bottom: { flexDirection: 'row', backgroundColor: '#fff', borderTopWidth: 1, borderColor: C.line, paddingVertical: 8 },
  bn: { flex: 1, alignItems: 'center', paddingVertical: 4 }, bnIc: { fontSize: 22 }, bnTxt: { fontSize: 11, color: C.mute }, bnOn: { color: C.brown, fontWeight: '700' },
  title: { fontSize: 22, fontWeight: '800', color: C.brown }, link: { color: C.brown, fontWeight: '700', textDecorationLine: 'underline' },
  tabs: { flexDirection: 'row', gap: 8, paddingHorizontal: 16, paddingVertical: 10 },
  tab: { paddingHorizontal: 16, paddingVertical: 9, borderRadius: 20, backgroundColor: C.cream, borderWidth: 1, borderColor: C.line }, tabOn: { backgroundColor: C.brown, borderColor: C.brown },
  tabTxt: { color: C.brown, fontWeight: '600' }, tabTxtOn: { color: '#fff', fontWeight: '700' },
  h: { fontSize: 18, fontWeight: '800', color: C.brown, marginBottom: 12, letterSpacing: 0.3 }, b: { fontWeight: '700', color: C.brown },
  mut: { color: C.mute, marginTop: 2 }, ok: { color: '#2F7D4F', marginTop: 4, fontWeight: '600' }, err: { color: '#B3261E', marginVertical: 6 },
  card: { backgroundColor: C.cream, borderRadius: 18, padding: 16, marginBottom: 12 },
  list: { flexDirection: 'row', flexWrap: 'wrap', gap: 12 }, tile: { backgroundColor: C.cream, borderRadius: 18, padding: 16, flexGrow: 1, flexBasis: 280 },
  mapBox: { backgroundColor: '#EDE6CC', borderRadius: 20, padding: 20, justifyContent: 'center' }, slots: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginVertical: 10 },
  slot: { borderWidth: 1.5, borderColor: C.brown, borderRadius: 12, paddingHorizontal: 12, paddingVertical: 7 }, slotOn: { backgroundColor: C.brown },
  held: { backgroundColor: C.cream, borderStyle: 'dashed' }, paidSeat: { backgroundColor: '#F6D98B', borderColor: C.gold }, selSeat: { borderColor: '#B3261E', borderWidth: 3 },
  pickedFree: { backgroundColor: '#FDE7A8', borderColor: '#B3261E', borderWidth: 3 },
  alert: { backgroundColor: C.brown, borderRadius: 14, padding: 14, marginBottom: 12, flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 10 },
  alertTxt: { color: '#fff', fontWeight: '700', flex: 1 }, alertX: { color: C.gold, fontWeight: '700' },
  pill: { alignSelf: 'flex-start', backgroundColor: C.brown, borderRadius: 14, paddingHorizontal: 12, paddingVertical: 4, marginVertical: 8 }, pillTxt: { color: '#fff', fontSize: 12, fontWeight: '700' },
  fare: { fontSize: 22, fontWeight: '800', color: C.brown },
  row: { flexDirection: 'row', justifyContent: 'space-between', marginTop: 8, gap: 8 }, small: { paddingVertical: 4 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginVertical: 16 },
  seat: { width: 56, height: 48, borderRadius: 10, borderWidth: 1.5, borderColor: C.brown, backgroundColor: '#fff', alignItems: 'center', justifyContent: 'center' },
  driver: { backgroundColor: C.cream, borderStyle: 'dashed' }, taken: { backgroundColor: '#E4DFD0', borderColor: '#E4DFD0' }, pick: { backgroundColor: C.brown },
  btn: { backgroundColor: C.brown, padding: 14, borderRadius: 24, alignItems: 'center', marginTop: 10 }, btnTxt: { color: '#fff', fontWeight: '700', letterSpacing: 0.5 },
  in: { borderWidth: 1, borderColor: C.line, backgroundColor: '#fff', borderRadius: 12, padding: 12, marginTop: 10 },
  line: { height: 8, backgroundColor: C.line, borderRadius: 4, marginVertical: 24 }, dot: { position: 'absolute', top: -6, width: 20, height: 20, borderRadius: 10, backgroundColor: C.gold },
});
const A = { bg: '#F4F7FD', blue: '#2563EB', ink: '#1E2A4A', mute: '#7C89A6', line: '#E3E9F6' }; // admin dashboard theme (blue)
const a = StyleSheet.create({
  page: { flex: 1, backgroundColor: '#E6ECF8', alignItems: 'center' }, frame: { flex: 1, width: '100%', backgroundColor: A.bg },
  top: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingHorizontal: 20, paddingTop: 18, paddingBottom: 8 },
  hi: { fontSize: 18, fontWeight: '700', color: A.ink }, hiSub: { color: A.mute, marginTop: 2 },
  avatar: { width: 42, height: 42, borderRadius: 21, backgroundColor: A.blue, alignItems: 'center', justifyContent: 'center' }, avTxt: { color: '#fff', fontWeight: '700' },
  side: { width: 84, backgroundColor: '#fff', alignItems: 'center', paddingTop: 28 },
  logo: { fontSize: 13, fontWeight: '800', color: '#fff', backgroundColor: A.blue, width: 46, height: 46, borderRadius: 14, textAlign: 'center', lineHeight: 46, marginBottom: 28, overflow: 'hidden' },
  navItem: { width: 48, height: 48, borderRadius: 14, alignItems: 'center', justifyContent: 'center', marginBottom: 10 }, navOn: { backgroundColor: '#E3EDFF' },
  bottom: { flexDirection: 'row', backgroundColor: '#fff', borderTopWidth: 1, borderColor: A.line, paddingVertical: 8 },
  bn: { flex: 1, alignItems: 'center', paddingVertical: 4 }, bnIc: { fontSize: 22 }, bnTxt: { fontSize: 11, color: A.mute }, bnOn: { color: A.blue, fontWeight: '700' },
  title: { fontSize: 26, fontWeight: '800', color: A.ink }, h: { fontSize: 17, fontWeight: '800', color: A.ink, marginBottom: 12 }, b: { fontWeight: '700', color: A.ink },
  mut: { color: A.mute, marginTop: 2 }, ok: { color: '#15803D', marginTop: 4, fontWeight: '600' }, err: { color: '#B91C1C', marginVertical: 6 }, link: { color: A.blue, fontWeight: '700' },
  card: { backgroundColor: '#fff', borderRadius: 20, padding: 18, marginBottom: 16, shadowColor: '#5B7BD5', shadowOpacity: 0.08, shadowRadius: 16, shadowOffset: { width: 0, height: 6 } },
  in: { borderWidth: 1, borderColor: A.line, backgroundColor: '#fff', borderRadius: 12, padding: 12, marginTop: 10 },
  statRow: { flexDirection: 'row', gap: 12, marginVertical: 12, flexWrap: 'wrap' }, stat: { flexGrow: 1, flexBasis: 140, backgroundColor: '#fff', borderRadius: 20, padding: 16 },
  ico: { width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center', marginBottom: 10 }, statNum: { fontSize: 28, fontWeight: '800', color: A.ink },
  row: { flexDirection: 'row', justifyContent: 'space-between' },
  chart: { flexDirection: 'row', alignItems: 'flex-end', justifyContent: 'space-around', height: 190, marginTop: 12 }, barWrap: { alignItems: 'center', flex: 1 },
  bar: { width: '55%', maxWidth: 36, backgroundColor: A.blue, borderRadius: 8 }, barLbl: { fontSize: 11, color: A.mute, marginTop: 4 },
  gauge: { backgroundColor: '#DCE8FF', borderRadius: 20, padding: 20, marginBottom: 16, alignItems: 'center' }, big: { fontSize: 44, fontWeight: '800', color: A.blue },
  track: { height: 12, width: '100%', backgroundColor: '#fff', borderRadius: 6, marginVertical: 12, overflow: 'hidden' }, fill: { height: 12, backgroundColor: A.blue, borderRadius: 6 },
  list: { flexDirection: 'row', flexWrap: 'wrap', gap: 12 }, tile: { flexGrow: 1, flexBasis: 420, marginBottom: 0 },
  chip: { flexGrow: 1, flexBasis: 200, backgroundColor: '#fff', borderRadius: 16, padding: 14 }, chipAmt: { fontSize: 20, fontWeight: '800', color: '#15803D', marginTop: 2 },
  lbl: { fontWeight: '700', color: A.ink, fontSize: 13, marginTop: 12 },
  pill: { paddingHorizontal: 12, paddingVertical: 7, borderRadius: 16, backgroundColor: '#EEF3FF', borderWidth: 1, borderColor: A.line }, pillOn: { backgroundColor: A.blue, borderColor: A.blue },
  pillTxt: { color: A.ink, fontWeight: '600', fontSize: 13 }, pillTxtOn: { color: '#fff', fontWeight: '700', fontSize: 13 },
  btn: { backgroundColor: A.blue, padding: 12, borderRadius: 12, alignItems: 'center', marginTop: 10 }, btnTxt: { color: '#fff', fontWeight: '700' },
  up: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 10, borderBottomWidth: 1, borderColor: A.line },
});