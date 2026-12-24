# Mahim UltraNet v7.5 Router Install Pack

This is the RouterOS-side file set for the already-enrolled Mahim UltraNet router. It is not a fresh enrollment pack and it does not contain any router bearer token.

## Files to place on the router

1. `mahim-ultranet-agent-v7.5-one-import.rsc` — updates the existing agent and enables its 30-second scheduler.
2. `login.html` — captive portal page that performs the short-lived ticket handoff after a wallet-paid Hotspot package becomes active.
3. Keep the router's existing `md5.js` in the same `flash/hotspot/` directory. Do not overwrite or delete it.

Source files:
- `worker/routeros/mahim-ultranet-agent-v7.5-one-import.rsc`
- `hotspot/login.html`

## Preconditions outside the router

Before customer use, the matching Worker code must be deployed to the production Worker, migration `worker/migrations/0013_hotspot_login_tickets.sql` must be applied to the production D1 database, and the Worker secret `HOTSPOT_CREDENTIAL_ENCRYPTION_KEY` must be configured. The router must already be enrolled and its existing token-init mechanism must load the global `ultranetRouterToken` at startup. Do not paste a token into GitHub or chat.

The Hotspot server/profile must already exist and the profile name must match `Mahim-Hotspot-5M`. Confirm the router can make verified HTTPS requests to the production Worker.

## Router-side installation order

1. Export and back up the current router configuration.
2. Upload `login.html` to `flash/hotspot/login.html`. Preserve the existing `flash/hotspot/md5.js`.
3. Upload the one-import RSC file to the router's `flash/` directory.
4. Import the RSC file only after confirming the existing token global and exactly one `MahimUltraNetAgent` script are present.
5. Ensure the Hotspot Walled Garden allows only the exact portal host `mahimultranet-code.github.io` and API host `mahim-ultranet-api-v2.mahimultranet.workers.dev`. Do not broadly allow `github.io` or `workers.dev`.
6. Test with one dedicated test customer. Confirm a successful router job ACK, actual phone Internet access, and expiry disable before enabling customer traffic.

## Important limits

- The installer intentionally stops without changing anything if the token global is missing or the Agent script is absent/duplicated.
- This file set does not enroll a new router, create missing Hotspot profiles, repair WAN/DNS/firewall configuration, deploy the Worker, or apply the D1 migration.
- The captive login page depends on the Worker ticket-redeem endpoint and RouterOS CHAP library. A successful file upload alone does not prove that the customer has Internet.
- Do not reset customer accounts or change the operator bypass MAC as part of this install.
- Do not run on a live router until the production Worker and D1 prerequisites are confirmed. No live RouterOS execution test is claimed by this repository artifact.
