# Student PUV Reservation System: Prototype v0.3 (Sprints 1-3)

## 1. Database (XAMPP)
Start MySQL, then import `server/schema.sql` in phpMyAdmin.
WARNING: v0.3 recreates the `puv_reservation` database (adds the Paid/Boarded statuses), so old demo data is erased.

## 2. Backend
    cd server && npm install && npm start      # http://localhost:4000

## 3. App
    cd .. && npm install && npx expo install --fix && npx expo start --web
On a phone, set `API` at the top of App.js to your computer's LAN IP.

## Demo accounts (password 1234)
student@mdc.edu.ph, driver@mdc.edu.ph, admin@mdc.edu.ph

## Full flow test (use 3 browser windows)
1. Student: Routes > pick a trip > reserve a seat > My Trips > Pay now > GCash (sandbox) > Approve. The QR e-ticket appears.
2. Driver: Trips > Start trip and share GPS. Then Scan tickets: paste the ticket code (or scan the QR with the camera) and the passenger is marked Boarded. Scanning the same ticket again is rejected.
3. Admin: Report (utilization and collections), Bookings (reservations + payments), Fares & trips (edit a fare, add a trip time).

## Notes
- Payment is a SANDBOX simulation inside the server (no real gateway, no real money). A provider's test mode (e.g. PayMongo) would replace `/api/payments/checkout` and `/api/payments/sandbox`.
- Paid reservations cannot be cancelled (no refund rule is defined in your paper yet).
- Camera scanning needs a web browser on localhost/HTTPS; manual code entry works anywhere.
- Not built: walk-in seat updates, vehicle and driver-account management, Leaflet map.

## Thesis traceability
| Chapter 2 item | Where |
|---|---|
| 4.0 Process Payment and Issue E-Ticket | /api/payments/*, /api/reservations/:id/ticket, D4 payments table |
| QR libraries (qrcode, html5-qrcode) | server (qrcode), Scan screen (html5-qrcode) |
| Driver: scan/validate e-ticket | /api/tickets/validate (signed, single-use, trip-bound) |
| 6.0 Manage Operations and Reports | Admin screens, /api/admin/* |