# Flutter mobile clients

This directory contains two independent Flutter apps that share the same Noavaran Service API package:

- `customer_app`: customer registration/login, service list, request tracking, customer visit or workshop drop-off, and image/video/audio attachments.
- `technician_app`: technician login, assigned jobs only, appointment confirmation/decline/alternate time, repair reports, parts and costs, and job status.

Both clients use the same production API at `https://noavaranservice.ir/api/v1`. They do not have separate databases.

## Generate native platform runners

Run these commands from the repository root on a machine with Flutter installed:

```bash
cd mobile/customer_app
flutter create .
flutter pub get
flutter run
```

For the technician app:

```bash
cd mobile/technician_app
flutter create .
flutter pub get
flutter run
```

Build Android release packages with `flutter build apk --release` from each app directory. Configure the final Android application IDs, iOS bundle IDs, signing keys, app icons, push notification credentials and store metadata before publishing.

The apps currently use secure device storage for bearer tokens. Customer sessions expire after 24 hours; staff sessions expire after 12 hours. Push notification provider setup and store-ready release signing remain deployment tasks.
