# Noavaran Service — cPanel deployment

The GitHub workflow `.github/workflows/deploy-host.yml` deploys the static website and Node API separately using dedicated FTPS accounts.

## 1. Create two restricted FTP accounts in cPanel

Use **cPanel → FTP Accounts**. Do not use the main cPanel account password.

Create:

- Website account: directory `/home/noavaran/public_html`
- API account: directory `/home/noavaran/noavaran_api`

Each account must be restricted to its own directory. Do not grant either FTP account access to the whole home directory, `nodevenv`, logs, or other account files.

Use explicit FTPS on port 21. The FTP server can be the hosting shared IP `89.144.145.216` if the provider's FTP hostname is not yet resolving.

## 2. Add GitHub Actions repository secrets

Open the repository → **Settings → Secrets and variables → Actions → New repository secret**.

Add these six secrets (values come from the FTP accounts you just created):

- `CPANEL_FRONTEND_FTP_SERVER`
- `CPANEL_FRONTEND_FTP_USERNAME`
- `CPANEL_FRONTEND_FTP_PASSWORD`
- `CPANEL_BACKEND_FTP_SERVER`
- `CPANEL_BACKEND_FTP_USERNAME`
- `CPANEL_BACKEND_FTP_PASSWORD`

Never commit credentials into repository files or send them in chat.

## 3. First backend installation (one-time)

The workflow uploads `backend/app.js`, `backend/package.json` and `backend/schema.sql` into `/home/noavaran/noavaran_api`. It also uploads a Passenger restart marker.

In cPanel → **Setup Node.js App**, keep the existing application root `noavaran_api`, application URL `noavaranservice.ir/api`, startup file `app.js`, and the existing environment variables.

After the first API deployment, click **Run NPM Install** for that Node application so `pg` and `multer` are installed, then click **Restart**. Later deployments update code and request Passenger to restart automatically.

Keep these environment variables in cPanel, not GitHub:
`DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `TELEGRAM_WEBHOOK_SECRET`, `PUBLIC_BASE_URL`.

## 4. Deploy

Once both sets of secrets exist, push to `main` or run **Actions → Deploy Noavaran Service to cPanel → Run workflow**.

If a set of secrets is absent, that part of deployment is skipped. GitHub Actions logs report which part was skipped.

## Important status

A successful FTP upload is not the same as a verified live application. After deployment, verify:

- `https://noavaranservice.ir/` serves the website.
- `https://noavaranservice.ir/api/health` (or the mounted API health route) responds with JSON and reports database connectivity.
- A test request is stored in PostgreSQL and the Telegram owner receives a notification.
- An uploaded attachment can be retrieved by the authorized admin workflow.

Do not collect real customer requests until API, database, Telegram and attachment access have been tested. Uploaded files are stored under the Node app's `uploads` directory and must be included in hosting backups.
