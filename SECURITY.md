# Security notes (OWASP Top 10:2025)

The server (`server.js`) has a **security layer** at the top of the file (look for `SECURITY LAYER`). The table shows what each OWASP Top 10:2025 category means for this system, what was added, and how to try it.

| OWASP 2025 | What the risk is | What the system does | How to try it |
|---|---|---|---|
| A01 Broken Access Control | A user reaches data or actions that are not theirs | Every route has a guard (`auth()`, `crew`, `admin`) and checks that the record belongs to the caller (own reservations, own trip). Denied attempts are logged. | Log in as a student and open an admin address; you get "Not allowed" and `ACCESS_DENIED` appears in the security log. |
| A02 Security Misconfiguration | Unsafe defaults | Security headers, no framework banner, small request size limit, CORS allow-list (`CORS_ORIGIN`), warning if the secret key is missing or short, the server refuses to start in production without `JWT_SECRET`. | Start the server without `JWT_SECRET`: a warning is printed. |
| A03 Software Supply Chain Failures | Vulnerable or tampered packages | Exact package versions in `package.json`; use `npm ci` with the lock file; run `npm run audit` before the demo. | Run `npm run audit`. |
| A04 Cryptographic Failures | Weak protection of secrets | Passwords hashed with bcrypt (cost 12); reset codes stored only as SHA-256 hashes; tickets signed with HMAC (80-bit) and compared in constant time; tokens expire after 12 hours. | Open the `users` table: no readable passwords. |
| A05 Injection | Text typed by a user runs as a command | Every SQL query uses `?` placeholders; free text is cleaned and length-limited; ids and seat numbers must be whole numbers. | Register with the email `' OR 1=1 --`: it is rejected. |
| A06 Insecure Design | The design allows abuse | Rate limits, at most 3 unpaid seats per student, 10-minute seat hold, fares always computed by the server. | Reserve 4 seats without paying: the 4th is refused. |
| A07 Authentication Failures | Guessing or stealing logins | Password rules (8+ characters, letter and number), lockout after 8 wrong passwords for 15 minutes, same answer for unknown email or wrong password, 5 wrong reset codes cancel the codes. | Enter a wrong password 8 times: the account locks and an ALERT line is printed. |
| A08 Software or Data Integrity Failures | Forged or altered data | The token algorithm is fixed (HS256); signed tickets; the app never sends amounts that the server trusts. | Change one character of the token: the server answers "Please log in again". |
| A09 Security Logging & Alerting Failures | Attacks go unnoticed | `audit_log` table and console: logins, failures, lockouts, resets, denied access, rate limits and every admin change. The admin can read it under Accounts > Show security log. Kept 90 days. | Fail a login, then open the security log. |
| A10 Mishandling of Exceptional Conditions | Errors reveal details or leave the system unsafe | Unknown addresses and malformed requests get a short safe answer; errors never show internals; failures deny access (fail closed); unhandled errors are logged. | Send broken JSON to `/api/login`: "Invalid request." |

## Settings (environment variables)
- `JWT_SECRET`: a long random text (32+ characters). Required in production.
- `CORS_ORIGIN`: the web address of the app, e.g. `https://myapp.example`. Several can be separated by commas.
- `NODE_ENV=production`: turns on HTTPS-only headers and the secret key check.
- `SECURITY_RELAXED=1`: switches off the rate limits (only for load tests).
- `SCHOOL_EMAIL_DOMAINS`: school email domains (hint for the admin only).

## Known limits (state these in the thesis)
- The sandbox payment is approved by the student's own session. A real gateway sends a signed message from its own server.
- Rate limits and lockouts are kept in memory and reset when the server restarts.
- Reset codes are printed in the server console (no mail server in the demo).
- No second step of login (MFA) and no HTTPS on the local demo. A real deployment needs HTTPS.
