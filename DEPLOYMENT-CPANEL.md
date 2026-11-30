# Noavaran Service — FTP-free cPanel deployment

The website and Node API are deployed from this public GitHub repository to the existing cPanel account without FTP.

## One-time server setup

The repository is cloned at:

`/home/noavaran/noavaran-service-demo`

The deployment script is:

`/home/noavaran/noavaran-service-demo/deploy-cpanel.sh`

Run it once manually from cPanel Terminal:

```bash
chmod 700 /home/noavaran/noavaran-service-demo/deploy-cpanel.sh
/bin/bash /home/noavaran/noavaran-service-demo/deploy-cpanel.sh
```

The script fetches and fast-forward pulls `main`, publishes `index.html` and `.nojekyll` to `public_html`, and publishes only `backend/app.js` and `backend/package.json` to the Node application root. It does not overwrite `.htaccess`, cPanel environment variables, the existing database schema, uploads, logs, or the `node_modules` symlink. It installs npm dependencies only when the backend package manifest changes and writes Passenger's `tmp/restart.txt` marker after deployment.

Deployment logs are written to:

`/home/noavaran/logs/noavaran-deploy.log`

## Enable automatic updates

In cPanel → **Cron Jobs**, add a job with this schedule:

- Minute: `*/5`
- Hour: `*`
- Day: `*`
- Month: `*`
- Weekday: `*`

Command:

```bash
/bin/bash /home/noavaran/noavaran-service-demo/deploy-cpanel.sh
```

This checks GitHub every five minutes and deploys only when the remote `main` branch has a new commit. No FTP account or GitHub deployment password is required because the repository is public.

## Safety and verification

- Keep database credentials and Telegram secrets only in cPanel's Node.js environment variables.
- The script deliberately does not run `schema.sql` or modify existing database tables.
- It deliberately does not overwrite the cPanel `.htaccess` or `.user.ini`.
- After enabling the cron job, check the deployment log and verify the live website and API health route.
- A successful file deployment does not by itself prove end-to-end request, database, Telegram, or attachment functionality. Do not collect real customer requests until those tests pass.
