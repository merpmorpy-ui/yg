# Student PUV Reservation System

A web app where student commuters reserve a seat on a public utility vehicle (jeepney, UV Express or bus), see where it is, and know the fare. It is a sample project for Software Engineering 1 at Metro Dumaguete College.

## Features

- **Students:** search routes, pick a seat on a seat map, pay through a sandbox, get a QR e-ticket, track the vehicle, and apply for a student discount.
- **Drivers and conductors:** start trips, scan e-tickets and mark walk-in passengers.
- **Administrators:** manage routes, fare rules, vehicles, schedules, crew accounts and discount requests, and view reports.

## Built with

- React Native (Expo) for the screens
- Node.js, Express and Socket.IO for the server
- MySQL for the database

## Project layout

| Path                | Contents             |
| ------------------- | -------------------- |
| `src/`              | App screens          |
| `server/server.js`  | API and live updates |
| `server/schema.sql` | Database tables      |

## Run it on your computer

1. Start MySQL (XAMPP) and import `server/schema.sql`. This erases any existing `puv_reservation` database.
2. Server: `cd server && npm install && npm start`
3. App, from the project root: `npm install && npx expo start --web`

## Note

This is a demo. Payment is a sandbox, so no real money moves, and vehicle movement can be simulated.

## Demo accounts

On first run the server creates sample data. The password is `1234`.

| Role                        | Email                   |
| --------------------------- | ----------------------- |
| Student (discount approved) | `student@mdc.edu.ph`    |
| Student (not verified)      | `newstudent@mdc.edu.ph` |
| Driver                      | `driver@mdc.edu.ph`     |
| Conductor                   | `conductor@mdc.edu.ph`  |

An administrator account is also created. Change its default password before putting the app online.

## Online setup

The server reads these environment variables: `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASS`, `DB_NAME`, `DB_SSL` (set to `1` for a database that requires SSL), `JWT_SECRET`, `CORS_ORIGIN`, `NODE_ENV`. The app reads `EXPO_PUBLIC_API_URL`, the address of the server.
