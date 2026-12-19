# RouterOS Hotspot captive page setup (LAB ONLY)

This folder contains a login-page template. It is not installed on the live hAP ac².

## Important limits

- The captive page supports existing RouterOS Hotspot username/password authentication using the standard RouterOS `md5.js` CHAP helper.
- The sign-up/sign-in link opens the existing Mahim UltraNet customer portal.
- Portal account credentials are separate from RouterOS Hotspot credentials. New signup collects a separate Hotspot password, stores it encrypted in D1, and queues RouterOS user creation after the Worker encryption secret and router enrollment are configured. RouterOS ACK is required before provisioning is marked active.
- Do not expose RouterOS API ports 8728/8729 to the WAN.
- Do not copy this template to the live router until it has been tested with a backup and a dedicated lab Hotspot user.

## Exact unauthenticated portal hosts

The customer portal and admin portal are both static pages on the same GitHub Pages hostname. The customer page is `/mahim-ultranet-portal/portal-app.html`; the admin page is `/mahim-ultranet-portal/admin-portal.html`. Both call the production Worker API. For a dedicated lab Hotspot test, allow only these exact hosts in the Hotspot Walled Garden (these entries do not install themselves on the live router):

```routeros
/ip hotspot walled-garden
add action=allow dst-host=mahimultranet-code.github.io comment="Mahim UltraNet customer portal"
/ip hotspot walled-garden
add action=allow dst-host=mahim-ultranet-api-v2.mahimultranet.workers.dev comment="Mahim UltraNet staging API"
```

Do not allow `github.com`, all of `github.io`, all of `workers.dev`, or arbitrary HTTPS destinations before authentication. The single GitHub Pages hostname serves both customer and admin pages; API authentication and admin authorization remain enforced by the Worker. APK downloads should happen after customer authentication.

Static GitHub Pages hosting has no hosting charge on the public repository setup; the Cloudflare Worker/D1 API remains subject to applicable free-plan usage limits. Allowing these hosts makes the portal reachable before Hotspot login, but does not itself activate a package or create a RouterOS Hotspot user. Package activation still requires a correctly mapped customer, a working router agent, and successful RouterOS acknowledgement.

## Lab install checklist

1. Make a fresh RouterOS backup and export; confirm both files are retrievable.
2. Create a dedicated test Hotspot user and test profile. Do not reuse a paying customer's account.
3. Copy the contents of this folder into a separate copy of the Hotspot HTML directory; preserve the existing live files.
4. Confirm the RouterOS-provided `md5.js` is present beside `login.html`.
5. Configure the two exact Walled Garden hosts above on the lab Hotspot.
6. Connect an Android phone and verify captive detection, portal loading, portal sign-up/login, existing Hotspot CHAP login, logout, and redirect behavior.
7. Confirm that the customer portal account does not accidentally bypass Hotspot authentication.
8. Remove the lab configuration after testing unless separately approved for rollout.

## Still required for true first-time Wi-Fi onboarding

The secure account-to-RouterOS provisioning flow is implemented in the feature branch, including encrypted credential storage, RouterOS user creation, idempotent ownership checks, and ACK-based completion. It still requires the `HOTSPOT_CREDENTIAL_ENCRYPTION_KEY` Worker secret, migration 0012, a configured/enrolled lab router, and physical-router tests before live customer use.
