# Putting Square Market live

Three apps are deployed separately, each from its own GitHub repository.

| App | Folder | Install and build | Start |
|---|---|---|---|
| API | `api` | `npm ci --omit=dev` | `npm start` |
| Store | `web` | `npm ci && npm run build` | `npm start` |
| Dashboard | `dashboard` | `npm ci && npm run build` | `npm start` |

The API needs a host that keeps it running all the time (for example Railway or Render, on a plan that does not sleep):
it releases vendor earnings and rechecks payments on a timer. The store and dashboard can run on Vercel or any Node host.
All need Node 22 and HTTPS.

## 1. Database (MongoDB Atlas)

1. Create a database for the live store. Do not share it with the one you test on.
2. Turn on backups. **The free tier has no automatic backups**; choose a paid tier before taking real orders.
3. Under Network Access, allow your API host's addresses. Use a long, unique database password.

## 2. API settings

Set these in your host's environment settings, not in a file you commit. `.env.example` explains each one.

Required: `NODE_ENV=production`, `MONGODB_URI`, `JWT_SECRET`, `DATA_ENCRYPTION_KEY`, `CLIENT_URL` (store and dashboard
addresses, separated by a comma), `WEB_URL`, `DASHBOARD_URL`, `ADMIN_ALERT_EMAIL`, the KoraPay, Cloudinary and Brevo
values, and `RETURN_DAYS`.

For SMS: the BulkSMS values and `ADMIN_ALERT_PHONE`.

Make each secret with:

```
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
```

Keep a copy of `JWT_SECRET` and `DATA_ENCRYPTION_KEY` in a password manager. **If the encryption key is lost, vendors'
ID and account numbers cannot be recovered.**

Set the host's health check path to `/api/health`. It answers 200 only when the database is reachable.

## 3. Store and dashboard settings

These are read **when the site is built**, so rebuild after changing one.

- Store: `NEXT_PUBLIC_API_URL` (ending in `/api`), `NEXT_PUBLIC_SITE_URL`, `NEXT_PUBLIC_DASHBOARD_URL`, `NEXT_PUBLIC_SUPPORT_EMAIL`
- Dashboard: `NEXT_PUBLIC_API_URL`, `NEXT_PUBLIC_STORE_URL`

## 4. Order of the first release

1. Push all three repositories and wait for the checks on GitHub to pass.
2. Deploy the API, then open `https://<api>/api/health`.
3. Deploy the store and dashboard.
4. Create the admin account from your computer or the host's shell:
   `ADMIN_EMAIL=... ADMIN_PASSWORD=... npm run seed:admin` (with the live `MONGODB_URI`).
5. Sign in to the dashboard and turn on two-step sign-in. Save the backup codes.
6. If the database already holds vendors, run `npm run encrypt:data` once, with the live keys.
7. Set delivery fees, commission, payout rules and categories.
8. In KoraPay, switch to live keys and make sure notifications reach `https://<api>/api/webhooks/korapay`
   (through your webhook router, if you use one).
9. Place a small real order, then cancel it and send the refund.

## Watching it

- Add an uptime monitor (for example UptimeRobot) on `/api/health`, with alerts to your phone.
- The API emails `ADMIN_ALERT_EMAIL` when something fails, at most 10 times an hour. The full details are in the host's logs.
- The store and dashboard do not report crashes by email. Check their host's logs, or add a service such as Sentry.

## Backups and recovery

- Keep at least 7 days of database backups. **Once a month, restore one into a spare database** and check that orders are there.
- To go back to an earlier version of the code, redeploy the previous successful release from your host.
- If a secret leaks: replace it in the host settings and restart. A new `JWT_SECRET` signs everyone out. Keep the old
  `DATA_ENCRYPTION_KEY` safe: stored numbers were encrypted with it, and changing it needs them re-encrypted first.
- If you restore an old backup, compare payments since then with your KoraPay dashboard: money received is not undone.
