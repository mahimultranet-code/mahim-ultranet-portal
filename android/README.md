# Mahim UltraNet Android apps

This Android project builds two separate installable WebView apps from the same secure portal code:

- **Customer app** opens the customer portal at `/portal-app.html`.
- **Admin app** opens the admin portal at `/admin-portal.html`.

Both apps use the same production Worker API and D1-backed accounts. The admin app does not have a separate customer database and still requires an authorized Admin login. HTTPS-only navigation, JavaScript, DOM storage, and secure session cookies are enabled for the portal.

## Build

GitHub Actions builds both debug APKs on pushes to `main` and stores them together in the `MahimUltraNet-Android-APKs` artifact:

- `app-customer-debug.apk`
- `app-admin-debug.apk`

Open the repository's **Actions → Android APK → latest successful run → Artifacts** to get the APKs.

The APKs are debug-signed for testing, not Play Store production-signed. A private release keystore and protected GitHub Actions secrets are required before publishing production-signed APKs.

## Limitations

These are WebView wrappers, not native offline-first apps. An internet connection is required. Customer/admin authentication and authorization remain enforced by the existing Worker API. Router activation still depends on a correctly mapped Hotspot user and a functioning RouterOS agent.
