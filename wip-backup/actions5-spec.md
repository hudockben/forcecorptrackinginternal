# Mathis actions PR 5: build spec

Pick lists, suppliers, CRM lists and records, construction schedule templates and scale-of-economy entries, with a version check on every list save.

Rev 3 (2026-12-19), aligned the same day to PR 4's final spec (its section 11, "Final pass"): no browser journal, rule 8 by elapsed times, PR 4's G1a/G1b split, `missAnswer`'s `Refused`, the message list, the retry timer that runs in a hidden tab, the leave prompt with one exemption, and deletes weighed by rule 8. Section 10 lists each change with the PR 4 section it follows; its 10.1 lists the thirteen findings of the review of rev 3, each checked against the code and applied here the same day (all thirteen held). A copy of rev 3 before that review is at `actions5/spec-rev3.md`. Rev 2 (written against PR 4 rev 3, after two critics: S- the stale-copy review, D- the deploy and design review, section 9) is kept at `actions5/spec-rev2.md`; rev 1 at `actions5/scratch/spec-rev1.md`. Two questions are open for the owner: D1, how list saves from open tabs are protected, and D4, whether sales see an opportunity's value on Mathis CRM cards. This spec is written for the recommended answers ((b) and yes). Section 2.1 says what each D1 choice means for people with pages open, and what in this spec changes under the others; D4 says what changes under its alternative.

References (read-only worktrees: never edited, committed in or checked out):
- `ref-m2` = 7460d34 ("Daily-row money is not sent below level 3"): money part 2 as built (S6-S11), page build 4. **Every file:line below is at ref-m2 unless it is prefixed** `head:`, `b2:` or `main:`.
- `ref-head` = 73f77f9: actions PR 3 on page build 3. Prefixed `head:`. (The pushed PR 3 head is 7d25a13; PR4 1.5 says money part 2 is rebased onto it.)
- `b2:` = the build-2 pages (`3baf770^`), copied to `actions5/scratch/b2/` (FCT_PAGE_REV '2', b2:tracker.html:4298). `main:` = the build-2 pages as on the main branch, copied to `actions5/scratch/main/` (main:tracker.html:4289). Both are only read. They differ where it matters here: b2's Manage Lists opens at level 3 and admin only (b2:tracker.html:29748-29751), main's opens for anyone (main:tracker.html:29484-29487).
- **PR 4 final** (`actions4/spec.md`, rev 3 with its section 11 final pass, 2026-12-19), cited as "PR4 2.5" and so on. Rev 2 of this spec cited PR 4 rev 3 before that pass; every citation is now to the final text. PR 4 is not built yet. PR 5 is built on PR 4 as built; section 7 lists what to re-check then.
- **PR 4's commits** (PR4 G1): **G1a** is its server half, opt-in (only a request that sends `baseVersion` or `versions=1` behaves differently, and the existing suites pass unchanged); **G1b** switches the requirement on and carries the pages (build 5), the floors (`MIN_PAGE_REV` and `MIN_PAGE_REV_PRICING` 5, `MIN_READ_REV` 3) and `refuseOldSchedule`. PR 5's G1 needs G1a; PR 5's page commits need G1b (section 3, "Order and dependencies").
- Builds: 2 = b2/main, 3 = head, 4 = m2, 5 = PR 4 (G1b). PR 5 adds builds 6, 7 and 8 (G2, G3, G4).
- Pages: tracker.html (Turf, "T"), paving.html ("P"), kiewit-pinetree.html ("K"). kiewit-mansio.html is generated from K by `scripts/build-kiewit-mansio.js` (vercel.json's buildCommand runs it with `--deploy`), so Mansio follows Kiewit everywhere. A bare line number in a page column is tracker.html.

Notation, as in the PR 3 and PR 4 specs:
- **H**: handler
- **P**: policy by division and level
- **C**: card fields by tier
- **D**: delete confirm
- **F**: stale fingerprint (the projection `printOf` hashes)
- **U**: Undo
- **R**: how open pages learn of the change, and what happens to a page's own unsaved edit
- **T**: tests

Tiers are `sales`, `level1`, `level2`, `level3`, `admin` and `platform`. Every level check runs `policy.levelIn` (head:api/lib/mathis-actions/policy.js:275-279), which checks hasDivisionAccess first and then levelFor. levelFor falls back to users.role, so it must never be reached without the division check. The server checks in the new endpoint follow the same rule (`hasDivisionAccess`, api/lib/auth.js:308, before `levelFor`, 476).

---

## 0. The short version

1. **Today every list save sends the whole list, with no version, and the last copy to land wins.**
   - Manage Lists and the Suppliers tab save the whole lists record on every keystroke (`_modalFieldUpdate`, tracker.html:30331-30356, wired to `input`, 30362; the Suppliers tab's `input` handler, 29908-29916; `saveLists`, 24296-24302). The PUTs are sent at once, not one after another, so they can land out of order.
   - CRM records, construction templates and scale entries are saved whole the same way (`saveCrmPeople`, 12230; `_csPersistTemplates`, 48278; `saveScaleManualEntries`, 17321-17326).
   - Level 3 and admin saves of the lists record are written as sent, with no compare-and-set (the generic upsert, api/data/[key].js:1005-1011). An old copy drops every entry added since it was read.
   - The one save that carries a base is Procurement's add-supplier (`_procAddSupplierNow`, tracker.html:28683-28758), with `baseUpdatedAt` (section 1.5).
2. **Recommendation for D1: (b), the same treatment as job saves.** Every list key carries PR 4's version. Every writer writes on it. Tabs opened before the update are refused with the reload line. Current pages never send a whole copy, except a CRM "Replace all", which carries the version. They send one change to one entry, and the server applies it to the list as stored, in one conditional write.
3. **The version is PR 4's token** (`updated_at` to the microsecond, as fixed text, PR4 2.2). It uses PR 4's `VERSION_SQL`, `STAMP_SQL`, `AGE_SQL`, `readBase`, `readVersioned` and `missAnswer` (PR4 2.8). Reads that ask (`versions=1`, PR4 2.4) hand it out with the record's `age` (how long ago it was last written, by the database's clock): `version` and `age` on a single GET (every key, from PR 4), `versions` and `ages` on `_batch` (list keys from G1). A request without `versions=1` is answered exactly as at ref-m2.
4. **One new route, `POST /api/data/<key>` with `{rid, ops}`** (2.5), in the data handler. It needs no new function file.
   - The operations are add, set, rename, remove, restore and seed.
   - Entries are matched by id where they have one, and otherwise by their folded name or value.
   - Each `set` and each page `remove` says what it expects to find, so a change to an entry someone else changed is caught.
   - **Each request is applied at most once.** It carries an id (`rid`). A request that writes leaves a receipt in the same statement, and a request sent again with that id (a lost answer or a parked retry from the page that made it, or Mathis confirming an interrupted card again) is answered from its receipt, never applied twice. There is no browser journal (PR4 2.9, D19), so no request is ever sent from a later page load; a page re-sends one request for at most 24 hours, and receipts are kept 2 days (2.5, 2.8, D12).
   - A remove writes a tombstone in the same statement.
   - The supplier rename composite (list entry, contacts, Procurement rows, purchase orders) becomes one server operation, reported part by part, that can be sent again to finish. A rename that only changes letter case or spacing is a relabel, never a merge.
   - **The same field changed by two people: PR 4's rule 8, by elapsed times** (PR4 2.10 rule 8, D16). The person's value is written only where their change was made after the list's last write (the page's elapsed time since the change is less than the answer's `age`); otherwise the stored value stays and the person is told. **A delete is weighed the same way** unless the entry is unchanged since the page's base (PR4 D5 as refined): a delete made before someone else's change to the entry does not remove it, and the person is told.
   - **Everything else on the page is PR 4's**: a change that cannot be saved stays on the page with a line in PR 4's message list (`_jobNotice`) and is retried every minute by the block's own timer, hidden tab or not; the browser asks before the page is closed; a 401 marks it signed out and the sign-in page says it was not saved; Sign Out asks in the page first (PR4 2.9).
5. **Levels on the server, for the first time on most of these keys** (2.12):
   - rates, supplier details, cost codes and the Manage Lists lists: level 3 and admin;
   - adding a supplier by name: Turf level 2 and up (Procurement);
   - CRM: the division's sales, level 3 and admin (Turf and Paving);
   - templates: Turf sales, level 3 and admin; Kiewit and Mansio level 2 and up;
   - scale entries and unit settings: level 3 and admin.
   No answer below level 3 carries a rate or a supplier's details. No level 1 or 2 path can blank them. Each division's lists are a closed table: an operation naming any other list is refused.
6. **Old tabs** (2.7): PR 4's build gate with a separate list floor, `MIN_LIST_REV` = 8, for list keys only. A whole list save from a page older than build 8 is refused with PR 4's `Reload` answer, which builds 2 to 5 already show as "reload, then make the change again" (not kept). Job saves and daily rows from build 5 to 7 tabs keep working. Build 5 to 7 tabs of people who can change a list in that division show the out-of-date line within a minute (build 3 and 4 tabs showed it once already, at PR 4's raise, and each tab shows it once, 2.7); people who cannot change any list are not told to reload for this. Procurement's old add tries four times and then says plainly that the supplier was not added. No list save is answered with PR 4's 401 sign-out, which is for construction schedules only (PR4 2.5 step 1): every old list writer goes through `apiPut`, which shows `Reload` as not kept (2.1). An old tab's template *apply* is a schedule save and gets PR 4's answer, not PR 5's.
7. **Mathis** writes with the entry it read at Confirm. An entry that changed in between gives the card's stale state with a fresh card. A miss with the version unchanged is `Refused`, shown as refused (PR4 2.13). Mathis never overwrites.
8. **Eight groups**, one commit each, each safe alone in this order, after PR 4's G1a (for G1) and G1b (for G2 on):
   - **G1** the server half, opt-in as PR 4's G1a is (versions and ages on reads that ask, the endpoint with receipts and tombstones, the rename composite, and the version check on a whole PUT that names a version), with no caller yet and every existing suite unchanged;
   - **G2** the page list block, plus the lists record on every page (build 6);
   - **G3** CRM records (build 7);
   - **G4** templates, scale entries and unit settings (build 8);
   - **G5** the gate: old builds refused on every list write, levels on the whole PUT;
   - **G6** Mathis pick-list and supplier kinds;
   - **G7** Mathis CRM kinds;
   - **G8** Mathis template and scale kinds.
   No Mathis kind ships before G5 (plan rule 1.9: no Mathis write to a blob until page saves carry a version). G1 mirrors PR 4's G1a (opt-in server, no caller); G2 to G4 are the pages, as G1b's page half is; G5 switches the requirement on, as G1b's server half does for job keys.

---

## 1. What the PR 5 paths are today (ref-m2)

### 1.1 The keys and their shapes

| Key (company prefix aside) | What it holds | Entry key today | Page writers |
|---|---|---|---|
| `fct_lists` (T), `fct_paving_lists`, `fct_kiewit_lists`, `fct_mansio_lists` (`LIST_BLOB_KEYS`, api/data/[key].js:85; api/lib/division-lists.js:9) | one record of named lists: `field_types`, `job_classes`, `infill_types` (strings); `employees` `{name, job_class, prevailing_rate, non_prevailing_rate}`; `equipment` `{name, unit_cost, register?}`; `suppliers` `{name, state, address, phone, website}`; `cost_codes` `{value, description}` (defaultLists, tracker.html:24165-24182; P 16682-16690; K 13830-13838). Turf only: seven CRM string lists (`crm_contact_types`, `crm_org_types`, `crm_field_types`, `crm_turf_products`, `crm_sources`, `crm_loss_reasons`, `crm_lead_contacts`, 24175-24181) and the marker `_crm_lists_seeded`. Older stored records can still hold an employee, supplier or cost code as a bare string (the pages turn them into objects on their own copy only, 24224-24236 and 42044-42053; the server reads a bare supplier with `supplierName`, api/lib/lists-keep.js:41), and a legacy `equipmentList` with rates (api/lib/money-redact.js:297; api/lib/lists-keep.js:32) | **none.** No entry has an id. The pages address entries by array index (`data-idx`, `data-sup-idx`) | Manage Lists (`_modalFieldUpdate` 30331, remove 30366-30418, `addListItem` 30428-30463; P 21672, 21753, 21768; K 18695, 18776, 18791); Suppliers tab (`addSupplier` 29887, `deleteSupplier` 29899, `input` 29908-29916, `_supRenamed` 29942-30017; P 21472-21500; K 18495-18521); Procurement add (`_procAddSupplierNow` 28683-28758); CRM pick lists (`_crmListAdd` ~16467-16478, `crmListRenameItem` 16563-16578, `crmListRemoveItem` 16586-16599); the load's carry-over and seed (`_readLists` 24217-24221, 24237; P 16725; K 13873) |
| `fct_crm_people`, `_companies` (with schools), `_opportunities`, `_fields`, `_touches`, `_status_log` (T); `fct_paving_crm_people`, `_companies`, `_opportunities` (P) | arrays of records | `id` (`uid()`: `addCrmPerson` 12232, `addCrmCompany` 12486, `addCrmOpportunity` 12783, `addCrmField` 13595; touches 15966; status log 14646) | `saveCrmPeople` 12230, `saveCrmCompanies` 12468-12477 (one at a time), `saveCrmOpportunities` 12781, `saveCrmFields` 13589, `saveCrmStatusLog` 14634, `saveCrmTouches` 15828; P 11310, 11488, 11599. Edits are made in place, then the save is called (the `crm-people-root` listeners, 29345 and 29367; opportunities 29521, 29531). CSV import (`_crmCommitUpload` 17243-17296) |
| `fct_conschedule_templates`, `fct_kiewit_`, `fct_mansio_` | array of `{id, name, rows}` | `id` (`_csUid`) | `_csSaveAsTemplate` 48279-48302, `_csDeleteTemplate` 48325-48331, both through `_csPersistTemplates` 48278 (K 34834-34881). Paving has none |
| `fct_scale_manual`, `fct_paving_`, `fct_kiewit_`, `fct_mansio_` | array of `{id, label, cost_code, sub_code, run_qty, total_cost, labor_hrs, equip_hrs, bid_qty, bid_unit_cost, created_at}` | `id` (`crypto.randomUUID`, 33207) | `_soeSendConfirm` 33198-33225, `_soeDeleteManual` 33114-33119 (P 24488; K 21449), both through `saveScaleManualEntries` (17321-17326; P 12247; K 9730). No page edits an entry |
| `fct_soe_units` (all four) | a map `{"<code>|<sub>": unit}` | the map key | `saveSoeUnitOverrides` (17338-17340; P 12266); `_soeSetUnit` also rewrites bid units on every job |
| `fct_lucius_fields`, `fct_lucius_locations`, `fct_lucius_config` (T) | the field scanner's cache (with each field's CRM status), saved map spots, the map centre | `id` for fields; none for spots | `_luciusSaveCache` 45991-45993 (after a scan 46856-46859, a status change 46059-46065, "Remove stale fields" 46178-46189, "add all to CRM" 46417), `_luciusSaveLocations` 45910-45912, `_luciusSaveConfig` 45897-45899 |
| `fct_crm_news` (T) | outreach openers | | written only by the server (api/ai/crm-news.js:115, api/cron/crm-news.js:112); the page only reads it (13907, 42309) |

No other page or server code writes these keys: trucking.html only reads `fct_lists` (2482, 9716); the server writers are the data handler, the Equipment Rename apply (api/lib/equipment-rename.js:1657-1688) and the restore SQL (api/lib/data-backup.js:316-334).

### 1.2 Who sees and writes what, by list kind and division

"Page" is who the page lets write. "m2 server" is who the data handler lets write at ref-m2. "PR 5 server" is the endpoint's rule (2.12). "Mathis" is the policy of the PR 5 kinds.

| List kind | Turf page | Paving page | Kiewit / Mansio page | m2 server | PR 5 server | Mathis |
|---|---|---|---|---|---|---|
| Employees (names, job class, pay rates) | Manage Lists, level 3 and admin (`openModal` returns unless `perm.canSeeJobCost`, 30196-30201). On main's build-2 pages the Daily Tracking header's Manage Lists button opens it for anyone (main:tracker.html:29484-29487, the button at main:3407; main:paving.html:20680-20683; main:kiewit-pinetree.html:17670-17673) | the same (P 21539) | the same (K 18562) | any division login (`isKeyAllowedForUser`, api/data/[key].js:238-250). Below level 3, S7 keeps employees as stored (api/lib/lists-keep.js:72-83) | level 3 and admin | level 3, admin, platform |
| Equipment (names, unit cost) | the same; register machines read-only (`register: true`, api/lib/equipment-rename.js:886-891) | the same | the same | as employees | level 3 and admin; register machines refused | level 3, admin, platform; register machines refused |
| Suppliers (name, state, address, phone, website) | Suppliers tab (Admin menu), level 3 and admin; Procurement adds a name at level 2 and up (`perm.canEdit`, 28692) | Suppliers tab, level 3 and admin | the same | any division login. Below level 3, S7 keeps stored suppliers whole and adds new names once (lists-keep.js:50-64); reads send each supplier as `{name}` (S10, api/lib/money-redact.js:300-318) | level 3 and admin; add by name only at Turf level 2 | level 3, admin, platform |
| Cost codes, field types, job classes, infill types | Manage Lists, level 3 and admin | the same | the same | any division login; below level 3 taken as sent (lists-keep.js:72-83) | level 3 and admin | level 3, admin, platform |
| CRM pick lists (the seven `crm_` lists, Turf only, inside `fct_lists`) | the CRM tab: sales, level 3, admin (visibleTabs; head:api/lib/mathis-data/planning.js:486-492) | none | none | any division login; below level 3 taken as sent | Turf sales, level 3, admin; the one-time seed at any Turf level | Turf sales, level 3, admin, platform |
| CRM records | the CRM tab: sales, level 3, admin | the same (CRM tab button, paving.html:2983) | no CRM tab (K has the code but no tab button) | any division login | Turf and Paving sales, level 3, admin; Kiewit and Mansio refused | Turf and Paving sales, level 3, admin, platform |
| Construction templates | the Construction tab: sales, level 3, admin (PR4 5.11) | none | Construction tab, level 2 and up (PR4 5.11) | any division login | Turf sales, level 3, admin; Kiewit and Mansio level 2 and up | Turf level 3, admin, platform; Kiewit and Mansio level 2 and up (PR4 D2) |
| Scale entries | Analytics, Scale: level 3 and admin; the load is skipped below level 3 (17310-17319) | the same | the same | level 3 and admin (`LEVEL3_ONLY`, api/data/[key].js:129-133, 431-441) | level 3 and admin | level 3, admin, platform (delete only) |
| Unit settings (`fct_soe_units`) | level 3 and admin | the same | the same | any division login | level 3 and admin (D7) | none |
| Lucius fields and spots | CRM users on Turf (actions/PLAN.md crm.lucius) | none | none | any division login | Turf sales, level 3, admin (D7) | none |

The levels follow the documented rule: levels 1 and 2 see only what their job-page tabs show; pay rates, equipment rates and labour dollars are level 3 and admin only; levels 1 and 2 lose the supplier list everywhere, and outside Turf they also lose supplier contacts and Procurement (in Turf they keep both); sales sees job identity only. Mathis follows the documented level where a page is looser (main's ungated Manage Lists button; Turf sales on the Construction tab, PR4 D2).

### 1.3 The save paths today, and what goes wrong

- **L1. Whole copies, no version.** Every page writer above PUTs the whole key through `apiPut` (5659-5735), which sends `{value}` only. The data handler writes level 3 and admin saves of a lists record, and every save of the other keys, through the generic upsert (api/data/[key].js:1005-1011), whatever was stored since the page read it. An old copy drops entries added since and brings back entries removed since.
- **L2. Every keystroke is a save, sent at once.** `saveLists` fires `apiPut` immediately and only chains the promise for `_listsSaving` (24296-24302). Two PUTs can land out of order, so the stored name can be a half-typed one ("Ac" after "Acme").
- **L3. Removes and edits by index.** The remove popover splices the index captured when the remove button (x) was pressed (30366-30418, the splice at 30411). The input handlers write `lists.<list>[idx]` (30331-30356, 29908-29916). A poll that lands between them (below) shifts the indices, so the wrong entry is removed or edited.
- **L4. A failed save is lost while the banner says it was kept.** `apiPut` shows "Changes could not be saved to the server. Your edits are kept locally." (`_showSaveError`, 5501-5519). The next `pollLists` (42032-42069) replaces the lists with the stored copy (`Object.assign(lists, incoming)`, 42056). It does not check whether a save is out or failed. The same is true of `_pollCrm` (42297-42365) for CRM keys, and of `_pollSoe` (42367-42381) for scale entries.
- **L5. Redraws under the cursor.** `pollLists` redraws Manage Lists whenever any panel is open (`renderAllListPanels`, 42058-42059). It does not skip while someone is typing (`_isEditing`, 42084-42087, is used by `_pollCrm`, not by `pollLists`).
- **L6. Templates are read once.** `_csEnsureTemplates` reads `fct_conschedule_templates` once and keeps it for the life of the tab (48272-48277). A delete or save from such a tab writes its old list over templates others saved since.
- **L7. Duplicates.** Equipment adds are not de-duplicated (30447-30449). Employees are de-duplicated by exact name only (30435), and strings by exact text (30457).
- **L8. A new supplier is saved nameless.** `addSupplier` pushes `{name: ''}` and saves at once (29887-29897; P 21472-21481).
- **L9. A supplier rename is two writes that can split.** The list is renamed by the per-keystroke saves. Then `_supRenamed` (29942-30017) calls the contacts rename (`C.rename`, procurement.js:2272-2274 → `POST /api/supplier-contacts?action=rename`, api/supplier-contacts.js:379-418), which moves the contacts, Procurement rows and purchase orders, and then `_supAfterPORename` (30027-30057) renames the page's own copies of those orders and their split delivery rows and re-reads the order list (`_poRereadWhenSettled`, 11665). If either half fails, the list and the records disagree. Paving and Kiewit rename in place with no composite and no follow-up at all (no `_supAfterPORename` or `_poRereadWhenSettled` in paving.html or kiewit-pinetree.html), so their purchase orders keep the old name.
- **L10. CRM "Replace all" is refused every time.** `_crmCommitUpload` (17243-17296) saves through `saveCrmPeople` etc., which never pass `force`. The wipe guard refuses a save that keeps none of the stored rows and adds some (api/lib/wipe-guard.js:283-306, CRM spec at 161-162).
- **L11. No level check on CRM, templates, unit settings or Lucius.** `isKeyAllowedForUser` checks division access only (api/data/[key].js:238-250). A level 1 login can write them through the API.
- **L12. Level 3 and admin list saves have no compare-and-set.** S7's CAS loop (api/data/[key].js:679-727) runs only below level 3.
- **L13. The 503 busy banner contradicts itself.** S7 answers 'busy' with "Others were saving the lists at the same moment, so this change was not saved. Make it again in a moment." (api/lib/lists-keep.js:90-107). `apiPut` shows a 503 `Unavailable` detail with the kept wording appended ("Your edits are kept locally", 5501-5519).
- **L14. Deleting a supplier leaves its contacts** under the old name (no page code touches `supplier_contacts` on a delete).
- **L15. `syncLists` never removes.** api/lib/sync-normalized.js:107-219 upserts employees and suppliers from the Turf lists record but never marks one removed, so the normalised tables keep removed entries. This is left as it is (D16).
- **L16. A failed read is taken for an empty list.** `apiGet` returns null on any failure (5475-5497). The CRM loads take that as `[]` (`loadCrmPeople` 12222-12226, `loadCrmCompanies` 12448-12452, and the loads at 12773, 13581, 14627, 15817), as do `_csEnsureTemplates` (48272-48277) and `_luciusLoadCache` (45984-45989). Only the lists record (`_listsLoaded`, 24186-24192, refused saves by `_unloadedSaveRefused`, 24298-24299) and scale entries (`_scaleManualLoaded`, 17308-17323) guard against it. This is the 2026-12-04 audit's family B.
- **L17. The carry-over reads another person's copy.** When the server holds no lists record, `_readLists` saves `localStorage.getItem(LISTS_KEY)` to the server (24217-24221; P 16725; K 13873). It reads the browser's shared storage directly, not `_fctScopedStorage` (4332-4338), which exists because such copies leaked between companies on shared PCs. No page writes `LISTS_KEY` any more (grep of the three pages), so the copy is old, and can be another company's.

### 1.4 How open pages learn of list changes today

- **Lists record:** `pollLists` every 60 s on every page (42032-42069; P 31902; K 28932). It is not run for the report robot (`_AUTO_REPORT`, 42067-42069). It returns at once in a hidden tab and once the session is over (`_fctPollsSuspended`, 42033; 5461-5463), as `_pollAll` does for the CRM and scale polls (42425). It ignores a failed read (42042-42043), and otherwise replaces the page copy (L4) and redraws (L5).
- **CRM:** `_pollCrm` (42297-42365; P 32117; K 29151) reads six keys, including `fct_crm_news`, only while the CRM tab is shown. It returns while `_isEditing`, skips companies while a save is out, and replaces arrays.
- **Scale entries:** `_pollSoe` (42367-42381; P 32150; K 29184) replaces the array.
- **Templates:** never re-read (L6).
- **Mathis:** PR 3's `fct-records` BroadcastChannel and owed-records read (head:tracker.html:42230-42291). Its kinds today are `po`, `procurement`, `supplier-contact` and the PR 3 office kinds. No list kind exists.

### 1.5 What old builds send

- **Every build names itself.** The page's fetch wrapper adds `X-FCT-Page-Rev` to every request to this site's `/api/` (tracker.html:4299-4316, the header at 4313; P 3723; K 3549; b2:tracker.html:4313; main:tracker.html:4304). So the build gate of G5 sees the build of every old request, including the bare `fetch` calls of Procurement's add (28701, 28738-28742, both to `${API_BASE}/data/fct_lists` with `API_BASE = '/api'`, 5446) and procurement.js's `api()` helper, which calls the same wrapped `fetch` (procurement.js:1478-1490). **This corrects rev 1**, which said those two send no build header.
- **Builds 2 to 4 send no version on any list key, except Procurement's add-supplier.**
  - A grep of `baseUpdatedAt` in the build-2 pages finds only the PO list, job archive and restore (b2:tracker.html:17681, 17840; main:tracker.html:17492, 17651) and the supplier add (b2:tracker.html:28299; main:tracker.html:28035).
  - At m2 the same: the add (tracker.html:28737), archive and restore, the archived-job delete and the PO list.
- **Procurement's add, as old code really behaves** (tracker.html:28715-28750; the same at b2:28245 and main:27981):
  - up to four rounds, each a GET and then a PUT of the whole record with `baseUpdatedAt`;
  - `if (w.status === 409 && attempt < 3) continue;` (28744);
  - on the fourth 409, or on any other refusal at once (a 403 included), the code falls through to `throw new Error('The supplier was not added: ' + detail)` with the server's detail (28745-28748).
  - The line after the loop, "The supplier list kept changing while it was being saved. Try again." (28750), cannot be reached. This corrects the pages map, which says the add ends on that line.
  - On a throw, the name is taken back off the page copy (28751-28757). procurement.js's `addVendor` shows `"<name>" was kept on the row but could not be added to the supplier list: <message>` (procurement.js:5480-5497).
- **The contacts rename** (`C.rename`) uses procurement.js's `api()` helper. On a refusal it throws the server's `message`, and `_supRenamed` shows it as not moved (30015-30017).
- **Every old `apiPut` shows a 409 `Reload` as not kept:** b2:tracker.html:5628-5634 (`if (j && j.error === 'Reload') kept = false`), the same at head and at m2 (tracker.html:5704-5718).
- **Every old `apiPut` shows a 403 as kept:** a 403 falls to `_showSaveError(r.status === 401)` (5728), which says "Changes could not be saved to the server. Your edits are kept locally." (5515). So a refusal an old tab can meet must be `Reload`, never 403 (2.6, G5).
- **Every old list writer is `apiPut`**, so none needs PR 4's 401 (PR4 2.5 step 1, which answers an old schedule save 401 because old `_csSaveNow` shows any other refusal as "kept in this tab"): `saveLists` (24300), `_csPersistTemplates` (48278), `saveScaleManualEntries` (17324), `saveSoeUnitOverrides` (17339), `saveCrmPeople` (12230) and the other CRM saves, `_luciusSaveCache` (45992) and `_luciusSaveLocations` (45911). Procurement's add and the contacts rename show the server's detail (above). Build 5 keeps `apiPut` as it is for keys that are not PR 4's (PR4 2.9, "`apiPut` stays the true/false wrapper the other keys use, with its banners as today").

---

## 2. The protection for lists

### 2.1 The owner question (D1) and what each answer means for people with pages open

| | (a) The plan's per-entry merge for old tabs (actions/PLAN.md, PR 5) | (b) The same treatment as job saves (recommended) | (c) A mix: (b) for current pages, old tabs' add-only saves let through |
|---|---|---|---|
| What the server does with an old tab's whole-list save | merges it entry by entry: entries it never saw are kept; its removals count only where it listed them | refuses it with `Reload` (409), once per save | refuses it unless the save only adds entries; an add-only save is merged in |
| What the person on an old tab sees | nothing: the save answers 200. Builds 2 to 4 show no banner on a 200 (`apiPut` returns true silently, 5659-5735). So the plan's "a removal that does not stick, with a banner" cannot be shown by old code | "This page is out of date, so the change was not saved. Reload the page, then make the change again." (api/lib/page-rev.js:182-185), shown as not kept on every build (1.5). Build 5 to 7 tabs of people who can change a list in that division also show the out-of-date line within a minute (build 3 and 4 tabs showed it once already at PR 4's raise, 2.7) | adds land silently; anything else as (b) |
| Can an old tab undo a colleague's newer work? | **yes.** Entries have no ids and no version, so an old copy of an entry cannot be told apart from a newer change. Its stale edit of a supplier's phone or an employee's rate writes over a colleague's newer value, and a renamed entry comes back under its old name beside the new one | no | edits and removals: no. Adds: a rename made since shows up as a re-add of the old name |
| Can a person on an old tab lose their own change without being told? | yes: a removal or edit the merge drops answers 200 | no: every refused save says it was not kept | yes, for the merged adds' neighbours |
| Current pages | still need a version and per-entry writes, or they keep L1-L5 | per-entry operations with receipts (2.5, 2.8) | as (b) |
| Work | a merge per list shape with tombstones from every writer, and a three-way guess with no base | the gate and the page block, reusing PR 4's mechanism and words | (b) plus an add-only detector per list shape and tombstones read by the detector |

**Recommendation: (b).**
- It is the treatment PR 4 gives job saves. People see one message with the same words.
- Lists have no ids. Saves fire on every keystroke and edit entries in place by index (L2, L3). So an unversioned copy cannot be merged safely. A merge would turn an old tab's half-typed rename into a new entry ("Ac" beside "Acme"), revert colleagues' edits, and bring back removed entries, all with a 200 that old code shows as success.
- The cost: a person on an old tab who edits a list after G5 must reload and make the change again. Every build already shows that refusal truthfully (1.5). The only automatic list writes on old pages run at load (the carry-over and the CRM seed, 24221 and 24237), and an old tab has already loaded, so nothing loops.
- It needs no 401 and no sign-out. PR 4 answers an old construction-schedule save 401, because old schedule code shows every other refusal as "kept in this tab" and signs out on a 401 (PR4 2.5 step 1, D21). Every old list writer is `apiPut`, which shows `Reload` as not kept (1.5), so a 409 tells the truth and the tab stays signed in.

**A narrow alternative, (c2):** let an old build's list PUT that carries `baseUpdatedAt` (only Procurement's add, 1.5) add the new supplier names it carries and answer 200. Without (c2), that path costs four refused rounds and then shows "The supplier was not added: This page is out of date…" (2.7). With (c2), a Turf level 2 on an old tab can still add a vendor to the list. Not recommended: it keeps a second write rule alive for one path, and the old tab sees the out-of-date line within a minute anyway.

**Under (a) or (c) instead,** G1 to G4 are unchanged. G5 would merge instead of refusing: tombstones read on every whole save, the "removals count only when listed" rule per list shape, no `MIN_LIST_REV`. The old-tab rows of 2.7 would read "answers 200" where they read `Reload`, and nobody would see an out-of-date line for lists.

### 2.2 Decisions

- **Every writer, every save.** Pages and Mathis write every list key with a version (2.3): through the per-entry endpoint (which re-reads and writes on the version it read), or with `baseVersion` on a whole PUT. The server writes only if the record is still at that version, in the write's own statement.
- **Old tabs are refused, once per save, with the reload line.** From G5, PR 4's build gate for list keys with its own floor: `pageRev(req) < MIN_LIST_REV` (8) answers `Reload` through PR 4's `refuseOldPage` (api/lib/page-rev.js:205-208, logged by `logRefusal`). Job saves and daily rows are not touched: build 5 to 7 tabs keep saving jobs (PR 4's floor stays 5, D2).
- **After the gate, PR 4's base rules unchanged** (PR4 2.5 steps 4 and 5): `baseVersion` means a conditional write; no base means create-only; `baseUpdatedAt` answers 400; a miss is answered by `missAnswer` as for a schedule or bonus key (PR4 2.8): 409 `Conflict` where the version moved, 409 `Refused` where it did not (shown once, never re-sent). No new flag.
- **Current pages send changes, not copies.** One change to one entry per operation. The server applies the operations to the list as stored, re-reads and re-applies on a version miss, and answers each operation. The page re-applies only where the server says that entry itself changed (2.9).
- **Each request at most once.** A receipt per request that wrote, in the write's own statement (2.5). This replaces PR 4's lost-answer read (PR4 2.9) for list keys while a request is re-sent from the page that made it: a job save sends a whole copy, which a read can recognise; a list request sends operations applied to whatever is stored, which a read cannot always recognise. With no browser journal (PR4 D19) every re-send comes from that live page (or from Mathis confirming an interrupted card again), so the receipt only has to outlive the page's own re-sends: a page re-sends one request for at most 24 hours, then settles it by a read as PR 4 settles a lost answer (2.8), and receipts are kept 2 days (D12).
- **Same field, both changed: the later change wins, by elapsed times** (PR4 D16, PR 4's rule 8 with PR 5's own paths, 2.8): the database says how long ago the list was last written (`age`), the page measures how long ago the person made the change (`elapsed`, the larger of the wall-clock and monotonic differences); the person's value is set only where `elapsed < age`.
- **Deletes** (PR4 D5 as refined): an edit to an entry someone removed is dropped and the person is told ("deleted stays deleted"). A page's remove carries the entry as the page holds it: it removes the entry where the stored entry is the same, and otherwise is weighed by rule 8, so a delete made before a colleague's change (or rename) of that entry does not remove it, and the person is told their delete was not saved.
- **Mathis does not re-apply.** It writes the entry it showed. A changed entry gives the card's stale state (PR4 D17).
- **On the page, PR 4's machinery, not a second copy of it** (PR4 2.9): the message list (`_jobNotice`), the block's own 60 s retry timer (shown or hidden, standing down only while the session is over), the signed-out mark (a refused request is dropped, not marked, 2.8), the one `beforeunload` handler with its one exemption (`_loggingOut`), Sign Out's question in the page, `logout()`'s sign-in note and latch release. The list block adds its keys to each; it adds no journal, no Web Lock and no clock offset.
- **No schema change.** `updated_at` is on every row. Tombstones and receipts use the existing `record_tombstones` table (neon-schema.sql:2222-2237, the same at head) with kinds `list_entry` and `list_req`; every reader of that table filters by kind (api/daily-rows.js:63, 88; api/lib/po-sync.js:1722, 1885; head:api/lib/mathis-actions/preview.js:1873, 2014).
- **Browser check before merging:** G2, G3 and G4 (all three pages and the generated Mansio page), and G5 against old builds.

### 2.3 Which keys carry a version

| Key | Versioned? | Writers that must move `updated_at` |
|---|---|---|
| The four lists records (1.1) | **Yes**, from G1 (reads and the opt-in whole PUT) and G5 (required) | data PUT and PATCH with a base (PR 5's own, with `STAMP_SQL`); an old tab's whole PUT without a base, until G5 and again after a G5 rollback: S7 below level 3 (api/data/[key].js:704-710) and the generic upsert (1006-1010), both `NOW()`; the endpoint (`STAMP_SQL`); the Equipment Rename apply (`listWriteStatements`, api/lib/equipment-rename.js:1657-1688, md5-conditional, `NOW()`); the restore SQL (api/lib/data-backup.js:316-334, `NOW()`) |
| CRM keys (T six, P three) | **Yes** | data PUT (CSV Replace all, with a base); the endpoint |
| Construction templates (T, K, M) | **Yes** | data PUT; the endpoint |
| Scale entries (four) | **Yes** | data PUT; the endpoint |
| `fct_soe_units` (four) | **Yes**, if D7 is taken | the endpoint (G4) |
| `fct_lucius_fields`, `fct_lucius_locations` | **Yes**, if D7 is taken | data PUT; the endpoint |
| `fct_lucius_config`, `fct_crm_news` | **No.** The config is one setting saved whole; the news is written only by the server | |
| Construction schedules, job records, bonus settings | PR 4's (PR4 2.3) | |
| `fct_cost_rows` | **No** (section 4) | |

These are `LIST_KEY_RES` in a new `api/lib/list-entries.js`, with `isListKey(key)` for the scoped key's suffix. PR 4's `job-version.js` keeps its own patterns (`VERSIONED_KEY_RES`); a list key is not a PR 4 versioned key. Until G5, and again after a G5 rollback, an old tab's whole PUT of any key in this table (no base) is written as at m2, stamped `NOW()`: S7 below level 3 for a lists record (api/data/[key].js:704-710), the generic upsert otherwise (1006-1010; PR 4 changes it for schedules and bonus settings only, PR4 2.5 J5). Writers that keep `NOW()` move the version too: its text differs, which is all the check needs. Their stamps are not always in time order, so pages adopt reads by order, never by comparing version texts (PR4 2.9).

### 2.4 How each read carries the version

**Opt-in, as PR 4's** (PR4 2.4; section 11, S-S8): every field below is added only for a request with `versions=1` in its query. Any other request is answered exactly as at ref-m2, so the suites that pin answers (a `_batch` answer compared to `{values}` alone, scripts/test-money-reads-refused-sql.js:304; the exact save bodies PR4 G1a lists) pass unchanged through PR 5's G1.
- **Single GET** (api/data/[key].js:446-514): PR 4 adds `version` and `age` beside the value for every key when asked (PR4 2.4). PR 5 adds nothing here. `updated_at` in milliseconds stays for other callers (508-513).
- **`_batch`** (313-364): PR 4 adds `versions` and `ages` for its versioned keys only, when asked. G1 adds the list keys it returns.
- **`age`** is PR 4's (PR4 2.2, `AGE_SQL`): `EXTRACT(EPOCH FROM clock_timestamp() - updated_at) * 1000`, read in the same statement as the version. Rule 8 compares the page's elapsed time with it (2.8).
- **Save answers:** G1 adds `version` to the answer of a whole PUT or PATCH of a list key that asks (PR 4 adds it for its versioned keys only).
- **The endpoint's answer** always carries `version`, `read` and `age` (2.5): the route is new, so no existing caller or suite pins its answer.
- **Redaction:** `listsForCaller` (214) changes only the value (S10's `redactLists`, api/lib/money-redact.js:310-318). The version sits beside it, so a level 1 or 2 copy carries the stored record's version and no rates or supplier details.
- **The build header:** from G5, the job index GET, which alone sets `X-FCT-Min-Page-Rev` today (451, `minPageRevFor`, api/lib/page-rev.js:144-146), sets `MIN_LIST_REV` for a caller who may write some list key in that division (`mayWriteListsIn`, below), and PR 4's job floor for anyone else (D2). `apiGetChecked` (5475-5495, the check at 5486-5487; head:5458-5459) shows the out-of-date line for a GET whose header is above the page's build, and every job page polls the index each minute. List GETs do not carry the header: other pages read the lists record (trucking.html:2482, 9716) and must not be told to reload by it.
- **`mayWriteListsIn(payload, division)`** (list-entries.js), from `LIST_LEVELS` (2.12), division access first: Turf sales, level 2, level 3, admin; Paving sales, level 3, admin; Kiewit and Mansio level 2, level 3, admin; platform admins everywhere. Not Turf level 1, Paving level 1 or 2, or Kiewit and Mansio level 1 (or a Kiewit "sales" login, which the page reads as level 1, PR4 1.1). The one list write open to Turf level 1, the CRM seed, runs only at a page's load.

### 2.5 The per-entry endpoint: `POST /api/data/<key>`

**Where:** the data handler (api/data/[key].js) answers POST for a list key. CORS gains POST (289-293). The logic lives in `api/lib/list-entries.js`: the shapes, the pure `applyOps`, the level rules, the remove rule, the tombstone and receipt statement and the rename composite. No new function file and no vercel.json change. Mathis already calls this handler (`'data/[key]'` in head:api/lib/mathis-actions/invoke.js:60).

**Checks, in order:**
1. `requireAuth`. The key passes `isAllowedKey` (216-230), `isKeyAllowedForUser` (238-250) and `isListKey`. Anything else answers 404 `Not a list`.
2. **Build:** `pageRev(req) >= 6` (the first build that calls it; api/lib/page-rev.js:133-137). Otherwise `refuseOldPage` (409 `Reload`, logged). Mathis's `invoke` sends the higher floor (2.13).
3. **The body:** `{rid, ops: [...], atomic?: boolean, force?: boolean}`. `rid` is 1 to 80 characters of `[A-Za-z0-9._:-]` (pages: `<_listPageId>.<n>`, the list block's own id and a counter; Mathis: `mathis.<action id>`). `_listPageId` is made once at load by the list block, `crypto.randomUUID()` (32 hex digits from `crypto.getRandomValues` where a browser lacks it; the page already calls `crypto.randomUUID`, tracker.html:33207), and held in memory only, never in sessionStorage or localStorage: a duplicated tab copies sessionStorage, and two pages that shared an id would send the same `rid`, the second then answered `replayed` from the first's receipt with nothing applied. PR 4 final has no page id: its per-load `pageId` went with the journal (PR4 10.1 R2-C2-4, section 11 S-S1). A body that is not this shape answers 400. More than 2,000 operations, or a body over 1 MB, answers **413** `{error: 'TooLarge', detail: 'This change is too large to send in one request.'}` with nothing written; the page splits and sends again (2.8). The handler's own cap is 4.5 MB.
4. **The lists:** every operation names a list of that division's closed `SHAPES` table (below). Any other name, `equipmentList` and `_crm_lists_seeded` included, a `crm_` list on Paving, Kiewit or Mansio, or a new `crm_x`, answers 400 `Unknown list` before levels are checked.
5. **Levels:** every operation is checked against `LIST_LEVELS` (2.12) before anything is read. One refused operation refuses the request: 403 with the refusal's words, nothing written.

**The shapes** (`SHAPES` in list-entries.js), one per list, closed per division:

| Division | Lists |
|---|---|
| Turf `fct_lists` | `field_types`, `job_classes`, `infill_types`, `employees`, `equipment`, `suppliers`, `cost_codes`, and the seven CRM lists named in 1.1 |
| Paving, Kiewit, Mansio lists records | `field_types`, `job_classes`, `infill_types`, `employees`, `equipment`, `suppliers`, `cost_codes` |
| Every other list key | `''` (the key is one array, or one map) |

| List | Entry key | Fields an operation may set | Notes |
|---|---|---|---|
| `field_types`, `job_classes`, `infill_types`, the CRM lists | the string, folded (spaces collapsed, trimmed, lower case: `supplierKey`, api/lib/lists-keep.js:43) | none (a rename replaces the string in place) | |
| `employees` | `name`, folded | `job_class`, `prevailing_rate`, `non_prevailing_rate` | rates are numbers ≥ 0 |
| `equipment` | `name`, folded | `unit_cost` | an entry with `register: true` is refused: "This machine comes from the equipment register. Change it on the Equipment Rename page." |
| `suppliers` | `name`, by `supplierKey` | `state` (upper-cased, as 29914 does), `address`, `phone`, `website` | |
| `cost_codes` | `String(value).trim()` | `description` | |
| CRM records, templates, scale entries, Lucius fields | `id` | every field but `id` | CRM touches and the status log take adds only |
| `fct_soe_units`, Lucius spots | the map key; a spot by its folded `name` | the value | |

- **Stored entries are read the way the pages read them** (`normEntry`, list-entries.js): a bare-string employee as `{name}`, a bare-string supplier as `{name: supplierName(s)}` (api/lib/lists-keep.js:41), a bare-string cost code as `{value, description: ''}`, before matching. Absent and `''` compare equal (PR4 2.10 rule 2). An entry an operation changes is written back in object form; every other entry is written back exactly as stored.
- **Duplicates already stored** (L7): an entry whose key two or more stored entries share is addressed as `{key, nth, of}`: the nth of `of` entries with that key, in stored order. When the stored count is not `of`, the operation answers `Recount` with `count` and the stored duplicates, and changes nothing. So the page can still remove a duplicate machine, and a count that changed under it never hits the wrong one.

**The operations** (each names `list`, which is `''` for a key that is one array or map):

| Op | Body | What the server does | Sent again after it landed |
|---|---|---|---|
| `add` | `{entry, after?}` | inserts the entry after `after` (an entry key or id; null means first; absent means last). The key must not be stored. Below level 3 on `suppliers`: `{name}` only, any other field dropped. Lifts the key's tombstone | answered from the request's receipt (below), never inserted again |
| `set` | `{match, fields, expect}` (a map key: `{match, value, expect}`) | sets `fields` on the matched entry where each field's stored value equals `expect`'s, compared canonically. A stored value already equal to the sent one counts as done. A value equal to neither answers `Conflict` with the stored entry | from the receipt |
| `rename` | `{match, to, merge?}` | changes the entry's name (or the string, or a cost code's value) to `to`, in place. Writes a `moved` tombstone from the old key to the new | from the receipt |
| `remove` | `{match, expect?}` | takes the entry out and writes a `deleted` tombstone with the entry as stored (the snapshot), where the stored entry equals `expect`, compared canonically on the fields of the shape the caller may see. A stored entry that differs answers `Conflict` with the stored entry, and nothing is removed. The page sends `expect` = the entry as its shadow holds it, so a remove lands at once only where the entry is unchanged since the page's base, and otherwise the page weighs it by rule 8 (PR4 2.10 rule 4, D5 as refined; 2.8). Mathis sends `current.entry`, the whole entry its preflight read (2.13), never only the card's fields, which can be fewer than the shape's (a template card counts `rows`; a scale card leaves out `labor_hrs`, `equip_hrs` and `bid_qty`), so that a field off the card never makes every delete stale. Every page remove carries `expect`, Lucius's confirmed batch included (its `force` skips only the remove rule, below) | from the receipt |
| `restore` | `{recordId}` | puts a tombstone's snapshot back where the key is free, at its old position where its old predecessor is still stored, else last, and lifts the tombstone. A key already stored with the same entry answers `ok`; with another, `exists` | from the receipt |
| `seed` | `{lists: {<crm list>: [values]}}` | Turf only: where `_crm_lists_seeded` is absent, sets each named list that is missing or empty, then sets the marker. Where it is present, it only makes a missing CRM list an empty one (as `_crmSeedLists` does, 16435-16457). At most 200 values a list, each ≤ 120 characters | the marker |

- **A rename onto a key already stored:** `exists` unless `merge: true`. Merge is offered only for suppliers, where the page asks first (29975-29984). A merge removes the renamed entry (tombstoned as `moved`) and keeps the other.
- **A rename whose folded `to` is the entry's own key** ("trade show" to "Trade Show", "acme" to "Acme", a change in spaces only) is a relabel: the entry's display text is set in place. No tombstone, never `exists`, never a merge (`merge: true` on it answers `refused`, "This is the same supplier: there is nothing to merge."). Today the Suppliers tab does not treat it as a rename at all (29966); the CRM pick-list rename does (16568).
- **An operation whose match is gone:** the key's tombstone is read. `moved` is followed to the new key, once; the result carries `followed: <new key>`.
  - A `set` applies there (the rename changed only the name, and `expect` covers the fields the `set` sends).
  - A `rename` whose folded `to` is the tombstone's `moved_to` answers `ok` (the same change: its own earlier landing, or a colleague's identical rename; "both set the same value", PR4 2.10 rule 8). Any other `rename` answers `Conflict` with the stored entry: the name is a field both changed, and the page weighs it by rule 8 (2.8).
  - A `remove` answers `Conflict` with the stored entry: a rename is a change to the entry, so a delete made before it must not remove it (PR4 D5 as refined), and the page weighs it by rule 8 (2.8). Rev 2 removed it under its new name whichever came first.
  - `deleted`, or no tombstone, answers `Deleted` for a `set` or `rename` and `alreadyGone` for a `remove`.
  - **With `atomic: true`, following a `moved` tombstone always answers `Conflict`**: the card named the old name, so Mathis shows a fresh card rather than changing an entry under a name the card did not show.
- **Later operations on a target that failed** (non-atomic requests): an operation whose match is the key an earlier operation in the same request was meant to create or reach (an `add`'s key, a `rename`'s `to`, a `restore`'s key) answers `skipped` and changes nothing when that earlier operation did not answer `ok`. So a new supplier's add that answered `exists` (a colleague added the same name first) does not let the detail `set`s behind it land on the colleague's entry.
- **The remove rule** (in place of the whole-copy guards, 2.10): unless `force`, a request that removes 3 or more entries of one list and leaves fewer than half of what that list held (`2 × (T − R) < T`) is refused as a whole: 409 `{error: 'Reload', detail: <checkWipe's wording>, wipe: {stored: T, kept: T − R, added: A}}`, logged by `refuseWipe` (api/lib/wipe-guard.js:316-328). A merge counts as a remove. One person's removes never trip it: a page sends a remove per click, and only removes made while another request is out ride together. A page bug that turned a list into removes does. `force` is sent only for a removal the person confirmed as a batch (Lucius "Remove stale fields", 46178-46189, if D7).

**Receipts: each request at most once.**
- **Who sends a request again, now that there is no browser journal** (PR4 2.9 "No journal", D19): only the page that made it, while it is open (a lost answer, a 5xx, `Busy`, a parked retry by the block's timer; 2.8), and Mathis, when the owner confirms an interrupted card again (head:api/lib/mathis-actions/store.js:218 keeps an interrupted card confirmable with no expiry). Nothing is sent from a later page load. The receipt is what makes those re-sends safe: a list request applies operations to whatever is stored, so a read cannot always tell a landed request from a colleague's later change (2.2).
- In each attempt, one read takes the value, `VERSION_SQL`, `AGE_SQL` and the request's receipt: `record_tombstones` where `kind = 'list_req'`, `scope = '<unscoped key>'` and `record_id = rid` (the table's primary key, so an index lookup).
- **A receipt found:** nothing is applied. The answer is `{ok: true, replayed: true, version, read: <recorded>, age, results}`, with each recorded status and `followed`, and each entry as stored now (redacted for the caller, 2.12). Its `age` is `AGE_SQL` on the row as it stands, taken in this read: how long ago the list was last written, by the database's clock, the same write the entries "as stored now" come from, so rule 8 weighs a recorded `Conflict` against every write since, a colleague's after the original attempt included (2.8). It is never larger than the age of the version the recorded attempt read (the receipt's own write came after that read), so it errs toward keeping the stored value and telling the person. Rev 3 used the recorded read's age, which let a person's older change overwrite a colleague's change made after the original attempt (10.1, finding 2). `read: <recorded>` feeds only the adoption of a version, which skips replayed answers (2.8). **A receipt whose `deleted_by` is not the caller** is never replayed to them: the request answers 409 `Refused` (below) with nothing written, so an id two pages somehow shared can never hide one person's change behind another's receipt. For a rename composite, step 2 runs again (it moves only what still names the old name), so a lost answer finishes the composite too.
- **No receipt:** the operations are applied. If any operation changed the value, the write (below) inserts the receipt in the same statement: `record_id = rid`, `reason = 'applied'`, `snapshot = {results: [statuses, followed], read}`, `deleted_by` the username, `via` `'page'` or `'mathis'`. If no operation changed anything (every result `exists`, `Conflict`, `Deleted`, `alreadyGone`, `refused`, `skipped` or `Recount`), nothing is written and no receipt is kept: sending it again can only give the same kind of answer.
- **How long a receipt is kept** (D12): the sweep (api/cron/mathis-actions-sweep.js, every 15 minutes, vercel.json:144-145) deletes a `list_req` row 2 days after it was written (`deleted_at`, the database's clock), beside D12's tombstone sweep, except a Mathis receipt (`rid` `mathis.<action id>`) whose action is still `interrupted` or `executing`: it is kept until the action leaves those states, then 2 days. Why 2 days, down from rev 2's 4 (which covered a journal replaying for 3): a page re-sends one request for at most 24 hours after its first send, measured as rule 8 measures (the larger of the wall-clock and monotonic elapsed times), and then settles it by a read instead (2.8); the extra day covers a clock set back while a computer slept, the one case where the page's measure runs short (PR4 2.10 rule 8). A Mathis card can be confirmed again at any time while it is interrupted (head:api/lib/mathis-actions/store.js:218), so its receipt follows the card.

**The write, one statement per attempt:**
- Read `value`, `VERSION_SQL`, `AGE_SQL` and the receipt together (above).
- Normalise and apply the operations in order in JavaScript (`applyOps`, pure, shared by the page block's tests).
- Run `renameForSave` on the result (api/lib/equipment-rename.js:703; data handler 579), so a renamed machine is stored under its new name and register machines stay as the register has them.
- The remove rule, unless `force`.
- Then one statement: `WITH w AS (UPDATE app_data SET value = $new, updated_at = <STAMP_SQL> WHERE key = $k AND updated_at = $v RETURNING <VERSION_SQL> AS version), t AS (INSERT INTO record_tombstones ... SELECT ... FROM jsonb_to_recordset($tombs) ... WHERE EXISTS (SELECT 1 FROM w) ON CONFLICT (company_code, kind, scope, record_id) DO UPDATE ...), l AS (DELETE FROM record_tombstones WHERE ... lifted keys ... AND EXISTS (SELECT 1 FROM w)), r AS (INSERT INTO record_tombstones (... 'list_req' ..., $rid ...) SELECT ... WHERE EXISTS (SELECT 1 FROM w) ON CONFLICT (company_code, kind, scope, record_id) DO NOTHING) SELECT version FROM w`. No row yet: `INSERT ... ON CONFLICT (key) DO NOTHING` with the same CTEs.
- So a remove and its tombstone, and a write and its receipt, land together or not at all (plan rule 1.13). An add or restore lifts the key's tombstone in the same statement.
- Tombstone rows: `kind = 'list_entry'`, `scope = '<unscoped key>/<list>'`, `record_id` = the entry key or id (for a duplicate, `<key>#<first 12 hex of the sha-1 of its canonical entry>`, so it never overwrites the plain key's tombstone and is never followed), `division` from `divisionForKey`, `snapshot` = the entry as stored (never sent to any page), `reason` `deleted` or `moved` with `moved_to`, `deleted_by` the username, `via` `'page'` or `'mathis'`.
- **A version miss** (someone wrote in between): read again (receipt included) and apply again, up to `CAS_ATTEMPTS` (6, api/lib/po-sync.js:32) attempts, as the S7 branch does (api/data/[key].js:690). `expect` is checked afresh each time, so a write to another entry never fails this one. A second copy of the same request that was still running finds the first's receipt on its next attempt.
- **A miss with the version unchanged** (PR4 2.8 `missAnswer`, N-J7): where the read after a miss shows the same version the missed attempt read, and the row is still there, the statement missed for a reason the read does not show. The endpoint does not try again: it answers 409 `{error: 'Refused', detail: 'This change could not be saved. Reload the page, then make the change again.'}` (PR 4's words) with nothing written and no receipt. The page shows it once and never re-sends it (2.8). Without this, such a request would loop six times, answer `Busy`, park, and be re-sent every minute while its line blamed colleagues. The endpoint's statement has only the key and version conditions, so this should never happen; the rule is there so that it cannot loop if it does.
- After six misses: 503 `{error: 'Busy', detail: 'Others were saving this list at the same moment. Your change is kept on this page and will be tried again.'}`. The page parks it (2.8), so the words are true. This replaces S7's contradictory wording for current pages (L13).
- After the write: `syncForKey` (api/data/[key].js:1016) as today, so `syncLists` and `syncScaleManual` (api/lib/sync-normalized.js:107-219, 450-490) see the new value.

**The answer:** 200 `{ok: true, version, read, age, results: [{status, entry?, followed?, count?, detail?}]}`, one result per operation, in order:
- `read` is the version the final attempt read (null where there was no row); `version` is the version written, or `read` where nothing was written. The page uses `read` for adopting a version (2.8);
- `age` is PR 4's (PR4 2.2): how long before the final attempt's read the version `read` was written, in whole milliseconds, by the database's own clock (`AGE_SQL` in that read; null where there was no row; for a replayed answer, the row's age at the replay, as above). It is the list's last write before the attempt that decided every result (for a replay, its last write before the replay), so the page's rule 8 compares the operation's elapsed time with it (2.8). A row stamped ahead gives a negative age, and the stored value stands;
- `status` is `ok`, `exists`, `alreadyGone`, `Conflict`, `Deleted`, `refused`, `skipped` or `Recount`;
- `entry` is the stored entry after the operation, redacted for the caller's level (2.12);
- operations that answer anything but `ok` or `alreadyGone` change nothing. The others are written.
- With `atomic: true` (every Mathis call), any result but `ok` or `alreadyGone` writes nothing and answers 409 `{error: 'Conflict', results}`.
- So a page gets a 409 from this route only as `Reload` (from the build check, step 2, or from the remove rule) or `Refused` (a miss with the version unchanged, or a receipt of another user's, above); it never gets a 409 `Conflict`, which is Mathis's (`atomic`). No daily-row path is touched.

**The supplier rename composite** (`op: 'rename'` on `suppliers`):
1. The list entry is renamed, merged or relabelled, as above, in the conditional write.
2. Then, for the same `from` and `to`: a relabel runs the re-case statement (moved from the contacts route, api/supplier-contacts.js:386-404, into `api/lib/supplier-rename.js` as `recaseStatement`), never `renameStatement`, which would soft-delete every contact of the supplier (each moving contact matches itself as a duplicate when the names differ only in case, 224-231, and is marked deleted at 240-244). Any other rename runs `renameStatement` (218-279, retried on a unique violation as the route does, 407-415). Both are followed by `renamePOs` (280-329). The three move from supplier-contacts.js into `api/lib/supplier-rename.js` in G1 (supplier-contacts.js calls the lib; T guard).
3. The result for that operation carries `{list: 'ok', moved, merged, rows, pos, po_ids, po_error?}` in the shape `_supAfterPORename` reads today (api/supplier-contacts.js:24-31).
4. Step 2 runs for every division (contacts and Procurement rows exist only in Turf, so elsewhere it moves only purchase orders) and only where the caller may change purchase orders, as `renamePOs` already checks (`po_error: 'no_access'`).
5. **Finishing a split:** a rename sent again as a new request finds the old key gone with a `moved` tombstone to `to`. It answers `list: 'ok'` (the tombstone's `moved_to` is its own `to`: the same change, above) and runs step 2 again, which moves nothing that has already moved. A rename whose answer was lost is sent again with the same `rid` and finished the same way (the receipt rule above). So a step 2 that failed (a network error, `po_error: 'busy'` or `'failed'`) is finished by sending the rename again, and the page and Mathis say which part is left.

### 2.6 Whole PUT and PATCH of a list key

**From G1** (opt-in: refuses nothing that worked before):
- A whole PUT or PATCH of a list key that carries `baseVersion` gets PR 4's order for a key with a wipe spec (PR4 2.5 step 4): read the value and the version together (`_loadPrev` with `VERSION_SQL`; a failed read answers `refuseUnchecked`, 503); no row, or a version that is not the base, answers 409 `Conflict` at once; only then the wipe check (unless `?force=1`) against that same value; then one `UPDATE ... WHERE key = $k AND updated_at = $base`, stamped with `STAMP_SQL`, returning the version. A miss is answered by PR 4's `missAnswer` as for a schedule or bonus key (PR4 2.8; a list key is never archived): 409 `Conflict` where the version moved, 409 `Refused` where it did not. `renameForSave` (579) and `syncForKey` (1016) as today.
- Below level 3, a whole lists-record PUT that carries `baseVersion` answers 403 with S7's `whole` refusal ("The lists can be replaced or cleared by level 3 and admin only, so this was not saved.", api/lib/lists-keep.js:93-96). No page sends one.
- The answer adds `version` where the request has `versions=1` (2.4).
- A save with no `baseVersion` is handled exactly as at m2 until G5: S7 below level 3 for a lists record (api/data/[key].js:679-727), `baseUpdatedAt` as at 630-648 (Procurement's old add), the generic upsert otherwise. Old tabs never send `baseVersion` (it is PR 4's field, and PR 4's pages send it only for job keys), so G1 changes nothing for them.
- Current pages send a whole PUT with `baseVersion` only for the CRM CSV "Replace all" (G3). Nothing current sends a create-only PUT of a list key: the carry-over is dropped (G2), unit settings go through the endpoint (G4), and a Replace all over a key with no row is sent as an Append (2.8).

**From G5, in this order** for a whole PUT or PATCH of a list key:
1. **The build gate:** `pageRev(req) < MIN_LIST_REV` answers `refuseOldPage` (409 `Reload`, logged). This covers builds 2 to 7 at every level, Procurement's old add (its `baseUpdatedAt` PUT names its build, 1.5) and any caller that names no build. It comes first, so an old tab is never shown a 403, which old pages show as "kept locally" (1.5). The existing LEVEL3_ONLY refusal of scale entries below level 3 (437-441) stays where it is, before it, as at m2: no page below level 3 saves scale entries (17321-17323).
2. **`LIST_LEVELS`** (2.12): the same table the endpoint uses, so the API is no looser than the endpoint (L11). 403 with the refusal's words.
3. **PR 4's base rules:** `baseUpdatedAt` answers 400 ("Send baseVersion for this key", PR 4's `readBase`); `baseVersion` as from G1; no base is create-only (`INSERT ... ON CONFLICT (key) DO NOTHING`), and over an existing row answers `Conflict`.
- **S7's CAS loop** (api/data/[key].js:679-727) is removed. Below level 3 no old copy can reach it (step 1), and current pages use the endpoint. `keepLists` stays exported for its tests. `supplierKey`, `supplierName` and `LIST_REFUSALS` are used by the endpoint.
- **PATCH** of a list key (1063-1196) takes the same three steps. No page PATCHes a list key (1130-1132 already refuses `merge` of employees, equipment and suppliers below level 3, and the comment says no page merges into the lists).
- **The contacts rename route** (`POST /api/supplier-contacts?action=rename`) answers 409 `{ok: false, error: 'reload', message: <RELOAD detail>}` to a caller below `MIN_LIST_REV`, logged. From G2 no current page calls it, because the endpoint's composite runs the lib in-process. An old tab's rename then shows "The contacts, Procurement rows and purchase orders of "X" were not moved to "Y": This page is out of date…", not kept (30015-30017). Its list part was refused too, so nothing splits.

### 2.7 What an old tab gets once G5 is live

| Path | Builds 2, 3, 4 | Build 5 (PR 4) | Builds 6, 7 (part moved) |
|---|---|---|---|
| The out-of-date line | build 2: none (it reads no floor header). Builds 3, 4: already shown once at PR 4's raise (`_pageOutOfDateShown`, 5526-5531, once per tab); nothing new | for a person who may write a list key in that division (2.4): at the next jobs poll, within 60 s, later while a box keeps the focus (the poll waits on `_isEditing`) or the tab is hidden (`_pollAll` stands down, 42425), as a line in PR 4's message list (PR4 2.9 Messages). For anyone else: nothing | the same as build 5 |
| Manage Lists add, edit, remove; Suppliers tab add, edit, delete (`saveLists` → `apiPut`) | 409 `Reload`, shown as "This page is out of date, so the change was not saved. Reload the page, then make the change again." with no "kept" (b2:tracker.html:5628-5634; 5704-5718). Each keystroke is refused again and shows the same banner; nothing is re-sent by itself. The next `pollLists` puts the stored lists back on the screen, so the screen matches what was kept. **On main's build-2 pages this includes level 1 and 2**, who can open Manage Lists from Daily Tracking (main:tracker.html:29484-29487; main:paving.html:20680-20683; main:kiewit-pinetree.html:17670-17673): they get the same reload line, not a 403 (2.6 step 1) | the same | build 6 and 7 use the endpoint for the lists record |
| Turf supplier rename | the list part refused as above; the composite refused at `action=rename` (2.6), shown as not moved. Nothing splits | the same | endpoint |
| Procurement add (Turf level 2 and up) | four rounds of GET then PUT, each 409 `Reload`; then "The supplier was not added: This page is out of date…" (28745-28748), shown by procurement.js as `"X" was kept on the row but could not be added to the supplier list: …` (procurement.js:5480-5497). The row keeps its vendor. Four rounds per vendor typed, no more. At level 2 too: the build gate answers before the level check | the same | build 6 and 7: endpoint (`add` by name) |
| CRM pick lists (`saveLists`) | as Manage Lists | the same | build 6 and 7: endpoint |
| CRM records (`saveCrmX` → `apiPut`) | 409 `Reload`, not kept. `saveCrmCompanies` sends again only when the person saved again meanwhile (`_crmCosSave.again`, 12468-12477) | the same | build 6: the same. Build 7: endpoint |
| CRM CSV import | `Reload`, not kept: no rows are added | the same | build 6: the same |
| Templates: save as, delete (`_csPersistTemplates`) | `Reload`, not kept. The tab's own menu still lists a template it just saved, or no longer lists one it just deleted, until it reloads, because `_csTemplates` is never read again (48272-48277); the banner has said it was not saved | the same | build 6 and 7: the same. Build 8: endpoint |
| Templates: apply (`_csApplyTemplate` → `_csScheduleSave`, a construction-schedule save) | not PR 5's: PR 4's 401 with the sign-in note from G1b on (PR4 2.5 step 1, 2.12, D21). The template key itself is not a schedule key (R19) | saved (PR 4's floor 5; `force` with the base, PR4 W18) | saved |
| Scale entries: send, remove | `Reload`, not kept; `_pollSoe` puts the stored entries back | the same | the same |
| Unit settings, Lucius (if D7) | `Reload`, not kept (`_luciusSaveCache` and `_luciusSaveLocations` catch only thrown errors, 45911, 45992; `apiPut` shows its banner itself) | the same | the same |
| The load's carry-over and CRM seed | run only at load; an old tab has loaded | | |
| Job saves | refused since PR 4 | **saved** (job floor 5) | saved |
| Daily rows | unchanged: saved | saved | saved |

- **No loop:** every old-page list save follows a person's action, apart from Procurement's four rounds per vendor.
- **No lost entry:** a refused save writes nothing, and the stored list is what the poll brings back.
- **Nothing blank or $0 stored:** a refused save writes nothing.
- **Who sees a reload message, and when** (for the owner):
  - **The out-of-date line at G5** comes to build 5, 6 and 7 tabs of people who may change a list in that division: Turf sales, level 2, level 3 and admin; Paving sales, level 3 and admin; Kiewit and Mansio level 2, level 3 and admin. **Anyone who reloaded after PR 4 deployed and before G5 is told a second time.** Build 3 and 4 tabs were told once already at PR 4 (each tab shows it once), and build 2 tabs read no header.
  - **People with no list edits** (Turf level 1, Paving level 1 and 2, Kiewit and Mansio level 1) are not told to reload by G5: their job and daily saves still work, and no list save is open to them. Under D2's alternative they would be.
  - **The refusal itself** ("reload, then make the change again") comes to whoever makes a list save on a tab older than build 8: Manage Lists and Suppliers (level 3 and admin, and on main's build-2 pages level 1 and 2 as well), Procurement's vendor add (Turf level 2 and up), the CRM (sales, level 3, admin), templates, scale entries and unit settings. Build 2 tabs see it only then.

### 2.8 Page half: the list block (all three pages; Mansio regenerated)

**Where the code lives:** one block in each page, word for word the same on T, P and K apart from the key prefixes and the key table. It sits beside PR 4's job block and uses its pieces, never a second copy of them (PR4 2.9): the `{wall, mono}` stamps and rule 8's elapsed-time test (PR4 2.10 rule 8), the signed-out mark, the message list (`_jobNotice(key, text, {until})`), the block's own 60 s retry timer, the one `beforeunload` handler, Sign Out's question in the page, and `logout()`'s sign-in note. It holds the pure functions (`canonEntry`, `normEntry`, `diffById`, `applyOps`, the shape table, the splitter; `applyOps` and `normEntry` are the same text as the server's, checked by a test). A test checks the identity across T, P and K, as PR4 2.9 does. There is no separate .js file, for PR 4's reason (vercel.json:184-188 serves `/:path*.js` with `private, max-age=300, stale-while-revalidate=600`). It keeps no browser journal, takes no Web Lock and holds no clock offset: PR 4's final pass dropped all three (PR4 2.9 "No journal", 2.10 rule 8, D19).

**The helper:** `apiListOps(key, rid, ops, opts)` POSTs `{rid, ops}` (plus `force` where asked) to `/api/data/<key>` and hands the queue `{ok, status, results, version, read, age, replayed, error, detail, at}`, where `at` is `{wall: Date.now(), mono: performance.now()}` noted when the answer arrived (as PR 4's checked reads note theirs, PR4 2.9), or `{lost: true}` for a network failure or a 5xx other than `Busy` (whose 503 says nothing was written, and is handed back as an answer).

**Messages** (PR4 2.9 Messages, N-J6): every message of the list block (parked, not loaded yet, not kept, refused, may have been saved, deleted, signed out, settled after 24 hours, the composite's part left) is a line of PR 4's message list through `_jobNotice`, never `_showSaveError`'s single text (5501-5519), which each call replaces. A line's key is `list:<key>` and the event (`list:<key>:<entry>:<event>` for an entry's own line); a later message with the same key replaces only that line. A parked line and a not-loaded-yet line carry `until` so that they go when that key's queue lands; every other line stays until the person closes it. The not-kept parts of one answer are one line. So one list's refusal, another list's parked line, a job's message or the out-of-date line never hides another.

**Per key:** `_listBase[key] = {v, copy, seq, loaded}` (the copy as the page last read it, after the load's own normalisation, `_readLists` 24224-24236; `seq` a page-wide counter, as PR4 2.9; `loaded` once a read of the key has been answered) and `_listQ[key] = {out, waiting, tries, parked, signedOut, finish, replace}`. `out` is `{rid, ops, first, lost}`: `first` the `{wall, mono}` stamp of its first send; `lost` set once any send of it met a network failure or a 5xx other than `Busy` (which says nothing was written), so it may have landed, as PR 4's `lost` (PR4 2.9). `replace` is a CSV Replace all of the key while it waits for the queue, is out, or is being settled after a lost answer (below). Each operation carries `since`, a stamp per path it changes (below). There is no refused mark on the key: a refused request is dropped (On each answer, below), so operations waiting behind it are never caught by a mark meant for it.
- The **shadow** is `applyOps(base.copy, out + waiting + parked)`: what the page expects the server to hold once its queued changes land.
- **One request out per key.** Waiting operations go together in the next request, in order, once the one out has its answer. A request that is sent again (a lost answer, a 5xx, `Busy`, a parked retry) is the same request, same `rid` and same operations, for at most 24 hours after its first send (below); operations that waited meanwhile never join it.
- **The splitter:** a request holds at most 1,000 operations and at most 800 KB as sent; more is sent as parts, in order, one out at a time, each its own `rid`. A CSV Append, the schools import and a Lucius scan go in requests of their own, never folded with the person's other waiting operations. A 413 splits that request in two and sends the halves (new `rid`s; nothing was written); it is never treated as refused, except for a request with `lost` set, whose whole may have landed: its halves are not sent, and it is handled as a refusal of a lost request (below).
- **Nothing before the first answered read.** No operation goes out for a key whose `loaded` is false; a change made meanwhile waits (it counts for the leave prompt and Sign Out, below) and is sent once the first read is answered, re-applied onto it. Its line, with `until`, goes when the key's queue lands: "Your change to <list> is not saved yet: the list has not loaded from the server. It is sent once the list loads. Keep this page open until this message goes." m2's `_unloadedSaveRefused` words ("…so that change was not saved. Reload the page, then make it again.", 5537-5542, called at 24299) are not used for it: the change is kept and sent, so they would be false. This carries `_listsLoaded`'s rule (24186-24192), that nothing is saved over a list the page never read, to every key.

**`since`, a stamp per changed path** (PR4 2.9, N-J12, with PR 5's own paths). A path is an entry's field (a `set`; a map key's value for unit settings), an entry's name or string (a `rename`), or an entry as a whole (an `add` or a `remove`). Its stamp is `{wall: Date.now(), mono: performance.now()}`, taken at the person's first change to that path since it was last sent: the first `input` in a name, rate or detail box since that box's last operation was made, or the click that adds or removes. A later change to the same path while its operation still waits replaces that operation's value and keeps the earlier stamp. For keys with ids (`diffById`, below) the stamps follow PR 4's rule word for word: each save call notes `t0`, the stamp of the first save call since the key last stamped; when the diff runs, each path in it that has no stamp takes `t0`, and stamps of paths no longer in it are dropped; a path a landed request carried that still differs from the new base takes `t0next`, the stamp of the first save call made after that request was sent. So every stamp is no later than the change it stands for, and rule 8 errs toward keeping the stored value and telling the person. Rev 2 kept one `since` per operation in the page's clock, turned into server time by `lo`.

**How the page makes operations:**
- **The lists record: explicitly, at each call site**, because its entries have no ids.
  - **Manage Lists** (all pages): boxes carry `data-entry` (the entry key) and `data-nth`/`data-of` for a duplicate, not `data-idx`.
    - A name box (employee, machine, string, cost code value) changes the page copy as the person types, and sends one `rename` on `change`. Nothing is sent per keystroke (L2).
    - A rate, job class or description box sends a `set` after 600 ms without typing, and on `change`. The `expect` is the shadow's value.
    - The remove button captures the entry key when pressed, and Yes sends `remove` by that key (L3), with `expect` = the entry as the shadow holds it (2.5; weighed by rule 8 where a colleague changed it, below).
    - Add sends `add`. An existing key is refused on the page with "<name> is already on the list" (L7), and the server answers `exists` if a colleague added it first.
    - **Closing Manage Lists** (`closeModal`, 30202-30208; P 21545; K 18568) first sends any `set` still in its 600 ms wait.
  - **`_listsSaving`** (24295; P 16807; K 13955) becomes the list block's promise for the lists key: it settles when that key has nothing out or waiting (each operation landed, refused or parked). `fillUnpricedPayrollRows` keeps its `await _listsSaving` (24320; P 16831; K 13979), so the refresh-rates POST after `closeModal` (30207; P 21550; K 18573) and the Daily Tracking reload (38462; P 29802; K 26798) prices from the rate just typed, as its comment says it must (24313-24316).
  - **Suppliers tab** (all pages):
    - **a new row lives in its own page-only array** (`_supNew`), drawn below the list and kept across every redraw and re-apply, until its name box gets a non-blank name on `change`; then one `add` carries what was typed (L8), and the row leaves `_supNew` for the shadow. A poll between typing a phone and typing the name keeps both;
    - detail boxes send `set` as above;
    - the name box sends the composite `rename`, with Turf's merge question (29975-29984) on `exists`, now on Paving and Kiewit too (D6). A rename whose folded name is unchanged (a case or spacing change) is sent as a rename and never asks the merge question (2.5);
    - delete sends `remove` by key, with `expect` = the shadow's entry.
  - **After a supplier rename**, every page runs `_supAfterPORename` (30027-30057) on the composite's result and re-reads the order list with `_poRereadWhenSettled` (11665), so a later whole save of an order or a delivery row does not put the old name back over the server's rename (its comment, 30040-30043). G2 ports both to P and K, which have neither today (L9).
  - **A composite whose result has `po_error`:** `'busy'` or `'failed'` keeps the rename as a follow-up in `_listQ[key].finish`: sent again (a new request: the list part answers `ok` from the `moved` tombstone and step 2 runs again) by the block's retry timer (Parked, below) when nothing else is out for the key, with a line in the message list that goes when it lands: "The purchase orders naming "X" still say "X"; this is tried again every minute." Rev 2 sent it at each poll tick and journalled it. `'no_access'` is shown once, as at 30028-30033, and not sent again.
  - **Procurement's add** becomes `add {entry: {name}}` (no read first). `exists` returns the stored name as the answer, as the code's "someone got there first" does (28728). The answer is shown the same way as today (procurement.js:5480-5497).
  - **CRM pick lists:** `_crmListAdd`, `crmListAddItem`, `crmListRenameItem` and `crmListRemoveItem` (16467-16599) send `add`, `rename` and `remove`. The record rewrites a rename makes (`_crmRewriteListValue`, 16630-16643) go through the CRM keys' own saves, as operations (below).
  - **The load:** the carry-over (24217-24221; P 16725; K 13873) is dropped (L17). An answered "no lists" leaves the page on its empty defaults and saves nothing; the first change through the endpoint creates the record (2.5, "No row yet"). The CRM seed becomes one `seed` operation.
- **Keys whose entries have ids** (CRM records, templates, scale entries, Lucius fields): `saveCrmPeople()` and the other save functions keep their names and callers. Each computes `diffById(shadow, page)`:
  - an entry only on the page is an `add` after its nearest page predecessor;
  - an entry only in the shadow is a `remove`, with `expect` = the shadow's entry;
  - a changed entry is a `set` of its changed fields, with `expect` the shadow's values.
  The diff runs after 600 ms without a further save call for that key, and at once on hide and unload. So the many in-place edits and their save calls (1.1) need no change.
  - **Touches and the status log** take adds only. The page's trimming by age and count (15979-15982; 14659-14661) is not sent as removes. The server trims each on write by the same rule (`_CRM_TOUCH_DAYS` 730 and `_CRM_TOUCH_MAX` 5000, 15791-15792; `_CRM_LOG_DAYS` 400 and `_CRM_LOG_MAX` 3000, 14625-14626), as constants in list-entries.js.
  - **CSV Append and the schools import** go through the diff, as import requests (the splitter).
  - **CSV Replace all** (the `replace` branches of `_crmCommitUpload`, 17274-17296) no longer calls `saveCrmPeople` and the others, so no diff runs beside it. Once the person confirms the import, it waits until the key has nothing out or waiting, reads the key afresh (value and version), and plans on that read, never on the block's base or the page copy: for companies, the read's schools are kept as `_crmCommitUpload` keeps them today (`_crmPlanSchoolImport`, 17284-17287). It sends one whole PUT through PR 4's `apiPutAnswer` with `versions=1`, `baseVersion` = that read's version and `?force=1` (2.6), and on success sets both the base and the page copy to what it wrote, with the answer's version. On `Conflict` it reads again: where that read shows the version the PUT was sent on, the `Conflict` does not fit and the import is treated as refused (PR4 2.9, N-J7's page check); otherwise it plans once more, and a second `Conflict` is shown as not saved. A 409 `Refused`, a 403 or a `Reload` is shown once as not saved and never sent again. A 401 is shown as not saved, as for every key (below). A lost answer (a network failure or a 5xx) is settled by a read, as PR 4 settles a whole copy's (PR4 2.9): the stored value equal to what was sent is the import landed; the version still the one sent on means it did not land, and it is sent once more; anything else is shown as not saved ("may have been saved and then changed by someone else: check the list"). A key with no row (version null) is sent as an Append. From the person's confirm until it lands, is refused or is shown as not saved, the import is held as `_listQ[key].replace`, so the leave prompt and Sign Out's question count it and the sign-in note names the key (Leaving the page, below): it is not an operation, and PR4 2.9 asks whenever a save is out. This fixes L10.
  - **Lucius "Remove stale fields"** (46178-46189, if D7) sends its removes with `force`: the person confirmed the batch. Each still carries `expect`, so a field a colleague changed meanwhile is weighed by rule 8; `force` skips only the remove rule (2.5).
- **Templates:** `_csSaveAsTemplate` and `_csDeleteTemplate` go through the diff (one `add`, one `remove`). `_csEnsureTemplates` reads again every time the template menu opens and on a `cs-template` message, so the menu is never a copy from hours ago (L6). Applying a template stays PR 4's (W18, `force` with the base); from an old tab it is a schedule save, which PR 4 answers 401 with the sign-in note (PR4 2.5 step 1, D21), not a list save.
- **Scale entries:** `_soeSendConfirm` and `_soeDeleteManual` through the diff.
- **Unit settings** (if D7): `saveSoeUnitOverrides` (17338-17340; P 12266) sends a `set` per changed map key (`expect` the shadow's value, absent for a new key). `_soeSetUnit`'s rewrite of bid units on every job stays PR 4's job saves.

**On each answer:**
- **`ok`, `alreadyGone`:** the base copy takes the stored entry from the result (or loses it, under its followed name where `followed` is set) and `seq` is raised; the operation leaves the queue, with its stamps; the next request goes. A remove or rename sent again under a followed name (rule 8, below) that lands tells the person "<old name> had been renamed to <new name>; your change was made to it."
- **Adopting the version:** `base.v` takes the answer's `version` only where the answer's `read` equals `base.v` (nobody wrote between the page's base and this request) and the answer is not `replayed`. Otherwise `base.v` stays as it was, so a whole PUT on it (Replace all) meets `Conflict` instead of passing with a base copy that lacks a colleague's entries.
- **`exists`:** the page takes the stored entry in place of its own. Fields the person filled that the stored entry has blank are sent as a `set` with `expect` blank, so two people adding one supplier end with one entry and both people's details. Any other difference is listed as not kept.
- **`skipped`:** the operation is made again from the stored entry the earlier result brought: only the blank-filling `set`s above are sent; anything else is listed as not kept.
- **`Conflict`** (the entry itself changed since the shadow's copy): **PR 4's rule 8, by elapsed times** (PR4 2.10 rule 8, D16; section 11, S-S2), on each path both changed:
  - **What the answer says:** `age`, how long before the final attempt's read the list was last written, by the database's own clock (2.5). The colleague's change to this entry was at or before that write.
  - **What the page measures:** `elapsed`, how long before the answer arrived the person made this change: the larger of `at.wall − since.wall` and `at.mono − since.mono`, for that path's stamp.
  - **The test:** where `elapsed < age`, the person's change was certainly made after the list's last write before the attempt, and so after the colleague's change: the operation is sent again with `expect` = the stored values just answered (a `set`: those fields; a `remove`: the stored entry; a `rename` or `remove` that followed a `moved` tombstone: `match` the followed key). Otherwise the stored value stands, the page copy takes it, and the person is told, in one line per answer: "<field> on <entry> was changed by someone else meanwhile; your value <v> was not saved." For a remove: "Your delete of <entry> was not saved: someone changed it meanwhile." For a rename or remove that followed: "<entry> was renamed to <new name> meanwhile; your <rename to "Z" / delete> was not saved." Both set the same value: nothing to do.
  - **A `set` of several fields:** the fields the stored entry still holds at `expect` do not clash and go again as they were; only the fields both changed are weighed.
  - **Why no computer clock can make an older change win** (PR4 2.10 rule 8): `age` is the database's clock against itself and `elapsed` the page's clocks against themselves; a wall clock set forward makes `elapsed` larger (toward keeping the stored value), one set back is caught by the monotonic clock. The one gap, a computer that sleeps and has its clock set back on waking, is in section 8. A row stamped ahead has a negative `age`, and the stored value stands.
  - **Example** (PR 4's): the person sets a rate at 10:00:00, the request is slow or waits in the queue, a confirmed Mathis card sets the rate at 10:00:30 and lands first; the answer at 10:00:35 carries an `age` of about 5 s against an `elapsed` of 35 s, so Mathis's value stands and the person is told. A change parked at 10:00 and retried at 10:04 does not undo a change made at 10:03. The rule errs toward telling the person: list records are written often, so "not saved" will show more often than for jobs, never a silent overwrite.
  - A `replayed` answer's recorded `Conflict` is weighed the same way, with the replayed answer's `age`, which is the row's age at the replay, never the recorded read's (2.5). **Example** (10.1, finding 2): colleague A sets F to c at 09:59:30; the person sets F from a to b at 10:00:00; their request [set F, set G] lands G at 10:00:01 with F's result `Conflict`, and the answer is lost; colleague B sets F to d at 10:02:00; the request is sent again at 10:03:00 and replayed with F = d. The row's age is 60 s against an `elapsed` of 180 s, so B's d stands and the person is told. Weighed by the recorded read's age (210 s), the person's b would have gone out with `expect` d and overwritten B's newer value without a word.
- **`Recount`:** never sent again by rule 8. The page re-addresses the entry by its full canonical content among the stored duplicates the result lists: where exactly one matches, it sends the operation once more with the new `nth` and `of`; otherwise it tells the person "<entry> is on the list more than once and the list changed; your change was not saved."
- **`Deleted`:** the operation is dropped, the entry leaves the page copy, and the person is told: "Your change to <entry> was not kept: someone deleted it meanwhile." ("Deleted stays deleted", PR4 D5.)
- **A `refused` result** (one operation of a 200 answer: a merge on a relabel, a register machine): that operation is dropped, shown once as not saved, and its path on the page copy takes the stored entry the result carries; the request's other results are handled as they say.
- **A refusal of the request** (403, 400, 404 `Not a list`, 409 `Reload` without `wipe`, 409 `Refused`, and any other 4xx but 401 and 413, as PR4 2.9): **the request is refused, not the key.** Its operations leave the queue with their stamps, shown once as one not-saved line, and the paths they changed on the page copy take the shadow's values (the shadow now without them), so no retry, poll, read or later diff makes or sends them again; they raise no leave prompt. Operations that were waiting behind it were never part of it: they go as the next request, and keep counting for reads, the leave prompt and Sign Out (while the cause stands, they are refused in turn, each with its line, as PR4 2.9 says of a later edit). A later change by the person is a new operation. A `Reload` with `wipe` (the remove rule) drops only the request's removes as refused, reads the key again (as `apiPut`'s `onWipeRefused` does, 5704-5718), and sends the request's other operations again, which were never applied. Rev 3 marked the key refused, and the next read wiped the waiting operations off the screen while the queue still held them and the prompt no longer counted them (10.1, finding 4).
- **A refusal of a request with `lost` set** (any of the above, a 413 included; finding 9): the checks before the receipt read (2.5 steps 1-5) can refuse a re-send whose earlier send landed, after a deploy raised a floor or the person's level changed. So the line says "Your change to <list> may have been saved: check <list>, and make it again if it is not there", never "not saved"; the operations leave the queue as above, and the key is read at once, so the screen shows what is stored rather than a guess.
- **401 (signed out)** (PR4 2.9): the key is marked signed out. Nothing more is sent for it from this tab (the token is read once at load, tracker.html:4284), its change stays on the screen, and a read taken meanwhile re-applies onto it rather than replacing it. Its line says: "Your session has expired, so your change to <list> was not saved. Sign in again, then make the change again." Where the request out has `lost` set, it says instead that the change "may not have been saved: sign in again, check <list>, and make the change again if it is not there". The page's reads still call `logout()` on a 401, as today, and its sign-in note names the list (Leaving the page, below). The block never says "kept locally" (today's `_showSaveError(true)`, 5501-5509).
- **A network failure, a 5xx or `Busy`:** the same request is sent again, same `rid`; a network failure or a 5xx other than `Busy` sets `out.lost`. Where it had landed, the server answers from its receipt (2.5), so nothing lands twice; no read is needed first. After four tries the key is parked (below).
- **24 hours after a request's first send** (elapsed from `out.first`, measured as rule 8 measures), a request still unanswered is not sent again with its `rid`, whose receipt may be swept from the second day (2.5). It is settled by a read, part by part, as PR 4 settles a lost answer (PR4 2.9, N-J11): the key is read with `versions=1`.
  - Where the read's `age` shows no write since the first send (elapsed since `out.first` < `age`), the request did not land: its operations go as a new request (a new `rid`), each weighed as usual.
  - Otherwise, operation by operation. One whose effect the read shows (an added entry present, a removed one gone, a field at the sent value, a new name listed) counts as landed. **The cases a read cannot settle** are listed and not sent again: an `add` whose entry the read lacks (not landed, or landed and then deleted by someone), as N-J11 lists it, and a `remove` whose entry the read still holds (not landed, or landed and then added back or restored by someone: list entries are matched by name, and a `restore` brings an id back, so a present entry does not prove the remove never landed; sent again, it would remove the entry at once wherever it equals `expect`, with no rule 8). One line lists them: "Your change to <list> made at <time> may have been saved and then undone by someone else, so it was not sent again: <the changes>." **Every other operation goes again** in a new request (a new `rid`) and is weighed by the ordinary rules, as PR 4 re-applies every part the read does not show: a `set` whose field still holds `expect` lands; one whose field holds a third value answers `Conflict`, and rule 8 decides with the operation's own stamps, so after a day the stored value almost always stands and the person is told.
  - A failed read leaves the key parked, and the retry timer's next run (60 s, shown or hidden) reads again. This happens only after a day without an answer: a computer that slept or was offline with a request whose answer was lost.
- **Answers carry only what the caller may see** (2.12). Below level 3 the page's copy of a supplier is `{name}`. The block never compares or sends fields the page was never given: `canonEntry` reads only the fields of the shape the caller may set.

**Parked** (PR4 2.9 Parked):
- The change stays on the page. A line in the message list names the list, and goes when that key's queue lands: "Your change to <list> is not saved yet: someone else kept saving the list, or the connection failed. It is kept on this page and tried again every minute. Keep this page open until this message goes (on a phone, keep it on the screen)."
- **PR 4's retry timer** re-sends each parked key's request (same `rid`, within the 24 hours above) and each unfinished composite (`finish`, a new request, when nothing else is out for the key), with the try count reset: every 60 s whether the tab is shown or hidden, and at once when the tab is shown again or the browser comes back online. It stands down only while the session is over (`_fctSessionOver`, 5449-5451). It is not the list poll: `pollLists` returns at once in a hidden tab (42033), as `_pollAll` does for the CRM and scale polls (42425), so a poll-driven retry would never run on a minimised tab while its line said "tried again every minute" (PR4 N-J9). Rev 2 re-sent parked requests at each poll tick.
- A field both changed is decided by rule 8 with the operation's own stamps, so a newer stored change stands.

**Reads (the polls, the template menu, the first load):**
- **Only an answered read counts.** A read goes through `apiGetChecked(key, {versions: true})` (5475-5495) or `apiBatchGetChecked(keys, {versions: true})` (5579), which PR 4 makes return `version` and `age` (or `versions` and `ages`) beside the value and note the answer's arrival (PR4 2.9). A failed read changes neither the base nor the page copy, and sends nothing. G3 and G4 move the CRM loads (12222-12226, 12448-12452, 12773, 13581, 14627, 15817; P 11300-11600), `_csEnsureTemplates` (48272-48277) and `_luciusLoadCache` (45984-45989) to `apiGetChecked` for this reason (L16). `pollLists` already ignores a failed read (42042-42043).
- A read records the counter when sent. A key whose base was set after that keeps its copy and base, as PR4 2.9 (reads are adopted by order, never by comparing version texts).
- Otherwise the base becomes the read, and `loaded` is set. The page copy becomes the read with the shadow's queued, parked and signed-out operations applied, and, for keys with ids, the person's not-yet-diffed edits (`diffById(old shadow, old page)`) applied on top, and, for suppliers, `_supNew` drawn below. So a read never replaces a change the page has not saved (L4). A refused request's operations have already left the queue and the page copy (On each answer, above), so nothing of it is re-applied, while operations that waited behind it are.
- **No redraw under the cursor.** A list panel, the Suppliers tab, a CRM table or the template menu with a box in focus is redrawn on `focusout` (L5). `pollLists` gains the `_isEditing` check `_pollCrm` has, and keeps head's floating-panel exemption (head:tracker.html:41817-41821).

**No journal** (PR4 2.9 "No journal", D19; section 11, S-S1). Rev 2 kept each list key's request out, waiting operations and unfinished composites in PR 4's browser journal and replayed them at the next load, under Web Locks. PR 4's final pass dropped the journal (its key sat under the prefix `_fctSetMakingRoom` clears when storage is full, tracker.html:4357-4366; it missed entries from tabs closed after another opened; a replay could overwrite a live page's own edit; and it re-sent changes up to days old), so the list block keeps none. In its place: the change stays on the page with its line and is retried while the page is open (Parked); the browser asks before a page with a change not yet saved is closed (below); a change not saved because the session expired says so on the page and on the sign-in page. Not covered, as for jobs (section 8): a phone that discards a background tab whose save failed after the person switched away.

**Flush on hide and unload** (PR4 2.9): a `set` in its 600 ms wait and a diff not yet made go into the queue at once; a key with nothing out sends its waiting operations (keepalive where it fits, `_keepaliveTake`, 5643); a key with a request out sends nothing more as the page closes, because the next request needs the out one's answer. The leave prompt covers it.

**Leaving the page:** PR 4's `beforeunload` (one handler, not a second; its only exemption `_loggingOut`, PR4 2.9 and section 11, S-S12) also asks whenever a list key has an operation waiting (one made before the key's first answered read included), out, parked or to finish, a diff not yet made, a CSV Replace all waiting, out or being settled after a lost answer (`replace`), or a new supplier row with text typed but no name yet. A refused request's operations have left the queue, and a key marked signed out does not count: staying cannot save them, and their line already says so. Turf's CRM handler (`_crmCosSave`'s, tracker.html:12480-12484) is deleted in G3, so this is the only prompt that counts a CRM key.
- **Sign Out** asks in the page first when a list key has a change not saved yet (by the same count, `replace` included), in PR 4's question, which names the lists beside the jobs: "<names> have a change that is not saved yet. Sign out anyway and lose it?" Cancel stays signed in, and the change goes on being retried.
- **The sign-in note:** `logout()` writes the lists with a change not saved (by the same count) into `fct_signout_note` beside the jobs' names (PR4 2.9), so index.html's "You were signed out. Your change to <names> was not saved: make it again." names them too (R21).
- `logout()`'s latch release after 2 s and `switchDivision()` removing `fct_division` on `pagehide` are PR 4's; the list block adds nothing to them.

### 2.9 What current pages do on a clash

- **Two current tabs, different entries:** both land. The server applies each operation to the list as stored, so neither tab's copy is written over the other's.
- **Two current tabs, the same entry, different fields:** both land. `expect` covers only the fields sent.
- **The same field:** PR 4's rule 8, by elapsed times. The person's value is written only where their change was made after the list's last write before this attempt (the page's `elapsed` since the change is less than the answer's `age`); otherwise the stored value stands and the person is told. A slow, queued or parked change follows the same rule.
- **An edit and a remove:** an edit to an entry someone removed is dropped and the person is told ("deleted stays deleted", PR4 D5). A remove of an entry someone changed since the page's base removes it only where the remove was made after the list's last write (rule 8 on the remove's stamp); otherwise the entry stays with the colleague's change and the person is told their delete was not saved (PR4 D5 as refined, 2.10 rule 4). A remove of an entry nobody changed since the base removes it at once.
- **A rename and an edit:** the edit follows the `moved` tombstone to the new name and lands there (2.5).
- **A rename and a rename, or a rename and a remove:** the second answers `Conflict` with the followed name, and rule 8 decides: the person's rename or remove is made under the new name only where it was made after the list's last write; otherwise the colleague's name stands and the person is told. Rev 2 let the remove win and the later rename apply, whichever came first.
- **A request sent twice** (a lost answer, a parked retry, Mathis confirming an interrupted card again): applied once. Its receipt answers the second send, so an entry it added and a colleague deleted since stays deleted, and an entry it removed and a colleague added again since stays. A page sends one request again for at most 24 hours; after that it settles it by a read (2.8).
- **Mathis wrote between the page's read and its write:** the page's operation lands on the list Mathis left. Where it touched the same entry and field, rule 8 decides. Where Mathis removed the entry, the page's `set` answers `Deleted`. Where Mathis changed an entry the page removes, rule 8 decides the remove.
- **Nothing to reload, ever, on a current page:** a `Reload` comes only from a later build raise, or from the remove rule (a page bug), which reads the key again. A `Refused` (a miss with the version unchanged, 2.5) says to reload, as PR 4's does, and should never come.

### 2.10 The wipe guards and S7

- **The endpoint does not run the whole-copy guards.** `checkWipe` (api/lib/wipe-guard.js:283-306), `listsWiped` (api/data/[key].js:89-95) and the empty-array guard (729-741) infer removals from a whole copy. `checkWipe` lets a copy through when it adds nothing (`adds = A >= 1 || !requireAdd`, 291, with `requireAdd` on for CRM keys, templates and scale entries, 159-168): every remove-only batch passes (the critic's probe against ref-m2: all 40 of 40 CRM people, 39 of 40, all 5 templates, all 12 scale entries, 4 of 5 Kiewit templates). And `listsWiped` would refuse a person's own two quick removes of a two-entry list. The endpoint's removes are explicit, so it runs its own remove rule instead (2.5): 3 or more removes of one list in one request that leave fewer than half, unless `force`.
- **The whole PUT with a base** checks the version first, then the guard (PR4 2.5 step 4's order, from G1), so a colleague's newer additions never get a current tab's save refused as a wipe. `force` skips the guard, never the version (CSV Replace all).
- **S7** (api/data/[key].js:679-727) is removed in G5 (2.6). Until G5 it keeps working for old tabs below level 3. From G2 no current page reaches it for the lists record, and from G3 none for CRM keys (which S7 never covered).
- **The level 3 lists wipe check** (750-757), the empty-array guard (729-741) and `checkWipe` (763-768) run on whole PUTs as today.

### 2.11 How open pages learn

- **Polls:** as 1.4, now re-applying instead of replacing (2.8). The template menu reads on open.
- **`fct-records`** (PR 3's channel and owed read): new kinds `lists` `{division, lists: [names]}`, `crm` `{division, keys: [...]}`, `cs-template` `{division}` and `scale` `{division}`. `FCT_RECORDS_LISTENS` gains each kind in the page commit that holds its copies (G2: `lists`; G3: `crm`; G4: `cs-template`, `scale`), before any Mathis kind sends it (G6-G8). That is PR 3's rule: a kind ships with the listeners of the pages that hold copies of it.
- **The owed read** waits as PR 3's does: for the tab to be shown, and for `focusout`. The read is that key's poll read, with 2.8's re-apply.
- A tab on another computer learns at its next poll (60 s), or at its next change, which lands on the stored list either way.

### 2.12 Levels on the server, and what below level 3 gets

**`LIST_LEVELS`** (list-entries.js). Each check runs division access first (`hasDivisionAccess`), then `levelFor`, never levelFor alone:

| Lists | Operations | Allowed |
|---|---|---|
| `employees`, `equipment`, `cost_codes`, `field_types`, `job_classes`, `infill_types` | all | level 3, admin, platform |
| `suppliers` | `add` with only `{name}` | Turf level 2, level 3, admin, platform (Procurement) |
| `suppliers` | everything else | level 3, admin, platform |
| the seven Turf CRM lists (by name, 1.1) | all but `seed` | Turf sales, level 3, admin, platform |
| the seven Turf CRM lists | `seed` | any Turf login |
| CRM keys | all | Turf or Paving sales, level 3, admin, platform; Kiewit and Mansio refused ("This division has no CRM") |
| Templates | all | Turf sales, level 3, admin, platform; Kiewit and Mansio level 2, level 3, admin, platform |
| Scale entries, `fct_soe_units` | all | level 3, admin, platform (as `LEVEL3_ONLY` for scale) |
| Lucius fields and spots | all | Turf sales, level 3, admin, platform |
| any other list name | | none: 400 `Unknown list` before levels (2.5 step 4) |

- **G5** adds the same table to the whole PUT and PATCH of these keys, after the build gate (2.6), so the API is no looser than the endpoint (L11) and an old tab is told to reload rather than shown a 403.
- **No rate or supplier detail in any answer below level 3** (including sales, who is below level 3 by `belowLevel3For`, api/data/[key].js:138):
  - endpoint results carry each entry redacted the way `redactLists` does (rate keys from `LIST_RATE_KEYS` removed, a supplier as `{name}`, api/lib/money-redact.js:295-318);
  - `Conflict`, `exists`, `Recount` and `replayed` answers too;
  - the GET and `_batch` as S10 does now.
- **A level 1 or 2 change can never blank a rate or a supplier's details.** No operation allowed below level 3 touches them: a supplier `add` keeps only `name`; the `seed` touches only the CRM lists; a CRM-list operation touches only its list. An add whose key exists answers `exists` and changes nothing. `equipmentList` cannot be named.
- **Platform admins** are allowed everywhere, as PR 3's `rowTier` does (head:api/lib/mathis-actions/policy.js:284-290).

### 2.13 Mathis writes

- **Where the entry comes from:** each PR 5 kind's `preflight` reads the key server-side, unredacted, with PR 4's `readVersioned`. It finds the entry by key or id (normalised as 2.5), compares `printOf` of the shown projection (F), and returns `current = {entry, version}`.
- **The write** is one `POST /api/data/<key>` with `atomic: true`, `rid: 'mathis.<action id>'` and one operation (or up to 25 for a multi card), as the confirming login, through `runCall` (head:api/lib/mathis-actions/kinds/common.js:124-128). Every `set` carries `expect` = the shown values of the fields it sets; every `remove` carries `expect` = `current.entry`, the whole entry the preflight read, because the endpoint compares a remove on every field of the shape the caller may see (2.5) and a card can show fewer (a template's `rows` only as a count; a scale entry without its hours or bid quantity). A change to another entry between preview and write lets the write land. A change to this entry, a rename of it (a followed tombstone) or a recount of a duplicate answers 409 `Conflict`, which the kind returns as `outcome: 'stale'`, and `staleAnswer` builds the fresh card (head:api/lib/mathis-actions/execute.js:251-266). A 409 `Refused` (a miss with the version unchanged, 2.5) is refused with its text, as PR 4's kinds show it (PR4 2.13); `Deleted` for a `set` is `'gone'`. A re-run of an interrupted attempt is answered from its receipt, beside PR 3's `landed()` check; the receipt is kept while the card is interrupted (2.5).
- **`invoke.js`** sends `X-FCT-Page-Rev` = `max(MIN_PAGE_REV, MIN_LIST_REV)` from **G6**, where the first kind calls the endpoint (head:api/lib/mathis-actions/invoke.js:113 sends `MIN_PAGE_REV` today, 5 after PR 4's G1b, PR4 2.12). Rev 2 put it in G1; it moves so that G1 changes nothing for any existing caller, as PR 4 keeps its `'bid-items'` handler entry out of G1a and puts it in G4, where the first kind uses it (PR4 2.13). No new handler entry: `'data/[key]'` is there (60).
- **No knobs.** No PR 5 kind loosens a write. `req.mathis` names nothing new, and the endpoint's levels are the policy's (T1 checks both).
- **Undo** runs the inverse operation as its own fresh call at its own tier: `remove` for an add; `restore` from the tombstone for a remove; `set` back with `expect` = the card's after-values for an edit; `rename` back for a rename. A rename's Undo also runs the composite back. **No Undo** for a merge (once merged, nothing tells whose rows were whose, 29970-29974) or for the delete of a duplicate (its twin holds the key, so a restore has nowhere to go); the card says so.

---

## 3. The groups

Each group is one commit, safe to deploy alone in this order. A group's tests ship in the same commit. A test marked **regression** fails on the code before its commit, and says how. A test marked **guard** passes before and after; it pins behaviour the commit must not change. Server tests run against a local database made with `plans2/integ/mkdb.sh` (never production). Page tests lift functions from the pages with `scripts/lib/fn-source.js` over a stub server, as PR 4's T8 does (`scripts/test-job-save-races.js`).

**Order and dependencies, against PR 4's split** (PR4 G1, section 11 S-S8):
- **G1 needs PR 4's G1a**: `api/lib/job-version.js` (`VERSION_SQL`, `STAMP_SQL`, `AGE_SQL`, `readBase`, `readVersioned`, `missAnswer`) and the `versions=1` read option on the single GET and `_batch`, which G1 extends to list keys. G1 is opt-in in the same way: nothing sends `versions=1` for a list key, a `baseVersion` on a list key, or a POST to the data handler before G2, so every existing suite passes unchanged (2.4; G1 "Why it is safe alone"). G1 does not need G1b, and may land after G1a and before G1b.
- **G2, G3 and G4 need PR 4's G1b**: the build-5 page block they use (the stamps and rule 8 by elapsed times, the message list, the retry timer, the signed-out mark, the leave prompt and its one exemption, Sign Out's question, `logout()`'s note and latch release, `apiGetChecked` and `apiBatchGetChecked` with `{versions: true}`, `apiPutAnswer`), and `FCT_PAGE_REV` '5', which G2 raises to '6'. They do not need PR 4's G2 to G6 (Mathis job kinds and their listeners; PR 4's `'job'` owed read is G2's, PR4 section 11 S-S10, and touches no list key).
- **G5 needs G2 to G4 deployed** (every current page on build 8) and PR 4's G1b floors (`MIN_PAGE_REV` 5, which stays the job floor of D2).
- **G6 to G8 need G5** (plan rule 1.9) and PR 4's `readVersioned` (G1a). They do not need PR 4's G2 to G6: G6's header test calls a job PUT through `invoke` directly, not through a PR 4 kind (G6). G8's template add reads a job's construction schedule, a PR 4 versioned key, with `readVersioned`; it writes only the template key.
- **Rollback, newest first:** G8 to G6, then G5, then G4 to G2, then G1. G5 alone can be reverted (old tabs' list saves are then handled as at m2, S7 included, and current pages go on using the endpoint). G2 to G4 can be reverted only after G5 (a build-6 to 8 page reverted to build 5 would send whole list PUTs that G5 refuses). G1 last: every later group calls the endpoint. PR 4's rollback order (PR4 R13) puts its G1b and G1a after every PR 5 group, since PR 5's pages are built on build 5.

Every Mathis group (G6-G8) runs T1-T9:

- **T1 refusal at each level:** sales, level1, level2, level3, admin, platform, and `no_access` in the division, for every kind. levelFor's users.role fallback is never reached without the division check (a login with `role: 'admin'` and no Turf role is refused Turf kinds). The endpoint refuses the same calls by `LIST_LEVELS`, one test per row of 2.12.
- **T2 card allow-list per tier:** nothing outside `cardFields[tier]`, for all six tiers (the table below). Below level 3, no rate, unit cost, supplier state, address, phone or website, in the card, the Afterwards lines, the answer or the change log. A later reader at another tier (the division admin, `mayReadLog`) sees their own tier's fields, and a level 1 or 2 reader sees nothing of a rates card (`readerSees` false).
- **T3 card equals outcome:** the stored entry after Confirm matches each "after" row; each Afterwards line is true (a rename's counts are the composite's own).
- **T4 stale:**
  - a change to a shown field of the entry between card and Confirm is stale at the preflight;
  - a change to another entry of the same key is not stale: the write lands;
  - a write to the same entry committed from a second connection between the preflight and the write (the test hook `_beforeWrite` in list-entries.js) gets `Conflict` from `atomic`, the card shows the stale state with a fresh card, and nothing is written over it. The endpoint's half of this is G1's regression test (T 2 and 3: before G1 the POST answers 405, api/data/[key].js:1198). Here it checks that each kind sends `expect`: a kind built without it writes over the second connection's change, and the test fails;
  - a rename of the entry between the preflight and the write answers `Conflict` (the followed tombstone), not a done card;
  - **a delete whose card shows fewer fields than the entry holds lands** (regression against rev 3, where a remove's `expect` was the card's fields): a template delete (the card counts `rows`; the stored rows are not in the card) and a scale entry delete with `labor_hrs`, `equip_hrs` and `bid_qty` set (none on the card), each with nothing changed since the preflight, remove the entry; a kind that sends only the shown fields gets `Conflict` every time, and the test fails. A change to one of those off-card fields between the preflight and the write still answers `Conflict`.
- **T5 idempotency:** the same `turnId` writes once; `landed()` finds an interrupted attempt by the entry as the card says it should be; a re-run with the same `rid` is answered from the receipt and writes nothing. The receipt of an interrupted card outlives the 2-day sweep (the sweep run 3 days after it was written, the card still `interrupted`: the receipt stays; once the card is done, the next sweep after 2 days removes it). A `Refused` answer is shown as refused, never as stale.
- **T6 Undo:** offered for 24 h while `afterPrint` holds; withdrawn after any change to the entry; after an add, `afterPrint` is the added entry as stored plus its predecessor's key; the inverse runs at its own tier with a fresh read; a remove's Undo (`restore`) needs no typed text; an Undo that removes is its own typed card. None for a merge or a duplicate's delete.
- **T7 intent:** each family opens on its phrases with tools, stays shut on help questions and the collisions listed, and is offered only to a console that draws action cards (`renders: 'action'`; `multi.list` for multi cards). A delete opens only on the family's noun, not on a word inside a record's name (as 62eb4e0).
- **T8 open pages:**
  - a current page holding an unsaved change to entry A when Mathis's write to entry B lands: both are stored;
  - the same entry and field, PR 4's example: the page's change at t0, Mathis's write lands at t0 + 30 s, the page's request answers `Conflict` at t0 + 35 s with an `age` of about 5 s against an `elapsed` of 35 s: Mathis's value stands and the page shows the not-saved line. A page change made after Mathis's write (`elapsed < age`) takes the page's value;
  - Mathis removes an entry a current page is editing: the page's `set` answers `Deleted`, the page drops it with "not kept: someone deleted it meanwhile", and the entry stays removed;
  - Mathis edits an entry after a current page's remove of it was made but before it landed: the remove answers `Conflict`, the entry stays with Mathis's edit, and the page says the delete was not saved; a remove made after Mathis's edit lands (PR4 D5 as refined);
  - old widget copies are offered no PR 5 tool.
- **T9 the readers still work:** after endpoint writes by a page and by Mathis, every reader of the key reads the same shapes and values: `api/lib/division-lists.js` (9), `api/timesheet-entries.js` (622, 1066: rates for timesheets), `api/lib/roster.js`, `api/equipment.js`, `syncLists` and `syncScaleManual` (api/lib/sync-normalized.js:107-219, 450-490: the employees, equipment and suppliers tables for Turf), trucking.html's read (2482, 9716), the Mathis CRM datasets (head:api/lib/mathis-data/planning.js:479-525), the daily-row pricing and `fillUnpricedPayrollRows` on the pages, procurement.js's vendor list. A guard in every group.

**Card fields by tier, every kind** (`cardFields`). "No card" means the policy refuses that tier, and a later reader at that tier sees nothing.

| Kind | sales | level1 | level2 | level3 / admin / platform |
|---|---|---|---|---|
| list.entry.add / .edit / .delete (Manage Lists lists) | no card | no card | no card | List, Entry, and its fields: Job class, Prevailing rate, Non-prevailing rate (employees); Unit cost (equipment); Description (cost codes) |
| supplier.add / .edit / .delete | no card | no card | no card | Supplier, State, Address, Phone, Website; delete: "<n> saved contacts stay under this name" (Turf) |
| supplier.rename | no card | no card | no card | From, To, Merge yes/no (never for a case or spacing change); Afterwards: contacts moved, Procurement rows moved, purchase orders moved (counts) |
| crm.list.add / .delete (Turf CRM lists) | List, Value | no card | no card | List, Value |
| crm.person / .company / .opportunity / .field (add, edit, delete) | the record's CRM fields as the CRM tab shows them (D4) | no card | no card | the same |
| cs.template.add / .delete | Turf: no card (PR4 D2) | no card | Kiewit and Mansio: Template, Tasks (count), From job (identity). Turf: no card | the same |
| soe.manual.delete | no card | no card | no card | Label, Cost code, Sub code, Run qty, Total cost, Bid unit cost, Created |

**New intent families,** each with its nouns in `intent.js` FAMILY_NOUNS and FAMILY_VERBS:

| Family | Opens on | Collisions it must not open on |
|---|---|---|
| `pick-list` | add / remove / change plus field type, job class, infill type, cost code (list), Manage Lists, employee list or roster plus rate, equipment list plus unit cost | the Scheduler's crew list (`people`); "my rate" on a timesheet (`timesheet`); a machine rename (the Equipment Rename page: refused with a pointer); a bid line's cost code (`bid-line`, PR 4) |
| `supplier` | supplier / vendor plus list, add, phone, address, website, state, rename, merge, delete | supplier contacts (`supplier-contact`, head:api/lib/mathis-actions/intent.js:78, 169, 321-323); a Procurement row's vendor (`procurement`); a purchase order's supplier (`po`) |
| `crm` | CRM, lead, prospect, opportunity, pipeline, school, a person or company "in the CRM", a sports field in the CRM | supplier and report contacts (intent.js:78, 101); a daily row's field type; the company settings; Lucius scans |
| `schedule-template` | construction (schedule) template, task list template, save the schedule as a template | report templates (`report`, intent.js:101, 337); applying a template (PR 4's `conschedule`) |
| `scale` | scale of economy entry, SOE entry | unit settings (excluded) |

**Typed delete confirms.** The owner's rule is a typed record name or number for every delete. Each chain ends in a non-empty token:

| Delete | Typed text, the first that is not blank |
|---|---|
| list entry | its name or string → a cost code's value → `ENTRY <position>` |
| supplier | its name → `SUPPLIER <position>` |
| CRM pick-list value | the value → `VALUE <position>` |
| CRM person | name → email → `PERSON <position>` |
| CRM company or school | company name → `COMPANY <position>` |
| CRM opportunity | name → `OPPORTUNITY <position>` |
| CRM field | name → `FIELD <position>` |
| template | name → `TEMPLATE <position>` |
| scale entry | label → cost code and sub code → `ENTRY <position>` |

A test per chain: a blank record still gets a typeable confirm.

### G1: The server half, with no caller (opt-in, as PR 4's G1a)

**Needs:** PR 4's G1a (section 3, "Order and dependencies").

**Content:**
- `api/lib/list-entries.js` (2.3, 2.5, 2.12): `LIST_KEY_RES`, `isListKey`, the closed `SHAPES` per division, `LIST_LEVELS`, `mayWriteListsIn`, `normEntry`, `applyOps` (pure, with `skipped`, `Recount`, `followed` and the relabel rule), `canonEntry`, the remove rule, the tombstone and receipt statement, the CAS loop, redaction of results.
- `api/lib/supplier-rename.js`: `renameStatement` and `renamePOs` moved out of api/supplier-contacts.js (218-329) unchanged, and the route's re-case statement (386-404) as `recaseStatement`; supplier-contacts.js requires all three.
- api/data/[key].js: POST for list keys (2.5, 413 for an oversized body, `age` in every answer, `Refused` on a miss with the version unchanged); `versions` and `ages` on `_batch` for list keys, only with `versions=1` (2.4); the opt-in version check on a whole PUT or PATCH of a list key that carries `baseVersion`, its miss answered by PR 4's `missAnswer`, with `version` in the answer where asked (2.6, "From G1"); CORS gains POST.
- api/lib/page-rev.js: `MIN_LIST_REV = 8`, exported, used by nothing yet (G5); the endpoint's own build check asks for 6.
- api/cron/mathis-actions-sweep.js: `list_req` receipts deleted 2 days after they were written, except a Mathis receipt whose card is still interrupted or executing (2.5, D12); D12's 30-day `list_entry` rule ships here too.
- Not in G1: `invoke.js`'s header (G6, where the first kind calls the endpoint, 2.13).
- Nothing else changes: a request without `versions=1`, a whole PUT or PATCH without `baseVersion`, S7 and the contacts rename route work exactly as at m2. No page calls the new route.

**Why it is safe alone** (PR 4's G1a rule, section 11 S-S8: every new field opt-in, every new behaviour behind a field old callers never send): the POST is new and unused (at m2 the handler answers it 405, api/data/[key].js:1198; no suite at ref-m2 POSTs to the data handler or pins its `Access-Control-Allow-Methods`: the 405 checks in scripts/test-deleted-came-back-sql.js:283, test-data-backup.js:513, test-procurement-sql.js:261 and test-mathis.js:4279, 6262 are other handlers'); reads gain fields only for `versions=1`, which nothing sends for a list key yet, so `_batch`'s `{values}` answer stays as scripts/test-money-reads-refused-sql.js:304 pins it; the version check runs only for a body that names `baseVersion`, which no old tab and no current page sends on a list key yet (1.5). Nothing that worked before is refused, and every existing suite passes unchanged.

**T (G1):**
1. Each operation of 2.5 on each shape. **Regression:** before G1 the POST answers 405 (api/data/[key].js:1198).
2. A version miss: a second connection writes another entry between the read and the write (`_beforeWrite`); the operation lands on the second read and both changes are stored. Six misses answer 503 `Busy` with nothing written and no receipt.
3. `expect`: a stored value equal to neither `expect` nor the sent value answers `Conflict` with the stored entry; equal to the sent value answers `ok` without a write; the answer's `read` is the version the final attempt read, and its `age` is that version's age by the database's clock (a row written 4 s before the read answers an `age` between 4,000 and 5,000 ms; a row stamped an hour ahead answers a negative `age`). A replayed answer's `age` is the row's age at the replay, not the recorded `read`'s: a request lands, a second connection writes the key 2 minutes later, and the same `rid` sent a minute after that answers an `age` between 60,000 and 61,000 ms, with `read` still the recorded version (**regression** against rev 3, whose replay answered the recorded read's age, about 180,000 ms).
4. Duplicates: `{key, nth, of}` removes the right one of two equal machine names, tombstoned as `<key>#<hash>` beside an untouched plain-key tombstone; an `of` that no longer matches answers `Recount` with the count and the stored duplicates, and writes nothing.
5. Tombstones: a remove writes its tombstone in the same statement (with the test-only hook `_breakTombstone` in list-entries.js making the tombstone part of the statement raise a division-by-zero, the list is left unchanged and no receipt is written); an add or restore of the key lifts it; a `set` on a removed key answers `Deleted`; a `set` on a renamed key follows `moved_to` and lands; **a `remove` of a renamed key answers `Conflict` with `followed` and the stored entry, and removes nothing** (rev 1: `alreadyGone`, which atomic took for success; rev 2: removed under the new name whichever came first); a `rename` of a renamed key to another name answers `Conflict` with `followed`, and to the tombstone's own `moved_to` answers `ok`; under `atomic`, any followed operation answers 409 `Conflict` and writes nothing.
6. The rename composite: list, contacts, Procurement rows and purchase orders move together; a merge onto an existing supplier needs `merge: true`; a `renamePOs` failure is reported as `po_error` with the list renamed; the same operation sent again as a new request finishes it and moves nothing twice. **Regression:** before G1 there is no single operation; the test drives the two writes of 29942-30017 and shows the split when the second fails. **Relabel:** renaming "acme" to "Acme", and "Acme  Supply" to "Acme Supply", keeps every contact live (none gets `deleted_at`), relabels the list entry in place with no tombstone, re-cases the Procurement vendors and moves the purchase orders; `merge: true` on it answers `refused`. A guard beside it reproduces the defect it avoids: `renameStatement` itself from "acme" to "Acme" answers `{moved: 0, merged: 2}` and soft-deletes both contacts. The same relabel on a CRM list ("trade show" to "Trade Show") answers `ok`, not `exists`.
7. Levels and lists: every row of 2.12, through division access first (a `role: 'admin'` login with no division role is refused). An operation naming `equipmentList`, `_crm_lists_seeded`, a CRM list on Paving, or `crm_x` on Turf answers 400 `Unknown list` at every level, Turf sales included, with nothing written. Below level 3 (level 2 and sales): every answer (`ok`, `exists`, `Conflict`, `Recount`, `replayed`) carries no rate key and no supplier field but `name`; a level 2 supplier `add` carrying `phone` stores `{name}` only; a level 2 `add` of an existing supplier changes nothing; a `set` on `employees` at level 2 is refused 403 with nothing written.
8. Register machines: a `set` or `rename` refused; `renameForSave` applied to the result (a machine renamed in the register is stored under its new name).
9. **Regression, the remove rule:** a request removing 39 of 40 CRM people, all 5 templates, all 12 scale entries, or 4 of 5 Kiewit templates is refused with the `Reload` body and wipe counts, nothing written; with `force` it lands. A single remove, two removes of a two-entry list, and three removes of a ten-entry list land. Before this rev's rule, `checkWipe` let each of the four refused cases through (api/lib/wipe-guard.js:290-291).
10. The build check: a POST with `X-FCT-Page-Rev: 5` answers `Reload`.
11. **Regression:** with `versions=1`, `versions` and `ages` on `_batch` for list keys, and `version` on the answer of a whole PUT of a list key with `baseVersion`, each version equal to the stored stamp under a session with `TimeZone = 'America/New_York'` (PR4 2.2's probe); absent before. **Guard:** without `versions=1`, `_batch` answers `{values}` alone and the PUT answers `{ok: true}`, as at m2 (scripts/test-money-reads-refused-sql.js:304 unchanged); the single GET's `version` and `age` (PR 4's) for a list key.
12. **Guard:** the contacts rename route answers as before after the move to supplier-rename.js (scripts/test-supplier-contacts-sql.js unchanged and passing).
13. **Guard:** whole PUTs without `baseVersion`, of every list key, at every level, behave as at m2 (S7 below level 3, the upsert at level 3, `baseUpdatedAt` for Procurement's add, the wipe guard).
14. `syncForKey` runs after an endpoint write (the employees table follows a rate `set` on Turf).
15. T9 readers, after endpoint writes.
16. **Regression, receipts:** a request lands, then is sent again with the same `rid` after a colleague deleted the entry it added: the entry stays deleted, the answer is `replayed`, nothing is written. The mirror: a remove sent again after a colleague added the entry back: the entry stays. Two copies of one request run at once from two connections: applied once. A request that changed nothing leaves no receipt. Before rev 2, the second send re-inserted the entry and lifted its tombstone. **Another user's receipt:** a request from user B whose `rid` has user A's receipt answers 409 `Refused` with nothing written, never `replayed`. **The sweep:** a page receipt written 2 days and a minute before the sweep runs is deleted, one written 47 hours before is kept; a Mathis receipt whose card is `interrupted` is kept at 3 days and deleted at the first sweep 2 days after the card is done.
17. **Regression, whole PUT with a base:** a CRM PUT with a stale `baseVersion` and `?force=1` answers `Conflict` and writes nothing; with the current `baseVersion` and `?force=1` it lands; with `baseVersion` over no row, `Conflict`. A level 2 whole lists-record PUT with `baseVersion` answers 403 `whole`. Before G1 the stale PUT was written and the colleague's school dropped (api/data/[key].js:630-648, 763-768, 1005-1011).
18. `skipped`: a request of `add` supplier X (stored by a colleague first: `exists`) and `set` X's phone answers `skipped` for the `set`, and the colleague's phone stays.
19. Stored bare strings: a `set` on a supplier stored as `"Acme"` and on an employee stored as `"Jon Smith"` find them, write those two back as objects, and leave every other entry as stored; a `remove` of a bare-string cost code removes it.
20. Size: 2,001 operations, or a body over 1 MB, answers 413 with nothing written.
21. **Remove with `expect`** (PR4 D5 as refined): a `remove` whose `expect` equals the stored entry removes it; one whose stored entry has a field a colleague changed answers `Conflict` with the stored entry and removes nothing; a sales `remove` of a CRM person compares every CRM field; a field the caller is not sent (a supplier's phone, for a caller below level 3) is never compared. **Regression** against rev 2, where a page remove carried no `expect` and removed the colleague's newer entry.
22. **`Refused` on a miss with the version unchanged** (PR4 2.8, N-J7): the statement stubbed to miss with nothing changed answers 409 `Refused` after one attempt, never `Busy` after six, with nothing written and no receipt; the same for a whole PUT with a base (through `missAnswer`). A miss with the version moved is tried again (T2).

### G2: The page list block, and the lists record (build 6)

**Needs:** PR 4's G1b on all four pages (build 5's block), and G1.

**Content (T, P, K; Mansio regenerated):**
- the list block (2.8), with `rid`s, the splitter, the stamps per path, rule 8 by elapsed times, the 24-hour settle, and its keys in PR 4's message list, retry timer, leave prompt, Sign Out question and sign-in note; the identity test. No journal, Web Lock or clock offset;
- Manage Lists, the Suppliers tab (with `_supNew`), Procurement's add, the CRM pick lists and the seed move to operations (2.8); the carry-over is dropped;
- `_listsSaving` follows the list block; `closeModal` sends a waiting `set` first;
- `pollLists` re-applies instead of replacing, and waits for `focusout` (2.8, L4, L5);
- Paving and Kiewit gain the supplier rename composite, its merge question (D6), `_supAfterPORename` and `_poRereadWhenSettled`; all three keep an unfinished composite as a follow-up;
- `FCT_PAGE_REV` '5' → '6' (tracker.html:4298; paving.html:3708; kiewit-pinetree.html:3534; Mansio generated);
- `FCT_RECORDS_LISTENS` gains `lists` (inert until G6).

**Why it is safe alone:** the server takes both kinds of save (G1). Old tabs keep saving whole lists as today, which can still write over newer entries, as today, until G5. A build-6 page's operations land on whatever an old tab wrote, so it loses nothing of its own.

**T (G2):**
1. **Regression:** a Manage Lists name typed as five keystrokes sends one `rename` on `change`. Before: five whole PUTs (`_modalFieldUpdate` on `input`, 30362), counted at the stub.
2. **Regression:** remove after a poll reordered the list (a colleague's add before it) removes the entry whose remove button was pressed. Before: the splice by the captured index (30411) removes its neighbour.
3. **Regression:** a poll that lands while a change is out or failed keeps the change on the page and sends it. Before: `Object.assign(lists, incoming)` (42056) drops it while the banner says it was kept.
4. **Regression (two current tabs):** tab A adds supplier X; tab B, from a read before X, edits supplier Y's phone. Both are stored. Before: B's whole save drops X.
5. **Regression (Mathis between read and write):** a stored entry removed (as Mathis would, through the endpoint) after the page's read; the page's next change to another entry lands and the removed entry stays removed. Before: the page's whole save brings it back.
6. **Regression:** an equipment add with a name already listed is refused on the page and by the server (`exists`). Before: a second entry (30448).
7. **Regression:** a new supplier row left blank sends nothing. Before: `{name: ''}` stored at once (29887-29897).
8. **Regression:** Paving's supplier rename moves the division's purchase orders. Before: the PO keeps the old name.
9. **Regression:** a panel with a box in focus is not redrawn by a poll until `focusout`. Before: `renderAllListPanels` under the cursor (42058-42059).
10. Below level 3 on a build-6 page (level 2, Turf): Procurement's add stores the name; nothing the page sends at level 1 or 2 changes a stored rate or supplier detail (the seed included). A **guard**: S7 already kept them for whole saves, and the endpoint must too.
11. **Parked, with the tab hidden** (PR4 N-J9; regression against rev 2, whose re-send rode `pollLists`, which returns in a hidden tab, 42033): four `Busy` answers park the key with its line; the tab is hidden; the block's retry timer re-sends the same request (same `rid`) a minute later and it lands, and the line goes. Nothing is sent while the session is over (`_fctSessionOver`). A poll read taken while it is parked re-applies the parked operations onto the read instead of replacing them. A field changed since by a colleague is decided by rule 8 with the operation's own stamp.
12. **Leave prompt** (PR4 2.9): `beforeunload` asks with an operation waiting, out, parked or to finish, a diff not yet made, or a nameless new supplier row with text in it, and not otherwise; not for a refused request's operations (they have left the queue) or a key marked signed out; never while `_loggingOut` (its only exemption). A stub that answers Stay lets the request finish and land. There is no journal: nothing is written to localStorage by the list block (a check of the keys before and after).
13. A lost answer: the same request sent again lands once (the stub drops the first answer after writing; the second send carries the same `rid` and is answered `replayed`).
14. The identity of the list block on T, P and K; `node scripts/build-kiewit-mansio.js --check`.
15. **Guard:** daily rows, job saves and the index save unchanged (PR 4's suites pass).
16. **Browser check** on T, P, K and Mansio: Manage Lists (type a name, a rate, remove, add), the Suppliers tab (add, edit, rename, a case-only rename, merge, delete), a Procurement vendor add at level 2, the CRM Lists modal, a parked line (stub server answering 503) with the tab shown and with it minimised, two lines in a row (a parked list, then a job's refusal) both readable, the leave prompt, Sign Out with a parked list change, a session that expires with a list change waiting (the not-saved line, the sign-out with no "Leave site?", the sign-in page naming the list).
17. **Regression (S-S1, now from the live page):** a supplier added, the answer lost (the stub writes, then drops the connection), the page offline; a colleague deletes the supplier; the page comes back online and re-sends with the same `rid`: answered `replayed`, the supplier stays deleted. Before rev 2's receipts, the re-send re-inserted it.
18. **Regression (rule 8 by elapsed times, PR 4's example):** a rate set at t0 waits behind a slow request; a colleague's `set` of the same rate lands at t0 + 30 s; the page's `set` answers `Conflict` at t0 + 35 s with `age` 5 s: the colleague's value stands and the not-saved line is shown. A rate set after the colleague's write (`elapsed < age`) is sent again and stored. The same results with the page's clock 5 minutes fast and 5 minutes slow throughout. **Clock corrections** (regression against rev 2's `since + lo`, as PR4 G1 T17 against its offset range): the page's wall clock set 2 minutes forward between the change and the answer: the colleague's later value stands (a page value newer by less than 2 minutes is listed as not saved too: the safe side); set 2 minutes back with the monotonic clock steady: the results of a clock left alone; a negative `age` keeps the stored value. Under rev 1's one-minute window the page's older value overwrote it.
19. **Regression (S-S6):** type a rate and close Manage Lists at once: the refresh-rates POST goes out only after the rate's `set` has landed, and the stub prices from the new rate. Built without `_listsSaving` following the block, the POST goes first.
20. **Regression (S-S11):** on Paving, after a supplier rename, a later save of a split order's delivery row carries the new supplier name. Before: P has no `_supAfterPORename`, and the row's next whole save puts the old name back. A composite answered `po_error: 'busy'` is sent again at the retry timer's next run (60 s, shown or hidden) and clears.
21. **Regression (S-S12):** a poll between typing a new supplier's phone and typing its name keeps the row and the phone.
22. A 413 from the stub splits the request in two and both halves land; nothing is shown as refused.
23. **A delete against a newer change** (PR4 D5 as refined; regression against rev 2, where the page's remove carried no `expect` and removed it): tab A presses remove on supplier X and the stub delays its request; tab B changes X's phone and lands; A's remove answers `Conflict`: X stays with B's phone, and A is told its delete was not saved. A remove made after B's change (A read X with B's phone, or `elapsed < age`) removes it. A remove of an entry nobody changed lands at once. A remove of an entry B renamed since answers `Conflict` with `followed`: removed under the new name only where A's remove is the newer, with "had been renamed" in A's line.
24. **Signed out** (PR4 2.9; regression: before, a 401 on a list save showed "kept locally" and the next `pollLists` replaced the change): an endpoint answer of 401 marks the key signed out, its line says the change was not saved and to make it again after signing in (never "kept"), no retry or poll re-sends it, and a read re-applies onto it. `logout()` (from the next read's 401) leaves with no prompt and writes the sign-in note naming the list beside a parked job. **Sign Out** with a parked list change asks in the page; Cancel stays signed in and the retry lands it.
25. **Messages** (PR4 N-J6): a parked list, then another list's refusal, then a job's not-kept line, then the out-of-date line: all four lines readable at once; the parked line goes when its key lands and the others stay; closing one line closes only that one.
26. **Refused once, per request** (regression against rev 3's refused mark on the key, 10.1 finding 4): a 409 `Refused`, a `Reload` without `wipe`, a 404 `Not a list` and a 405: one request each, one not-saved line, its operations off the queue and their paths back to the shadow's values, no re-send by the retry timer, a poll or a later diff, no leave prompt for them. **With operations waiting behind it** (a rate `set` made while the refused request was out): the waiting `set` goes as the next request and lands; until it lands the leave prompt and Sign Out count it, and a poll read taken meanwhile keeps it on the screen. Built with rev 3's key mark, the read wiped the waiting `set` off the screen, the prompt did not count it, and closing the page lost it with no word. A `refused` result inside a 200 answer drops only its own operation.
27. **The 24-hour settle, part by part** (PR4 N-J11; regression against rev 3, which dropped every operation the read did not show): a request whose answer was lost, re-sent unanswered (the stub offline) until the page's clocks show 24 hours since its first send: not sent again with its `rid`. The stub's list not written since (`age` larger than the elapsed time): its operations go as a new request and land. The stub's list written since: an added entry absent is not added again and a removed entry still present is not removed again, both listed as "may have been saved and then undone"; a `set` whose field still holds `expect` goes again in a new request and lands; a `set` whose field a colleague changed answers `Conflict`, the colleague's value stands (rule 8: an elapsed day against a younger `age`), and the not-saved line is shown; an operation the read shows counts as landed and is not sent. The page's wall clock jumped forward a day: the settle comes early (the safe side); the wall clock set back a day with the monotonic clock running: it does not come late.
28. **Stamps per path:** a supplier's phone typed at 10:59 in a `set` that waited behind a request parked since 09:00, against a colleague's 10:30 change of the phone: the person's value (the phone's own stamp, not the request's). A second keystroke burst on the same box while its `set` waits keeps the first burst's stamp.
29. **Regression (a replayed `Conflict`, 10.1 finding 2):** colleague A sets supplier X's phone to c at 09:59:30; the person changes it from a to b at 10:00:00; their request [set phone, set website] lands the website at 10:00:01 with the phone's result `Conflict`, and the stub drops the answer; colleague B sets the phone to d at 10:02:00; the request is sent again at 10:03:00 and answered `replayed` with the phone d and an `age` of 60 s: B's d stands, nothing more is sent for the phone, and the person's line says their value was not saved. Built with rev 3's replay `age` (the recorded read's, 210 s against an `elapsed` of 180 s), the page sent b with `expect` d and overwrote B's newer value without a word.
30. **A duplicated tab** (10.1 finding 1): the page duplicated with the browser's Duplicate Tab (sessionStorage copied) makes its own `_listPageId`, so its first request's `rid` differs from the original's, and a change made in each lands; neither is answered `replayed`. The list block writes no id to sessionStorage or localStorage (a check of both before and after).
31. **A lost answer, then a refusal** (10.1 finding 9): a request whose first send the stub writes and then drops; before the re-send, the stub's floor is raised (it answers 409 `Reload`), and in a second case it answers 403. The line says the change may have been saved and to check the list, never "not saved"; the key is read at once and the screen shows the stub's stored list, the change included. A request refused with no lost send says "not saved", as before.
32. **A change before the first read** (10.1 finding 5): the lists read fails at load; the person adds an employee; nothing is sent; the line says "not saved yet: the list has not loaded … It is sent once the list loads", with `until`, and the leave prompt counts it; the next read is answered, the add is re-applied onto it and sent, it lands, and the line goes. Never m2's "that change was not saved. Reload the page, then make it again" while the change is kept.

### G3: CRM records (build 7)

**Content (T and P for the CRM; K raised with them):**
- the CRM keys join the list block: `saveCrmPeople`, `saveCrmCompanies`, `saveCrmOpportunities`, `saveCrmFields`, `saveCrmTouches`, `saveCrmStatusLog` (and P's three) diff into operations (2.8); `saveCrmCompanies`' one-at-a-time queue (12466-12477) is replaced by the block's, and with it go `_crmCosSave`, its own `beforeunload` handler (12480-12484; PR4 N-J15 names it as one that ignores `_loggingOut`) and `_pollCrm`'s companies skip that reads it (42302-42328), so the block's handler is the only leave prompt for CRM keys (2.8, "Leaving the page") and `_pollCrm` re-applies instead of skipping. Paving has no such queue or handler;
- the CRM loads move to `apiGetChecked` (L16, 2.8 "Reads");
- touches and the status log as adds with server trimming;
- CSV Append and the schools import through the diff as import requests (the splitter); CSV Replace all as its own branch: a fresh read, one whole PUT with base and force through `apiPutAnswer`, no diff, `Refused` and a `Conflict` on an unchanged version shown once and never re-sent, a lost answer settled by a read (L10, 2.8);
- `_pollCrm` re-applies instead of replacing;
- Lucius fields and spots join here if D7 is taken (status changes as `set`, a scan's results as `add` and `set` of scan fields that never touch `status`, "Remove stale fields" with `force`, `_luciusLoadCache` through `apiGetChecked`);
- `FCT_PAGE_REV` '6' → '7' on T, P and K (Mansio regenerated), so every page shares one build number; K keeps its unreachable CRM code, whose whole saves G5 refuses (Kiewit has no CRM, 2.12);
- `FCT_RECORDS_LISTENS` gains `crm`.

**Why it is safe alone:** as G2. The Replace all PUT carries `baseVersion`, which the server checks from G1.

**T (G3):**
1. **Regression (two tabs):** tab A adds person Q; tab B, from a read before Q, edits person P. Both are stored. Before: B's whole save of `fct_crm_people` drops Q.
2. **Regression:** a person deleted in tab A and edited in tab B: the person stays deleted and B is told. Before: B's whole save brings the person back. The other order (PR4 D5 as refined): tab B edits a person and lands after tab A's delete was made but before it landed: the person stays with B's edit and A is told its delete was not saved.
3. **Regression:** CSV Replace all stores the file's rows (companies keep the stored schools). Before: refused by the wipe guard every time (api/lib/wipe-guard.js:283-306).
4. **Regression:** a touch added in two tabs at once: both stored, trimmed by the server's rule. Before: the second whole save drops the first's.
5. **Regression:** `_pollCrm` during an unsaved edit keeps the edit.
6. A status change logged by two tabs keeps both log entries.
7. Levels: level 1 and 2 refused on every CRM key by the endpoint; Kiewit refused.
8. **Browser check:** People, Companies, Schools, Opportunities, Fields, a touch, a CSV Append and Replace all, on T and P.
9. **Regression (S-S4):** the page reads companies (v1); a colleague adds school S (v2); the page edits a company (applied on v2, `read` v2 ≠ base v1, so `base.v` stays v1); the person runs Replace all: it plans on a fresh read, keeps S, and lands. A variant that sends the PUT with the page's old base answers `Conflict`. Built with rev 1's adoption, S was erased without a word.
10. **Regression (S-S7):** a failed read of `fct_crm_people`, then a person's edit: no `remove` is sent, and the edit waits for the first answered read, with the not-saved-yet line (`until`, 2.8) and the leave prompt counting it; once the read is answered, the edit is sent and the line goes. Before: the load took the failure as `[]` (12223-12225).
11. **Regression (D-F3):** a CSV Append of 2,000 filled contacts (about 1.2 MB of operations) lands in parts; a 3,000-school import lands in parts. Under rev 1's single request of 2,000, the server answered 400 and the page marked the import refused.
12. A person's edit made while an import is being sent goes in its own request, not inside an import part.
13. **Regression (S-S14):** Replace all sends exactly one PUT and no operations. Under rev 1 the save functions ran the diff beside it.
14. `node scripts/build-kiewit-mansio.js --check`; `FCT_PAGE_REV` is '7' on all four pages.
15. **Replace all refused once** (PR4 N-J7): a stub answering 409 `Refused`, and one answering `Conflict` while its key keeps the version the PUT was sent on: one PUT, one read for the second, one not-saved line, no second PUT, no retry. A lost answer with the file's rows stored: shown as saved, no second PUT; with the version unchanged: sent once more and lands.
16. **One leave prompt for CRM keys** (10.1 finding 8): `_crmCosSave` and its `beforeunload` handler are gone from tracker.html (a source check); a companies edit waiting or out raises the block's prompt and no other; while `_loggingOut` is set (a sign-out after a 401) no prompt is raised. Before (build 5): `_crmCosSave`'s own handler asked a second time for the same companies save, and asked during a sign-out too, since it ignores `_loggingOut` (tracker.html:12482-12484; PR4 N-J15).
17. **Replace all counts for leaving** (10.1 finding 7): while a Replace all waits for the key's queue, while its PUT is out (the stub delays it), and while a lost answer is being settled, the leave prompt asks, Sign Out asks in the page, and `logout()`'s sign-in note names the key; once it lands, none of them counts it. Built without `replace`, the page closed with the import out and no prompt.

### G4: Templates, scale entries and unit settings (build 8)

**Content (T, P, K; Mansio regenerated):**
- templates: `_csSaveAsTemplate`, `_csDeleteTemplate` through the diff; `_csEnsureTemplates` reads with `apiGetChecked` on every menu open (L6, L16);
- scale entries: `_soeSendConfirm`, `_soeDeleteManual` through the diff; `_pollSoe` re-applies;
- `fct_soe_units` (if D7): `saveSoeUnitOverrides` sends a `set` per changed map key through the endpoint (2.8), with rule 8 on `Conflict`. Its bid-unit rewrite of every job is PR 4's job saves;
- `FCT_PAGE_REV` '7' → '8'; `FCT_RECORDS_LISTENS` gains `cs-template` and `scale`.

**T (G4):**
1. **Regression:** two or more templates stored when tab B's menu was read, for example [Y, Z]. Tab A saves template X. Tab B deletes Y. After G4, X and Z stand and Y is gone. Before G4, B's whole PUT of [Z] drops X (`checkWipe` lets it through: it adds nothing, api/lib/wipe-guard.js:291). (With a single cached template, B would send `[]`, which the empty-array guard refuses before G4 too, api/data/[key].js:729-741, so the test would pass on old code.)
2. **Regression:** the template menu opened in a tab shows a template saved in another tab since. Before: `_csTemplates` is never read again (48272-48277).
3. **Regression:** two tabs send scale entries at once: both stored. Before: the second drops the first's.
4. Levels: templates at Turf level 2 refused, Kiewit level 2 allowed; scale entries and unit settings below level 3 refused.
5. **Guard:** applying a template still writes the job's schedule through PR 4's path with `force` and the base; G4 changes no schedule save.
6. **Browser check:** save as template, apply, delete, on T and K; a scale entry sent and removed on T; a unit changed on T and P.
7. **Regression:** a failed template read, then a template saved: the save sends one `add` and no `remove`. Before: the menu took the failure as `[]`.
8. Unit settings: two tabs change two units: both stored; the same unit in both: rule 8 decides by elapsed times, and the not-saved line is shown where the stored value stands.

### G5: The gate

**Content (server only):**
- the whole PUT and PATCH rules of 2.6 for list keys, in 2.6's order: the build gate `pageRev(req) < MIN_LIST_REV` → `refuseOldPage`; then `LIST_LEVELS`; then PR 4's base rules (`baseUpdatedAt` 400; `baseVersion` conditional; no base create-only);
- S7's branch removed (api/data/[key].js:679-727);
- the contacts rename route refuses a caller below `MIN_LIST_REV` with `reload` (2.6);
- `X-FCT-Min-Page-Rev` on the job index GET: `MIN_LIST_REV` for a caller `mayWriteListsIn` the division, else PR 4's job floor (2.4, D2);
- `logRefusal` for every refusal (the account, the build, the browser).

**Why it is safe alone, and only after G4:** every current page (build 8) writes list keys only through the endpoint and, for Replace all, a whole PUT with a base. Old tabs are refused with words they already show as not kept (2.7), never a 403. Nothing on a daily-row or job path changes.

**T (G5):**
1. **Regression (old builds 2, 3, 4 and 5, lifted `apiPut` from b2, main, head, m2 and the PR 4 page, at level 3):** the stored lists hold an entry added after the old tab's read; the old tab saves its whole copy. After G5: 409 `Reload`, the banner without "kept", the entry still stored, one request per save. Before G5: the old copy is written and the entry is gone. The same from a build-6 and a build-7 page for a key it had not moved (a CRM key from build 6).
2. **Regression (old Procurement add, lifted `_procAddSupplierNow` from b2, main and m2, at level 3):** exactly four GET and PUT rounds, then the error "The supplier was not added: This page is out of date…", the vendor still on the row, nothing stored. Before G5: the add lands (the m2 server takes `baseUpdatedAt`).
3. **Regression (old CRM, templates, scale):** each old save refused, shown not kept, nothing stored; `saveCrmCompanies` sends no second request by itself.
4. **Regression (old rename):** an old Turf tab's rename (lifted `_supRenamed` and procurement.js's `rename`) leaves the list, contacts, Procurement rows and purchase orders all under the old name, with both banners shown as not saved. Before G5 both halves land and the test finds the new name, so it fails. It also guards the pairing: with the list gate alone and the contacts route open, the test finds the split (list old, records new).
5. **Regression:** the job index GET answers `X-FCT-Min-Page-Rev: 8` to a Turf level 2 and a Kiewit level 2 login, so a build-5 `apiGetChecked` shows the out-of-date line. Before: 5.
6. **Guard:** a build-5 tab's job save and every build's daily-row save still land.
7. **Guard:** a build-8 page's Replace all with base and force, and endpoint calls, all land.
8. Levels on the whole PUT: a level 1 PUT of a CRM key with a valid base, from build 8, refused 403. **Regression:** before, stored.
9. A PATCH of a list key from build 7 refused `Reload`; from build 8 without a base over an existing row, `Conflict`.
10. **Regression (D-F4):** main's lifted `apiPut` at level 2 saving a Manage Lists cost code shows "This page is out of date, so the change was not saved…" without "kept". Built with the level check before the build gate, it showed "Your edits are kept locally" (5515, 5728).
11. **Regression (D-F4):** the old Procurement add at Turf level 2 makes four rounds and then gives the reload line. With the level check first, it stopped after one round with the level wording.
12. **Regression (D-F11):** the job index GET answers PR 4's job floor (5) to a Turf level 1, a Paving level 2 and a Kiewit level 1 login, so their build-5 to 7 tabs show no out-of-date line for lists. A build-6 Paving level 2 tab's job and daily saves land.
13. **Guard (PR 4's 401 stays on schedules only, R19):** a build-4 Turf and a build-4 Kiewit tab's template save (lifted `_csPersistTemplates`, tracker.html:48278) answers 409 `Reload` after G5, never 401, and sets no `fct_signout_note` cookie, so the tab stays signed in and shows the reload line. The same tab's template apply (lifted `_csApplyTemplate` and `_csScheduleSave`, a schedule save of the job) answers PR 4's 401 with the cookie, before G5 and after it: PR 5 changes nothing there.

### G6: Mathis pick-list and supplier kinds

New module `kinds/lists.js`, registered in `kinds/index.js` MODULES (head:api/lib/mathis-actions/kinds/index.js:51-55).

**Also in G6:** `invoke.js` sends `X-FCT-Page-Rev` = `max(MIN_PAGE_REV, MIN_LIST_REV)` (head:api/lib/mathis-actions/invoke.js:113 sends `MIN_PAGE_REV`), so the endpoint's build check (2.5 step 2) and, once G5 is live, the list floor let Mathis's calls through; every other handler's floor is 5 or less, so they are unaffected. It moved here from G1 (2.13). A test: a G6 kind's call carries 8, and a job PUT made through `invoke` directly with that header (job floor 5), and a PR 3 kind's write (a `po` edit), still land with it. The test calls the job PUT through `invoke`, not through a PR 4 kind, so G6 does not wait for PR 4's G2 (section 3).

#### list.entry.add, list.entry.edit, list.entry.delete (family `pick-list`)

- **H:** `data/[key]` POST `fct_lists` (or the division's) with `atomic: true`, a `rid`, and one operation: `add` (employees: name, job class, both rates; equipment: name, unit cost; cost codes: value, description; strings), `set` (employee job class and rates, a machine's unit cost, a cost code's description), `remove`. Renames are not offered (section 4).
- **P:** level 3, admin, platform in the division (Turf, Paving, Kiewit, Mansio), by `levelIn`; register machines refused with the Equipment Rename pointer.
- **C:** the table above. Edits show before → after. A rate set to 0 or blank shows as such and needs the user to have said so (the builder refuses an empty value it was not given).
- **D:** delete is red, typed (the list-entry chain). Never multi.
- **F:** `printOf({key, list, entryKey, nth, of, entry as stored or null, predecessor key (for an add)})`.
- **U:** add: the delete card; edit: `set` back while the entry is as the card left it; delete: `restore`. None for a duplicate's delete (addressed with `nth`), said on the card.
- **Multi:** edits only, up to 25 entries of one list ("set these four laborers' prevailing rate to 52.10").
- **R:** `fct-records {kind: 'lists', division, lists: [name]}`. Listener (G2): the owed read is `pollLists`' read with 2.8's re-apply.

#### supplier.add, supplier.edit, supplier.delete, supplier.rename (family `supplier`)

- **H:** POST with `atomic: true` and a `rid`: `add` (name and details), `set` (state, address, phone, website), `remove`, `rename` (with `merge` when the user confirmed a merge on the card).
- **P:** level 3, admin, platform, all four divisions (D3: no Mathis supplier kind at Turf level 2, though Procurement adds names there).
- **C:** the table above. A rename's card counts the contacts, Procurement rows and purchase orders under the old name at preview (Turf: `supplier_contacts`, `procurement_items`; all: the division's purchase orders), says "Merge" in red where the new name is already listed as another supplier, and says that a merge cannot be undone. A rename that changes only letter case or spacing shows no Merge and says "the same supplier, renamed".
- **D:** delete typed (the supplier chain). Afterwards (Turf): "<n> saved contacts stay under this name; they come off the list of suppliers but not off the contacts" (L14).
- **F:** the entry as stored; for a rename also the target key's entry or null.
- **U:** add: delete card; edit: set back; delete: `restore`; rename: rename back and the composite back, while nothing moved under the new name since; merge: none, said on the card.
- **R:** `lists`, plus `supplier-contact`, `procurement` and `po` for a rename (PR 3's kinds), so open Procurement and PO pages read again.

**T (G6):** T1-T9, plus:
1. A rename whose composite fails part way shows the done card with the part left, and "Finish the rename" runs the same operation again.
2. A merge shows red and has no Undo.
3. Paving: a rename moves POs only (no contacts or rows there).
4. A machine rename is refused with the pointer; an employee or cost code rename is refused with "rename it in Manage Lists" (section 4).
5. A case-only supplier rename ("acme" to "Acme"): the card shows no Merge, and after Confirm every contact is live.
6. A duplicate machine's delete card offers no Undo and says why.

### G7: Mathis CRM kinds

New module `kinds/crm.js`.

#### crm.person, crm.company, crm.opportunity, crm.field (add, edit, delete), crm.list (add, delete) (family `crm`)

- **H:** POST to the CRM key with `atomic: true` and a `rid`: `add` (an id made by the server, `uid()`'s form), `set`, `remove`. A status change on a company or opportunity also adds the status-log entry the page writes (`logCrmStatusChange`, 14644-14665) in a second call; its failure is reported, not hidden. A `crm.list` value goes to the named CRM list of `fct_lists`.
- **P:** Turf and Paving: sales, level 3, admin, platform, by `levelIn` and the CRM tab rule (`crmTierIn`, head:api/lib/mathis-data/planning.js:490-493). `crm.field` and `crm.list`: Turf only. Kiewit and Mansio refused.
- **C:** the record's CRM fields as the CRM tab shows them, at sales, level 3 and admin alike (D4), including an opportunity's value, as the CRM datasets already show sales (`value` and `weighted_value` at `need: 'sales'`, head:api/lib/mathis-data/planning.js:546-549).
- **D:** typed (the CRM chains). Never multi.
- **F:** the record's shown fields, by id.
- **U:** add: delete card; edit: set back; delete: `restore` (the tombstone's snapshot, with its old position).
- **Multi:** edits only, up to 25 records of one type ("mark these five opportunities Lost, reason Price").
- **R:** `fct-records {kind: 'crm', division, keys: [...]}`. Listener (G3): the owed read is `_pollCrm`'s with re-apply.

**T (G7):** T1-T9, plus: a status change adds its log entry; a value removed from a CRM list leaves records holding it as off-list, as `crmListRemoveItem` does (16586-16599), and the card says so.

### G8: Mathis template and scale kinds

New module `kinds/templates.js` (templates and scale entries).

#### cs.template.add, cs.template.delete (family `schedule-template`)

- **H:** POST to the division's templates key with a `rid`: `add` of `{id, name, rows}` where the rows are made from a job's saved schedule (read with PR 4's `readVersioned`) by the same mapping as `_csSaveAsTemplate` (48284-48299, ported, with a parity test over lifted functions); `remove`.
- **P:** Turf level 3, admin, platform; Kiewit and Mansio level 2 and up (PR4 D2); the job must be active in that division with a saved schedule.
- **C:** Template, Tasks (count), From job (identity). No dates, no money.
- **D:** delete typed (template chain).
- **F:** the template as stored (by id); for an add, the job schedule's version and the name's absence.
- **U:** add: delete card; delete: `restore`.
- **R:** `fct-records {kind: 'cs-template', division}`. Listener (G4): the menu reads on open anyway; an open menu reads again.

#### soe.manual.delete (family `scale`)

- **H:** POST `remove` by id, with a `rid`.
- **P:** level 3, admin, platform.
- **C:** the table above.
- **D:** typed (scale chain).
- **F:** the entry as stored.
- **U:** `restore`.
- **R:** `fct-records {kind: 'scale', division}`; listener: `_pollSoe`'s read with re-apply.

**T (G8):** T1-T9, plus: the template rows parity test (Mathis's mapping equals `_csSaveAsTemplate`'s on five schedules with dividers, milestones and "same time as" links); a template from an archived job refused.

---

## 4. Excluded, with reasons

- **CRM CSV import and "Replace all" from chat:** the owner's rule (bulk and CSV imports stay on the page). G3 makes the page's own import work (L10).
- **Renames other than suppliers, from chat** (employee names, machine names, cost code values, field types, job classes, infill types, CRM pick-list values): other records store these by name or value (daily rows, timesheets, bid lines, job fields, CRM records), and only the supplier rename carries its references along. The page lets level 3 rename in Manage Lists knowingly. Machines are renamed on the Equipment Rename page, whose register `renameForSave` enforces (api/lib/equipment-rename.js:703). A CRM pick-list rename rewrites records across four CRM keys (`_crmRewriteListValue`, 16630-16643): it stays on the page.
- **Unit settings from chat** (`soe.units.edit`): it rewrites bid units on every job (`_soeSetUnit`). The plan excluded it. The key itself is versioned if D7 is taken.
- **Adding a scale entry from chat:** its figures come from the page's cost aggregation (`_soeSendFromCT`, `buildProjectSubCodeAgg`), which no server code reproduces. Mathis removes entries only (D9).
- **Applying a template to a job:** that writes the job's construction schedule, which PR 4 versions (PR4 W18, `force` with the base). A Mathis apply would be a PR 4 `conschedule` kind, not a PR 5 one. From an old tab the apply is a schedule save, which PR 4 answers 401 with the sign-in note (PR4 2.5 step 1, D21); PR 5 leaves that as it is (G5 T13).
- **Construction schedule rows and a job's own fields:** PR 4.
- **Copy Bid:** a job-record write PR 4 versions (PR4 section 4 sends "templates and copies" to PR 5; the copy is a bid copy, not a list, and stays with the job saves).
- **`fct_cost_rows`:** Cost Tracking's rows, with their own keeper (money part 2's cost-rows branch, api/data/[key].js:937-968). PR 4 leaves them unversioned (PR4 D6) and the plan gives them no PR 5 item. Named for a later PR.
- **`fct_crm_news`:** written only by the server (1.1).
- **`fct_lucius_config`:** one shared setting saved whole; not a list.
- **The orphan `/api/scale-manual` endpoint:** excluded by the plan; no page calls it.
- **`/api/dropdown-lists`**, which any login can write: not a PR 5 key. The R7 pattern (task 29) or PR 7.
- **CRM touches and status-log deletes:** no page deletes one.
- **Supplier contacts:** PR 3's kinds.
- **User-login management, recipient-group deletes, email:** not from chat (owner's rule).
- **A supplier add at Turf level 2 from chat** (D3).
- **Supplier merges' Undo, and a duplicate's delete Undo:** none (2.13).
- **The lists carry-over from the browser:** dropped (L17), not moved.

---

## 5. Changed since the plan

1. **Old tabs:** the plan merges an old tab's whole-list save per entry with no reload. This spec refuses it with the reload line, as job saves are (D1, decided 2026-12-19). The plan's "worst case for an old tab is a removal that does not stick, with a banner" cannot happen as written: builds 2 to 4 show no banner on a 200 (`apiPut`, 5659-5735).
2. **Lists have no ids.** Entries are matched by folded name or value. Equipment duplicates already exist (L7), so a duplicate is addressed as the nth of a count.
3. **Saves fire on every keystroke** in Manage Lists and the Suppliers tab, sent at once, by index (L2, L3). The page half changes the call sites, not only the save function.
4. **Procurement's add** is the only old path with a base, and it ends with the server's detail after four 409s. The pages map's "kept changing" ending cannot be reached (1.5).
5. **The plan's one endpoint for the four lists records** is one route for every list key: lists records, CRM keys, templates, scale entries, and the adjacent keys of D7. It is `POST /api/data/<key>`, not a new function file.
6. **CRM pick lists live inside the Turf lists record**, so their writes are lists-record operations under CRM levels (2.12).
7. **CRM, templates, unit settings and Lucius had no server level check** (L11). PR 5 adds one.
8. **CRM "Replace all" was refused every time** (L10). G3 fixes it.
9. **Templates were read once per tab** (L6). G4 reads them when the menu opens.
10. **The supplier rename composite was Turf's only** (L9). It becomes one server operation for every division (D6), and the contacts rename route is retired for old builds in G5. A case-only rename is a relabel, which the composite must treat apart: `renameStatement` would soft-delete every contact.
11. **Money part 2's S7 and S10** already keep rates and supplier details on level 1 and 2 whole saves, and redact reads. PR 5 keeps those rules on the endpoint and removes S7's loop once no page reaches it (G5).
12. **Scale entries have no edit path** on any page. Mathis removes only.
13. **The plan's deletes table** ("per-entry endpoint plus tombstone | snapshot restore" for templates, scale entries and CRM records) is kept, using the existing `record_tombstones` table with kind `list_entry`.
14. **Lucius** (the plan's `crm.lucius`): its keys join the version check (D7) but get no Mathis kind.
15. **Paving has no templates and no CRM pick lists. Kiewit and Mansio have no CRM tab.** Their rows in the plan's catalog are narrowed to match.
16. **A separate list floor** (`MIN_LIST_REV`), so build 5 to 7 tabs keep saving jobs (D2).
17. **Each request at most once,** by a receipt in `record_tombstones` (kind `list_req`), kept 2 days (D12). The plan's endpoint had none, and its operations are applied to whatever is stored, so a request sent twice could undo a colleague's delete or re-add. With no browser journal (PR4 D19), the receipts serve a live page's re-send of a lost answer (for at most 24 hours, then a read settles it, 2.8) and Mathis's Confirm again on an interrupted card.
18. **The whole-copy wipe guards do not fit explicit operations.** The endpoint runs its own remove rule (2.5, 2.10).
19. **A failed read is not an empty list,** for every key the block holds (L16).
20. **No browser journal** (rev 3, PR4 D19): an unsaved list change is protected by the leave prompt and the retry timer while the page is open, and is not kept in the browser after it closes.
21. **The person's value wins by elapsed times** (rev 3, PR4 2.10 rule 8, D16): reads carry `age`, and the page compares how long ago the person made the change with how long ago the list was last written, never two clocks.
22. **A delete is weighed like an edit** (rev 3, PR4 D5 as refined): every page remove carries `expect`, so a remove of an entry someone changed since the page's base answers `Conflict` and goes again only where rule 8 says the delete is the newer.

---

## 6. Owner decisions (with recommendations)

- **D1: how list saves from open tabs are protected.** *Decided 2026-12-19: (b). The owner answered "Use both recommendations". This replaces the per-entry merge approved on 2026-12-17.*
  - **(a)** The plan's merge: an old tab's whole-list save is merged entry by entry, with no reload. People on old tabs see nothing, but their stale copy can write over colleagues' newer edits, and a removal or edit the merge drops answers "saved".
  - **(b)** The same as job saves: every writer writes with the version it read; tabs opened before the update are refused with the reload line; current pages re-apply the person's change on a clash.
  - **(c)** A mix: (b), but an old tab's save that only adds entries is let through.
  - **Recommend (b).** It is the treatment PR 4 gives job saves, with the same words. List entries have no ids and are saved on every keystroke, so an unversioned copy cannot be merged without reverting colleagues' work or bringing back removed entries, and old pages cannot show a banner on a save the server took. Under (b), a person on a tab opened before G5 who edits a list is told "This page is out of date, so the change was not saved. Reload the page, then make the change again." Every build already shows that as not kept. Build 5 to 7 tabs of people who can change a list show the out-of-date line within a minute (D2). Current pages never see a reload message from PR 5.
  - What changes under (a) or (c): G5 merges instead of refusing (2.1). G1 to G4 are the same.
- **D2: a separate list floor, and who is told to reload.** *Taken as recommended.*
  - **Recommend:** `MIN_LIST_REV` = 8, checked only on list keys. The job floor stays at PR 4's 5, so a build 5, 6 or 7 tab keeps saving jobs and daily rows. Only its list saves are refused.
  - **Recommend also:** the job index's header asks for build 8 only from people who can change some list in that division (Turf sales, level 2, level 3, admin; Paving sales, level 3, admin; Kiewit and Mansio level 2, level 3, admin), as `minPageRevFor` already asks a different floor by level (api/lib/page-rev.js:144-146). They see the out-of-date line within a minute of G5, a second time if they reloaded after PR 4 and before G5. Turf level 1, Paving level 1 and 2, and Kiewit and Mansio level 1 have no list save open to them, so they are not told to reload by G5 and their job saves go on.
  - The alternatives: raise the header for everyone (every build 5 to 7 tab at every level sees "This page is out of date. Reload the page before you make any more changes.", including people whose saves all still work); or raise `MIN_PAGE_REV` to 8 (build 5 to 7 tabs' job saves are refused too, and PR 4's refusal rule drops their unsaved job edits, PR4 2.9, for no gain on lists).
- **D3: Mathis supplier kinds at level 3 and admin only.**
  - **Recommend:** yes. No Mathis supplier add at Turf level 2, though Procurement adds names there. The documented rule is that levels 1 and 2 lose the supplier list everywhere, and Mathis follows the documented level. The page's add-by-name at level 2 stays (2.12).
- **D4: CRM cards for sales.** *Decided 2026-12-19: as recommended. The owner answered "Use both recommendations": Mathis CRM cards show sales an opportunity's value and weighted value.*
  - **Recommend:** Mathis offers CRM changes to the division's sales, level 3 and admin (Turf and Paving), and the card shows the record's CRM fields, including an opportunity's value and weighted value, as the CRM tab does and as Mathis's CRM reads already do for sales (head:api/lib/mathis-data/planning.js:546-549).
  - Why it needs the owner: the money rule says "sales sees job identity only". CRM records are not jobs, and the CRM is sales' own tab, but an opportunity's value is a dollar figure.
  - The alternative: sales gets CRM cards without value and weighted value. The tab would show sales more than Mathis does.
- **D5: an edit to an entry someone removed, and a remove of an entry someone changed or renamed.** *Follows PR4 D5 as refined in its final pass (N-J12).*
  - An edit to an entry someone removed is dropped and the person is told ("deleted stays deleted"). Bringing it back is the remover's Undo, or a fresh add.
  - A remove is weighed by rule 8 (D10) unless the entry is unchanged since the page's base. Every page remove carries `expect`, the entry as the page's shadow holds it (2.5): an entry nobody changed is removed at once; an entry a colleague or Mathis changed since answers `Conflict`, and the remove goes again only where the person pressed remove after that change (`elapsed < age`, 2.8). Otherwise the entry stays with the colleague's change and the person is told their delete was not saved.
  - A remove or rename of an entry renamed since (a `moved` tombstone) answers `Conflict` with the new name and is weighed the same way; a `set` follows the rename and lands (2.5).
  - Rev 2 had "a remove wins either way", as PR 4's D5 read before its final pass. PR 4 changed it because a delete retried minutes later removed a colleague's newer change unseen; PR 5 follows for the same reason. Mathis's removes already carried `expect` (2.13).
  - The alternative is a remove that always wins (rev 2).
- **D6: the supplier rename composite on Paving, Kiewit and Mansio.**
  - **Recommend:** yes. Their Suppliers tabs rename in place today, so the division's purchase orders keep the old name (L9). G2 gives them Turf's operation, merge question and page follow-up; the server moves the POs.
- **D7: the adjacent keys.** *Taken as recommended.*
  - **Recommend:** `fct_soe_units` joins the version check through the endpoint (a `set` per unit, G4) with a level 3 server check, and no Mathis kind. Lucius fields and spots join in G3 (status changes as `set`, scans never touching `status`, "Remove stale fields" as a confirmed batch), at Turf sales, level 3 and admin, with no Mathis kind. `fct_lucius_config` and `fct_crm_news` stay out (section 4).
  - The alternative: leave all three as today. A stale tab can then still write over newer statuses and unit settings.
- **D8: renames from chat.**
  - **Recommend:** suppliers only (section 4). Other names are references held by other records.
- **D9: scale entries from chat.**
  - **Recommend:** remove only (with Undo). An add's figures come from the page's cost aggregation.
- **D10: the same field changed by two people (or a person and Mathis).** *Follows PR4 D16 (decided in its final pass, S-S2).*
  - **Recommend:** PR 4's rule by elapsed times (PR4 2.10 rule 8): the endpoint's answer says how long ago the list was last written (`age`, by the database's clock, 2.5); the page measures how long ago the person made the change (a `{wall, mono}` stamp per path, elapsed = the larger of the two differences, 2.8). The person's value is written only where elapsed < age, so their change was certainly made after the list's last write before the attempt; otherwise the stored value stands and the person is told, in PR 4's words. No two clocks are compared, so a wrong or corrected computer clock cannot make an older change win (PR 4's one exception, section 8). Lists are written more often than jobs, so a person's newer value will be listed as "not saved" a little more often (they type it again); a newer stored value is never overwritten without a word.
  - Not chosen (as PR 4): rev 2's comparison of the change time with the server's clock through the clock offset `lo` (it went wrong after a clock correction, PR4 N-J4); rev 1's one-minute window (a change sent late inside the minute overwrites a newer confirmed change with no word to anyone).
- **D11: closing the page with a list change not yet saved.** *Follows PR4 D19 (decided in its final pass, S-S1).*
  - **Recommend:** PR 4's leave prompt and no journal. The one `beforeunload` handler asks whenever a list change is waiting, out or parked, or a CSV Replace all is waiting, out or being settled, as for a job change; its only exemption is `_loggingOut` (declared at tracker.html:4433 and latched by `logout()` at 4438-4439; the handler's check of it is PR 4's new code, PR4 2.9). Sign Out asks in the page first. The person who stays lets the save finish; the person who leaves anyway was warned, and the change is lost. Rev 2 also wrote list changes to PR 4's journal for replay at the next load; there is no journal now, for PR 4's reasons (PR4 2.9 "No journal").
- **D12: how long list tombstones and receipts are kept.**
  - A tombstone holds the removed entry: a rate, a supplier's details, a CRM person's phone and email. A receipt holds only statuses.
  - **Recommend (taken as recommended):** delete `list_entry` tombstones older than 30 days, and `list_req` receipts older than 2 days, in the existing sweep (api/cron/mathis-actions-sweep.js). The one exception: a receipt whose `rid` is a Mathis card's (`mathis.<action id>`) stays while that card is `interrupted` or `executing`, because Confirm again has no time limit (head:api/lib/mathis-actions/store.js:217-223).
  - Why: Undo lasts 24 hours, and 30 days leaves room to restore by hand. A page re-sends one request for at most 24 hours after its first send and then settles it by a read (2.8), so 2 days covers every re-send with a day to spare. Rev 2 kept receipts 4 days because PR 4's journal replayed for 3; there is no journal now (D11).
  - The alternative: keep tombstones as PO tombstones are kept (no expiry).
- **D13: CRM "Replace all".**
  - **Recommend:** fix it in G3 (a fresh read, a whole PUT with base and force). The page offers it and it is refused every time today (L10).
- **D14: Procurement's add on old tabs after G5.** *Taken as recommended.*
  - **Recommend:** accept four refused rounds and then the true message ("The supplier was not added: This page is out of date…"; the vendor stays on the row). The alternative (c2) keeps a second write rule for one old path (2.1).
- **D15: deleting a supplier leaves its saved contacts** (L14).
  - **Recommend:** leave the contacts, and say so on the card and in the page's confirm. Removing them with the supplier would need its own Undo; a later change can add it.
- **D16: `syncLists` never removes from the normalised tables** (L15).
  - **Recommend:** leave it in PR 5. The tables feed reports and timesheets; changing what they hold is its own change.
- **D17: three page commits (builds 6, 7, 8) or one.**
  - **Recommend:** three. Each is a reviewable size. The out-of-date line for lists comes at G5 only, whatever the number of builds, because the floor is raised only there: once per open tab for the people D2 names, and a second time for anyone who reloaded after PR 4 and before G5.

---

## 7. Re-check when PR 4 and money part 2 land as built

- **R1. `api/lib/job-version.js`** exports `VERSION_SQL`, `STAMP_SQL`, `AGE_SQL`, `readBase`, `readVersioned` and `missAnswer` as PR 4 final says (PR4 2.2, 2.8, N-J7). list-entries.js imports them. `missAnswer` answers `Conflict` where a non-job key's version moved and `Refused` where it did not. `readBase` checks the format of `baseVersion` for a list key and leaves `baseUpdatedAt` alone on a key that is not a PR 4 versioned key (PR 5 needs that until G5). If PR 4's final pass renamed or moved them, follow it.
- **R2. The floors:** `MIN_PAGE_REV` and `MIN_PAGE_REV_PRICING` at 5 and `MIN_READ_REV` at 3 (PR4 2.12). `MIN_LIST_REV` = 8 is new. The job index header follows 2.4.
- **R3. PR 4's page block** (PR4 2.9, final): the names `apiPutAnswer`, `_jobNotice(key, text, {until})`, the 60 s retry timer and its stand-down on `_fctSessionOver()` (tracker.html:5449-5451), the `{wall, mono}` stamps and rule 8's elapsed-time test, the signed-out mark, Sign Out's question in the page, `logout()`'s sign-in note writer and its latch release after 2 s, `switchDivision`'s removal of `fct_division` on `pagehide`, and `apiGetChecked` / `apiBatchGetChecked` with `{versions: true}` (5475, 5579). The list block reuses them; if PR 4 as built named them otherwise, the list block follows. There is no journal, no Web Lock and no clock offset to reuse, and no page id: PR 4's per-load `pageId` went with the journal, so the list block makes its own `_listPageId` for `rid`s, in memory only (2.5 step 3). `FCT_PAGE_REV` is '5' on all three pages before G2.
- **R4. One `beforeunload` handler** (PR4 2.9), whose only exemption is `_loggingOut`; the list block adds its condition (a list change waiting, out or parked) to it and adds no exemption.
- **R5. PR 4 W19** ("schedule templates: unchanged and out of scope") still holds as built, and `_csApplyTemplate` sends `force` with the base (PR4 W18). An old tab's apply is a schedule save and gets PR 4's 401 (G5 T13).
- **R6. `apiGetChecked`** still shows the out-of-date line for any GET whose header is above the build (5486-5487; head:5458-5459), and PR 4 did not make it do more.
- **R7. S7 and S10** as built: `keepLists`, `supplierKey`, `supplierName`, `LIST_REFUSALS` (api/lib/lists-keep.js), `redactLists`, `LIST_RATE_KEYS` (api/lib/money-redact.js:295-318). The endpoint's redaction equals `redactLists` (a test compares them).
- **R8. The S7 branch** (api/data/[key].js:679-727) and the level 3 lists checks (729-757) are where G5 expects them after PR 4's edits to the PUT.
- **R9. `invoke.js`** sends the header PR 4 left it with; G6 makes it the higher floor (head:api/lib/mathis-actions/invoke.js:113), not G1 (2.13). PR 4 puts its own `'bid-items'` entry in its G4; check nothing else in PR 4 as built moved the header.
- **R10. PR 3's owed read and `FCT_RECORDS_LISTENS`** on the merged pages (head:tracker.html:42230-42291 and twins), and head's floating-panel exemption in `_isEditing` (head:tracker.html:41817-41821). Then `node scripts/build-kiewit-mansio.js` and `--check`.
- **R11. Every server writer of a list key moves `updated_at`:** the data PUT and PATCH, the endpoint, `listWriteStatements` (api/lib/equipment-rename.js:1657-1688), the restore SQL (api/lib/data-backup.js:316-334). Grep `_lists`, `crm_`, `conschedule_templates`, `scale_manual`, `soe_units` and `lucius` writes in `api/` at build time (at m2 there are no others, 1.1).
- **R12. PR 4's T8 harness** (scripts/test-job-save-races.js with lifted functions over a stub server) exists; PR 5 extends it rather than starting another.
- **R13. F5** (sales not sent a job's contract, invoices or retention, in progress) touches no list key. Confirm.
- **R14. The intent families of 62eb4e0** (card wording, delete on the family's noun) as merged; the new families' collisions are checked against the final `intent.js`.
- **R15. scripts/test-supplier-contacts-sql.js, test-lists-wipe-guard.js and test-manage-lists-browser.js** (head:scripts/) pass after G1 and G2, changed only where their subject changed (the rename route in G5; Manage Lists' boxes by key in G2).
- **R16. Mansio:** every page change is made on kiewit-pinetree.html and regenerated, never by hand.
- **R17. PR 4's reads are opt-in:** a single GET carries `version` and `age`, and `_batch` `versions` and `ages`, only with `versions=1` (PR4 2.4; test-money-reads-refused-sql.js:304 pins the plain answer). G1 adds list keys to `_batch`'s versions under the same switch, and `version` to the whole PUT's answer when asked. If PR 4 as built covers list keys already, G1 T11's regression half moves to a guard.
- **R18. `record_tombstones`** has no reader that would take a `list_entry` or `list_req` row for a PO, daily row or line tombstone: every reader filters by kind (2.2). Re-grep `FROM record_tombstones` at build time.
- **R19. PR 4's schedule pattern excludes templates.** `VERSIONED_KEY_RES` and the gate that answers `refuseOldSchedule` must not match `fct_(kiewit_|mansio_)?conschedule_templates`: `isAllowedKey`'s pattern `/^fct_conschedule_[a-zA-Z0-9_-]+$/` (api/data/[key].js:229) matches the templates key too. PR4 2.3 says "not `_templates`"; check it as built. If it matched, an old tab's template save would sign the tab out with a note about a schedule change (G5 T13 catches it).
- **R20. PR 4's G1a and G1b** landed as PR4 3 describes: G1a opt-in with every existing suite passing unchanged; G1b with the requirement on, `FCT_PAGE_REV` '5', `MIN_PAGE_REV` and `MIN_PAGE_REV_PRICING` 5, `MIN_READ_REV` 3 and `refuseOldSchedule`. PR 5's G1 needs only G1a; G2 on needs G1b (section 3).
- **R21. PR 4's sign-in note** (`localStorage['fct_signout_note']`, written by `logout()`, PR4 2.9) holds names a page passes, so the list block's list names show in index.html's note without an index.html change. If PR 4 as built holds only job ids there, the list block's note line needs index.html's reader to take a name as given.

---

## 8. Build notes

- **New files:**
  - `api/lib/list-entries.js` (G1)
  - `api/lib/supplier-rename.js` (G1, moved code)
  - `scripts/test-list-entries-sql.js` (G1), `scripts/test-list-block.js` (G2-G4, lifted functions over a stub), `scripts/test-old-page-lists.js` (G5, lifted b2, main, head, m2 and build-5 functions)
  - kinds modules `kinds/lists.js` (G6), `kinds/crm.js` (G7), `kinds/templates.js` (G8), registered in `kinds/index.js` MODULES; families in `intent.js`; tools in `registry.js`
- **Changed shared code:** api/data/[key].js (POST, versions on list reads, the opt-in version check in G1, the G5 rules, S7 removed in G5); api/lib/page-rev.js (`MIN_LIST_REV`, and in G5 the list floor in the index header); api/supplier-contacts.js (the lib, then the retired route for old builds in G5); api/cron/mathis-actions-sweep.js (tombstone and receipt expiry); invoke.js (the header).
- **The list block** is word for word the same on T, P and K apart from key prefixes and the key table, with an identity test. Mansio is regenerated.
- **Unchanged rules:**
  - no schema change (tombstones and receipts use `record_tombstones`), so nothing for `neon-schema.sql` or the deploy's `run-schema.js` step;
  - no new npm packages;
  - no Anthropic API calls in tests; no production database;
  - every request far under the 4.5 MB cap: the page sends at most 1,000 operations and 800 KB a request, and the server refuses more than 2,000 or 1 MB with 413; a CSV Replace all is one whole copy (a few MB at most for the largest company list today);
  - no new 409 on any daily-row path; the endpoint's only 409s to a page are `Reload` (a build check or the remove rule) and `Refused` (a miss with the version unchanged, PR4 N-J7, or a receipt of another user's, 2.5; shown once, never re-sent); the whole PUT's Replace all also meets `Conflict`, which the page handles (2.8);
  - no new 401: an old tab's list save is answered 409 `Reload` (2.1); the only 401 an old tab meets near PR 5's keys is PR 4's, on a template apply, which is a schedule save (G5 T13).
- **Every PR 5 card** uses existing block types, so no console capability is added.
- **New in the browser:** nothing beyond PR 4's (its message list, retry timer, `performance.now()` stamps, the sign-out note key and cookie, PR4 8). The list block adds its keys to them; no localStorage key, no Web Lock, no journal.

**Risks accepted** (each named where it is decided):
- **Old tabs editing lists after G5** must reload and make the change again (D1). Every build says so truthfully; build 2 tabs show it only on a save.
- **A second out-of-date line** for list writers who reloaded between PR 4 and G5 (D2, D17).
- **Procurement's old add** costs four rounds before its message (D14).
- **Writers left on `NOW()`** (Equipment Rename's apply, the restore SQL, and, until G5 and again after a G5 rollback, old tabs' whole saves without a base: S7 below level 3, api/data/[key].js:704-710, and the generic upsert, 1006-1010) move the version but not always in time order. Nothing compares version texts (2.3). Their `age` counts from the start of their statement or transaction (a lock wait included), so a person's change made while such a write ran counts as newer, as in PR 4's risks list (PR4 8).
- **Rule 8 errs toward telling the person** (D10): a newer value of theirs, or a delete, is sometimes listed as not saved where the list's last write came after it but touched another entry. Lists hold many entries, so this happens more often than on a job. They make the change again. A computer clock set forward between the change and the read widens this by the size of the correction (PR4 8).
- **Rule 8's one clock gap** (PR4 2.10 rule 8, 8): a computer that sleeps with a list change not yet saved, on a platform whose monotonic clock stops in sleep, and has its clock set back on waking, can understate the change's age, so a colleague's change to the same entry made within that margin could be overwritten. It needs a same-entry clash, a sleep and a backward correction together.
- **A request unanswered for a day is settled by a read, not re-sent with its `rid`** (2.8, part by part as PR4 N-J11): an operation the read shows is taken as landed; where the list was written since, an add the read lacks and a remove whose entry the read still holds are listed as "may have been saved and then undone" and not sent, and every other operation goes again in a new request, weighed by `expect` and rule 8. The person makes a listed change again if it is wanted. Receipts outlive the page's re-sends by a day (D12), so no request is applied twice; a page that slept with a clock set back by more than a day could re-send a request whose receipt was swept, the same gap as rule 8's.
- **A phone that discards a background tab** (no journal, D11, as PR4 D19): a list change whose save failed or met a clash after the person switched away, or a parked change, is lost with the tab. A parked change has already shown its line; a failure after switching away has not. List edits are desk work (Manage Lists, Suppliers, CRM, templates), so this needs a list edit on a phone and a bad connection at that moment.
- **A desktop person who answers Leave** at the prompt loses the unsent list change, as the browser warned (D11). A browser crash loses a parked change, whose line was already showing.
- **A session that ends mid-edit** loses the list change; the page's line says so, and the sign-in note names the list (2.8, R21).
- **Another tab's sign-out** (PR4 D21, 2.12): when an old tab of the same browser is signed out by PR 4's 401, or the person signs out elsewhere, this tab's list polls and retry timer stand down (`_fctSessionOver`, tracker.html:5449-5451); a parked list change stays on the screen with its line, and the timer sends it again once the person signs in again in any tab of that browser (a sign-in is stored again, so the session is no longer over). Reloading before that asks first (the leave prompt) and then loses it. A list change made meanwhile is still sent, because the page holds its token from load (4284), as PR 4 says of job saves (PR4 D21).
- **A rename composite that stops part way** leaves the list renamed and some records not moved until the operation is sent again. The page sends it again each minute, and the page and Mathis say which part is left (2.5, 2.8).
- **Duplicates stored before PR 5** stay until someone removes one. The nth-of-count address keeps them editable; their deletes have no Undo.
- **Tombstones hold removed entries' details** for 30 days (D12).
- **`syncLists` keeps removed entries** in the normalised tables (D16).
- **The leave prompt** shows when a page is closed within about a second of a list edit (D11).

---

## 9. Review notes

**Under rev 3:** these notes record how rev 2 answered the review of rev 1, and are kept as written. Where a row names the journal, "journalled", the clock offset `lo`, `since + lo`, the held mark, a re-send "each tick", or "a remove wins", it describes rev 2; rev 3 replaced those mechanisms with PR 4 final's (section 10). The findings themselves still hold and stay answered: S-S1 by receipts plus the 24-hour settle by a read, S-S2 by rule 8 by elapsed times, S-S8 by `followed` with `Conflict` for a followed rename or remove, S-S11 by the retry timer. The last row, "PR 4 alignment", is superseded by section 10.

Two critics reviewed rev 1 (S- the stale-copy review, D- the deploy and design review). Each finding was checked against ref-m2 (and b2, main, head and PR 4 rev 3 where it says so) for this revision. "Held" says whether the finding is true of the code and of rev 1 as it stood. Findings that are the same defect are answered together (S-S5 with D-F2, S-S10 with D-F1, S-S13 with D-F3).

| Id | Held | What changed |
|---|---|---|
| S-S1 | Yes. Rev 1 refused an `add` only over a stored key and lifted its tombstone, sent page removes with no `expect`, called every re-send "idempotent, so no read is needed first, unlike PR 4", and gave the journal no removal rule. PR 4 settles a lost answer by a read and removes a journal entry when its save lands (actions4/spec.md:333-336, 349). A replay of a landed add after a colleague's delete re-inserted the entry. | **Each request at most once** (2.5 "Receipts"): every request carries `rid`; a request that writes inserts a receipt (`record_tombstones` kind `list_req`, primary-key lookup) in the write's own statement; the same `rid` sent again is answered from the receipt (`replayed: true`) and applies nothing; a rename composite's step 2 still runs on a replay. The page re-sends the same request, never folding waiting operations into it, and the journal keeps `sent` with its `rid`, removed when the key's queue empties (2.8). 0, 2.2, 2.9, 5 item 17, D12 (4-day sweep), risks; G1 T16, G2 T13, T17, Mathis T5. Chosen over the critic's `~ops` side row (read whole on every attempt; three days of requests on a busy key is hundreds of KB) and over the `at` fallback (`record_tombstones` keeps one row per key, so a later lift or move overwrites the delete a replayed remove would need to see). |
| S-S2 | Yes. Rev 1 2.8 "Within 60 s of the person's change … the person's value is written", 2.9, G6 T8 and D10 said the same; PR 4's rule 8 compares `since + lo` with the record's last write (actions4/spec.md:416-419), and PR 4 rejected the window (D16). | 2.8 `Conflict`: PR 4's rule 8 word for word, using the answer's new `read` (the version the final attempt read) as the record's last write, with PR 4's 10:00:00 / 10:00:30 / 10:00:35 example; one rule for queued, parked and replayed changes. 2.5 answer gains `read`; 2.9; D10 (window as the rejected alternative); risks; G2 T18; T8. |
| S-S3 | Yes. Reproduced with the critic's probe against ref-m2's `checkWipe`: all 40 CRM people removed, 39 of 40, all 5 templates, all 12 scale entries and 4 of 5 Kiewit templates let through; 39 removed plus 1 added refused (`adds = A >= 1 \|\| !requireAdd`, api/lib/wipe-guard.js:291, `requireAdd` on for these keys, 159-168). Rev 1's "a buggy diff that removed most of a list would be refused" was false. | 2.5 "The remove rule" and 2.10: the endpoint does not run the whole-copy guards (they infer removals, and `listsWiped` would also refuse a person's two quick removes of a two-entry list); it refuses a request removing 3 or more entries of one list that leaves fewer than half, unless `force`, with the guard's `Reload` body; the page drops only the removes and re-sends the rest (2.8); Lucius "Remove stale fields" (tracker.html:46178-46189) sends `force`. G1 T9 is a regression on this rule. |
| S-S4 | Yes. Rev 1 adopted an answer's version onto a base patched entry by entry; operations apply to the stored list, so the written version includes colleagues' entries the base lacks, and Replace all keeps schools from the page copy (tracker.html:17278-17287). | 2.5 answer `read`; 2.8 "Adopting the version": `base.v` takes `version` only where `read` equals `base.v` and the answer is not replayed; Replace all plans on a fresh read taken after the person confirms. G3 T9. |
| S-S5, D-F2 | Yes. At ref-m2 the PUT reads only `baseUpdatedAt` (api/data/[key].js:630-648), `?force=1` skips the wipe check (763-768) and the write is the generic upsert (1005-1011); PR 4 reads `baseVersion` only for its versioned keys (actions4/spec.md:195-208, 232). Rev 1 honoured `create: true` and `baseVersion` on list keys only from G5, while G2, G3 and G4 sent them. | 2.6 "From G1": a whole PUT or PATCH of a list key that names `baseVersion` gets PR 4's order and one conditional write from G1 (opt-in: no old tab sends it). No create-only PUT is needed any more: the carry-over is dropped (D-F6), unit settings go through the endpoint (G4, D7), and a Replace all over no row is an Append; so `create: true` is gone (D-F5). G5 adds only refusals. G1 content and T17. |
| S-S6 | Yes. `_listsSaving` settles when list saves land (tracker.html:24295-24302); `fillUnpricedPayrollRows` awaits it (24320; P 16831; K 13979) and is called by `closeModal` (30207; P 21550; K 18573) and the Daily Tracking reload (38462; P 29802; K 26798); `_procAddSupplierNow` awaits it (28698). Rev 1 did not say. | 2.8 Manage Lists: `_listsSaving` becomes the block's promise for the lists key (nothing out or waiting); `closeModal` sends a waiting `set` first. G2 content and T19. |
| S-S7 | Yes (marked unconfirmed by the critic). `apiGet` returns null on any failure (tracker.html:5475-5497) and the CRM loads, `_csEnsureTemplates` and `_luciusLoadCache` take it as `[]` (12222-12226, 12448-12452, 12773, 13581, 14627, 15817, 48272-48277, 45984-45989). Rev 1 said only "the base becomes the read". | L16 added; 2.8 "Reads": only an answered read sets the base; a failed read changes neither copy and sends nothing; the loads move to `apiGetChecked` (G3, G4); no operation for a key before its first answered read (`_listsLoaded`'s rule per key). G3 T10, G4 T7. |
| S-S8 | Yes. Rev 1 followed `moved` only for `set` and `rename`; a remove of a renamed entry answered `alreadyGone`, and atomic counted it as success. | 2.5: `set`, `rename` and `remove` all follow `moved` once (`followed` in the result; the page says it had been renamed); under `atomic` a followed operation answers `Conflict`. 2.9, 2.13, D5; G1 T5, T4 (Mathis). |
| S-S9 | Yes. A count mismatch answered `Conflict`, which rev 1's rule re-sent with the same `of`; duplicates shared one tombstone row (primary key, neon-schema.sql:2236); G6 offered Undo for a duplicate's delete. | 2.5: a mismatch answers `Recount` with the count and the stored duplicates, never re-sent by rule 8; the page re-addresses by full content once, else tells the person (2.8). A duplicate's tombstone is `<key>#<hash>`. No Undo for a duplicate's delete, said on the card (2.13, G6 U, T6). G1 T4. |
| S-S10, D-F1 | Yes. Reproduced by the critic on a local Postgres (dropped) and confirmed by reading: `renameStatement` from "acme" to "Acme" makes every moving contact its own duplicate (api/supplier-contacts.js:224-231) and soft-deletes it (240-244); the route avoids it with a re-case branch (386-404); the Suppliers tab skips case-only edits (tracker.html:29966); the CRM rename takes them (16568). Rev 1's rules answered `exists` and offered a merge into itself. | 2.5: a rename whose folded `to` is the entry's own key is a relabel (no tombstone, never `exists`, `merge` refused); the composite runs `recaseStatement`, moved into supplier-rename.js, never `renameStatement`, for it. 2.8 (no merge question), G6 C and T5, G1 T6 (with a guard reproducing the soft-delete), 5 item 10. |
| S-S11 | Yes (marked unconfirmed by the critic). `_supAfterPORename` and `_poRereadWhenSettled` have 0 matches in paving.html and kiewit-pinetree.html; Turf's at tracker.html:30027-30057 and 11665, with the reason at 30040-30043. Rev 1 named no page re-send of a composite with `po_error`. | 2.8: every page runs both after a rename (G2 ports them to P and K); `po_error` `busy` or `failed` keeps the rename as a follow-up re-sent each tick as a new request, journalled, with a banner; `no_access` shown once. L9, D6, G2 content and T20, leave prompt. |
| S-S12 | Yes. Rev 1 kept a new supplier row only on the page until it had a name, and a re-apply rebuilt the page copy from the read and the queue. | 2.8 Suppliers tab: page-only new rows live in `_supNew`, drawn below the list and kept across redraws and re-applies; the leave prompt counts one with text typed. G2 T21. |
| S-S13, D-F3 | Yes. A filled CRM person `add` is about 600 bytes (fields at tracker.html:12236-12242), so 2,000 come to about 1.2 MB, over rev 1's 1 MB cap, and rev 1 split only CSV Append, by count, and marked a 400 refused for good. | 2.5 step 3: 413 for over 2,000 operations or 1 MB; 2.8 the splitter: every request at most 1,000 operations and 800 KB, imports (CSV Append, schools, Lucius scans) in requests of their own, a 413 split and re-sent, never refused. G1 T20, G2 T22, G3 T11, T12; section 8. |
| S-S14 | Yes. `_crmCommitUpload` calls the save functions after replacing the arrays (tracker.html:17274-17295), which rev 1 made run the diff, beside its Replace all PUT. | 2.8: the Replace all branch calls no save function; it waits for the key's queue, reads afresh, sends one PUT, and sets base and page copy to what it wrote. G3 content and T13. |
| S-S15 | Yes. Rev 1 wrote every operation that did not answer `Conflict`, `Deleted` or `refused`, so a `set` behind an add that answered `exists` matched the colleague's entry. | 2.5: `skipped` for a later operation on a target an earlier one in the same request failed to create or reach; 2.8 re-derives only blank-filling sets and lists the rest. G1 T18. |
| S-S16 | Yes (marked unconfirmed by the critic). The pages turn bare strings into objects only on their own copy (tracker.html:24224-24236, 42044-42053); `supplierName` reads a bare supplier on the server (api/lib/lists-keep.js:41); rev 1 said nothing of stored strings. | 2.5 `normEntry`: stored entries normalised before matching, absent and '' equal, only a changed entry written back as an object; 1.1 notes the stored strings. G1 T19. |
| D-F4 | Yes. A 403 shows "Your edits are kept locally" on old pages (`_showSaveError`, tracker.html:5501-5519, from `apiPut` at 5728); the old Procurement add retries only 409 (28744); main's Manage Lists opens at every level (main:tracker.html:29484-29487; main:paving.html:20680-20683; main:kiewit-pinetree.html:17670-17673); the handler's level gate runs before PUT logic (api/data/[key].js:431-441). | 2.6 "From G5, in this order": the build gate first, then `LIST_LEVELS`, then PR 4's base rules. 1.5 (403 shown as kept), 1.2, 2.7 (main's level 1 and 2), 2.12; G5 T10, T11. |
| D-F5 | Yes. Rev 1 named `MIN_LIST_REV` but no rule checked it, used a `create: true` flag PR 4 does not have, and said the old Procurement add and `C.rename` send no build header; the fetch wrapper adds it to every `/api/` request (tracker.html:4299-4316; b2:tracker.html:4313; main:tracker.html:4304), and procurement.js's `api()` calls the wrapped `fetch` (procurement.js:1489). | G5 uses PR 4's form: `pageRev(req) < MIN_LIST_REV` answers `refuseOldPage`; then PR 4's base rules unchanged (no base create-only; `baseUpdatedAt` 400). `create` dropped. 1.5 corrected; 0, 2.2, 2.6. |
| D-F6 | Yes. `_readLists` saves `localStorage.getItem(LISTS_KEY)` (tracker.html:24217-24221; P 16725; K 13873), not through `_fctScopedStorage` (4332-4338), and no page writes `LISTS_KEY`. | L17; the carry-over is dropped in G2 (2.8 "The load"); the first endpoint change creates the record. Section 4. |
| D-F7 | Yes. PR 4 adds `version` to every single GET (actions4/spec.md:37, 212) and `versions` in `_batch` for its versioned keys only. | 2.4 reworded; G1 T11's regression is `_batch` `versions` for list keys and the whole PUT's `version`, with the single GET as a guard; R17. |
| D-F8 | Yes. With one cached template B sends `[]`, which the empty-array guard refuses before G4 (api/data/[key].js:729-741); with two or more, `checkWipe` lets B's copy through (api/lib/wipe-guard.js:291). | G4 T1 states the fixture ([Y, Z] at B's read) and why. |
| D-F9 | Yes. Rev 1's G3 raised T and P to 7 only, and G4 went from 7 to 8 on all three. | G3 raises K too (Mansio regenerated) and runs `--check` (G3 T14). |
| D-F10 | Yes. `equipmentList` carries rates (api/lib/money-redact.js:297) and is kept by S7 (api/lib/lists-keep.js:32), and rev 1 had no rule for an unlisted list name; its CRM row read as a prefix. | 2.5 step 4 and the closed `SHAPES` table per division with the seven CRM lists named; any other list 400 before levels; 2.12's last row. G1 T7. |
| D-F11 | Yes. Raising the index header for everyone shows "This page is out of date. Reload the page before you make any more changes." (tracker.html:5526-5531) to every build 5 to 7 tab, including people with no list writes, and to people who reloaded after PR 4 a second time. | 2.7 states it plainly; recommended in D2: the header asks for build 8 only from people who can write a list key in that division (`mayWriteListsIn`, 2.4), the alternative stated; D17 reworded; G5 T5, T12. |
| PR 4 alignment | PR 4 rev 3 as it now stands (read for this revision): rule 8 by the server's clock with `lo`; the build gate and `refuseOldPage`; no base means create-only; version before the wipe check; `version` on every single GET; the per-page journal with Web Locks and `since` in server time; the refused and held marks; one `beforeunload`. | Rule 8 (S-S2), the build gate and base rules (D-F5), the version-first order on a whole PUT from G1 (S-S5), the read vocabulary (D-F7) and the journal entry shape (S-S1) now follow PR 4. PR 5 differs from PR 4 in one place, on purpose: a lost answer is settled by a receipt, not by a read (2.2), because list operations apply to whatever is stored. |

---

## 10. Aligned to PR 4 final (2026-12-19)

PR 4's final pass (actions4/spec.md section 11) changed six mechanisms PR 5 shares. Rev 3 follows each, keeps PR 5's own design (the per-entry route, receipts, the remove rule, the supplier rename composite, the Mathis kinds, `MIN_LIST_REV` 8, builds 6 to 8) except where a row says PR 4 forced a change, and leaves D1 and D4 open with both branches. Line numbers are ref-m2 unless marked.

| # | Change in PR 5 | Follows (PR 4 final) | PR 5 places | Evidence |
|---|---|---|---|---|
| 1 | **No browser journal.** A list change waiting, out or parked is protected by the leave prompt and the retry timer while the page is open, and is not kept in the browser after it closes. Rev 2 wrote list requests into PR 4's journal for replay at the next load. | 2.9 "No journal"; D19; S-S1; N-J1 | 0 (4), 2.2, 2.8 "No journal", D11, G2 content and T12, 8 | `_fctSetMakingRoom` clears every `fct_projects@` key but PROJECTS_KEY (tracker.html:4357-4366), so a journal there could vanish unseen |
| 2 | **What replaces the journal's role in "at most once".** Receipts stay: a live page's re-send of a lost answer and Mathis's Confirm again still need them, because list operations apply to whatever is stored and a read cannot always recognise them. Their life shrinks from 4 days to 2. A page re-sends one `rid` for at most 24 hours after its first send (measured as rule 8 measures), then settles the request by a read, part by part as N-J11: no write since the first send (elapsed < `age`) means not landed, sent as a new request; otherwise operations whose effect shows count as landed, an add the read lacks and a remove whose entry the read still holds are listed and not re-sent (the remove is PR 5's one addition to N-J11, because list entries are matched by name and a restore brings an id back), and every other operation goes again in a new request, weighed by `expect` and rule 8. A Mathis receipt stays while its card is `interrupted` or `executing`. | 2.9 lost answer; N-J11; D19 | 0 (4), 2.2, 2.5 "Receipts", 2.8 (24 hours), 2.9, 2.13, D12, section 3 T5, G1 T16, G2 T17 and T27, 5 (17), 8 | Sweep every 15 minutes (vercel.json:144-145); Confirm again on an interrupted card with no time limit (head:api/lib/mathis-actions/store.js:217-223); the token lasts 30 days (api/auth/login.js:159-160), so a 30-day receipt was the alternative, rejected as a blind re-send days later |
| 3 | **Rule 8 by elapsed times.** Reads with `versions=1` carry `age`; the endpoint's answer always carries `version`, `read` and `age`; the page keeps a `{wall, mono}` stamp per changed path and sends the person's value only where elapsed (the larger of the two differences) < `age`. No clock offset `lo`, no `since + lo`. | 2.2 `AGE_SQL`; 2.10 rule 8; D16; S-S2; N-J4; N-S2; N-J12 (stamps per path) | 0 (4), 2.2, 2.4, 2.5 answer, 2.8 `Conflict`, 2.9, D10, G1 T3, G2 T18 and T28, G4 T8, 8 | New code; PR 4 adds `AGE_SQL` and `performance.now()` (PR4 8 "New in the browser") |
| 4 | **Reads opt in.** A single GET carries `version` and `age`, `_batch` `versions` and `ages`, and a save answer `version`, only with `versions=1`; the page asks through `apiGetChecked` / `apiBatchGetChecked` with `{versions: true}`. Rev 2 put `version` on every single GET. | 2.4; G1a; S-S8 | 2.4, 2.6, 2.8 "Reads", G1 content and T11, R17 | Exact-body tests of plain answers, e.g. scripts/test-money-reads-refused-sql.js:304; the read helpers at tracker.html:5475, 5579 |
| 5 | **Order against G1a and G1b.** PR 5's G1 is opt-in like G1a and needs only G1a; G2 to G4 need G1b (build 5, its floors and page block); G5 needs G2 to G4 deployed. Forced change: `invoke.js`'s header moves from G1 to G6, where the first kind calls the endpoint, so G1 changes nothing for any existing caller, as PR 4 put its `'bid-items'` entry in its G4. | 3 (G1a, G1b); 2.13; S-S8 | 0 (8), 3 "Order and dependencies", G1, G2, G6, 2.13, R9, R20 | The POST answers 405 before G1 (api/data/[key].js:1198), and other handlers' 405 tests do not touch it; invoke.js sends `MIN_PAGE_REV` (head:api/lib/mathis-actions/invoke.js:113) |
| 6 | **Old tabs: no 401 for lists.** An old tab's list save is answered 409 `Reload`, which every old `apiPut` shows as not kept, so the tab stays signed in. Only a template apply, which is a schedule save, gets PR 4's 401 with `fct_signout_note`. PR 4's schedule pattern must exclude the templates key. | 2.5 step 1; 2.12; D21; S-S5 | 0 (6), 1.5, 2.1, 2.7, 2.8, 4, G5 T13, R5, R19, 8 | `apiPut`'s 409 branch (tracker.html:5704-5719); every old list writer is `apiPut` (24300, 48278, 17324, 17339, 12230, 45911, 45992); `isAllowedKey`'s `/^fct_conschedule_[a-zA-Z0-9_-]+$/` also matches `_templates` (api/data/[key].js:229) |
| 7 | **`Refused`.** Forced change: the endpoint answers 409 `Refused` where a miss leaves the version unchanged, after one attempt and with no receipt; a whole PUT with a base answers through `missAnswer`. The page shows it once and never re-sends it (no retry, no poll, no leave prompt). | 2.8 `missAnswer`; N-J7 | 0 (7), 2.2, 2.5 "The write", 2.6, 2.8, 2.9, 2.13, G1 T22, G2 T26, G3 T15, 8 | J1 already treats an unchanged stamp after a miss as a refusal (api/data/[key].js:934) |
| 8 | **One message list.** Every list message is a line of `_jobNotice(key, text, {until})`, keyed `list:<key>:...`; a parked line goes when its key lands; a change made before a key's first answered read waits, with a not-saved-yet line that carries `until` (m2's `_unloadedSaveRefused` words, "not saved… make it again", would be false for a change that is kept and sent; 10.1, finding 5). | 2.9 Messages; N-J6 | 2.7, 2.8 "Messages", G2 T25 | `_showSaveError` writes one element and each call replaces it (tracker.html:5501-5519); `_showPageOutOfDate` (5526-5531); `_unloadedSaveRefused` (5538-5542, called at 24299) |
| 9 | **The retry timer.** Parked keys and unfinished composites are retried by PR 4's 60 s timer, shown or hidden, standing down only while the session is over. Rev 2 retried at each poll tick, which never runs in a hidden tab. | 2.9 Parked; N-J9 | 1.4, 2.8 "Parked", G2 T11 | `_fctSessionOver` (tracker.html:5449-5451); `_fctPollsSuspended` (5461-5463); `pollLists` (42033) and `_pollAll` (42425) return in a hidden tab |
| 10 | **Leaving and signing out.** One `beforeunload` handler with one exemption (`_loggingOut`); Sign Out asks in the page; `logout()` clears its latch after 2 s if the page is still there; `switchDivision()` removes `fct_division` on `pagehide`; a 401 marks the key signed out (never "kept"); the sign-in note names the lists; a CSV Replace all in progress counts like an operation; Turf's own CRM prompt (`_crmCosSave`'s) is deleted in G3, so the one handler is the only one for list keys. Rev 2 had a "held for sign-in" mark. | 2.9; S-S1; S-S12; N-J15 | 2.8 "401" and "Leaving the page", D11, G2 T12 and T24, G3 content, T16 and T17, R3, R4, R21, 8 | `logout()` latches at tracker.html:4438-4439; `switchDivision()` removes `fct_division` before leaving (4449-4452); the token is read once at load (4284) |
| 11 | **A delete is weighed by rule 8.** Forced change: every page remove carries `expect` (the shadow's entry), so a remove lands at once only where the entry is unchanged since the base; otherwise `Conflict`, and it goes again only where elapsed < `age`. A rename or remove that follows a `moved` tombstone answers `Conflict` and is weighed the same way; a `set` still follows. Rev 2 had "a remove wins either way". | 2.10 rule 4; D5 refined; N-J12 | 0 (4), 2.2, 2.5 `remove` row and "Match is gone", 2.8, 2.9, D5, G1 T5 and T21, G2 T23, 5 (22) | New code; Mathis's removes already carried `expect` (2.13) |
| 12 | **Decisions.** D2, D7, D12 and D14 are taken as recommended (D12 with 2 days for receipts, row 2). D5, D10 and D11 follow PR4 D5, D16 and D19. D1 and D4 were open with both branches in rev 3; the owner chose (b) and the recommendation on 2026-12-19 (section 6). | 6 | 6 | n/a |

**Not changed by PR 4's final pass:** the per-entry route and its CAS loop, the receipts' shape, the remove rule, the supplier rename composite and its relabel, the closed shapes table, the levels of 2.12, `MIN_LIST_REV` 8 and the job index header (D2), the Mathis kinds and their cards, and the three page builds.

**Not settled here:**
- PR 4's schedule pattern and `refuseOldSchedule` must leave the templates key alone (R19); PR4 2.3 says so, but PR 4 is not built, so only its build can show it. G5 T13 guards it.
- The 24-hour re-send cap and the 2-day receipt life are a judgment within PR 4's rules, not a PR 4 number.
- Keeping Mathis receipts while a card is interrupted needs the sweep to look up `mathis_actions` by the `rid`'s id; a small join, but new.
- A refusal or a 401 of a request whose earlier send had its answer lost (`out.lost`) says "may have been saved" (2.8); the sign-in note cannot tell the two cases apart, and says "not saved" (R21).

### 10.1 Review of rev 3 (2026-12-19): each finding, checked against the code

A reviewer read rev 3 against PR 4 final and the code at ref-m2 and ref-head, and returned thirteen findings. Each was checked here against the spec as it stood (`actions5/spec-rev3.md`), PR 4 final (`actions4/spec.md`) and the code; none was taken on the reviewer's word. All thirteen held, and each was fixed with the smallest change that closes it. Line numbers in "Checked" are ref-m2 unless prefixed.

| # | Finding | Held | Checked | What changed |
|---|---|---|---|---|
| 1 | The page `rid` used PR 4's per-load `pageId`, which PR 4 final no longer has | **Yes.** In PR 4 final `pageId` appears only in the old row R2-C2-4 (actions4/spec.md, 10.1), for the journal and its Web Lock, both dropped by S-S1; PR 4 2.9 final defines no page id. A build that took an id from sessionStorage (copied by Duplicate Tab) or anything not random would give two pages one `rid`, and the second page's request would be answered `replayed` from the first's receipt, with nothing applied and success shown | actions4/spec.md (grep `pageId`: one hit, R2-C2-4); rev 3 2.5 step 3; receipts keyed by company, kind, scope and `rid` (2.5) | 2.5 step 3: the list block makes `_listPageId` = `crypto.randomUUID()` at load (a `getRandomValues` fallback; the page already calls `crypto.randomUUID`, tracker.html:33207), in memory only, never sessionStorage or localStorage. Hardening: a receipt whose `deleted_by` is not the caller is never replayed (409 `Refused`, nothing written). R3; G1 T16; G2 T30 (a duplicated tab) |
| 2 | A replayed answer's `age` let an older change win | **Yes.** Rev 3 gave a replay the recorded read's age with the entries as stored now, and weighed a recorded `Conflict` with it. In the reviewer's timeline (A sets F at 09:59:30, the person at 10:00:00, the request lands G at 10:00:01 with F `Conflict` and its answer is lost, B sets F at 10:02:00, the replay at 10:03:00), elapsed 180 s < 210 s, so the person's b went out with `expect` d and overwrote B's newer d unannounced, against PR4 2.10 rule 8 and D16 | rev 3 2.5 "A receipt found", 2.8 `Conflict`; PR4 2.10 rule 8 | 2.5: a replay's `age` is `AGE_SQL` on the row as it stands, in the replay's own read (never larger than the recorded read's age, so it errs toward the stored value); `read: <recorded>` kept for adoption, which skips replays. 2.8 example; G1 T3 (regression); G2 T29 (the timeline) |
| 3 | Comparing a `remove` on every visible field broke Mathis deletes | **Yes.** The endpoint compares a remove's `expect` on every field of the caller's shape, absent equal to ''; Mathis sent "its shown fields". A template card shows Template, Tasks (a count) and From job, not `rows`, so every template delete would answer `Conflict`; a scale card lacks `labor_hrs`, `equip_hrs`, `bid_qty` | rev 3 2.5 `remove` row, 2.13, the card table (section 3), the shapes in 1.1 | Mathis's `remove` sends `expect` = `current.entry`, the whole entry its preflight read; a `set` still sends the shown values of the fields it sets (2.5, 2.13). Mathis T4 gains a template delete and a scale delete (regression) |
| 4 | The refused mark sat on the key, stranding operations queued behind the refused request | **Yes.** Rev 3: "the key's request is marked refused"; a key marked refused took the next read as it was and did not count for the leave prompt, so operations waiting behind the refused request were wiped off the screen while the queue held them, and closing the page lost them unasked. PR 4 clears the job's whole queue, and treats any other 4xx but 401 as refused; rev 3 named only refused, 403, 400, `Reload` and `Refused` | rev 3 2.8 (On each answer, Reads, Leaving the page); PR4 2.9 "`Reload`, a 403 … or any other 4xx but 401" | 2.8: the request is refused, not the key: its operations leave the queue and their paths go back to the shadow's values; waiting operations go as the next request and keep counting for reads, the prompt and Sign Out. A `refused` result drops only its own operation. Refusals now include 404, 405 and any other 4xx but 401 and 413. No refused mark in `_listQ`; 2.2, 2.8, section 3 and R3 no longer list one for the list block. G2 T12, T26 |
| 5 | An edit made before a key's first read was called "not saved" but was kept and sent | **Yes.** `_unloadedSaveRefused` says "…so that change was not saved. Reload the page, then make it again." (tracker.html:5537-5542), while rev 3 kept the change waiting, counted it for the prompt and sent it later, with a line that never went | tracker.html:5537-5542, 24298-24299; rev 3 2.8 "Nothing before the first answered read", G3 T10 | Kept and sent (G3 T10 already required it), with its own line that carries `until`: "not saved yet: the list has not loaded … It is sent once the list loads. Keep this page open until this message goes." m2's words are not used for it. 2.8 Messages; G2 T32; G3 T10 |
| 6 | The 24-hour settle by a read differed from N-J11 while section 10 claimed to follow it | **Yes.** Rev 3 dropped every operation the read did not show and called them "may have been saved and then changed", false for a `set` whose field still holds `expect`; PR 4 re-applies every part the read does not show by the ordinary rules and lists only an added entry the read lacks | rev 3 2.8 "24 hours …", 10 row 2; PR4 2.9 lost answer (N-J11) | 2.8: part by part as N-J11: shown counts as landed; an add the read lacks is listed; every other operation goes again in a new request, weighed by `expect` and rule 8. One stated addition: a remove whose entry the read still holds is listed too, because list entries are matched by name and a `restore` brings an id back, so a present entry does not prove the remove never landed, and re-sent it would remove the entry with no rule 8. 10 row 2, section 8, G2 T27 |
| 7 | CSV Replace all was not covered by the leave prompt or Sign Out | **Yes.** Replace all is a whole PUT through `apiPutAnswer`, not an operation, and rev 3's prompt and Sign Out counted only operations, diffs and new supplier rows; PR4 2.9 asks whenever a save is out | rev 3 2.8 (Replace all, Leaving the page); PR4 2.9 `beforeunload` | `_listQ[key].replace` holds a Replace all from the confirm until it lands, is refused or is shown not saved; the prompt, Sign Out's question and the sign-in note count it (2.8, D11). G3 T17 |
| 8 | G3 left the CRM's own leave prompt in place | **Yes.** `_crmCosSave` (tracker.html:12466) and its `beforeunload` handler (12480-12484) ignore `_loggingOut` (PR4 N-J15), and nothing in rev 3 removed them, against "one handler, not a second". `_pollCrm` also reads `_crmCosSave` (42302-42328). Turf only: paving.html and kiewit-pinetree.html have no `_crmCosSave` | ref-m2 tracker.html:12466-12484, 42302-42328; grep of paving.html, kiewit-pinetree.html | G3 deletes `_crmCosSave`, its handler and `_pollCrm`'s skip that reads it (the poll re-applies instead). 2.8 "Leaving the page"; G3 T16 |
| 9 | A re-send after a lost answer could be refused before the receipt was read, and then said "not saved" | **Yes.** Steps 1-5 of 2.5 (auth, build, body, lists, levels) run before the receipt read, so a deploy that raised a floor or a level change between the lost send and its re-send gave `Reload` or 403, shown "not saved" with the page copy reverted, though the request may have landed; only the 401 case had "may not have been saved", and `_listQ` held no flag to tell | rev 3 2.5 checks and receipts, 2.8 `_listQ`, refusals and 401 | `out.lost` (set by a network failure or a 5xx other than `Busy`, as PR 4's `lost`); any refusal of a request with `lost` set, a 413 included, says "may have been saved: check <list>", and the key is read at once; the 401 wording uses the same flag. 2.8; 10 "Not settled here"; G2 T31 |
| 10 | G6's test needed a PR 4 kind that may not exist yet | **Yes.** G6's test used "a PR 4 kind's job save", while section 3 says G6 needs only G5 and G1a, and G2-G4 do not need PR 4's G2-G6 | rev 3 G6, section 3 | The test calls a job PUT through `invoke` directly (and a PR 3 `po` write); section 3 says G6 does not wait for PR 4's G2 |
| 11 | Poll-tick wording was left from rev 2 | **Yes.** G2 T20 "sent again at the next tick" and 2.8 "the next tick reads again" | rev 3 G2 T20, 2.8 | Both now "the retry timer's next run (60 s, shown or hidden)"; the other "tick" mentions are rev 2 history |
| 12 | Two `NOW()` writers on list keys were missing from the risks | **Yes.** Until G5, and again after a G5 rollback, old tabs' whole saves stamp `NOW()`: the generic upsert (api/data/[key].js:1006-1010) and S7 (704-710); PR 4 changes the upsert only for schedules and bonus settings (PR4 2.5 J5) | ref-m2 api/data/[key].js:679-727, 1005-1011; PR4 2.5 | 2.3 table and its note; section 8's `NOW()` risk line |
| 13 | Two wording errors | **Yes, both.** D11 cited tracker.html:4438-4439, which is `logout()`'s latch, as the prompt's exemption; section 0 and the 2.1 table said "Build 3 to 7 tabs" show the out-of-date line at G5, against 2.7 and D1: build 3 and 4 tabs showed it once at PR 4's raise (`_pageOutOfDateShown`, tracker.html:5525-5531, once per tab) | ref-m2 tracker.html:4433-4447, 5525-5531 | D11 cites the declaration (4433) and the latch (4438-4439) and names the handler's check as PR 4's new code; section 0 and 2.1 say build 5 to 7 |

**Not held:** none.

**Checked and left as they are** (the reviewer's own list of what holds, re-read here): two copies of one request running at once (the second finds the first's receipt on its next attempt); `Busy` and `Refused` leave no receipt; the receipt life (a 24-hour re-send cap inside 2 days of receipts, the sweep every 15 minutes, vercel.json:144-145); Mathis receipts kept while a card is interrupted, which can be confirmed again with no time limit (head:api/lib/mathis-actions/store.js:217-223); D1 and D4 still describe both branches and stay the owner's.

---

## 11. Aligned to PR 4 as built (2026-12-20)

PR 4 is now built. It is three commits: edb138d8 (the pushed PR branch tip), then G1a (cfb55e15), then G1b (9189bb3d). G1a and G1b are not pushed. The sweep was 364/367, and the 3 failures were the known ones. This section checks R1 to R21 (section 7) against that code and records every other way it differs from what rev 3 assumed. It also answers three questions put to this pass: the Scale of Economy unit settings, what G1 needs from G1b, and the build numbers.

How to read it:
- "built:" marks a line in the PR 5 worktree at 9189bb3d. The worktree is scratchpad/pr5/wt.
- Where this section and an earlier one disagree, this section wins. Each item names the earlier text it overrides. The earlier sections are left as written.
- This pass reopens no owner decision. That covers D1 to D4, D7, D12, D14, PR 4's owner decisions, and "Refuse those too" (2026-12-20).

### 11.1 The re-checks R1 to R21

**R1. Drifted.**
- **What is built:** built:api/lib/job-version.js exports what section 7 expected (287-293): `VERSION_SQL`, `AGE_SQL`, `STAMP_SQL`, `isVersion`, `wantsVersions`, `readBase`, `readVersioned`, `weigh`, `refuseOnBase`, `missAnswer` and `REFUSED`. G1b added `CREATE_STAMP_SQL` (`'clock_timestamp()'`), `refuseCreate`, `SEND_BASE_VERSION` and `NEEDS_BASE_VERSION`.
- **Two of them do not fit a list key:**
  - `readBase` (95-106) answers `{base: null}` for any key that is not a PR 4 versioned key, without looking at `baseVersion`. A list key's `baseVersion` would be dropped silently.
  - `conflictBody` (185-192) has only schedule, bonus and job wording. So `missAnswer`, `refuseOnBase` and `refuseCreate` would tell a list save "This job was changed by someone else since this page read it…".
- **Two smaller facts:** `AGE_SQL` is `FLOOR(EXTRACT(EPOCH FROM (clock_timestamp() - updated_at)) * 1000)::float8`, in whole milliseconds. `readVersioned` returns `{exists, value, version}` and no age.
- **Spec change:** list-entries.js imports the SQL constants, `isVersion`, `wantsVersions`, `readVersioned`, `weigh` and `REFUSED`. It never calls `JV.readBase`, `JV.missAnswer`, `JV.refuseOnBase` or `JV.refuseCreate` for a list key. In their place it has its own four helpers:
  - `readListBase(body, key)`:
    - no `baseVersion` (absent or null) gives `{base: null}`;
    - a `baseVersion` that fails `JV.isVersion` gives 400;
    - `baseVersion` and `baseUpdatedAt` together give 400 ("send one base");
    - `baseUpdatedAt` alone is left to the existing check (built:api/data/[key].js:829-850) until G5.
  - `listConflictBody(key)`: `{error: 'Conflict', detail: 'This list was changed by someone else since this page read it, so this save was not written.'}`.
  - `refuseListOnBase(res, row, {base, key})`: no row, or another version, gives 409 `listConflictBody`.
  - `listMissAnswer(sql, scopedKey, res, {base, key, missing?, nulled?, notObject?})`: it reads the key again with `JV.readVersioned` and weighs it with `JV.weigh`. A moved version gives 409 `listConflictBody`. A missing row gives `missing(res)` where given, else 409 `listConflictBody`. A version that is still the base gives `notObject(res)` where given and the stored value is not a JSON object, else 409 `JV.REFUSED`. The whole PUT passes none of the three options. The PATCH passes all three as PR 4's PATCH does for its keys (built:api/data/[key].js:1526, 1552-1554, `nothingToMerge`, 404), so a PATCH of a list key with a base answers as one without a base would where there is nothing to merge into (11.3 item 5, challenge C4).
- job-version.js is not changed.
- **Overrides:** section 7 R1, and every place in 2.6, G1 (content, T17, T22) and 2.8 that says a list key's miss is answered "by PR 4's `missAnswer`".

**R2. Holds.** The floors are `MIN_PAGE_REV` 5, `MIN_PAGE_REV_PRICING` 5 and `MIN_READ_REV` 3 (built:api/lib/page-rev.js:139-147). `minPageRevFor` is at 180-182, `isCurrentPage` at 189, and the job index header at built:api/data/[key].js:544. G5 sets that header to `Math.max(minPageRevFor(payload, division), mayWriteListsIn(payload, division) ? MIN_LIST_REV : 0)` at 544. G5 never changes `minPageRevFor` itself, because `isCurrentPage` uses it for job saves and for PR 4's cost rows and unit settings gate.

**R3. Holds, with the names as built.** All built:tracker.html:
- the job block between the markers `/* ══ JOB SAVES: begin` (10961) and `/* ══ JOB SAVES: end` (12197);
- `_jobNow`, `_jobElapsed` and `_jobNewer(stamp, at, age)` (from 10986);
- `_jobNotice(key, text, {until, info})` (11476) and `_jobNoticeClear(key)` (11504). `until` is only stored on the line (`dataset.until`). The list block clears its own lines with `_jobNoticeClear`. Nothing removes them by themselves;
- `apiPutAnswer(key, value, {baseVersion, force, keepalive, costFree})` (11529), which always sends `?versions=1`;
- the hook arrays `_jobRetryers` and `_jobUnsavedCheckers` (12067-12068), with `_JOB_RETRY_MS` 60000;
- `_jobRetryTick` (12070), which also runs on `online` and when the tab becomes visible;
- `_jobUnsavedNames` (12090; the alignment first said 12088), `_jobSignOut` (12112) and `_jobSignoutNote` (12121);
- `apiGetChecked(key, {versions})` (5491), which returns `{ok, value, version, age, renames, at, status}`, and `apiBatchGetChecked` (5604);
- `_fctSessionOver` (5459) and `_fctPollsSuspended` (5470);
- `logout()` (4434-4455), which writes the note through `_jobSignoutNote()` and then latches, and releases the latch after 2 s;
- `switchDivision` (4457), which acts on `pagehide`.
`FCT_PAGE_REV` is '5'.

The list block hooks in by pushing into `_jobRetryers` and `_jobUnsavedCheckers`, as the bonus does (built:tracker.html:37905-37906). It adds no timer and no handler of its own.

**Overrides:** the ref-m2 line numbers for these names in 2.8, 2.9 and G2.

**R4. Holds.** The job block's `beforeunload` (built:tracker.html:12101-12106) is the only one with the `_loggingOut` exemption. It counts `_jobUnsavedNames()`, so the list block's checker adds its condition there. Other handlers that prompt are unchanged by PR 4:
- the WAL handler (4712);
- the PO handler (12725);
- `_crmCosSave`'s handler (13776), which has no `_loggingOut` check;
- the invoice combo handler (24303).
G3 still deletes `_crmCosSave`'s handler, as section 10 row 10 says.

**R5. Holds.** Templates are unchanged by PR 4, all built:tracker.html:
- `_csEnsureTemplates` (50139) reads once;
- `_csPersistTemplates` (50145) sends a whole `apiPut`;
- `_csApplyTemplate` (50170) sets `_csForce = true`;
- `_csSaveNow` (49913) sends `apiPutAnswer` with the base and `force`.

**R6. Holds.** `apiGetChecked`'s out-of-date check is at built:tracker.html:5514-5517. `_showPageOutOfDate` (5548) now posts one `_jobNotice('page-rev', …)` line per tab. It does nothing more.

**R7. Holds, with one naming drift.**
- built:api/lib/lists-keep.js has `supplierName` (41), `supplierKey` (43), `keepSuppliers` (50), `keepLists` (72), `LIST_REFUSALS` (90-107) and `refuseLists` (112). Its exports are at 122-126.
- built:api/lib/money-redact.js has `LIST_RATE_KEYS` (344), `supplierShown` (347) and `redactLists` (357-366). `LIST_RATE_KEYS` is not exported.
- **Spec change:** the endpoint redacts its results with the exports that exist: `EMPLOYEE_RATE_KEYS`, `EQUIPMENT_RATE_KEYS` and `supplierShown`, or `redactLists` run on a one-entry record. It adds no export. T7's comparison is against `redactLists`.
- **Overrides:** R7's line numbers and the name `LIST_RATE_KEYS` in 2.12 and G1.

**R8. Holds, at new lines.** All built:api/data/[key].js:

| Piece | Lines |
|---|---|
| The S7 branch | 899-949 (its CAS loop writes `NOW()`) |
| The empty-array guard | 951-967 |
| `listsWiped` | 976-979 |
| `checkWipe` | 985-991 (skipped when `_baseMatched`) |
| The `baseUpdatedAt` check | 829-850 |
| The schedule's "version before the wipe check" | 858-868 |
| The versioned write of the other keys | 1297-1311 |
| The generic upsert | 1332-1339 (`-- Not a versioned key: every other key, saved whole as it was.`) |
| PATCH | 1404-1562 |
| The 405 | 1564 |

PR 4's old-page gates in the PUT come first, at 642-668 (versioned keys) and 673-675 (`savedWithJobs`). G5's list gate goes after them.

**Overrides:** every ref-m2 line of api/data/[key].js cited in 2.3 to 2.6, G1 and G5 (for example 679-727, 1005-1011 and 1198).

**R9. Holds.**
- built:api/lib/mathis-actions/invoke.js:122 sends `'x-fct-page-rev': String(MIN_PAGE_REV)`. The `'data/[key]'` entry is in its table (around line 69).
- G6 changes line 122 to `String(Math.max(MIN_PAGE_REV, MIN_LIST_REV))`. G1 does not touch invoke.js.
- **Overrides:** "invoke.js:113" and "invoke.js:60" in 2.13.

**R10. Holds.**
- `FCT_RECORDS_LISTENS` is at built:tracker.html:44027. PR 4's later groups add `'job'` and `'conschedule'` to it. G4 adds `cs-template` and `scale`.
- `_isEditing` (43606) keeps the Mathis panel exemption.
- `scripts/build-kiewit-mansio.js` and its `--check` exist.

**R11. Holds.** A grep of `api/` finds no new writer of a list key. The writers are:
- the data handler;
- `listWriteStatements` (built:api/lib/equipment-rename.js:1657; its writes at 1671 and 1678 use `NOW()`);
- the restore SQL (built:api/lib/data-backup.js:316-334, `NOW()`).

**R12. Holds.** scripts/test-job-save-races.js exists. PR 4 also added test-job-sync-pure, test-job-sync-browser, test-job-sync-pages-browser and test-signin-note-browser. G2 extends test-job-save-races, lifting functions from the job block, and starts no new harness.

**R13. Holds.** F5 writes no list key.

**R14. Holds.** built:api/lib/mathis-actions/intent.js is unchanged since 62eb4e0 (`git log 62eb4e0..9189bb3d -- api/lib/mathis-actions/intent.js` is empty). `FAMILY_NOUNS` is at 74 and `FAMILY_VERBS` at 231. G6 to G8 check the new families' collisions against this file.

**R15. Holds, with one constraint on G1.**
- scripts/test-lists-wipe-guard.js mocks the database by matching statement text: `/^SELECT value, updated_at FROM app_data/`, after comments are stripped, which G1b added. So G1 adds no statement to any PUT or PATCH path that lacks `versions=1` and `baseVersion`.
- scripts/test-supplier-contacts-sql.js drives the rename route. It must pass unchanged after the move to supplier-rename.js.
- scripts/test-manage-lists-browser.js changes only in G2.

**R16. Holds.**

**R17. Drifted.**
- **What is built:** the single GET adds `version` and `age` only when `JV.wantsVersions(req) && JV.isVersionedKey(key)` (built:api/data/[key].js:555). `_batch` adds `versions` and `ages` only for `JV.isVersionedKey(k)` (423), and always includes both objects, possibly empty, under `versions=1`. A list key therefore gets no version from either read today.
- The plain `_batch` answer (`{values}` alone) is pinned at scripts/test-money-reads-refused-sql.js:310, not 304.
- **Spec change:** G1 adds list keys to both reads, under `versions=1` only. A single GET gets `version` and `age` beside the value. `_batch` gets entries in `versions` and `ages`. The value is still redacted by `listsForCaller` (280), and the version sits beside it.
- **G1 T11:** the single GET half is now a regression test, not a guard. With `versions=1`, a list key's single GET carries `version` and `age`; before G1 it carries neither.
- **Overrides:** 2.4 "Single GET" ("PR 4 adds `version` and `age` … for every key … PR 5 adds nothing here"), section 9 row D-F7, section 10 row 4 as it applies to list keys, and the G1 T11 guard on the single GET.

**R18. Holds.** Every reader of `record_tombstones` filters by kind:
- built:api/lib/daily-rows.js:65, 90, 115;
- api/lib/po-sync.js:1721;
- api/lib/mathis-actions/execute.js:1399;
- api/lib/mathis-actions/preview.js:1048, 1882, 2023, 2057.
The primary key is `(company_code, kind, scope, record_id)` (neon-schema.sql:2222-2237), with `moved_to` and `via`. No sweep deletes tombstones today. G1's is the first, and it deletes by kind only.

**R19. Holds in behaviour. One exported constant is a trap.**
- **What is built:** `isScheduleKey` (built:api/lib/job-version.js:50) leaves out `_templates`. Both the old-page gate (built:api/data/[key].js:642-667, which answers `refuseOldSchedule`) and the schedule's read-before-wipe (858) use it.
- **The trap:** the exported `VERSIONED_KEY_RES` (job-version.js:45) holds `SCHEDULE_RE`, and that does match `fct_(kiewit_|mansio_)?conschedule_templates`. It is used nowhere.
- scripts/test-job-version-sql.js:1493-1501 pins today's behaviour: a templates PATCH without a version lands, and two whole templates PUTs without a version both land ("not create-only").
- **Spec change:**
  - list-entries.js and G5 test keys with `JV.isVersionedKey` / `isScheduleKey` and `isListKey`, never with `VERSIONED_KEY_RES`.
  - G1 adds a guard: `JV.isVersionedKey('fct_conschedule_templates')` is false and `isListKey` is true, for the T, K and M keys.
  - G1 leaves the 1493-1501 check passing. G5 changes it, because it makes a templates save without a base create-only; that check's subject is exactly what G5 changes.
- **Overrides:** section 10 "Not settled here", first bullet. This is now settled as built.

**R20. Holds, and G1b built more than R20 lists.** G1b also built:
- the `savedWithJobs` gate (built:api/data/[key].js:162, 673-675; and in PATCH at 1435): `fct_*cost_rows` and `fct_*soe_units` PUT and PATCH from a tab below `MIN_PAGE_REV` get 409 `Reload`, at every level;
- `refuseOldSheet` (built:api/lib/page-rev.js:300-303);
- the refusal of Procurement `action=send` from old pages, and `stale_bid` for an old page's `bid_qty_at_send` / `bid_unit_at_send`;
- `CREATE_STAMP_SQL` and `refuseCreate`;
- create-only for PR 4 versioned keys sent without a base;
- the 400 for `baseUpdatedAt` on PR 4 versioned keys.
See 11.2 (a) for what this means for unit settings.

**R21. Holds for index.html. Drifted for the page's note writer.**
- **index.html:** `signOutNotes()` (built:index.html:1665-1712) shows the names in `{jobs: [...]}` as given. It trims each to 120 characters, shows at most 12, and ignores a note older than 15 minutes. No index.html change is needed.
- **The page:** `_jobSignoutNote` (built:tracker.html:12121-12135) names only `_jobUnsavedNames()` and `_jobQ`'s signed-out jobs. The checkers behind `_jobUnsavedNames` leave out signed-out work by their own rule (the bonus checker, 37906, returns nothing once `_finBonusSignedOut`). So a list key marked signed out would not be named in the note.
- **Spec change:** G2 adds one hook inside the job block. `_jobSignedOutNamers` is an array of functions that return names. `_jobSignoutNote` reads it after the `_jobQ` loop. `_jobUnsavedNames` does not read it, so a signed-out key does not hold the leave prompt. The list block pushes a namer that returns its signed-out lists' names.
- The block changes the same way on tracker.html, paving.html and kiewit-pinetree.html, and Mansio is regenerated. scripts/test-job-sync-pure.js:387-399 compares the block word for word on every page.
- The note's field stays `jobs`, even for list names.
- **Overrides:** section 7 R21's "without an index.html change" (it stands), and 2.8 "401" / G2's note line, which must use the new hook.

### 11.2 The three questions this pass was asked

**(a) `fct_*soe_units`: G4 and G5 change. Which way G5 goes is now an owner question (11.5 Q1; challenge C2).**
- **Challenge note, read first:** the G5 exception below lets a build 5 to 7 tab save a whole unit map after G5. That is a list save from a page opened before the update, which D1(1) (2026-12-19) says is refused. Refusing it, as D1(1) says, gives the half save "Refuse those too" (2026-12-20) ruled out. The two owner decisions conflict for this one key on builds 5 to 7, and choosing which one bends is the owner's, not this pass's. The text below is option A of 11.5 Q1. It stands only if the owner picks A. G1 is not affected either way: G1 changes no whole PUT without a base. G4 and G5 wait for the answer.
- **What is built:** PR 4's `savedWithJobs` gate refuses a unit settings PUT or PATCH from a tab below `MIN_PAGE_REV`, 5 (built:api/data/[key].js:673-675). This is the owner's "Refuse those too": neither half of a unit change is saved without the other.
- **How a unit change is sent today:** `_soeSetUnit` (built:tracker.html:35598-35619) does two things without waiting for either:
  - it calls `saveSoeUnitOverrides()`, which is `apiPut('fct_soe_units', …)` (18632);
  - it calls `saveProject(p.id)` for every job whose bid has that code.
- **The problem with rev 3's G5:**
  - G5 as written refuses every whole PUT of a list key below `MIN_LIST_REV` (8), and makes a PUT without a base create-only. Job saves keep floor 5.
  - So a build 5, 6 or 7 tab would have its unit setting refused while its jobs' new bid units land. That is the half save the owner ruled out.
  - Create-only would do the same, because the page sends no base.
- **Spec change, G5:** the build gate and create-only do not apply to a whole PUT of `fct_*soe_units` without `baseVersion` while `MIN_PAGE_REV < MIN_LIST_REV`.
  - That PUT stays under PR 4's `savedWithJobs` gate (floor `MIN_PAGE_REV`) and is written as today.
  - `LIST_LEVELS` still applies (level 3 and admin). Only level 3 and admin reach the Scale tab (`perm.visibleTabs`, built:tracker.html:5406), so this refuses no page.
  - A PUT with `baseVersion`, a PATCH and the endpoint get the full list rules.
  - When a later PR raises `MIN_PAGE_REV` to `MIN_LIST_REV` or above, the exception ends by itself.
- **Spec change, G4:**
  - At build 8, `_soeSetUnit` first sends the unit's `set` through the endpoint (with `expect`).
  - Only after the `set` answers `ok` does it rewrite the jobs' bid units and save them.
  - On `Conflict` that rule 8 does not send again, `Refused`, `Reload` or a failure, it changes no job and shows the not-saved line.
  - `saveSoeUnitOverrides` is no longer called from `_soeSetUnit`.
  - **Challenge C3:** "after the `set` answers `ok`" means when the set lands, not only on its first answer. A `set` that is parked (`Busy`, a lost answer, a 5xx, the retry timer) holds the job rewrite with it. The rewrite runs when that set later answers `ok` (a `replayed` answer whose result is `ok` included), and is dropped if it answers anything else. The set's line names the unit as unsaved until then. If the page closes with the set's answer lost but the set landed, the map has the unit and the jobs do not. The leave prompt (the list block's checker, R4) covers this, as it does every unsaved list change. A test: a `set` answered `Busy`, then `ok` from the timer, then saves the jobs once.
  - The clear (`delete soeUnitOverrides[key]`, built:tracker.html:35603-35606) is a `remove` of that map key with `expect`, under the same rule.
- **Tests:**
  - G4 gains one: a unit `set` answered `Conflict` (not newer) saves no job.
  - G5 gains a guard: lifted build-5 `_soeSetUnit` and `saveSoeUnitOverrides`, after G5, land both halves.
  - G5 T1 and T3 leave unit settings out of the "refused below 8" cases.
- **The risk left:** a build 5 to 7 tab at level 3 or admin can still save a whole unit map read before a colleague's change, until it reloads. This was possible before PR 5 too. Those people see the out-of-date line within a minute of G5, through the job index header (D2).
- **Overrides:**
  - 2.3's row for `fct_soe_units`;
  - 2.6 "From G5" step 1 for this key;
  - 2.7's row "Unit settings, Lucius": unit settings from builds 2-4 get `Reload` since PR 4; builds 5-7 are saved as today; build 8 uses the endpoint. Lucius is unchanged;
  - 2.8's unit settings bullet;
  - G4's content bullet for `fct_soe_units`, and G4 T8;
  - G5's content and T1/T3 as above.

**(b) G1's server half needs nothing from G1b beyond G1a. Holds.**
- G1 uses only these:
  - G1a's exports: `VERSION_SQL`, `AGE_SQL`, `STAMP_SQL`, `isVersion`, `wantsVersions`, `readVersioned`, `weigh` and `REFUSED`;
  - from page-rev.js, which predates PR 4: `pageRev`, `refuseOldPage` and `RELOAD`;
  - the literal `clock_timestamp()` for an insert. Importing G1b's `CREATE_STAMP_SQL` is allowed, because G1 is built on 9189bb3d.
- No G1 behaviour relies on a G1b refusal.
- G1's tests must still expect G1b's behaviour:
  - T13 and every whole PUT test send build 5 (`MIN_PAGE_REV`), because `fct_*soe_units` below 5 is refused by PR 4;
  - the endpoint tests send build 6 or above.
- G1a and G1b land together (neither is pushed yet). So "G1 may land between them" is moot, and section 10 row 5 stands.

**(c) Builds 6, 7 and 8 still follow. Holds.**
- `FCT_PAGE_REV` is '5' on all four pages: built:tracker.html:4298, paving.html:3708, kiewit-pinetree.html:3534 and kiewit-mansio.html:3535.
- PR 4's later groups (its G2 to G6) raise no build (actions4/spec.md).
- So G2 is '6', G3 '7' and G4 '8'. `MIN_LIST_REV` is 8, the endpoint's floor is 6, and G6's invoke sends `max(5, 8)` = 8.
- **Rule from here on:** if another PR raises `FCT_PAGE_REV` before PR 5's G2 lands, every PR 5 number moves with it. G2 is that build plus 1, the endpoint floor is G2's build, and `MIN_LIST_REV` is G4's build.

### 11.3 Other drift (not named by R1 to R21)

1. **CORS:** built:api/data/[key].js:362 sends `'GET, PUT, PATCH, OPTIONS'`. G1 adds POST. No suite pins this handler's line (scripts/test-bid-items-endpoint.js:222 pins another handler's).
2. **Where the POST sits:** every method passes the existing checks first, at built:api/data/[key].js:503 (`isAllowedKey`, 400 `Unknown key`), 507 (`isKeyAllowedForUser`, 403), 520 (`NOT_WRITTEN_HERE`, PUT and PATCH only) and 532 (`LEVEL3_ONLY`, GET, PUT and PATCH only). A POST of a key that fails the first two gets those answers, not 404.
   - The POST branch goes after the `LEVEL3_ONLY` check (532) and before the GET branch (539). It answers 404 `Not a list` only for an allowed key that is not a list key.
   - For scale entries below level 3, `LIST_LEVELS` refuses the POST, with its own words.
   - **Overrides:** 2.5 step 1, "Anything else answers 404".
3. **Read before the wipe check, as PR 4 built it for schedules** (built:api/data/[key].js:858-868):
   - `JV.readVersioned`, then the refusal, then `_prevValue = row.value; _prevValueLoaded = true`;
   - a failed read answers `refuseUnchecked`.
   - `_loadPrev` (787-798) reads only the value and stays as it is.
   - G1's whole PUT of a list key with a base follows the schedule pattern, using `refuseListOnBase`.
   - **Overrides:** "`_loadPrev` with `VERSION_SQL`" in 2.6.
4. **The PUT's write with a base:** a new branch beside built:1297-1311. It is the same statement (`STAMP_SQL`, `updated_at = $base::timestamptz`, returning `VERSION_SQL`), for a list key, and a miss goes to `listMissAnswer`. The generic upsert (1332-1339) still takes every list save without a base.
5. **PATCH order:**
   - PR 4's PATCH runs the wipe check on an unversioned read (built:1512-1525), then the versioned `UPDATE` (1526-1546), then `missAnswer` on a miss.
   - G1's PATCH of a list key with a base keeps that order. The only differences are `readListBase` and `listMissAnswer`.
   - **Challenge C4:** the versioned `UPDATE` (built:1526-1546) also requires `jsonb_typeof(value) = 'object'`, and PR 4 answers a miss on no row or a stored null as 404 `nothingToMerge` (1526, 1552-1554), as a PATCH without a base is answered (1556). Most list keys are arrays (CRM records, templates, scale entries, Lucius fields), so a PATCH of one with the current base misses with the version unchanged. `listMissAnswer` as first written would answer that 409 `Refused`, which tells the caller to reload for a request that can never land. So the PATCH passes `missing`, `nulled` and `notObject`, each `nothingToMerge` (R1's `listMissAnswer`): no row, a stored null, or a stored non-object at the base answer 404 "holds nothing to merge into", as without a base. A moved version answers `listConflictBody`. Anything else at the base answers `Refused`. T: a PATCH with the current base of a CRM people key (an array) answers 404 `Not found`, nothing written.
   - No page PATCHes a list key. A stale base is refused either way (by the wipe check or by `Conflict`), and nothing is written.
   - Below level 3, the existing merge refusal for the lists record (1484) stays.
   - **Overrides:** 2.6 "From G1" ("PUT or PATCH … version first") for PATCH only.
6. **`refuseCreate`'s wording** is a job's, a schedule's or the bonus's. G5's create-only for list keys answers `listConflictBody` (list-entries.js), not `JV.refuseCreate`. **Overrides:** 2.6 "From G5" step 3's "PR 4's base rules", in wording only.
7. **G5's contacts-route refusal:** it uses `refuseOldSheet(res, req, payload, what, 'reload')` (built:api/lib/page-rev.js:300-303). That answers `{ok: false, error: 'reload', message: <RELOAD detail>, detail}` and logs it. procurement.js `api()` shows `data.message` first (built:procurement.js:1508), so old Turf tabs show the reload line. `ERR_TEXT` (1464) needs no entry.
8. **The supplier rename lib:**
   - built:api/supplier-contacts.js has `renameStatement` (222-282) and `renamePOs` (284-291). `renamePOs` is now a wrapper around `renamePOsNow` (292-333).
   - The route is at 389-424. Its re-case branch (396-414) runs only when `from` and `to` differ only in letter case. It matches contacts by `lower(supplier_name) = lower(from)` and vendors by the folded `supKey`.
   - G1 moves `renameStatement`, `renamePOs` and `renamePOsNow` to `api/lib/supplier-rename.js` unchanged. It moves the branch's statement as `recaseStatement(sql, scope, from, to, who)`.
   - The route keeps its own case-only condition (T12 guard).
   - **Challenge C1 (replaces the alignment's rule, which was wrong):** the composite's step 2 chooses the contacts statement by the route's own condition, never by `supplierKey`:
     - `from.toLowerCase() === to.toLowerCase()` (a case-only change): `recaseStatement`;
     - anything else, a spacing-only change included: `renameStatement`, retried on a unique violation as the route does (built:api/supplier-contacts.js:415-424).
     - Step 1 still treats the change as a relabel (no tombstone, never `exists`, never a merge) whenever `supplierKey(from) === supplierKey(to)`. The list entry and the contacts statement use different tests.
   - **Why `recaseStatement` must not take a spacing-only change** (probed on a test database, p5_chal_test, against the built statements): contacts "Acme  Supply" (two spaces) and "Acme Supply", both with `bob@x.com`. The re-case statement for "Acme  Supply" → "Acme Supply" fails with `duplicate key value violates unique constraint "uq_supplier_contacts_email"` (neon-schema.sql:3146-3149 index `lower(supplier_name)` with the email). The rename would fail as a whole. The built `renameStatement` on the same rows answers `{moved: 1, merged: 1, filled: 0, rows: 0}`: the duplicate is merged and the other contacts move. Its case-only defect (`acme` → `Acme` answers `{moved: 0, merged: 2}` and soft-deletes both) does not arise for a spacing-only change, because `lower(from) <> lower(to)`, so no moving contact matches itself.
   - Contacts stored under some third spacing of `from` are left as they are, as today.
   - T (G1, T6): the spacing-only relabel with the same person stored under both spellings answers `list: 'ok'`, merges the duplicate contact (one live, one `deleted_at`), moves the others, and raises no error. The case-only relabel keeps every contact live (T6 as written).
   - **Overrides:** the line numbers 218-329 and 386-404 in 2.5 and G1.
9. **The sweep:**
   - api/cron/mathis-actions-sweep.js calls `execute.sweep(sql)` (built:api/lib/mathis-actions/execute.js:1733). The cron entry is at built:vercel.json:149-150, not 144-145.
   - G1 adds `sweepListRows(sql)` to list-entries.js. The cron file calls it after `execute.sweep`, each in its own `try`, so one failure does not stop the other.
   - The Mathis status check uses the card id taken from `rid` `mathis.<id>`.
   - `claimConfirm` is at built:api/lib/mathis-actions/store.js:216-227 (`interrupted`, or `proposed` and not expired). The `releasing` state (`claimRelease`, 239-252) and `partial` → `executing` (`claimRetry`, an undo) never send the card's forward request again. So "kept while `interrupted` or `executing`" is enough.
   - **Overrides:** 2.5 "How long a receipt is kept" and section 10.1's line references.
10. **For G6 (challenge C5 restates the mechanism):** an Undo is its own action row. `undoRow` and `undoMultiRow` make a new row with a fresh 32-hex id (`store.newActionId`, built:api/lib/mathis-actions/store.js:64) and `undo_of` set to the forward card's id. So an Undo's own request is naturally `mathis.<undo id>`, and no forward receipt answers it. The real collision is a second request sent under one card's own id: `claimRetry` (`partial` → `executing`, store.js:261) re-runs `putBackAll` on the same row (`retryUndo`, execute.js around 1098). Rule for G6 to G8: the first forward request of a card is `mathis.<id>`; any other request a card sends under its own id (a put-back, a retry of a put-back) is `mathis.<id>.<purpose>.<n>`, distinct per request and stable across re-sends of that request. The sweep reads the card id with `^mathis\.([0-9a-f]{32})(\.|$)` and checks the card's status in the receipt's own company (`mathis_actions` rows are per company). A rid that does not parse is swept as a page's, at 2 days. **Adds to:** 2.13 "Undo".
11. **`noStore` (challenge C6 corrects the scope):** built:api/data/[key].js sends `noStore` for the four lists records (`LIST_BLOB_KEYS`: GET 605, `_batch` 399), cost rows, job records and `LEVEL3_ONLY` GETs (530). It does not for CRM keys, templates, unit settings or Lucius. G1 changes nothing here: adding `version` and `age` beside a value changes no caching rule. The endpoint's answers carry entries (rates at level 3), so every endpoint answer calls `noStore(res)`, whatever the key.
12. **Page anchors** in 2.7, 2.8 and G2 to G4 are ref-m2 lines, now 1,400 to 2,000 lines further down. G2 to G4 find them by name. The built:tracker.html lines are:

| Name | Line |
|---|---|
| `_csEnsureTemplates` | 50139 |
| `_csPersistTemplates` | 50145 |
| `_csSaveAsTemplate` | 50146 |
| `_csApplyTemplate` | 50170 |
| `_csDeleteTemplate` | 50195 |
| `saveScaleManualEntries` | 18615 |
| `saveSoeUnitOverrides` | 18632 |
| `_soeDeleteManual` | 34519 |
| `_soeSendConfirm` | 34603 |
| `_soeSetUnit` | 35598 |
| `_readLists` | 25565 |
| `saveLists` | 25657 |
| `_procAddSupplierNow` | 30064 |
| `addSupplier` | 31284 |
| `_supRenamed` | 31339 |
| `_supAfterPORename` | 31424 |
| `saveCrmPeople` | 13524 |
| `saveCrmCompanies` | 13762 |
| `_crmSeedLists` | 17729 |
| `_crmRewriteListValue` | 17924 |
| `_crmCommitUpload` | 18537 |
| `pollLists` | 43551 |
| `_pollCrm` | 43820 |
| `_pollSoe` | 43890 |
| `_pollAll` | 43947 |
| `_luciusSaveCache` | 47683 |

13. **Moved test pins:**
    - test-money-reads-refused-sql.js:310 (the plain `_batch` answer).
    - test-money-reads-refused-sql.js:331 (level 3 scale entries saved whole as sent). G5 changes this one, because a scale entries save without a base becomes create-only. The G1 suites keep `PAGE_REV = MIN_PAGE_REV`.
    - The 405 checks of other handlers: test-deleted-came-back-sql.js:283, test-data-backup.js:513 and test-procurement-sql.js:269 (was 261).
    - **Added by the challenge (C13):** scripts/test-old-page-sql.js pins list saves from pages that name no build as landing: 1316-1318 ("the pick lists save from a page that names no build, as before", `fct_lists` from `OLD_TURF`), 1319-1320 (`fct_scale_manual` from `NO_PAGE`, "so does a list of another kind") and 1378 (a `fct_lists` save from `OLD`, which is `OLD_TURF`, logs nothing and is answered 200). G1 leaves them passing (G1 changes no save without a base). G5 changes all three, because those saves are then refused. scripts/test-job-sync-pure.js:401 pins `const FCT_PAGE_REV = '5'` ("and it says build 5"). G2 changes it to '6'.
14. **Kiewit "sales" (challenge C7):** 2.4 (`mayWriteListsIn`) says a Kiewit "sales" login is read as level 1. Since e19ea764, `accessFromRow` (built:api/lib/auth.js:154) gives a sales setting outside Turf and Paving no access. Such a login is refused at `isKeyAllowedForUser` (403) before any list rule. `mayWriteListsIn` is false for it, which the spec already says. G1 adds a test: a Kiewit and a Mansio sales login are answered 403 by the POST, and no list rule is reached.
15. **CRM keys outside Turf and Paving (challenge C8):** `LIST_KEY_RES` as 2.3 writes it holds only Turf's six and Paving's three CRM keys. Then 2.12's row "Kiewit and Mansio refused ('This division has no CRM')" can never be reached: a POST of `fct_kiewit_crm_people` answers 404 `Not a list`. kiewit-pinetree.html still holds CRM save code (`saveCrmPeople` and others, built:kiewit-pinetree.html:10096, 10274, 10385) with no CRM tab. So `LIST_KEY_RES` also holds `fct_kiewit_crm_*` and `fct_mansio_crm_*` (people, companies, opportunities), and `LIST_LEVELS` refuses every operation on them at every level with 403 "This division has no CRM". From G5 their whole PUT and PATCH get the build gate and then the same 403. G1 test: a POST to each answers 403 with those words at level 3, admin and platform.
16. **A stored value of the wrong shape (challenge C9):** the endpoint reads a lists record that is not an object, an array key that is not an array, or a map key that is not an object as 409 `Refused`, with nothing written and no receipt. It never treats it as empty, which would write a fresh list over whatever is stored. A stored JSON `null` and no row both count as empty (the first `add` creates the list). G1 test: a CRM key stored as `{}` refuses an `add`; a lists record stored as `[]` refuses a `set`.
17. **The remove rule's refusal (challenge C10):** `wipeSpecFor` (api/lib/wipe-guard.js) has no spec for the lists records, the CRM pick lists inside `fct_lists` or `fct_lucius_fields`, and `checkWipe`'s words ("…that this page does not have…") describe a whole copy, not explicit removes. So list-entries.js builds its own refusal in the shape `refuseWipe` takes, `{T, K, A, body: {error: 'Reload', detail, wipe: {stored: T, kept: K, added: A}}}` (wipe-guard.js:283-306, 316), with its own detail: `Not saved: this would remove <R> of the <T> <noun> in <list>, leaving <K>. Reload the page and check the list.` The noun comes from the shape table (an entry, a person, a template). `refuseWipe` logs it as today.
18. **The whole PUT's answer (challenge C11):** `version` is added only where the PUT carried a list `baseVersion` and asked with `versions=1`. A PUT without a base is answered exactly as today, `{ok: true}`, or S7's `{ok: true, listsKept}` below level 3 (T13 guard).
19. **`logRefusal` is not exported (challenge C12):** built:api/lib/page-rev.js:227-234 is module-private. Every PR 5 refusal by build (G1's endpoint, G5's gates, the contacts route) goes through `refuseOldPage` (240) or `refuseOldSheet` (300), which log. No G1 or G5 code calls `logRefusal` directly, and none exports it.
20. **Tombstones and the sweep (challenge C16):**
    - A `list_entry` tombstone written again for the same key (`ON CONFLICT … DO UPDATE`) sets `deleted_at = NOW()` and `deleted_by`, `via`, `snapshot`, `reason`, `moved_to` afresh, so D12's 30 days count from the latest remove.
    - The sweep deletes `list_entry` rows older than 30 days and `list_req` rows older than 2 days (11.3 item 10 for Mathis rids), by kind only. It tolerates a missing `mathis_actions` table as the cron already does for `execute.sweep` (a missing table keeps every Mathis receipt and sweeps the rest).
21. **A login raised since its page read the lists (challenge C17, a note):** a page that read a redacted copy (level 1 or 2) sends `expect` without rates. If the login is raised to level 3 before it sends, the endpoint compares rates too and answers `Conflict`. That errs safe (nothing removed or overwritten) and the page settles it by rule 8 and a read. No change.
22. **Stale text found by the challenge (C14):** the unit map key is `code||sub` (two bars, built:tracker.html:35601), not `<code>|<sub>` as 1.1's table writes it. kiewit-pinetree.html also has `saveSoeUnitOverrides` (built:kiewit-pinetree.html:11050), which 1.1 and 2.8 leave out. Line numbers in 2.x for page-rev.js (`pageRev` 168, `RELOAD` 217, `refuseOldPage` 240) and auth.js (`hasDivisionAccess` 323, `levelFor` 491) are the built ones; the older numbers in 2.4, 2.5 and 2.12 are ref-m2's.
23. **Old pages' no-change saves (challenge C15, a note):** PR 4 lets an old page's save of a job that changes nothing through (built:api/data/[key].js:642-668, `sameJobCopy` / `scheduleCleanupOnly`). No old page saves a list key without a person's action, apart from the load's carry-over and CRM seed, which run only at load. So G5 needs no such rule for list keys.

### 11.4 G1 as aligned (replaces G1's content where they differ)

- **Needs:** 9189bb3d (PR 4 G1b), which includes G1a.
- **New file `api/lib/list-entries.js`:** as G1 lists. It has its own `readListBase`, `listConflictBody`, `refuseListOnBase`, `listMissAnswer` and `sweepListRows` (11.1 R1, 11.3 item 9). It uses job-version.js's constants and `readVersioned` / `weigh` / `REFUSED`. Redaction uses money-redact.js's exports (R7).
- **New file `api/lib/supplier-rename.js`:** as 11.3 item 8, with the contacts statement chosen by the route's case-only test (C1).
- **list-entries.js also** (challenge): `LIST_KEY_RES` includes the Kiewit and Mansio CRM keys, refused at every level (11.3 item 15); a stored value of the wrong shape answers `Refused` (item 16); the remove rule builds its own refusal for `refuseWipe` (item 17); a tombstone written again resets `deleted_at` (item 20); `sweepListRows` parses Mathis rids as item 10 says and tolerates a missing `mathis_actions` table (item 20); every endpoint answer calls `noStore` (item 11).
- **api/data/[key].js:**
  - the POST branch where 11.3 item 2 says;
  - `version` and `age` on the single GET, and `versions` and `ages` on `_batch`, for list keys, with `versions=1` only (R17);
  - the whole PUT with `baseVersion` (11.3 items 3 and 4), with `version` in the answer only when a list base was sent and `versions=1` asked (item 18);
  - the PATCH with `baseVersion` (11.3 item 5, with C4's 404s);
  - CORS gains POST.
  - Nothing else in the handler changes. In particular these stay as they are: S7, `baseUpdatedAt`, the generic upsert, `savedWithJobs` and PR 4's gates.
- **api/lib/page-rev.js:** `MIN_LIST_REV = 8`, exported and used by nothing yet.
- **api/cron/mathis-actions-sweep.js:** calls `sweepListRows`.
- **Unchanged:** invoke.js, job-version.js, lists-keep.js, money-redact.js, the pages and the schema.
- **Tests:** as G1 T1 to T22, with these changes:
  - T11's single GET half becomes a regression test (R17);
  - T13 sends build 5 and expects PR 4's behaviour as built;
  - T17 and T22 answer with list wording through `listMissAnswer`;
  - T10 holds as written.
- **New tests:**
  - the R19 guard;
  - `readListBase`'s two 400s;
  - list wording on a whole PUT `Conflict` (a regression test against `JV.missAnswer`'s job wording);
  - a PATCH with a stale base answering `Conflict` or the wipe `Reload`, with nothing written;
  - a POST of an unknown key answering 400 `Unknown key`, and of an allowed non-list key answering 404 `Not a list`.
  - **Added by the challenge:** the spacing-only supplier relabel with a duplicate contact (C1); a PATCH with the current base of an array-valued list key answering 404 `Not found` (C4); a Kiewit and a Mansio sales login answered 403 by the POST (C7); a POST to a Kiewit or Mansio CRM key answered 403 "This division has no CRM" at level 3, admin and platform (C8); a stored value of the wrong shape answered `Refused`, nothing written (C9); the remove rule's refusal carries its own words and the `wipe` counts, and is logged (C10); a whole PUT without a base answered exactly `{ok: true}` (or S7's body) even with `versions=1` (C11); a tombstone written again carries the later `deleted_at` (C16); the sweep keeps a receipt `mathis.<id>.back.1` (3 days old) while card `<id>` is `executing` in the receipt's company, and sweeps it once the card is done (C5).
- **Suites G1 must leave passing, beyond those named above** (C13): test-lists-merge-sql (S7), test-lists-wipe-guard, test-wipe-guard-sql, test-app-data-cas, test-app-data-patch-sql, test-crm-schools-server, test-manage-lists-browser, test-old-page-sql, test-supplier-contacts-sql, test-money-reads-refused-sql, test-job-version-sql, test-mathis-actions-sql, test-mathis-actions-release-sql and test-mathis-files-sql (the three that drive the sweep cron; added keys in its answer are fine), and the known failures stay the known ones.

### 11.5 Owner questions

**The alignment said "none". The challenge found one (C2). It does not block G1. It blocked G4's unit settings change and G5 until the owner answered (A'') on 2026-12-20, below.**

**Q1. A unit setting from a page opened before G5 (builds 5, 6 and 7).** D1(1) (2026-12-19) says a list save from such a page is refused with the reload line. "Refuse those too" (2026-12-20) refuses an old page's unit settings so that a unit change is never half saved. After G5 the job floor stays 5 (D2), so a build 5 to 7 tab's job saves land. Its unit change saves the map and the jobs' bid units at once (`_soeSetUnit`). Both rules cannot hold for that tab:
- **(A) The alignment's exception.** Keep saving a build 5 to 7 tab's whole unit map, as today, until `MIN_PAGE_REV` reaches 8. No half save. But a stale map can silently put back a unit a colleague changed or cleared, with no word to anyone, which D1 and D7 were meant to stop. Only level 3 and admin can do it.
- **(A'') A narrow exception (recommended).** Take a build 5 to 7 tab's whole unit map only where it differs from the stored map in at most one key (the person's own change on an up-to-date copy). Otherwise answer 409 `Reload`, logged, as D1(1) says. Up-to-date tabs save as today with no half save. A stale tab is refused and told to reload; its jobs' bid units may already have landed, so that one case is a half save, but the person is told the change was not saved and the stored map keeps the colleague's change.
- **(B) D1(1) as written.** Refuse every build 5 to 7 unit map save. Every unit change from those tabs is half saved (the jobs take the unit, the map does not), each time with the reload line.
- **(C) Raise the job floor to 8 for level 3 and admin at G5.** No half save and no stale map, but their build 5 to 7 tabs' job saves are refused too, which D2 kept open, and PR 4's refusal rule drops their unsaved job edits.

**Recommendation: (A'').** It keeps D1's protection wherever the page's copy is stale, and keeps "Refuse those too"'s whole save wherever it is not. G1 is built the same under every answer.

**DECIDED 2026-12-20 by the owner: (A'').** The owner was asked "Tabs opened before PR 5: save their Scale of Economy unit changes if that tab's copy is up to date?" (the four options as above) and answered "Save if up to date". G4 and G5 build (A''): a build 5 to 7 tab's whole `fct_*soe_units` map is taken only where it differs from the stored map in at most one key; otherwise 409 `Reload`, logged; the same key changed by both, the later save wins (rule 8 by elapsed times where the page sends them, else the arrival order). 11.2 (a)'s option-A text is superseded by this.

### 11.6 Challenge notes (2026-12-20)

An adversarial pass re-read the code at 9189bb3d for every R check, every drift claim and the hunt list, and probed the supplier rename statements on a test database (p5_chal_test, dropped after). What it changed in this section:
- **C1 (major, fixed in 11.3 item 8):** the alignment had the composite call `recaseStatement` whenever `supplierKey(from) === supplierKey(to)`. A spacing-only rename then raises a unique violation where the supplier has the same contact under both spellings, and the rename fails. Now: `recaseStatement` only for a case-only change, `renameStatement` with its retry otherwise; the list entry still relabels on `supplierKey`.
- **C2 (major, owner question 11.5 Q1):** 11.2 (a)'s exception contradicts D1(1). It is now option A of an owner question, recommended A''.
- **C3 (minor, 11.2 (a) G4):** the job rewrite waits for the unit `set` to land, parked sends included.
- **C4 (minor, R1 and 11.3 item 5):** `listMissAnswer` takes PR 4's 404 options for a PATCH, so an array-valued list key's PATCH answers "nothing to merge into", not `Refused`.
- **C5 (note, 11.3 item 10):** an Undo is its own action row; the collision to avoid is a second request under one card's id (Retry undo's put-back).
- **C6 (note, 11.3 item 11):** `noStore` covers the lists records, cost rows, jobs and `LEVEL3_ONLY` GETs only; the endpoint's answers call it.
- **C7 to C12 (minor, 11.3 items 14 to 19):** Kiewit sales has no access since e19ea764; Kiewit and Mansio CRM keys must be list keys for "This division has no CRM" to be reachable; a stored value of the wrong shape is refused; the remove rule has its own refusal words; `version` on a whole PUT only with a list base; `logRefusal` is private.
- **C13 (note, 11.3 item 13 and 11.4):** more test pins G5 and G2 must change, and the suites G1 must leave passing.
- **C14 to C17 (notes, 11.3 items 20 to 23):** tombstone `deleted_at` reset and a tolerant sweep; stale text (`code||sub`, K's `saveSoeUnitOverrides`, line numbers); no no-change rule needed for old list saves; a login raised mid-session errs safe.
- **R3:** `_jobUnsavedNames` is at 12090, not 12088.
- **Checked and held:** R1's and R17's and R21's drift as the alignment states it; R2, R4 to R16, R18 to R20; 11.2 (b) and (c); 11.3 items 1 to 4, 6, 7, 9, 12 and 13. Also checked with no drift found: the Reload body and detail (built:api/lib/page-rev.js:217-220), `missAnswer`, `Busy` and `Unavailable` bodies, below-level-3 hidden fields (`keepLists`, `redactLists`), `_jobNotice`, the retry timer, the signed-out mark, `beforeunload`, PR 4's list-key handling (no list key is a PR 4 versioned key), and the server writers of list keys (R11).
