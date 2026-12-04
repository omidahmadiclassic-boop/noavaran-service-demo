# Noavaran Service mobile architecture

## Product structure

Noavaran Service uses one backend and one PostgreSQL database for three clients:

1. Public website and customer app.
2. Technician app.
3. Owner/admin web dashboard.

The clients must not maintain separate customer, request, technician, schedule, pricing, notification, or report databases. All clients use the same versioned API under `/api/v1`.

## Authentication

- Customer registration/login: `POST /api/v1/auth/register`, `POST /api/v1/auth/login`.
- Staff login: `POST /api/v1/admin/login`.
- Successful customer and staff login responses return a short-lived `sessionToken` with `tokenType: Bearer`; the web client also receives its secure HttpOnly cookie.
- Mobile clients store tokens in platform secure storage (Android Keystore / iOS Keychain), never in plain preferences.
- Customer sessions expire after 24 hours. Staff sessions currently expire after 12 hours.
- Authenticated mobile requests send `Authorization: Bearer <sessionToken>`.
- Logout revokes the token using the corresponding logout endpoint.

## Customer app

The customer app uses the existing customer API for registration, login, service catalog, request creation, attachments, request history, and notifications. It must not duplicate business rules locally.

## Technician app API

All endpoints require a staff Bearer token and the authenticated account must have the `technician` role.

- `GET /api/v1/technician/me`: technician identity.
- `GET /api/v1/technician/jobs`: only jobs assigned to the signed-in technician.
- `GET /api/v1/technician/schedule`: assigned jobs ordered by visit time.
- `POST /api/v1/technician/jobs/{id}/appointment`: confirm, reject, or counter-propose an appointment.
- `POST /api/v1/technician/jobs/{id}/report`: save diagnosis, work performed, parts used, labor/parts/total costs and customer note.
- `POST /api/v1/technician/jobs/{id}/status`: move an assigned job to in-progress or completed. Completion requires a saved repair report.

Technicians cannot query other technicians' jobs by changing an ID; every job/report/status operation is checked against the authenticated technician ID.

## Roles

- `owner`: full access, including creating/deactivating admin and technician accounts.
- `admin`: manage requests, customer follow-up, scheduling, assignments, services and prices.
- `technician`: assigned jobs only, appointment response, repair report and job status.
- There is no separate receptionist role. Receptionist-style approvals and scheduling are admin responsibilities.

## Shared workflow

A request is stored once. The admin dashboard assigns it to a technician; the technician app receives it through the same API. Technician appointment responses create persistent admin notifications. Technician status changes and customer notifications are written to the same database, so the customer website/app and admin dashboard see the same state.

## Planned mobile implementation

Use Flutter for two independent apps:
- `noavaran_customer_app`
- `noavaran_technician_app`

Both apps share a small API client package, secure token storage, Persian/Jalali date utilities, upload handling, notification handling and design tokens. Keep platform-specific push notification setup (FCM/APNs) separate from the core API. Do not fork backend business logic into the apps.
