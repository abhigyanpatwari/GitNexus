# Private Mac archives

Routine launches and cleanup stay inside the container. For valuable, inactive copies (`src`, `source`, `paired`, `test-copy` and `runtime` variants), require explicit approval of the original paths **and** private Mac destination. Check Mac free space and avoid synced folders. A container volume, `/host` snapshot or second directory on the VM cannot serve as the backup.

## Prefer the container

Use only a user-designated, already trusted SSH alias for the Mac with noninteractive access and Python 3.10+. For offloading the Mac account needs the Docker CLI in the context hosting this checkout. Both entry points check all running, paused and restarting containers for bind mounts before transfer and recheck the archive directories before removal. Never discover hosts, set up credentials or change host keys. If inspection, the connection or approval is missing, keep these copies and continue with separately authorized disposable items.

For items on separate Docker mounts, run the following **from the container** with the Docker CLI available to the Mac account. Use a fresh private `review` directory as in [inventory](leftovers.md).

```sh
python3 -B "$skill/scripts/cleanup.py" --verify-docker-via "$trusted_alias" \
  plan --finished-run "$job" "$cache" > "$review/plan.json"
```

Check the Mac context, container ID, owner, namespace, checkout identity and exact items. The helper checks running and paused consumers, including overlapping bind sources. Only default local Docker volumes used exclusively by this container can qualify. Stop on ambiguity. If authorized, apply your reviewed ID with a fresh check.

```sh
python3 -B "$skill/scripts/cleanup.py" --verify-docker-via "$trusted_alias" \
  apply "$review/plan.json" --approve "$reviewed_id"
```

For offloading use the [inventory procedure](leftovers.md) with `plan --finished-run "$job" --archive "$copy"`. For a mounted source also put `--verify-docker-via "$trusted_alias"` before both `plan` and `apply`. Review the plan before applying. The helper runs the receiver on the Mac without installing anything, verifies the transfer and rechecks the originals. Choose an existing absolute directory you own. Only you should have write access. The receiver checks for case and Unicode name collisions and tests the member names on the destination volume. If any check fails, keep the original.

```sh
python3 -B "$skill/scripts/cleanup.py" apply "$review/plan.json" --approve "$reviewed_id" \
  --mac-host "$trusted_alias" --archive-to "$mac_folder"
```

Record the reported archive directory. The SSH transfer allows five minutes for readiness, five minutes without write progress and five minutes for the final receipt and client exit together. If a transfer stalls or the final reply is lost, keep the original and record any `unconfirmed_archive`. Check that folder before retrying. It may contain a partial or complete copy. Only a verified receipt permits removal. To recover from inside the container into a **new** directory on the Mac, use the same trusted connection.

```sh
python3 -B "$skill/scripts/offload.py" --mac-host "$trusted_alias" restore "$archive_directory" "$fresh_directory"
```

## Optional Mac entry point

From a trusted GitNexus checkout on the Mac, use Python 3.10+ and the Docker CLI. Point `skill` at the absolute path of `tools/gitnexus-test-cleanup` in that checkout.

```sh
bridge="$skill/scripts/offload.py"
python3 -B "$bridge" plan
```

The bridge uses the active Docker context, including Colima, and probes running containers for GitNexus package markers and their owner. Confirm the reported context, full container ID, start time, user, Git root and worktrees. If there is no unique match, stop and verify the exact target. Use `--container "$name_or_full_id" --repo "$container_checkout"` before the subcommand to disambiguate. Never start a stopped project. Inside the container use `cleanup.py` directly as the checkout owner. Check the reported host and mount namespace against the intended session.

For [runs](runs.md) use `run` from the container repository root, e.g. `run -- npm --prefix gitnexus test -- test/unit/ai-context.test.ts`. For [existing leftovers](leftovers.md) use the same plan and apply steps through the bridge. Source paths are absolute **container** paths. Plans, recovery destinations and archives are **Mac** paths. Regenerate a Linux plan on the Mac before offloading.

## Offload and recover from the Mac

Select a private local folder outside the VM and container bind mounts. Keep the steps separate and inspect the plan before applying.

```sh
umask 077
review=$(mktemp -d) || exit 1
python3 -B "$bridge" plan --finished-run "$job" --archive "$copy" > "$review/plan.json"
```

```sh
python3 -B "$bridge" --archive-to "$mac_folder" apply "$review/plan.json" --approve "$reviewed_id"
```

The transfer streams directly into a new private Mac directory. Keep `copy.tar.gz` and `manifest.json` together. The manifest records the original absolute path, fingerprint, members and SHA-256 file hashes. The bridge reads back the gzip stream, checks names and contents, syncs the files and both directories and rechecks the source before removal. Keep copies with hard links, incomplete verification, changed identity or activity. Record every verified archive path even when a later step fails.

For recovery, supply the original private archive directory (mode 0700) and a **nonexistent** destination under a private folder. Keep the two archive files private (mode 0600). Recovery restores file and directory modification times and owner permissions, including read-only restrictions. No Docker access is needed. Review recovered contents before copying anything back.

```sh
python3 -B "$bridge" restore "$archive_directory" "$fresh_directory"
```
