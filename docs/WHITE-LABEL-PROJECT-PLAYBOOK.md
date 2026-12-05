# White-label Project Playbook — Noavaran Service

> Purpose: preserve the implementation knowledge and turn this project into a repeatable starting point for future business websites. This is an inventory and migration guide, not a claim that every brand value has already been extracted into configuration.

## 1. Product overview

A bilingual (Persian/English), responsive service-business website with:
- Public marketing website, service catalogue, service detail/SEO landing pages and contact channels.
- Customer registration/login, persistent customer session, request submission, tracking and customer account panel.
- Owner/admin, receptionist and technician workspaces with server-side role authorization.
- Service operations and price catalogue, scheduling, assignment, work reports and invoice approval.
- Attachments (photo/video/audio), notifications, maps/location selection and workshop details.
- PostgreSQL-backed Node.js API, cPanel deployment, GitHub-based source/deployment workflow.

## 2. Reusable core vs. per-business configuration

### Reusable core — keep the same for another service business
- Public website structure, responsive navigation, language switching, light/dark theme.
- Customer account and authentication flows; password hashing/session handling; customer request history.
- Request lifecycle, tracking codes, attachment handling and server-side validation.
- Role model and authorization boundaries: owner/admin, receptionist, technician.
- Technician assignment and work status/report workflow.
- Service/operation/price management and invoice lifecycle (technician draft → manager review → approved/rejected → completion).
- Notification center and unread/read behavior.
- Scheduling rules, availability checks, blocked dates/times and conflict prevention.
- Map/location picker and customer/workshop location handling.
- SEO page generation pattern, sitemap/robots conventions and deployment health checks.
- Audit/activity logging and safe deactivation of catalogue records instead of destructive deletion.

### Configuration that should change for each new business
- Brand/business name in Persian and English; logo, favicon, tagline and brand assets.
- Theme tokens: primary/navy, accent, neutral palette, typography and visual style.
- Domain, canonical base URL, public site title and SEO defaults.
- Phone numbers, WhatsApp, Telegram, Instagram, Eitaa, Rubika, Bale and other contact/social URLs.
- Address, workshop location coordinates, service area/cities, business hours and timezone.
- Service catalogue: Persian/English names, descriptions, categories, images, enabled operations and SEO slugs.
- Price catalogue, currency label, pricing model (fixed / negotiable / both) and invoice approval policy.
- Business-specific request form fields and attachment limits, where required.
- Notification providers and credentials; these must be secrets/environment variables, not committed to Git.
- Locale defaults, language availability, date/calendar format and currency formatting.
- App-store links and mobile app branding, when a mobile app is actually released.

## 3. Noavaran-specific configuration currently known

- Brand: نوآوران سرویس / Noavaran Service.
- Domain: https://noavaranservice.ir
- Instagram: https://instagram.com/noavaran.service
- WhatsApp: https://wa.me/989128468437
- Telegram: https://t.me/Noavaranservice78
- Eitaa: https://eitaa.com/Noavaranservice
- Rubika: https://rubika.ir/Noavaranservice
- Bale: https://bale.ai/Noavaranservice
- Phone: +989128468437
- Market/locale: Iran; Persian + English; Jalali date display/picker; Toman/Rial price labels should be explicitly configured.
- Service area: multiple cities; Tehran and surrounding cities with coordination.
- Visual direction: professional/custom; navy + turquoise + silver is the preferred current direction, with dark/light modes.
- Pricing workflow selected: both fixed and negotiable prices; manager approves invoices.

These values belong in a per-site configuration file or admin settings in a white-label version, not scattered literals in HTML/JavaScript.

## 4. Current service catalogue seed

The current Noavaran catalogue includes:
1. تعمیر یخچال خانگی و فروشگاهی
2. تعمیر سردخانه
3. تعمیر کولر گازی
4. تعمیر کمپرسورهای اسکرو و پیستونی
5. تعمیر درایرهای تبریدی
6. تعمیر لوازم خانگی گازسوز (اجاق گاز، فر، بخاری، آبگرمکن)
7. تعمیر لباسشویی
8. تعمیر فر برقی و هود و توستر
9. تعمیر ماشین‌آلات بسته‌بندی (حجمی، توزین‌دار، ساشه) و پیلوپک
10. نصب و تعویض سینک و روشویی
11. نصب، راه‌اندازی و سرویس بویلر
12. نصب، راه‌اندازی و تعمیر دستگاه تصفیه آب صنعتی
13. ساخت و تعمیر تابلو برق صنعتی

A new business should receive its own service seed and service images. Do not copy Noavaran's service list by default.

## 5. Roles and permissions

- **Owner:** full control; manages business settings and staff accounts; can add/deactivate receptionist and technician accounts; sees audit/report history.
- **Admin/manager:** manages services, prices, requests, scheduling, assignments and invoice review according to configured permissions.
- **Receptionist:** handles incoming requests, reviews requested dates, accepts/rejects or proposes alternatives, and assigns technicians; no owner-level account management.
- **Technician:** sees assigned jobs, updates permitted job statuses, records diagnosis/work performed, adds labor/parts invoice lines, submits invoice for review and completes work only after required approval.
- **Customer:** registers/signs in, creates requests, attaches files, tracks requests, receives notifications and views final invoice when available.

Enforce permissions in API routes as well as hiding UI controls. Never rely on frontend-only role checks.

## 6. Main workflows

### Customer
1. Select service and (where configured) operation.
2. Enter contact/details, requested schedule and location.
3. Attach supported photos/videos/audio.
4. Submit and receive tracking code.
5. Sign in to view requests, status, schedule, messages/notifications and final invoice.
6. Persistent secure session; explicit logout revokes session.

### Scheduling and assignment
- Validate dates/times on the server.
- Respect business hours, disabled weekdays, blocked dates/time windows and technician availability.
- Prevent overlapping jobs for the same technician.
- Support manager approval/rejection and alternative time proposals.
- Display dates using the configured locale/calendar.

### Technician and invoice
1. Technician opens an assigned job and starts work.
2. Diagnosis, work report and invoice draft autosave so refresh does not lose in-progress work.
3. Invoice lines support labor and parts, catalogue items and manual lines.
4. Technician submits invoice.
5. Manager approves or rejects with a review note.
6. Completion is gated by invoice approval when that policy is enabled.
7. Approved invoice can be printed or prepared as a WhatsApp message; WhatsApp sending still requires the manager to press Send in WhatsApp.

### Admin request organization
Separate request lists/sections by lifecycle state (for example awaiting schedule approval, approved/ready, in progress, completed, cancelled) rather than one crowded list.

## 7. Technical structure (current repository)

- `index.html`: public site and customer-facing account/request UI.
- `admin.html`: management/owner workspace.
- `technician.html`: technician workspace.
- `backend/app.js`: Node.js API, PostgreSQL access, schema initialization/migrations and route authorization.
- `backend/schema.sql`: base schema reference; verify live migrations in `backend/app.js` before using it as a complete schema dump.
- `assets/location-picker.js`: reusable map/location picker.
- `assets/`: local images, icons and static assets.
- `seo-pages/<slug>/index.html`: service-specific SEO landing pages.
- `deploy-cpanel.sh`: deployment script.
- `DEPLOYMENT-CPANEL.md`: current cPanel deployment notes.
- `docs/mobile-app-architecture.md`: mobile-app architecture notes.
- `docs/WHITE-LABEL-PROJECT-PLAYBOOK.md`: this playbook.

## 8. Hosting and deployment reference (current Noavaran installation)

- GitHub repository: `omidahmadiclassic-boop/noavaran-service-demo`
- Branch: `main`
- Domain: `noavaranservice.ir`
- cPanel home: `/home/noavaran`
- Repository checkout: `/home/noavaran/noavaran-service-demo`
- API application directory: `/home/noavaran/noavaran_api`
- Public web root: `/home/noavaran/public_html`
- Deploy script: `/home/noavaran/noavaran-service-demo/deploy-cpanel.sh`
- Current deploy command:
  `/bin/bash /home/noavaran/noavaran-service-demo/deploy-cpanel.sh`
- Existing cron deployment runs every five minutes. For a new site, use its own repository, cPanel paths, database and environment file; never reuse production credentials or customer data.

## 9. Environment and security checklist for every new installation

Configure these per deployment (exact variable names must be taken from the current backend source and deployment documentation):
- PostgreSQL connection settings and a new, isolated database.
- Session/authentication secrets and secure cookie settings.
- Public base URL and allowed origins.
- Optional notification-provider tokens/IDs.
- Upload storage path, size/type limits and public/private access rules.
- Any external map/geocoding or messaging credentials.

Never copy production `.env`, database dumps, session secrets, admin passwords, customer records or uploaded private files into a new business project. Create a fresh owner account and fresh database. Use HTTPS, secure cookies, server-side authorization, password hashing, input validation, upload validation and audit logging.

## 10. SEO and public pages

- Unique title, meta description, canonical URL, Open Graph metadata and one clear H1 per page.
- Business-specific service descriptions, FAQs, symptoms/use cases, process and maintenance guidance.
- Internal links to related services and contact/request actions.
- Generate sitemap and robots.txt for the new domain; keep admin/API/upload paths out of indexing.
- Do not carry Noavaran's domain, service slugs, phone numbers or copy into another business.

## 11. White-label refactor plan (recommended order)

The current site evolved iteratively and some brand values/content are still embedded directly in page markup and scripts. To make future launches genuinely quick, perform this refactor before cloning for a second business:

1. Create a single `config/site.json` (or database-backed business settings) for brand name, logo, domain, locale, colors, contacts, address, service area, business hours, currency and SEO defaults.
2. Load configuration once on public, admin and technician pages; remove duplicate hard-coded brand/contact/theme values.
3. Move services, operations and prices to a per-business seed/import file or admin setup wizard.
4. Move social/contact links and SEO defaults to the same configuration.
5. Make notification providers optional and environment-driven.
6. Replace hard-coded service image maps with service records/image paths.
7. Add a first-run setup flow for the new owner, business profile and initial catalogue.
8. Add a safe deployment template with isolated domain paths, DB, uploads and environment secrets.
9. Add a launch checklist and smoke tests for customer login, request submission, scheduling, assignment, invoice review, notifications, uploads, SEO and mobile layout.

**Important:** Until these steps are implemented, this repository is a strong feature reference and starting codebase, but not yet a guaranteed one-click white-label installer. A new business should be created from a clean copy/branch and have its configuration, database and credentials isolated.

## 12. Known verification boundaries

- A code commit is not proof of production deployment; verify the deploy log and live behavior after each deployment.
- SMS/mobile ownership verification requires a real OTP provider; phone-format validation alone does not prove ownership.
- Telegram delivery can be unreliable in filtered networks; database persistence should remain primary and Telegram optional.
- WhatsApp invoice action prepares a message; it is not an unattended server-side send.
- Notification polling is periodic in-page polling, not push delivery.
- Mobile app architecture is documented separately; do not advertise APK/store availability until a signed, tested release exists.
- Map tiles/geolocation depend on browser permission and network/CDN availability.
- Verify current database migrations and schema against the live database before any bulk cleanup or fresh installation.

## 13. New-business launch worksheet

For each new business, collect/configure:
- Business name (FA/EN), logo, favicon and brand colors.
- Domain and hosting paths.
- Phone and contact/social channels.
- Address, coordinates, service area and business hours.
- Languages, calendar, timezone and currency.
- Service categories, descriptions, operations, images and SEO slugs.
- Price model and invoice approval rules.
- Roles/staff and initial owner account.
- Database, secrets, upload path and optional notification integration.
- Sitemap, analytics/search-console setup and final acceptance tests.
