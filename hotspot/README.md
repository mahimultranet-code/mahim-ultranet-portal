# RouterOS Hotspot captive page and automatic login

This folder contains the RouterOS Hotspot login page template. The page supports a secure captive-portal handoff:

1. The captive page opens the Mahim UltraNet customer portal and passes the router login-page URL.
2. After customer sign-in and successful Hotspot package activation, the portal requests a short-lived, single-use login ticket.
3. The browser returns to the router login page. That page redeems the ticket over HTTPS, computes the RouterOS CHAP response locally with RouterOS `md5.js`, and submits the normal Hotspot login form.
4. The reusable Hotspot password is never placed in the URL or returned to the portal application. It remains AES-GCM encrypted in D1.

## Required components

- Worker migration `0013_hotspot_login_tickets.sql` must be applied to the production D1 database before deploying the Worker.
- Worker secret `HOTSPOT_CREDENTIAL_ENCRYPTION_KEY` must be configured.
- Router Agent must be updated from `worker/routeros/mahim-ultranet-agent-v7.5-production.rsc`. The updated artifact only changes the password of an existing Hotspot user when its comment matches the same customer provisioning record.
- Copy `hotspot/login.html` to the live router's `flash/hotspot/login.html`; keep the existing `flash/hotspot/md5.js` beside it.
- Walled Garden must allow only the customer portal host and the exact Worker API host so the customer can sign in before Hotspot authentication.

## RouterOS install safety

Back up the router and export its configuration before replacing the live page or Agent. Keep the existing bypass entry for the operator's phone unchanged. Test with one dedicated customer account first; do not bulk-reset customer passwords.

The current implementation is a code change only until the Worker, D1 migration, captive page, and Router Agent have each been deployed and verified. Existing customer credentials that were previously erased from D1 require a controlled one-customer reprovision before auto-login can work for that account.

## Walled Garden entries

```routeros
/ip hotspot walled-garden
add action=allow dst-host=mahimultranet-code.github.io comment="Mahim UltraNet customer portal"
/ip hotspot walled-garden
add action=allow dst-host=mahim-ultranet-api-v2.mahimultranet.workers.dev comment="Mahim UltraNet API"
```

Do not allow all of `github.io`, all of `workers.dev`, or arbitrary HTTPS hosts.
