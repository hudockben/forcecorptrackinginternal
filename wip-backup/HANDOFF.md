# Backup of unfinished work — 2026-12-20 (refreshed about 02:20 UTC on 12-21)

This branch is a BACKUP. Do not merge it and do not open a pull request from it.
The real pull request is hudockben/forcecorptrackinginternal#654, branch
`claude/eager-wright-heoo1x`. At backup time its tip was `b6773748`
("Paving logins are not sent the intercompany billing list").

The owner asked for this backup because their credits might run out before the
work finishes. A later session can pick it up from here. Delete this branch once
everything in it has landed on the PR branch.

## What the commits on this branch are

The branch tip is a merge commit with three parents. The tip's own files are
parent 1's files plus this `wip-backup/` folder.

1. **PR 4 line** (parent 1), work in progress, not verified:
   - `2de0e917` money part 2 (pushed)
   - `af816b86` F5, an OLD copy of the pushed `5387c7c6` ("Sales is not sent a
     job's contract or invoices")
   - `f20e4733` intercompany billing, an OLD copy of the pushed `b6773748`.
     The pushed version also went back to `hasAnyDivisionAccess` (fix IC1) and
     changed loadProjects on the three job pages (F5-B5).
   - `58429e68` G1a: "Job saves can carry a version, checked in one statement
     (opt-in)". G1a was verified. Its PR section is in
     `pr4-g1a-result.json` (build.pr_section and build.pr_test_line).
   - `4d110b56` G1b server half (WIP)
   - `ec9e0bde` G1b Turf page (WIP)
   - a final "WIP snapshot" commit with whatever was uncommitted in the PR 4
     worktree at backup time. At that point a stage was porting the Turf
     page's half to Paving, Kiewit Pinetree and Kiewit Mansio and squashing.
2. **Sales setting** (parent 2): a WIP snapshot on `b6773748`. It holds the
   owner's "Count it as no access" decision (below). Its build stage was still
   running, and it has not been verified or swept.
3. **G1a original** (parent 3): `a57b9570`, G1a as first built on `2de0e917`,
   before the rebase. Superseded by `58429e68`; kept only for reference.

`sales-no-access.patch` and `pr4-wip.patch` are the same WIP as plain diffs.

## Owner decisions at about 02:55 UTC on 2026-12-21 (recorded in wip-backup/actions-PLAN.md)

- PR 7, decision 9: intercompany money in Mathis is level 3 and admin only ("I would go with your recommendation for PR7"). Pages unchanged.
- PR 6, the open item "Daily rows on open pages": yes, open job pages show other writers' daily rows without a reload (poll + 'fct-records' message, the other polls' guards; no 409 on daily-row PUTs). Added to PR 6's contents.

## Refresh at about 13:00 UTC on 2026-12-21 (latest refresh — read this first)

- G3 (CRM records, build 7) workflow wf_e4574086-ebe running in scratchpad/next/wt on b185ee4d (script: workflow-pr5-g3.js.txt).
- Owner asked 12-21: "Add screenshot paste" + "add drag and drop files too" for the Mathis chat box (mathis.js; same upload as the
  paperclip, private library, limit 3 per question; text+picture clipboard = text only; not on personal pages; no server change).
  Workflow wf_06faefb7-989 in scratchpad/paste/wt on b185ee4d (script: workflow-mathis-paste-drop.js.txt). Told the owner it would be
  its own small step after the CRM step; push whichever is verified first, then stack the other on it and rerun its suites.
- Then G4, G5, G6-G8 as before.

## Refresh at about 11:20 UTC on 2026-12-21

- PR #654 merged 2026-12-20 06:09. The owner ALSO merged this backup branch into the default branch twice
  (PR 655, 12-20 17:17; PR 656, 12-21 02:46; production deploy 02:50 of 042c9652 = tested 9bd4ce11 code plus
  this wip-backup/ folder, which the site then served). Never put untested code in a backup tip's tree.
- claude/eager-wright-heoo1x restarted on 042c9652: 27b4435f "Take the work-in-progress notes off the site"
  (wip-backup/ removed, .vercelignore lists it) then b185ee4d = G2 (verified 53d2eb46 cherry-picked; same tree
  plus .vercelignore). Opened as PR #657 at the owner's request ("Open pull request").
- Next: G3 (CRM records, build 7) on b185ee4d, then G4, G5, G6-G8, each as follow-up PRs once the owner asks.
- Leftover test gap for G3: the signed-out branch of _procAddSupplierNow's re-add guard is untested.

## Refresh at about 08:20 UTC on 2026-12-21

- PR branch still at `9bd4ce11` (PR 5 G1 pushed).
- **G2** (parent 2 of this tip) is now a real commit, `9e3d912d` "Lists save one change at a time, so two people
  editing them keep both", on `9bd4ce11`: built, verified in browsers, verify findings V1-V6 and V8 fixed (V7 is
  pre-existing and closed by G5's gate), fix-stage sweep clean apart from known failures. The workflow's own final
  sweep was running at 08:15; then its PR section and Tests line.
- A review-audit workflow (wf_8c9bdf4c-5f3) checks the 21 edited existing suites lost no check, why the
  mathis-records-jobpages reorder was needed, and the '200 with no results' rule. To-do list: scratchpad
  pr5/g2-review-todo.md (copied here as g2-review-todo.md). Push G2 only after that and the standard review.
- test-auto-report-browser's Payroll section failed 174/9 at about 03:00-04:00 UTC and passed 183/0 at about 07:00
  on the same code: it depends on the time of day (local date vs UTC), not on G2.

## Refresh at about 03:50 UTC on 2026-12-21

- PR branch still at `9bd4ce11` (PR 5 G1 pushed).
- **G2** (parent 2 of this tip): a new WIP snapshot of scratchpad/pr5/wt: `679cb00f` plus the build agent's edits to
  other suites' list stubs (moved to scripts/lib/list-stub.js so their fake servers answer the new one-change list
  saves). Its own whole sweep had 13 failing suites: 3 known (equipment-install, home-scroll-keep, doc-text flaky) and
  the stub suites it was re-running (old-page, job-sync, procurement-po-race, job-money-tiers passed on rerun);
  auto-report-browser (9 failed) still to be looked at. Not yet verified in browsers, fixed or swept by the workflow.
- Before pushing G2: check that every edited existing suite changed only its list stub and lost no check.

## Refresh at about 02:20 UTC on 2026-12-21

- PR branch still at `9bd4ce11` (PR 5 G1 pushed).
- **G2** (parent 2 of this tip, `8e85ede1`): a WIP snapshot of scratchpad/pr5/wt mid-build: commit `679cb00f` "Lists save
  one change at a time, so two people editing them keep both" on `9bd4ce11`, plus uncommitted test edits. Not yet
  verified, fixed or swept. The G2 workflow (wf_9af62d15-c23) continues: verify in real browsers, fix, full sweep.
  Before pushing, check that the existing suites it edited (crm-revamp, documents-frontend, job-money-tiers,
  mathis-actions, money-pages-browser, procurement-*, manage-lists-browser, lists-wipe-guard, kiewit-mansio-browser)
  changed only where their subject changed and lost no check.
- Parents of this tip: the pushed tip `9bd4ce11`, the G2 snapshot `8e85ede1`, the previous backup `94b016dd`.

## Refresh at about 00:30 UTC on 2026-12-21

- **PR 5 G1 is PUSHED**: PR branch tip `9bd4ce11` "Lists can be changed one entry at a time (server half, not used
  yet)", with its PR section and Tests bullet (full sweep 368/370, only the known failures). The G1 snapshot in the
  previous refresh (`e7e2425a`) is superseded.
- **G2 running**: workflow wf_9af62d15-c23 (script `workflow-pr5-g2.js.txt`) in scratchpad/pr5/wt from `9bd4ce11`:
  the page list block and the lists record (build 6: FCT_PAGE_REV '6', floors unchanged so open tabs need no reload),
  real-browser verify, fix, full sweep, PR section. Then G3 (CRM, build 7), G4 (templates, scale entries, units with
  the owner's A'', build 8), G5 (the gate, MIN_LIST_REV 8), G6-G8 (Mathis list, CRM, template/scale kinds), each per
  spec sections 3 and 11.
- Parents of this tip: the pushed tip `9bd4ce11` and the previous backup `24cc2a4f`.

## Refresh at about 23:15 UTC

- PR branch still at `9189bb3d` (everything up to PR 4 is pushed).
- **PR 5:** the spec now has section 11 ("Aligned to PR 4 as built", with challenge notes) in `actions5-spec.md`. The
  owner answered its one question (11.5 Q1) on 2026-12-20: "Save if up to date" = option (A''), recorded there as
  DECIDED. G1 "Lists can be changed one entry at a time (server half, not used yet)" is parent 2 of this tip
  (`e7e2425a`, on `9189bb3d`; one new suite, test-list-entries-sql). Its review found F1-F8 (two quick supplier renames,
  a replayed rename moving a new same-name supplier, a unit set for a new key, sweep coverage, notes); the fix stage was
  running. Not swept, not pushed. Next: G2 (page list block + lists record, build 6) onward, per spec sections 3 and 11.
- Parents of this tip: the pushed tip `9189bb3d`, PR 5 G1 `e7e2425a`, the previous backup `9c406b94`.

## Refresh at about 19:40 UTC

- **Everything built so far is PUSHED.** PR branch tip `9189bb3d`: `edb138d8` Mathis browsing (with the owner's two
  choices), then PR 4's `cfb55e15` G1a and `9189bb3d` G1b (with "Refuse those too", plus old tabs' Send to
  Procurement refused). PR sections, the Before-merging line (one reload at every level) and Tests lines are in the
  PR description. The old patches were removed from this folder; the code is on the PR branch.
- **PR 5 started** (task #39): workflow wf_635c784e-bcc (script `workflow-pr5-align-g1.js.txt`) in
  scratchpad/pr5/wt from `9189bb3d`: re-checks the PR 5 spec against PR 4 as built (R1-R21 of its section 7) and
  appends section 11 to the spec (`actions5-spec.md` here is a copy taken mid-run, so section 11 may be missing or
  partial), challenges it, then builds G1 (the opt-in list server half), verifies and fixes. If a later session finds
  no G1 commit anywhere, start again from the spec: section 3 (G1 to G8), section 7 (R checks), section 11 if present.
- Parents of this tip: the pushed tip `9189bb3d` and the previous backup `b7b56873`.

## Refresh at about 17:10 UTC

- **PR branch** still at `e19ea764`; nothing new pushed.
- **Mathis browsing** (parent 2): `edb138d8` on `e19ea764`, with both owner choices, verified and fixed (worktree
  clean). Its full sweep was running (246 of 364 suites done; only the known failures plus the flaky
  test-mathis-preview-browser so far). Then: review, push, PR section, screenshots from shots2.
- **PR 4** (parent 1): G1a `28c84bdf` + G1b `86a7e3a0` on `e19ea764`, with "Refuse those too", verified and fixed
  (worktree clean). Its full sweep was running (116 of 367 done; only the known equipment-install failure so far).
  Then: review, rebase onto the browse push if that lands first (re-run the interplay suites), push both together,
  PR sections and the Before-merging line.
- Parents of this tip: PR 4 `86a7e3a0`, Mathis browsing `edb138d8`, the previous backup `34b6acf3`.

## Refresh at about 15:35 UTC

- **PR branch** still at `e19ea764`; nothing new pushed since 13:55.
- **Mathis browsing** (parent 2): rebased onto `e19ea764` as `a161108f`, with both owner choices built ("Open in the
  list" and "Only if nothing found"). Its verify stage finished and its fix stage was running; parent 2 is a WIP
  snapshot of that worktree mid-fix (7 files changed). Not yet swept. `mathis-browse.patch` is the diff from
  `e19ea764`. Workflow script: `workflow-mathis-browse-owner-choices.js.txt`.
- **PR 4** (parent 1): "Refuse those too" built and folded into G1b; G1a+G1b rebased onto `e19ea764` as `28c84bdf`
  (G1a) and `b4a49eba` (G1b). Its verify stage was running (merge resolution, interplay, the new refusal); fix and the
  full sweep still to come. `pr4-wip.patch` is the diff from `e19ea764`. Workflow script: `workflow-pr4-finish.js.txt`.
- Parents of this tip: PR 4 `b4a49eba`, Mathis browsing snapshot, the previous backup `4562712b`.

## Refresh at about 13:55 UTC

- **Pushed since**: `e19ea764` "A sales setting outside Turf and Paving counts as no access" is on the PR branch,
  with its PR section, a read-only check under Before merging, and its Tests line.
- **Mathis browsing**: verified, fixed and swept as `3f820610` on `b6773748` (360 of 363 suites pass, the 3 known
  failures). Not pushed: the owner then chose (2026-12-20) "Open in the list" (tapping a folder in Mathis's list opens it
  in place, no model call, same server access rules) and "Only if nothing found" (the files-named-like list under a
  library text search shows only when no passage matched). Workflow wf_a13632d5-650 adds both, rebases onto
  `e19ea764`, verifies, fixes and sweeps. Then: push, PR section, screenshots.
- **PR 4**: G1b fixed after two real-browser reviews as `42d95fe0` on G1a `58429e68` (still on the OLD F5/IC copies);
  132 job-writing suites pass. The owner chose "Refuse those too": tabs from before the update also get the one-time
  reload for cost-row, SOE-unit and Procore-import saves (they used to save Complete cost rows while the job save
  was refused). Workflow wf_bf886361-719 builds that, rebases G1a+G1b onto `e19ea764` (conflicts expected in
  loadProjects and api/data/[key].js), verifies, fixes and sweeps. Then: push both commits together, PR sections
  for G1a and G1b, a Before-merging line (one-time reload at every level).
- Parents of this tip: PR 4 `42d95fe0`, Mathis browsing `3f820610`, the pushed tip `e19ea764`, the previous backup.

## Refresh at about 08:35 UTC

- **Sales setting**: final commit `e19ea764`. The fix stage also routed the safety
  roster and the vacation tab through accessFromRow (SC-1, SC-2). The full sweep was
  running (218 of 362 suites done, only known failures so far). Next: finish the
  sweep, push onto b6773748, PR section, tell the owner.
- **Mathis browsing**: built as `cbac4c33`. It adds two tools, browse_files and
  find_files, behind a 'browse' render claim, plus title matches in
  search_library. New suites: test-mathis-browse-sql (173/0) and
  test-mathis-browse-browser (38/0). The verifiers found majors (F1 an unreadable
  job list reads as "no such job"; F2/F3 the found-by-name list under search;
  folders over 100 items unreachable), which the fix stage was working on. The
  snapshot holds that work in progress. Notes for later: folder rows in the chat
  listing cannot be clicked open; the console now uses all 8 render claims.
- **PR 4**: G1b now `fe394079` (amended). Verification in real browsers is under
  way.

## Refresh at about 07:05 UTC

The tip is now a merge of four parents. The tip's own files are parent 1's
files plus this folder.

1. **PR 4**: G1b squashed as `bb8d0681` "Every job save carries its version,
   and pages re-apply a person's change on a clash" (Turf, Paving, Kiewit
   Pinetree, Kiewit Mansio pages plus the server). It sits on `58429e68` (G1a),
   which sits on the OLD F5/IC copies. It is not yet verified: the next steps
   were to verify it twice in real browsers, fix, run the suites, rebase onto
   the PR tip and run a full sweep.
2. **Sales setting**: built as `5cb487f9` "A sales setting outside Turf and
   Paving counts as no access" on `b6773748`. Its new suite
   test-sales-outside-divisions-sql passes 264/0 and failed 173 checks on the
   old code. The snapshot also holds the fix stage's uncommitted work. The
   verifiers found only minor points:
   - SC-1: the safety roster still counts such a login;
   - SC-2: the vacation tab still lists one;
   - P1: an account whose only grant was such a value can stick on an empty
     Trucking page;
   - P2: opening Trucking or Intercompany by URL shows an empty division
     rather than "no access";
   - SC-3/P4: Manage Users is the same before and after.
   Still to do: fix, full sweep, push, PR section, tell the owner with a
   read-only query.
3. **Mathis browsing** (new request): "get mathis to browse the folder & file
   tree, doesnt make sense it can read text but not find the folder or file".
   This is a WIP snapshot on `b6773748`, with the build stage running. The
   goal: Mathis lists and finds folders and files by name in the library and
   in the job Documents tabs (nested folders, General / Non-Job), at exactly
   each login's page access; search_library also matches titles; the chat
   shows the listing under the reply; names reach the model only inside
   OUTSIDE MATERIAL. The design is in mathis-browse-stage-results.json.
4. The previous backup tip, `2d2064f9`.

## What is left, in the owner's order ("Keep this order")

1. **Sales setting = no access** (task 41). Owner, 2026-12-20: "Count it as
   no access".
   - A 'sales' value in a division where sales does not exist counts as no
     access there. The value can only be set by editing the users row by hand;
     the screens offer it only in Turf and Paving.
   - The rule lives in ONE place: api/lib/auth.js accessFromRow, keyed on
     SALES_DIVISIONS, platform admins skipped.
   - Scope chosen: all 16 divisions outside Turf/Paving.
   - The map stage's findings are in `sales-no-access-stage-results.json`.
     Outside the one-place rule: the safety roster reads raw division_roles;
     Manage Users still shows the stray badge; three existing suites assert the
     old behaviour and need updating.
   - Remaining: finish the build, write the new
     scripts/test-sales-outside-divisions-sql.js (it must fail on the old
     code), verify on the server and in a real browser, fix, run the full
     sweep, push, add the PR section.
   - Before the owner merges: give them a read-only query to check whether any
     live account carries such a value.
2. **PR 4 G1b** (task 34). Owner, 2026-12-19: "Protect all job edits".
   - Every job save carries a version.
   - Tabs opened before the deploy get a one-time "out of date, reload" at
     every level, through MIN_PAGE_REV (floors 5, MIN_READ_REV 3).
   - On a clash, current pages re-read and re-apply the person's change, so
     both changes land and the later one wins on the same box.
   - The spec is `actions4-spec.md` (FINAL; section 11 overrides).
   - Remaining: port the Turf page's half to Paving, Kiewit Pinetree and
     Kiewit Mansio (Mansio is generated: `node scripts/build-kiewit-mansio.js`,
     and `--check` must pass), then squash.
   - Then verify twice in real browsers (old tabs; clashes), fix, and run the
     suites.
   - Then rebase onto the PR tip (expect a loadProjects conflict from F5-B5),
     re-run the interplay checks, run the full sweep, and push G1a and G1b
     together. The server rule must never ship ahead of its page half.
   - Also: the generic 503 banner still ends " Your edits are kept locally.";
     G1b should fix that wording.
3. **PR 5** (task 39). Shared lists: pick lists, suppliers, CRM, schedule
   templates. Spec: `actions5-spec.md` (rev 3). Owner decisions D1 and D4 are
   recorded in it (2026-12-19, "Use both recommendations").
4. **PRs 6–8**. Daily rows, job trucking and infill; field operations and the
   payroll and quarry-sales blobs; composites and files. See
   `actions-PLAN.md` section 3.
5. **Conversation sharing**: `actions-PLAN-share.md`.
6. **Plan review steps 3–4**: `plan-review-PLAN.md`.
7. Saving and tagging Mathis-made files.
8. Briefing, page-aware help and cross-checks, plus "Mathis sees your screen"
   (task 38): always on, with a chip and ×, in the floating panel only.
9. Small fixes:
   - phone back-to-job-card tab for levels 1/2;
   - CO button overflow;
   - DELETE /api/projects removes daily_tracking by project_id across
     divisions with only an "L3 in any division" check;
   - at 1366×768 the open panel covers the right of the tab row;
   - the iPhone SE bar with Changes is crowded;
   - a road under "50 POs awaiting" at 375×812 and 393×851;
   - preview.js delete-card wording;
   - retire /api/suppliers and /api/cost-rows;
   - paving.html purple stage colours.
10. **Company knowledge loop** (owner, 2026-12-21: on the list, "do not need built
    right now"): Mathis learns from conversations through a reviewed loop; four
    labels (verified company facts, AI observations, unverified assumptions,
    approved management decisions); AI conclusions never become facts by
    themselves. Owner's words, a first sketch and the questions for later:
    `knowledge-loop-PLAN.md`. Added at the end; the owner can move it.
    Owner's answers the same day: approvers level 3 or up; anyone who can see the
    data may submit; no expiry (a submission leaves the review board once decided);
    production-rate feed skipped for now; browse in the library is fine; asked
    whether it adds nuance to answers (see the plan's last section).
    Then chose "Include observations too": answers may carry approved items AND AI
    observations (labelled as not reviewed), one short line each, only when they bear
    on the question; not assumptions or rejected items.

(Also added 2026-12-21 and building now: screenshot paste and drag-and-drop files
in the Mathis chat box, as its own small step after the CRM step.)

## Rules that still hold

- Each push to the PR branch must be safe on its own; the owner merges quickly.
- No fix may rely on people reloading a page.
- Schema changes must be additive and idempotent. Preview deploys run
  scripts/run-schema.js against the LIVE database.
- Never commit .md or .txt files to the PR branch. This backup branch is the
  only exception.
- Regression tests must fail on the old code.
- No Anthropic API calls without the owner's OK.
- Previews say "PREVIEW — STAND-IN DATA, NOT DATAWATCH", with invented names.
- No dollar amounts for plan reading anywhere in the AI console.
- The plan sample set may be read locally only. It is never copied or sent
  anywhere, and nobody's name, email, phone or licence number from it is ever
  written down.

## Test environment used

- Local Postgres. One fresh database per suite, made with the session's
  mkdb.sh: schema auth-schema.sql then neon-schema.sql, as a user
  `fct_test_user`.
- Run each suite with:
  `PG_TEST_URL=postgres://fct_test_user:test@localhost/<db> JWT_SECRET=test-secret`,
  plus a Chromium path for the browser suites, and with ANTHROPIC_API_KEY and
  DATABASE_URL unset.
- Known failures on the base:
  - test-equipment-install-sql 60/1 (date)
  - test-home-scroll-keep-browser 66/4
  - test-sched-board-rows 85/1 (weekends)
