# G2 review to-do (after the workflow ends)
- Standard review: authors, trailers, no .md, diff --check, mansio --check, PO blocks identical to 9bd4ce11.
- Test-edit audit (small workflow): every existing suite changed in 9bd4ce11..HEAD -- scripts/ changed only where
  its subject changed (list stub / POST ops / build number), lost no check (count before/after).
  Build-stage files list included: job-save-races, lists-wipe-guard, procurement-page, procurement-browser,
  manage-lists-browser, crm-revamp, documents-frontend, job-sync-pure, job-money-tiers, mathis-actions,
  money-pages-browser, kiewit-mansio-browser + 9 fixture suites (home-cost-booked, home-stage-period,
  job-money-tiers-browser, job-sync-browser, mathis-panel-action, mathis-records-jobpages, old-page-browser,
  po-tab-lists, procurement-po-race).
- SUSPICIOUS: mathis-records-jobpages: new lists-message checks placed right after the listens check made a
  later deadline check fail 2/3; moved to the end -> 3/3. Find out WHY (does a lists read disturb the deadline
  read/redraw? a shared busy flag? focus?). Don't accept a reorder that hides a page interaction bug.
- Confirm test-auto-report-browser Payroll 9 failures also fail on 9bd4ce11 today (date-dependent) myself.
- test-old-page-browser now expects page build >= MIN_PAGE_REV rather than == ; fine, but make sure it still
  fails if a page sends a build below MIN_PAGE_REV.
- "A 200 answer with no results is treated as not saved" -> pages retry then park. Check a real server never
  answers 200 without results for a valid op (else real users get a parked line).
- V7 (pre-existing): build-5 tab whole save undoes build-6 adds until G5's gate. Mention in PR section? It is
  the same as before G2 (two build-5 tabs). Closed by G5 (MIN_LIST_REV 8). Keep G5 in this PR.
- V8: test-list-sync-browser 'no out-of-date line' check cannot fail (headers dropped) — fix stage should handle.

## Audit results (wf_8c9bdf4c-5f3, 09:00Z) — test-only follow-ups to make after the G2 workflow ends, then amend
All 21 edited suites: no safety protection lost (wipe guard mutation-checked: 28 checks fail on the old bug).
INV-Q1: reorder was a TEST timing artifact (start-up backfill -> Home redraw -> loadDeadlines), not a page bug.
INV-Q2: every real 200 from a valid list POST carries results[] (16 probes) -> no false 'not saved yet'.
INV-Q3: old-page build check still fails at build 4.
Do:
1. TB-1 (confirmed): test-documents-frontend: assert pollLists body has `await _listReadSoon(LISTS_KEY);` and no apiGet(, per page (T/P/K, + mansio if PAGES can take it).
2. TB-2: test-mathis-actions: limit AHEAD 'lists' exception to tracker/paving/kiewit-pinetree/kiewit-mansio.
3. TA-1 residual (confirmed): test-procurement-page: add 'unsure' case (lost answer then 403 -> rejects /may or may not be on the list/) and 'same name added again while the earlier add is not stored' (-> rejects /not saved yet/). Each must fail with the `return want` mutation.
4. TA-2: pin stored shape '{"name":"Cobalt Aggregates"}' (test-procurement-page:942) and exact compare in test-list-sync-browser:500. Pages render s.state||'' (build 5 and 6) so {name} alone is safe.
5. INV-1 (confirmed): test-mathis-records-jobpages-browser openPage: wait for _drBackfillDone and _jobFiguresTimer === null after the waitForFunction (line ~163).
Then rerun: documents-frontend, mathis-actions, procurement-page, list-sync-browser, mathis-records-jobpages-browser (x3), and amend the commit's Tests paragraph if counts change.
