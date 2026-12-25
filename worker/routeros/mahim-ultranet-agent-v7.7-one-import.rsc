# Mahim UltraNet v7.7 ONE-IMPORT INSTALLER
# Reads the already-enrolled token from flash/enroll-response.txt; does not print or expose it.
:local tokenFileIds [/file find where name="flash/enroll-response.txt"];
:if ([:len $tokenFileIds] = 0) do={ :error "Enrollment token file missing; Agent will retry next cycle"; }
:local tokenJson [:deserialize from=json value=[/file get ($tokenFileIds->0) contents]];
:local routerToken ($tokenJson->"router_token");
:if ([:typeof $routerToken] != "str" || [:len $routerToken] != 43) do={ :error "Enrollment token file is invalid; Agent will retry next cycle"; }

# Updates only the existing Agent source and policy, then creates/enables its 30-second scheduler. Preserves users, profiles, and network settings.
:local agentIds [/system script find where name="MahimUltraNetAgent"];
:if ([:len $agentIds] != 1) do={ :error "Expected exactly one MahimUltraNetAgent; no changes made"; }
/system script set ($agentIds->0) policy=read,write,test,ftp source={
:global ultranetApiBase "https://mahim-ultranet-api-v2.mahimultranet.workers.dev";
:local tokenFileIds [/file find where name="flash/enroll-response.txt"];
:if ([:len $tokenFileIds] = 0) do={ :error "Enrollment token file missing; Agent will retry next cycle"; }
:local tokenJson [:deserialize from=json value=[/file get ($tokenFileIds->0) contents]];
:local routerToken ($tokenJson->"router_token");
:if ([:typeof $routerToken] != "str" || [:len $routerToken] != 43) do={ :error "Enrollment token file is invalid; Agent will retry next cycle"; }

:if ([:len $ultranetApiBase] < 20 || [:typeof [:find $ultranetApiBase "REPLACE-"]] != "nil") do={ :error "Production Worker URL is invalid"; }

:local mahimAuthHeader ("Authorization: Bearer " . $routerToken);
:local pollHeaders {$mahimAuthHeader};
:local pollResult [/tool fetch url=($ultranetApiBase . "/router/poll") http-method=get http-header-field=$pollHeaders check-certificate=yes output=user as-value];
:if (($pollResult->"status") != "finished") do={ :error "Router job poll failed"; }

:local response [:deserialize from=json value=($pollResult->"data")];
:if (($response->"ok") != true) do={ :error "Router job API returned an error"; }
:local job ($response->"job");
:if ([:typeof $job] = "nil") do={ :return false; }

:local jobId ($job->"id");
:local jobType ($job->"type");
:local payload ($job->"payload");
:local username ($payload->"username");
:local serviceType ($payload->"service_type");
# Older package jobs omitted service_type; infer only from the explicit activation job type.
:if ([:typeof $serviceType] = "nil") do={
    :if ($jobType = "activate_hotspot") do={ :set serviceType "hotspot"; }
    :if ($jobType = "activate_pppoe") do={ :set serviceType "pppoe"; }
}
:local profile ($payload->"profile");
:local resultStatus "applied";
:local resultMessage "router command applied";

:onerror jobError in={
    :if ([:typeof $jobId] = "nil" || [:typeof $username] = "nil") do={ :error "Invalid job payload"; }
    :if ([:len $username] < 1 || [:len $username] > 64) do={ :error "Invalid username"; }

    :if ($jobType = "activate_hotspot" || $jobType = "emergency_activate") do={
        :if ($serviceType != "hotspot" || $profile != "Mahim-Hotspot-5M") do={ :error "Unexpected Hotspot profile"; }
        :if ([:len [/ip hotspot user profile find where name=$profile]] = 0) do={ :error "Hotspot profile missing"; }
        :local userIds [/ip hotspot user find where name=$username];
        :if (($jobType = "activate_hotspot") && ($payload->"create_user" = true)) do={
            :local provisioningId ($payload->"provisioning_id");
            :local hotspotPassword ($payload->"password");
            :if ([:typeof $provisioningId] = "nil" || [:typeof $hotspotPassword] = "nil") do={ :error "Provisioning credentials missing"; }
            :if ([:len $hotspotPassword] < 10 || [:len $hotspotPassword] > 64) do={ :error "Invalid Hotspot password length"; }
            :local provisionComment ("Mahim UltraNet customer " . $provisioningId);
            :if ([:len $userIds] = 0) do={
                /ip hotspot user add name=$username password=$hotspotPassword profile=$profile disabled=no comment=$provisionComment;
            } else={
                :local existingComment [/ip hotspot user get ($userIds->0) comment];
                :if ($existingComment != $provisionComment) do={ :error "Hotspot username already belongs to another record"; }
                /ip hotspot user set ($userIds->0) password=$hotspotPassword profile=$profile disabled=no;
            }
        } else={
            :if ([:len $userIds] = 0) do={ :error "Existing Hotspot user missing"; }
            /ip hotspot user set ($userIds->0) profile=$profile disabled=no;
            :if ([:typeof ($payload->"customer_package_id")] != "nil") do={
                :local existingPassword [/ip hotspot user get ($userIds->0) password];
                :if ([:len $existingPassword] < 1) do={ :error "Existing Hotspot password is unavailable for secure sync"; }
                :local syncBody [:serialize to=json value={customer_package_id=($payload->"customer_package_id");username=$username;password=$existingPassword}];
                :local syncHeaders {$mahimAuthHeader;"Content-Type: application/json"};
                :local syncResult [/tool fetch url=($ultranetApiBase . "/router/hotspot-credential-sync") http-method=post http-header-field=$syncHeaders http-data=$syncBody check-certificate=yes output=user as-value];
                :if (($syncResult->"status") != "finished") do={ :error "Hotspot credential sync request failed"; }
                :local syncResponse [:deserialize from=json value=($syncResult->"data")];
                :if (($syncResponse->"ok") != true || ($syncResponse->"synced") != true) do={ :error "Hotspot credential sync rejected"; }
            }
        }
    } else={
        :if ($jobType = "activate_pppoe") do={
            :if ($serviceType != "pppoe" || $profile != "Mahim-PPPoE-10M") do={ :error "Unexpected PPPoE profile"; }
            :if ([:len [/ppp profile find where name=$profile]] = 0) do={ :error "PPPoE profile missing"; }
            :local userIds [/ppp secret find where name=$username];
            :if ([:len $userIds] = 0) do={ :error "Existing PPPoE secret missing"; }
            /ppp secret set ($userIds->0) profile=$profile disabled=no;
        } else={
            :if ($jobType = "disable_access" || $jobType = "emergency_expire") do={
                :if ($serviceType = "hotspot") do={
                    :local userIds [/ip hotspot user find where name=$username];
                    :if ([:len $userIds] = 0) do={ :error "Hotspot user missing during expiry"; }
                    /ip hotspot user set ($userIds->0) disabled=yes;
                    /ip hotspot active remove [find where user=$username];
                } else={
                    :if ($serviceType = "pppoe") do={
                        :local userIds [/ppp secret find where name=$username];
                        :if ([:len $userIds] = 0) do={ :error "PPPoE secret missing during expiry"; }
                        /ppp secret set ($userIds->0) disabled=yes;
                        /ppp active remove [find where name=$username];
                    } else={ :error "Unknown service type"; }
                }
            } else={ :error "Unsupported job type"; }
        }
    }
} do={
    :set resultStatus "failed";
    :set resultMessage ("RouterOS command failed: " . [:pick $jobError 0 180]);
    :log error ("Mahim UltraNet job " . $jobId . " failed: " . $jobError);
}

:local ackAuthHeader ("Authorization: Bearer " . $routerToken);
:local ackHeaders {$ackAuthHeader;"Content-Type: application/json"};
:local ackBody [:serialize to=json value={status=$resultStatus;details={message=$resultMessage}}];
:local ackResult [/tool fetch url=($ultranetApiBase . "/router/jobs/" . $jobId . "/ack") http-method=post http-header-field=$ackHeaders http-data=$ackBody check-certificate=yes output=user as-value];
:if (($ackResult->"status") != "finished") do={ :error "Job acknowledgement request failed"; }
:local ackResponse [:deserialize from=json value=($ackResult->"data")];
:if (($ackResponse->"ok") != true) do={ :error "Job acknowledgement rejected by API"; }

}
:local schedIds [/system scheduler find where name="MahimUltraNetAgent"];
:if ([:len $schedIds] = 0) do={
    /system scheduler add name=MahimUltraNetAgent start-time=startup interval=30s on-event="/system script run MahimUltraNetAgent" policy=read,write,test,ftp disabled=no;
} else={
    /system scheduler set ($schedIds->0) interval=30s on-event="/system script run MahimUltraNetAgent" policy=read,write,test,ftp disabled=no;
}
:put "Mahim UltraNet v7.7 installed; 30-second scheduler enabled. Running one immediate poll.";
/system script run MahimUltraNetAgent;
