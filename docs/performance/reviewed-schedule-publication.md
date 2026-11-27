# Reviewed-schedule publication: bounds and CPU measurements

Issue #24 moves schedule computation to the administrator's browser. Preview returns the scheduling inputs; publish accepts only the assignments the administrator reviewed and checks them. This note records what each request now does, what grows, and the **local** CPU measurements. **Production CPU for preview and publish is not measured here and remains outstanding.**

## What each request does

| Request | Server work | Grows with |
| --- | --- | --- |
| `admin.schedule.preview` | Read (existing projection: users, volunteers, sessions, runs, assignments, availability); select inputs; validate and serialize the response. No allocation. | Eligible volunteers and their weekly intervals; sessions and dated exceptions from the start of the current New York week; the current run's assignments. Also the stored assignment table, which is still read in full (audit change 1, not done here). |
| `admin.schedule.rerun` (publish) | Read (new projection: users, centers, volunteers, sessions, runs, assignments, backups, availability); validate the payload; fence on the scheduling-input and published revisions; build the rule model; check every submitted assignment against the hard rules; derive backups and shortfalls; build rows; diff, prepare the stored schedule and commit. | The submitted assignments (about 34 bytes each with short IDs, so UUID IDs allow roughly 800 positions inside the 64 KiB request limit; assignments are sent grouped by session for that reason), plus the same whole-snapshot clone, diff and prepared-schedule work as before. |

Bounded-work audit notes:

- The preview response is bounded by the inputs a proposal needs. Ineligible volunteers, cancelled sessions, sessions and exceptions dated before the current week, and all earlier runs' assignments are omitted. Backups are not returned: the browser derives them.
- The new publish projection does not delete unloaded tables: the commit diffs only loaded tables, and a test confirms other tables are untouched.
- Publish adds a nullable `scheduling_runs.published_by` column (migration `0008_schedule_publisher.sql`). It adds no table and no history that grows beyond one short value per revision.
- The request is rejected before any work beyond validation when the preview's revisions are stale. Rule violations in a rejection are capped at 50, with the total.
- Not changed, and still the largest costs: every past run's assignments and backups are loaded, cloned and diffed on each publish (audit change 1), and `schedulableSessions` sorts through Temporal conversions whose caches hold 256 entries, so inputs above about 256 sessions thrash them.

## Restoring an earlier revision (issue #27)

| Request | Server work | Grows with |
| --- | --- | --- |
| `admin.schedule.revisions` | One query on `scheduling_runs` joined to `users` for the publisher: `status = 'completed'`, newest first, `LIMIT 51`, resumed by an `(output_revision, id)` keyset cursor, using `idx_scheduling_runs_output_revision` (migration `0009`). It reads no assignments. | Nothing: at most 50 rows per page; the browser asks for older pages only when the administrator does. No silent limit: the cursor reaches every revision. |
| `admin.schedule.restore.preview` | The publication projection, then the rule model, one pass through `admitAssignments` (indexed, like `checkSchedule`) and one `reviewProposal` for the derived shortfalls. Writes nothing. | The chosen revision's assignments, plus the same stored-assignment read as publish (audit change 1). The response lists only the sessions and volunteers it mentions. |
| `admin.schedule.restore` | The same as publish with the plan's assignments as the proposal, through `publishAssignments` and `reviewProposal`; fenced on the reviewed `schedulingInputRevision` and `publishedRevision`. | The same as publish. |

A restore adds no table and no column. Its request is three integers, so it is far inside the 64 KiB limit. Local or production CPU for these requests has **not** been measured.

## Method

A temporary vitest probe (removed after use, per [validation guidance](../agents/validation.md)) built a deterministic synthetic snapshot, then measured process CPU time (`process.cpuUsage`, user plus system) in Node 24 on an AMD Ryzen 7 PRO 6850U, 7 repetitions after construction, so the first sample includes a cold JIT. It calls the real handlers' building blocks in-process and omits D1, authentication, HTTP and workerd, so it is a relative comparison, not a production prediction.

- **Historical scale:** 75 volunteers (ranks 1–3), two weekly intervals each (4 hours), 30 dated exceptions, 15 weeks of 10 sessions (150 sessions, 225 positions, every seventh a `univ100` class, three centers), ten earlier published runs, so 2,250 stored assignments and 18,840 stored backups. This follows the shape of the private backup measured in [the Insights note](insights-read.md) (74 volunteers, 144 intervals, 54 assignments) with a longer semester of sessions.
- **2× scale:** 150 volunteers, 30 weeks (300 sessions, 450 positions), twenty earlier runs: 9,000 stored assignments and 165,480 stored backups.
- **Preview (new):** select inputs, validate and serialize. **Publish (new):** `structuredClone` of the snapshot, payload validation, `reviewProposal` (model, `checkSchedule`, `deriveSchedule`), build rows, validate the view, `prepareCommit` diff, `prepareSchedule`. **Publish (old):** the same, with `generateSchedule` in place of the payload and review.
- The proposal timed as "browser" is the seed allocator, which runs in the administrator's browser instead of the Worker.

## Results (CPU ms, median; first sample in parentheses)

| | Historical scale | 2× scale |
| --- | ---: | ---: |
| Server allocation removed from preview and publish (`generateSchedule`) | 57.5 (53.5) | 488 (443) |
| **Preview handler (new)** | **1.4 (5.6)** | **1.7 (1.8)** |
| Browser proposal (seed allocator, in the browser) | 48 (73) | 415 (419) |
| **Publish review: model + check + derive** | **18.9 (22.6)** | **90.6 (86.8)** |
| — model (sessions, frozen assignments) | 3.6 (7.4) | 46 (52) |
| — hard-rule check | 0.7 (1.6) | 1.4 (1.5) |
| — derive backups and shortfalls | 5.0 (10.9) | 36 (38) |
| Publish: snapshot `structuredClone` | 16.7 (32.7) | 161 (144) |
| Publish total, new | 162 (256) | 1,469 |
| Publish total, old | 203 (340) | 1,710 (1,793) |
| Preview response | 68,790 bytes | 133,535 bytes |
| Publish request (225 and 450 assignments, short IDs) | 7,644 bytes | 15,219 bytes |

## Reading the results

- Preview no longer allocates on the Worker: about 1.4 ms (5.6 ms cold) instead of 57.5 ms. The browser now does the 48–73 ms of allocation.
- Publish validation and derivation (18.9 ms median, 22.6 ms cold) cost a third of the old server-side generation and are linear in the submitted assignments, apart from the model's session sort at 2×.
- **Publish as a whole is not within 10 ms in this local measurement (162 ms), and was not before (203 ms).** The remainder is whole-snapshot work that this issue does not change: cloning, diffing and preparing every stored assignment and backup. Those rows pile up with each publish (18,840 backups after ten runs here), so narrowing the read to the current run (audit change 1) is the lever that matters next. The acceptance criterion that validation and derivation fit without the old generation holds in relative terms; whether the request fits the Free plan's 10 ms must be established in production.
- The check on 450 assignments takes 1.4 ms because it indexes each volunteer's and session's assignments instead of rescanning all of them.

## Outstanding

Operation-attributed production CPU for `admin.schedule.preview` and `admin.schedule.rerun`, first request in a fresh isolate and repeats, on the real roster and schedule. This needs a deployed Worker and an authorized administrator, and writes a revision when publishing, so it needs separate approval. It is not done here.
