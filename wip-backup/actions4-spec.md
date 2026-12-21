# Mathis actions PR 4: build spec

Job records, bid lines, invoices and schedules, with a version check on every job save.

Rev 3 (2026-12-19), revised the same day after two review rounds (section 10.1's table: two critics, then a second critic on the revision, the R2-C2 rows) and a final pass on the second revision's new design (section 11: the browser journal, the clock offset, the side row of refused schedule edits and the leave prompt were each simplified or dropped). The owner chose "Protect all job edits" (Update 2 for everyone). Every save of a job, by every page and by Mathis, carries the version it was read at. The server writes it only if the record is still at that version. A current page whose save meets a newer version reads the job again, puts the person's change on the fresh copy and saves again, so neither the person's change nor a colleague's newer work is lost. Tabs opened before the update are told to reload (build 2 tabs only on a job save; a construction-schedule save signs an old tab out, with the reason on the sign-in page, 2.12). Rev 2's server-owned `_rev` and its claims merge are dropped. Section 10 says what changed and why. Rev 2 stays at `actions4/spec-rev2.md`.

References (read-only worktrees: never edited, committed in or checked out):
- `ref-m2` = 7460d34 ("Daily-row money is not sent below level 3"): money part 2 as built (S6-S11). PR 4 is built on it after the rebase. **Every file:line below is at ref-m2 unless it is prefixed** `head:`, `a3:` or `r15:`.
- `ref-head` = 73f77f9: the branch with actions PR 3 (G1-G7, the floating panel) on page build 3. Prefixed `head:`. The pushed PR head has since moved to **7d25a13**, four commits on (62eb4e0, 4ece2b3, c7266ea, 7d25a13: Mathis card wording, the panel, the console, the library; in ref-head's object store). They touch none of money part 2's files. **Money part 2 is rebased onto 7d25a13 and PR 4 is built on that** (1.5).
- `ref-a3` = c8c27ba and `ref-r15` = 7e084b6: rev 2's references, cited in only a few places.
- m2 and head part at b5a1c2e. Section 1.5 lists where they differ in the files PR 4 touches.
- Pages: tracker.html (Turf, "T"), paving.html ("P"), kiewit-pinetree.html ("K"). kiewit-mansio.html is generated from K by `scripts/build-kiewit-mansio.js`, so Mansio follows Kiewit everywhere. Where a page column gives a bare line number, it is tracker.html.

Notation, as in the PR 3 spec (actions3/spec.md):
- **H**: handler
- **P**: policy by division and level
- **C**: card fields by tier
- **D**: delete confirm
- **F**: stale fingerprint (the projection `printOf` hashes)
- **U**: Undo
- **R**: how open pages learn of the change, and what happens to a page's own unsaved edit
- **T**: tests

Tiers are `sales`, `level1`, `level2`, `level3`, `admin` and `platform`. Every level check runs `policy.levelIn`, which checks hasDivisionAccess first and then levelFor. (levelFor falls back to users.role, so it must never be reached without the division check.)

---

## 0. The short version

1. **Today nothing stops an old copy of a job from being saved over newer work, and a refused save is lost.**
   - The pages' whole-job save sends no version: `saveProject` (tracker.html:10898-10911; P 10372, K 7855) PUTs `{value}` only (`apiPut`, tracker.html:5659-5679).
   - The read the pages load jobs with returns none: `_batch` selects `key, value` (api/data/[key].js:332).
   - The PUT's own check (`baseUpdatedAt`, api/data/[key].js:630-648) is a separate SELECT compared to the millisecond, so a write can land between it and the write. Only archive and restore (tracker.html:17884), the archived-job delete (18043), the PO list (11498) and Procurement's supplier add (28737) send it.
   - A bid line save replaces the stored line with the page's copy, or appends it when it is missing (api/bid-items.js:243-323). An old line overwrites newer fields and brings back a deleted line.
   - A save that failed is kept on the page only until the next read of the jobs replaces it: `loadProjects` drops a read only while a save is still waiting or out (`_overtaken`, tracker.html:10304), not after one failed.
2. **The version is the record's `updated_at`, to the microsecond, handed out as fixed text** (for example `2026-12-19T17:04:44.113377Z`).
   - Every read that asks (`versions=1`) hands it out with the value: a single GET as `version`, `_batch` as `versions`, and every save answer as `version`. The reads also say how long ago the record was last written (`age`), by the database's own clock.
   - Every write of a versioned key is one conditional statement: `... WHERE key = $k AND updated_at = $base`.
   - A save that names no base can only create the record.
   - A miss answers 409 `Conflict` where the version moved, with no record in it (so no money), or `Deleted` / `Archived` as today, or 409 `Refused` where the version did not move (a write the server could not make for another reason: shown once, never retried). A save the archive-name rule would refuse is answered `Archived`, never `Conflict`, and a whole save over an archived record lands only as its restore (2.5).
3. **Versioned keys:** job records, bid lines (inside the job record), each job's construction schedule and each division's bonus settings. The job index is not versioned: every daily entry saves it, and nothing on a daily path may gain a 409. Daily rows and the daily-row PUT are untouched.
4. **Current pages never lose a change on a clash without saying so.**
   - One request per job is out at a time, each sent with the version the last answer gave. A request's whole cycle (send, any re-read, re-apply and re-send) counts as one save out.
   - On `Conflict` the page reads the job again. It takes the person's change as the difference between the copy it last read and the copy on screen (fields, and list entries by id), puts that change on the fresh copy, and saves again.
   - Up to four tries. Then the change is kept on the page, a message names the job and says so plainly, and the page tries again every minute, hidden tab or not. The browser asks before a page with a change not yet saved is closed. There is no browser journal (section 11, S-S1): a change on a page closed anyway is not saved, as the browser's prompt warned.
   - A field both people changed takes the person's value only where the person's change was made after the stored record's last write: the page measures how long ago the person made it, and the database says how long ago the record was last written (D16). Otherwise the stored value stands and the person is told. A delete is weighed the same way: an entry a colleague changed after the person deleted it stays, and the person is told (D5). Something a colleague deleted stays deleted, and the person is told their change to it was not kept.
   - A save refused because the person was signed out (401) is not saved: the page says so, and the sign-in page says so again.
   - A job archived, restored or deleted since the page read it gets nothing re-applied: the page files it where the record now is and says the change was not saved.
   - A request whose answer was lost is settled by a read, part by part, before anything is sent again, so nothing lands twice and nothing a colleague deleted comes back.
   - A refused save (deleted, archived, out of date, not at this level, or `Refused`) is shown once as not saved, and never re-sent by a retry, a poll or a read.
   - Each message is its own line and stays until the person closes it (or, for a change not saved yet, until it lands), so one message never hides another.
   - Nothing is redrawn under the cursor, and daily rows are never touched.
5. **Old tabs are told to reload.**
   - The pages go to build 5 (`FCT_PAGE_REV = '5'`). The server's two floors (`MIN_PAGE_REV`, `MIN_PAGE_REV_PRICING`) both go to 5.
   - So every build 3 or 4 tab at every level shows the out-of-date line within a minute, and its next job save is refused with "reload, then make the change again". Build 2 tabs read no floor, so they see the reload line only on a job save.
   - The page-build gate also covers schedules and bonus settings. A schedule save from an old page is answered 401, which every old build answers by signing out (its own code, 2.12): the old tab leaves at its first schedule save, instead of showing "Save failed — kept in this tab" on every schedule edit until it is closed. That one change (about a second of typing) is not saved, and the sign-in page says the page was out of date and the change must be made again (D21).
   - A new floor for reads (`MIN_READ_REV = 3`) keeps builds 3 and 4 reading archived jobs as archived.
6. **Mathis writes with the version its confirm-time read took** (the preflight, where `printOf` is compared). A version that moved since then answers the card's existing stale state, with a fresh card. Mathis never retries blind and never overwrites.
7. **Six groups, each safe on its own. G1 is two commits** (section 11, S-S8); every other group is one:
   - **G1a** the server half of the version check, opt-in: a request that sends `baseVersion`, or asks for versions, gets the new behaviour; every other request and answer is exactly as at ref-m2, so nothing changes for anyone and the existing suites pass unchanged;
   - **G1b** the page half, the build raise, and the requirement switched on (a save without a base only creates; the gate on schedules and bonus settings). No Mathis kind writes a job yet, and Mathis's handler list is unchanged;
   - **G2** job fields, home year and the planner (with the pages' `'job'` owed read);
   - **G3** invoices, combined invoices and the contract split;
   - **G4** bid lines;
   - **G5** create, archive and restore, plus bonus settings;
   - **G6** the construction schedule.

---

## 1. What the PR 4 paths are today (ref-m2)

### 1.1 Who sees what on the job pages

From the `perm` objects: tracker.html:5336, paving.html:4735 and kiewit-pinetree.html:4557 (`_levelHere` at tracker.html:5327, paving.html:4726, kiewit-pinetree.html:4546).

Flags, the same on all three pages:
- canEdit = admin, level3, level2
- canDeleteProject = admin, level3
- canSeeJobCost = admin, level3

Visible tabs (null means all tabs):
- **Turf:**
  - level1 and level2: info, schedule, po, procurement, trucking, docs
  - sales: crm, schedule, construction, po, docs, trucking
  - level3 and admin: all
  - So Home and Financials are level3/admin only. The Construction Schedule is sales plus level3/admin; Turf level1 and level2 do not have it.
- **Paving:**
  - level1: info, schedule, po, trucking, docs
  - level2: home, schedule, info, po, trucking, docs
  - sales: crm, schedule, po, docs, trucking
  - There is no construction schedule on Paving.
- **Kiewit and Mansio:**
  - level1: info, schedule, po, trucking, docs
  - level2: home, schedule, construction, info, po, trucking, docs
  - level3 and admin: all
  - There is no sales grant: `_levelHere` reads anything else as level1 (kiewit-pinetree.html:4546).

The Bid Items view: Turf opens it for canEdit, cost-free below level 3; Paving and Kiewit open it for canDeleteProject. This matches `BID_EDIT_LEVELS` (api/lib/auth.js:496): Turf admin, level3, level2; the others admin and level3.

### 1.2 The paths

Fields named here are the stored record's keys. "Version today" says what the save carries now.

| Path | Page code (T; P; K) | Who today (page) | Server write today | Version today |
|---|---|---|---|---|
| Job fields (Info tab) | `updateProjectField` 18392 (ungated, fires on every keystroke); assignments `selectAllProjectAssignment` 18424, `toggleProjectAssignment` 18448. P 12754/12789/12813; K 10236/10264/10288 | level1, level2, level3, admin wherever the Info tab shows | Whole PUT via `saveProject` (600 ms debounce) | none |
| Home year | `_homeYearsSet` 7714 (canEdit; save at 7727). P 7039 | Turf level3/admin (Home); Paving level2+; Kiewit/Mansio none | Whole PUT per job | none |
| Projection Planner (`ppSchedule`) | `_ppSave` 45175-45182 copies the whole `_pp.schedule` (taken at `_ppOpen` 45184) over the job's; `_ppAutoFill` 45107 fills absent future weekdays. P 34930/34939/34862; K 31964/31973/31896 | level2+ on all three | Whole PUT | none |
| Contract by year (`contract-years`, Turf) | `cyrSplit` 24026, `cyrByCost` 24042, `cyrSet` 24056, `cyrAddYear` 24073, `cyrAddYearAt` 24093, `cyrDropYear` 24108, `cyrClear` 24124 | level2+ ("Split by cost": level3/admin) | Whole PUT; below level 3 the server works out each year's bid (`keepYears`, api/lib/job-money-keep.js:265); the PATCH of `contract-years` is refused below level 3 (api/data/[key].js:403) | none |
| Invoices (`invoices`, `invoiced`) | `invSet` 21724, `invAdd` 21743, `invDel` 21756; `invoiced` set to the lines' total by `_invSync` 21584. P 16336/16355/16368; K 13485/13504/13517 | level2+ (shown at level1 on the Info tab) | Whole PUT | none |
| Combined invoices (Turf) | `_invComboSave` 23575, `_invComboDelete` 23725, through `_invComboWrite` 23228: fresh `_batch` read (`_invComboRead` 23089), plan, per-job PATCH via `_invComboPatch` 23008 | Turf level2+ | PATCH per job `{invoices, invoiced, invoiceCombosGone}` (+ `archivedAs`) | none |
| Archive / restore (Turf) | `_archiveJob` 17935, `_restoreJob` 17974 via `_jobRecordChange` 17861-17907 (fresh GET, PUT with `baseUpdatedAt`, 4 tries) | Turf level3/admin | Whole PUT; the archive-name rule (api/data/[key].js:802-830) | `baseUpdatedAt`, ms, checked before the write |
| Archived-job delete (Turf) | `_deleteArchivedJob` 18012 | Turf level3/admin | PUT null | `baseUpdatedAt` |
| Create a job | `addProject` 17610-17630 (record PUT, then index). P 12493; K 9976 | level3/admin | Two PUTs | none |
| Delete a job | `_deleteJobEverywhere` 17736-17760 (index saved before the null PUT, 17743-17744). P 12572-12586; K 10055-10069 | level3/admin | PUT null (level 3 only, api/data/[key].js:534) | none |
| Bid line edit (incl. Plan / Day) | `updateBidItem` 18606 → `patchBidItem` 11024 → `_doBidItemPut` 11038; Plan / Day `_bidPlanRateCommit` 19689. P 12968/10454/10468; K 10443/7937/7951 | Turf level2+ (cost-free below level 3); Paving/Kiewit level3/admin | `PUT /api/bid-items`: replace the line by id, **or append it if missing**; stores `normalize()`'s form (api/bid-items.js:81-98: numbers, null for blank codes, unknown keys dropped) | none |
| Bid line add / remove, sections | `addBidItem` 18474, `addBidSubCode` 19986, `removeBidItem` 18591, `updateBidGroupCode` 19954, `removeBidGroup` 19940 | As bid line edit | Whole PUT (a section rename then sends each renamed line through bid-items, `_putProjectThenRenamedLines` 10954-10969) | none |
| Change orders | `showCOModal` 18635, `_addCO` 18687, `_removeCO` 18701 | As bid line edit | Whole PUT | none |
| Mark Complete | `toggleBidItemComplete` 18710 (canEdit). P 13245; K 10542 | level2+ on all three | Whole PUT | none |
| Quick edit (Cost Tracking) | `_saveBidQuickEdit` 30950 writes **every** pre-filled box (and adds a missing line). P 22315; K 19286 | level3/admin | Whole PUT per job | none |
| Pin | `togglePin` 17590-17607: below level 3 a PATCH `{pinned}`, else a whole save. P 12473; K 9956. (head:tracker.html:17480-17487 pins through the whole save at every level) | any level (`togglePin` checks none) | PATCH or whole PUT | none |
| Bonus settings | `_finLoadBonus` 36333 (re-read on each visit), `finSetBonus` 36398, `_finFlushBonus` 36382 (whole `{overhead, target, share}`). P 27672/27737/27721; K 24670/24735/24719 | level3/admin (Financials); server LEVEL3_ONLY (api/data/[key].js:129-133) | Whole PUT; **no page-build gate** | none |
| Construction schedule | `_csSaveNow` 48149-48164 (bare `fetch` PUT, 700 ms debounce, no flush on hide); `_csLoadJob` 48167 (a failed read becomes `_csBlankData()`, 48174-48178); `_csEdit` 48211, `_csDeleteRow` 48257, `_csMoveRow` 48264, `_csApplyTemplate` 48303. K 34705/34723 | Turf: sales, level3, admin. Kiewit/Mansio: level2+. Paving: none | Whole PUT (generic upsert); wipe guard "schedule rows" (api/lib/wipe-guard.js:165-166); **no page-build gate** | none |

Other page code that ends in `saveProject` (so in a whole PUT): `deleteDailyRowsBySubCode` 18231, `_bidGroupMeasureEdit` 19029, `commitProcoreImport` 20571, `commitBidCopy` 21041, `_soeSetUnit` 34193 (every job on a code), `_procFlushProjectSaves` 28332, `_jobSaveResent` 17846, and `_syncINVRowField` 17551 (which saves the whole job at 17587 although it changes only a daily row; P 12434/12470; K 9917 is never called).

### 1.3 How open pages learn of changes today

- **The jobs poll** (`_pollProjects`, tracker.html:42112-42175; POLL_MS 60 s at 42079; P 31978, K 29007):
  - reads the job index and acts only when ids plus `_ts` changed;
  - is skipped while any input, textarea or select has the focus (`_isEditing`, 42084-42087) or while a save of the page's own is waiting or out (`_projSavesPending`, 10950-10953);
  - runs on an interval and at once when the tab is shown again (`_pollAll`, about 42447 and 42453).
  - head's `_isEditing` does not count focus inside the floating panel (head:tracker.html:41817-41821; head:paving.html:31677; head:kiewit-pinetree.html:28706). m2 has no such exemption.
- **`loadProjects`** (10283; P 9792; K 7275) replaces `projectsList` whole (10370). It drops its read only if a save of the page's own is waiting, out, or started meanwhile (`_overtaken`, 10304). A save that already failed is none of those, so the read replaces the job and the change is gone, though the banner said it was kept.
- **The page's own saves move the index `_ts`** (`saveProjectIndex` 11124; bid-items step 2, api/bid-items.js:341-353), so the next tick reads every job again.
- **PR 3's owed-records read** is on head only (head:tracker.html:42230-42291; head:paving.html:31981-32042; head:kiewit-pinetree.html:29015-29076): a `fct-records` message for a kind the page lists is read through the page's own poll once the tab is shown and the focus has left any box. `_RECORDS_KINDS` has no `'job'` (head:tracker.html:42230).
- **The Daily Tracking handler writes by array index** (`p.dailyRows[i]`, tracker.html:41486). A jobs read under a focused daily box would send the next keystrokes into another entry, which is why the poll waits on `_isEditing()`. `_drPutNow` (5018) drops the row locally on a 409 (5047-5055) and always saves the index.
- **The PATCH answers `{ok:true}`** with no version and no index `_ts` bump (api/data/[key].js:1195).

### 1.4 Archive versus a stale tab

- The archive-name rule refuses a not-archived copy whose `archivedAt` differs from the stored one, in the same statement as the write (api/data/[key].js:802-830; the conditions at 915-922, 977-984 and 995-1002), answering 409 Archived (`jobRefused`, 831-841).
- A page older than build 3 reads an archived job as deleted (`oldJobPage`, api/lib/page-rev.js:165-176; the GET at api/data/[key].js:459-461; `_batch` at 337).
- **The rule does not refuse a copy re-applied onto the archived record.** Such a copy is the fresh record plus the person's change, so it carries `archived: true` and the stored `archivedAt`: "archived, as it stands", which the rule writes (the second disjunct at 917-918, 979-980, 997-998). Reproduced for this revision against ref-m2's handler on a local Postgres (critic probe `rev3/scratch/crit/archive-reapply-probe.js`, run again on `a4s_r3fix_test`, dropped): a pre-archive copy at level 3 is answered 409 Archived; the re-applied copy is answered 200 and the note is written into the archived job, at level 3 and through J1 at level 2; a PATCH `{pinned}` is answered 409 Archived. An invoice saved so no longer counts on Home or Financials (the archive note, tracker.html:17917-17930) while the page showed the job active and the save landed.
- **So under rev 3:** (a) the server answers `Archived` (not `Conflict`) to any save the rule refuses, weighing the rule against the sent copy before the version (2.5, 2.8); (b) for versioned saves the rule loses "archived, as it stands", and "a new archive" needs the stored record not archived, so a whole save over an archived record lands only as its restore (2.5); (c) the page never re-applies onto a record whose archive fields differ from its base copy's, or onto a deleted one (2.10 rule 0). G1 and G5 test all three.

### 1.5 Where head and m2 differ in the files PR 4 touches

| File | Changed since b5a1c2e on | What matters for PR 4 |
|---|---|---|
| tracker.html, paving.html, kiewit-pinetree.html, kiewit-mansio.html | both (m2 about +386 lines on tracker, head about +198) | m2: build 4 (`FCT_PAGE_REV = '4'`, tracker.html:4298; paving.html:3708; kiewit-pinetree.html:3534; kiewit-mansio.html:3535), `costFree` saves, `_bidTakeMarks`, the pin PATCH. head: build 3 (head:tracker.html:4298), the fct-records block, the panel exemption in `_isEditing`, the PR 3 cards. G1's page half is written on the merged pages and must keep both sets. |
| api/data/[key].js, api/bid-items.js, api/lib/page-rev.js | m2 only | the S6-S9 keepers, `isCurrentPage(req, payload, division)` (api/lib/page-rev.js:154-156), the floors 4 / 3 (108, 112). Head has one floor, 3 (head:api/lib/page-rev.js:90), and a bid-items keeper answer with `prices` (head:api/bid-items.js:509) where m2 answers `priced` and `weights` (api/bid-items.js:550). |
| api/daily-rows.js, api/projects.js, api/documents.js | m2 only | build-check callers (daily-rows.js:731, 853, 1135; projects.js:139, 160; documents.js:1771). PR 4 changes none of their code. |
| api/procurement.js | both | a build-check caller (api/procurement.js:1222). Unchanged by PR 4. |
| scripts/test-job-money-keep-sql.js | both (a rebase conflict in a money guard) | head rewrote the Mathis handler guard (head:scripts/test-job-money-keep-sql.js:720-783: the handler list, the `data/[key]` pin to the Scheduler board, "Mathis never sends costFree", and the invoke runs); m2 keeps the old guard (scripts/test-job-money-keep-sql.js:904-939) and adds the S6-S11 level checks. **Merge rule:** head's PR 3 handler and kind lists, plus m2's level checks. G1 and G2 change the guard as G1's T says; none deletes it. |
| api/lib/mathis-actions/invoke.js, execute.js, kinds/common.js, mathis.js | head only | `invoke` sets `req.mathis` (head:api/lib/mathis-actions/invoke.js:117) and sends `x-fct-page-rev: MIN_PAGE_REV` (113); `runCall` passes no knobs (head:api/lib/mathis-actions/kinds/common.js:124-128); `staleAnswer` (head:api/lib/mathis-actions/execute.js:251-266). |
| api/lib/mathis-actions/intent.js, kinds/{documents,fuel,procurement,safety,supplier-contacts}.js, mathis.js, mathis.html | head after 73f77f9 (7d25a13) | 62eb4e0 "Mathis change cards say only what is true for the record shown": an Afterwards line names files, rows or signatures only when the record has some, and the intent gate offers a family's delete only for that family's noun, not for a word inside a record's name. PR 4 adds families to intent.js and builds new cards, so it is written on 7d25a13 and follows both rules (T7, and every Afterwards line in section 3). Re-cite intent.js from that head at build time. |
| api/lib/equipment-rename.js, neon-schema.sql, scripts/build-kiewit-mansio.js | neither | PR 4 changes no schema. |

Files both branches change since b5a1c2e (`git diff --name-only b5a1c2e..HEAD` in each worktree): api/procurement.js, kiewit-mansio.html, kiewit-pinetree.html, paving.html, scripts/test-job-money-keep-sql.js, tracker.html.

---

## 2. The version check (Update 2 for every job save)

### 2.1 Decisions

- **Every writer, every save.** Pages and Mathis alike send `baseVersion` on every save of a versioned key (2.3). The server writes only if the record is still at that version, in the write's own statement. There is no separate check before the write.
- **Old tabs are refused, once, with the reload line.** Both floors go to 5 at every level (D15). Builds 2, 3 and 4 cannot send a version, so their job saves get 409 `Reload`, which they already show as "reload, then make the change again" (not kept). No new answer is sent to an old page but one, chosen for what old code does: a schedule save is answered 401, because every old build shows a refused schedule save only as "Save failed — kept in this tab" (not true) but signs out on a 401 (2.5 step 1, 2.12, D21). A combined invoice's share is left unsent with no reason (2.12).
- **Current pages re-apply.** A `Conflict` is handled on the page by re-reading and re-applying the person's change (2.9, 2.10). The person sees nothing unless four tries in a row meet a newer version.
- **Same field, both changed: the newer change wins** (D16), by elapsed times: the database says how long ago the record was last written, the page measures how long ago the person made the change. The page sets the person's value only where the person's change was certainly made after the stored record's last write (2.10 rule 8); otherwise the stored value stands and the person is told theirs was not saved. A delete is weighed the same way (D5). So a change made at 10:00 and retried at 10:04, or sent at 10:00 and delayed past a confirmed Mathis change at 10:00:30, does not undo the newer change. The rule errs toward telling the person: it never overwrites a newer stored change unannounced.
- **Mathis does not re-apply.** Its write carries the version its confirm-time read took; a moved version is the card's stale state (D17, 2.13).
- **No schema change.** `updated_at` already exists on every row.
- **G1 is two commits** (section 11, S-S8). **G1a** adds the server half for a request that sends `baseVersion` (writes) or `versions=1` (the new fields of reads and answers) and leaves every other request exactly as at ref-m2. **G1b** switches the requirement on (a save without a base only creates; `baseUpdatedAt` on a versioned key answers 400; the gate covers schedules and bonus settings) with the page half and the build raise. The "with a base" and "without a base" cases of 2.5-2.7 follow that split: in G1a a save without a base takes ref-m2's path.
- **Browser check before merging:** yes, for G1b (2.9-2.12), on all three pages and the generated Mansio page, and for G6's schedule listener. The list is in G1's T.

### 2.2 The token

- **What:** `app_data.updated_at` (TIMESTAMPTZ, microseconds), handed out as fixed-format UTC text:
  `to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.
  It is compared as `updated_at = $base::timestamptz`.
- **Why not the millisecond ISO text the GET sends today** (`new Date(...).toISOString()`, api/data/[key].js:508-513): it never equals the microsecond column, so a conditional write on it would never match.
- **Why not `updated_at::text`:** its form follows the session's TimeZone and DateStyle. The keepers' CAS uses it only within one request (api/data/[key].js:868, 913), which is fine there, but not for a value a page holds for minutes.
- **Why not a number kept inside the record** (rev 2's `_rev`):
  - the rename pass rewrites job records with `updated_at = NOW()` and never moves such a number (api/lib/equipment-rename.js:1560, 1600, 1678);
  - the restore SQL puts an old record back whole, number and all (api/lib/data-backup.js:316-334);
  - bid-items' `normalize()` drops unknown keys from a line (api/bid-items.js:81-98);
  - redaction below level 3 would have to carry it (api/lib/money-redact.js:244-274).
  `updated_at` is moved by every writer and lives beside the value, so no copy, keeper or redaction can hold or change it.
- **The stamp PR 4's writers set:** `updated_at = GREATEST(clock_timestamp(), app_data.updated_at + interval '1 microsecond')` on an UPDATE, `clock_timestamp()` on an INSERT. Two writes of one row can then never share a version, even with a clock that was ahead (the PO list writes use `clock_timestamp()` for the same reason, api/purchase-orders.js:1147). Writers PR 4 does not change keep `NOW()` (2.3, and the risks).
- **The age** (for rule 8, 2.10; section 11, S-S2): `EXTRACT(EPOCH FROM clock_timestamp() - updated_at) * 1000`, whole milliseconds: how long before the read the record was last written. Both terms are the database's clock, so no other clock enters it. A row stamped ahead (above) gives a negative age.
- **Probes run for this rev** (database `a4s_rev3_test`, made with `plans2/integ/mkdb.sh` against ref-m2, dropped afterwards):
  - the token `2026-12-19T17:04:44.113377Z` compared equal to the stored stamp under `TimeZone = 'America/New_York'` and `DateStyle = 'SQL, MDY'`; under the same settings `updated_at::text` printed `12/19/2026 12:04:44.113377 EST`;
  - an UPDATE conditional on the token wrote once; a second UPDATE with the same old token wrote nothing;
  - the GREATEST stamp rose one microsecond past a stamp an hour in the future;
  - `INSERT ... ON CONFLICT (key) DO NOTHING` created a new key, left an existing one as it was, and did not bring back a row holding JSON `null`;
  - a millisecond-truncated stamp never equalled the stored one.

### 2.3 Which keys carry a version

| Key (company prefix aside) | Writers | Versioned? |
|---|---|---|
| Job record `fct_(paving_|kiewit_|mansio_)?project_<id>` (`PROJECT_BLOB_RE`, api/data/[key].js:111) | data PUT (J1-J5, api/data/[key].js:882-1011); data PATCH (1159-1172); bid-items step 1 (api/bid-items.js:243-323); the rename pass (api/lib/equipment-rename.js:1560, 1600, 1678); the restore SQL a person runs (api/lib/data-backup.js:327-333) | **Yes.** PUT, PATCH and bid-items take `baseVersion` and stamp as 2.2. The rename pass and the restore move `updated_at`, so every copy read before them meets one Conflict and re-applies onto the renamed or restored record. |
| Bid lines | inside the job record (bid-items step 1, the whole PUT) | **Yes**, through the job record's version (2.7). |
| Construction schedule `fct_(kiewit_|mansio_)?conschedule_<id>`, not `_templates` (api/data/[key].js:229) | the data PUT's generic upsert (1005-1011) | **Yes.** |
| Bonus settings `fct_(paving_|kiewit_|mansio_)?fin_settings` (LEVEL3_ONLY, 129-133) | the data PUT's generic upsert | **Yes.** |
| Job index (`JOB_INDEX_KEYS`, api/data/[key].js:150) | `saveProjectIndex` (tracker.html:11124) after every job save and every daily write (`_drPutNow`, 5018); bid-items step 2; G2's `bumpJobIndex`; G5's create statement | **No.** Shown safe: an old page's index save moves `_ts` alone (api/data/[key].js:543-554); a current page's is filed by each record's archive mark (783); Mathis's index writes are single statements that add one id, refile one id or raise `_ts`, and never write a list from a copy. A version here would add a 409 to every daily entry. |
| Daily rows (/api/daily-rows) | the daily-row handlers, which only read job records (api/daily-rows.js:255, 522, 928, 1025, 1220, 1238) | **No.** Not a job record. Untouched. |
| `fct_conschedule_templates` | a company list (api/lib/wipe-guard.js:163-164) | **No.** Out of scope. |
| `fct_cost_rows` | Cost Tracking | **No.** PR 4 lets Mathis write none of it (D6). |

So every key PR 4 lets Mathis write is versioned (job records, bid lines, schedules, bonus settings), except the job index, whose Mathis writes are shown safe above.

### 2.4 How each read carries the version

**Opt-in** (section 11, S-S8): every field below is added only for a request with `versions=1` in its query: build 5 pages send it on the block's reads and saves, Mathis's kinds on their writes (2.13), and the tests. Any other request is answered exactly as at ref-m2. The existing suites pin those answers: twelve compare a save answer to an exact body and one a `_batch` answer to `{values}` alone (G1's list), and none sends `versions=1`.

- **Single GET** (api/data/[key].js:446-514): selects the version text and the age (2.2) with the value. The answer adds `version` and `age` (null where no row exists). `updated_at` (milliseconds) stays for the other callers. An archived job hidden from a page older than build 3 (459-461) answers `version: null`; such a page cannot save a job anyway.
- **`_batch`** (313-364): selects `key, value`, the version text and the age. The answer adds `versions: {key: version}` and `ages: {key: ms}` for the versioned keys it returns. A value nulled for an old page (337) gets `null`.
- **Renamed machines:** the single GET of a job key, and `_batch` where it returns job keys, also carry `renames`: the division's `{normalized old name: new name}` map from `loadAliasMaps` (api/lib/equipment-rename.js:655-669; one query). Names only, no rate. The page's re-apply uses it (2.10 rule 5).
- **Save answers:** PUT, PATCH and bid-items add `version`, the row's version as written.
- **Redaction:** `jobForCaller` (api/data/[key].js:190) and `listsForCaller` change the value only. The version sits beside it, so a level 1 or level 2 copy carries the stored record's version and no money.
- **Keepers:** J1 (below level 3, or `costFree`) writes its merged record on the base and answers the new version. The page's copy differs from what is stored only in what the page may not see. The page's next re-apply compares its copy with its own base copy, and both were redacted alike, so no money shows up as a change.
- **The invariant this rests on:** every key `jobForCaller` strips for a tier is kept by J1 for that tier, or the save is refused. At ref-m2 it holds: `redactJob` strips the price keys, the read markers, `pctBasis`, each year's `bid` and the daily rows' money (api/lib/money-redact.js:244-274), and J1 keeps the prices and `pctBasis` (`keepBid`, api/lib/job-money-keep.js:300-420), the year bids (`keepYears`, 265), the carried rows (`keepCarriedRows`) and drops the markers (`withoutReadMarkers`, 180); `_projBlob` sends no daily rows (tracker.html:10671-10678). A current page re-sends a redacted copy of fresh after every re-apply, so a later redaction without its keeper (for example sales not sent contract, invoices or retention, in progress) would wipe those fields. G1 adds a round-trip test that pins it (G1 T36).
- **Rename pass and restore:** both move `updated_at`. A page holding a copy from before meets Conflict once, re-reads the renamed or restored record, and re-applies only its own change.

### 2.5 PUT of a versioned key (api/data/[key].js:516-1060)

**Order of checks after this change:**
1. The page-build gate (526) covers every versioned key, not only `PROJECT_BLOB_RE` (G1b). A schedule or bonus key names no division of its own where it has no prefix (`divisionForKey`, api/lib/auth.js:117-123), so the gate weighs it as Turf, as the job gate does. With both floors at 5 the division changes nothing. Below level 3 a bonus key never reaches the gate: LEVEL3_ONLY answers 403 first (437-441), as at m2.
   - **A schedule key from an old page is answered 401, not 409** (G1b; D21; section 11, S-S5): `refuseOldSchedule` (api/lib/page-rev.js, beside `refuseOldBidLine`, 224-228, which already picks the status old pages handle best) logs the refusal (`logRefusal`, 192-199: the account, the page build and the browser), sets the cookie `fct_signout_note=old-page` (`Max-Age=900; Path=/; SameSite=Lax; Secure`) and answers 401 with the `Reload` body. Every old build's `_csSaveNow` answers a 401 with `logout()` (tracker.html:48159; kiewit-pinetree.html:34715; head:tracker.html:48012; head:kiewit-pinetree.html:34563; build 2 `rev3/scratch/b2/tracker.html:47650` and `kiewit-pinetree.html:34292`; 6e15508 `rev3/scratch/b2early/tracker.html:46946` and `kiewit-pinetree.html:33140`), so the old tab goes to the sign-in page at its first refused schedule save, and index.html shows the note once (2.9, 2.12). Any other status shows "⚠ Save failed — kept in this tab" (tracker.html:48138, 48159-48161) on that and every later schedule edit, while nothing is saved. No current caller can meet this 401: the pages send their build on every request (the fetch wrapper after `FCT_PAGE_REV`, tracker.html:4298), Mathis sends `MIN_PAGE_REV` (head:api/lib/mathis-actions/invoke.js:113), and only the Turf and Kiewit/Mansio pages write schedule keys (a grep of ref-m2's pages and api/). Job and bonus keys stay 409 `Reload`; the PATCH gate stays 409 for every key (no page PATCHes a schedule).
   - Rev 3's side row of refused schedule edits (`<schedule key>~refused`, `api/lib/refused-schedule.js`) and its restore panel are not built (section 11: S-F2, N-J5, S-S5).
2. The level-3 delete rule (534), the old index (543-554) and the old list (560-569): unchanged.
3. `renameForSave` (579): unchanged.
4. **The base:** a `baseVersion` that is not the fixed format answers 400. With a `baseVersion`, the old separate check (630-648) does not run and `_baseMatched` stays false. In G1a a save without one runs as at ref-m2, `baseUpdatedAt` included; from G1b, `baseUpdatedAt` on a versioned key answers 400 ("Send baseVersion for this key") and a save without a base is create-only (step 5).
   - **For a schedule key, the version comes before the wipe check.** At m2 the wipe check (763-768) weighs the sent copy against the stored value before any write. Run as it is, it would weigh a current tab's copy against a newer stored schedule, not against the base the tab edited: a colleague's template, or rows a colleague added, would get the tab's save refused 409 `Reload` ("Reload the page, then make the change again", `checkWipe`, api/lib/wipe-guard.js:283-305) instead of `Conflict`, and W18 would show that as a refusal and never re-read, so every later schedule save from that tab would be refused until a reload. (Probe `rev3/scratch/crit2/wipe-vs-version.js` against ref-m2's `checkWipe`: a template of 8 rows applied, then a tab's edit of one old row: T 8, K 0, A 3, refused; 7 rows added to a 6-row schedule, then a tab adds one: T 13, K 6, A 1, refused; a create-only first row after a template: T 8, K 0, A 1, refused.) So for a schedule key:
     - `_loadPrev` (589-600) reads the value and the version together (`SELECT value, <VERSION_SQL> AS version`); a failed read answers `refuseUnchecked` (503) as today;
     - with a base: no row, or a version that is not the base, answers `Conflict` at once; without a base (G1b): an existing row answers `Conflict` at once;
     - only then, the version matching (or no row and no base), the wipe check runs (unless `?force=1`) against that same value. The write (J5, below) is conditional on `updated_at = $base`, so the value checked is the value it replaces; a write landing in between makes it miss, and it answers `Conflict`.
     A wipe refusal then means only that the person's own edit, on the stored schedule as it stands, would drop most of its rows (G1 T9's guard). Job records and bonus keys have no wipe spec (`SPECS`, api/lib/wipe-guard.js:159-187; `wipeSpecFor`, 194-198); their order is unchanged.
5. **The write, by branch** (the "without a base" cases are G1b's; in G1a a save without a base takes ref-m2's path, statements and answer included):
   - **The archive conditions** (the CASE at 915-922, 977-984 and 995-1002, word for word in J1, J3 and J4) change for versioned saves in two ways. "Archived, as it stands" (the stored record archived under the sent `archivedAt`) is dropped, and "a new archive" needs the stored record not archived. So over an archived record a whole save lands only as its restore (sent not archived, the stored `archivedAt`): `_restoreJob` (tracker.html:17979-17980) and Mathis's restore (G5). No current page sends anything else there: `saveProject` saves only jobs in `projectsList` (`getProj`, 10898-10899, 11142), and `_archiveJob` writes nothing when the record is already archived (17951). The dropped branch served pages older than build 3, which the gate now refuses.
   - **J1, the keepers** (882-936). One read (value and version). Then:
     - with a base: no row, or a stored `null`, answers `Deleted`; a record the archive conditions refuse for the sent copy answers `Archived` (whatever its version); another version answers `Conflict` and writes nothing;
     - without a base over an existing row: `Conflict` (or `Deleted` over a `null`);
     - without a base and no row: `keepBid(stored, null)` as today, then `INSERT ... ON CONFLICT (key) DO NOTHING`;
     - otherwise `keepBid`, `keepCarriedRows` and `withoutReadMarkers` as today, and **one** `UPDATE ... WHERE key = $k AND updated_at = $base AND value <> 'null' AND <archive conditions>`, stamped, returning the version.
     - A miss is answered by `missAnswer` (2.8): `null` answers `Deleted`; then the archive conditions weighed against the sent copy, `Archived` where they refuse it; then a moved version, `Conflict`; an unchanged version, 409 `Refused` (never retried: J1 at ref-m2 already treats an unchanged stamp after a miss as a refusal, 934). There is no loop, so `refuseMoney(res, 'busy')` (936) can no longer happen on a job record.
   - **Cost rows** (937-968): unchanged (not versioned).
   - **J3, a bid saved whole** (969-987), and **J4, a job saved** (988-1004):
     - with a base, an `UPDATE` (no longer an upsert) with the archive conditions and `updated_at = $base`. J3 keeps its `prev` CTE in the same statement, so `bid_before` is still the bid this save replaced, and the purchase-order code carry (1025-1037) still sees it;
     - without a base, `INSERT ... ON CONFLICT (key) DO NOTHING` (create-only);
     - a miss is answered by `missAnswer`, as J1's is (Deleted, then Archived, then Conflict, then Refused).
   - **A job's `null` (its delete):** without a base, unconditional as today (D18), stamped from G1b. With a base (`_deleteArchivedJob`), `UPDATE ... SET value = 'null' ... WHERE updated_at = $base`. A miss is answered by `missAnswer`.
   - **J5, the generic upsert** (1005-1011), for schedules and bonus settings: with a base, a conditional `UPDATE`; without, a create-only `INSERT`. A miss answers `Conflict` where the version moved and `Refused` where it did not (`missAnswer`; these keys are never `null` or archived). A schedule save has already met step 4's early check. Other keys are unchanged.
6. `syncForKey` (1016) and the purchase-order code carry (1025-1037) run after a landed write only, as today.
7. **Answer:** `{ok:true, version}`, or `{ok:true, weights, version}` (1056-1059), the version only with `versions=1` (2.4).

**The Conflict answer:** 409 `{error:'Conflict', detail:'This job was changed by someone else since this page read it, so this save was not written.'}`. It carries no value and no stamp, so it shows no money at any level. Old pages never see it (they are refused first by the gate).

**The Refused answer** (N-J7): 409 `{error:'Refused', detail:'This change could not be saved. Reload the page, then make the change again.'}`, for a miss whose read shows the version unchanged. No value, no stamp. A page shows it once as not saved and never re-sends it; Mathis shows it as refused.

### 2.6 PATCH of a versioned key (api/data/[key].js:1063-1196)

- The build gate (1090) covers every versioned key (G1b). No page PATCHes a schedule or bonus key; the gate is there so that none can.
- `baseVersion` is required for a versioned key from G1b (400 without; `baseUpdatedAt` 400). In G1a a PATCH without one runs as at ref-m2.
- The UPDATE (1159-1172) gains `AND updated_at = $base` and the stamp, and returns the version.
- A miss (1173-1191) reads again (value and version): no row or a `null` answers 404 as today; an archive the request did not name answers 409 Archived as today; a moved version answers `Conflict`; an unchanged version answers 409 `Refused` (`missAnswer`, 2.8). Today every other miss is 404 (1190), for example a stored value that is not an object (the `jsonb_typeof` test, 1163), and a `Conflict` there would send a page round its re-read for nothing (N-J7).
- The answer adds `version` (1195) with `versions=1`.
- S6's three refusals below level 3 (`bidItems`, `dailyRows`, `contract-years`, 403) are unchanged. G3 adds the Mathis `keepYears` allowance for `contract-years`.
- Callers today: `togglePin` below level 3 on all three pages (tracker.html:17602; paving.html:12485; kiewit-pinetree.html:9968) and `_invComboPatch` (tracker.html:23008). `apiPatch` (5606) has no other job caller.

### 2.7 `/api/bid-items` (api/bid-items.js)

- The build gate (137) and `mayEditBid` (142) are unchanged and run first.
- **`baseVersion` is required** from G1b (400 without it). In G1a a line save without one runs as at ref-m2.
- Step 0 (195-218) reads the stored line to weigh the price; it compares the version first and answers `Conflict` without writing when it moved.
- Step 1 (243-323) gains `AND updated_at = $base` beside its object and not-archived conditions, the stamp in place of `NOW()` (307), and returns the version. Its replace-or-append stays: the base proves the page's copy of the bid is the stored one, so an append is the page's own new line, never a deleted one brought back.
- A miss (324-339) reads again (value and version): `null` answers `Deleted`; archived answers `Archived`; no record answers 404 (the page then saves the job whole, create-only); a moved version answers `Conflict`; an unchanged version answers 409 `Refused` (`missAnswer`, 2.8). Today every other miss is 404 (338), for example a stored value that is not an object (step 1's `jsonb_typeof` test, 313).
- Step 2 (341-353, the index `_ts`) is unchanged.
- The answer adds `version` (548-552) with `versions=1`.
- **Can a per-line save overwrite newer work?**
  - Today, yes. Step 1 replaces the stored line with the page's copy, or appends it where it is missing, whatever happened since the page read the job. A colleague's change to another field of that line is overwritten, and a line a colleague or Mathis deleted comes back.
  - After G1, no. A line save lands only on the version its page read. Anything saved to the job since (a colleague's change to the line, its delete, a Mathis write) moves the version. The page then re-applies only the fields it changed onto the fresh line, or drops its change if the line was deleted, and tells the person (2.10).

### 2.8 `api/lib/job-version.js` (new)

- `VERSIONED_KEY_RES`: the three patterns of 2.3. `isVersionedKey(key)`.
- `readBase(body, key)`: `{base}`, `{base: null}` (none sent), or `{error}` for a bad format or `baseUpdatedAt` on a versioned key.
- `VERSION_SQL`, `STAMP_SQL` and `AGE_SQL`: the three expressions of 2.2, as text. The driver's tagged template takes values, not SQL text, so each statement writes them out in full. A static test (G1b) checks that every statement in api/data/[key].js and api/bid-items.js that writes a versioned key contains the first two.
- `missAnswer(sql, scopedKey, res, {base, archive})`: reads the row again (value and version) and answers, in this order: no row or a stored `null`, `Deleted`; the archive conditions (2.5) weighed in JavaScript against the sent copy (`archive` = the sent `archived`, `archivedAt`, `restoredAt`) refuse it, `Archived` (the wording of `jobRefused`, api/data/[key].js:831-841: archived, or restored since); a version other than `base`, `Conflict`; the version still `base`, 409 `Refused` (2.5). The archive comes before the version, so a stale active copy of a job archived since gets `Archived` at once, as today, not a `Conflict` that sends the page to re-read. The last step is N-J7's: a write can miss for a reason the read does not show (a JavaScript restatement of a SQL condition that differs, such as the archive CASE or the `jsonb_typeof` tests of the PATCH and bid-items; jsonb keeps `1.0` as `'1.0'` through `->>` where `JSON.parse` gives `'1'`), and answering that `Conflict` would send a current page round re-read, re-apply and re-send, then park, then retry every minute, while its message blamed colleagues. J1 at ref-m2 already treats an unchanged stamp after a miss as a refusal (api/data/[key].js:934). For a schedule or bonus key: a moved version `Conflict`, else `Refused`.
- `readVersioned(sql, scopedKey)`: `{exists, value, version}`, for Mathis kinds' preflight (G2 on).

### 2.9 Page half: one request per job, and a base copy (all three pages; Mansio regenerated)

**Where the code lives:**
- **One block in each page**, word for word the same on T, P and K apart from the key prefix, inside the page's own script: the pure functions of 2.10 (`canon`, `diff`, `apply`, the shape tables, the ported `normName`/`translateName`), the queue, the base, the `since` stamps, the lost-answer check, park and the retry timer, and the message list. A test checks the identity, as test-home-metrics.js does for its blocks (scripts/test-home-metrics.js:6724). The Node tests lift the pure functions out of tracker.html with `scripts/lib/fn-source.js` (`requireFn`, as scripts/test-bid-code-match.js:30 does) and check that P's and K's copies are the same text.
- **No separate file.** A shared `job-sync.js` would be served with `private, max-age=300, stale-while-revalidate=600` (vercel.json, the `/:path*.js` rule), so a later change to it without a build raise could pair a new page with the old file for up to 15 minutes, and a failed load would break every job save with no banner. Inside the page, the code always matches the page.
- Where the block needs page-specific work it calls a hook each page defines: `_jobFileAs(id, rec)` (file a job where its record says: Turf moves it between `projectsList` and `archivedProjects` with `_jobTakeRecord`, tracker.html:17911-17914; P and K, which keep no archive, only drop a deleted one).

**The read and save helpers:**
- `apiGetChecked` (tracker.html:5475; P 4860; K 4685) gains an option `{versions: true}`, which sends `versions=1` (2.4) and returns `version`, `age` and `renames` beside `value`; today it drops everything but `value` (5489). Its other callers do not pass it and see what they see today.
- `apiBatchGetChecked` (5579; P 4964; K 4789) gains the same option, returning `versions`, `ages` and `renames` beside `values`.
- Each of these reads notes when its answer arrived, `{wall: Date.now(), mono: performance.now()}`, for rule 8 (2.10).
- A new `apiPutAnswer(key, value, opts)` sends `versions=1`, and `baseVersion` when given, and hands the queue `{ok, status, error, detail, version, body}`, or `{lost: true}` for a network failure. `apiPut` (5659) stays the true/false wrapper the other keys use, with its banners as today.

**The base:** `_jobBase[id] = {v, copy, seq}`, where `copy` is a deep copy of `_projBlob(record)` (tracker.html:10671-10678; P 10145; K 7628) and `seq` is a page-wide counter, raised each time any job's base is set.
- **After a jobs read** adopts a job (10370, and the archived list just after): `v` from `versions`; `copy` from the job as the page holds it after the load's own normalisation.
- **After a recovery pass in `loadProjects` puts a job on the list** (10432-10437, 10453-10460, 10485-10492): the same, from the `versions` of that pass's own `_batch` read (`apiBatchGet` / `apiBatchGetChecked` hand `versions` back beside `values`).
- **A job this page creates** (W6 `addProject`; W8-W10, the recovery creates from the old single list or localStorage): `{v: null, copy: <the copy sent with the create>}`, set when the create is sent. So a later save of the job, and a re-apply after a create that met `Conflict`, re-apply only the edits made since the create.
- **After a save lands:** `v` from the answer; `copy` is the old base copy with exactly what that request wrote: the copy sent (whole PUT), the old copy with that one line replaced or appended (line PUT), or the old copy with the fields sent (PATCH).
- **After a re-apply:** `v` and `copy` of the fresh read.
- **After `_jobRecordChange`** (archive, restore, 17861-17907): `v` from the answer and `copy` = `_projBlob(next)`, as `_jobTakeRecord` (17911-17914) makes the job that record.
- **The adoption rule for answers:** an answer's version is adopted only if that request was sent on the page's current base. Otherwise the base stays, and the page's next save meets one Conflict and re-applies. Without this rule, a version taken from a newer read than the page's copy would let the page save its old copy of fields it never re-read.
- **The adoption rule for reads:** a jobs read records the counter when it is sent. A job whose base was set after that (a save of it landed while the read was out) keeps its copy and base: the read may have been answered before that save committed, and taken, it would put the job back to its older copy on the screen. `_overtaken` (10302-10303) does not cover this: it looks at what is out when the read lands, not at what landed while it was out. The rule is by order, not by comparing version texts: writers PR 4 leaves on `NOW()` (2.2) stamp the start of their transaction, which can be earlier than a write committed before them, so version texts are not always in time order.

**The queue:** `_jobQ[id]` holds the request out (if any) with the copy it sent, whether a whole save is wanted, the line ids waiting, a pin PATCH waiting, the try count, the `since` stamps (below), `lost` (the copy a request whose answer was lost sent), and the marks parked, refused or signed out.
- `saveProject`'s timer (10906-10910) and `patchBidItem`'s (11032-11036) end in `_jobSend(id, ...)` instead of sending.
- If nothing is out for the job, the request goes at once, with `baseVersion` = `_jobBase[id].v` (none if the page holds no version: create-only).
- **The one exception is the combined invoice PATCH** (W17). Its fields are planned from the dialog's own `_batch` read (`_invComboRead`, tracker.html:23089-23100; `_invComboPatch` sends them, 23008-23024), so it carries that read's version (W17's `versions`, taken again by each of the dialog's re-reads), never `_jobBase[id].v`. It waits in the job's queue for order only. Its answer goes back to the dialog: on `Conflict` it is `'failed'`, and the dialog re-reads and plans again (`redo`, 23288-23301, from `write`, 23309-23321); the queue never re-applies or re-sends it, which would put the dialog's whole `invoices` list over a newer invoice change. On ok the queue adopts its version only by the adoption rule (the dialog's read version was the page's base).
- If one is out, it waits. When the out one settles, the next goes with the new version: a whole save first, then each waiting line, one at a time. Line saves are not folded into the whole save: a section rename relies on the line saves after it (`_putProjectThenRenamedLines`, 10954-10967), and small line saves are what fit the keepalive allowance on unload.
- **A request's whole cycle is one save out.** From its send, through any Conflict read, re-apply and re-send, any lost-answer read, to its last answer, it is ONE entry in `_bidSavesOut[id]` (`_bidSaveOut`, 10938-10946) and counts in `_projSavesPending()` (10950-10953). So `_jobSavesSettled` (17821-17837), which an archive waits on, Procurement's bid read (`_procFlushProjectSaves`, 28332-28366) and the combined invoice write's flush (23243-23252) all wait for the cycle to end, and no archive runs between a Conflict and its re-send. Parking ends the cycle.
- `_projSavesPending()` does not count parked, refused or signed-out jobs, so a job that cannot save never holds up the poll or `loadProjects`.
- **`since`, a stamp per changed path** (N-J12): `{wall: Date.now(), mono: performance.now()}` for each path of diff(base, page): a record field, a keyed entry's field, a keyed entry as a whole (added or removed), a map key.
  - Each `saveProject` or `patchBidItem` call notes `t0`, the stamp of the first such call since the queue last stamped. When the timer ends in `_jobSend`, and before any re-apply, the queue computes diff(base, page), gives each path that has no stamp `t0`, and drops the stamps of paths no longer in it (landed or undone).
  - A path a landed request carried that still differs from the new base (changed again while the request was out) takes `t0next`, the stamp of the first change call made after that request was sent.
  - So each stamp is no later than the change it stands for, and rule 8 (2.10) errs toward keeping the stored value and telling the person. It replaces rev 3's one `since` per job, which judged a value typed at 10:59 by a change parked at 09:00.
- P and K's `_projSaveOut` (paving.html:10379-10383) is replaced by the same queue.

**On each answer:**
- **ok:** adopt the version (rule above); clear the job's failed, parked and `lost` marks and its parked line (Messages, below); send the next waiting request.
- **`Conflict`:** a single GET of the job with `versions=1` (it also brings `age` and `renames`).
  - If the read's version is the one the request was sent on, the server's `Conflict` does not fit this record: the job is treated as refused (below) and nothing is re-sent. The server answers that case `Refused` itself (2.8); this is the page's own check, so a `Conflict` can never send it round its re-read (N-J7).
  - If the job is now deleted, or archived, restored or archived again since the base (2.10 rule 0), the answer is handled as `Deleted` or `Archived` below and nothing is re-applied.
  - Otherwise re-apply (2.10) and re-send. The re-send is a line PUT when the person's change since the base is in that one line only, else the whole record (or the PATCH, for a pin). A fourth Conflict on one change parks the job.
- **`Deleted`:** the job is taken off the page as `_invComboDrop` does (tracker.html:23106-23128), through `_jobFileAs`; its queue and base are cleared.
- **`Archived`** (Turf; or a restore since): the job is read and filed where its record now is (`_jobFileAs`: into `archivedProjects`, or back on the list if restored), its page copy and base set to the read; its queue is cleared. Nothing is re-sent.
- **401 (signed out):** the token expired (it lasts 30 days, api/auth/login.js:159) or the account is gone or unreadable (api/lib/auth.js:214-234). The token is read once at load (`fctToken`, tracker.html:4284; paving.html:3694; kiewit-pinetree.html:3520), so this tab cannot save again:
  - the job is marked signed out: nothing more is sent for it from this tab, its change stays on the screen, and a jobs read taken meanwhile re-applies onto it rather than replacing it;
  - its line in the message list says: "Your session has expired, so your change to <job> was not saved. Sign in again, then make the change again." Today `apiPut` shows "Your edits are kept locally" here (`_showSaveError(true)`, tracker.html:5501-5509, called at 5728) while the next jobs read replaces the change; the block never uses those words, because there is no journal (below);
  - the page's reads still call `logout()` on a 401 (5480, 5585), as today. `logout()` writes the sign-in note (below) naming what was not saved, and the leave prompt stays quiet while it leaves.
- **`Reload`, a 403, a 409 `Refused`, a money refusal** (`price`, `priced-line`, `insert-priced`, `insert-read-copy`, `add-priced`), **or any other 4xx but 401:** the job is marked refused. Its queue is cleared, no retry, poll or read re-sends it, and the next jobs read replaces it instead of re-applying (the mark is then cleared). A later edit by the person is sent as a new change, and is refused again, with its message, while the cause stands.
- Each of these (`Deleted`, `Archived`, the refusals) is shown once per answer, as not saved, as a line in the message list (today `apiPut` shows them as kept, 5704-5718, and `_doBidItemPut` too, 11098-11104). A refused change is never left looking kept, and no read or poll can send it again: without the refused mark, every later read (each one any colleague's save triggers, through the index `_ts`) would re-apply the refused change and re-send it, and show the same message again.
- **A network failure or a 5xx:** the request may have landed. The page keeps the copy it sent as `lost` (only here: a 401, a `Conflict` or a refusal is known not to have landed) and reads the job (single GET, `versions=1`) before anything else. If the read's version is still the base's, nothing landed: re-apply and send as after a `Conflict`. Otherwise the read is weighed **part by part** against diff(base, lost) (N-J11):
  - a part the read shows at the sent value (a field at the sent value, an added entry present, a removed entry gone) is taken as landed: the effective base holds the sent value there. A colleague's identical change to that part gives the same result either way, so it can no longer make a request that did not land count as landed and drop its other parts;
  - any other part keeps the base's value in the effective base, so the person's change there is re-applied by the ordinary rules (rule 8 where the read shows the field changed);
  - **an entry the lost request added that the read does not have** is the one case a read cannot settle: not landed, or landed and then deleted by someone. Where the read's age shows no write since the person added it (rule 8's test on that entry's stamp), it did not land, and it is added. Otherwise it is not added again, and its line says: "Your new <entry> on <job> may have been saved and then deleted by someone else, so it was not added again: <its fields>." The person adds it again if it is still wanted;
  - then the ordinary re-apply runs, diff(effective base, page) onto the read, and is sent. So an edit the person made after the lost request was sent counts from the sent copy, nothing lands twice, and an entry a colleague deleted does not come back.
  - If the read fails, the job is parked with `lost` kept, and each retry's read makes the same check first.
  Compare `_jobRecordChange` ("Sent, its answer lost: it may have landed. The next read says", tracker.html:17889-17893) and `_invComboWrite`'s `lost` (23263-23336), which settle a lost answer by a read too.
- **404 on a line PUT** (no record yet): the job is saved whole, create-only, as today (11095).

**Parked:**
- The change stays on the page. `_jobSaveFailed[id]` is set (Turf has it, 10930; P and K gain it).
- A line in the message list names the job: "Your change to <job> is not saved yet: someone else kept saving the job, or the connection failed. It is kept on this page and tried again every minute. Keep this page open until this message goes (on a phone, keep it on the screen)." It goes when the job lands.
- **A retry timer of the block's own** re-sends every parked job through the queue (its whole record, or its pin PATCH), with the try count reset: every 60 s whether the tab is shown or hidden, and at once when the tab is shown again or the browser comes back online. It stands down only while the session is over (`_fctSessionOver`, tracker.html:5449-5451), as the daily-row log's own timer runs whatever the tab's visibility (`_walStartPeriodicSync`, 4691-4700). It is not part of the jobs poll: `_pollAll` returns at once in a hidden tab (`_fctPollsSuspended`, 5461-5463; 42425), so a poll-driven retry would never run on a minimised tab while its message said "tried again every minute" (N-J9). The same timer re-sends a parked schedule (W18) and parked bonus figures (W13).
- A field both changed is decided by rule 8 (2.10) here as in every re-apply: a retried change is weighed by when it was made, so a newer stored change stands.

**No journal** (D19; section 11, S-S1). Rev 3's second revision kept unsaved changes in localStorage, handed between tabs with Web Locks and replayed at the next load. It is not built:
- its key sat under the job-list prefix that `_fctSetMakingRoom` clears whenever storage is full (tracker.html:4357-4366; called by the daily-row log at 4606, trucking at 11924, 11928, 11972, inventory at 17372 and 31914), so it vanished without a word in a full browser (N-J1, S-F1);
- a tab already open never took a closed tab's entries written after it loaded (N-J2, S-F5), a replay could overwrite a live page's own edit (N-J3), and one shared blob written by several tabs could lose an entry (N-J8);
- an automatic re-send of a change up to days old is the family of save the 2026-12-04 stale-tab audit found most dangerous (family C).
In its place: the change stays on the page and is retried while the page is open (Parked); the browser asks before a page with a change not yet saved is closed (below); and every change that is not saved says so, on the page and, after a sign-out, on the sign-in page. Not covered, as today: a phone that discards a background tab whose last save failed after the person switched away (section 8).

**`loadProjects`** (10283-10400; P 9792; K 7275):
- `_overtaken` (10302-10303) stays as it is: a read is dropped while a save is waiting or out, or when the save count moved during the read.
- When a read is taken:
  - a job marked refused is replaced, and the mark cleared;
  - a job whose base was set after the read was sent keeps its copy and base (the adoption rule for reads);
  - a job whose copy differs from its base copy (canonically, 2.10) is re-applied onto the read instead of replaced, with rule 0 first (a job archived, restored or deleted since is filed as the read says, the change shown as not saved), and its re-send goes through the queue (none for a job marked signed out). Such a job is parked or signed out (a waiting or out save would have dropped the read); a field both changed is decided by rule 8, with the read's `ages`;
  - every other job is replaced as today.
- So a read never replaces a change this page has not saved and could still save. This closes the "kept, then gone at the next read" gap on all three pages (the stale-tab audit's Update 1 gap, 1.3).

**Flush on hide and unload** (`_flushPendingProjectSaves`, 10975-11015; P 10407; K 7890):
- It moves debounced work into the queue at once, with keepalive where it fits (`_keepaliveTake`, 5643).
- For a job with nothing out, one request goes: the single waiting line if that is all the job has waiting, else the whole record.
- For a job with a request out, nothing more can go safely as the page closes (the next request needs the out one's answer); the leave prompt covers it.
- **`beforeunload` asks the browser to confirm leaving (`event.preventDefault()`) whenever the flush has any job, schedule or bonus save to send, or one is out, or a job, schedule or bonus figure is parked.** A request sent as the page closes has nobody to read its answer: a `Conflict` on it would lose the person's last edit with no message. A person who stays lets the cycle finish; one who leaves anyway loses that change, as the browser's prompt warned (D19). A hidden tab that stays open carries on as normal, the retry timer included. A job, schedule or figure marked refused or signed out does not count: staying cannot save it, and its line already says it was not saved.
  - **Not while signing out:** the handler returns at once while `_loggingOut` is set (tracker.html:4433; paving.html:3830; kiewit-pinetree.html:3656). `logout()` sets it before it leaves with `location.replace` (4434-4446), which fires `beforeunload`. A deliberate sign-out has already asked in the page (Sign Out, below); one caused by a 401 does not ask, and the sign-in note names what was not saved. This is the prompt's only exemption (section 11, S-S12).
- **Sign Out** (its button calls `logout()`: tracker.html:6345; paving.html:5670; kiewit-pinetree.html:5549): with a job, schedule or bonus change not saved yet, the button first asks in the page: "<job> has a change that is not saved yet. Sign out anyway and lose it?" Cancel stays signed in, and the change goes on being retried. Only then does `logout()` set `_loggingOut`, so a deliberate sign-out never drops a change unasked.
- **`logout()` never strands the page** (N-J15): the other leave prompts (daily rows, tracker.html:4702-4709; purchase orders, 11459; CRM, 12482; combined invoices, 22979) do not look at `_loggingOut`, and a Stay on any of them left the latch set for good (4438-4439), so that page could never sign out again. `logout()` now clears the latch if the page is still there 2 s after it called `location.replace` (the person chose Stay), so Sign Out works again. Timers do not run while the browser's prompt is up, and a page that has left runs none.
- **`switchDivision()`** (tracker.html:4449-4452; paving.html:3846; kiewit-pinetree.html:3672) removes `fct_division` on `pagehide` instead of before it leaves, so a Stay at a leave prompt no longer leaves this tab, and every other tab of the browser at its next load, without a division.
- **The sign-in note:** `logout()`, on a page holding a job, schedule or bonus change not saved, writes `localStorage['fct_signout_note']` (the jobs' names and the time) before it leaves. index.html shows one note, from that key or from the cookie `fct_signout_note` that the server sets on an old page's refused schedule save (2.5 step 1), once, and removes both: "You were signed out. Your change to <jobs> was not saved: make it again." or "You were signed out because your page was out of date. Your last change to a construction schedule was not saved: make it again." It sits beside index.html's `?expired=1` note (index.html:1666-1671).
- The index save in the flush is unchanged.

**Messages** (N-J6): every job-save message of the block (parked, not kept, refused, archived, deleted, signed out, and the schedule's and bonus figures' own) is a line in a list beside the save banner, through `_jobNotice(key, text, {until})`, never `_showSaveError`'s single text (tracker.html:5501-5519), which each call replaces and which the out-of-date line writes too (`_showPageOutOfDate`, 5527-5531).
- A line's key is the job (or `cs:<job>`, or `bonus`) and the event; a later message with the same key replaces only that line.
- A parked line goes when that job lands; every other line stays until the person closes it (×). The not-kept parts of one re-apply are one line.
- So the next job's refusal, the out-of-date line or another re-apply can never hide a change that was dropped, and one job landing never clears another job's line.

**The `'job'` owed read** (in G2, where the first `{kind:'job'}` message is sent and the read can be tested end to end; section 11, S-S10). PR 3's block, head:tracker.html:42230-42291 and its twins:
- A `{kind:'job', division, ids}` message for this division is owed when any id is in `projectsList` or `archivedProjects`, when any id is unknown to the page, or when it says `created`.
- It waits as PR 3's do: for the tab to be shown, and while any box has the focus, for `focusout`. For `'job'` it also waits while `_projSavesPending()`: retry every 2 s, up to 30 s, then leave it to the poll.
- The read is the poll's: `loadProjects()` plus `_pollProjects`' follow-ups.
- `FCT_RECORDS_LISTENS` gains `'job'`.
- `_isEditing()` keeps head's panel exemption (head:tracker.html:41817-41821) on the merged pages (G1b, as part of the merge).

### 2.10 The re-apply (the page block)

Inputs: `base` (the copy the page last read or landed; after a lost answer, the effective base of 2.9), `page` (the copy on screen, `_projBlob(p)`), `fresh` (the read just made) with its `version`, `age` (`ages[key]` for a `_batch`) and `renames`, the moment that read's answer arrived, and the `since` stamps per path (2.9). Output: `fresh` with the person's change on it, and a list of changes not kept.

0. **Nothing is re-applied onto a job that has left the list.** Where `fresh` is null (deleted), or its `archived`, `archivedAt` or `restoredAt` differs from the base copy's (archived, restored, or archived again since the page read it), the re-apply returns nothing and the caller files the job as the read says and shows: "This job was archived (or restored, or deleted) since this page read it, so your change was not saved." A copy re-applied onto an archived record would carry `archived: true` and the stored `archivedAt`, which the archive-name rule at ref-m2 writes (1.4). The server refuses it too from G1 (2.5), so this rule and the server's back each other up.
1. **The person's change is `diff(base, page)`**, never the page copy itself. A value the page holds but did not change (a colleague's old value) is not in the diff, so the fresh value stands.
2. **Fields are compared canonically:**
   - numbers and numeric strings are equal (`'10'` = 10), because bid-items stores `normalize()`'s numbers while the page keeps what was typed (api/bid-items.js:81-98);
   - '', `null`, absent, `[]` and `{}` are all empty and equal;
   - strings are trimmed; booleans are booleans;
   - a bid line's `start_date` and `target_date` compare by their first 10 characters.
   A field whose canonical value changed is set on `fresh` to the page's value, or removed where the page has none.
3. **Never compared and never written by a re-apply:**
   - `dailyRows` and `_drFullLoaded` (not in `_projBlob`, tracker.html:10676);
   - the read markers `priced` and `pctWeight` (api/lib/job-money-keep.js:162) and the server-kept `pctBasis`, with one exception: on a page that draws job money (level 3 and admin, `perm.canSeeJobCost`), a line whose `quantity` or `change_orders` the person changed loses `pctBasis` in the result, as the page's own edit drops it (tracker.html:18618, 18696, 18705, 20592, 21078; P 12975, 13229, 13239; K 10450, 10528, 10537). Otherwise fresh's `pctBasis` would ride back on the level 3 whole save (stored as sent, api/data/[key].js:988-1004) and levels 1 and 2 would go on reading the line's weight at the old quantity (`weighedLine`, api/lib/money-redact.js:125-148). Below level 3 the copy never holds it and J1 keeps it, as now;
   - `invoiced` where the result has an `invoices` list: it is the lines' total, set again by `_invSync` (tracker.html:21584-21587) after the re-apply;
   - a schedule's `updatedAt` and `projectId`, which each send sets (tracker.html:48153).
4. **Lists matched by key:** `bidItems` by `id`; each line's `change_orders` by `id`; `invoices` by `id`; `contract-years.years` by `year`; a schedule's `rows` by `id`. For each entry:
   - **changed on the page:** its changed fields are set on fresh's entry, by these same rules;
   - **added on the page:** inserted into `fresh` after its nearest page predecessor that `fresh` has, else first if it was first, else last;
   - **added on the page, and `fresh` already has that key** (a year two tabs both added, the fixed id `invoiced-to-date` two tabs both made, or any id after an answer was lost and not settled): merged field by field, against the base entry if the base has one, else against fresh's entry. **A second entry with the same key is never inserted;**
   - **removed on the page:** removed from `fresh` if there, where fresh's entry equals the base's (canonically) or the delete is the newer by rule 8's test on its stamp. Otherwise the entry stays, with the colleague's change, and is listed: "Your delete of <entry> on <job> was not saved: someone changed it meanwhile." (D5 as refined in the final pass, N-J12: a delete made at 10:00 and retried at 10:31 no longer removes an entry a colleague changed at 10:30, unseen by both);
   - **changed on the page but gone from `fresh`:** dropped, and listed as not kept ("deleted stays deleted", D5);
   - **opaque entries:** an entry with no key, or with a key two entries share in `base`, `page` or `fresh`, is never changed, removed or added again by a re-apply; fresh's copies stay where they are. Stored bids can hold both (api/lib/job-money-keep.js:324-328 keeps them whole; api/bid-items.js:265-270 replaces every line of a shared id, and `was`, 255, is the last). A person's change to such an entry is listed as not kept ("this line has no id of its own: change it again after the page reloads"). The page gives a new line an id as today, so these come only from old data;
   - **order:** fresh's order, unless the page moved entries it shares with `base` (the schedule's `_csMoveRow`, 48264). Then the page's order holds for those entries, and a colleague's new entries follow their fresh predecessors.
   - **Invoices are compared in the legacy view.** A job keyed in before invoice lines has `invoiced` and no `invoices`; its first invoice edit makes the list, the old figure becoming the line `invoiced-to-date` (`_invLines`, tracker.html:21552-21557; `_invOwn`, 21578-21581; P 16164/16190; K 13313/13339). So `base`, `page` and `fresh` are each read through `_invLines` without `legacy` before the diff, and a page that only made the list does not count its untouched legacy line as added. Where the person's diff touches invoices and `fresh` has no list, the result takes fresh's legacy view as its list first (as `_invOwn` would), then the change.
5. **Name sets:** `assigned_employees`, `assigned_equipment`, and a planner day's `employees` and `equipment`. Before the diff, the base and page copies' machine names are put through the read's `renames` (the fields `translateJobBlob` renames, api/lib/equipment-rename.js:565-577, with `normName` 115 and `translateName` 486 ported into the block). The names the page added are added and the names it removed are removed; the rest are as in `fresh`. Without the translation, a stale page's removal of a machine renamed since (the rename pass rewrites every job record that names it, 1560 and 1600) would find only the new name in `fresh` and be dropped unseen, where today's whole save carried it.
6. **Maps** (plain objects: `ppSchedule` by bid line and then by date, `bid-group-measures` by cost code, `invoiceCombosGone` by combined invoice id, a schedule's `header`, and any other object): key by key, recursively. A key the page added is added, one it removed is removed, and a changed one is set or recursed into.
7. **Soft planner days:** a day `_ppAutoFill` (tracker.html:45107) filled and the person did not touch is added only where `fresh` has no entry for that day. The page records these paths when `_ppSave` writes them (2.11, W1).
8. **Same field, both changed: the newer change wins, by elapsed times** (D16; section 11, S-S2). One rule for every re-apply (after a `Conflict`, a parked retry, a lost answer, a `loadProjects` re-apply):
   - **What the read says.** A read made with `versions=1` carries the record's `age`: how long before the read the record was last written, by the database's own clock (`AGE_SQL`, 2.2).
   - **What the page measures.** `elapsed`: how long before the read's answer arrived the person made this change. It is the larger of the wall-clock difference (`Date.now()`) and the monotonic one (`performance.now()`), each between the path's `since` stamp (2.9) and the answer's arrival.
   - **The test.** Where `elapsed < age`, the person's change was certainly made after the record's last write (the read was evaluated before its answer arrived), and so after the colleague's change to this field: the page's value is set. Otherwise fresh's value stands and the person's is listed as not kept: "<field> on <job> was changed by someone else meanwhile; your value <v> was not saved."
   - **Why no computer clock can make an older change win.** The age is the database's clock against itself, and `elapsed` is the page's clocks against themselves, so a clock that is wrong by any fixed amount changes nothing. A wall clock set forward between the change and the read makes the wall-clock difference larger, toward keeping the stored value; one set back is caught by the monotonic clock, which no time sync steps; the larger of the two is used. (The one gap: on some platforms the monotonic clock does not advance while the computer sleeps, so a computer that sleeps and has its clock set back on waking can understate `elapsed` by the smaller of the two; section 8.) A row stamped ahead (the GREATEST stamp after a clock that was ahead, 2.2) has a negative age, and the stored value stands. A writer left on `NOW()` stamps the start of its transaction, so a change the person made while that write was running counts as the newer (section 8).
   - **The slack** is the time from the database's evaluation of the read to the answer's arrival, part of one round trip, always toward keeping the stored value. The rule errs toward telling the person: fresh's last write can be later than the colleague's change to this field (a colleague who changed it, then another field after the person's change), so a person's newer change is sometimes listed as not kept, never a newer stored change overwritten unannounced. Example: the person sets status at 10:00:00, the request is slow or waits in the queue, a confirmed Mathis card sets status at 10:00:30 and lands first; the re-apply's read at 10:00:35 gives an age of 5 s against an elapsed 35 s, so Mathis's value stands and the person is told. A change parked at 10:00 and retried at 10:04 does not undo a change made at 10:03.
   - Both set the same value: nothing to do.
   - This replaces rev 3's clock-offset range (the intersection of every landed version's and every `Date` header's range over the tab's life), which had no answer for an empty range and kept a stale lower bound after a clock correction or a slow drift, so a person's older change could win (N-J4, S-F3; probe `rev3/final-scratch/journal-critic/probe-clock.js`). The simulation `rev3/final-scratch/simplicity/durations-probe.js` (2,000,000 cases, page clock off by up to an hour, database clock by up to a second) gave no case where an older change of the person's won.
9. **After the apply:** `_invSync(result)` where `result.invoices` is a list.
10. **In place, never under the cursor:** the page's job object is changed to the result where it stands. It stays the same object, as do the line and invoice objects whose ids survive, so an open card or dialog still points at them. `dailyRows` is untouched.
    - A box with the cursor is not redrawn: the redraw waits for `focusout`.
    - The Info fields write on every keystroke (`oninput`, tracker.html:21817-21973), so what is being typed is already in the page copy and in the diff, and the re-apply keeps it.
    - A box that writes on `change` writes what was typed when it loses the focus, after the re-apply; that is a new change and is saved.
11. **Not kept:** each change dropped by rules 0, 4, 5 or 8 is shown once, as one line of the message list per re-apply (2.9 Messages), listing them: "Your change to <line / invoice / row> was not kept: someone deleted it meanwhile", and rule 8's line above. A result equal to `fresh` (everything dropped) is not sent.

**Why on the page, not a server three-way merge:**
- The server would need the page's base copy with every save. That doubles the body against the 4.5 MB cap.
- Below level 3 it would merge a redacted copy against an unredacted one inside the keepers.
- The page already holds both copies, and the keepers stay as they are.
- The page already re-reads and re-applies in two places: `_jobRecordChange` (tracker.html:17861-17907) and the combined invoice dialog (`_invComboRedo`, about 23152).

### 2.11 The page's job writers, one by one

The W numbers are the save-path map's (actions4/rev3/map-pages.md, section 3).

- **W1 `saveProject`** and everything that ends in it (1.2): through the queue with the base.
  - **The planner** (`_ppSave`, 45175-45182; P 34930; K 31964). It no longer copies the whole held `_pp.schedule` over the job's. Into the job in hand it writes:
    - the days touched since the planner was (re)copied (`_pp.touched`, set by `_ppDayData`'s callers (45100) and by copy-week);
    - the filled days the record does not have, which it lists as soft (2.10 rule 7).
    When a read or a re-apply refreshes the planner's job, and nothing in the planner is waiting to be saved, `_pp.schedule` is copied again from the record (as `_ppOpen` does, 45184), then `_ppAutoFill` and `_ppRender` run.
  - **Quick edit** (`_saveBidQuickEdit`, 30950; P 22315; K 19286) sets only the boxes whose value differs from what the modal drew (kept as `data-was` on each box). Otherwise a modal left open would write its old pre-filled figures over a colleague's newer ones as the person's change. It still adds a missing line on the page.
  - **`_syncINVRowField`** (17551-17588; P 12434) calls `saveProjectIndex()` in place of `saveProject` (17587). It changes only a daily row, which it has already sent (17584), and a needless whole save would only move the version.
  - **`saveProjects`** (11135; P 10560; K 8043) is deleted: it has no caller on any page.
- **W2 the flush:** as in 2.9.
- **W3 line saves:**
  - through the queue; the body gains `baseVersion`; the answer's version is adopted;
  - a `Conflict` re-applies;
  - a park sets `_jobSaveFailed` (the 409 branch at 11098-11104 never set it);
  - the comment at 11042-11044 is corrected: the server's step 2 moves the index `_ts`, and this page's next poll reads the jobs once.
- **W4 the index:** unchanged.
- **W5 the pin** below level 3 (17590-17607; P 12473; K 9956): a PATCH `{fields:{pinned}, baseVersion}` through the queue; a `Conflict` re-applies and re-sends the PATCH. Head pins through the whole save (head:tracker.html:17480-17487); the merged page keeps m2's PATCH.
- **W6 `addProject`** (17610-17630; P 12493; K 9976): create-only (no base version); the base copy is the copy sent (2.9); the version comes from the answer; any later save of the new job waits in its queue. A lost answer is settled by the read (2.9): a record that shows the copy sent is the create landed, and only the edits since are sent.
- **W7 delete a job** (17736-17760): the `null` PUT without a base (D18), sent once any request out for the job has landed. Waiting saves of the job are dropped, and its base and queue are cleared.
- **W8-W10, the creates inside `loadProjects`** (10377-10385, 10500-10511, 10539-10558): create-only, the base copy the copy sent. A `Conflict` means the record exists after all. The page reads it, takes its version, and re-applies diff(created copy, page): the edits made on this page since the create. With none, it takes the record as read and re-applies nothing (the copy it sent was this browser's old one).
- **W11** (the index only): unchanged.
- **W12, moving a job's embedded daily rows** (10739-10757; P 10221; K 7704): sends the version from the read. A `Conflict` is logged, and the move runs again at the next load, as a failure does today.
- **W13 bonus settings** (36333-36405; P 27672-27737; K 24670-24735):
  - `_finLoadBonus` keeps the version and a base copy `{v, copy}`;
  - `_finFlushBonus` sends `baseVersion` (none before a first saved value: create-only), through `apiPutAnswer`;
  - a `Conflict` re-reads, sets only the keys the person changed since the base (diff(base, `finBonus`)), and re-sends, up to four tries;
  - after that, or on a network failure, the figures are marked unsaved and the note under the boxes says "Not saved yet: tried again in a minute". While the mark is set, `_finLoadBonus` (each visit to Financials, and G5's `fin-settings` listener) re-applies the person's changed keys onto the read (rule 8 for a figure both changed), instead of replacing `finBonus`, and re-sends; each tick of the retry timer re-sends (2.9 Parked); `beforeunload` asks (2.9); a line in the message list says the figures are not saved yet. Today `_finLoadBonus` replaces `finBonus` whenever no timer and no save is out (36333-36360), and `_finFlushBonus` sends only while its debounce timer is set (36382-36389), so a failed change was gone at the next read;
  - a 403, `Reload` or 409 `Refused` shows its detail as not saved, clears the mark, and the figures are read again;
  - a 401 shows, as not saved: "Your session has expired, so the bonus figures were not saved. Sign in again, then set them again." As for every job save there is no journal (2.9), so nothing says they are kept.
- **W15 and W16, archive, restore and the archived-job delete** (Turf): `baseVersion` from their GET; the answer's version is adopted with the record; the job's queue is held while they run, and their run is one entry in `_bidSavesOut` (17949, 17979). `_jobSavesSettled` (17821-17837) and `_jobSaveResent` (17846) already flush and re-send first; with the cycle rule (2.9) they also wait out a Conflict cycle, so the archive never lands between a re-read and its re-send. `_jobSaveResent` re-sends a parked job through the queue.
- **W17 combined invoices** (Turf):
  - `_invComboRead` (23089) takes `versions` from its `_batch`, and so does each of the dialog's re-reads (`redo`, 23288-23301);
  - `_invComboPatch` (23008) sends as `baseVersion` the version of the dialog's latest read of that job, the read its fields were planned from (23008-23024), never the page's `_jobBase[id].v`. It waits in the job's queue for order only (2.9, the exception);
  - a `Conflict` is `'failed'`, handed back to the dialog, which already re-reads and plans again (`write`, 23309-23321); the queue never re-applies or re-sends this PATCH. So a page whose base is older than the dialog's read does not hold the combined invoice back: its PATCH lands on the first try;
  - **a covered job with a change not yet saved goes first.** `_invComboWrite` flushes only jobs with a debounce timer or a save out (23243-23252). A covered job that is parked, or has `_jobSaveFailed`, is re-sent through its queue first, as `_archiveJob` does with `_jobSaveResent` (17943). If it does not land, the write stops with a new `'pending'` stop, worded in the dialog: "<job> has a change that is not saved yet, so nothing was <saved / deleted>. Try again in a moment.";
  - `_invComboAdopt` (23053-23063) writes the server's `invoices`, `invoiced` and `invoiceCombosGone` into the base copy. Into the page copy it writes them with the person's own diff(base, page) of those three keys re-applied on top (2.10), instead of overwriting them (`p[k] = JSON.parse(JSON.stringify(f[k]))` today). So an invoice edit still unsaved is never wiped out of the diff. The PATCH's version is adopted only where the dialog's read version was the page's base (the adoption rule);
  - a refusal's detail is shown (today only a 401 is, 23017-23022).
- **W18 the construction schedule** (T 48131-48330; K 34687-34880). The schedule gets the job queue's rules:
  - **The read.** `_csLoadJob` reads with a checked GET that keeps the version. A failed read shows "The schedule could not be read. Pick the job again to try again." and opens no editor. It never makes `_csBlankData()` out of a failed read (48174-48178).
  - **The load steps, then the base.** On every read the schedule takes (the first read, a Conflict re-read, G6's listener), the header defaults (`_csAutofillHeader`, 46975-46982: an empty heading, title, PM, company and date filled, the date with today) and the one-time row cleanups (48183-48190) run first, and only then is the base `{v, copy}` taken. So neither counts as the person's change, and a re-apply never writes today's date over a header date a colleague typed. If the cleanups changed a row, a save is scheduled as today.
  - **One save out at a time.** `_csSaveNow` while a save is out only marks that another is wanted; it goes when the answer comes, with the version that answer gave. Today nothing stops the 700 ms timer or "Save now" (48668) from sending a second save beside the first (48149-48164), which would always meet `Conflict` against the page's own first save. An answer's version is adopted only for a save sent on the current base.
  - **An edit counter in place of `_csDirty = !r.ok`** (48160; K 34716; head:tracker.html:48013). The schedule is dirty while edits made since the last landed save are more than 0, or a timer or a save is out. Today a save that lands clears `_csDirty` while an edit made during it still waits in the timer; `_csChangeJob` (48204-48208) then skips its flush and nulls `_csData`, and the timer finds nothing to send. `_csChangeJob`, the flush on hide and unload, and G6's listener all read the counter.
  - **The save.** `_csSaveNow` sends `baseVersion` (none for a schedule never saved: create-only, its base copy the copy sent).
  - **A `Conflict`** re-reads (with the load steps) and re-applies: rows by id, the header and the settings by field, the order rule (2.10); then it re-sends, up to four tries. A re-send of a template apply keeps `force`, or the wipe check (api/lib/wipe-guard.js:288-294) could refuse the deliberate replace.
  - **After four Conflicts, a network failure or a 5xx** (with the lost-answer check of 2.9): `_csData` is kept, the indicator says "Not saved yet: tried again in a minute", a line in the message list names the schedule's job, and the retry timer re-sends it (2.9 Parked; rule 8 for a field both changed).
  - **A refusal** (`Reload`, a 403, a wipe refusal, a 409 `Refused`): the indicator shows the server's reason, as not saved (48138's error state gains the detail), with a line in the message list. The edit counter and the timers are cleared and the schedule is marked refused: no flush, retry or `_csChangeJob` flush sends it again, and it raises no leave prompt; the person's next edit is a new change (N-J10). A save whose base is behind never meets the wipe check: the server answers it `Conflict` first (2.5 step 4), so a colleague's template or added rows lead to a re-apply, not a refusal. A wipe refusal comes only on the current base, when the person's own edit would drop most of the schedule's rows.
  - **A 401:** the indicator says "Signed out: this change was not saved. Sign in again, then make it again", and then `logout()` runs as today (48159), with the sign-in note (2.9).
  - The schedule flushes on hide and unload, and a waiting or out save makes `beforeunload` ask (2.9).
  - `_csChangeJob` (48204) waits for the save out to settle before it lets the data go. With a change that cannot land yet (parked), it first asks in the page: "The construction schedule of <job> has a change that is not saved yet; it is tried again every minute. Change job anyway and lose that change?" Cancel keeps the job open and the change retried; OK lets it go, with its line saying it was not saved (N-J10). There is no journal to keep it once the data is let go.
  - `_csApplyTemplate` (48303) sends `force` with the base: a deliberate replace, still version-checked.
  - Turf and Kiewit only; Paving has none.
- **W19 schedule templates:** unchanged and out of scope.

### 2.12 Old tabs: the build raise

All of 2.12 is G1b.

- **api/lib/page-rev.js:**
  - `MIN_PAGE_REV` 4 → 5 (108);
  - `MIN_PAGE_REV_PRICING` 3 → 5 (112);
  - a new `MIN_READ_REV = 3`, used by `oldJobPage` (169) in place of `MIN_PAGE_REV_PRICING`, so a build-3 or build-4 tab still reads archived jobs as archived until it reloads;
  - a new `refuseOldSchedule(res, req, who, what)` beside `refuseOldBidLine` (224-228): logs the refusal (`logRefusal`, 192-199), sets the cookie `fct_signout_note=old-page` (`Max-Age=900; Path=/; SameSite=Lax; Secure`) and answers 401 with the `RELOAD` body. Its comment says why a 401 here does not mean "signed out": every old build answers a 401 on a schedule save by signing out, and anything else by "Save failed — kept in this tab" (2.5 step 1);
  - the comments updated, and `MIN_READ_REV` and `refuseOldSchedule` exported.
- **Pages:** `FCT_PAGE_REV` '4' → '5' (tracker.html:4298; paving.html:3708; kiewit-pinetree.html:3534; Mansio 3535, generated).
- **The gate** covers schedule and bonus keys in the PUT (api/data/[key].js:526) and the PATCH (1090). A schedule PUT from an old page is answered by `refuseOldSchedule`; every other refusal is `refuseOldPage`'s 409 `Reload`.
- **index.html:** the one-time sign-in note (2.9), which says why an old tab was signed out.
- **Mathis:** `invoke.js` sends `String(MIN_PAGE_REV)` (head:api/lib/mathis-actions/invoke.js:113), so 5 with no edit.
- **The other build checks** (api/daily-rows.js:731, 853, 1135; api/documents.js:1771; api/procurement.js:1222; api/projects.js:139, 160) are unchanged in code. They now refuse builds 3 and 4 too, which keeps an old tab's job delete all or nothing.
- **With S8's raise:** S8 (built at m2) raised the floor to 4 below level 3 only (api/lib/page-rev.js:108, 112). PR 4 raises both to 5.
  - A level 1 or level 2 person on a build-3 tab sees the line when m2 deploys, and, if PR 4 deploys later, once more when it does: two messages on two days (D22, decided: each deploys when ready).
  - Level 3 and admin, on build 3 or 4, see it once (at PR 4).
  - If both deploy together, everyone sees it once.

**What builds 2, 3 and 4 do at every job path once G1b is live.** Build 2 is the page before C3 (ref-m2 `git show 3baf770^:tracker.html`, FCT_PAGE_REV '2' at 4298), served from 6e15508 (2026-12-04) until build 3 (3baf770, 2026-12-18; head) is deployed; it reads no `X-FCT-Min-Page-Rev` (0 matches in that tracker.html and kiewit-pinetree.html). Build 3 is head; build 4 is m2.

| Path | Build 2 | Build 3 | Build 4 |
|---|---|---|---|
| The out-of-date line | none: it reads no floor header | once, at the next jobs poll: within 60 s, or later while a box keeps the focus (the poll waits on `_isEditing`, 42084-42087) (`apiGetChecked` on the index, head:tracker.html:5458-5459) | the same (tracker.html:5486-5487) |
| W1 whole save, W6 create, W8-W10 recovery creates (`apiPut`) | 409 Reload, shown as "reload, then make the change again", not kept (already so) | the same, now at every level (head:tracker.html:5617ff) | the same, new at every level (tracker.html:5704-5718) |
| W3 bid line | 409 Reload, not kept; a page naming no build gets 404 (`refuseOldBidLine`, api/lib/page-rev.js:224-228), falls back to W1 and gets Reload | Reload, not kept | Reload, not kept (tracker.html:11098-11104) |
| W5 pin | n/a (pins by W1) | n/a (W1) | `apiPatch` shows the detail, not kept (5617-5621) |
| W7 delete a job | its whole-job daily delete is refused (api/daily-rows.js:1135), the index save is `_ts` only, the `null` PUT is refused: nothing is deleted | the same, now at every level | the same |
| W12 daily-row move | logged, retried at the next load (refused each time) | the same | the same |
| W13 bonus | newly refused with Reload at level 3 and admin; shown (below level 3 the LEVEL3_ONLY 403 comes first, api/data/[key].js:437-441, as at m2, and no page below level 3 shows Financials, 1.1) | the same | the same |
| W15/W16 archive, restore, archived-job delete | Reload, its detail shown; no retry (only `Conflict` is retried, 17899) | the same | the same |
| W17 combined invoices | `'failed'`, one re-read after 2.5 s, refused again; the dialog shows the share unsent, with no reason (tracker.html:23017-23022) | the same | the same |
| W18 schedule | 401 (`refuseOldSchedule`): its own `_csSaveNow` calls `logout()` on a 401 (6e15508 `rev3/scratch/b2early/tracker.html:46946`, `kiewit-pinetree.html:33140`; build 2 `rev3/scratch/b2/tracker.html:47650`, `kiewit-pinetree.html:34292`), so the tab goes to the sign-in page at its first schedule save after the update, and the sign-in page says the page was out of date and that change was not saved. A Turf salesman, whose only job saves are the schedule and the pin (his tabs are crm, schedule, construction, po, docs, trucking, 3baf770^:tracker.html:5333), is told this way, where a 409 would have shown him only "⚠ Save failed — kept in this tab" (3baf770^:tracker.html:47629) on every schedule edit until the tab closed | the same (head:tracker.html:48012; head:kiewit-pinetree.html:34563); the out-of-date line has usually shown first, at the next poll | the same (tracker.html:48159; kiewit-pinetree.html:34715) |
| W4 the index | `_ts` only, `listKept` (api/data/[key].js:543-554) | the same | the same |
| Daily rows (one row: add, change, delete) | unchanged: saved | unchanged | unchanged |
| A daily entry for a job with no record (one made on the old tab after the update) | 404 with the reload line (`refuseOldEntry`, api/lib/page-rev.js:236-239; api/daily-rows.js:731, 853), as today | now at every level | now at every level |
| Reads of archived jobs | as deleted (unchanged) | as archived (`MIN_READ_REV`) | as archived |

- **No loop:** every re-send from an old page follows a person's action, apart from W15/W16's four tries (each refused at once, and they stop on anything but `Conflict`), W17's one retry, and W12's next-load retry. W18's 401 ends the tab's session.
- **No dropped daily row:** nothing on the daily paths changes, and the index save after each daily write is answered `listKept`. An old tab signed out by W18 leaves its unsent daily rows in the browser's daily-row log, which `logout()` does not clear (it removes only the token, user and division, tracker.html:4442-4445) and the next page load sends (`_walReplay`, 41859; the log is kept per division and company, 4536).
- **Job records, bid lines, the pin and bonus settings:** each refused save says it was not kept. The old tab's copy is never written; the person reloads and makes the change again.
- **The construction schedule** (D21, decided in the final pass; section 11, S-S5): an old tab is signed out at its first schedule save after the update. What it loses is that one save's edits: one debounced burst (`_csScheduleSave`, 700 ms, tracker.html:48143-48148), which the sign-in page says was not saved. Signing out removes the browser's shared token (4442-4445): other tabs of that browser keep saving with the token they read at load (4284), but their polls stand down until the person signs in again, because `_fctSessionOver` reads the stored token (5449-5451), as after any sign-out. Who it touches: schedule editors (Turf sales, level 3 and admin; Kiewit and Mansio level 2 and up) on a tab opened before the update who edit a schedule before reloading. A person who answers Stay to one of the old page's other leave prompts during that sign-out (daily rows, purchase orders, CRM, combined invoices) leaves the old tab stuck with its schedule marker at "Saving…" (old code; section 8). Rev 3's side row of refused schedule edits and its restore panel are not built (section 11).
- **A combined invoice on an old tab** is left with the share unsent and no reason (`_invComboPatch` shows only a 401, tracker.html:23017-23022): the dialog says the share was not saved.

**Who sees a reload message, and when** (for the owner):
- **Builds 3 and 4, every level:** the out-of-date line at the next jobs poll after PR 4 deploys (within a minute, later while a box keeps the focus); then each job save says "reload, then make the change again", and a construction-schedule save signs the tab out, with the reason on the sign-in page.
- **Build 2** (tabs opened 2026-12-04 to the build-3 deploy): no out-of-date line. The reload line only when the person makes a job save (a job field, a bid line, the pin, bonus settings, an archive); a construction-schedule save signs the tab out, with the reason on the sign-in page.
- **Level 1 and 2 on build 3, a second time,** if money part 2 deploys before PR 4 (D22).
- **Current pages:** never a reload message from PR 4 (a schedule save on a stale base is answered `Conflict` before the wipe check, 2.5 step 4). A "Leave site?" prompt when the page is closed with a job, schedule or bonus change not yet saved (D19; never on sign-out, which asks in the page first), and a line in the message list when a change is parked, not kept, refused, or not saved because the session expired.

### 2.13 Mathis writes and knobs

- **Where the version comes from:** each PR 4 kind's `preflight` reads the record server-side, unredacted, with `readVersioned` (2.8). It compares `printOf` as today and returns `current = {value, version}`. execute.js passes `pre.current` to `K.run` (head:api/lib/mathis-actions/execute.js:510). The kind's write sends `baseVersion: current.version`, with `versions=1` in its query so the answer carries the new version for `afterPrint` (2.4).
- **A moved version** (409 `Conflict`): the kind returns `outcome: 'stale'`, and `staleAnswer` (head:api/lib/mathis-actions/execute.js:251-266, called at 530) builds the fresh `next` card. No retry and no overwrite (D17). `Deleted` is `'gone'`; `Archived` and `Refused` are refused with their text.
- **Multi cards:** each item carries its own base. One `Conflict` makes the card stale (`staleMulti`, head:api/lib/mathis-actions/execute.js:989), and items that landed are compensated by their inverses, each on its own fresh base (PR 3 G6's rule).
- **`invoke.js`:** HANDLERS gains `'bid-items': () => require('../../bid-items')` in **G4**, where the first kind uses it. In G1 the handler list stays as head's, so head's money guard, which pins it (head:scripts/test-job-money-keep-sql.js:737-738), is unchanged by G1; G4 updates the guard's list with the entry. `runCall` (head:api/lib/mathis-actions/kinds/common.js:124-128) passes `over.mathis`, the knobs a kind builds in `run` at run time, never stored and never read from a body. `invoke` sets `req.mathis` from it (head:api/lib/mathis-actions/invoke.js:117).
- **The comment on knobs** (head:api/lib/mathis-actions/invoke.js:8-10, "every knob it holds only makes a write stricter or names ids") is updated. A knob makes a write stricter, names ids, or loosens it exactly to what the page lets that tier do. These loosen:

| Knob | Group | What it allows | The page it matches |
|---|---|---|---|
| per-key PATCH tier table | G2 | merge listed keys into a job record | the Info tab, home years, planner, invoices, contract split |
| `contract-years` PATCH below level 3, through `keepYears` | G3 | a split change at Turf level 2 | `cyrSet`, `cyrAddYear`, `cyrDropYear` (whole save) |
| `remove` (PATCH) | G3 | drop a key | `cyrClear`, the last `cyrDropYear` |
| `undoAction` (PATCH) | G3 | put back the values the action's own item row holds as `before` (`mathis_action_items.before`, head:neon-schema.sql:2324-2338), only while the stored values still equal its `after`; no `keepYears` on those paths | none: an exact Undo of Mathis's own change |
| `bidLine: 'remove'` (bid-items) | G4 | take a line out | `removeBidItem` (whole save) |
| Mark Complete allowance (bid-items) | G4 | `is_complete` at Paving, Kiewit and Mansio level 2, only where the sent line differs from the stored one in `is_complete` alone | `toggleBidItemComplete` (whole save) |

- Each knob is read only from an own property of `req.mathis`, never from the body, a header or the query, and applies only at the page's tiers (`job-field-tiers.js`, G2).
- **Scope:** every rule keyed on `req.mathis` applies only to versioned keys. Any other key a Mathis kind writes runs as today, whatever `req.mathis` holds (PR 3's Scheduler board PATCHes `fct_scheduler_rows`, a3:api/lib/mathis-actions/kinds/scheduler.js:161).
- `add` and `after` on bid-items (G4) are body fields any caller may send: they only narrow a write (insert-only, at a named place).

---

## 3. The groups

Each group is one commit. A group's tests ship in the same commit (scripts/test-mathis-actions-*.js and the suites named in G1, pattern as PR 3). A test marked **regression** fails on the code before its commit, and says how. A test marked **guard** passes before and after; it pins behaviour the commit must not change.

Every group runs T1-T8:

- **T1 refusal at each level:**
  - sales, level1, level2, level3, admin, platform; `no_access` in the division;
  - levelFor's users.role fallback is never reached without the division check;
  - the handler refuses the same calls with `req.mathis` (a hand-made item) wherever it gates the path: the PATCH tier table, the whole-PUT archive/restore gate, `create`, `CONSCHEDULE_TIERS` and bid-items' level rules, one test per path. Where only the policy gates a path, the test says so;
  - sales is refused every PR 4 write, by the policy and by each handler gate, with one case for each (the documented tier: sales is view-only on every endpoint that asks, api/lib/auth.js:550-564).
- **T2 card allow-list per tier:**
  - nothing outside `cardFields[tier]`, for all six tiers of every kind (the table below);
  - below level 3: no unit cost, line total, bid budget, year bid, projected cost or daily cost;
  - a later reader at another tier sees `cardFields` of their own tier. Such a reader is the asker after a level change (threads are the asker's own), or the division admin (head:api/lib/mathis-actions/execute.js `mayReadLog`);
  - sales sees job identity only, on every kind (the owner's money rule, actions3/spec.md:72: "Sales sees job identity only"), even where its page has a tab for the record.
- **T3 card equals outcome:** the stored record after Confirm matches each "after" row; each Afterwards line is true.
- **T4 stale:**
  - a change to a projected field between card and Confirm is stale at the preflight;
  - a change elsewhere in the record before the preflight is not stale: the preflight reads the new version and the write lands;
  - a write that lands between the preflight and the write (the test commits one from a second connection in that gap) moves the version: the handler answers `Conflict`, the card shows the stale state with a fresh `next` card, and nothing is written over the other write. **Regression** for the first kind of each group: before G1 the handler takes no `baseVersion` and writes over it.
- **T5 idempotency:** the same `turnId` writes once; `landed()` finds an interrupted attempt.
- **T6 Undo:**
  - offered for 24 h while `afterPrint` holds;
  - withdrawn after any change;
  - after an add, `afterPrint` is `printOf(the whole added object as stored, plus its predecessor's id)`, so any edit or move of it withdraws the Undo;
  - the inverse runs at its own tier, with its own fresh base;
  - a delete's inverse needs no typed text; an Undo that deletes is its own typed card.
- **T7 intent:** each family opens on its phrases with tools, stays shut on help questions and on the collisions listed, and is offered only to a console that draws action cards (`renders: 'action'`; `multi.list` for multi cards). As at 7d25a13 (62eb4e0), a family's delete opens only on that family's noun, not on a word inside a record's name ("delete the Invoice Review row from the schedule" is a schedule row delete, not an invoice delete); and every Afterwards line names entries, files or rows only when the record has some (T3 checks it).
- **T8 open pages:**
  - a current page (lifted functions over a stub server, as scripts/test-job-save-races.js) holding the job with an unsaved edit when Mathis's write lands: its save meets `Conflict`, re-applies, and both changes are stored; on the same field, a change the person made after Mathis's write (by elapsed times, 2.10 rule 8) takes the page's value, and one made before it, even if sent after it, leaves Mathis's value with the not-kept line (D16);
  - builds 2, 3 and 4 (their functions lifted), against the new server, show what old code really shows: `apiPut`, `_doBidItemPut`, `apiPatch`, `_finFlushBonus` and `_jobRecordChange` the reload line, not kept; `_csSaveNow` meets the 401 and calls `logout()`, with nothing stored (D21); `_invComboPatch` the share unsent, no reason; and their daily rows still save;
  - old widget copies are offered no PR 4 tool.

**Card fields by tier, every kind** (`cardFields`). "Identity" means Job and Division. Rows are named as in each kind's C below.

| Kind | sales | level1 | level2 | level3 / admin / platform |
|---|---|---|---|---|
| job.fields | identity (no Info tab) | the rows (Info tab) | the rows | the rows |
| job.homeYear | identity | identity | Turf: identity. Paving: the rows (Home tab) | the rows |
| job.planner | identity | identity, Bid line | the rows (no money at any tier) | the rows |
| job.invoice, .delete | identity | the rows (Info tab) | the rows | the rows |
| job.invoiceCombo, .delete (Turf) | identity, per job | the rows (Info tab) | the rows | the rows |
| job.contractYears (Turf) | identity | Year, Contract part, Share, rest year (Info tab) | as level1 | also Bid budget per year |
| bid.line, .add, .remove, .co, .complete | identity | Schedule-tab rows | Turf: Bid Items rows, cost-free. Paving, Kiewit, Mansio: Schedule-tab rows | Bid Items rows with Unit cost and Line total |
| job.create | Job name, Job number, Division | also Status, Client, GC, PM, Superintendent, Estimator, Start / End, Contract value | as level1 | all rows and Afterwards |
| job.archive, job.restore (Turf) | identity | identity, State | identity, State | also Afterwards |
| fin.bonus | nothing (`readerSees` false) | nothing | nothing | the rows |
| cs.* | identity (Turf; Paving has none) | identity | Kiewit and Mansio: the rows. Turf: identity (no tab) | the rows |

- "Schedule-tab rows" are the Schedule tab's columns: Cost code, Sub code, Bid Qty with change orders (before → after), Complete.
- "Bid Items rows" add Unit, Quantity, Start, Target, Plan / Day and Change orders.
- Kiewit and Mansio have no sales grant (`_levelHere`, kiewit-pinetree.html:4546).
- The sales column is identity on every kind (T2). Turf sales has the Schedule and Construction tabs on its page, but the owner's rule for Mathis is "sales sees job identity only" (actions3/spec.md:72), and the plan's tier rule for the ungated Turf inputs follows the documented tier (actions/PLAN.md:670, decision 6 at 2102).

**New intent families**, each with its own nouns in `intent.js` FAMILY_NOUNS and FAMILY_VERBS:

| Family | Opens on | Collisions it must not open on |
|---|---|---|
| `job` | a change verb plus a job-field head; create/add verb plus job/project; archive/unarchive/restore plus job/project | "put PO 12 on the Elm job" (PO); "my hours on job 24-118" (timesheet); "what's the status of job 24-118" (help/question) |
| `bid-line` | change verb plus bid line/item, sub code, unit cost, quantity, change order, Plan / Day, planned rate, mark complete | PO line cost codes ("change the cost code on PO 12"); procurement rows |
| `invoice` | change verb plus invoice(s) or invoiced; "combined invoice" | supplier invoices on POs; "how do I add an invoice" |
| `contract-split` | contract by year, split, a year's part, start a split | "split this PO" (split-PO feature) |
| `planner` | projection planner, plan the crew, half day, no-work day on a sub code | Scheduler board (`scheduler-board`), crew schedule |
| `bonus` | bonus percentages, overhead, target, share | — |
| `conschedule` | construction schedule, gantt, schedule task/row/milestone/divider | the Schedule tab's bid lines (`bid-line`), the Scheduler board |

**Typed delete confirms.** The owner's rule is a typed record number, or a name where the record has none, for every delete. Each chain ends in a non-empty token:

| Delete | Typed text, the first that is not blank |
|---|---|
| invoice | number → amount as shown (e.g. `12,500.00`) → date → `INVOICE` |
| combined invoice | number → total as shown → `INVOICE` |
| bid line | sub code → cost code → `LINE <position>` |
| change order | its date and Qty Δ as shown (e.g. `2026-12-01 +40`) |
| construction schedule row | description → code → `ROW <position>` |

A test per chain: a blank record still gets a typeable confirm.

### G1 — The version check for every job save, with its page half and the build raise (two commits: G1a, G1b)

**Why two commits** (section 11, S-S8): G1a is the server half, opt-in, so it changes nothing for any caller and is proven against the existing suites with no test changed in the same commit. G1b is everything that needs the pages. A bisect then tells a server fault from a page fault, and G1b can be reverted without touching the SQL. Both go in the same PR, and normally the same deploy (the owner merges soon after a PR opens); G1a alone is safe to deploy, and G1b sits on it.

**G1a content (server only):**
- `api/lib/job-version.js` (2.8);
- the GET and `_batch` versions, ages and `renames`, each only for a request with `versions=1` (2.4);
- the PUT (2.5), the PATCH (2.6) and bid-items (2.7) for a request that sends `baseVersion`: the one conditional statement with the stamp, the archive conditions for versioned saves, a schedule's version check ahead of its wipe check (2.5 step 4), `missAnswer` and its order (Deleted, Archived, Conflict, Refused), and `version` in the answer where the request has `versions=1`;
- a request without `baseVersion` and `versions=1` runs exactly as at ref-m2: the same statements (with `NOW()`), the same answers, `baseUpdatedAt` honoured. The existing suites pin that exactly: twelve assertions compare a save answer to an exact body (scripts/test-bid-items-endpoint.js:553, 567, 573, 606; scripts/test-job-money-keep-sql.js:224, 309, 763, 765, 767; scripts/test-job-redaction-sql.js:583, 586, 594), one compares a `_batch` answer to `{values}` alone (scripts/test-money-reads-refused-sql.js:304), and a stub counts bid-items' statements (scripts/test-bid-items-endpoint.js:607). All pass unchanged because every new field is opt-in;
- `invoke.js`: `runCall` passing knobs, the comment on knobs (2.13). Not the `'bid-items'` handler entry: G4.

**G1b content:**
- **Server:**
  - the requirement switched on: `baseUpdatedAt` on a versioned key answers 400, a save without a base is create-only (2.5 step 5), and the PATCH and bid-items answer 400 without one (2.6, 2.7);
  - the build raise, `MIN_READ_REV` and `refuseOldSchedule` in api/lib/page-rev.js, and the gate on schedule and bonus keys (2.5 step 1, 2.12);
  - the static test that every statement writing a versioned key carries `STAMP_SQL` and returns `VERSION_SQL` (T15), now that the no-base path is the create.
- **Pages (T, P, K; Mansio regenerated):**
  - the per-page block (2.9, 2.10): the queue and its cycle rule, the base, the `since` stamps per path, the lost-answer check part by part, the refusal rule (`Refused` included), the signed-out mark on a 401, park and the retry timer, the message list, the leave prompt, Sign Out's question, `logout()`'s latch release and sign-in note, `switchDivision` on `pagehide`, rule 8 by elapsed times, and the re-apply;
  - W1-W18 as in 2.11, including the planner and quick edit halves, `_syncINVRowField`, and deleting `saveProjects`;
  - `_isEditing` keeps head's panel exemption (head:tracker.html:41817-41821) on the merged pages;
  - `FCT_PAGE_REV = '5'`;
  - `node scripts/build-kiewit-mansio.js`, then `--check`.
- **index.html:** the one-time sign-in note (2.9), beside its `?expired=1` note (index.html:1666-1671).
- **Not in G1:** the `'job'` owed read and `FCT_RECORDS_LISTENS` `'job'` (G2, where the first `{kind:'job'}` message is sent; section 11, S-S10). No journal, no side row and no restore panel (section 11: S-S1, S-S5).

**Why each is safe alone:**
- **G1a:** nothing sends `baseVersion` or `versions=1` before G1b. No page does, and no Mathis kind: at head none writes a job record, a schedule or a bonus key (head:api/lib/mathis-actions/kinds/*, 1.5), so `runCall`'s knobs are unused. Every request runs as at ref-m2; the new reads and statements are reached only by G1a's own tests.
- **G1b:** every writer of a versioned key changes in this commit: the server's requirement and all four pages. Builds 2-4 are refused by the gate in the same commit, so the requirement is never live without the page half, and the page half never without G1a's server.
- PR 3's kinds are untouched: the Scheduler board's key is not versioned, and `invoke.js` sends the new floor by itself.
- PR 3's money guard is untouched by G1: Mathis's handler list does not change (`'bid-items'` comes in G4), and no Mathis code names a job key yet.
- What a person sees after G1b: 2.12's "Who sees a reload message, and when"; two current tabs no longer overwrite each other; a save that cannot land is kept on the page and retried, with a message, instead of vanishing at the next read; a change that is not saved says so, on the page and, after a sign-out, on the sign-in page.

**Which tests go where:** T1-T3, T6 and T7 (all but their 400 without a base), T8, T9 (its guard and its stale-base cases with a base), T10, T13, T14, T35's server half, T36, T37 and T50 ship in G1a, written with `baseVersion` and `versions=1`. T4, T5, the 400s of T6 and T7, T9's regression and its create-only case, T11, T12, T15, T48 and every page test (T16-T49 but T35's server half, T36 and T37) ship in G1b.

**T — server** (new `scripts/test-job-version-sql.js`, real Postgres through `PG_TEST_URL`, pattern as scripts/test-old-page-sql.js; each statement interleaving uses a second connection holding a transaction open in the gap):
1. **Token** (regression: before, the GET answers no `version`, and a PUT ignores `baseVersion` and writes): GET `version` = `_batch` `versions[k]` = the PUT answer's `version` of the same row. A PUT on it lands. A second PUT with the same base gets `Conflict` and the stored value is the first PUT's.
2. **Atomic** (regression: before, the separate SELECT passes and the upsert then writes over the interleaved save): a write committed between the base read and the write gets `Conflict` (not `Archived`); the stored value is the interleaved one.
3. **Every branch:** J1 (a Turf level 2 `costFree` save and a level 2 save without it), J3, J4, J5 for a schedule and for bonus, the `null` with a base, the `null` without a base (guard: lands as today).
   - J1 under contention answers `Conflict`, never 503 'busy' (regression: before, the CAS loop retries and ends in 'busy', or with no base it writes);
   - J1 with a current base keeps the stored prices (guard).
4. **Create-only** (regression: before, the upsert writes over): a PUT with no base over an existing record gets `Conflict` and nothing changes; over a stored `null` gets `Deleted` and it stays `null`; to a new key it creates the record.
5. **Base rules:** `baseUpdatedAt` on a versioned key gets 400; a malformed `baseVersion` gets 400. The PO list and the supplier add keep `baseUpdatedAt` (guard).
6. **PATCH** (regression: before, a PATCH has no base and merges over newer work): no base gets 400; stale gets `Conflict`; archived gets `Archived`; missing gets 404; a landed PATCH answers its `version`.
7. **bid-items** (regression for the first two: before, step 1 replaces the line, or appends it):
   - stale base: `Conflict`, and the stored line keeps a colleague's newer field;
   - a line deleted since, with a stale base: `Conflict`, not appended;
   - no base: 400;
   - a new line on the current base is appended (guard);
   - step 2 still moves the index `_ts` (guard).
8. **Stamp:** a row stamped an hour ahead is written one microsecond later; two quick writes never share a version.
9. **Wipe check.**
   - **Regression:** a schedule save carrying a matching `baseUpdatedAt` that empties two filled rows and adds one. Before: 200 and the rows are gone (a matched base skips the check, api/data/[key].js:630-648 and 764). After: 400 (`baseUpdatedAt` on a versioned key) and the rows stand.
   - **Guard:** the same save with a current `baseVersion` is refused as a wipe (409, rows kept); with `?force=1` and the base it lands. (Before G1 a save with `baseVersion`, a field old code does not read, is refused as a wipe too, so this part pins behaviour rather than proving the change.)
   - **The version before the wipe check** (regression: before, each is refused 409 `Reload` as a wipe, as the probe `rev3/scratch/crit2/wipe-vs-version.js` shows against m2's `checkWipe`): a schedule save on a stale base after a template replaced its rows (`force`), editing one old row; one on a stale base adding a row after 7 rows were added to a 6-row schedule; and a create-only save (no base) over a schedule saved meanwhile: each gets `Conflict`, never `Reload`, and nothing is written. A wipe read that fails answers 503 `Unavailable` as today.
10. **No money in any answer below level 3** (guard for GET and `_batch`; the `Conflict` and `Refused` answers are new): for a level 1 and a level 2 login, the GET, `_batch`, PUT, PATCH, bid-items, `Conflict` and `Refused` answers carry no unit cost, line total, bid budget or year bid; the version and age are present where asked for.
11. **Build gate** (regression: before, build 4 saves at every level, build 3 at level 3, and schedules and bonus are ungated): builds 2, 3 and 4, at every level, get 409 `Reload` on a job PUT, PATCH and bid-items, and 401 with the `Reload` body on a schedule PUT (T48). On a bonus PUT they get 409 `Reload` at level 3 and admin, and 403 `Refused` below level 3, as at m2 (guard: LEVEL3_ONLY answers first, api/data/[key].js:437-441). Build 5 lands. The index from builds 3 and 4 is answered `listKept` with `_ts` moved. Builds 3 and 4 read archived jobs as archived; build 2 reads them as deleted.
12. **Daily rows unchanged** (guard): one row added, changed and deleted from builds 2 to 5 is answered and stored as at m2; no 409 is added; a whole-job daily delete from builds 3 and 4 is refused (regression: before, build 4 is current at m2, so it is accepted).
13. **Restore and rename move the version** (regression: before, a stale whole save after the restore SQL ran overwrote the restored record): after `restoreSql`'s statement, a page copy from before gets `Conflict`, and its re-apply keeps the restored record plus only its own change. The same after the rename pass, with the renamed names kept.
14. **A write between a page's read and its write** (regression: before, the page's save overwrote it): a PATCH (a hand-made `req.mathis` call and a page PATCH) committed between a page's read and its whole PUT, its line PUT, its pin PATCH and (G6's key) its schedule PUT: each page write gets `Conflict`.
15. **Static:** every statement in api/data/[key].js and api/bid-items.js that writes a versioned key contains `STAMP_SQL` and returns `VERSION_SQL`.

**T — pages** (extend scripts/test-job-save-races.js: its stub server gains versions and ages and answers `Conflict`; lifted functions from T, P and K):
16. **Two current tabs, different fields** (regression: before, the later whole save wrote the first tab's field back to its old value): both changes are stored.
17. **Same field** (D16, 2.10 rule 8): a person's change made after the colleague's save stores the page's value; one made before it keeps the stored value and shows "<field> on <job> was changed by someone else meanwhile; your value <v> was not saved". The same results with the page's clock 5 minutes fast and 5 minutes slow throughout. **Clock corrections** (regression against rev 3's offset range, N-J4, S-F3): the page's wall clock set 2 minutes forward between the change and the read: a stored change made after the person's stands, with the not-kept line (a person's change that was newer by less than 2 minutes is listed as not kept too: the safe side); set 2 minutes back, the monotonic clock steady: the results are those of a clock left alone; a wall clock drifting 40 ppm fast over two days: the same as a true one. A record stamped ahead (negative age) keeps the stored value.
18. **Lists:** tab A changes line 1's quantity while tab B adds an invoice and deletes line 2: all three stand. Tab A changes line 2, which B deleted: dropped, with the notice. **Deletes against a newer change** (D5 as refined, N-J12): tab A deletes an invoice B changed before A's delete: deleted (regression for the first: before, A's whole save put line 2 back and dropped B's invoice); tab A deletes an invoice and its request is held, B changes that invoice and lands, A's request meets `Conflict`: the invoice stays with B's change, and A is told their delete was not saved. A field changed at 10:59 on a job parked since 09:00, against a colleague's 10:30 change of that field: the person's value (stamps per path). Two tabs that both add the year 2027, or both make `invoiced-to-date`: one entry, the fields merged, never two with the same key. A bid with two lines sharing an id and one with none: a re-apply leaves them as fresh has them, and a change to one is listed as not kept.
19. **One request per job** (regression: before, two whole saves of one job could be out at once and land out of order, the older last): with the stub answering the second first, the stored copy is the newest, and the second request carried the first's version.
20. **Line and whole together:** a line save then a whole save, and the reverse, send in order, each on the previous version. The flush on hide sends one request per job. `beforeunload` asks to confirm whenever the flush has a job, schedule or bonus save to send, one is out, or a job, schedule or bonus figure is parked, and not otherwise (not for one marked refused or signed out).
21. **Parked** (regression: before, the next `loadProjects` replaced the job and the change was gone): four `Conflict`s park the job with its line in the message list; the retry timer re-sends it and it lands, and the line goes; the same with the tab hidden (regression against rev 3, whose retry rode the poll, which stands down in a hidden tab, N-J9); the timer sends nothing while the session is over; a jobs read taken while it is parked re-applies the change (rule 8 for a field both changed) instead of replacing it.
22. **Under the cursor** (guard): an Info box focused while a re-apply lands is not redrawn; after `focusout` the typed value is stored. (The Daily Tracking half, a `{kind:'job'}` message arriving under a focused box, is G2's.)
23. **Planner** (regression: before, `_ppSave` wrote the whole held schedule over a colleague's day): the planner open, a colleague saves a day on another date, the person clicks a day: the colleague's day stands. A colleague's typed day against the open planner's auto-filled day on the same date: the colleague's stands (soft). Both typed the same day: the person's value where the person typed it after the colleague's save, the colleague's (with the notice) where before (D16).
24. **Quick edit** (regression: before, the pre-filled quantity was written back): the modal open, a colleague changes job X's quantity, the person changes only the unit cost and saves: the colleague's quantity stands.
25. **Invoices and contract years:** tab A changes an invoice amount while tab B adds a year (`cyrAddYear`): both stand, and `invoiced` is the lines' total (regression: before, the later save dropped the other). **Legacy:** a job with `invoiced` 5000 and no list; tab A changes its Invoiced to Date line to 6000 and saves (the list made); tab B, which read the job before, adds an invoice: the stored list is A's line at 6000 plus B's invoice, and `invoiced` their total (with B's legacy line read as added, the old 5000 would overwrite A's 6000).
26. **Combined invoices:** a dialog PATCH that meets `Conflict` is handed back to the dialog as `'failed'`, which re-reads and plans again; the queue sends nothing of it again. With the page's base older than the dialog's read, the PATCH carries the dialog's read version and lands on its first try (regression against 2.9 as first written, where it carried the page's base and met `Conflict` on every try); its version is not adopted, and the page's next save meets one `Conflict` and keeps a colleague's change to another field (regression: before, that later whole save wrote the colleague's field back). A covered job that is parked with an unsaved invoice edit is re-sent first; if it cannot land, the write stops with the 'pending' words and the edit is still on the page and in the diff (regression: before, `_invComboAdopt` overwrote it).
27. **Schedule** (regression for each: before, the read failure became a blank schedule, the later save won, hiding did not flush, a second save went out beside the first, and an edit made during a save was lost on a job change): a failed read shows the message and saves nothing; two schedule tabs changing different rows both stand; a row one tab deleted and the other changed stays deleted, with the notice; a template applied with `force` and the base lands, and its re-send after a `Conflict` keeps `force`; hiding the tab sends the waiting save; "Save now" pressed while a save is out sends one more request after the answer, on its version, and both edits are stored once; an edit made while a save is out, then a job change: the edit is saved; a header date blank in the record and a colleague's typed date: the page's autofilled date is never sent over it; four `Conflict`s keep `_csData`, say "Not saved yet", and the retry timer lands it. **Stale base against the wipe check** (regression against rev 3 as first written, where the wipe check ran first): tab B applies a template (`force`), then tab A edits a row: `Conflict`, the re-apply lists A's change to a removed row as not kept, nothing is sent, and no reload line shows; tab B adds 7 rows to a 6-row schedule and tab A adds one: both stand; tab A's first row on a job whose schedule tab B saved meanwhile (A create-only): `Conflict`, re-apply, both stand. **Refused and parked** (N-J10): a wipe refusal clears the edit counter and the timers, shows the reason once, and no flush, retry or job change sends it again, and it raises no leave prompt; with the schedule parked, a job change asks first, Cancel keeps the job open and the retry lands it, and OK lets it go with nothing sent.
28. **Bonus** (regression: before, all three figures were written whole, and a failed change was replaced at the next read): two tabs changing different figures: both stand. A save that meets four `Conflict`s, then a visit to Financials (`_finLoadBonus`) and a G5-style listener read: the person's figure is kept, re-applied onto the read, and lands at the next tick of the retry timer.
29. **Pin below level 3:** the PATCH carries the base; a `Conflict` re-applies and re-sends it.
30. **Archive and restore** (Turf, guard): the page holds the answer's version afterwards, and its next save lands on the first try.
31. **Below level 3** (guard): a re-apply on a redacted copy sends no price, and the stored price stands; no answer the page receives carries one.
32. **Old builds:** builds 2, 3 and 4's `apiPut`, `_doBidItemPut`, `apiPatch`, `_csSaveNow`, `_finFlushBonus`, `_jobRecordChange`, `_invComboPatch` and `_drPutNow`, lifted, against the new server. What old code really shows: `apiPut`, `_doBidItemPut` (build 2 naming no build: the 404 then the whole save's Reload), `apiPatch`, `_finFlushBonus` and `_jobRecordChange` show the reload line, not kept; `_csSaveNow` meets the 401 and calls `logout()` (a stub), nothing is stored in the schedule, and no request follows; `_invComboPatch` returns `'failed'` and the dialog shows the share unsent, with no reason. Requests stay bounded (no loop); the daily-row PUT lands; the index is `listKept` (extends scripts/test-old-page-sql.js and scripts/test-old-page-browser.js).
33. **The same code on every page:** the per-page block is word for word the same on T, P and K apart from the key prefix (test-home-metrics' pattern); the Node suites lift its functions from tracker.html with `scripts/lib/fn-source.js`; `build-kiewit-mansio.js --check` passes.
34. **PR 3 untouched** (guard): the Scheduler-board kind still PATCHes `fct_scheduler_rows` through Mathis and lands.

**T — added in review** (numbered on, so earlier references hold):
35. **Archive race** (regression: before, a copy re-applied onto the archived record was written, 1.4). Server: the re-applied copy (fresh archived record plus a change) PUT at level 3 (J4) and at level 2 with `costFree` (J1) gets 409 `Archived` and the stored record is unchanged; a stale active copy of a job archived since gets `Archived`, not `Conflict`; `_restoreJob`'s restore still lands; Mathis's archive (G5) over an active record still lands. Page: an edit racing a page archive, carried by a whole save, a line PUT and a pin PATCH: nothing is written into the archived record (deep-equal to the record as archived), one "archived since this page read it, so your change was not saved" message per job, and the job is in the archive list.
36. **Redaction round trip** (guard for 2.4's invariant): for level 1 and level 2, a record with every money key (prices under each name, `pctBasis`, year bids, daily-row money), read through `jobForCaller` and saved back unchanged on its version, leaves the stored record byte for byte as it was. A static check pairs every key `redactJob` deletes (api/lib/money-redact.js:244-274) with a keeper that keeps it, so a later redaction cannot land without its keeper.
37. **`renames` on reads:** the GET and `_batch` answers for job keys with `versions=1` carry the division's map at every level, names only (no rate), `{}` with no rename; other keys carry none, and an answer without `versions=1` carries neither the map nor a version.
38. **Lost answer, part by part** (N-J11): the stub stores a whole save and drops its answer. The read settles it: an added invoice and an added change order are stored once; the edit made since is sent on the read's version, and an edit of a field the lost request carried, made after it was sent, keeps the person's newer value with no not-kept line. **Regressions against rev 3's "any part shown" test:** a lost request carrying a status and a note, the stub not storing it, a colleague setting the same status: the note still lands; a lost request whose only part is an added invoice, the stub storing it and a colleague then deleting it: the invoice is not added again, and its line says it may have been saved and deleted. The same request not stored, with no other write since the person added it: added once. A failed read parks the job with `lost` kept, and the retry's read settles it.
39. **Refused once:** `Archived` on a line PUT, then three polls each moving the index `_ts`: exactly one request, one message, the job filed in the archive. A money refusal (a level 3 moved down), a `Reload` and a 409 `Refused`: one request each, the message as not saved, the job replaced at the next read, no re-send by any poll or retry. A stub that answers `Conflict` while its record keeps the version the page sent on: one request, one GET, one message, no re-send (N-J7).
40. **Replay versus a newer change:** a change parked at 10:00 (stub clock), Mathis sets the same field at 10:03, the retry at 10:04: Mathis's value stands, with the not-kept line. **A slow request** (regression against rev 3's one-minute window): the person sets status at 10:00:00, the stub holds the request, Mathis sets status at 10:00:30 and lands, the request meets `Conflict` at 10:00:35: Mathis's value stands, with the not-kept line. A re-apply where the colleague's save landed before the person's change: the page's value.
41. **Leave prompt** (no journal): an unload with a whole save waiting asks to confirm; a stub that answers Stay lets the cycle finish, and the change lands; with edit X out and edit Y waiting, Stay lands both, nothing listed as not kept. With nothing waiting, out or parked, the page leaves without asking.
42. **Reads adopt by order:** a jobs read sent before a save and answered after it landed, with the pre-save copy: the job keeps the saved copy and base, and the next read takes the record.
43. **Creates' base:** a job created on the page, then edited, its create answer lost: the read settles the create as landed and only the edit is sent. A W8 recovery create that meets `Conflict` re-applies the edits made since the create, and none when there are none.
44. **`pctBasis` at level 3:** a level 2 tab's save gives a priced line a `pctBasis`; a level 3 tab that read the line before changes its quantity: after the re-apply and save the line has no `pctBasis` (the level 3 edit's rule, tracker.html:18618). A level 2 re-apply never sends one.
45. **Renamed machine:** a tab removes `Cat 315` from `assigned_equipment` and from a planner day; the rename pass renames it to `Cat 315 Excavator - 1234`; the tab's save meets `Conflict`; the renamed machine is removed from the stored record in both places.
46. **One save out per cycle:** an archive asked for while a `Conflict` cycle is between its read and its re-send waits for the re-send to land, and the archived record carries the change.

**T — added in the second review, rewritten in the final pass** (numbered on):
47. **Signed out and signing out** (regression: before, a 401 on a job save showed "kept locally" and the next jobs read replaced the change): a whole save answered 401 marks the job signed out, its line says the change was not saved and to make it again after signing in (never "kept"), no retry or poll re-sends it, and a jobs read re-applies onto it. `logout()` (from the next read's 401) leaves with no PR 4 prompt, also with another job parked, and writes the sign-in note naming both jobs. The same for a line PUT and a schedule save; a bonus save answered 401 says the figures were not saved. **Sign Out** with a parked job asks in the page; Cancel stays signed in and the retry lands it. **No stranded sign-out** (N-J15): a stub daily-row prompt answered Stay during `logout()`: 2 s later `_loggingOut` is clear and Sign Out runs again. **`switchDivision`:** with a Stay, `fct_division` is still stored; after `pagehide` it is removed.
48. **Old schedule tabs and the sign-in note** (scripts/test-old-page-sql.js and a small index.html suite): a schedule PUT from builds 2, 3 and 4, and from a request naming no build, gets 401 with the `Reload` body and `Set-Cookie: fct_signout_note=old-page` (Max-Age 900, Path /, SameSite Lax, Secure), an `[old-page]` log line, and nothing stored; a job or bonus PUT from the same builds gets 409 `Reload` and no cookie; build 5 lands with no cookie. index.html shows the note once from the cookie, and once from `localStorage['fct_signout_note']`, then neither again.

**T — added in the final pass** (numbered on):
49. **Messages** (N-J6): job A is parked, then job B is refused, then the out-of-date line shows, then job C's re-apply drops a change: all four lines are readable at once; B's line stays after A lands, and A's line goes when A lands; closing one line closes only that one.
50. **`missAnswer` on an unchanged version** (N-J7, server): a miss with the version still the base gets 409 `Refused`, never `Conflict`, on J1, J3, J4, J5, the PATCH and bid-items, each made to miss by a condition the read does not show (for the PATCH and bid-items, a stored value that is not an object, which today answers 404, api/data/[key].js:1173-1191 and api/bid-items.js:324-339; for J1, J3, J4 and J5, the statement stubbed to miss with nothing changed); one request each, nothing written.

**Existing suites G1b changes** (G1a changes none), each only in how it gets or sends the version, never by weakening an assertion:
- scripts/test-job-archive-sql.js (146-152, 347-352 send `baseUpdatedAt` on job keys): read `version` from the GET (`versions=1`) and send `baseVersion`; one case asserts that `baseUpdatedAt` on a job key now gets 400.
- scripts/test-job-archive-browser.js and scripts/test-job-save-races.js: their stub or server hands out versions.
- scripts/test-job-money-keep-sql.js, as merged (1.5): the handler list (head:737-738) and the `data/[key]` pin (head:749-757) are unchanged in G1; the invoke runs (head:766-783) read the version first and send `baseVersion`, and still expect the price refusal's 409 `Reload` at level 2 and the landing at level 3; "Mathis never sends costFree" stays. Its saves send `baseVersion` without `versions=1`, so its exact answers (224, 309, 763, 765, 767) stand as written; scripts/test-bid-items-endpoint.js and scripts/test-job-redaction-sql.js likewise.
- scripts/test-money-pages-browser.js:484: build 4 becomes build 5.
- scripts/test-old-page-browser.js:486-495 and scripts/test-r15-old-tabs-browser.js: "a level 3 tab of build 3 is taken" becomes refused; build 4 is old at every level.
- scripts/test-old-page-sql.js: the same, and the schedule (401) and bonus gate.
- Every other suite that writes a job record, a schedule or a bonus key through a handler, found with `grep -l "fct_project_\|fct_paving_project_\|fct_kiewit_project_\|fct_mansio_project_\|conschedule_\|fin_settings" scripts/test-*.js | xargs grep -l "PUT\|PATCH\|bid-items"` (63 files at ref-m2, some only seeding by SQL): each is run, one at a time, in G1a unchanged and in G1b with the version it read sent on each save through a handler. The commit messages list them.

**Browser check before merging** (G1b; two real tabs, on T, P, K and Mansio, as scripts/test-old-page-browser.js runs pages):
- a clash on different fields, and on the same field;
- a line deleted in one tab and edited in the other;
- typing in an Info box while a re-apply lands;
- a parked save and its retry, with the tab shown and with it minimised;
- closing a tab with a save waiting: the "Leave site?" prompt; Stay lets it land;
- two messages in a row (a parked job, then another job's refusal): both stay readable;
- a job archived in one tab while the other edits it: one "not saved" message, the job in the archive;
- the out-of-date line on a build-4 tab;
- the planner open while a colleague saves a day;
- a schedule's failed read, and a schedule clash, including a template applied in one tab while the other edits a row (`Conflict` and re-apply, never the reload line);
- a session that expires with a change waiting: the not-saved line, the sign-out with no "Leave site?", and the sign-in page's note;
- Sign Out with a parked change: the question in the page;
- a build-4 tab's schedule save: the tab is signed out and the sign-in page says why; its unsent daily row is sent by the next page.

### G2 — Job fields, home year, Projection Planner

#### job.edit.fields (`job.fields`, family `job`, records `'job'`)

- **Pages (T, P, K; Mansio regenerated), moved here from G1** (section 11, S-S10): the `'job'` owed read and `FCT_RECORDS_LISTENS` `'job'` (2.9), in the per-page block, whose identity test runs again; `build-kiewit-mansio.js --check`. It ships with the first `{kind:'job'}` message, so it is tested end to end here.
- **H:** `data/[key]` PATCH `{fields, baseVersion}` on `fct_project_<id>` (`fct_paving_project_`, `fct_kiewit_project_`, `fct_mansio_project_`).
  - **Mathis-only per-key level check** (`req.mathis` an own property, versioned job keys only), from a new shared table `api/lib/job-field-tiers.js` (below), which the kinds' policies read too, so a card's policy and the handler cannot drift. A key not in the table answers 403 to Mathis.
  - **`bumpJobIndex(sql, co, division, opts)`**, Mathis only, job records only: after a landed write, the division index's `_ts` becomes `GREATEST(now_ms, old_ts + 1)` in one statement, as bid-items step 2 does (api/bid-items.js:341-353). G5 extends it to refile a job archived or restored.
  - The answer carries `version`; the kind reads it for `afterPrint`.

**The per-key tier table** (`api/lib/job-field-tiers.js`):

| Key | Divisions | Levels |
|---|---|---|
| `project-name`, `job-number`, `status`, `contract-type`, `contract-value`, `contract-amount`, `revised-amount`, `retention`, `contract-days`, `start-date`, `end-date`, `sqft`, `address`, `city-state`, `scope`, `notes`, `client`, `gc`, `pm`, `super`, `estimator`, `client-contact`, `prevailing_wage`, `exclude-from-executive`, `exclude-from-scheduler`, `assigned_employees`, `assigned_equipment` | all | level2+ (D1, decided) |
| `site` | turf | as above |
| `home-year` | turf | level3/admin |
| `home-year` | paving | level2+ |
| `invoices`, `invoiced` (only together) | all | level2+ |
| `invoiceCombosGone` | turf | level2+ |
| `contract-years` | turf | level2+ |
| `ppSchedule` | all | level2+ |
| `bidItems`, `dailyRows`, `archived`, `archivedAt`, anything else | — | refused |

The same file holds `CONSCHEDULE_TIERS` (G6): Turf level3, admin and platform; Kiewit and Mansio level2+; Paving none. Turf sales is not in it: the page gives sales the tab (tracker.html:5363), but the construction schedule is one of the ungated Turf inputs where Mathis follows the documented tier (actions/PLAN.md:670, decision 6 at 2102: level 2 and up edit), sales is view-only on every endpoint that asks (api/lib/auth.js:550-564), and Turf level 2 has no tab. The stricter of page and tier leaves level 3, admin and platform.

- **P:**
  - `job-field-tiers` for each field on the card, all four divisions;
  - level2+ (D1, decided: Mathis follows the documented tier where the page's ungated boxes are looser);
  - sales refused everywhere (no Info tab; Kiewit has no sales grant);
  - not on an archived job ("Restore it first"), and not on a deleted one.
- **C:**
  - Job (name, number), Division, and one row per changed field, before → after;
  - assignments show "Added: …; Removed: …" (names only, never rates);
  - Afterwards: "Every open job page shows it within a minute; Undo for 24 hours while no one changes these fields."
  - On a status changed to Complete, Afterwards also says (D6, by tier):
    - level3/admin/platform: "Cost Tracking rows for its bid lines are not marked Complete by this: mark them in Cost Tracking."
    - level2: "Cost Tracking rows for its bid lines are not marked Complete by this; a level 3 can mark them." Cost Tracking is not their tab, and `updateProjectField` marks rows only on a change of status (tracker.html:18392).
  - Readers per the tier table.
- **D:** none (no delete).
- **F:** `printOf({id, deleted, archived, archivedAt, fields: pick(stored, cardFieldKeys)})`.
- **U:** inverse `job.fields` with the before values, on its own fresh base; `undoCheck` on `afterPrint`; at its own tier (the same table).
- **Multi:** yes, max 25 jobs, the same field set on each (e.g. "mark these five jobs Complete"); `multi.noun` "jobs"; items in one division; each item its own PATCH with its own base; all or nothing per PR 3 G6's compensation.
- **R:** the Mathis `_ts` bump plus `fct-records {kind:'job', division, ids}`.
  - An open current page reads the job at its next owed read or poll (2.9), never under the cursor.
  - If it had an unsaved edit, its save meets `Conflict` and re-applies: only what the person changed is put on Mathis's change. A field both changed takes the person's value only where their change was made after Mathis's write, by elapsed times (the record's age by the database's clock against how long ago the person made the change); otherwise Mathis's value stands and the person is told (D16, 2.10 rule 8).

#### job.edit.homeYear (`job.homeYear`, family `job`)

- **H:** as above, field `home-year` (`'YYYY'` or `''`).
- **P:** Turf level3/admin (Home tab); Paving level2+; Kiewit/Mansio refused ("Kiewit's Home has no year to pick").
- **C:** Job, Division, Home year before → after. Readers per the tier table (`readerSees` via `mathis-context.tabVisible('home')`).
- **D:** none.
- **F:** `printOf({id, deleted, archived, 'home-year', status})`.
- **U:** set back.
- **Multi:** yes (the page's bulk `_homeYearsSet(ids, year)`, tracker.html:7714), max 25.
- **R:** as job.fields.

#### job.ppSchedule (`job.planner`, family `planner`)

- **H:** PATCH `{fields: {ppSchedule: <the stored ppSchedule with the one day set>}, baseVersion}`.
  - Built from Mathis's read at that version, so other lines and days are kept as stored.
  - "Clear a day" writes the blank entry `_ppDayData` makes (tracker.html:45100: `{employees:[], equipment:[], crew:{}, halfDay:false, noWork:false, noWorkReason:'', notes:''}`). It never deletes the key; no page deletes a planner day either.
- **P:**
  - level2+ on all three divisions (canEdit since C3);
  - level1 and sales refused ("the Schedule is view-only at your level");
  - the bid line must exist on the job.
- **C:** Job, Bid line (cost code / sub code), Date, Employees (names), Equipment (names), Half day / No work plus reason, Notes. No rate, hours cost or projected cost at any tier.
- **D:** none. Clearing a day is an edit.
- **F:** `printOf({id, line exists, day: stored.ppSchedule?.[k]?.[date] ?? null})`.
- **U:** set the day back to its before entry, or remove the key if it had none.
- **Multi:** no in PR 4 (a range fill is the page's `_ppAutoFill`).
- **R:** as job.fields. The planner's page half is in G1 (2.11, W1). So:
  - a current planner re-copies the job when it is read, and saves only the days the person touched (hard) plus filled days the record lacks (soft);
  - a planner open since before Mathis set a day the job did not have: its filled day for that date is soft, so Mathis's day stands (D12);
  - a day the person typed on that date takes the person's value where it was typed after Mathis's write, else Mathis's stands with the not-kept line (D16, 2.10 rule 8).

**Group T, specific:**
- **the owed read** (moved from G1 T22): a Daily Tracking box focused while a `{kind:'job'}` message arrives: the read waits for `focusout`, and the row's PUT goes to the same row id (guard); a message for an unknown id, or one saying `created`, is owed; while `_projSavesPending()`, the read retries every 2 s for up to 30 s, then leaves it to the poll; and the browser check of typing in a Daily Tracking box while a `job` message arrives, on T, P, K and Mansio;
- level1 Turf with D1 at level2+ is refused while the page box is open to them (documents D1);
- the status Complete Afterwards line at level3 and at level2;
- assignments never carry a rate (S10 lists);
- the current planner open while Mathis sets a day (absent before, so auto-filled in the planner), then a click on another day: Mathis's day stands; the same with the day typed by the person after Mathis's write: the person's value; typed before it (and sent after it, or parked): Mathis's, with the notice;
- a home-year Kiewit refusal;
- head's money guard (head:scripts/test-job-money-keep-sql.js:749-757, as merged) pins Mathis's `data/[key]` use to the Scheduler board's key; this commit widens it, by name, to the job kinds' PATCH on job record keys, and keeps "Mathis never sends costFree". It is not deleted.

### G3 — Invoices, combined invoices, contract by year

#### job.invoices: edit, add, delete (`job.invoice`, `job.invoice.delete`, family `invoice`)

- **H:** PATCH `{fields: {invoices, invoiced}, baseVersion}`.
  - Built from the stored lines as the page does. A job with no `invoices` list takes its `invoiced` figure in as the first line (`_invOwn`, id `INV_LEGACY_ID`), with `invoiced` = the new total (`_invSync`, tracker.html:21584).
  - Lines are `{id, date, amount, number, note}`.
- **P:** level2+ on all three divisions; never a combined share (`line.combo`: "change it in the Combined invoice dialog, or ask me to change the combined invoice"); not on an archived job.
- **C:** Job, Invoice (number), Date, Amount, Note (before → after), and Invoiced to Date before → after. On a job with only an Invoiced to Date figure, the card also says: "Its Invoiced to Date figure becomes an invoice line with no date." Readers per the tier table.
- **D:** delete is red, with the typed chain (number → amount → date → `INVOICE`). Deletes are never multi.
- **F:** `printOf({id, deleted, archived, line: stored line or null, legacy: stored.invoices ? null : stored.invoiced})`. After an add: the added line as stored, plus its predecessor's id (T6).
- **U:**
  - edit: set back;
  - add: inverse `job.invoice.delete` (its own typed card, level2+);
  - delete: re-add the same line, same id, same position, one press;
  - the first change on a job that had only an Invoiced to Date figure (F `legacy` not null): `undoAction` (2.13) restores the record exactly (`invoices` absent, `invoiced` as the string it was, e.g. `5000.50` not `5000.5`). An add's Undo of this kind deletes, so it is its own typed card.
- **Multi:** edits only (e.g. "date these three invoices 12/31"); never add or delete.
- **R:** as job.fields. An open page's unsaved invoice edit re-applies by line id (2.10): Mathis's line values stand where the person did not change them; a line Mathis deleted stays deleted; a line Mathis added stays; `invoiced` is worked out again.

#### job.invoices.combined: create, edit, delete (`job.invoiceCombo`, `job.invoiceCombo.delete`, Turf)

- **H:** one PATCH per job, each with its own `baseVersion` from Mathis's read, `archivedAs` never set (Mathis refuses archived coverage), planned by a server port of the page's planner.
  - The port goes in `api/lib/invoice-combos.js`: `_invComboShares`, `_invComboContract`, `_invComboOf`, `_invComboState`, `_invComboAfter`/`_invComboSame`, and the save and delete plans without the dialog's session parts (`st.wrote`, lost answers).
  - Parity test: lift the page functions from tracker.html and compare plans on fixtures (shares to the cent, credits, hand amounts, a split `from`, gone marks).
- **P:** Turf level2+; every covered job active ("It covers an archived job: change it in its dialog on the Projects tab"); 2-25 jobs.
- **C:** Invoice (number), Date, Total, Shared by (contract / by hand), and one row per job: Job, Share before → after; the contract figures used for weights (visible at level1/level2); Afterwards: "Each job's Invoiced to Date changes by its share; all or nothing."
- **D:** delete is red, typed number, else total, else `INVOICE`. Never multi.
- **F:** per job `printOf({id, archived, share line, combo copy {rev, at}, gone mark for cid})`; the card's print is the list of these. (A combined invoice copy's own `rev`, `_invComboAfter`, is the page's key with its own meaning; PR 4 reads it, never writes it except through the ported plan.)
- **U:** create's inverse is delete (a typed card); edit's inverse sets the copy back (a new `rev`); delete has no Undo in PR 4 (`noUndoNote`: "Make it again in the Combined invoice dialog").
- **Multi:** the kind is itself multi-job: all or nothing; a `Conflict` on any job makes the card stale, and the jobs already written are put back by their inverse PATCHes, each on a fresh base.
- **R:** each job gets the `_ts` bump plus `fct-records 'job'` with all ids.

#### job.contractSplit (`job.contractYears`, Turf)

- **H:** PATCH `{fields: {'contract-years': next}, baseVersion}`, or the `remove: ['contract-years']` knob where the page deletes the key (`cyrClear`, the last `cyrDropYear`). With `req.mathis`, S6's 403 below level 3 (api/data/[key].js:403) is replaced by `keepYears(merged, stored, storedBid)` (api/lib/job-money-keep.js:265): each year's bid is worked out from the stored prices, at every tier, so a card never carries a bid in.
  - Supported actions:
    - **start a split** with years the user names: `{rest: <the year named as the rest, else the last named>, years: [{year, amount as typed or ''}]}`, the shape `cyrSplit` (tracker.html:24026) writes below level 3, with the user's years;
    - set a year's amount (`cyrSet`, 24056);
    - add an earlier year, a later year, or a given year (`cyrAddYear` 24073, `cyrAddYearAt` 24093);
    - drop a year (`cyrDropYear`, 24108);
    - all in one year (`cyrClear`, 24124).
  - Not supported: "Split by cost" (`cyrByCost`, 24042) and level 3's prefilled `cyrSplit` (section 4).
  - The call body is built from the server's own unredacted read; cards come from `cardFields`.
- **P:**
  - Turf level2+;
  - a contract figure (revised, contract amount or contract value);
  - start: no `contract-years` yet, and at least two distinct four-digit years named;
  - set, add and drop: a split the page can read (`_cyrOf`, tracker.html:23862, and `splitParts`, api/lib/job-money-keep.js:227, both non-null). An unreadable split offers only clear, as the page does;
  - set: the year is listed and is not the rest; add at: a four-digit year not listed and not the rest; drop: a listed year that is not the rest; clear: the key is present.
- **C:**
  - level1/level2 readers and level2 cards: Year, Contract part before → after, Share %, the rest year;
  - level3/admin: also Bid budget per year, as `keepYears` will work it out;
  - never Cost or Contract − Cost;
  - Afterwards: "Home counts the parts in their years once the job is in progress." Dropping a year names the amount that moves to the rest year.
- **D:** none. Dropping a year is an edit.
- **F:** `printOf({id, archived, cy: canonical(stored['contract-years']) ?? null, contract figures})`, canonical meaning without bids, so a level 3's bid budget change alone does not stale a level 2 card.
- **U:** `undoAction` (2.13): every path the action changed, and the key itself, goes back exactly, with the year bids as stored before. `keepYears` would otherwise work them out again from the current budget, and a level 3 sees Bid Budget per year.
- **Multi:** no.
- **R:** as job.fields. An open page's unsaved split edit re-applies by year (2.10); a year's `bid` is the server's (`keepYears`), so a level 2 copy that has none sends none, and the server keeps them.

**Group T, specific:**
- the combined planner parity suite;
- a legacy job (`invoiced` and no `invoices`): Mathis adds an invoice; an open current page with an unsaved Info edit saves; both stand, with the full Invoiced to Date; Mathis's Undo then restores `invoices` absent and the original `invoiced` string;
- a combined invoice covering an archived job is refused;
- a combined invoice whose third job meets `Conflict`: the card is stale and the first two jobs are put back;
- a level2 contract-split card has no bid column, and the stored year bids equal `keepYears`';
- a level 3 contract-split Undo restores each year's stored `bid` exactly, after the bid budget changed between the action and the Undo;
- a level2 start with named years: its card, and its stored shape equal to the page's level 2 `cyrSplit` output for the same years;
- set on an unreadable split is refused.

### G4 — Bid lines

All through `/api/bid-items` (2.7), never the PATCH, always with `baseVersion`. Turf: level2+, cost-free below level 3. Paving, Kiewit and Mansio: level3/admin. The exception is Mark Complete, level2+ everywhere.

**bid-items additions in this commit:**
- **`invoke.js` HANDLERS gains `'bid-items'`** (2.13), and head's money guard's handler list (head:scripts/test-job-money-keep-sql.js:737-738, as merged) gains it in the same commit.
- **`add: true`** (any caller): insert-only. 409 `Exists` if the id is held. Position: after the line named by **`after`** (an id), else after the last stored line with the same cost code (`addBidSubCode`, tracker.html:19986), else at the end. Below level 3 a sent price is refused with a new refusal, 'add-priced' (api/lib/job-money-keep.js REFUSALS, 548): 403, "Only level 3 or admin can add a line with a price, so it was not added." ('insert-priced' speaks of a job with no record.)
- **`req.mathis.bidLine === 'remove'`:** takes the line out by id on the base. Below level 3 a priced line is refused (403, the page's `removeBidItem` rule, tracker.html:18591); not from an archived or deleted job (409, as step 1); the Turf mirror deletes its `bid_items` row; steps 4-6 are skipped (no codes are renamed).
- **The Mark Complete allowance** (Mathis only): where the sent line differs from the stored line in `is_complete` alone, the line may be marked by whoever the Schedule tab lets mark it (canEdit, level2+ in every division), even where `mayEditBid` is false (Paving, Kiewit and Mansio level 2). S6 keeps codes and quantities only, not `is_complete`.
- Mathis sends the whole stored line with the named fields set, from its read at that version. The base makes that safe: nothing changed since the read, or the write is refused.

#### bid.line.edit (`bid.line`, family `bid-line`): includes Plan / Day and dates

- **H:** PUT `/api/bid-items?id&projectId&projectKey` `{bidItem: <stored line with the named fields set>, baseVersion, ts}`.
- **P:**
  - `mayEditBid` through `levelIn`;
  - fields: `sub_code`, `unit`, `quantity`, `unit_cost`, `start_date`, `target_date`, `planned_rate` (never `cost_code` or `description`: section 4);
  - `unit_cost` only at `mayPriceBid` (level3/admin);
  - below level 3 a priced line's `sub_code` and `unit` are refused ("Only level 3 or admin can change a priced line's codes or unit");
  - `planned_rate` a number ≥ 0 or null (`_bidPlanRateValue`).
- **C:** level2 (Turf): Job, Cost code, Sub code, Unit, Quantity, Start, Target, Plan / Day, Complete; level3/admin: also Unit cost and Line total (qty × unit cost); readers below the Bid Items view: the Schedule-tab rows only.
- **D:** none.
- **F:** `printOf({id, line: pick(line, card fields), priced: hasPrice(line)})`. The priced flag is in the projection, so a price added since stales a level2 code change.
- **U:** set back (inverse at its own tier; a level3 price change's Undo is level3).
- **Multi:** yes, max 25, edits only.
- **Quick edit** is this kind's multi form at level3/admin: one sub code across jobs, quantity and/or unit cost. A job without the line is refused on the card ("<job> has no <sub code> line: add it first"). The page's quick edit adds it; Mathis does not (D10). The quick edit page half is in G1.
- **R:** step 2's `_ts` bump plus `fct-records 'job'`. An open page's unsaved line edit re-applies onto Mathis's line (2.10): fields the person did not change keep Mathis's values.

#### bid.line.add (`bid.line.add`)

- **H:** bid-items `{bidItem: {id: <new>, cost_code, sub_code, unit, quantity, unit_cost?}, add: true, baseVersion}`. Placed after the last line with that cost code, else at the end. A new cost code is allowed: the page reaches it by adding a line and renaming its section.
- **P:** as edit. Below level 3 the card carries no price; a sent price gets 'add-priced'. A line with the same cost code and sub code already on the job is refused (duplicate).
- **C:** as edit's rows, without before; the line total at level3/admin only.
- **D:** none.
- **F:** before: `printOf({id, line id absent, same codes absent})`. `afterPrint`: the added line as stored, plus its predecessor's id.
- **U:** inverse `bid.line.remove` (its own typed card). A level2 creator holds it only for an unpriced line, which is what level2 makes.
- **Multi:** no.
- **R:** as edit. An open page's whole save re-applies onto the job with the line: the line stays (it is not in that page's diff).

#### bid.line.remove (`bid.line.remove`)

- **H:** bid-items with the `bidLine: 'remove'` knob and `baseVersion`.
- **P:** as edit; below level 3 a priced line is refused.
- **C:** Job, Cost code, Sub code, Quantity, Change orders (count), Complete; level3/admin: Unit cost, Line total; Afterwards: "Its daily entries stay on the job, shown off-bid; its purchase orders keep their codes."
- **D:** red; typed chain (sub code → cost code → `LINE <position>`). Never multi.
- **F:** `printOf({id, line})`, the whole line including the priced flag.
- **U:** re-add with `add` and `after: <its old predecessor's id>`, same id, one press.
- **R:** as edit. An open page's unsaved change to the removed line is dropped and the person told (D5); its whole save does not bring the line back.

#### bid.changeOrders (`bid.co`, `bid.co.delete`)

- **H:** bid-items `{bidItem: {…stored, change_orders: next}, baseVersion}`, where `next` adds `{id, date, qty_delta, note}` or removes one by id.
- **P:** as edit (Bid Items view tiers).
- **C:** Job, Sub code, Date, Qty Δ, Note, Effective quantity before → after. Quantities only, so the same at level2 and level3. Readers below the Bid Items view see Bid Qty before → after only.
- **D:** removing a change order is red; typed: its date and Qty Δ as shown. Never multi.
- **F:** `printOf({id, line id, change_orders})`. After an add: the added order as stored, plus its predecessor's id.
- **U:** add's inverse is the delete card; delete's inverse re-adds it, one press.
- **R:** as edit (change orders re-apply by id, 2.10).

#### bid.markComplete (`bid.complete`)

- **H:** bid-items `{bidItem: {…stored, is_complete}, baseVersion}` (the Mathis allowance).
- **P:** level2+ on all three divisions (canEdit; Schedule tab); level1 and sales refused.
- **C:** Job, Sub code, Complete before → after. Afterwards: "Its projected cost becomes what it cost" at level3/admin only; level2 gets "Marked complete on the Schedule tab".
- **D:** none.
- **F:** `printOf({id, line id, is_complete})`.
- **U:** toggle back.
- **Multi:** yes, max 25 (several sub codes, or several jobs).
- **R:** as edit.

**Group T, specific:**
- level2 Turf price refusal; level2 priced-line code refusal; level2 priced-line remove refusal;
- Paving level2 Mark Complete through the allowance; the same body without `req.mathis` refused; the allowance refused where anything besides `is_complete` differs;
- quick edit with a missing line;
- a tab that edited a quantity `'10'` through its line save; Mathis sets 12; the tab saves a notes change: 12 stands (canonical comparison, 2.10);
- `add` against a held id (Exists); the add position with and without `after`; 'add-priced' below level 3 with its text;
- remove, then an open page's unsaved edit of that line: dropped with the notice, the line not back;
- Undo of remove restores the position;
- 'add-priced' and the `keepBid` refusal messages surface as the card's failure text.

### G5 — Create, archive and restore; bonus settings

#### job.create (`job.create`, family `job`)

- **H:** `data/[key]` PUT `fct_project_<newId>` `{value, create: true}`, Mathis only, one statement that creates the record and lists the job:

  ```
  WITH rec AS (INSERT INTO app_data (key,value,updated_at) VALUES ($rk,$v,clock_timestamp())
               ON CONFLICT (key) DO NOTHING RETURNING key, <version text> AS version),
       idx AS (INSERT INTO app_data (key,value,updated_at)
               SELECT $ik, jsonb_build_object('ids',jsonb_build_array($id),'archived','[]'::jsonb,'_ts',$now), NOW()
               WHERE EXISTS (SELECT 1 FROM rec)
               ON CONFLICT (key) DO UPDATE SET value = <append $id to ids (an array-form index converted to {ids,_ts}),
                                                       _ts = GREATEST($now, old_ts+1)>, updated_at = NOW()
               WHERE NOT COALESCE(app_data.value->'ids', app_data.value) @> jsonb_build_array($id)
               RETURNING 1)
  SELECT (SELECT version FROM rec) AS version, (SELECT count(*) FROM idx) AS listed
  ```

  - Row locks serialise it against any other index write, so two creates cannot lose each other.
  - No row made answers 409 `{error:'Exists'}`, also for a key holding `null` (a deleted job). Mathis generates the id, so a retry lands on `Exists` and `landed()` reads the record.
  - Afterwards: `syncForKey` (the Turf normalized row).
  - The value is the page's `addProject` template (tracker.html:17610) with the card's fields set.
- **P:** level3/admin in the division, all four ("+ Add Project"); sales, level1 and level2 refused.
- **C:** Job name, Job number, Status, Contract type, Client, GC, PM, Superintendent, Estimator, Start / End, Contract value. Afterwards: "Listed on every job page within a minute." Readers per the tier table.
- **D:** none.
- **F:** none needed (insert-only). Preflight checks that no job in the division has the same job number ("Job 24-118 already exists: <name>").
- **U:** none in PR 4. `noUndoNote`: "To remove it, delete it on the Projects tab (typed name)" (D8: job delete is PR 8).
- **Multi:** no.
- **R:** the index's `ids` and `_ts` change in the same statement, plus `fct-records {kind:'job', division, ids, created: true}`. The confirming tab reads the jobs at once (2.9), so its next index save lists the new job. Another browser's current tab could save its index before its next poll; that drops the id until any page's recovery pass puts it back at its next load, as for a job a colleague makes today.

#### job.archive / job.restore (Turf)

- **H:**
  - `data/[key]` PUT of the record Mathis read (server-side, unredacted, level3/admin only) with `{archived: true, archivedAt, archivedBy}` (or `{archived: false, restoredAt, restoredBy}`) and `baseVersion`, as `_jobRecordChange` does.
  - **The Mathis whole-PUT gate** (`req.mathis`, job records): needs `mayPriceBid` (level 3 or admin in the division), and the record may differ from the stored one only in `archived`, `archivedAt`, `archivedBy`, `restoredAt` and `restoredBy` (compared canonically). Otherwise 403. The handler itself lets a level 2 whole save archive a job (the archive-name rule writes it); only the page hides the archive below level 3.
  - Then `bumpJobIndex` files the id (`ids − id`, `archived + id`, or the reverse) with the `_ts` bump.
- **P:** Turf level3/admin; archive refused while the job carries a combined-invoice share or deleted-invoice marks ("Archive it on the Projects tab: its combined invoices need the archive dialog"); restore only of an archived job.
- **C:** Job, Division, State Active → Archived (or back). Afterwards, level3/admin readers only: "Off every job list; its rates still count in Cost Tracking."
- **D:** none (reversible).
- **F:** `printOf({id, deleted, archived, archivedAt, restoredAt, combos: hasShares || hasGoneMarks})`.
- **U:** archive ↔ restore, 24 h, while unchanged.
- **Multi:** no.
- **R:** the index refile plus `_ts`; `fct-records 'job'`. An open current page's unsaved edit is answered 409 `Archived` at once: the whole PUT by `missAnswer`'s order (the archive before the version, 2.8), the line PUT by bid-items (2.7), the pin PATCH by the PATCH (2.6). The page files the job in the archive, shows once that the change was not saved, and sends nothing more (2.9). A page that meets `Conflict` first never re-applies onto the archived record (2.10 rule 0), and the server would refuse such a copy anyway (2.5). After a Mathis restore, a copy from before the archive is answered `Archived` ("restored since"), as today. Old builds cannot save.

#### financials.bonusSettings (`fin.bonus`, family `bonus`)

- **H:** `data/[key]` PUT of the division's key `{overhead, target, share}` (each 0-100) with `baseVersion`.
- **P:** level3/admin (Financials; LEVEL3_ONLY on the server). The key must have been saved once: with none, the card says "Open Financials once to save the percentages".
- **C:** level3/admin only: Overhead %, Target %, Share % before → after. Readers below level 3 see nothing (`readerSees` false).
- **D:** none.
- **F:** `printOf(_finCleanBonus(stored))` (port).
- **U:** set back.
- **Multi:** no.
- **R:** `fct-records {kind:'fin-settings', division}`. The Financials page listener calls `_finLoadBonus()` (tracker.html:36333), which already waits for a pending save. Other computers read it on their next visit to the tab. A Financials tab with a save waiting meets `Conflict` and re-applies only the figures its person changed (2.11, W13).

**Group T, specific:**
- create race (two creates at once, both listed);
- a create retry lands on `Exists`, and `landed()` finds it;
- same-tab create, then an edit of another job in that tab: the new id is still in the index;
- a duplicate job number is refused;
- archive refused with combined shares;
- a Mathis whole PUT at level 2, or one changing a field beyond the archive fields, gets 403;
- a stale tab cannot write into a Mathis archive: its whole save, line save and pin are each answered 409 `Archived`, the stored record is deep-equal to the record as Mathis archived it (not only still archived), and the page shows one message and files the job in the archive;
- bonus below level 3 refused; the page listener; a Financials tab with a waiting save keeps Mathis's other figures.

### G6 — Construction schedule

#### conschedule.edit (`cs.row`, `cs.row.add`, `cs.row.delete`, `cs.header`; family `conschedule`)

- **H:**
  - `data/[key]` PUT `fct_conschedule_<job>` (`fct_kiewit_conschedule_`, `fct_mansio_conschedule_`) of the stored blob with the one change, plus `baseVersion`.
  - Mathis-only handler gate: `CONSCHEDULE_TIERS` (job-field-tiers.js), the table the policy reads. Today the data handler checks only division access for these keys.
  - The wipe guard runs for every schedule save whose version matches, after the version check (2.5 step 4); a moved version is `Conflict`, the card's stale state. The kind removes at most one row per write.
  - Row fields Mathis edits: `start`, `end`, `duration`, `sched`, `status`, `pct`, `priority`, `code`, `subcode`, `description`, `deliverable`, `offField`. A row's `kind` is chosen on add only. Never `deps` (section 4).
  - Status set to Complete with `pct` 0 or blank also sets `pct` to 100, as `_csEdit` does (tracker.html:48211).
- **P:**
  - `CONSCHEDULE_TIERS`: Turf level3, admin and platform (sales and level1/level2 refused, D2); Kiewit and Mansio level2+; Paving refused;
  - the job must be an active job in that division (its record exists, is not null and is not archived), checked at preview and at Confirm; the page picks only from `projectsList` (`_csPickJob`, tracker.html:48195; kiewit-pinetree.html:34751);
  - the job must have a saved schedule, otherwise "Open the job's Construction Schedule once to start it".
- **C:**
  - Job, Row (code, description, kind), Start, End, Duration, Status, % complete, Same time / sched, Priority, Deliverable, Off-field, Sub code (before → after);
  - when Status goes to Complete from 0%, a "% complete 0 → 100" row;
  - header edits: Heading, Project title, PM, Company, Date;
  - no money at any tier;
  - Afterwards, only to tiers that see the Bid Items view: "Bid lines whose tasks are all Complete read as complete on the bid"; on a Sub code change: "This task now counts toward <sub code>'s completion on the bid (and no longer toward <old>'s)".
- **D:** row delete is red; typed chain (description → code → `ROW <position>`). Never multi.
- **F:** `printOf({key, job: {exists, archived, deleted}, row: stored row or null, prev row id (for add), header fields on the card})`. After an add: the added row as stored, plus its predecessor's id.
- **U:** edit: set back; add: the delete card; delete: re-add at its position, one press.
- **Multi:** edits only (e.g. "mark these four tasks Complete"), max 25 rows of one schedule.
- **R:**
  - `fct-records {kind:'conschedule', division, ids:[job]}`.
  - **Listener on Turf and Kiewit (Mansio regenerated):** when `_csProjId` is the job, read the schedule with a checked GET (keeping the version) into a temporary value, never through `_csLoadJob`.
    - On success, run the load steps (W18: header defaults and cleanups), then replace `_csData`, take the new base and redraw, only when the edit counter says nothing is waiting or out and no schedule box has the focus (else wait for `focusout`, then check again). Where something is waiting, the waiting save meets `Conflict` and re-applies (2.11, W18).
    - On failure, keep `_csData`; the next message or a job pick reads again.
  - `_loadBidCsCompletion(id)` for the bid badges. `FCT_RECORDS_LISTENS` gains `'conschedule'`.
  - A schedule tab on another computer never reads again by itself, but its next save meets `Conflict` and re-applies onto Mathis's rows (G1).

**Group T, specific:**
- a save from a schedule tab open since before the change keeps Mathis's status and drops nothing;
- Turf sales, level1 and level2 refused, Kiewit level2 allowed, by the policy and by the handler gate, one case each;
- an archived job's schedule refused;
- the wipe guard runs for a Mathis write, and is not tripped by a one-row delete;
- Status Complete from 0% stores pct 100, and the card shows it (T3);
- the listener: a failed re-read keeps `_csData`; a schedule with a save waiting or out (by the edit counter, including an edit made while a save was out) is not replaced;
- the browser check of the schedule listener.

---

## 4. Excluded, with reasons

- **Copy Bid** (`showBidCopy`, tracker.html:20870; `commitBidCopy`, 21041; the plan listed it as Turf level2's create): it copies priced lines, and the cost-free view removes it. Templates and copies go with PR 5. Its page save is versioned in G1 like any save.
- **Job delete** (`_deleteJobEverywhere`, tracker.html:17736; `_deleteArchivedJob`, 18012): PR 8 by the plan; job.create's Undo waits for it.
- **Bulk and CSV imports** (Procore import `commitProcoreImport`, tracker.html:20571; CSV and bid imports): the owner said not from chat.
- **Bid PDF, XLSX and email; the construction schedule email:** sending email is not from chat; the exports are reads.
- **Construction schedule templates** (`fct_conschedule_templates`): templates are PR 5. Not versioned (2.3).
- **The cost-filled contract splits** ("Split by cost" `cyrByCost`, tracker.html:24042, and level 3's prefilled first split in `cyrSplit`, 24026): they fill each year from daily entries' costs. With S11 that money is not sent below level 3, and a server port would have to reproduce `_drHistoryIn` and `_cyrByCost`. Mathis starts a split from years the user names and offers set, add, drop and clear. The owner's rule is that a split is keyed by hand, never made automatically.
- **Cost code renames and section deletes** (`updateBidGroupCode`, tracker.html:19954; `removeBidGroup`, 19940): a cost code is renamed only for a whole section, moving its measured quantity (`bid-group-measures`) with it, and a section is deleted with all its lines. One is a write across many lines plus a record key; the other is a multi-line delete, and deletes are never multi.
- **A line's description:** no page edits it.
- **Construction schedule row moves and dependencies** (`_csMoveRow`, tracker.html:48264; a row's `deps`): a move by chat names rows by position, which the card cannot show against the schedule the person sees; dependencies are drawn links. Both stay on the page. (A page's own move re-applies by the order rule, 2.10.)
- **Changes to an archived job** (its invoice shares through `archivedAs`): the page's archive dialog only; Mathis offers restore.
- **Combined invoices covering an archived job:** the page's dialog only.
- **Quick edit adding missing lines:** the multi card is edits only (PR 3 G6 rule); ask for an add per job.
- **Status Complete marking Cost Tracking rows Complete:** this side effect of `updateProjectField` is not run by Mathis, and the card says so, by tier (D6).
- **Pin a job** (`togglePin`, tracker.html:17590): not in the catalog. Its page save is versioned in G1.
- **Bid to Procurement** (`sendBidToProcurement`, tracker.html:28509): not in the PR 4 catalog; Procurement rows are PR 3's.
- **Page internals that write jobs** (`_jobSaveResent` 17846, the recovery creates in `loadProjects` 10377-10558, the daily-row move 10739-10757): not actions. G1 versions them like any save (2.11).

---

## 5. Changed since the plan

1. Pages do not send a base on whole job saves (only archive, restore, the archived-job delete, the PO list and the supplier add do), the PUT's check is not atomic, and `_batch` returns no stamp. The plan's "already honoured" premise is false. PR 4 adds a version check to every job save by every writer, with a page that re-applies on a clash, and raises the page build so older tabs reload.
2. The "payment-plan schedule" is the Projection Planner (`ppSchedule`). Since C3 (build 3) it is canEdit (level2+); sales lost it.
3. Mark Complete is canEdit (level2+) since C3. Paving/Kiewit level2 mark complete through the whole save, but `/api/bid-items` refuses them (`BID_EDIT_LEVELS`, api/lib/auth.js:496), hence the Mathis-only `is_complete` allowance.
4. The archive question was answered by the archive-name rule (409 Archived in the write's own statement). That rule writes a copy re-applied onto the archived record ("archived, as it stands", 1.4), so under rev 3 it needs code, not only tests: `missAnswer` answers `Archived` before `Conflict`, a whole save over an archived record lands only as its restore, and the page never re-applies onto a record whose archive fields moved (2.5, 2.8, 2.10 rule 0).
5. Line add/remove and change orders go through the whole save on the page, not `/api/bid-items`. Mathis uses bid-items with `add`, `after` and the `bidLine` knob.
6. S6 refuses the PATCH of `bidItems`, `dailyRows` and `contract-years` below level 3. Mathis's contract split below level 3 needs the `keepYears` allowance; bid lines never use the PATCH.
7. Build 4 exists (S8, built at m2: `MIN_PAGE_REV` 4 below level 3, `MIN_PAGE_REV_PRICING` 3). PR 4 raises both to 5 (D15).
8. G7 (the floating panel) is on head (head:tracker.html:41817-41821 exempts it from `_isEditing`), not on m2. The merged pages must keep it.
9. Planned rate (Plan / Day) is an ordinary bid-line field through bid-items: folded into bid.line.edit.
10. Contract split and combined invoices are Turf only; home years Turf and Paving; the construction schedule Turf and Kiewit/Mansio; bonus settings on all; archive and restore Turf only.
11. Turf's construction schedule tab is sales plus level3/admin (Turf level2 does not have it); Kiewit's is level2+. Mathis follows the documented tier for this ungated Turf input, so Turf sales does not edit it through Mathis (D2).
12. The construction schedule saves with a bare `fetch` PUT, has no page-build gate, takes a failed read for a blank schedule, does not flush on hide, and shows no reason on failure (W18). G1 fixes each.
13. Quick edit adds missing lines on the page; Mathis's form edits existing lines only.
14. `/api/bid-items` already bumps the index `_ts`; the PATCH does not, and answers no version.
15. The server files Turf's index by each record's archived flag on index saves. Archive and restore by Mathis refile in the `_ts` bump.
16. Mathis must never whole-PUT a job for a caller below level 3 (S9's redacted reads; S6's 'price' refusals). Only archive and restore (level3/admin) use the whole PUT, and a Mathis-only gate holds it to them.
17. `/api/bid-items` appends a line it does not find, so a stale line save brought back a deleted line. The version check closes it for every line deleted by anyone.
18. `/api/bid-items` stores the normalized line and drops unknown keys; the page keeps the strings it typed. The re-apply compares canonically (`'10'` equals 10).
19. Two page writers put separately held copies into the job (the planner's `_pp.schedule`, quick edit's pre-filled boxes). Both stop writing what the person did not touch (G1), or the re-apply would take a held old value for the person's change.
20. The planner never deletes a day; clearing one empties its fields. An open planner fills every absent future weekday and saves the filled days; G1 marks those soft (D12).
21. A cost code is renamed on the page only for a whole section, and no page edits a line's description. Mathis edits neither.
22. Below level 3 the page's first contract split has blank amounts, from years `_cyrYears` picks. Mathis starts one from years the user names.
23. The PR 3 owed-records read already waits for the focus to leave and for the tab to show. The job read joins it, because the Daily Tracking handler writes by array index.
24. `req.mathis` is set wherever a kind passes knobs, so every PR 4 rule keyed on it is also keyed on the record type.
25. A refused job save is lost at the next read of the jobs on every build today (`loadProjects` replaces it), while the banner says it was kept. G1 keeps a change that can still be saved on the page (parked and retried while the page is open) and says plainly, once, that a refused one was not saved.
26. Build 2 tabs (opened 2026-12-04 until build 3 is deployed) read no floor header, so they are never shown the out-of-date line; and every old build shows a refused schedule save as "Save failed — kept in this tab" (2.12, D21).
27. The pushed PR 3 head is 7d25a13, four commits past 73f77f9; PR 4 is built on it (1.5).

---

## 6. Owner decisions (with recommendations)

**Decided in the final pass (2026-12-19), under the owner's standing rules and promises (a)-(d) of "Protect all job edits":** D1, D2, D16, D18, D19, D21 and D22, with D5 refined and D4 reworded to match. Where a decision changes what the owner was told, section 11 says so in plain words. The rest stand as recommended.

- **D1 (plan decision 6): level 1 and the ungated Info boxes. Decided: level 2 and up.** The pages let level 1 type into every Info field (`updateProjectField`, tracker.html:18392, has no check), though each page's header comment calls level 1 view-only.
  - Mathis offers job-field edits from level 2 up, like every other job edit on the page (invoices, home years, planner, Mark Complete, contract split). This follows the owner-approved rule that Mathis follows the documented tier where a page is looser (actions/PLAN.md:670, decision 6 at 2102). The page's boxes are looked at separately.
  - A multi-job card from chat would multiply what looks like an oversight. Stricter than the page is allowed; looser is not.
- **D2 (plan decision 10): the construction schedule at level 1, and Turf sales. Decided: Turf level 3, admin and platform; Kiewit and Mansio level 2 and up; not sales, not level 1.**
  - Not level 1 anywhere: the owner's "schedule open to level 1" is the Schedule tab (view-only). Not Turf sales: the Turf page gives sales the Construction tab (tracker.html:5363), but the plan's rule for the ungated Turf inputs is that Mathis follows the documented tier (decision 6, actions/PLAN.md:2102), sales is view-only on every endpoint that asks (api/lib/auth.js:550-564), and the owner's rule is "sales sees job identity only" (actions3/spec.md:72).
  - Sales readers see job identity only on every PR 4 card (T2).
  - Widening it (a Turf salesman editing the construction schedule through Mathis and seeing the rows of tabs his page has) would need the owner's word, since it widens both rules.
- **D3: open tabs holding an old copy of a job. Decided 2026-12-19: "Protect all job edits" (Update 2 for everyone).**
  - A version check on every job save by every writer, pages and Mathis.
  - Tabs opened before the update get a one-time "out of date, reload" message through the existing page-build raise (a construction-schedule save signs the old tab out instead, with the reason on the sign-in page: D21).
  - Current pages re-apply the person's change on a clash (re-read, put the change on the fresh copy, save again), so neither the person's change nor a colleague's newer work is lost.
  - Rejected: rev 2's claims merge.
- **D4: how long a protection lasts. Changed.** Rev 2's claim lifetimes are gone: the version check has no expiry. What replaces the question is how long a current page keeps trying.
  - **Recommend:** four tries in a row on one change, then a message that names the job, the change kept on the page, and a retry every minute (the block's own timer, hidden tab or not) until it lands. The browser asks before the page is closed while one is parked (D19). A retried change keeps a newer stored value on a field both changed (D16).
- **D5: an edit to something a colleague (or Mathis) deleted, and a delete of something a colleague changed. Refined in the final pass (N-J12).**
  - An edit to a deleted line, invoice, change order or schedule row is dropped and the person is told ("deleted stays deleted").
  - A delete of an entry a colleague changed deletes it where the delete was made after the colleague's change (rule 8's test, 2.10 rule 4); where the colleague's change is the newer, the entry stays with it and the person is told their delete was not saved. So "the later change wins" holds for deletes too, and a delete retried minutes later never removes a colleague's newer work unseen.
  - The alternative is bringing a deleted entry back with the edit.
- **D6: status Complete and Cost Tracking.**
  - **Recommend:** Mathis does not mark Cost Tracking rows Complete. The card says so in words that fit the tier.
  - Doing it means writing `fct_cost_rows`, a whole list outside the version check (Update 2 for lists).
- **D7: combined invoices in PR 4.**
  - **Recommend:** include create, edit and delete for active jobs, through a ported planner with a lifted-function parity suite. If the parity is not exact, ship G3 without them and follow up. Combined delete gets no Undo.
- **D8: Undo for job.create.**
  - **Recommend:** none until PR 8's job delete; the card says how to remove it.
- **D9: bonus settings from chat.**
  - **Recommend:** include, level3/admin only (small, one key, read on every visit, now versioned).
- **D10: quick edit.**
  - **Recommend:** a level3/admin multi-record line edit over existing lines only; missing lines are refused per job.
- **D11: page deletes of bid lines. Settled by D3.** Rev 2 left a page's line delete to Update 3. Under rev 3 a stale whole save can no longer bring a deleted line back (the version check, then the re-apply, which drops the old copy's line). No change to `removeBidItem` is needed.
- **D12: a planner open since before someone set a day the job did not have. Changed.**
  - The open planner has already filled that weekday itself (`_ppAutoFill`) and saves it with its next click; it cannot tell a filled day from a typed one.
  - **Recommend:** the planner marks each filled day it saves as soft, and a soft day is added only where the stored job has none. So a colleague's or Mathis's day stands against a filled one, and a day the person typed takes the person's value where it was typed after the stored job's last write, else the stored one with the not-kept line (D16).
  - The alternatives: port `_ppAutoFill` to the server (it reads the crew history, production rate, holidays and deadlines: not feasible to keep exact); or let the filled day win (the other day silently lost whenever a planner is open).
- **D13: starting a contract split from chat.**
  - **Recommend:** include, Turf level2+, from years the user names (amounts as typed or blank, the rest year the last named).
- **D14: cost code renames, section deletes, schedule row moves and dependencies.**
  - **Recommend:** excluded from PR 4 (section 4).
- **D15 (new): raise the page build to 5 at every level, with a read floor of 3.**
  - Builds 3 and 4 cannot send a version, so they cannot be let save a job at any level once the check is required.
  - **Recommend:** `MIN_PAGE_REV` and `MIN_PAGE_REV_PRICING` both 5, and a new `MIN_READ_REV` of 3 for `oldJobPage`, so builds 3 and 4 still read archived jobs as archived until they reload. Schedules and bonus settings join the gate (D21).
  - The alternative, letting old pages save without a version, is the hole the owner asked to close.
- **D16: the same field changed by two people (or a person and Mathis). Decided: the later change wins, by elapsed times** (promise (c); section 11, S-S2).
  - The database says how long ago the record was last written; the page measures how long ago the person made the change. The page sets the person's value only where the person's change is certainly the more recent; otherwise the stored value stands and the person is told: "<field> on <job> was changed by someone else meanwhile; your value <v> was not saved." A computer clock that is wrong, or is corrected while the page is open, cannot make an older change win (one rare exception, section 8).
  - Why: "later save" is when the re-send lands, not when the change was made. A change made at 10:00 and parked, or sent at 10:00 and slow to arrive, would otherwise overwrite a colleague's or a confirmed Mathis change made at 10:00:30 or 10:03, which the owner's decision ("nor a colleague's newer work is lost") rules out.
  - The cost: the record's last write can be later than the colleague's change to that field (the colleague changed it, then something else after the person's change), so a person's newer value is sometimes not kept, and they are told and type it again. A newer stored change is never overwritten without a word.
  - Not chosen: rev 3's clock-offset range (it went wrong after a clock correction, N-J4); a one-minute window (a change sent late inside the minute overwrites a newer confirmed change with no word to anyone; listed as an owner decision at one point in review, S-C3, and replaced, R2-C2-5); keep the stored value and offer "use mine" (S-S3: breaks "the later change wins"); the later save always wins (S-S4: a parked change can undo newer work, or store a blank over money); asking the person on each clash (a dialog in the middle of typing).
- **D17 (new): Mathis on a clash.**
  - **Recommend:** Mathis writes with the version from its confirm-time read (where `printOf` is compared). A moved version answers the card's existing stale state with a fresh card; Mathis never re-applies or retries by itself. The card the person confirmed is exactly what gets written, or nothing is.
- **D18: the version check on a job delete. Decided: a whole-job delete is not version-checked.**
  - The delete of a whole job (level 3, typed name) asks to delete the job as it now stands, and a check would only make the person confirm again. Its order is unchanged. The archived-job delete keeps its base, as today.
- **D19: closing the page with a change not yet saved. Decided: the browser's leave prompt, and no browser journal** (section 11, S-S1).
  - A request sent as the page closes has nobody left to read its answer. If a colleague saved the job since the page's last read, it meets `Conflict` and the person's last edit would be lost with no message. A change waiting behind a request still out cannot be sent at all.
  - So the browser asks to confirm leaving ("Leave site?") whenever the page has a job, schedule or bonus save to send, one out, or one parked (never while signing out; a deliberate Sign Out asks in the page first). The person who stays lets the save finish; the person who leaves anyway was warned. A change that cannot be saved stays on the screen with a message and is retried every minute while the page is open. A change refused because the session expired is not saved, and both the page and the sign-in page say so.
  - Why no journal: rev 3's second revision kept unsaved changes in the browser and replayed them at the next load. The final pass found it was deleted without a word whenever the browser's storage was full, missed changes from tabs closed after another tab opened, could overwrite a live tab's own edit on replay, and re-sent changes up to days old, the kind of automatic re-send the 2026-12-04 save audit found most dangerous (2.9 "No journal").
  - The cost: a phone may close a background tab without asking. A change whose save failed after the person switched away is then lost without a message, as it is today (section 8). Daily entries keep their own offline log and are not affected.
- **D20 (new): the job index stays unversioned.**
  - **Recommend:** yes. Every daily entry saves it, and the daily paths must not gain a 409. Old pages' index saves already move `_ts` alone, and Mathis's index writes are single statements that never write a list from a copy.
- **D21: schedules and bonus settings join the version check and the page-build gate. Decided: yes; an old tab's construction-schedule save signs it out** (section 11, S-S5).
  - They are job-scoped edits a person or Mathis makes, saved whole from a held copy, and the owner asked for all job edits to be protected.
  - What old pages can do (their code cannot be changed): on builds 2, 3 and 4 a refused schedule save shows only "⚠ Save failed — kept in this tab" for every later edit, but a 401 makes the page sign out (2.5 step 1). So the gate answers an old page's schedule save with 401: the tab goes to the sign-in page at its first schedule save after the update, and the sign-in page says the page was out of date and that change was not saved. One burst of typing is lost per old tab, and the person is told; nothing after it is lost, because the tab is gone. Bonus settings on old tabs show the reload line.
  - Signing out clears the browser's shared sign-in: other tabs of that browser keep saving but stop refreshing until the person signs in again (2.12).
  - Not chosen: rev 3's side row with a restore panel in Manage System (it recorded old copies and colleagues' deleted rows as the old tab's edits, so its one-click restore could undo newer work, S-F2, N-J5); the side row without the panel (S-S6: people retype from a list); a plain 409 (S-S7: every schedule edit on an old tab lost behind a "kept" marker); leaving schedules out of the gate for a week (S-S9: breaks promise (a)).
- **D22: money part 2 and PR 4 on different days. Decided: each is deployed when it is ready.**
  - If m2 deploys first, a level 1 or level 2 person on a build-3 tab sees the reload line twice, on two days. Level 3 and admin see it once. A second reload message is one click. Deploying together gives one message to everyone.

---

## 7. Re-check list (money part 2 is built at ref-m2)

Each item is checked against ref-m2 where it is built, and says what remains to check on the merged branch.

- **R1. page-rev.** At m2: `MIN_PAGE_REV` 4 (api/lib/page-rev.js:108), `MIN_PAGE_REV_PRICING` 3 (112), `isCurrentPage(req, payload, division)` (154-156), `oldJobPage` reading `MIN_PAGE_REV_PRICING` (169). PR 4: both 5, `MIN_READ_REV` 3. `invoke.js` sends `String(MIN_PAGE_REV)` (head:api/lib/mathis-actions/invoke.js:113; m2's copy at api/lib/mathis-actions/invoke.js:70). Check on the merged branch: every PR 4 handler call passes for a level 1/2 Mathis request, and the nine other callers (2.12) are unchanged.
- **R2. S8's page saves** at m2: `apiPut` (tracker.html:5659-5735) with `costFree` and `_bidTakeMarks` (18524); `_doBidItemPut` (11038-11114); the pin PATCH (17590-17607). G1's queue wraps them; check that `_bidTakeMarks` still runs on the answers and that its markers stay out of the diff (2.10 rule 3).
- **R3. S9 `redactJob`** (api/lib/money-redact.js:244-274) and the read markers (api/lib/job-money-keep.js:162, stripped on store by `withoutReadMarkers`, 180). Nothing PR 4 needs lives inside the record; the version is beside it. Check: the `Conflict` answer carries no record; a level 2 copy without year bids re-applies without sending any (G3 T).
- **R4. Keeper answers:** the job PUT answers `weights` (api/data/[key].js:1056-1057) and bid-items `priced` and `weights` (api/bid-items.js:550); `version` goes beside them. Mathis's bid-items result handling must accept them and never show them below level 3.
- **R5.** `/api/projects` loses `unit_cost` below level 3. PR 4 does not read it; confirm no card builder does.
- **R6. S10 lists** redacted below level 3 (`listsForCaller`, api/data/[key].js:214). job.fields assignment choices read names only.
- **R7. S11 daily-row money** is not sent below level 3 (m2's last commit). No PR 4 card builder may read daily money for a level 1/2 card (contract split, bid line, Mark Complete Afterwards).
- **R8.** `keepYears` (api/lib/job-money-keep.js:265) still equals `cyrSet`'s step (tracker.html:24056), and `splitParts` (227) still equals `_homeContractYears`.
- **R9. Keeper refusals** (REFUSALS, api/lib/job-money-keep.js:548-589): 'price', 'priced-line', 'insert-priced' apply to Mathis below level 3 with the same messages, beside the new 'add-priced'. 'busy' (576) can no longer happen on a job record (J1 writes once on the base); 'busy-rows' stays for cost rows.
- **R10.** `FCT_PAGE_REV` lines (tracker.html:4298; paving.html:3708; kiewit-pinetree.html:3534) and the fct-records listeners (head:tracker.html:42230-42291 and twins) merge cleanly. Then `node scripts/build-kiewit-mansio.js` and `--check`.
- **R11.** G7's panel exemption in `_isEditing` (head:tracker.html:41817-41821; head:paving.html:31677; head:kiewit-pinetree.html:28706) survives the merge over m2's (tracker.html:42084-42087), and `FCT_RECORDS_LISTENS` as merged.
- **R12. Every server writer of a versioned key moves `updated_at`.** Grep `fct_project_`, `jobPrefix`, `conschedule` and `fin_settings` writes in `api/` at build time. At m2:
  - data PUT and PATCH, and bid-items step 1: PR 4's own, with the GREATEST stamp;
  - api/lib/equipment-rename.js (1560, 1600, 1678): `NOW()`; `renameForSave` renames a sent copy first. `NOW()` is the start of the writer's transaction, so its stamp can be earlier than a write committed before it: the version still moves (it differs), but version texts are not always in time order, which is why reads are adopted by order, not by comparing texts (2.9);
  - api/lib/data-backup.js `restoreSql` (316-334): `NOW()`;
  - api/daily-rows.js, api/procurement.js and api/documents.js only read app_data for jobs; api/projects.js writes the jobs table only;
  - any later additions.
- **R13. Rollback order:** G6 to G2, then G1b, then G1a, newest first. G1b alone can be reverted (the pages go back to build 4 with it, and G1a's opt-in server stays, unused); G1a after it. Reverting G1 while a later group stays is not possible: those kinds send `baseVersion`. S6 is reverted only after S8/S9; if it is, the Mathis `contract-years` allowance falls back to the plain merge with `keepYears` (still exported).
- **R14. Equality checks** of lines, invoices or rows on the pages (e.g. `_invComboKey`, tracker.html:23040) are unaffected: the version is never stored inside an object.
- **R15.** The pin PATCH lands on its first try when no other save of the job is out.
- **R16.** S8 item 10 makes `_cyrYears` count entries by hours or quantity. Mathis's start uses named years; confirm the level 2 parity test against m2's `cyrSplit` (tracker.html:24026).
- **R17 (new).** The four job pages changed on both m2 and head (1.5). G1's page half is applied to the merged pages, and test-home-metrics' identity checks and G1's own identity check both pass on them.
- **R18 (review).** The base is 7d25a13, not 73f77f9 (1.5): money part 2 rebased onto it; scripts/test-job-money-keep-sql.js merged by 1.5's rule (head's handler and kind lists, m2's level checks); intent.js and the card-wording rules of 62eb4e0 re-read from that head before G2.
- **R19 (review).** The archive conditions are word for word the same in J1, J3 and J4 after the change (2.5), and the rule "a whole save over an archived record lands only as its restore" is tested on all three branches (G1 T35).
- **R20 (second review; dropped in the final pass).** Rule 8 no longer reads a `Date` header: the age comes from the database (2.2, 2.10; section 11, S-S2).
- **R21 (second review; dropped in the final pass).** No Web Locks: there is no journal (2.9; section 11, S-S1).
- **R22 (final pass).** On the merged branch, the reads that carry `versions=1` return `age` from `clock_timestamp()` in the same statement that reads the version (one database clock reading per read), and no answer without `versions=1` changes (G1a's list of exact-answer suites passes unchanged).
- **R23 (final pass).** On a preview deploy, a build-4 page's schedule save gets the 401, its bare `fetch` (tracker.html:48154-48158, default credentials, same origin) stores the `fct_signout_note` cookie, the old page signs out, and index.html shows the note once. A build-5 page's sign-out note through `localStorage` shows the same way.

---

## 8. Build notes

- **New files:**
  - `api/lib/job-version.js` (G1a)
  - `scripts/test-job-version-sql.js` (G1a, its requirement cases in G1b); scripts/test-job-save-races.js, scripts/test-old-page-sql.js and scripts/test-old-page-browser.js extended (G1b)
  - `api/lib/job-field-tiers.js` (G2, with `CONSCHEDULE_TIERS`)
  - `api/lib/invoice-combos.js` (G3)
  - kinds modules `kinds/jobs.js` (G2/G5), `kinds/invoices.js` (G3), `kinds/bid-lines.js` (G4), `kinds/fin-settings.js` (G5), `kinds/conschedule.js` (G6), registered in `kinds/index.js` MODULES
  - families in `intent.js`; tools in `registry.js`
- **Changed shared code:** api/lib/page-rev.js (floors, `MIN_READ_REV`, `refuseOldSchedule`; G1b); api/data/[key].js (versions, ages and `renames` on request, the conditional writes, the archive conditions, a schedule's version check ahead of its wipe check, `missAnswer`; G1a, and the requirement and the gate in G1b); index.html (the one-time sign-in note, G1b); api/lib/job-money-keep.js REFUSALS gains 'add-priced'; invoke.js (the comment on knobs in G1a, `'bid-items'` in HANDLERS in G4); kinds/common.js `runCall` passes knobs.
- **The per-page block** is word for word the same on T, P and K apart from the key prefix, with a test as test-home-metrics has, and holds the pure re-apply functions too (no shared .js file: 2.9). Mansio is regenerated, never edited.
- **Unchanged rules:**
  - no schema change, and no new row kind in app_data (so nothing for `neon-schema.sql`, and nothing for the deploy's `run-schema.js` step);
  - no new npm packages; @neondatabase/serverless 0.10.4 and @anthropic-ai/sdk 0.39.0 untouched;
  - no Anthropic API calls in tests; no production database;
  - every request body stays far under the 4.5 MB cap (the page sends one copy, never two).
- **Every PR 4 card** uses existing block types, so no console capability is added. A console that does not draw action cards is offered none of these tools, and old widget copies stay without change tools.
- **New 409s on page paths:** `Conflict` on job, schedule and bonus saves from current pages, which re-apply it themselves; `Refused` where a write missed with the version unchanged (shown once, never retried); and `Reload` to tabs older than build 5. **One new 401:** a schedule save from a tab older than build 5, which that tab answers by signing out (2.5 step 1). Nothing new on the daily-row paths.
- **New in the browser:** the message list, the retry timer, `performance.now()` beside `Date.now()` for rule 8's elapsed times, one localStorage key written only at a sign-out (`fct_signout_note`, outside the job-list prefix that `_fctSetMakingRoom` clears, tracker.html:4357-4366) and one short-lived cookie set by the server (`fct_signout_note`). No Web Locks, no `Date` header, and no journal.

**Risks accepted** (each named where it is decided):
- **Old tabs and the construction schedule** (2.12, D21): an old tab is signed out at its first schedule save after the update, and that one burst of edits is lost; the sign-in page says so. Other tabs of that browser keep saving but stop refreshing until the person signs in. A person who answers Stay to one of the old page's other leave prompts during that sign-out (daily rows, purchase orders, CRM, combined invoices; old code that does not look at `_loggingOut`) leaves that old tab stuck, its schedule marker at "Saving…" and its later schedule edits unsaved, until it is closed.
- **A phone that discards a background tab** (D19, no journal): a job-record change whose save failed or met a clash after the person switched away, or a parked change, is lost with the tab. A parked change has already shown its message; a failure after switching away has not, so that change is lost without a word, as every failed job save is today (1.3). It needs a job-record edit on a phone (the Info tab, Kiewit's construction schedule) plus a bad connection or a clash at that moment. Daily entries, the main phone work, keep their own offline log (tracker.html:4536-4709) and are not affected.
- **A desktop person who answers Leave** at the prompt loses the unsent change, as the browser warned. A browser crash loses a parked change, whose message was already showing.
- **A session that ends mid-edit** loses the change; the page says so, and the sign-in page says so again. A 401 comes only from a missing or expired token or a removed account (api/lib/auth.js:212-236); the token lasts 30 days (api/auth/login.js:159).
- **A lost answer the read cannot settle** (2.9): an entry a lost request added that the read lacks, with a write since the person added it, is not added again and is listed with its fields: it may have landed and been deleted, or not landed. The person adds it again if it is wanted. A landed field a colleague then changed is reported as "changed by someone else meanwhile; your value was not saved", which is true of the stored value though the person's value was briefly saved.
- **Rule 8 errs toward telling the person** (D16): a person's newer value is listed as not kept where the record's last write came after it, even if that write changed another field and the colleague's change to this field was older. The person types it again. A computer clock set forward between the change and the read widens this by the size of the correction.
- **Rule 8's one clock gap** (2.10 rule 8): on some platforms the monotonic clock does not advance while the computer sleeps. A computer that sleeps with a change not yet saved and has its clock set back on waking can understate the change's age by the smaller of the sleep and the correction, so a colleague's change to the same field made within that margin after the person's could be overwritten. It needs a same-field clash, a sleep and a backward correction together.
- **Writers left on `NOW()`** (the rename pass, the restore SQL; R12): they move the version, so the check holds, but their stamps are not always in time order. Reads are adopted by order, never by comparing version texts (2.9). Their age counts from the start of their transaction, so a person's change made while such a long write was running counts as newer than that write, and rule 8 sets the person's value on a field both changed.
- **The leave prompt** shows when someone closes a page within about a second of an edit (D19).
- **Two reload messages** for level 1 and 2 on build 3 if money part 2 deploys first (D22).

---

## 9. Rev 2's review notes, under rev 3

Rev 2's section 9 (spec-rev2.md) lists 36 findings from two critics (S- stale copies, L- levels). Under rev 3:

| Findings | Status under rev 3 |
|---|---|
| S-F2, S-F5, S-F6, S-F8, S-F9, S-F10, S-F14, S-F15, S-F16, L-F3, L-F4 | Answered differently: they were about claims, `_rev` and the merge. The version check is atomic in the write's own statement (2.5), every writer moves `updated_at` (2.3), canonical comparisons and containers live in the page's re-apply (2.10), there is no schema, and the planner's filled days are soft (D12). |
| S-F7, S-F18 | Still hold: a miss with a moved version answers `Conflict`, and `_jobRecordChange` and `_deleteArchivedJob` retry it (tracker.html:17899, 18059). |
| S-F1, S-F13 | Still hold: the `'job'` owed read waits for `focusout` and pending saves, and an unknown id or `created` is owed (2.9). |
| S-F3 | Still holds, moved to G1: the planner and quick edit stop writing held copies (2.11). |
| S-F4, L-F9 | Still hold: a legacy job's first invoice change, and its Undo by `undoAction` (G3). |
| S-F11 | Still holds: `req.mathis` rules apply to versioned keys only; the Scheduler-board guard (G1 T 34). |
| S-F12 | Still holds, moved to G1: the schedule's checked read (W18), and G6's listener. |
| S-F17 | Changed: the wipe check runs on every schedule save whose version matches the stored one, unless `force`; a save on a stale base, or a create-only save over an existing schedule, is answered `Conflict` before it (2.5 step 4, R2-C2-1). |
| L-F1 | Still holds: year bids are the server's; cards from `cardFields`; F print canonical (G3). |
| L-F2 | Answered by 2.10 rule 2 (canonical comparison on the page). |
| L-F5, L-F6, L-F7, L-F8, L-F10, L-F11 to L-F18 | Still hold as rev 2 settled them (the archive gate, `CONSCHEDULE_TIERS`, excluded renames, active jobs only, exact Undo, named-year start, keeper tests, tier tables, 'add-priced', typed chains, `afterPrint`, the knob table, tier-specific Afterwards). L-F11's tests are now J1 tests in G1. `CONSCHEDULE_TIERS` itself changed in rev 3's review: Turf sales is out (D2, D-DS-4 in section 10). |

---

## 10. Rev 3 (2026-12-19): what changed and why

**Why:** the owner chose "Protect all job edits" (D3). Rev 2 protected Mathis's changes from stale tabs, but left two people's tabs overwriting each other and refused saves vanishing at the next read. The owner asked for every job save, by everyone, to be checked, with old tabs told to reload and current pages keeping both people's work.

**What changed:**
- **The version** is `updated_at` to the microsecond, as fixed text, handed out by every read and every save answer (2.2, 2.4). Rev 2's `_rev` is gone: the rename pass and the restore SQL would not move it or would put an old one back, and bid-items drops unknown keys.
- **Every write of a versioned key** is one conditional statement on that version (2.5-2.7). A save with no base can only create. The keepers write once on the base, so their 'busy' 503 is gone for job records. The Conflict answer carries no record.
- **Versioned keys** are job records (bid lines inside them), schedules and bonus settings. The job index and daily rows are not (2.3, D20).
- **Pages:** one request per job; a base copy per job; a re-apply on `Conflict` with field and by-id rules, soft planner days, delete-wins and newer-change-wins by the server's clock; four tries, then a parked change with a banner and a retry each minute; `loadProjects` re-applies instead of replacing unsaved changes; the browser asks before leaving with a change still unsent (2.9-2.11).
- **Writers fixed in passing:** the planner and quick edit write only what the person touched; `_syncINVRowField` no longer saves the whole job; `saveProjects` is deleted; the schedule gets a checked read, a version, a flush on hide and a reason on failure; the bonus settings get a version; a bid line's refused save now marks the job failed (2.11).
- **The build raise:** both floors to 5 at every level, a read floor of 3, and the gate on schedule and bonus keys (2.12, D15, D21). Section 2.12 lists what builds 2, 3 and 4 do on every path.
- **Mathis** writes with the version from its preflight; a moved version is the stale card (2.13, D17). Its knobs lose `claims`, `stamp` and the bid-line `restore`; Undo of a removed line is `add` with `after`.
- **Groups:** G1 is now the whole version check with its page half and the build raise. The planner and quick-edit page halves moved into G1 from G2 and G4. `job-field-tiers.js` and `bumpJobIndex` moved from G1 to G2, where the first kind uses them.
- **Decisions:** D3 decided; D4 changed to the retry rule; D5 generalised (a delete wins either way); D11 settled; D12 replaced by soft days; D15-D22 added.
- **Line numbers** are now ref-m2's (rev 2 cited ref-r15 and head), with head's where they differ (1.5).
- **After review (same day):** see 10.1. In short: the archive rule needed code, not only tests; a lost answer, a parked replay, a refused save, a page closed mid-save, the schedule's own save loop, bonus and combined-invoice edge cases, legacy invoices, `pctBasis`, renamed machines, opaque bid lines, creates and read ordering each got a rule; Turf sales lost the Mathis schedule grant; old tabs' schedule loss is stated plainly with a side row to recover from; `job-sync.js` became part of each page's block; the existing suites G1 changes are listed; and PR 4 is built on 7d25a13.
- **After the second review (same day):** see the R2-C2 rows of 10.1. A schedule save's version is checked before its wipe check, so a current tab behind a colleague's template or added rows re-applies instead of being told to reload; the journal keeps the copy of a request still out and is kept per open page (Web Locks), so neither an edit waiting behind that request nor a second tab's replay loses a change; a 401 holds the change for after sign-in, and the leave prompt stays quiet while signing out; rule 8 compares the person's change with the record's last write by the server's clock instead of a one-minute window; the side row records refused schedule edits row by row and field by field, and a company admin restores them with one click in Manage System; T11's bonus row matches LEVEL3_ONLY; and the combined invoice PATCH carries the dialog's read version and is never re-sent by the queue.
- **After the final pass (same day):** section 11. The journal, the clock-offset range, the side row with its restore panel and the leave prompt's sign-in exemption are gone; rule 8 compares elapsed times; G1 is two commits; and the findings of the journal critic are applied or made moot. Where section 11 and the R2-C2 rows of 10.1 differ, section 11 stands.

**What was dropped, and why:**
- the `record_claims` table, its two schema statements and their schema test: the version check needs no table;
- `api/lib/record-claims.js` and `mergeClaims`, with born and gone claims and line tombstones: the page's re-apply takes their place for everyone, not only after Mathis;
- `_rev` on records, lines, invoices, years, planner days and rows: `updated_at` is the version;
- the `gone` and `kept` answers: a stale save now gets `Conflict` and the page re-applies;
- the born-day rule: replaced by soft planner days;
- "no refusal and no page-rev bump": the owner chose to refuse old tabs once;
- `rev` on `_invComboPatch`: it sends `baseVersion`;
- bid-items `fields` and the `restore` knob: with a version, Mathis sends the whole line it read, and an Undo of a remove is `add` with `after`;
- the `claims` and `stamp` knobs: nothing to record;
- T8's "merged and answered 200": old builds are refused;
- the optional `baseUpdatedAt` on a Mathis-only PATCH, and Mathis's retry on `Conflict`: the version is required for all, and a clash is the stale card;
- claim lifetimes (rev 2's D4).

### 10.1 Review of rev 3: each finding, checked against the code

Two critics reviewed rev 3 (S- the stale-copy review, D- the deploy and design review), then a second critic reviewed the revision (R2-C2-, the last eight rows). Each finding was checked against ref-m2 (and head, and git history where it says so) for this revision. "Held" says whether the finding is true of the code and the spec as it then stood. Where a later row changes what an earlier row did (R2-C2-5 replaces S-C3's one-minute window; R2-C2-6 replaces S-C15's newest-body side row), the later row stands, and section 11 (the final pass) stands over both: it drops the journal (S-C5, R2-C2-2, R2-C2-3, R2-C2-4), the clock-offset range (R2-C2-5's mechanism, not its rule) and the side row with its panel (S-C15, R2-C2-6). The words "owner decision" in rows S-C3 and S-C5 meant a change to a decision recommended to the owner, not an answer the owner gave; section 6 now records which decisions are decided and on what ground (S-F4).

| Id | Held | What changed |
|---|---|---|
| S-C1 | Yes. The archive conditions write a copy with `archived: true` and the stored `archivedAt` (api/data/[key].js:915-922, 977-984, 995-1002); rev 3 answered a moved version `Conflict` before weighing the rule and had no rule for archive fields in the re-apply. Probe re-run on `a4s_r3fix_test` (dropped): re-applied copy 200 and written at level 3 and through J1; pre-archive copy and PATCH 409 Archived. | 1.4 rewritten; 2.5 the archive conditions for versioned saves (whole save over an archived record only as its restore) and J1's order; 2.8 `missAnswer` weighs the archive against the sent copy before the version; 2.10 rule 0 (no re-apply onto a deleted record or one whose archive fields moved); 2.9 Conflict, Archived and loadProjects paths; G5 R and test (stored record unchanged); G1 T35; section 5 item 4; R19. |
| S-C2 | Yes. A version is adopted only from an ok answer (rev 3 2.9), a network failure or 5xx parked, and each retry re-applied diff(old base, page); rule 4's "only possible for a year" was false (`INV_LEGACY_ID`, tracker.html:21529, made by `_invOwn`, 21578-21581). Compare `_jobRecordChange`'s lost answer (17889-17893) and `_invComboWrite`'s (23263-23336). | 2.9 "On each answer": the lost-answer read (none of the change shown: not landed; any shown: landed, base = read, re-apply diff(sent, page), the rest listed as not kept; read failed: park with `lost`); 2.10 rule 4 (an added key fresh already has is merged, never inserted twice); W6; G1 T38; risks list. |
| S-C3 | Yes. Rev 3 rule 8 set the page's value whenever the re-send landed, and parked jobs replay every minute (rev 3 2.9 "Parked"), so a 10:00 change replayed at 10:04 overwrote a 10:03 change. | D16 refined (owner decision): the person's value only within a minute and not parked, else fresh's value with the not-kept line; `since` in the queue; 2.1, 2.10 rule 8, 2.9 Parked; G2 R lines and tests; T8, T17, T23, G1 T40. |
| S-C4 | Yes, all five parts: `_csSaveNow` has no guard for a save out (tracker.html:48149-48164); `_csAutofillHeader` fills an empty date with today (46975-46982) and the cleanups run on load (48183-48190); `_csDirty = !r.ok` (48160) clears dirty with an edit still in the timer, and `_csChangeJob` then nulls `_csData` (48204-48208); rev 3 said nothing after four Conflicts or about `force` on a re-send. | W18 rewritten: load steps then base, one save out, an edit counter, adoption rule, park after four Conflicts with the indicator and journal, `force` kept on re-send; G6 listener reads the counter; G1 T27; G6 test. |
| S-C5 | Yes. Rev 3 prompted only with a request out or a job parked; a request sent as the page closes has nobody to read a `Conflict` (the flush, tracker.html:10975-11015); a discarded phone tab sends no `beforeunload`. | D19 changed (owner decision): prompt whenever any job, schedule or bonus save is to be sent, out, or parked; plus a journal in localStorage replayed at the next load (2.9 "The journal"); G1 T20, T41; risks list. |
| S-C6 | Yes. `_finLoadBonus` replaces `finBonus` when no timer and no save is out (tracker.html:36333-36360); `_finFlushBonus` sends only while its timer is set (36382-36389); twins paving.html:27674, kiewit-pinetree.html:24672. | W13: a base, an unsaved mark, re-apply onto each read while marked, poll-tick retry, leave prompt; G1 T28. |
| S-C7 | Yes. Level 3 edits delete `pctBasis` (tracker.html:18618, 18696, 18705, 20592, 21078; P and K twins); `weighedLine` reads it (api/lib/money-redact.js:125-148); a level 3 whole save stores what it sends (api/data/[key].js:988-1004). | 2.10 rule 3 exception at level 3/admin: a line whose quantity or change orders the person changed loses `pctBasis` in the result (any `pctBasis`, not only one the base had, as the page's own edit drops it unconditionally); G1 T44. |
| S-C8 | Yes. `_invComboAdopt` overwrites the three keys (tracker.html:23053-23063); `_invComboWrite` flushes only timers and saves out (23243-23252); parked jobs are neither. | W17: a parked or failed covered job is re-sent first, else the new 'pending' stop; `_invComboAdopt` re-applies the person's own diff of those keys onto the server's copy; G1 T26. |
| S-C9 | Yes. `_invLines` reads a legacy job as one line `invoiced-to-date` (tracker.html:21552-21557) and `_invOwn` stores it (21578-21581); P 16164/16190, K 13313/13339. | 2.10 rule 4: invoices compared in the legacy view on base, page and fresh, and a fresh with no list takes its legacy view first; G1 T25 legacy two-tab case. |
| S-C10 | Yes. `renameForSave` renames sent copies (api/data/[key].js:579; api/lib/equipment-rename.js:703-727), the rename pass rewrites job records (1560, 1600), and a removal of the old name finds only the new one in fresh. | 2.4 `renames` on job reads (names only, from `loadAliasMaps`, 655-669); 2.10 rule 5 translates base and page name sets first (`normName` 115, `translateName` 486 ported, parity test); G1 T37, T45. Chosen over "list it as not kept", which could not tell a rename from a colleague's identical removal. |
| S-C11 | Yes. `_jobSavesSettled` (tracker.html:17821-17837), `_procFlushProjectSaves` (28332-28366) and the combined write's flush (23243-23252) wait only on `_bidSavesOut`; rev 3 did not say a Conflict cycle counts. | 2.9: a request's whole cycle is one entry in `_bidSavesOut[id]` and counts in `_projSavesPending()`; parking ends it; W15; G1 T46. |
| S-C12 | Yes. `_overtaken` looks at what is out when the read lands (tracker.html:10302-10303); a save that landed while the read was out does not drop it. | 2.9 the adoption rule for reads, by order (a base counter), not by comparing version texts, because writers on `NOW()` can stamp earlier than a write committed before them (R12); G1 T42. Differs from the suggested text comparison for that reason. |
| S-C13 | Yes. Rev 3 gave a created job no base copy, and W8-W10's "re-apply nothing" conflicted with the generic Conflict path. | 2.9: a created job's base copy is the copy sent with the create; W6 and W8-W10 re-apply diff(created copy, page); G1 T43. |
| S-C14 | Yes. Stored bids can hold id-less and shared-id lines (api/lib/job-money-keep.js:324-328; api/bid-items.js:255, 265-270). | 2.10 rule 4: such entries are opaque (never changed, removed or re-added by a re-apply; a change to one is listed as not kept); G1 T18. |
| S-C15 | Yes. The old marker reads "Save failed — kept in this tab" (tracker.html:48138; head:tracker.html:48013) on every non-ok answer (48159-48161), so every later schedule edit on an old tab is refused and lost, not one change. | 2.12 table row and closing bullets; D21 states the cost; the side row `<schedule key>~refused` (2.5) for recovery by hand; T8, G1 T11, T32. |
| S-C16 | Yes as an invariant (the critic marked it unconfirmed). At ref-m2 it holds: `redactJob` strips prices, markers, `pctBasis`, year bids and row money (api/lib/money-redact.js:244-274) and J1 keeps each (api/lib/job-money-keep.js:300-420, 265, 180; `_projBlob` sends no rows). Rev 3 relied on it unstated. | 2.4 states it; G1 T36 round trip plus a static pairing, so a later redaction (sales' contract and invoices, in progress) cannot land without its keeper. |
| D-DS-1 | Yes (the same defect as S-C1, found separately, with the line PUT and PATCH refused but the whole save written). | Merged with S-C1. Of D-DS-1's server backstop, the spec takes "a whole save over an archived record lands only as its restore" rather than a new `archivedAs` on whole saves: no current page whole-saves an archived job except to restore it (`saveProject` takes only listed jobs, tracker.html:10898-10899, 11142; `_archiveJob` writes nothing over an archived record, 17951), and `_jobSaveResent` must be refused there, not let through. Rule 0 also covers `restoredAt`, as suggested. |
| D-DS-2 | Yes. Rev 3 said refusals are "not retried" but `loadProjects` re-applied any job whose copy differed from its base, and a refusal never moves the base, so each read (any colleague's save moves the index `_ts`) re-sent the refused change. | 2.9: Deleted drops the job, Archived files it, Reload/403/money refusals/other 4xx mark it refused (no re-send by poll, read or journal; the next read replaces it); each shown once as not saved; loadProjects; G1 T39. |
| D-DS-3 | Yes. Build 2 (ref-m2 `3baf770^`: FCT_PAGE_REV '2' at tracker.html:4298, no `X-FCT-Min-Page-Rev` read in tracker.html or kiewit-pinetree.html, the marker at 47629, Turf sales tabs with 'construction' at 5333) shipped in 6e15508 on 2026-12-04; rev 3's risk note relied on a reload line build 2 never shows; T8/T32 asserted messages old code does not show. | 2.12 (build 2 dated, the W18 row, "Who sees a reload message, and when"), D21 with the cost and the side row and log, section 0 item 5, 2.1, T8 and T32 rewritten to what old code shows, risks list, section 5 item 26. |
| D-DS-4 | Yes. Plan decision 6 (actions/PLAN.md:670, 2102) has Mathis follow the documented tier for the ungated Turf construction schedule; sales is view-only on every endpoint (api/lib/auth.js:550-564); the owner's rule is "sales sees job identity only" (actions3/spec.md:72). No owner decision put Turf sales in. | `CONSCHEDULE_TIERS` Turf level3/admin/platform (G2 table, G6 P); sales refused by policy and handler gate (T1); the sales card column is identity on every kind (table, T2); D2 rewritten with the alternative for the owner. |
| D-DS-5 | Yes. On old code a schedule save with `baseVersion` (unread) is refused as a wipe; only a matched `baseUpdatedAt` skipped the check (api/data/[key].js:626-648, 764). | G1 T9 split into a true regression (matched `baseUpdatedAt`: before 200 and rows gone, after 400 and rows kept) and a guard (`baseVersion` refused as a wipe; `force` lands). |
| D-DS-6 | Yes. test-job-archive-sql.js sends `baseUpdatedAt` on job keys (146-152, 347-352); head's guard pins the handler list (head:scripts/test-job-money-keep-sql.js:737-738), the `data/[key]` use (749-757) and runs invoke without a base (766-783); test-money-pages-browser.js:484 asserts build 4; test-old-page-browser.js:486-495 asserts build 3 taken at level 3; 63 suites write versioned keys. | G1 lists each suite and its change, with the grep for the rest; `'bid-items'` moves into HANDLERS in G4 (2.13, G4), so G1 leaves the handler list alone; G2 widens the `data/[key]` pin by name; the guard is never deleted. |
| D-DS-7 | Yes. `git diff --name-only b5a1c2e..HEAD` in both worktrees shares scripts/test-job-money-keep-sql.js (head:720-783 against m2's 904-939), and 73f77f9..7d25a13 adds 62eb4e0, 4ece2b3, c7266ea, 7d25a13 (intent.js, five kinds files, mathis.js, mathis.html, the PR 3 suites), none in money part 2's files. | References header and 1.5 (the money guard row with its merge rule, the 7d25a13 row with 62eb4e0's card rules, the shared-file list); T7 follows the card rules; R18; section 5 item 27. |
| D-DS-8 | Yes. vercel.json serves `/:path*.js` with `private, max-age=300, stale-while-revalidate=600`; rev 3 tied `job-sync.js?v=5` to the build and said nothing of a failed load. | Took the critic's alternative: no `job-sync.js`; the pure functions live in each page's identity-checked block and the Node tests lift them with scripts/lib/fn-source.js (2.9, 2.10, G1 content, T33, section 8). The code then always matches its page and cannot fail to load on its own. |
| R2-C2-1 | Yes. The wipe check runs on `_loadPrev()` before any write (api/data/[key].js:763-768, `_loadPrev` 589-600) and its refusal is 409 `Reload` (`checkWipe`, api/lib/wipe-guard.js:283-305; `refuseWipe` answers it, 325); the J5 write is at 1005-1011. With `_baseMatched` false for versioned keys, a current tab on a stale base was weighed against the newer stored schedule. Re-ran the critic's probe against ref-m2's `checkWipe`: template then stale edit T 8, K 0, A 3, refused; 7 rows added to 6, then one: T 13, K 6, A 1, refused; create-only after a template: T 8, K 0, A 1, refused. W18 showed that as a refusal and never re-read, against 2.12's "never a reload message" for current pages. | 2.5 step 4: for a schedule key, value and version read together; a stale base (or no base over an existing row) answers `Conflict` before the wipe check; the wipe check runs only on a matching version, against that same value; J5's conditional write guarantees it is the value replaced. Probe `rev3/scratch/r2fix/reapplied-wipe.js` against ref-m2's `checkWipe`: the re-applied copies of cases 2 and 3 (fresh plus the tab's row) pass, and T9's guard (two filled rows emptied, one added, on a matching version) is still refused. 2.8 (schedule and bonus misses are `Conflict`); W18 (a wipe refusal only on the current base); 2.10 rule 11 (a result equal to fresh is not sent); G1 T9 (server regression) and T27 (three page cases); browser check; section 9 S-F17. |
| R2-C2-2 | Yes. The journal held `{v, base, page, at}` and replayed with `sent` = the page copy, so with X out and Y waiting (nothing more can go, 2.9's flush), X landing after the page closed made diff(sent, page) empty and listed Y as changed by someone else. | Journal entries carry `sent` (the out request's copy, or the `lost` copy; `null` when none) and `since`; the flush writes it; replay runs the lost-answer check on diff(base, sent), then re-applies diff(sent, page) if it landed, else diff(base, page); diff(base, page) with no `sent`. G1 T41 (X out, Y waiting, unload, X lands: both stored, nothing listed; and X not landing). |
| R2-C2-3 | Yes. 401 fell under "any other 4xx: refused", so the queue and journal entry were cleared and the next read replaced the change; the token lasts 30 days (api/auth/login.js:159) and a 401 is any missing, expired or unverifiable token or a gone account (api/lib/auth.js:214-234); `apiPut` today says "kept locally" (tracker.html:5728, 5501-5509); reads call `logout()` (5480, 5585), which latches `_loggingOut` and leaves with `location.replace` (4433-4446), firing `beforeunload`; a Stay on a parked job's prompt left the latch set and the page never signed out (4438). The token is read once at load (4284), so the tab cannot save after a 401. | 2.9: 401 is its own case: the job is held for sign-in (journal written at once, nothing sent, session-expired banner with its link, a read re-applies rather than replaces); the leave prompt returns while `_loggingOut` is set and does not count a held, journalled job; replay after sign-in. W13 (bonus: said not saved, no journal), W18 (schedule entry, then `logout()` as today). Section 0; D19; G1 T47; browser check; risks (the existing daily-row prompt can still strand `logout()`, pre-existing). |
| R2-C2-4 | Yes. One journal per browser, entries by job id only, replayed in full by every page load, so a second tab replayed a live tab's parked change and removed its entry, and the first tab's next re-apply under the rule then in force told the person their own older value was "changed by someone else". | Entries by page: a random `pageId` per load (not sessionStorage, which a duplicated tab copies), a Web Lock `fct-page-<pageId>` held for the page's life; a loading page replays only entries whose lock is free, taking them under an exclusive `fct-journal` lock, and waits on each live page's lock to take its entries when that page goes; never a live page's entry. Without Web Locks, a 30 s `beat` and a 5-minute threshold (the critic's 2 minutes is shorter than a hidden tab's throttled timers can allow); a double replay is idempotent through the lost-answer check and rule 4's merge. Section 8 (browser features); G1 T41 two-tab case; browser check. |
| R2-C2-5 | Yes. Rule 8 set the page's value whenever the re-apply came within 60 s of the person's change, whenever the other change was made, so a slow request (or one waiting in the queue) overwrote a newer confirmed Mathis change made inside the minute, with no word; D16 said "the newer change wins". | Took the time comparison. 2.10 rule 8: the page keeps the range of clock offsets that fits every landed version (between its send and answer) and every `Date` header; the person's value is set only where `since` plus the offset's lower bound is later than fresh's version (the record's last write); otherwise fresh stands with the not-kept line. One rule for every re-apply, so "the parked rule" is gone; `since`/`sinceNext` in the queue; the journal stores `since` in server time. 0, 2.1, 2.9, 2.10, W13, W18, G2 R and T, D12, D16 (the window kept as an alternative with its cost), T8, T17, T23, T40 (the slow-request regression), risks. |
| R2-C2-6 | Yes. On builds 2-4 `_csChangeJob` nulls `_csData` and `_csLoadJob` re-reads the server's copy (tracker.html:48204-48208, 48167-48173; head:tracker.html:48057-48061; `3baf770^`:tracker.html:47695-47699), so a later refused body lacked earlier edits and "the newest per person" replaced them; the row was out of `isAllowedKey` (api/data/[key].js:216-229) and restorable only by SQL. A memory note (feedback_simple_steps_or_do_it_for_me) records that the owner wants console work done for them or one click at a time. | Took the restore path, and changed the record: instead of the last 20 bodies, the side row records per person each row's changed fields and each added row (with its predecessor), merged field by field, so edits from any number of sessions survive (20 bodies would be used up by one session of 20 debounced edits). Rows missing from an old copy are not recorded (they may be a colleague's new rows), so old-tab deletes are not recoverable, said in D21 and the release note. G1 ships `api/lib/refused-schedule.js`, `api/company/refused-schedule-edits.js` (company admins, as Data Check, api/company/deleted-came-back.js:77-79) and a Manage System panel (divisions.html beside 2385-2395): list, show before and after, restore with one click as a versioned save. 0, 2.5, 2.12, G1 content and T11, T48, browser check, D21, section 8, risks. |
| R2-C2-7 | Yes. `refuseLevel3` answers 403 `Refused` for `fct_*fin_settings` below level 3 on GET, PUT and PATCH (api/data/[key].js:437-441, 141-146) before the PUT's build gate (526). | T11: bonus PUT from builds 2-4 is 409 `Reload` at level 3 and admin, 403 below level 3 as at m2 (guard); the job PUT, PATCH, bid-items and schedule rows stay "every level". 2.5 step 1 and the 2.12 table's W13 row say the same. |
| R2-C2-8 | Yes. 2.9 sent every queued request on `_jobBase[id].v`, while `_invComboPatch` sends fields planned from the dialog's own `_batch` read (tracker.html:23089-23100, 23008-23024) and the dialog re-reads and plans again itself (`redo`, 23288-23301; `write`, 23309-23321). Built as 2.9 said, a page base behind the dialog's read would meet `Conflict` on every try; a queue re-apply would put the dialog's whole `invoices` list over a newer change. | 2.9 (the exception: the PATCH carries the dialog's read version, waits in the queue for order only, `Conflict` goes back to the dialog as `'failed'`, never re-applied or re-sent by the queue, adoption by the rule); W17 the same; G1 T26 (base behind the dialog's read: lands on the first try). |

---

## 11. Final pass (2026-12-19)

**Why:** the second revision added design no critic had read (the browser journal, rule 8's clock offset, the side row of refused schedule edits with its restore panel, and the leave prompt's exemptions), and G1 had grown to the server, four pages, a company endpoint and a panel. A journal critic (N-) and a simplicity critic (S-) read it. Each finding was checked against the code here (ref-m2 unless prefixed; the critics' probes in `rev3/final-scratch/` were run again: `journal-critic/probe-making-room.js`, `probe-clock.js` and `probe-side-row.js` against ref-m2, and `simplicity/journal-sweep-probe.js` and `durations-probe.js`, each giving the result the critic reported). Each simplification was taken where it keeps promises (a)-(d) and the standing rules and takes risk or size out of G1, which every job save in the company runs through.

**What changed, in short:** no browser journal (S-S1); rule 8 compares elapsed times, with no clock offset (S-S2); an old tab's schedule save signs it out instead of feeding a side row and a restore panel (S-S5); the leave prompt has one exemption (S-S12); G1 is two commits, the first opt-in (S-S8); the `'job'` owed read moves to G2 (S-S10). Applied on their own merits: a message list (N-J6), `Refused` for a miss with the version unchanged (N-J7), a retry timer that runs in a hidden tab (N-J9), the schedule's refusal and parked-job-change rules (N-J10), the lost-answer check part by part (N-J11), deletes weighed by rule 8 and `since` per path (N-J12), and `logout()` and `switchDivision()` that no prompt can strand (N-J15). D1, D2, D16, D18, D19, D21 and D22 are recorded as decided (section 6).

| Id | Held / taken | What changed |
|---|---|---|
| N-J1 | Held. `_fctSetMakingRoom` removes every key starting `fct_projects@` but PROJECTS_KEY (tracker.html:4357-4366; twins paving.html:3754, kiewit-pinetree.html:3580), and the daily-row log calls it on a full storage (4606; also 11924, 11928, 11972, 17372, 31914). The probe, re-run: on all four pages the WAL was stored and `<PROJECTS_KEY>_unsaved` was gone, with no banner. | Moot: there is no journal (S-S1). The one new localStorage key, `fct_signout_note`, is outside the job-list prefix (section 8). |
| N-J2 | Held (2.9 as it stood: entries read once at load; waiting requests only for pages seen then). | Moot (S-S1). No change waits on another tab: each page retries its own parked change while it is open. |
| N-J3 | Held (2.9 replay and 2.10 rule 10 as they stood). | Moot (S-S1): nothing is replayed into a page from outside it. A page's own re-apply always takes `page` = `_projBlob(p)` as it stands. |
| N-J4 | Held. Re-ran `probe-clock.js`: after a 2-minute forward step the range was empty (lo −150, hi −119850) and a change 20 s older won; after two days at 40 ppm the range was empty, lo about 6.5 s high. | Rule 8 rewritten by elapsed times (S-S2), each the larger of the wall-clock and monotonic differences; a negative age keeps the stored value. G1 T17 gains forward and backward steps, drift and a row stamped ahead. The one remaining gap (sleep plus a backward step) is in section 8's risks. |
| N-J5 | Held. Re-ran `probe-side-row.js`: case A recorded colleagues' later changes set back, a deleted row as added and PM set back; case B recorded the failed read's header fill (old code: tracker.html:48174-48178, 46975-46982); case C gave two rows with id `rB`. | Moot: no side row and no panel (S-S5). |
| N-J6 | Held. `_showSaveError` writes one element and each call replaces its text (tracker.html:5501-5519); `_showPageOutOfDate` uses it (5527-5531). | Applied: the message list (2.9 Messages), one line per job and event; parked lines go when that job lands, others when closed; 2.10 rule 11, W13, W18 use it. G1 T49 and a browser check. |
| N-J7 | Held. J1 already treats an unchanged stamp after a miss as a refusal (api/data/[key].js:934); the PATCH and bid-items answer 404 for every other miss (1190; api/bid-items.js:338); 2.8's `missAnswer` answered `Conflict` "otherwise". | Applied: `missAnswer` takes the base and answers 409 `Refused` where the version is unchanged (2.5, 2.6, 2.7, 2.8); the page treats a `Conflict` whose GET shows the version it sent on as refused (2.9); Mathis shows `Refused` as refused (2.13). G1 T39 (page) and T50 (server). |
| N-J8 | Not shown: the critic ran no browser reproduction, and none was run here. | Moot (S-S1): no shared blob is written by several tabs. |
| N-J9 | Held. `_fctPollsSuspended` is true in a hidden tab (tracker.html:5461-5463) and `_pollAll` returns on it (42425); the daily-row log's timer ignores visibility (4691-4700). | Applied: parked jobs, schedules and bonus figures are retried by the block's own 60 s timer, shown or hidden, standing down only when the session is over (2.9 Parked). The parked line says to keep the page open, on a phone on the screen. G1 T21. The heartbeat and late take are moot (S-S1). |
| N-J10 | Held (W18 as it stood: a parked schedule left behind lived only in the journal; nothing cleared the edit counter on a refusal). | Applied without a journal: `_csChangeJob` asks before letting a parked schedule go (Cancel keeps it and it is retried); a refusal clears the counter and timers, marks the schedule refused, is never re-sent and raises no prompt (W18). G1 T27. |
| N-J11 | Held (2.9 as it stood: "any part shown" counted as landed; an added entry missing from the read was inserted again; 401 and Conflict entries carried `sent`). | Applied in another form: `lost` is kept only for a network failure or 5xx; the read is weighed part by part into an effective base; an added entry the read lacks, with a write since it was added, is listed and not added again (2.9). Section 8's risk note corrected. G1 T38 regressions. |
| N-J12 | Held (2.10 rule 4 "a delete wins" with D5; one `since` per job). | Applied: a delete is weighed by rule 8 unless the entry is unchanged since the base (2.10 rule 4, D5 refined); `since` is a stamp per changed path, replacing `since`/`sinceNext` (2.9). G1 T18. |
| N-J13 | Held for the journal (an entry kept no tier; costFree keeps stored money, api/data/[key].js:864-866). | Moot (S-S1). A page's tier is fixed at its load, and the server's keepers and refusals stand as at ref-m2. |
| N-J14 | Held. Company codes may hold `_` (api/admin/companies.js:55-56), which LIKE reads as any character; the `_keys` branch uses `LEFT()` for that reason (api/data/[key].js:389-401, not 345-357 as cited). There were three schedule prefixes, not four. | Moot: no panel and no side row (S-S5). |
| N-J15 | Held. The daily-row, purchase-order, CRM and combined-invoice prompts do not look at `_loggingOut` (tracker.html:4702-4709, 11459, 12482, 22979); `logout()` latches at 4438-4439; `switchDivision()` removes `fct_division` before leaving (4449-4452). | Applied: `logout()` clears the latch if the page is still there 2 s after `location.replace`; `switchDivision()` removes `fct_division` on `pagehide`; Sign Out asks in the page first when a change is not saved (2.9). G1 T47. Old pages keep the old behaviour (section 8). |
| S-F1 | Held (the same as N-J1; `simplicity/journal-sweep-probe.js` re-run: "journal still there: false"). | Moot (S-S1). |
| S-F2 | Held (2.5 recorded every difference from the stored schedule; old builds read the schedule only when a job is picked: tracker.html:48167-48178, 48202; head:tracker.html:48055; kiewit-pinetree.html:34758). | Moot (S-S5). |
| S-F3 | Held (rule 8 had no answer for an empty intersection). | Resolved by S-S2: no intersection. |
| S-F4 | Held (10.1 rows S-C3 and S-C5 say "owner decision"; R2-C2-5 replaced S-C3's window with no owner answer recorded). | Section 6 now records D16 and D19 as decided under promise (c) and the standing rules, with the shipped rules in one plain line each in what is told to the owner; the 10.1 introduction explains the label. |
| S-F5 | Held (the same as N-J2, with the sign-in case: the token is read once at load, tracker.html:4284). | Moot (S-S1). |
| N-S1 | Not taken: superseded. | There is no journal to store (S-S1). |
| N-S2 | Not taken as written; its idea is used. | S-S2 has no offset, so there is nothing to take from the newest sample. Its monotonic clock is used inside S-S2 as the larger of the two elapsed times, because on some platforms the monotonic clock does not advance while the computer sleeps, which alone would understate a change's age after a sleep. |
| N-S3 | Not taken: superseded. | No take path at all (S-S1). |
| S-S1 | Taken. | No journal, no Web Locks, no heartbeat, no replay, no "held for sign-in" (2.9, D19). A 401 marks the job signed out, says it was not saved, and the sign-in page says it again. Lost (stated in section 8): a desktop Leave at the prompt; a phone discarding a background tab whose save failed after the person switched away, silently, as today; a crash with a parked change; a change caught by an expired session. Daily entries keep their own log. T41 and T47 rewritten; three browser checks replaced. |
| S-S2 | Taken, with one change. | Reads with `versions=1` carry `age` (`clock_timestamp() - updated_at`, 2.2); rule 8 sets the person's value only where `elapsed < age`, `elapsed` the larger of the wall-clock and monotonic differences (the wall clock alone would let a backward correction make an older change win). R20 dropped. |
| S-S3 | Not taken. | Keeping the stored value with "use mine" breaks promise (c), "the later change wins", on the ordinary immediate clash. |
| S-S4 | Not taken. | "Always the person's value" lets a parked or delayed change overwrite newer work and store a blank over money (standing rule). |
| S-S5 | Taken, with the note required. | The gate answers an old page's schedule save 401 (`refuseOldSchedule`) with a cookie; every old build signs out on it (tracker.html:48159; kiewit-pinetree.html:34715; head 48012, 34563; build 2 47650, 34292; 6e15508 46946, 33140); index.html shows why, once (2.5, 2.9, 2.12, D21). The note is not optional: without it the sign-out would drop the change without a word. No `api/lib/refused-schedule.js`, no company endpoint, no Manage System panel, no T48 as it was (T48 now tests the 401 and the note). |
| S-S6 | Not taken. | S-S5 instead: a side row alone keeps F2's mix of old copies and edits and leaves people retyping. |
| S-S7 | Not taken. | A plain 409 loses every schedule edit on an old tab behind a "kept" marker, with no message (promise (b), and silent loss). |
| S-S8 | Taken, with its evidence corrected. | The critic's "no suite compares a save answer to exactly `{ok:true}`" is wrong: twelve assertions compare save answers to exact bodies (test-bid-items-endpoint.js:553, 567, 573, 606; test-job-money-keep-sql.js:224, 309, 763, 765, 767; test-job-redaction-sql.js:583, 586, 594), test-money-reads-refused-sql.js:304 pins `_batch`'s `{values}`, and test-bid-items-endpoint.js:607 counts statements. So G1a makes every new field opt-in (`versions=1`) and every new behaviour depend on `baseVersion`, and they pass unchanged (2.1, 2.4, G1). |
| S-S9 | Not taken. | Promise (a) would not hold for old tabs' schedule saves for a week. |
| S-S10 | Taken. | The `'job'` owed read and `FCT_RECORDS_LISTENS` `'job'` move to G2 with G1 T22's second half and its browser check (2.9, G2). |
| S-S11 | Not taken as written. | Re-applying diff(base, page) alone would re-insert an entry the lost request added that a colleague then deleted, and judge the person's own later edit of a part the lost request carried older than its landed copy. The lost copy stays, and its test is made part by part (N-J11). |
| S-S12 | Taken. | The prompt's only exemption is `_loggingOut`; a deliberate Sign Out asks in the page first; a 401 sign-out does not ask and leaves the sign-in note (2.9). |

**Decisions recorded** (section 6), under the owner's standing rules: D1 job-field edits through Mathis from level 2 up; D2 the construction schedule through Mathis for Turf level 3, admin and platform and Kiewit and Mansio level 2 and up, not sales; D16 the later change wins, by elapsed times; D18 no version check on a whole-job delete; D19 the leave prompt and no journal; D21 schedules and bonus settings gated, an old tab's schedule save signing it out; D22 each PR deployed when ready. D5 refined (a delete older than a colleague's change does not remove it).

**What the owner was told that is now different** (plain words):
- A change that cannot be saved stays on the screen with a message and is tried again every minute while the page is open, and the browser asks before you close the page. There is no copy kept in the browser for later: if you close the page anyway, a phone closes it, or your sign-in runs out, that change is not saved, and you are told (by the message, the browser's question, or the sign-in page). One case is not told, as today: a phone that closes a page in the background after its last save failed.
- A change refused because your sign-in ran out is not saved for later; the page and the sign-in page say so.
- A tab opened before the update is signed out the first time someone saves a construction schedule on it; that one change is lost, and the sign-in page says the page was out of date and to make the change again. There is no "Schedule edits from old pages" panel. Other tabs in that browser keep saving but stop refreshing until you sign in again.
- If two people change the same box, the later change wins: the page measures how long ago you made your change, the database says how long ago the job was last saved, and your value is used only when yours is certainly the newer; otherwise the saved value stays and you are told. (Not a one-minute window.)
- A delete made before someone else's change to the same line, invoice or row no longer removes it; it stays with their change, and you are told your delete was not saved.
- Sign Out asks first when a change is not saved yet.
