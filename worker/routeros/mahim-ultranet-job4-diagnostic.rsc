# Diagnostic only: leases staging Job 4 and prints sanitized payload fields.
# Does not create/update Hotspot users and never prints the password.
:global ultranetRouterToken;
:local api "https://mahim-ultranet-api-v2-staging.mahimultranet.workers.dev";
:if ([:len $ultranetRouterToken] != 43) do={ :error "Router token missing"; }
:local auth ("Authorization: Bearer " . $ultranetRouterToken);
:local r [/tool fetch url=($api . "/router/provision-poll?job_id=4") http-method=get http-header-field=$auth check-certificate=yes output=user as-value];
:if (($r->"status") != "finished") do={ :error "Poll failed"; }
:local d [:deserialize from=json value=($r->"data")];
:put ("API_OK=" . ($d->"ok"));
:local j ($d->"job");
:if ([:typeof $j] = "nil") do={ :put "JOB=nil"; :return; }
:local p ($j->"payload");
:put ("JOB_ID=" . ($j->"id"));
:put ("JOB_TYPE=" . ($j->"type"));
:put ("PROVISIONING_ID=" . ($p->"provisioning_id"));
:put ("USERNAME=" . ($p->"username"));
:put ("SERVICE_TYPE=" . ($p->"service_type"));
:put ("PROFILE=" . ($p->"profile"));
:put ("CREATE_USER=" . ($p->"create_user"));
:put ("PASSWORD_PRESENT=" . ([:typeof ($p->"password")] != "nil"));
:put ("PASSWORD_LENGTH=" . [:len ($p->"password")]);
