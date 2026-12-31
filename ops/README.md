# Release the Pruze server on Linux

This is an operator-triggered release for an existing systemd user service. GitHub Actions tests the release procedure without access to the host. Merging alone leaves the current process running.

## Host contract

Use Linux with Python 3.11+, GNU coreutils, Git, Bash, Node 24 and npm. The existing `feedly.service` starts Node directly with `dist/server.js` from `~/.local/share/pruze/current`, a symlink into the private `releases` directory beside it. Each release directory is named for its commit and contains `build-meta.json`. Keep the parent directory private (0700). Only activate reviewed releases staged by the operator.

Keep the environment file private (0600), outside Git. Use HOST=127.0.0.1, an explicit PORT, a resolved absolute PRUZE_DB outside release directories, and a nonempty PRUZE_TOKEN. Preserve the existing proxy and refresh settings. On the first transition from Feedly, copy FEEDLY_DB and FEEDLY_TOKEN to the matching PRUZE names in that file, retaining both pairs with identical values for rollback. Do this before restarting. Never print the token. Existing browser sessions may need to sign in again because the cookie name changes.

## Release

1. Confirm the approved merge SHA, passing checks, disk space for a build and database backup, and a quiet window without subscription edits. Compare schema and startup changes with the running release. This procedure requires compatible databases in both directions. For incompatible migrations, stop here and plan the data migration separately.
2. In a clean checkout at the exact merged revision, run the following from the repository root. Check the SHA before staging.

   ```bash
   sha=$(git rev-parse HEAD)
   root="$HOME/.local/share/pruze"
   previous=$(readlink -f "$root/current")
   bash ops/stage.sh
   python3 -B ops/rehearse.py "$previous" "$root/releases/$sha"
   ```

   Staging archives committed server files, installs locked dependencies and compiles the server. It refuses to replace a release. The rehearsal uses a disposable synthetic library with refresh disabled. Expect a deliberate verification failure and an SSH hangup simulation, each followed by successful rollback and exit zero.
3. After successful rehearsal and cutover approval, run `python3 -B ops/activate.py "$sha"`. Record the backup name and previous release. The script locks activation, checks the running service, makes a private SQLite online backup with a consistency check, swaps the symlink atomically and restarts the unit. A brief interruption is expected. It checks the database file, settings, access controls, exact revision, reader assets and subscription IDs. Confirm the printed revision and `systemctl --user is-active feedly.service`. Check client connectivity separately when available.
4. Keep the previous release and database backup private through the rollback window. Check disk usage and retire old backups according to the host retention policy.

## Rollback

Failed activation attempts to switch back and verify the previous release automatically. To undo a successful release while the service is healthy, run `python3 -B ops/activate.py "$(basename "$previous")"` with the recorded previous path. This preserves subsequent library edits.

If the service cannot start, verify the recorded directory and environment first. With no activation running, create a fresh temporary symlink in the same directory, replace `current` with GNU `mv -T`, and restart the unit. Verify the old revision through authenticated `/api/version` and check the library before resuming use. Never overwrite a live database. Restoring an earlier database can discard later edits and requires a separate recovery decision.
