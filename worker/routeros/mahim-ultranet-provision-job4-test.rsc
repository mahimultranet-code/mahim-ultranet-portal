# Mahim UltraNet: one-time isolated provisioning test for staging Job 4 only.
# RouterOS 7.24.5. This file only creates a manual script; it does NOT run it
# and does NOT install a scheduler. Review before running.
#
# Requires the existing global variable ultranetRouterToken (43 chars).
# Never paste or commit the token or the decrypted Hotspot password.

:if ([:len [/system script find where name="MahimUltraNetProvisionJob4TestV2"]] > 0) do={ :error "Test script already exists; inspect it before replacing"; }

/system script add name=MahimUltraNetProvisionJob4TestV2 policy=read,write,test source={
    :global ultranetRouterToken;
    :local api "https://mahim-ultranet-api-v2-staging.mahimultranet.workers.dev";

    :if ([:len $ultranetRouterToken] != 43) do={ :error "Router token is missing or has unexpected length"; }
    :if ([:len [/ip hotspot user profile find where name="Mahim-Hotspot-5M"]] = 0) do={ :error "Required Hotspot profile is missing"; }

    :local auth ("Authorization: Bearer " . $ultranetRouterToken);
    :local poll [/tool fetch url=($api . "/router/provision-poll?job_id=4") http-method=get http-header-field=$auth check-certificate=yes output=user as-value];
    :if (($poll->"status") != "finished") do={ :error "Provisioning poll request failed; no RouterOS user was changed"; }

    :local response [:deserialize from=json value=($poll->"data")];
    :if (($response->"ok") != true) do={ :error "Provisioning API rejected the request; no RouterOS user was changed"; }
    :local job ($response->"job");
    :if ([:typeof $job] = "nil") do={ :put "Job 4 is not available (already claimed or not queued). No RouterOS user changed."; :return; }

    :local jobId ($job->"id");
    :local jobType ($job->"type");
    :local payload ($job->"payload");
    :local username ($payload->"username");
    :local provisioningId ($payload->"provisioning_id");
    :local serviceType ($payload->"service_type");
    :local profile ($payload->"profile");
    :local createUser ($payload->"create_user");
    :local hotspotPassword ($payload->"password");

    # Strict allow-list: exactly customer/provisioning 5, username 01778899000, Job 4.
    :if ([:tonum $jobId] != 4 || $jobType != "activate_hotspot" || [:tonum $provisioningId] != 5 || $username != "01778899000" || $serviceType != "hotspot" || $profile != "Mahim-Hotspot-5M" || $createUser != true) do={
        :log error "Mahim UltraNet Job 4 test stopped: payload did not match the allow-list. No user was changed; lease will expire.";
        :error "Unexpected job payload; no RouterOS user was changed";
    }
    :if ([:typeof $hotspotPassword] = "nil" || [:len $hotspotPassword] < 10 || [:len $hotspotPassword] > 64) do={
        :log error "Mahim UltraNet Job 4 test stopped: password field invalid. No user was changed; lease will expire.";
        :error "Invalid credential payload; no RouterOS user was changed";
    }

    :local comment ("Mahim UltraNet customer " . $provisioningId);
    :local ids [/ip hotspot user find where name=$username];

    # Idempotent recovery: only accept an already-created record with our exact comment.
    :if ([:len $ids] > 0) do={
        :local existingComment [/ip hotspot user get ($ids->0) comment];
        :local existingProfile [/ip hotspot user get ($ids->0) profile];
        :local existingDisabled [/ip hotspot user get ($ids->0) disabled];
        :if ($existingComment != $comment || $existingProfile != $profile || $existingDisabled = true) do={
            :log error "Mahim UltraNet Job 4 test stopped: username exists but does not match this provisioning record. No changes made.";
            :error "Existing Hotspot user does not match; refusing to overwrite";
        }
    } else={
        /ip hotspot user add name=$username password=$hotspotPassword profile=$profile disabled=no comment=$comment;
    }

    # Verify the exact user before acknowledging success.
    :local verifyIds [/ip hotspot user find where name=$username];
    :if ([:len $verifyIds] != 1) do={ :error "Hotspot user verification failed; job remains leased until timeout"; }
    :if ([/ip hotspot user get ($verifyIds->0) comment] != $comment || [/ip hotspot user get ($verifyIds->0) profile] != $profile || [/ip hotspot user get ($verifyIds->0) disabled] = true) do={
        :error "Hotspot user verification mismatch; job remains leased until timeout";
    }

    :local ackHeaders ($auth . ",Content-Type: application/json");
    :local ackBody "{\"status\":\"applied\",\"details\":{\"message\":\"Job 4 isolated Hotspot user provisioned and verified\"}}";
    :local ack [/tool fetch url=($api . "/router/jobs/4/ack") http-method=post http-header-field=$ackHeaders http-data=$ackBody check-certificate=yes output=user as-value];
    :if (($ack->"status") != "finished") do={ :error "User is verified, but acknowledgement failed; inspect DB before retrying"; }
    :local ackResponse [:deserialize from=json value=($ack->"data")];
    :if (($ackResponse->"ok") != true) do={ :error "User is verified, but API did not accept acknowledgement; inspect DB before retrying"; }

    :put "SUCCESS: only Hotspot user 01778899000 was verified and Job 4 was acknowledged. No other jobs or users were touched.";
}
