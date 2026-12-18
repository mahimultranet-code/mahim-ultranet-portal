# Mahim UltraNet: isolated staging Job 4 provisioning test, V4.
# Does not touch existing active sessions, bypass bindings, or other users.
# Uses the known canonical username after validating RouterOS's leading-zero coercion.

:if ([:len [/system script find where name="MahimUltraNetProvisionJob4TestV4"]] > 0) do={ :error "V4 script already exists; inspect before replacing"; }

/system script add name=MahimUltraNetProvisionJob4TestV4 policy=read,write,test source={
    :global ultranetRouterToken;
    :local api "https://mahim-ultranet-api-v2-staging.mahimultranet.workers.dev";
    :if ([:len $ultranetRouterToken] != 43) do={ :error "Router token missing or unexpected length"; }
    :if ([:len [/ip hotspot user profile find where name="Mahim-Hotspot-5M"]] = 0) do={ :error "Required Hotspot profile missing"; }

    :local auth ("Authorization: Bearer " . $ultranetRouterToken);
    :local poll [/tool fetch url=($api . "/router/provision-poll?job_id=4") http-method=get http-header-field=$auth check-certificate=yes output=user as-value];
    :if (($poll->"status") != "finished") do={ :error "Provisioning poll failed; no user changed"; }
    :local response [:deserialize from=json value=($poll->"data")];
    :if (($response->"ok") != true) do={ :error "Provisioning API rejected request; no user changed"; }
    :local job ($response->"job");
    :if ([:typeof $job] = "nil") do={ :put "Job 4 unavailable; no user changed."; :return; }

    :local jobId ($job->"id");
    :local jobType ($job->"type");
    :local payload ($job->"payload");
    :local rawUsername ($payload->"username");
    :local provisioningId ($payload->"provisioning_id");
    :local serviceType ($payload->"service_type");
    :local profile ($payload->"profile");
    :local createUser ($payload->"create_user");
    :local hotspotPassword ($payload->"password");

    # RouterOS JSON deserialization may drop a leading zero; accept only these exact representations.
    :if ([:tonum $jobId] != 4 || $jobType != "activate_hotspot" || [:tonum $provisioningId] != 5 || ($rawUsername != "01778899000" && $rawUsername != "1778899000") || $serviceType != "hotspot" || $profile != "Mahim-Hotspot-5M" || $createUser != true) do={
        :log error "Mahim UltraNet V4 stopped: allow-list mismatch. No user changed; lease will expire.";
        :error "Unexpected job payload; no RouterOS user was changed";
    }
    :local username "01778899000";
    :if ([:typeof $hotspotPassword] = "nil" || [:len $hotspotPassword] != 48) do={ :error "Credential length mismatch; no user changed"; }

    :local comment "Mahim UltraNet customer 5";
    :local ids [/ip hotspot user find where name=$username];
    :if ([:len $ids] > 0) do={
        :local existingComment [/ip hotspot user get ($ids->0) comment];
        :local existingProfile [/ip hotspot user get ($ids->0) profile];
        :local existingDisabled [/ip hotspot user get ($ids->0) disabled];
        :if ($existingComment != $comment || $existingProfile != $profile || $existingDisabled = true) do={
            :error "Username already exists with different settings; refusing to overwrite";
        }
    } else={
        /ip hotspot user add name=$username password=$hotspotPassword profile=$profile disabled=no comment=$comment;
    }

    :local verifyIds [/ip hotspot user find where name=$username];
    :if ([:len $verifyIds] != 1) do={ :error "Hotspot user verification failed; no acknowledgement sent"; }
    :if ([/ip hotspot user get ($verifyIds->0) comment] != $comment || [/ip hotspot user get ($verifyIds->0) profile] != $profile || [/ip hotspot user get ($verifyIds->0) disabled] = true) do={
        :error "Hotspot user verification mismatch; no acknowledgement sent";
    }

    :local ackHeaders ($auth . ",Content-Type: application/json");
    :local ackBody "{\"status\":\"applied\",\"details\":{\"message\":\"Staging Job 4 customer 5 Hotspot user created and verified\"}}";
    :local ack [/tool fetch url=($api . "/router/jobs/4/ack") http-method=post http-header-field=$ackHeaders http-data=$ackBody check-certificate=yes output=user as-value];
    :if (($ack->"status") != "finished") do={ :error "User verified but acknowledgement failed; inspect staging DB"; }
    :local ackResponse [:deserialize from=json value=($ack->"data")];
    :if (($ackResponse->"ok") != true) do={ :error "User verified but acknowledgement rejected; inspect staging DB"; }
    :put "SUCCESS: staging customer 01778899000 provisioned and Job 4 acknowledged. Existing sessions untouched.";
}
