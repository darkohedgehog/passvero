# Signature continuity after restart

The candidate changes the standalone signature-health producer. Its first successful run needs a complete, trusted initial FreshClam transcript and loaded clamd evidence. Install on an isolated Linux system with a known-good baseline. The production dashboard and staging on srv1834647 share ClamAV services.

## Build and compatibility

Use the repository's locked dependencies and supported Node version. Build the actual producer entry point.

```sh
node_modules/.bin/esbuild scripts/produce-document-signature-health.ts --bundle --platform=node --format=cjs --outfile=build/passvero-signature-health.cjs
node --import tsx scripts/check-clamav-engine.ts 1.5.5
```

Pass the upstream version of the candidate package to the compatibility check before upgrading the scanner. Exit 1 means the new engine needs review and Linux acceptance before enabling it. This checks parser compatibility for canonical 1.5.3 through 1.5.999 with unchanged VERSION syntax. Other versions require review. It does not configure unattended upgrades or approve an untested engine. For srv1834647, use a root-owned, checksum-verified copy of scripts/deploy-signature-patch.py and the reviewed bundle named patch.cjs beside it. Run with python3 -I -B and the staging argument first. Production is a separate invocation after staging acceptance. The v4 directory contains only a pinned copy of the producer for redeployment. It cannot restore lost updater evidence. Do not execute legacy v3 recovery on this host. It can reinstall an incompatible producer and has obsolete binary, group and release checks. Keep checkpoints and logs intact. The original maintenance installer is version-specific and must not be rerun to upgrade a producer. Its scheduled guard is independent of the engine version.

## Baseline and storage

Retain the production-like protected configuration, socket, log permissions and shared output group (988 on the observed host). For the switch, stop the old producer timer and wait for its oneshot to exit. Investigate an existing legacy directory lock before switching. Install the candidate producer at the existing entry point and restart the timer. The new Linux producer needs util-linux /usr/bin/flock in its systemd sandbox. Keep health.json.lock.flock on a local filesystem in the protected output directory; its persistent inode can remain empty between runs.

The producer writes health.json.checkpoint (owner-only) with the config binding, database identities, last accepted update, and log positions. The first accepted cycle seeds it. Subsequent runs rehash the actual databases, read the bounded unprocessed log suffix, check clamd's live VERSION twice, and retain the existing short health expiry. A restart marker must be followed by a complete updater cycle. On rotation the updater needs a new initialization marker and the daemon needs startup/load evidence. A missed update without a verifiable history, a corrupt checkpoint, a changed configuration binding, an unreadable input or more than 1 MiB of unread backlog requires investigation. Preserve the checkpoint and logs on failure.

## Isolated Linux acceptance

1. Confirm the pre-change baseline and retain the prior producer and configuration. Use the same unit restrictions, UID/GID and output-directory mode as production. Keep the old binary available for rollback.
2. Run the infrastructure tests, including producer-lock.test.ts on Linux. Start the new timer. Verify three consecutive PUBLISHED reports and increasing observations; read as the actual application identity. Scan a benign PDF through the application and open it from its public DPP.
3. Restart FreshClam on the isolated VM. After a completed update check, repeat the three publications and DPP scan/download. Reboot the VM and repeat. Record boot ID, service state and the actual PDF outcome for each run.
4. Exercise a genuine signed database update, rotation with a new updater initialization and daemon startup, and the proposed engine package upgrade. Require increasing versions for updates, accepted publications and successful public download. Exercise abrupt producer termination during a run and confirm the next scheduled invocation acquires the kernel lock.
5. On isolated fixtures, change database contents without increasing the version, interrupt an update, remove the checkpoint from a rotated history, and test expired evidence. Verify that none of these cases publishes health or releases the affected PDF.
6. Only promote the exact tested bundle and compatible recovery artifacts after isolated acceptance. If rolling back, stop the timer, let the writer exit, restore the previous producer under the deployment procedure, and re-establish evidence acceptable to that producer. An older parser can reject logs that already contain a restart marker.
