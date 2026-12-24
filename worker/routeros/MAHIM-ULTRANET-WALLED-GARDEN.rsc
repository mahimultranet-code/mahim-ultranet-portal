# Mahim UltraNet: allow only the exact portal and API hosts before Hotspot login.
# Safe to re-import: checks for an existing matching dst-host first.
:if ([:len [/ip hotspot walled-garden find where dst-host="mahimultranet-code.github.io"]] = 0) do={
  /ip hotspot walled-garden add action=allow dst-host="mahimultranet-code.github.io" comment="Mahim UltraNet customer portal";
}
:if ([:len [/ip hotspot walled-garden find where dst-host="mahim-ultranet-api-v2.mahimultranet.workers.dev"]] = 0) do={
  /ip hotspot walled-garden add action=allow dst-host="mahim-ultranet-api-v2.mahimultranet.workers.dev" comment="Mahim UltraNet API";
}
:put "Mahim UltraNet exact-host Walled Garden entries checked.";
