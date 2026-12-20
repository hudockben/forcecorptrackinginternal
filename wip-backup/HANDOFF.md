# Backup of unfinished work — 2026-12-20, about 06:15 UTC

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
