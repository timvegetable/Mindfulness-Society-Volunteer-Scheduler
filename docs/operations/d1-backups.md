# Production D1 backups

The production database has two layers of protection:

- **D1 Time Travel** restores the whole database in place to any minute in the last 7 days (Free plan).
- **Weekly exports** in a private R2 bucket cover the last 12 weeks. They are full SQL exports, so they can also be restored somewhere other than the production database.

Exports contain volunteer personal data, and this repository is public. Keep every copy private and outside Git.

## Where backups live

| Item | Value |
| --- | --- |
| Workflow | [`.github/workflows/backup-d1.yml`](../../.github/workflows/backup-d1.yml), running [`scripts/backup-d1.mjs`](../../scripts/backup-d1.mjs) |
| Schedule | Sundays at 08:17 UTC (03:17 or 04:17 in New York), plus **Run workflow** on the Actions tab |
| Bucket | The private R2 bucket named by the `D1_BACKUP_BUCKET` variable of the `d1-backup` GitHub environment |
| Object keys | `d1-exports/<UTC timestamp>.sql`, for example `d1-exports/2026-11-29T08-17-04Z.sql` |
| Retention | The newest 12 `d1-exports/` exports. Anything else in the bucket is never touched. |

Each run:

1. Starts a D1 export through the Cloudflare API and polls until it completes. D1 blocks other queries to the database while the export runs; at about half a megabyte this takes seconds, which is why the run is scheduled for early Sunday morning.
2. Downloads the export into memory and checks that it contains at least one `CREATE TABLE`. The export is never written to disk, printed, uploaded as a GitHub artifact, or cached.
3. Uploads it as one new timestamped object.
4. Lists the bucket's exports. Only if the new object appears there, it deletes the oldest until 12 remain.

If any step fails, the run fails and turns red on the Actions tab. A failed export, download or check uploads nothing and deletes nothing. A failed upload deletes nothing. GitHub notifies the person who last changed the workflow's schedule when a scheduled run fails.

The log contains only the export size, the object key, the number of exports kept and deleted, and, on failure, the failing stage with its HTTP status and numeric Cloudflare error codes. It never prints database contents, the export's signed download link, Cloudflare error text, or credentials. Wrangler's `d1 export --remote` prints the signed download link, so the workflow calls the API directly instead. [`test/unit/d1-backup.test.ts`](../../test/unit/d1-backup.test.ts) and [`test/unit/d1-backup-workflow.test.ts`](../../test/unit/d1-backup-workflow.test.ts) enforce these rules.

## Token scope: a deliberate deviation from issue #22

Issue #22 asked for a token scoped only to exporting this one D1 database. That is not possible: Cloudflare API tokens cannot be limited to a single D1 database, and the export endpoint needs **Account → D1 → Edit**, because an export locks the database. The token therefore reaches every D1 database in the account, including writes. The deviation is accepted deliberately, and these mitigations apply:

- **Protected GitHub environment.** The token lives only in the `d1-backup` environment, whose deployment branches are restricted to `main`, and a required reviewer approves the first run and any later run after the workflow or token changes. The secret is not available to other workflows, branches or pull requests.
- **Token expiry.** The token has an expiry date and is rotated before it passes. A leaked token stops working on its own.
- **R2 limited to one bucket.** The token's R2 permission applies to the backup bucket only, with no bucket-management or account-wide R2 grant.
- **A dedicated account.** Keep other D1 databases holding unrelated data out of this account, or accept that the token can reach them.

## Operator setup: explicit approval required

The implementation creates no Cloudflare or GitHub resources. Each step below is an operator action.

1. **Create the bucket.** Use any name, for example `mindfulness-scheduler-d1-backups`. Leave public access disabled: do not enable the `r2.dev` URL or connect a custom domain.

   ```sh
   # PRODUCTION RESOURCE: explicit approval required.
   npx wrangler r2 bucket create mindfulness-scheduler-d1-backups
   ```

2. **Create the API token.** In the Cloudflare dashboard, create a custom API token restricted to this account:
   - **Account → D1 → Edit.** The D1 export endpoint requires write access because it locks the database. Cloudflare cannot limit D1 permissions to one database, so this is the narrowest grant that can export; see [Token scope](#token-scope-a-deliberate-deviation-from-issue-22).
   - **R2 object read and write, applied to the backup bucket only.** Read is for listing during pruning; write is for upload and delete. Grant no bucket-management or account-wide R2 permission.
   - Set an expiry date and rotate the token before it expires.

3. **Add the GitHub configuration.** In the repository settings, create an environment named `d1-backup`. Restrict its deployment branches to `main`, and add the operator as a required reviewer for the first run. In that environment, add:
   - secret `D1_BACKUP_API_TOKEN`: the token from step 2
   - secret `CLOUDFLARE_ACCOUNT_ID`: the account ID
   - secret `D1_DATABASE_ID`: the `database_id` of `mindfulness-scheduler-prod` from the private production config
   - variable `D1_BACKUP_BUCKET`: the bucket name from step 1

4. **Approve the first production run.** The schedule only runs from the default branch, so merge the workflow first. Then open **Actions → D1 backup → Run workflow** and approve the `d1-backup` environment deployment. A successful log has three lines: `Export complete: … bytes.`, `Uploaded d1-exports/….sql.`, and `Retained 1 export(s); deleted 0.` Run the [restore check](#check-an-export-without-touching-production) on that export.

   An `R2 upload failed: HTTP 403` means the token's R2 grant does not cover the bucket. Fix the token; the run uploaded nothing.

   After the first run succeeds, remove the required reviewer from the environment so the weekly schedule runs unattended. Scheduled runs wait for review while it is set. Keep the `main` branch restriction.

## Restore

### Check an export without touching production

Use this procedure for the first run, and whenever an export's usefulness is in question. It reads one object from R2 and restores it only into a disposable local database.

```sh
# PRODUCTION READ: downloads private volunteer data. The *.local.sql name keeps it out of Git.
npx wrangler r2 object get mindfulness-scheduler-d1-backups/d1-exports/<timestamp>.sql --remote --file d1-restore.local.sql
node scripts/verify-d1-restore.mjs --file d1-restore.local.sql
rm d1-restore.local.sql
```

[`scripts/verify-d1-restore.mjs`](../../scripts/verify-d1-restore.mjs) imports the export into a new local D1 database in a temporary directory using `wrangler d1 execute --local`. It then prints:

- `quick_check: ok`: SQLite's structural integrity check. D1 does not authorize `PRAGMA integrity_check`, so `quick_check` is the strongest check it allows.
- `foreign_key_check: 0 violation(s)`.
- `rows <table>: <count>` for every table.

It exits non-zero if the import fails, the check is not `ok`, or any foreign key is violated. It prints table names and counts only, never rows or Wrangler's SQL diagnostics, and deletes the temporary database afterwards. Compare the counts with the expected roster, for example the number of volunteers and accounts the administrator sees in the application.

[`test/integration/d1-restore.test.ts`](../../test/integration/d1-restore.test.ts) runs this drill on every `npm test`. It builds a disposable database from `schema.sql` and `test/fixtures/seed.sql`, exports it with `wrangler d1 export --local`, restores it with the script, and checks every table's count against the source. The drill passed on 2026-11-27 with synthetic data only. The first check of a real production export, step 4 above, confirms that the remote export format restores the same way.

### Recover production: explicit approval required for each write

Choose the source:

- **Within 7 days of the problem:** use Time Travel. It restores the whole database in place, including any good writes made after the chosen time.

  ```sh
  # PRODUCTION READ
  npx wrangler d1 time-travel info mindfulness-scheduler-prod --config wrangler.main.production.local.json
  # PRODUCTION WRITE: explicit approval required. Replaces the entire database.
  npx wrangler d1 time-travel restore mindfulness-scheduler-prod --config wrangler.main.production.local.json --timestamp=<RFC3339 time>
  ```

- **Older, or when the current database must be kept for comparison:** restore an R2 export into a **new** database, then point the Worker at it. Never execute an export against the existing production database. The export recreates every table and reinserts every row, so it conflicts with the existing tables.

  1. Download and check the export as above, keeping `d1-restore.local.sql` until the restore is complete.
  2. Create and fill the new database, then confirm its counts match the drill's output:

     ```sh
     # PRODUCTION RESOURCE: explicit approval required.
     npx wrangler d1 create mindfulness-scheduler-prod-restored
     # PRODUCTION WRITE: explicit approval required.
     npx wrangler d1 execute mindfulness-scheduler-prod-restored --remote --file d1-restore.local.sql
     # PRODUCTION READ
     npx wrangler d1 execute mindfulness-scheduler-prod-restored --remote --command "SELECT COUNT(*) AS volunteers FROM volunteers"
     ```

  3. Set the new `database_id` (and `database_name`) for the `DB` binding in `wrangler.main.production.local.json`, run the read-only preflight, and deploy with separate approval, following the [production procedure](../../README.md#production-procedure--explicit-operator-action-required).
  4. Update the `D1_DATABASE_ID` secret of the `d1-backup` environment so weekly backups follow the new database. Delete `d1-restore.local.sql`.

Restoring data does not change application code, and redeploying code does not restore data.
