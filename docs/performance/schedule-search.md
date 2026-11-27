# Optimizing schedule search: work budget and measurements

Issue #25 replaces the seed allocator in the administrator's browser with a bounded search for sessions on or after the cutover. This note records how the search is bounded, how the budget was calibrated, and what the issue #28 comparison should read. All numbers are **local**: Node 24 and Playwright Chromium on an AMD Ryzen 7 PRO 6850U laptop, with other test runs sharing the machine. Production browsers have not been measured.

## What the search does

`proposalSearch` (`src/shared/domain/schedule-proposal.ts`) runs the seed allocator, then `optimizeSchedule` (`src/shared/domain/schedule-search.ts`):

1. Open sessions after the cutover (positions not held by frozen assignments) are split into groups. Two sessions are linked when a shared candidate could not take both because of an overlap or travel buffer. `model.blockers` decides this, so the rule has one owner. Groups run smallest first.
2. Each group gets an equal share of the remaining budget, and work it doesn't use passes to the next group. Branch-and-bound re-decides the group's free positions, most constrained session first. Everything outside the group stays fixed.
3. Every placement is checked with `model.blockers`, and every complete schedule is scored with `scoreSchedule` over the whole schedule. A group's result replaces the incumbent only when it is strictly better, so the result passes the publish check and is never worse than the seed. On a complete tie, the seed wins.
4. Pruning:
   - **Lower bound.** Most score levels can only grow as assignments are added, so the current score bounds them. Empty sessions, unfilled positions and dropped published assignments are bounded by filling each undecided session with the volunteers who still fit.
   - **Forward checking.** A check reads only assignments of the same session or volunteer, so after a session is decided only the volunteers just placed are re-checked.
   - **Interchangeable volunteers.** Volunteers with the same rank, the same candidate sessions, no published or started assignment and no assignment yet are taken in a fixed order.
5. Volunteers are put in ID order before the model is built, so the work count, and therefore where the search stops, never depends on input order.

The search is a generator that pauses every 10,000 units. The client (`proposeInSlices` in `src/client/app.ts`) hands the page back between slices with `setTimeout`. Results don't depend on timing, because the work count, not the clock, decides when the search stops.

## Work unit and budget

One unit is one hard-rule check (`ScheduleModel.blockers`), whether it is made to place a volunteer or while scoring. Scoring also costs one unit per upcoming session. Scoring's backup check stops at the first candidate that could cover the session, so counting the checks scoring actually makes keeps the cost per unit within about 3× across input shapes. Weighting a score by sessions alone, or by sessions plus candidates, gave a 10–30× spread.

Search CPU per unit (Node, `process.cpuUsage`, after subtracting the seed allocator's time):

| Synthetic input | Shape | Search µs per unit |
| --- | --- | ---: |
| Historical scale | 75 volunteers, 15 weeks × 10 sessions, groups of ≤ 2 sessions | 1.1 |
| 2× scale | 150 volunteers, 30 weeks × 10 sessions | 0.95 |
| Dense | 30 volunteers, 2 days × 20 sessions in one 3-hour window | 2.3 |
| Dense, larger | 60 volunteers, 4 days × 30 sessions | 3.0 |

`searchBudget` is **600,000 units**, which is about 0.6–1.8 s of search on this laptop. In Playwright Chromium, the browser check's crowded spring preview (20 two-person sessions in one hour, 20 volunteers) took 1.05–1.15 s from clicking **Preview schedule** to the result, including the preview request. The longest gap between 10 ms timer ticks during the search was 54–73 ms.

## Known limit

The synthetic historical-scale input needs about 2.24 million units (about 2.2 s) to finish every group, so it **stops at the default budget**. Its tiny groups have two-person sessions with about 30 candidates each, and proving that the seed's pair can't be beaten costs dozens of full scores per group. Real rosters have fewer interchangeable volunteers, so they are likely to need at least as much. The search is still valid and never worse than the seed when it stops. Issue #28 should measure real data before deciding whether to raise the budget, cheapen scoring, or accept the notice.

## Interface for the comparison (#28)

`proposeSchedule(inputs, budget = searchBudget)` returns `Proposal`, a `ScheduleOutput` (`assignments`, `backups`, `shortfalls`) with `search: SearchReport`:

| Field | Meaning |
| --- | --- |
| `budget` | Work budget given |
| `work` | Work used, in the units above (0 with a zero budget or nothing to search) |
| `exhausted` | Whether the budget ran out before every group was searched completely |
| `groups` | Groups of open sessions after the cutover |
| `largestGroup` | Sessions in the largest group |

`proposeSchedule(inputs, 0)` returns exactly the seed allocator's output. Score both with `scoreSchedule(scheduleModel(snapshot, settings), assignments)` and check validity with `reviewProposal`. Browser search time is not part of the report: measure it around `proposalSearch` in a browser.
