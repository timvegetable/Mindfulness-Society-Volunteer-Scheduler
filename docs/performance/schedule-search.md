# Optimizing schedule search: work budget and measurements

Issue #25 replaces the seed allocator in the administrator's browser with a bounded search for sessions on or after the cutover. This note records how the search is bounded and how the budget was calibrated and then set by the issue #28 comparison ([report](scheduler-comparison.md)). All numbers are **local**: Node 24 and Playwright Chromium on an AMD Ryzen 7 PRO 6850U laptop, with other test runs sharing the machine. Production browsers have not been measured.

## What the search does

`proposalSearch` (`src/shared/domain/schedule-proposal.ts`) runs the seed allocator, then `optimizeSchedule` (`src/shared/domain/schedule-search.ts`):

1. Open sessions after the cutover (positions not held by frozen assignments) are split into groups. Two sessions are linked when a shared candidate could not take both because of an overlap or travel buffer. `model.blockers` decides this, so the rule has one owner; one shared candidate decides a pair, because those rules depend only on the two sessions. The checks count against the budget and the search pauses during grouping like anywhere else, so with a zero budget no check is made and the seed is returned as it is. Groups run smallest first.
2. Each group gets an equal share of the remaining budget, and work it doesn't use passes to the next group. Branch-and-bound re-decides the group's free positions, most constrained session first. Everything outside the group stays fixed.
3. Every placement is checked with `model.blockers`, and every complete schedule is scored with `scoreSchedule` over the whole schedule. A group's result replaces the incumbent only when it is strictly better, so the result passes the publish check and is never worse than the seed. On a complete tie, the seed wins.
4. Pruning:
   - **Lower bound.** Most score levels can only grow as assignments are added, so the current score bounds them. Empty sessions, unfilled positions and dropped published assignments are bounded by filling each undecided session with the volunteers who still fit.
   - **Forward checking.** A check reads only assignments of the same session or volunteer, so after a session is decided only the volunteers just placed are re-checked.
   - **Interchangeable volunteers.** Volunteers with the same rank, the same candidate sessions, no published or started assignment and no assignment yet are taken in a fixed order.
5. After the groups, if the search changed anything, one deterministic pass enforces the weekly-limit rule: a volunteer may go above 2 sessions in a week only when that prevents a session from having no one. Each over-limit assignment that is not frozen is replaced by the best-ranked free volunteer who fits and is under the limit, or else dropped if the session keeps someone. Either change lowers the second objective level (over-limit assignments) without touching the first (sessions with no one), so the score strictly improves; the pass needs no scoring and costs only the rule checks it makes. It runs after the groups even when the budget is spent, which is why the work used can pass the budget by a few hundred to about a thousand units rather than a few hundred (see the report).
6. Volunteers are put in ID order before the model is built, so the work count, and therefore where the search stops, never depends on input order.

The search is a generator that pauses every 10,000 units. The client (`proposeInSlices` in `src/client/app.ts`) hands the page back between slices with `setTimeout`. Results don't depend on timing, because the work count, not the clock, decides when the search stops.

## Work unit and budget

One unit is one hard-rule check (`ScheduleModel.blockers`), whether it is made to group sessions, to place a volunteer or while scoring. Scoring also costs one unit per upcoming session. Scoring's backup check stops at the first candidate that could cover the session, so counting the checks scoring actually makes keeps the cost per unit within about 3× across input shapes. Weighting a score by sessions alone, or by sessions plus candidates, gave a 10–30× spread.

Search CPU per unit (Node, `process.cpuUsage`, after subtracting the seed allocator's time):

| Synthetic input | Shape | Search µs per unit |
| --- | --- | ---: |
| Historical scale | 75 volunteers, 15 weeks × 10 sessions, groups of ≤ 2 sessions | 1.1 |
| 2× scale | 150 volunteers, 30 weeks × 10 sessions | 0.95 |
| Dense | 30 volunteers, 2 days × 20 sessions in one 3-hour window | 2.3 |
| Dense, larger | 60 volunteers, 4 days × 30 sessions | 3.0 |

`searchBudget` is **400,000 units**, set by the issue #28 comparison (below). It was 600,000 when #25 merged, which #28 measured at 1.4–3.0 s of search in Playwright Chromium on this laptop across the comparison datasets; 400,000 measures 0.8–2.0 s (remeasured after the #28 review fixes). In Playwright Chromium, the browser check's crowded spring preview (20 two-person sessions in one hour, 20 volunteers) took 1.05–1.15 s from clicking **Preview schedule** to the result at the earlier budget, including the preview request. The longest gap between 10 ms timer ticks during the search was 54–73 ms.

## Budget decision (issue #28)

The [comparison report](scheduler-comparison.md) runs the search on five synthetic datasets (no production data was authorized). Every dataset except the one-session public fixture **stops at the budget**: the search is exhaustive, so proving that a schedule cannot be improved costs far more than finding it. The report's budget investigation reruns the exhausted datasets at 400,000, 600,000, 1.5 million and 3 million units:

- **Historical scale** (75 volunteers, 150 two-person sessions, groups of two sessions) needs about 1.28 million units to finish every group, and the finished search returns **the same schedule** as the search stopped at 400,000. The extra work only proves there is nothing better.
- **Thin roster** (the weekly limit binds) is not finished even at 3 million units, and the best schedule found at 1.5 million moves one fewer published assignment (43, not 44 of 160) than at 400,000 or 600,000. At 400,000 its workload sum of squares is 2188 against 2184 at 600,000 (level 6 of 11).
- **Dense overlap** (20–30 sessions in one three-hour window) never finishes. Multiplying the budget by 4–8 changes one level by one or two units (for example published assignments moved 25 → 23 on 40 sessions, or sessions with no one 9 → 10 on 120 sessions, which is worse: groups run one after another, so a better result in an early group can leave a later one less to work with, and a larger budget is not guaranteed a better schedule), at 4–8 times the waiting time.

So the budget was lowered from 600,000 to **400,000**, which is where all four exhausted datasets take 1–2 s in Chromium (the thin roster, at about 5 µs a unit, is the slowest at 2.0 s), instead of raising it to finish proofs that return the same answer. The cost is at most a few units at the 6th objective level on the thin roster. Grouping was not changed: the groups of the historical-scale dataset are already as small as the overlap and travel-buffer rules allow.

Two consequences to know about:

- Preview shows "Stopped at the search limit" on any term-sized roster, because the search cannot finish. The notice is correct, since the schedule is valid and at least as good as greedy, and there is nothing to act on.
- A group that reaches its equal share stops even when later groups finish cheaply and leave budget over, and the leftover only passes forward. This does not waste work at 400,000 or 600,000 (all of it is used), but at 3 million units the thin roster stops at 1.44 million. Carrying leftover back to stopped groups would use it; it would only matter if the budget is raised.

## Interface for the comparison (#28)

`proposalSearch(inputs, budget = searchBudget)` returns, when it finishes, a `Proposal`, a `ScheduleOutput` (`assignments`, `backups`, `shortfalls`) with `search: SearchReport`:

| Field | Meaning |
| --- | --- |
| `budget` | Work budget given |
| `work` | Work used, in the units above (0 with a zero budget or nothing to search) |
| `exhausted` | Whether the budget ran out before every group was searched completely |
| `groups` | Groups of open sessions after the cutover |
| `largestGroup` | Sessions in the largest group |

The test helper `proposeSchedule` (`test/helpers/proposal.ts`) runs `proposalSearch` to completion in one go; `proposeSchedule(inputs, 0)` returns exactly the seed allocator's output. Score both with `scoreSchedule(scheduleModel(snapshot, settings), assignments)` and check validity with `reviewProposal`. Browser search time is not part of the report: `test/browser/scheduler-comparison.spec.ts` measures it around `proposalSearch` in Chromium and records it with the comparison.
