-- Seven entities from Chapter 2, Figure 7 (ERD), plus the Sprint 4 'schedules', Sprint 5 'settings' and 'password_resets' tables (add them to the ERD). Import with phpMyAdmin (XAMPP) or: mysql -u root < schema.sql
-- WARNING: this script recreates the demo database (old demo data is erased). Sprint 4 adds: discount verification (users),
-- 10-minute expiry of unpaid seats (reservations.cancel_reason) and daily trips (schedules + trips.trip_date).
DROP DATABASE IF EXISTS puv_reservation;
CREATE DATABASE puv_reservation;
USE puv_reservation;
CREATE TABLE users (id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(100) NOT NULL, email VARCHAR(120) NOT NULL UNIQUE,
  password_hash VARCHAR(100) NOT NULL, role ENUM('student','driver','conductor','admin') NOT NULL DEFAULT 'student', created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  -- Student discount is NOT automatic: the student applies (school + student ID number) and the admin approves. Only 'approved' gets the discount.
  discount_status ENUM('none','pending','approved','rejected') NOT NULL DEFAULT 'none', school VARCHAR(100) NULL, student_id_no VARCHAR(40) NULL,
  active TINYINT NOT NULL DEFAULT 1); -- active=0: deactivated driver/conductor (cannot log in; history is kept). Admins never delete accounts or see passwords.
-- Single-use password reset / invitation codes. Only a SHA-256 hash is stored; a code expires after 30 minutes.
CREATE TABLE password_resets (id INT AUTO_INCREMENT PRIMARY KEY, user_id INT NOT NULL, token_hash CHAR(64) NOT NULL, expires_at DATETIME NOT NULL, used TINYINT NOT NULL DEFAULT 0,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE);
CREATE TABLE routes (id INT AUTO_INCREMENT PRIMARY KEY, origin VARCHAR(60) NOT NULL, destination VARCHAR(60) NOT NULL, vehicle_type VARCHAR(30),
  fare DECIMAL(6,2) NOT NULL DEFAULT 0, origin_lat DOUBLE, -- fare is legacy and unused: fares are computed from the distance (see settings)
  origin_lng DOUBLE, dest_lat DOUBLE, dest_lng DOUBLE,
  active TINYINT NOT NULL DEFAULT 1); -- active=0: removed by the admin but kept because it has booking history
-- Terminals the admin picks from when creating a route (the server also creates this table automatically).
CREATE TABLE terminals (id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(80) NOT NULL UNIQUE, lat DOUBLE NOT NULL, lng DOUBLE NOT NULL);
CREATE TABLE vehicles (id INT AUTO_INCREMENT PRIMARY KEY, plate VARCHAR(20) UNIQUE, capacity INT NOT NULL DEFAULT 14, vehicle_type VARCHAR(30) NOT NULL DEFAULT 'Jeepney', -- Jeepney | UV Express | Bus: decides how the seat map is drawn
  driver_id INT, conductor_id INT NULL, active TINYINT NOT NULL DEFAULT 1, -- active=0: removed but kept for history
  FOREIGN KEY (driver_id) REFERENCES users(id), FOREIGN KEY (conductor_id) REFERENCES users(id));
-- A schedule is the repeating timetable entry ("Route A leaves at 7:30"). The server creates one fresh trip from it for every day.
CREATE TABLE schedules (id INT AUTO_INCREMENT PRIMARY KEY, route_id INT NOT NULL, vehicle_id INT NOT NULL, depart_time TIME NOT NULL, active TINYINT NOT NULL DEFAULT 1,
  UNIQUE KEY one_slot (route_id, vehicle_id, depart_time), FOREIGN KEY (route_id) REFERENCES routes(id), FOREIGN KEY (vehicle_id) REFERENCES vehicles(id));
-- A trip is ONE departure on ONE date, so every day starts with Scheduled status and empty seats. schedule_id is NULL for "start now" trips.
CREATE TABLE trips (id INT AUTO_INCREMENT PRIMARY KEY, schedule_id INT NULL, route_id INT NOT NULL, vehicle_id INT NOT NULL, depart_time TIME NOT NULL, trip_date DATE NOT NULL,
  status ENUM('Scheduled','Ongoing','Ended') NOT NULL DEFAULT 'Scheduled', on_demand TINYINT NOT NULL DEFAULT 0,
  UNIQUE KEY one_per_day (schedule_id, trip_date), FOREIGN KEY (schedule_id) REFERENCES schedules(id),
  FOREIGN KEY (route_id) REFERENCES routes(id), FOREIGN KEY (vehicle_id) REFERENCES vehicles(id));
-- Which routes each vehicle is approved to run (set by the admin; crew can only start trips on these).
CREATE TABLE vehicle_routes (vehicle_id INT NOT NULL, route_id INT NOT NULL, PRIMARY KEY (vehicle_id, route_id),
  FOREIGN KEY (vehicle_id) REFERENCES vehicles(id), FOREIGN KEY (route_id) REFERENCES routes(id));
-- cancel_reason is 'user' (student cancelled) or 'expired' (not paid within 10 minutes). Both free the seat.
-- "active" is NULL once cancelled, so the UNIQUE key blocks double booking at the database level (Process 3.0).
CREATE TABLE reservations (id INT AUTO_INCREMENT PRIMARY KEY, trip_id INT NOT NULL, user_id INT NULL, seat_no INT NOT NULL,
  fare DECIMAL(6,2) NOT NULL, status ENUM('Reserved','Paid','Boarded','Alighted','NoShow','Cancelled') NOT NULL DEFAULT 'Reserved', source ENUM('app','walkin') NOT NULL DEFAULT 'app', pickup_lat DOUBLE NULL, pickup_lng DOUBLE NULL, pickup_km DOUBLE NULL, cancel_reason VARCHAR(10) NULL, cancelled_at TIMESTAMP NULL, disc_rate DECIMAL(3,2) NOT NULL DEFAULT 0, board_km DOUBLE NULL, drop_km DOUBLE NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  active TINYINT AS (IF(status IN ('Reserved','Paid','Boarded'),1,NULL)) STORED, UNIQUE KEY one_seat (trip_id, seat_no, active),
  FOREIGN KEY (trip_id) REFERENCES trips(id), FOREIGN KEY (user_id) REFERENCES users(id));
CREATE TABLE payments (id INT AUTO_INCREMENT PRIMARY KEY, reservation_id INT NOT NULL UNIQUE, amount DECIMAL(6,2), method VARCHAR(20),
  reference VARCHAR(60), status VARCHAR(20), refund DECIMAL(6,2) NOT NULL DEFAULT 0, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, FOREIGN KEY (reservation_id) REFERENCES reservations(id)); -- Sprint 3: sandbox payments
CREATE TABLE location_logs (id BIGINT AUTO_INCREMENT PRIMARY KEY, trip_id INT NOT NULL, lat DOUBLE NOT NULL, lng DOUBLE NOT NULL,
  recorded_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, FOREIGN KEY (trip_id) REFERENCES trips(id));
-- Fare rules edited in Admin > Settings (the server inserts the default values on first start): student_discount %, senior_discount %,
-- min_fare (pesos, covers the first base_km kilometres), per_km (pesos for each further full km), rounding (ceil | nearest | none).
CREATE TABLE settings (k VARCHAR(40) PRIMARY KEY, v VARCHAR(40) NOT NULL);
-- Security log (OWASP A09): login results, lockouts, password resets, blocked requests and every change made by the admin. Kept for 90 days.
CREATE TABLE audit_log (id BIGINT AUTO_INCREMENT PRIMARY KEY, at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, user_id INT NULL, event VARCHAR(40) NOT NULL, ip VARCHAR(45), detail VARCHAR(200), KEY by_time (at));