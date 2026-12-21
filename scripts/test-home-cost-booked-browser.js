#!/usr/bin/env node
'use strict';
/**
 * The Home tab's Cost Booked card, in a real browser.
 *
 * Run: node scripts/test-home-cost-booked-browser.js
 *      (skips cleanly when playwright is not installed: npm i --no-save playwright)
 *
 * Jobs by Stage & Year counts each job whole, in the period of the one date
 * its stage reads: the day it finished, started or is set to start. Under the
 * three stage cards, Cost Booked counts money where it was spent: every daily
 * entry, on any job, in the period its own date falls in, costed as the job's
 * Actual Cost is (the entry's imported total where it has one, else its labor,
 * equipment and material) and split by the stage the job is in now, Other for
 * a job in none (bidding, on hold or no status). The one exception is history
 * keyed in late, and only where the office says so: a completed job filed
 * under a year with Set years, whose every dated entry falls after that year
 * (keyed in once the job was done, so dated the day each was saved), counts
 * its entries — those with no date that can be read too — in that year, with
 * no month, as the Completed card counts the job. A Projected Completion moves
 * no money: a completed job whose every entry falls after it may be history
 * keyed in late, a job pushed to a later season whose Projected Completion
 * was never moved, whose money was spent when its entries say, or warranty
 * and punch-list visits. Its entries keep their dates, and Cost Booked names
 * the job only where the two cards part — where its entries count in another
 * row than the one Completed has it finish in (a later year under All years,
 * a later month by month), and, in the period it finished in, the entries
 * dated after that period. It names them in two kinds, each in a sentence of
 * its own and the costlier kind first: the jobs whose every entry falls after
 * the year they finished ("dated after the year it finished"), which Set
 * years can file there, and the rest ("dated after it"), so neither hides the
 * other in "and N more". The advice that follows fits the jobs named, told
 * apart by job, not by name: Set years for one of the first kind — a button
 * that opens the Set years panel on the year such jobs finished in, for one
 * who may edit jobs — and, for history keyed in late on the others, the dates
 * the work was done. A job filed with Set years is named where its entries
 * are moved ("the year Old Mill Courts is filed under with Set years").
 * Neither applies before the job's daily rows older than 90 days are in hand,
 * which takes every page of the backfill's read. A backfill that fails is
 * tried again by itself — 2 s later, then 5 s, and longer — until a try
 * works, one line over the stage cards saying meanwhile whose entries could
 * not be loaded yet, and that the costs and margins leave them out — at once
 * where the read of the last 90 days failed too — and Cost Booked's note,
 * read a screen or more below it, pointing to it first ("Daily entries that
 * could not be loaded yet are left out: the line over the cards says
 * which.") and saying no more of it. scripts/test-home-metrics.js checks the
 * sums (_homeCostView) in Node; this checks what reaches the screen. Turf
 * (tracker.html) and Paving (paving.html) run the same code, so both are
 * checked, on twenty-nine books.
 *
 * The main book has jobs in every stage, one bidding and one on hold, with
 * daily entries over months of 2025 and 2026: some carrying an imported total,
 * some costed from hours × rate, equipment and material, one with a date that
 * cannot be read and one written day first (14/05/2025, which reads month
 * first as month 14):
 *
 *   - All years: a fourth card after Completed, In Progress and Awarded, a row
 *     a year, newest first, and a No date row last; on each row the jobs with
 *     entries and their cost by stage — Completed, In Progress, Awarded, Other
 *     and Total, the Other column there only while a job outside the stages
 *     has entries in the period; tiles Cost Booked, On Completed Jobs, On Jobs
 *     In Progress, On Awarded Jobs, On Other Jobs ("bidding, on hold or no
 *     status", only then) and Jobs With Entries, which counts the jobs with an
 *     entry in the period — not the award or the job on hold that have none —
 *     over how many entries;
 *   - a year, a quarter and a month chosen on the heading's pickers, as a
 *     person would: the rows go by month, the tiles narrow to the period, a
 *     year's months add up to its row under All years, the Other column comes
 *     and goes with the bidding job's entries, a period with no entries says
 *     so, and back on All years the card is as it was. The year picker's
 *     tooltip says it narrows Cost Booked too, except a completed job filed
 *     under an earlier year with Set years whose every entry is dated after
 *     that year, whose entries count in that year, and Cost Booked's heading
 *     says how it counts, the Set years exception among it;
 *   - every figure's breakdown, pinned by a click: exactly the jobs behind it,
 *     each with what its entries in the figure cost, then how many there are,
 *     high to low, adding up to the figure (a Jobs figure, or a row's own
 *     cell, lists as many jobs as it counts), and under each job's name the
 *     status it has now. It is headed with its tile's label (On Completed
 *     Jobs, not "On Completed"), and says what it counts and that it costs
 *     the entries as the job's Actual Cost is, not "as on Cost Tracking". A
 *     job's name is shown as text, never markup; a tap opens one on a touch
 *     screen;
 *   - the entry with no date that can be read: in All years' No date row, in
 *     no year, quarter or month, and a note says so, with its cost. The
 *     day-first entry: in 2025's row; in the whole of 2025 in the "2025, month
 *     not set" row, which a note says holds an entry whose month cannot be
 *     read, as its breakdown says under the job's name; in a quarter or a
 *     month of 2025 a note of its own says it is counted in 2025 with no
 *     month, so not in the period;
 *   - under All years each stage's Actual Cost in its own card is Cost
 *     Booked's On <stage> Jobs: both count every entry of those jobs (the
 *     Awarded card shows no spend, so its jobs' entries are summed here);
 *   - a job in progress since 2025, with entries in both years, counts whole —
 *     every entry — in In Progress, in 2025 and in September 2025, the month it
 *     started, while Cost Booked splits it: 2025's entries under 2025, 2026's
 *     under 2026;
 *   - on a phone, 360, 390 and 414 px wide, a tap on Cost Booked's tile pins
 *     its breakdown with every cell of the Cost Booked column inside the
 *     panel. It was the last of four columns, past the panel's right edge.
 *
 * The late book is history keyed in late: Archive Oval, finished 05/19/2023 by
 * its Projected Completion, and Old Mill Courts, which has no dates and is
 * filed under 2022 with Set years through its dialog, every entry of both
 * dated 11/02/2026. Old Mill Courts' entries count in 2022: in its row under
 * All years, and in "2022, month not set" in the whole of 2022, a note saying
 * what that row holds. They are in no quarter or month of 2022, a note in Q2
 * 2022 saying why, and not in November 2026, where they are dated: a note
 * there, and under All years, in Q4 2026 and in 2026, says where they count
 * and why, naming the job ("the year Old Mill Courts is filed under with Set
 * years"), and the breakdowns of those figures say what they leave out
 * ("Left out: …"), while 2022's says it counts the entries "dated in 2022 or
 * counted in it by Set years". Archive Oval's count where they are dated, in
 * November 2026: a note there, under All years, in 2026 and in Q4 2026 names
 * the job and its Projected Completion ("Includes 3 entries ($32,250) on
 * Archive Oval dated in a later year than its Projected Completion
 * 05/19/2023: every entry on that completed job is dated after the year it
 * finished. If that is history keyed in late, Set years can file the job
 * under 2023, the year it finished, and its entries then count there, with no
 * month; …; if the entries are warranty or punch-list visits, they already
 * count where they belong."), and one in 2023 and Q2 2023, where it finished,
 * says its 3 entries are dated after the period. Each one's breakdown says
 * under its name why its entries count where they do. For one who may edit
 * jobs the note's Set years is a button: a click on it opens the Set years
 * panel on Completed and 2023, the year Archive Oval finished in, listing it,
 * with "Move ticked jobs to" on 2023 too (the heading's Set years… opens on
 * the period's year, this year under All years, where it is not listed).
 * Without edit rights it is plain text, and the note reads the same. (No
 * role that sees the Home tab lacks edit rights today: the page's own
 * perm.canEdit is turned off for it, as test-home-stage-breakdown-browser.js
 * does.)
 * Controls: Ridge Fields, finished with an entry before its Projected
 * Completion and one after, and Valley Turf, in progress with every entry
 * after its start, keep every entry on its date; under All years every entry
 * counts once, and Completed's Actual Cost is still On Completed Jobs.
 *
 * The slipped book is a job pushed to the next season whose Projected
 * Completion was never moved: Seneca Ridge Fields, Complete, started
 * 08/04/2025, due 10/31/2025, worked April to June 2026. Its entries count in
 * their own months — May 2026 holds its May entries — and a note names it
 * there, "dated in a later year"; 2025 and Q4 2025, where it finished, say its
 * entries are dated after the period and count where they are dated. Beside
 * it Burrell Rec Fields, due 06/30/2025 and worked in September and October
 * 2025, within the year it finished: not named under All years, where its
 * entries are in the row Completed counts it in, but in 2025 and Q4 2025, by
 * month, "dated in a later month", in one note with Seneca Ridge Fields
 * whose advice fits the two, naming each ("Set years can file Seneca Ridge
 * Fields under 2025, the year it finished, …; on Burrell Rec Fields, the
 * entries need the dates the work was done; …"), and Q2 2025,
 * where Burrell Rec Fields finished, says the same of its entries, sending
 * history keyed in late to the dates the work was done ("If that is history
 * keyed in late, its entries need the dates the work was done; if the job
 * ran late, …"): Set years could not move them. Seneca Ridge Fields, every
 * entry after the year it finished, is named "dated after the year it
 * finished"; Burrell Rec Fields "dated after it".
 *
 * The filed book has two jobs filed under different years with Set years —
 * Brush Creek Park under 2022, Kiski Valley Fields under 2021 — their entries
 * dated in 2025 and 2026, and an entry of Brush Creek Park's with no date that
 * can be read. The notes list both years and name the jobs, the words agreeing
 * with them ("the years Brush Creek Park and Kiski Valley Fields are filed
 * under", "the year Brush Creek Park is", "the year Kiski Valley Fields is");
 * a breakdown of a period or a row whose entries count in another year says
 * "Left out: …", the tile's and a month row's alike, naming them, and one that
 * holds them, that it counts the entries "dated in 2022 or counted in it by
 * Set years". The entry
 * with no date goes with its job: in 2022's row under All years, in "2022,
 * month not set", among the entries with no month in Q2 2022, and no note
 * says it carries no date.
 *
 * The gate book is the late book with Old Mill Courts filed under 2022 already,
 * served as the page reads it: the last 90 days of rows first — every entry
 * keyed in on 11/02/2026 — and the older ones (Ridge Fields' 2022 entry,
 * Valley Turf's 2025 one) about two seconds later. While that read is held,
 * Old Mill Courts' entries are on their dates and no note names a job: Ridge
 * Fields, with its 2022 entry still on its way, would read as a job whose every
 * entry is after its Projected Completion. Once the rows land the page draws
 * again by itself, the entries move and the notes show. With that read's
 * first page answering 500 the history does not come: the entries stay on
 * their dates and a line over the cards, first in the stack, says the older
 * entries could not be loaded yet ("Daily entries more than 90 days old could
 * not be loaded from the server yet, so the costs and margins here leave them
 * out, and Old Mill Courts, filed under 2022 with Set years, counts its
 * entries on their own dates for now; the page keeps
 * trying."), drawn again with the cards on the pickers, Cost Booked's note
 * pointing to it and saying no more. About two seconds later the page reads
 * the rows again by itself, with no reload, and once that read answers the
 * history lands and the line goes.
 *
 * The paged book is the gate book with the older rows' read answered page by
 * page, five rows a page in job order, as the server pages ten thousand: the
 * first page says there are more (Archive Oval's and Old Mill Courts'
 * entries), the second holds Ridge Fields' 2022 entry and Valley Turf's 2025
 * one. The page reads on, asking for the second page at offset 5. With that
 * page answering 500, or its connection dropped, the history does not come
 * yet: Old Mill Courts' entries stay on their dates, no note names a job —
 * Ridge Fields, its 2022 entry missing, would read as finished before every
 * entry — and the line over the cards says the older entries could not be
 * loaded; about two seconds later the page reads every page again by
 * itself, and the history lands. With both pages answering, the second
 * page's rows are in the figures and Old Mill Courts' entries move to 2022.
 *
 * The poll book is dated from the page's own today: Keyed In Field, filed
 * under 2023, every entry keyed in within the last 90 days; Hilltop Courts,
 * filed under 2022, with an entry from 150 days back and one from 10; Hill
 * Park, in progress. A colleague saves a job (the index's stamp moves) and the
 * tab is shown again, so the page polls and reloads the jobs, and that
 * reload's older rows' read is held. Keyed In Field's last 90 days are its
 * whole history, so its money stays in 2023 through every draw of the card;
 * Hilltop Courts waits — its older entry gone, its recent one on its date —
 * until the held read answers, and then both count in 2022.
 *
 * The naming book is a season of short jobs: five rain-outs, each finished a
 * few days before its only entries, in the same month, named in no period and
 * carrying no "every entry dated after" line in any breakdown; a month-end
 * slip, Month End Slip, finished 04/30/2026 and worked 05/04 and 05/05,
 * named in 2026, Q2 2026 and May 2026 and in April 2026's "finished in"
 * sentence, never under All years, with no Set years advice; and Kingston
 * Oval, finished 05/19/2023 and keyed in on 11/02/2026, costing less than any
 * of them, named "dated after the year it finished" in a sentence of its own
 * — in 2026 after Month End Slip's, whose entries cost more — and the note's
 * Set years opening on 2023, where it is listed. Filing it under 2023 through
 * Set years — the advice the note gives — keeps it in May 2023 on Completed
 * ("year set by hand", "month from its Projected Completion 05/19/2023") and
 * puts its money in "2023, month not set" on Cost Booked, the note naming the
 * job it is filed under, and Q2 2023's note says those entries have no month.
 *
 * The wording book has the note's other forms: a job with an entry inside
 * the period and one after it ("1 of its entries ($2,500) is dated after June
 * 2026"), two such jobs ("2 of their entries ($4,000) are dated after Q2
 * 2026"), two jobs finished in 2024 with every entry keyed in in 2026 ("their
 * 3 entries ($16,000)", and Set years advice for several jobs), a mix of
 * jobs Set years can and cannot move (", where every entry on it is dated
 * after that year, …; on the others, the entries need the dates the work was
 * done"), the two kinds in sentences of their own, jobs Set years cannot move
 * alone ("its entries need the dates the work was done", "their entries …"),
 * and a Substantially Complete job whose only entries are a punch list after
 * its Projected Completion. Every note that names a job ends with the
 * warranty clause: "if the entries are warranty or punch-list visits, they
 * already count where they belong."
 *
 * The retry book: Rostraver Athletic, finished 06/20/2025, its entries older
 * than 90 days; Kensington Oval, filed under 2023 with Set years, its history
 * keyed in on 11/02/2026; California Sod, in progress. The older rows' read
 * answers 500 once: within a few seconds the line over the cards reads "Daily
 * entries more than 90 days old could not be loaded from the server yet, so
 * the costs and margins here leave them out, and Kensington Oval, filed under
 * 2023 with Set years, counts its entries on their own dates
 * for now; the page keeps trying.", Cost Booked's note pointing to it and
 * saying no more, and Kensington Oval's entries are on their dates; about 2 s later
 * the page tries again by itself, with no reload and no click, and the
 * history lands — Rostraver Athletic's money in 2025, Kensington Oval's in
 * 2023, the note naming it, the line gone. A read that keeps failing keeps
 * the line and is tried again 2 s after it failed, then 5 s after that. With
 * a try pending, a poll's reload reads the rows anew and its own backfill
 * lands the history, and the old tries stop: nothing is read after the
 * reload's own reads.
 *
 * The season book: four completed jobs finished 2022–2025 whose only entries
 * are small 2026 warranty visits, two 2026 jobs that slipped, their Projected
 * Completions never moved — Latrobe Elementary, $60,000, due 06/12/2026 and
 * worked in August and September, and Unity Township Park, $48,000, due
 * 07/02/2026 and worked in September — and a job in progress. In 2026 and Q3
 * 2026 the two that slipped are named in a sentence of their own, first,
 * their entries costing more, and the warranty jobs in the other, three by
 * name and 1 more; they used to be named all together, the warranty jobs
 * first, and the two that slipped left in "and 3 more". Under All years,
 * where the slipped jobs' entries are in the year they finished, only the
 * warranty jobs are named. The hidden book: three jobs finished 11/15/2025
 * with entries in December and February, which Set years cannot file, and
 * one finished 09/30/2023 with a $100 entry keyed in in 2026, which it can:
 * 2026's note names that one in a sentence of its own, where it was the
 * "1 more", and its advice names it too ("Set years can file Jeannette
 * Infield under 2023, …; on the others, …"). The untitled book: two jobs
 * with no name, both "Untitled Project", finished 06/30/2024 and 09/30/2023,
 * each with its history keyed in in 2026: the note tells them as two jobs ("a
 * job under the year it finished", never "the job under 2024"), and its Set
 * years opens on every year, the two having finished in different ones, with
 * "Move ticked jobs to" on "Choose a year…", which cannot be chosen, and Move
 * disabled — on From dates, Move moved nothing and said "moved — saved".
 * Every step a click or a key: ticking the 2024 job leaves Move disabled;
 * 2024 chosen in that list, opened by a click, with ArrowDown and Enter,
 * enables it, the list standing where it was with the focus; Move files the
 * job under 2024, saved once, "1 job moved — saved"; and the job ticked again
 * and moved to 2024 again is left as it was — no second save at the stub —
 * and counted once, as moved: the status stays "1 job moved — saved" (it
 * read "1 job moved — saved; 1 job was set so already — not moved").
 *
 * The four book: four completed jobs filed under 2021 to 2024 with Set years,
 * their entries dated in 2026, one with markup in its name, which shows as
 * text: the notes name them — "the years Avonworth <b>Field</b>, Bethel Park
 * Turf, Chartiers Valley Oval and 1 more are filed under" under All years,
 * three by name in Q3 2026, one in October 2026 — and so does a breakdown's
 * "Left out:". The visit book, dated from the page's own today: Montour
 * Field, filed under 2023, its history keyed in 40 days ago, and a job in
 * progress. A colleague logs a warranty visit on Montour Field dated two days
 * ago, which a poll's reload brings: it counts in 2023 with the job's other
 * entries, and the note of the month it is dated in names the job.
 *
 * The names book: five completed jobs filed with Set years, two of them both
 * called Hempfield North, their entries dated in Q3 2026. A name two jobs
 * share is listed once, with how many, in the notes and a breakdown's "Left
 * out:" alike: "the years Brentwood Park, Hempfield North (2 jobs) and Mars
 * Area are filed under" for September 2026's four, and "Brentwood Park,
 * Hempfield North (2 jobs), Mars Area and 1 more" — the jobs left counted —
 * for all five. It was listed twice, taking the place of Mars Area's name.
 * The remedy book: Sewickley Heights <b>Oval</b>, finished in 2024, its
 * entries keyed in in May 2026 — Set years can file it — beside Moon Area
 * <b>Field</b>, finished 05/15/2026 and worked in June and July, and Ross
 * Park Infield, finished 08/14/2026 and worked in October. In Q2 2026 the
 * advice names each job, as text ("Set years can file Sewickley Heights
 * <b>Oval</b> under 2024, the year it finished, …; on Moon Area <b>Field</b>,
 * the entries need the dates the work was done; …"), Moon Area Field told as
 * one job though named for its June entry and its July one; in 2026, with two
 * jobs Set years cannot file, "on the others". The link book: Hempfield
 * North, finished 05/19/2023, its entries dated in 2026. The note's Set years
 * opens the panel with "Move ticked jobs to" on 2023, the year the note says
 * (it was on 2022, the year before the one listed, and a job ticked and moved
 * went a year early); ticking the job and pressing Move files it under 2023,
 * where its entries then count, and the note's advice goes. The heading's Set
 * years… still starts "Move ticked jobs to" on the year before the one it
 * lists. The refile book: Plum Creek Fields and Oakmont Turf, finished in 2025
 * and 2024, every entry keyed in in 2026, so the note's Set years opens on
 * every year with Move waiting for one; Verona Park, completed and filed under
 * 2025 with Set years before the panel opens. Every step a click or a key:
 * Plum Creek Fields ticked, 2025 chosen, Move — "1 job moved — saved" — then
 * Select all, the three listed, and Move, the list still on 2025: Oakmont Turf
 * moves, and the status reads "2 jobs moved — saved; 1 job was set so already
 * — not moved", Verona Park the one set so already, never saved at the stub,
 * and Plum Creek Fields, moved a moment before, counted once, as moved (it
 * read "2 jobs were set so already", the job just moved among them); the
 * two moved jobs' money then counts in 2025. Verona Park, then moved to 2024
 * by the year on its own row, is a job moved, no longer one set so already:
 * "3 jobs moved — saved".
 *
 * The outage book: the older rows' read keeps failing while the last 90 days'
 * answers. Rostraver Athletic, finished in 2025, its entries older than 90
 * days; Kensington Oval and Kiski Valley Fields, filed under 2023 and 2021
 * with Set years, their history keyed in on 11/02/2026; California Sod, in
 * progress; Belle Vernon <b>Field</b>, in progress, with an entry from 2025.
 * One line over the cards, first in the stack, the Completed card beneath it
 * with its figures, speaks for every job — "Daily entries more than 90 days
 * old could not be loaded from the server yet, so the costs and margins here
 * leave them out, and 2 jobs filed with Set years count their entries on Cost
 * Booked on their own dates for now; the page keeps trying." — and as
 * each job is read whole by its own Daily Tracking's Reload, clicked as a
 * person would, it names those still waiting: "for 4 jobs", then three by
 * name and two, in order of name, a name with markup in it shown as text,
 * and the one filed job left ("Kiski Valley Fields, filed under 2021 with Set
 * years, counts its entries …"), Kensington Oval, read whole, counting its
 * money in 2023, Cost Booked's note pointing to the line before saying so.
 * Once every job is read whole the line goes, the pointer with it, and the
 * page no longer counts the read as failed, so a later poll's reload, its
 * own older rows' read held, shows no line while its jobs wait. The down
 * book: every read of the daily rows failing from the boot, the 90-day read
 * too: the line says "Daily entries could not be loaded from the server yet,
 * so the costs and margins here leave them out; the page keeps trying.", the
 * Completed card beneath it with its jobs and contracts, Cost Booked "No
 * daily entries loaded yet." and the Activity Log "No daily entries loaded
 * yet: they could not be read from the server, and the page keeps trying." —
 * not "No daily entries yet.", as if there were none; once the service
 * answers, the try again brings every entry, with no click, and the Activity
 * Log lists them. The quiet book: a quiet season, every entry more than 90
 * days old, so the read of the last 90 days finds none, while the older
 * rows' read fails: the line says the older entries could not be loaded, and
 * the Activity Log "No daily entries loaded yet: those more than 90 days old
 * could not be read from the server, and the page keeps trying." — it said
 * "No daily entries yet.", as if the season had none — until a try lands and
 * it lists them. The reload book, dated from the page's own today, in two
 * forms — every entry within the last 90 days, and one older: after a
 * healthy boot every read of the daily rows fails, and a colleague's save
 * brings a poll's reload; the jobs lose their rows, Cost Booked says "No
 * daily entries loaded yet.", the Activity Log says why, and the line "Daily
 * entries could not be loaded …" shows at once, before the reload's own
 * older rows' read is made; that read fails too, and once the service
 * answers, the try again brings every entry back with no click. With every
 * entry within 90 days the reload used to take the failed read for the jobs'
 * whole history and never try again.
 * The waits book: the older rows' read failing, so every job waits —
 * Kensington Oval, filed under 2023 with Set years, its entries in hand all
 * keyed in on 11/02/2026; Hempfield Park, filed under 2026, the year it
 * finished, an entry in hand dated 11/02/2026; two jobs in progress both
 * called Baldwin Oval; and California Sod. The line names Kensington Oval as
 * counting its entries on their own dates "for now" — the
 * entries still to come could rule its year out too: not "until they are" —
 * and not Hempfield Park, whose entry in 2026 rules its year out whatever
 * comes. Read whole one by one, the jobs left are named in order of name, a
 * name two share once, with how many: "for Baldwin Oval (2 jobs), Hempfield
 * Park and Kensington Oval" — four jobs, three names, not "for 4 jobs" —
 * then "for Baldwin Oval (2 jobs) and Hempfield Park". With every read of the
 * rows failing, the 90-day read too, the line names no job filed with Set
 * years: none has an entry in hand. The namesake book: the older rows' read
 * failing, every job waits, two of them called Kensington Oval — one
 * completed and filed under 2023 with Set years, its entries in hand all
 * keyed in on 11/02/2026, the other in progress. The line tells the filed one
 * by its year, not by the name both carry: "…, and a job filed under 2023 with
 * Set years counts its entries on their own dates for now; …"
 * — and so once California Sod is read whole, "for Kensington Oval (2 jobs)";
 * once the other Kensington Oval is read whole too, the name is the filed
 * job's alone and the line says it. The twin book: two completed jobs both
 * called Hempfield North, one finished in 2024 with its entries keyed in in
 * May 2026, which Set years can file, and one finished 05/15/2026 and worked
 * in June and July, which it cannot. In 2026 one note names both, and its
 * advice names neither: "Set years can file a job under the year it
 * finished, where every entry on it is dated after that year, …; on the
 * other, the entries need the dates the work was done" — "file Hempfield
 * North …; on Hempfield North, …" told them apart no better. The shrink book:
 * Rostraver Athletic's one entry is from 2025, California Sod's four are
 * keyed in on 11/02/2026; the older rows' read fails, and before its try
 * again two of California Sod's entries are removed on the server, so the try
 * reads fewer rows than the 90-day read had: Rostraver Athletic's entry lands
 * in 2025 all the same. It used to be dropped, its job marked as having its
 * history.
 *
 * The returns book puts returns on the stage cards: an In Progress job whose
 * two -$2,000 returns read -$4,000 on Actual Spend — tile, row cell and
 * breakdown — as Cost Booked writes it, not $-4,000; a completed job netting
 * -$0.30 reads $0 on Actual Cost, not $-0.
 *
 * The odd book has figures that came out wrong: a completed job's entries of
 * $1,000.29, $28.11 and $0.10, which added one by one make $1,028.4999…, show
 * one dollar figure on Completed's Actual Cost and On Completed Jobs (added
 * year by year they made $1,028.50, a dollar more); a month whose entries net
 * to -$0.30 shows $0, never -$0; a month booked below nothing, or with a stage
 * below nothing, gives no tile a share of the cost; an entry dated in 2062,
 * after today whatever the machine's date, is counted and a note says so.
 *
 * Checks marked (control) pass on the code before the change they cover too:
 * the main book's on the code before Cost Booked (503ca30), the late book's,
 * the odd book's and the phones' on the code before late-keyed history and
 * the phone layout (731f7a8), the slipped, filed, gate and returns books'
 * on the code before only Set years moved money (3ecdeba), and the paged,
 * poll, naming and wording books' on the code before the backfill read every
 * page and the notes named a job only where the cards part (d41c239), and
 * the retry, season, hidden, untitled, four and visit books' on the code
 * before a failed backfill was tried again, the notes named the jobs filed
 * with Set years and the two kinds of job apart, and the note's Set years
 * was a button (ef37c81), and the names, remedy, link, outage, down, reload
 * and shrink books', and the hidden book's "on the others", on the code
 * before the line over the cards, a failed read of the last 90 days told
 * from one that found nothing, the older rows merged whatever their count,
 * the note's Set years starting "Move ticked jobs to" on its year, the advice
 * naming the one job meant and a shared name listed once (d469740), and the
 * waits and twin books', and those added to the untitled, outage and down
 * books, on the code before the line named a shared name once and a filed
 * job only where it was so, Cost Booked pointed to the line, the empty
 * states said the entries could not be loaded, Move waited for a year and a
 * job set so already was left as it was, and the advice named no shared
 * name (9876a3d), and the refile, quiet and namesake books', on the code
 * before a job moved and moved again to its year was counted once, the
 * Activity Log said why it lists nothing where only the older entries could
 * not be loaded, and the line told a filed job by its year where another
 * waiting job shares its name (fa8e8c1). The reload book's try again, which
 * round 7 brought, is a control now: the line coming at once, it lets the
 * reload's own older rows' read fail too before the service answers, and so
 * passes on 9876a3d as well (it fails on d469740). They show the book reads
 * there as the rest of the checks expect.
 *
 * Harness (see test-home-stage-breakdown-browser.js): served over HTTP, every
 * API stubbed, and fct_division must match the page or it bounces to
 * divisions.html. Mathis's greeting is marked seen, so no bubble sits over the
 * page. A page is read once its older rows' read has answered (the second
 * read of every row; loadProjects' orphan check makes the first), save on the
 * gate, paged, retry, outage, down, quiet, waits, namesake and shrink books,
 * which hold, fail or page it. A read the page makes again after a failed one
 * is held where a check needs the page as it stood before it, and let through
 * after; every read is timed as the stub sees it. A job's own read — its Daily Tracking's
 * Reload — answers with every row of the job. A job the page saves is served
 * back as saved, each save counted, and the index with the stamp it was
 * saved with, as the server would; a row a colleague saves is served from
 * then on, and one removed is not.
 * Headless Chromium keeps every page visible, so for a poll the test sends
 * the visibilitychange a browser sends when the tab is shown again, which the
 * page polls on. The page's own today is read for the entries dated after it,
 * and the poll, visit and reload books are dated from it; nothing else here
 * depends on the machine's date (the gate, paged, retry, outage, waits,
 * namesake and shrink books' 90-day read answers with the rows keyed in on
 * 11/02/2026, whatever the day, and the quiet book's with none). Turf and
 * Paving are checked side by side, each in browser contexts of its own, and
 * each page's lines are printed together, Turf's first; within a page some
 * books are opened side by side too, their lines printed in the order the
 * books are named.
 */
let chromium;
try { ({ chromium } = require('playwright')); }
catch { console.log('playwright not installed — skipping browser checks'); process.exit(0); }
const path = require('path');
const { listServer } = require('./lib/list-stub');
const http = require('http');
const fs   = require('fs');
const ROOT = path.resolve(__dirname, '..');
const CHROME = process.env.PW_CHROMIUM || '/opt/pw-browsers/chromium-1194/chrome-linux/chrome';

const server = http.createServer((req, res) => {
  const f = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) {
    res.writeHead(404); return res.end('no');
  }
  res.writeHead(200, { 'Content-Type': f.endsWith('.js') ? 'text/javascript' : 'text/html' });
  res.end(fs.readFileSync(f));
});
const BASE = new Promise(r => server.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + server.address().port)));

// Turf and Paving are checked side by side (the main block below), each in
// browser contexts of its own; a page's lines are kept together (`say`) and
// printed once it is done, Turf's first.
const { AsyncLocalStorage } = require('async_hooks');
const lines = new AsyncLocalStorage();
const say = s => { const buf = lines.getStore(); if (buf) buf.push(s); else console.log(s); };
let passed = 0, failed = 0;
const ok = (l, c, d) => {
  if (c) { passed++; say('  ✓ ' + l); }
  else   { failed++; say('  ✗ ' + l + (d !== undefined && d !== '' ? '  — ' + d : '')); }
};

const TOKEN = 'x.y.z';
const PAGES = [
  { file: 'tracker.html', division: 'turf',   lists: 'fct_lists',
    index: 'fct_projects_index',        project: 'fct_project_' },
  { file: 'paving.html',  division: 'paving', lists: 'fct_paving_lists',
    index: 'fct_paving_projects_index', project: 'fct_paving_project_' },
];

// ── Reading dates as the page does ──────────────────────────────────────────
// An entry's date as the page sorts it: YYYY-MM-DD, an imported M/D/YYYY made
// so, or '' when it cannot be read. A day-first 14/05/2025 comes out
// 2025-14-05: a year, and a month that is no month.
const sortDate = s => {
  const t = String(s || '').trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(t);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(t);
  return m ? `${m[3].length === 2 ? '20' + m[3] : m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}` : '';
};
// The month an entry reads as: 'YYYY-MM', 'YYYY-' for a year with no month,
// null for no date.
const readsOf = s => {
  const d = sortDate(s);
  return !d ? null : /^(0[1-9]|1[0-2])$/.test(d.slice(5, 7)) ? d.slice(0, 7) : d.slice(0, 5);
};
const usDate = d => `${d.slice(5, 7)}/${d.slice(8, 10)}/${d.slice(0, 4)}`;

// ── The books ───────────────────────────────────────────────────────────────
// `year`: the year Set years has filed the job under (p['home-year']).
const job = (id, name, status, contract, bid, o = {}) => ({
  id, 'project-name': name, status, 'contract-value': String(contract),
  'start-date': o.start || '', 'end-date': o.end || '', ...(o.year ? { 'home-year': o.year } : {}),
  bidItems: [{ id: 'b1', cost_code: '100', sub_code: 'Turf', quantity: 1, unit_cost: bid, unit: 'LS', change_orders: [] }],
});
// An imported entry: its total stands, whatever hours ride on it (8 h at $30
// would cost $240).
const imported = total => ({ total_cost: String(total), labor_hours: '8', rate: '30' });
// An entry keyed in: labor hours × rate, equipment hours × its rate, material.
// A return is material below nothing.
const keyed = (hrs, rate, eqRate, eqHrs, material) => ({ total_cost: '', labor_hours: String(hrs), rate: String(rate),
  equip_unit_cost: String(eqRate), equip_hours: String(eqHrs), material_cost: String(material) });
// A book: its jobs, and their entries as [job, the date as stored, the month
// it reads as ('YYYY-MM'; 'YYYY-' for a year with no month; null for no
// date), how it is costed, what it costs]. The stubs serve it.
function book(name, projects, entries) {
  for (const [pid, date, reads, f, cost] of entries) {
    const t = Number(f.total_cost) || 0;
    const built = Number(f.rate) * Number(f.labor_hours) + (Number(f.equip_unit_cost) || 0) * (Number(f.equip_hours) || 0)
                + (Number(f.material_cost) || 0);
    if ((t > 0 ? t : built) !== cost) throw new Error(`the ${name} book: ${pid} ${date} costs ${t > 0 ? t : built}, not ${cost}`);
    if (readsOf(date) !== reads) throw new Error(`the ${name} book: ${pid} ${date} reads as ${readsOf(date)}, not ${reads}`);
    if (!projects.some(p => p.id === pid)) throw new Error(`the ${name} book: no job ${pid}`);
  }
  const rows = entries.map(([pid, date, , fields], i) => ({ id: 'r' + i, _projectId: pid, date,
    cost_code: '100', sub_code: 'Turf', quantity: '1', ...fields }));
  return { name, projects, entries, rows };
}

// The main book. The name is markup on purpose: it must come out as text.
const TRICKY = 'Hempfield <b>Softball</b> & Sons';
const MAIN = book('main', [
  job('c1',    'Peters Twp Field',  'Complete',               1100000,  850000, { start: '2025-03-03', end: '2025-08-29' }),
  job('c2',    TRICKY,              'Complete',                640000,  500000, { start: '2025-10-06', end: '2026-03-20' }),
  job('c3',    'Seneca Valley',     'Substantially Complete',  700000,  520000, { start: '2026-04-06', end: '2026-06-12' }),
  job('c4',    'Day-First Import',  'Complete',                280000,  230000, { end: '2025-07-31' }),
  // In progress since September 2025, with entries in both years.
  job('ip1',   'Franklin Regional', 'In Progress',            2150000, 1500000, { start: '2025-09-15', end: '2026-12-15' }),
  job('ip2',   'Latrobe Multi',     'In Progress',             900000,  700000, { start: '2026-03-02', end: '2027-05-28' }),
  job('aw1',   'Moon Township',     'Awarded',                1200000,  900000, { start: '2027-04-01', end: '2027-08-15' }),
  job('aw2',   'Plum Borough',      'Awarded',                 450000,  350000, { start: '2026-12-01' }),   // no entries
  job('bid1',  'Norwin Bid',        'Bidding',                 500000,  400000),
  job('hold1', 'Greensburg Track',  'On Hold',                 800000,  600000, { start: '2026-03-02' }),   // no entries
], [
  ['c1',   '2025-03-10', '2025-03', imported(42000),                 42000],
  ['c1',   '2025-06-03', '2025-06', keyed(40, 35, 95, 12, 6460),      9000],   // 1,400 + 1,140 + 6,460
  ['c1',   '2025-08-20', '2025-08', imported(31500),                 31500],
  ['c2',   '2025-11-12', '2025-11', imported(58000),                 58000],
  ['c2',   '2026-02-10', '2026-02', keyed(64, 38, 180, 16, 12688),   18000],   // 2,432 + 2,880 + 12,688
  ['c2',   '2026-03-18', '2026-03', imported(26750),                 26750],
  ['c3',   '2026-05-04', '2026-05', imported(73200),                 73200],
  ['c3',   '2026-06-09', '2026-06', keyed(24, 40, 120, 18, 3880),     7000],   // 960 + 2,160 + 3,880
  ['c4',   '14/05/2025', '2025-',   imported(21600),                 21600],   // 14 May, day first: "month 14"
  ['c4',   '2025-07-28', '2025-07', imported(15400),                 15400],
  ['ip1',  '2025-09-22', '2025-09', keyed(80, 36, 150, 24, 18520),   25000],   // 2,880 + 3,600 + 18,520
  ['ip1',  '2025-12-05', '2025-12', imported(64000),                 64000],
  ['ip1',  '2026-01-20', '2026-01', imported(47300),                 47300],
  ['ip1',  '2026-05-07', '2026-05', keyed(120, 42, 210, 30, 22660),  34000],   // 5,040 + 6,300 + 22,660
  ['ip1',  '2026-10-02', '2026-10', imported(52900),                 52900],
  ['ip2',  '3/9/2026',   '2026-03', imported(38400),                 38400],   // imported month first: 9 March
  ['ip2',  '2026-04-15', '2026-04', keyed(56, 34, 0, 0, 9096),       11000],   // 1,904 + 9,096
  ['ip2',  'TBD',        null,      imported(6300),                   6300],   // no date that can be read
  ['aw1',  '2026-10-20', '2026-10', keyed(0, 0, 0, 0, 14800),        14800],   // turf bought ahead of a 2027 start
  ['bid1', '2026-03-05', '2026-03', keyed(16, 45, 140, 6, 0),         1560],   // a survey for the bid: 720 + 840
]);

// The late book: history keyed in late, beside jobs whose entries keep their
// dates. Every entry here is a whole dollar amount. Only Old Mill Courts, once
// Set years files it under 2022, moves: Archive Oval's Projected Completion
// moves nothing, and a note names the job.
const KEYED_IN = '2026-11-02';
const LATE = book('late', [
  job('l1', 'Archive Oval',    'Complete',    760000, 590000, { start: '2023-03-06', end: '2023-05-19' }),
  job('l2', 'Old Mill Courts', 'Complete',    410000, 330000),   // no dates: filed under 2022 with Set years
  job('l3', 'Ridge Fields',    'Complete',    520000, 400000, { start: '2022-04-04', end: '2022-09-30' }),
  job('l4', 'Valley Turf',     'In Progress', 980000, 760000, { start: '2024-04-01', end: '2027-06-30' }),
], [
  // Finished 05/19/2023 by its Projected Completion; every entry keyed in on 11/02/2026.
  ['l1', '2026-11-02', '2026-11', imported(18400),             18400],
  ['l1', '2026-11-02', '2026-11', keyed(40, 35, 95, 10, 7300),  9650],   // 1,400 + 950 + 7,300
  ['l1', '2026-11-02', '2026-11', imported(4200),               4200],
  // No dates of its own: dated by its entries until it is filed by hand.
  ['l2', '2026-11-02', '2026-11', imported(12300),             12300],
  ['l2', '2026-11-02', '2026-11', keyed(24, 40, 0, 0, 4740),    5700],   // 960 + 4,740
  // Finished 09/30/2022: one entry after, one before.
  ['l3', '2026-11-02', '2026-11', imported(2400),               2400],
  ['l3', '2022-05-16', '2022-05', imported(7800),               7800],
  // In progress since 04/01/2024: every entry after its start.
  ['l4', '2026-11-02', '2026-11', imported(6500),               6500],
  ['l4', '2025-07-14', '2025-07', keyed(56, 34, 0, 0, 9096),   11000],   // 1,904 + 9,096
]);
// What Set years files, through its dialog.
const HAND_SET = { l2: '2022' };
// The gate book: the late book with Old Mill Courts filed under 2022 already.
// The 90-day read answers with the entries keyed in on 11/02/2026 (`recent`),
// the older rows' read with the rest.
const GATE = book('gate', LATE.projects.map(p => (p.id === 'l2' ? { ...p, 'home-year': '2022' } : p)), LATE.entries);
const GATE_RECENT = { ...GATE, entries: GATE.entries.filter(e => e[1] === KEYED_IN) };
const gateRecent = r => r.date === KEYED_IN;

// The slipped book: a job pushed to the next season whose Projected Completion
// was never moved, and one worked the season it was due, months after its
// Projected Completion. Their money was spent when their entries say.
const SLIPPED = book('slipped', [
  job('s1', 'Seneca Ridge Fields', 'Complete',    300000, 240000, { start: '2025-08-04', end: '2025-10-31' }),
  job('s2', 'Burrell Rec Fields',  'Complete',    180000, 140000, { start: '2025-04-07', end: '2025-06-30' }),
  job('s3', 'Mars Area Multi',     'In Progress', 500000, 400000, { start: '2026-03-02', end: '2027-06-30' }),
], [
  // Due 10/31/2025, worked on work days from April to June 2026.
  ['s1', '2026-04-13', '2026-04', imported(8200),               8200],
  ['s1', '2026-04-29', '2026-04', imported(12600),             12600],
  ['s1', '2026-05-06', '2026-05', keyed(40, 35, 95, 12, 12860), 15400],   // 1,400 + 1,140 + 12,860
  ['s1', '2026-05-21', '2026-05', imported(9800),               9800],
  ['s1', '2026-06-03', '2026-06', imported(11300),             11300],
  ['s1', '2026-06-19', '2026-06', imported(6700),               6700],
  // Due 06/30/2025, worked in September and October 2025.
  ['s2', '2025-09-16', '2025-09', imported(5600),               5600],
  ['s2', '2025-10-08', '2025-10', imported(7400),               7400],
  ['s3', '2026-05-12', '2026-05', imported(4500),               4500],
]);

// The filed book: two jobs filed under different years with Set years, with no
// dates of their own, their history keyed in from 2025 on, and a job in
// progress whose entries stay on their dates.
const FILED = book('filed', [
  job('f1', 'Brush Creek Park',    'Complete',    200000, 160000, { year: '2022' }),
  job('f2', 'Kiski Valley Fields', 'Complete',    150000, 120000, { year: '2021' }),
  job('f3', 'Penn Trafford Rec',   'In Progress', 400000, 320000, { start: '2026-08-03', end: '2027-05-28' }),
], [
  ['f1', '2025-06-10', '2025-06', imported(5000),             5000],
  ['f1', '2025-06-24', '2025-06', imported(6000),             6000],
  ['f1', '2026-09-08', '2026-09', imported(7000),             7000],
  ['f1', 'TBD',        null,      imported(1500),             1500],   // no date that can be read
  ['f2', '2026-10-13', '2026-10', imported(4000),             4000],
  ['f3', '2026-10-20', '2026-10', keyed(20, 40, 85, 10, 850), 2500],   // 800 + 850 + 850
]);

// The returns book: returns on the stage cards.
const RETURNS = book('returns', [
  job('r1', 'Return Yard',  'In Progress', 300000, 240000, { start: '2025-01-06', end: '2026-12-18' }),
  job('r2', 'Credit Field', 'Complete',     90000,  70000, { start: '2025-03-03', end: '2025-04-30' }),
], [
  ['r1', '2025-06-17', '2025-06', keyed(0, 0, 0, 0, -2000),  -2000],   // a return
  ['r1', '2025-08-12', '2025-08', keyed(0, 0, 0, 0, -2000),  -2000],   // a return
  ['r2', '2025-04-08', '2025-04', keyed(4, 30, 0, 0, 0),       120],
  ['r2', '2025-04-22', '2025-04', keyed(0, 0, 0, 0, -120.3), -120.3],   // a return: the job nets -$0.30
]);

// The odd book. Each job's entries are listed newest first, which is the
// order they reach the job whichever load brings them (the last 90 days
// first, the history after): the odd cents need it.
const ODD = book('odd', [
  job('o1', 'Odd Cents Field', 'Complete',     90000,  70000, { start: '2025-09-02', end: '2026-02-27' }),
  job('o2', 'Return Yard',     'In Progress', 300000, 240000, { start: '2025-01-06', end: '2026-12-18' }),
  job('o3', 'Work Yard',       'In Progress', 250000, 200000, { start: '2025-01-06', end: '2027-05-28' }),
  job('o4', 'Early Buy',       'Awarded',     180000, 140000, { start: '2027-03-01' }),
], [
  // One by one, $1,000.29 + $28.11 + $0.10 makes $1,028.4999…, which rounds
  // to $1,028; 2026's $1,000.29 and 2025's $28.21 added make $1,028.50.
  ['o1', '2026-02-09', '2026-02', imported(1000.29),          1000.29],
  ['o1', '2025-10-14', '2025-10', imported(28.11),              28.11],
  ['o1', '2025-09-03', '2025-09', imported(0.1),                  0.1],
  ['o2', '2025-08-12', '2025-08', keyed(0, 0, 0, 0, -2000),     -2000],   // a return
  ['o2', '2025-06-17', '2025-06', keyed(0, 0, 0, 0, -2000),     -2000],   // a return
  ['o2', '2025-04-22', '2025-04', keyed(0, 0, 0, 0, -120.3),   -120.3],   // a return: April nets to -$0.30
  ['o2', '2025-04-08', '2025-04', keyed(4, 30, 0, 0, 0),          120],
  ['o3', '2062-04-15', '2062-04', imported(4250),                4250],   // dated years ahead
  ['o3', '2025-06-10', '2025-06', keyed(25, 40, 0, 0, 0),        1000],   // work
  ['o4', '2025-08-19', '2025-08', keyed(0, 0, 0, 0, 3000),       3000],   // bought ahead of a 2027 start
]);

// The naming book: a season of short jobs. Five rain-outs, each finished a
// few days before its only entries, in the same month; a slip across a month
// end; and history keyed in late, costing less than any of them.
const NAMING = book('naming', [
  job('n1', 'North Hills Sod Repair', 'Complete',    27000, 20000, { start: '2026-04-20', end: '2026-04-23' }),
  job('n2', 'Irwin Infield Mix',      'Complete',    21000, 16000, { start: '2026-05-04', end: '2026-05-07' }),
  job('n3', 'Delmont Goal Mouths',    'Complete',    23000, 18000, { start: '2026-06-01', end: '2026-06-04' }),
  job('n4', 'Export Topdress',        'Complete',     9000,  7000, { start: '2026-08-10', end: '2026-08-13' }),
  job('n5', 'Jeannette Sod Patch',    'Complete',    26000, 20000, { start: '2026-09-14', end: '2026-09-17' }),
  job('mx', 'Month End Slip',         'Complete',    20000, 15000, { start: '2026-04-27', end: '2026-04-30' }),
  job('ko', 'Kingston Oval',          'Complete',    60000, 45000, { start: '2023-03-06', end: '2023-05-19' }),
  job('hp', 'Hillcrest HS',           'In Progress', 300000, 250000, { start: '2026-04-06', end: '2027-05-01' }),
], [
  // Rained out: worked a few days after the Projected Completion, in its month.
  ['n1', '2026-04-27', '2026-04', imported(9100),   9100],
  ['n1', '2026-04-28', '2026-04', imported(9100),   9100],
  ['n2', '2026-05-11', '2026-05', imported(13900), 13900],
  ['n3', '2026-06-08', '2026-06', imported(7700),   7700],
  ['n3', '2026-06-09', '2026-06', imported(7700),   7700],
  ['n4', '2026-08-17', '2026-08', imported(6100),   6100],
  ['n5', '2026-09-21', '2026-09', imported(8700),   8700],
  ['n5', '2026-09-22', '2026-09', imported(8700),   8700],
  // Finished 04/30/2026, worked the next Monday and Tuesday.
  ['mx', '2026-05-04', '2026-05', imported(5000),   5000],
  ['mx', '2026-05-05', '2026-05', imported(5000),   5000],
  // Finished 05/19/2023, keyed in on 11/02/2026: $5,000, less than any job above.
  ['ko', KEYED_IN,     '2026-11', imported(3100),   3100],
  ['ko', KEYED_IN,     '2026-11', imported(1900),   1900],
  ['hp', '2026-04-06', '2026-04', imported(25000), 25000],
  ['hp', '2026-08-03', '2026-08', imported(25000), 25000],
]);
const RAIN_OUTS = ['North Hills Sod Repair', 'Irwin Infield Mix', 'Delmont Goal Mouths', 'Export Topdress', 'Jeannette Sod Patch'];

// The wording book: the note's other forms. Two jobs with an entry in the
// month they finished and one after the quarter; two finished in 2024 with
// every entry keyed in in 2026; a punch list after a Projected Completion.
const WORDING = book('wording', [
  job('w1', 'Rain Delay Field',   'Complete', 30000, 24000, { start: '2026-06-01', end: '2026-06-26' }),
  job('w4', 'Sewickley Infield',  'Complete', 15000, 12000, { start: '2026-05-04', end: '2026-05-27' }),
  job('w2', 'Hempfield Baseball', 'Complete', 90000, 70000, { start: '2024-06-03', end: '2024-08-16' }),
  job('w3', 'Hempfield Softball', 'Complete', 60000, 45000, { start: '2024-07-08', end: '2024-09-20' }),
  job('pl', 'Norwin Turf Field',  'Substantially Complete', 400000, 320000, { start: '2025-04-14', end: '2025-06-13' }),
], [
  ['w1', '2026-06-29', '2026-06', imported(6000), 6000],   // finished 06/26: in June, after it
  ['w1', '2026-07-06', '2026-07', imported(2500), 2500],   // after June, and after Q2
  ['w4', '2026-05-29', '2026-05', imported(3000), 3000],   // finished 05/27: in May, after it
  ['w4', '2026-07-14', '2026-07', imported(1500), 1500],   // after Q2
  ['w2', '2026-10-05', '2026-10', imported(7000), 7000],   // finished in 2024, keyed in in 2026
  ['w2', '2026-10-06', '2026-10', imported(3000), 3000],
  ['w3', '2026-10-07', '2026-10', imported(6000), 6000],
  ['pl', '2025-08-05', '2025-08', imported(1200), 1200],   // the punch list, after 06/13/2025
  ['pl', '2025-08-06', '2025-08', imported(800),   800],
]);

// The poll book, dated from the page's own today: `day(n)` is the day n days
// before it, YYYY-MM-DD. Keyed In Field, filed under 2023, every entry within
// the last 90 days; Hilltop Courts, filed under 2022, one entry from 150 days
// back and one from 10; Hill Park, in progress.
const pollBook = day => book('poll', [
  job('k1', 'Keyed In Field', 'Complete',    90000,  70000, { year: '2023' }),
  job('k2', 'Hilltop Courts', 'Complete',    40000,  30000, { year: '2022' }),
  job('h3', 'Hill Park',      'In Progress', 120000, 90000, { start: day(60) }),
], [
  ['k1', day(20),  day(20).slice(0, 7),  imported(25000), 25000],
  ['k1', day(19),  day(19).slice(0, 7),  imported(15000), 15000],
  ['k2', day(150), day(150).slice(0, 7), imported(12000), 12000],   // older than 90 days
  ['k2', day(10),  day(10).slice(0, 7),  imported(3000),   3000],
  ['h3', day(5),   day(5).slice(0, 7),   imported(5000),   5000],
]);

// The retry book: a job finished in 2025 whose entries are older than 90
// days, so the backfill's; one filed under 2023 with Set years, its history
// keyed in on 11/02/2026; a job in progress. The 90-day read answers with the
// rows keyed in on 11/02/2026 (`gateRecent`).
const RETRY = book('retry', [
  job('ra', 'Rostraver Athletic', 'Complete',     90000,  70000, { start: '2025-04-07', end: '2025-06-20' }),
  job('ko', 'Kensington Oval',    'Complete',     60000,  45000, { start: '2023-03-06', end: '2023-05-19', year: '2023' }),
  job('cs', 'California Sod',     'In Progress', 120000,  90000, { start: '2026-09-14', end: '2027-04-30' }),
], [
  ['ra', '2025-04-08', '2025-04', imported(30000), 30000],
  ['ra', '2025-06-18', '2025-06', imported(22000), 22000],
  ['ko', KEYED_IN,     '2026-11', imported(14000), 14000],
  ['ko', KEYED_IN,     '2026-11', imported(11000), 11000],
  ['ko', KEYED_IN,     '2026-11', imported(7500),   7500],
  ['cs', KEYED_IN,     '2026-11', imported(18000), 18000],
]);
const RETRY_RECENT = { ...RETRY, entries: RETRY.entries.filter(e => e[1] === KEYED_IN) };

// The season book: warranty visits in the summer of 2026 on four jobs
// finished from 2022 to 2025, and two 2026 jobs that slipped, their
// Projected Completions never moved, beside a job in progress.
const SEASON = book('season', [
  job('y1', 'Yough Soccer Field',     'Complete',     95000,  74000, { start: '2022-06-06', end: '2022-07-29' }),
  job('y2', 'Derry Area Baseball',    'Complete',    120000,  92000, { start: '2023-04-03', end: '2023-06-30' }),
  job('y3', 'Greensburg Salem Track', 'Complete',    310000, 240000, { start: '2024-07-08', end: '2024-09-27' }),
  job('y4', 'Norwin Softball',        'Complete',    140000, 108000, { start: '2025-03-17', end: '2025-05-23' }),
  job('le', 'Latrobe Elementary',     'Complete',     85000,  64000, { start: '2026-04-13', end: '2026-06-12' }),
  job('ut', 'Unity Township Park',    'Complete',     70000,  52000, { start: '2026-05-04', end: '2026-07-02' }),
  job('mp', 'Mount Pleasant Rec',     'In Progress', 260000, 200000, { start: '2026-06-01', end: '2027-05-28' }),
], [
  // Warranty visits: every entry on each job after the year it finished.
  ['y1', '2026-07-21', '2026-07', imported(2800),   2800],
  ['y2', '2026-08-11', '2026-08', imported(3900),   3900],
  ['y3', '2026-08-25', '2026-08', imported(4600),   4600],
  ['y4', '2026-09-08', '2026-09', imported(5800),   5800],
  // Due 06/12/2026, worked in August and September: $60,000.
  ['le', '2026-08-17', '2026-08', imported(24000), 24000],
  ['le', '2026-08-31', '2026-08', imported(18000), 18000],
  ['le', '2026-09-14', '2026-09', imported(18000), 18000],
  // Due 07/02/2026, worked in September: $48,000.
  ['ut', '2026-09-09', '2026-09', imported(26000), 26000],
  ['ut', '2026-09-23', '2026-09', imported(22000), 22000],
  ['mp', '2026-07-07', '2026-07', imported(15000), 15000],
  ['mp', '2026-08-12', '2026-08', imported(21000), 21000],
]);

// The hidden book: three jobs finished 11/15/2025, every entry after it, in
// December and February — Set years cannot file them — and one finished
// 09/30/2023 whose one entry, $100, was keyed in on 03/01/2026: it can.
const HIDDEN = book('hidden', [
  job('h1', 'Ligonier Valley Fields', 'Complete', 60000, 45000, { start: '2025-08-04', end: '2025-11-15' }),
  job('h2', 'Scottdale Courts',       'Complete', 60000, 45000, { start: '2025-08-11', end: '2025-11-15' }),
  job('h3', 'Southmoreland Sod',      'Complete', 60000, 45000, { start: '2025-08-18', end: '2025-11-15' }),
  job('h4', 'Jeannette Infield',      'Complete', 12000,  9000, { start: '2023-08-07', end: '2023-09-30' }),
], [
  ['h1', '2025-12-03', '2025-12', imported(2500), 2500],
  ['h1', '2026-02-10', '2026-02', imported(2500), 2500],
  ['h2', '2025-12-04', '2025-12', imported(2500), 2500],
  ['h2', '2026-02-11', '2026-02', imported(2500), 2500],
  ['h3', '2025-12-05', '2025-12', imported(2500), 2500],
  ['h3', '2026-02-12', '2026-02', imported(2500), 2500],
  ['h4', '2026-03-01', '2026-03', imported(100),   100],
]);

// The untitled book: two jobs with no name — both "Untitled Project" on the
// page — finished 06/30/2024 and 09/30/2023, their history keyed in in 2026,
// and a job in progress.
const UNTITLED = book('untitled', [
  job('u1', '',               'Complete',     80000,  60000, { start: '2024-04-01', end: '2024-06-30' }),
  job('u2', '',               'Complete',     30000,  22000, { start: '2023-07-10', end: '2023-09-30' }),
  job('u3', 'Hempfield Park', 'In Progress', 150000, 110000, { start: '2026-08-03', end: '2027-05-28' }),
], [
  ['u1', '2026-10-05', '2026-10', imported(4000), 4000],
  ['u1', '2026-10-06', '2026-10', imported(3000), 3000],
  ['u2', '2026-10-07', '2026-10', imported(2000), 2000],
  ['u3', '2026-10-08', '2026-10', imported(9000), 9000],
]);

// The four book: four completed jobs filed under 2021 to 2024 with Set
// years, their entries dated in 2026 — one name with markup in it, which must
// come out as text — and a job in progress.
const FOUR = book('four', [
  job('a1', 'Avonworth <b>Field</b>', 'Complete',     50000,  38000, { year: '2021' }),
  job('a2', 'Bethel Park Turf',       'Complete',     60000,  45000, { year: '2022' }),
  job('a3', 'Chartiers Valley Oval',  'Complete',     70000,  52000, { year: '2023' }),
  job('a4', 'Deer Lakes Diamond',     'Complete',     80000,  60000, { year: '2024' }),
  job('a5', 'Fox Chapel Rec',         'In Progress', 200000, 150000, { start: '2026-08-03', end: '2027-05-28' }),
], [
  ['a1', '2026-09-10', '2026-09', imported(3000), 3000],
  ['a2', '2026-09-15', '2026-09', imported(4000), 4000],
  ['a3', '2026-09-22', '2026-09', imported(5000), 5000],
  ['a4', '2026-10-01', '2026-10', imported(6000), 6000],
  ['a5', '2026-09-28', '2026-09', imported(8000), 8000],
  ['a5', '2026-10-14', '2026-10', imported(7000), 7000],
]);
const AVONWORTH = 'Avonworth <b>Field</b>';

// The visit book, dated from the page's own today (`day(n)`, as the poll
// book): Montour Field, finished 08/25/2023 and filed under 2023 with Set
// years, its history keyed in 40 days ago; Quaker Valley, in progress. With
// `visit`, the warranty visit a colleague logs on Montour Field two days ago.
const visitBook = (day, visit) => book('visit', [
  job('mf', 'Montour Field', 'Complete',     70000,  52000, { start: '2023-06-12', end: '2023-08-25', year: '2023' }),
  job('qv', 'Quaker Valley', 'In Progress', 150000, 110000, { start: day(40), end: '2027-05-28' }),
], [
  ['mf', day(40), day(40).slice(0, 7), imported(26000), 26000],
  ['mf', day(40), day(40).slice(0, 7), imported(19000), 19000],
  ['qv', day(40), day(40).slice(0, 7), imported(30000), 30000],
  ['qv', day(2),  day(2).slice(0, 7),  imported(22000), 22000],
  ...(visit ? [['mf', day(2), day(2).slice(0, 7), imported(1850), 1850]] : []),
]);

// The names book: five completed jobs filed with Set years, two of them both
// called Hempfield North, their entries dated in Q3 2026 — four in September,
// one in August — and a job in progress.
const HN = 'Hempfield North';
const NAMES = book('names', [
  job('h1', HN,               'Complete',     50000,  38000, { year: '2022' }),
  job('h2', HN,               'Complete',     60000,  45000, { year: '2024' }),
  job('bp', 'Brentwood Park', 'Complete',     40000,  30000, { year: '2021' }),
  job('ma', 'Mars Area',      'Complete',     70000,  52000, { year: '2023' }),
  job('sv', 'Seneca Valley',  'Complete',     30000,  22000, { year: '2020' }),
  job('cs', 'California Sod', 'In Progress', 120000,  90000, { start: '2026-08-03', end: '2027-04-30' }),
], [
  ['h1', '2026-09-03', '2026-09', imported(9000),   9000],
  ['h2', '2026-09-04', '2026-09', imported(8000),   8000],
  ['bp', '2026-09-08', '2026-09', imported(7000),   7000],
  ['ma', '2026-09-10', '2026-09', imported(10000), 10000],
  ['sv', '2026-08-12', '2026-08', imported(3000),   3000],
  ['cs', '2026-09-15', '2026-09', imported(5000),   5000],
]);

// The remedy book: one job Set years can file beside jobs it cannot. Two of
// the names have markup in them, which must come out as text.
const SHO = 'Sewickley Heights <b>Oval</b>', MAF = 'Moon Area <b>Field</b>', RPI = 'Ross Park Infield';
const REMEDY = book('remedy', [
  job('sh', SHO,               'Complete',     70000,  52000, { start: '2024-07-08', end: '2024-09-30' }),
  job('mo', MAF,               'Complete',     40000,  30000, { start: '2026-04-06', end: '2026-05-15' }),
  job('rp', RPI,               'Complete',     30000,  22000, { start: '2026-07-06', end: '2026-08-14' }),
  job('nh', 'North Hills Rec', 'In Progress', 150000, 110000, { start: '2026-03-02', end: '2027-05-28' }),
], [
  // Finished in 2024, keyed in in May 2026: Set years can file it.
  ['sh', '2026-05-12', '2026-05', imported(6000),   6000],
  ['sh', '2026-05-13', '2026-05', imported(3000),   3000],
  // Finished 05/15/2026: June, a later month of Q2, and July, after it.
  ['mo', '2026-06-10', '2026-06', imported(5000),   5000],
  ['mo', '2026-07-08', '2026-07', imported(2500),   2500],
  // Finished 08/14/2026, worked in October.
  ['rp', '2026-10-05', '2026-10', imported(4000),   4000],
  ['nh', '2026-05-20', '2026-05', imported(20000), 20000],
]);

// The link book: a job finished 05/19/2023 whose entries are dated in 2026,
// which the note's Set years files under 2023, and a job in progress.
const LINK = book('link', [
  job('hn', HN,               'Complete',     80000, 60000, { start: '2023-04-03', end: '2023-05-19' }),
  job('cs', 'California Sod', 'In Progress', 120000, 90000, { start: '2026-09-14', end: '2027-04-30' }),
], [
  ['hn', '2026-06-10', '2026-06', imported(12000), 12000],
  ['hn', '2026-07-01', '2026-07', imported(8000),   8000],
  ['cs', '2026-10-03', '2026-10', imported(5000),   5000],
]);
const LINK_SET = { hn: '2023' };

// The outage book: the older rows' read keeps failing while the last 90
// days' answers with the rows keyed in on 11/02/2026 (`gateRecent`). A job
// finished in 2025, its entries older than 90 days; two filed with Set years,
// their history keyed in late; a job in progress, keyed in; and one in
// progress with an entry from 2025, its name with markup in it.
const BELLE = 'Belle Vernon <b>Field</b>';
const OUTAGE = book('outage', [
  job('ra', 'Rostraver Athletic',  'Complete',     90000,  70000, { start: '2025-04-07', end: '2025-06-20' }),
  job('ko', 'Kensington Oval',     'Complete',     60000,  45000, { start: '2023-03-06', end: '2023-05-19', year: '2023' }),
  job('kv', 'Kiski Valley Fields', 'Complete',     50000,  38000, { year: '2021' }),
  job('cs', 'California Sod',      'In Progress', 120000,  90000, { start: '2026-09-14', end: '2027-04-30' }),
  job('bv', BELLE,                 'In Progress', 200000, 150000, { start: '2025-08-04', end: '2027-05-28' }),
], [
  ['ra', '2025-04-08', '2025-04', imported(30000), 30000],
  ['ra', '2025-06-18', '2025-06', imported(22000), 22000],
  ['ko', KEYED_IN,     '2026-11', imported(14000), 14000],
  ['ko', KEYED_IN,     '2026-11', imported(11000), 11000],
  ['kv', KEYED_IN,     '2026-11', imported(4000),   4000],
  ['cs', KEYED_IN,     '2026-11', imported(18000), 18000],
  ['bv', '2025-09-10', '2025-09', imported(26000), 26000],
  ['bv', KEYED_IN,     '2026-11', imported(9000),   9000],
]);

// The down book: every read of the daily rows failing from the boot, the
// 90-day read too, until the service answers again.
const DOWN = book('down', [
  job('ra', 'Rostraver Athletic', 'Complete',     90000,  70000, { start: '2025-04-07', end: '2025-06-20' }),
  job('hn', HN,                   'Complete',     80000,  60000, { start: '2026-04-06', end: '2026-06-12' }),
  job('cs', 'California Sod',     'In Progress', 120000,  90000, { start: '2026-09-14', end: '2027-04-30' }),
], [
  ['ra', '2025-04-08', '2025-04', imported(30000), 30000],
  ['ra', '2025-06-18', '2025-06', imported(22000), 22000],
  ['hn', '2026-04-20', '2026-04', imported(15000), 15000],
  ['hn', '2026-06-01', '2026-06', imported(12000), 12000],
  ['cs', KEYED_IN,     '2026-11', imported(18000), 18000],
]);

// The reload book, dated from the page's own today (`day(n)`, as the poll
// book): a completed job and one in progress, every entry within the last
// 90 days; with `older`, a completed job whose one entry is 150 days old.
const reloadBook = (day, older) => book('reload', [
  job('hn', HN,               'Complete',     80000, 60000, { start: day(70), end: day(30) }),
  job('cs', 'California Sod', 'In Progress', 120000, 90000, { start: day(60), end: '2027-12-17' }),
  ...(older ? [job('ra', 'Rostraver Athletic', 'Complete', 90000, 70000, { start: day(170), end: day(140) })] : []),
], [
  ['hn', day(45), day(45).slice(0, 7), imported(15000), 15000],
  ['hn', day(35), day(35).slice(0, 7), imported(12000), 12000],
  ['cs', day(20), day(20).slice(0, 7), imported(18000), 18000],
  ['cs', day(5),  day(5).slice(0, 7),  imported(9000),   9000],
  ...(older ? [['ra', day(150), day(150).slice(0, 7), imported(22000), 22000]] : []),
]);

// The shrink book: a job finished in 2025 whose one entry is older than 90
// days, and one in progress with four entries keyed in on 11/02/2026, two of
// which are removed on the server before the older rows' read is tried again.
const SHRINK = book('shrink', [
  job('ra', 'Rostraver Athletic', 'Complete',     90000, 70000, { start: '2025-04-07', end: '2025-06-20' }),
  job('cs', 'California Sod',     'In Progress', 120000, 90000, { start: '2026-09-14', end: '2027-04-30' }),
], [
  ['ra', '2025-06-18', '2025-06', imported(22000), 22000],
  ['cs', KEYED_IN,     '2026-11', imported(5000),   5000],
  ['cs', KEYED_IN,     '2026-11', imported(6000),   6000],
  ['cs', KEYED_IN,     '2026-11', imported(7000),   7000],
  ['cs', KEYED_IN,     '2026-11', imported(4000),   4000],
]);

// The waits book: the older rows' read failing, the 90-day read answering
// with the rows keyed in on 11/02/2026 (`gateRecent`). Kensington Oval, filed
// under 2023 with Set years, every entry keyed in on 11/02/2026; Hempfield
// Park, filed under 2026, the year it finished, an entry from the work older
// than 90 days and a visit keyed in on 11/02/2026, in that year; two jobs in
// progress both called Baldwin Oval; California Sod, in progress.
const BO = 'Baldwin Oval';
const WAITS = book('waits', [
  job('ko', 'Kensington Oval', 'Complete',     60000, 45000, { start: '2023-03-06', end: '2023-05-19', year: '2023' }),
  job('hp', 'Hempfield Park',  'Complete',     40000, 30000, { start: '2026-06-01', end: '2026-09-25', year: '2026' }),
  job('o1', BO,                'In Progress',  90000, 70000, { start: '2026-08-03', end: '2027-05-28' }),
  job('o2', BO,                'In Progress',  75000, 56000, { start: '2026-09-08', end: '2027-06-25' }),
  job('cs', 'California Sod',  'In Progress', 120000, 90000, { start: '2026-09-14', end: '2027-04-30' }),
], [
  ['ko', KEYED_IN,     '2026-11', imported(14000), 14000],
  ['ko', KEYED_IN,     '2026-11', imported(11000), 11000],
  ['hp', '2026-06-15', '2026-06', imported(9000),   9000],   // from the work: the backfill's
  ['hp', KEYED_IN,     '2026-11', imported(3000),   3000],   // a punch-list visit, in hand
  ['o1', KEYED_IN,     '2026-11', imported(16000), 16000],
  ['o2', KEYED_IN,     '2026-11', imported(12000), 12000],
  ['cs', KEYED_IN,     '2026-11', imported(18000), 18000],
]);

// The twin book: two completed jobs both called Hempfield North — one
// finished in 2024, its entries keyed in in May 2026, which Set years can
// file; one finished 05/15/2026 and worked in June and July, which it cannot
// — and a job in progress.
const TWIN = book('twin', [
  job('t1', HN,                'Complete',     70000,  52000, { start: '2024-07-08', end: '2024-09-30' }),
  job('t2', HN,                'Complete',     40000,  30000, { start: '2026-04-06', end: '2026-05-15' }),
  job('nh', 'North Hills Rec', 'In Progress', 150000, 110000, { start: '2026-03-02', end: '2027-05-28' }),
], [
  ['t1', '2026-05-12', '2026-05', imported(6000),   6000],
  ['t1', '2026-05-13', '2026-05', imported(3000),   3000],
  ['t2', '2026-06-10', '2026-06', imported(5000),   5000],
  ['t2', '2026-07-08', '2026-07', imported(2500),   2500],
  ['nh', '2026-05-20', '2026-05', imported(20000), 20000],
]);

// The refile book: two completed jobs Set years can file, which finished in
// different years — Plum Creek Fields 10/31/2025, Oakmont Turf 09/27/2024 —
// every entry keyed in in 2026; Verona Park, completed and filed under 2025
// with Set years already, its entry dated in that year, so on its date; and a
// job in progress.
const PCF = 'Plum Creek Fields', OT = 'Oakmont Turf', VP = 'Verona Park';
const REFILE = book('refile', [
  job('pc', PCF,             'Complete',     70000,  52000, { start: '2025-07-07', end: '2025-10-31' }),
  job('ot', OT,              'Complete',     40000,  30000, { start: '2024-06-03', end: '2024-09-27' }),
  job('vp', VP,              'Complete',     60000,  45000, { start: '2025-05-05', end: '2025-08-29', year: '2025' }),
  job('rr', 'Riverview Rec', 'In Progress', 150000, 110000, { start: '2026-04-06', end: '2027-05-28' }),
], [
  ['pc', '2026-03-09', '2026-03', imported(6000),   6000],
  ['pc', '2026-03-10', '2026-03', imported(4000),   4000],
  ['ot', '2026-03-11', '2026-03', imported(3000),   3000],
  ['vp', '2025-06-16', '2025-06', imported(8000),   8000],
  ['rr', '2026-05-14', '2026-05', imported(12000), 12000],
]);
// What the panel files: both jobs under 2025.
const REFILE_SET = { pc: '2025', ot: '2025' };

// The quiet book: a quiet season. Every entry is from the work months back,
// more than 90 days old, so the read of the last 90 days finds none.
const QUIET = book('quiet', [
  job('ra', 'Rostraver Athletic', 'Complete',     90000, 70000, { start: '2025-04-07', end: '2025-06-20' }),
  job('hn', HN,                   'Complete',     80000, 60000, { start: '2026-04-06', end: '2026-06-12' }),
  job('cs', 'California Sod',     'In Progress', 120000, 90000, { start: '2026-05-04', end: '2027-04-30' }),
], [
  ['ra', '2025-04-08', '2025-04', imported(30000), 30000],
  ['ra', '2025-06-18', '2025-06', imported(22000), 22000],
  ['hn', '2026-04-20', '2026-04', imported(15000), 15000],
  ['hn', '2026-06-01', '2026-06', imported(12000), 12000],
  ['cs', '2026-08-14', '2026-08', imported(18000), 18000],
]);

// The namesake book: the older rows' read failing, the 90-day read answering
// with the rows keyed in on 11/02/2026 (`gateRecent`). Two jobs called
// Kensington Oval — one completed and filed under 2023 with Set years, every
// entry keyed in on 11/02/2026; the other in progress, with an entry from the
// work older than 90 days — and California Sod, in progress.
const KN = 'Kensington Oval';
const NAMESAKE = book('namesake', [
  job('k1', KN,               'Complete',     60000, 45000, { start: '2023-03-06', end: '2023-05-19', year: '2023' }),
  job('k2', KN,               'In Progress',  90000, 70000, { start: '2026-08-03', end: '2027-05-28' }),
  job('cs', 'California Sod', 'In Progress', 120000, 90000, { start: '2026-09-14', end: '2027-04-30' }),
], [
  ['k1', KEYED_IN,     '2026-11', imported(14000), 14000],
  ['k1', KEYED_IN,     '2026-11', imported(11000), 11000],
  ['k2', '2026-08-20', '2026-08', imported(16000), 16000],   // from the work: the backfill's
  ['k2', KEYED_IN,     '2026-11', imported(9000),   9000],
  ['cs', KEYED_IN,     '2026-11', imported(18000), 18000],
]);

// ── What Cost Booked should show ────────────────────────────────────────────
const STAGE_OF  = { Complete: 'done', 'Substantially Complete': 'done', 'In Progress': 'ip', Awarded: 'aw' };
const STAGE_NOW = { done: 'Completed', ip: 'In Progress', aw: 'Awarded', other: 'Other' };
const MM = Array.from({ length: 12 }, (_, i) => String(i + 1).padStart(2, '0'));
const MONTHS = { '': MM, Q1: MM.slice(0, 3), Q2: MM.slice(3, 6), Q3: MM.slice(6, 9), Q4: MM.slice(9) };
MM.forEach(m => { MONTHS[m] = [m]; });
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September',
                     'October', 'November', 'December'];
// The period's name, as the card writes it.
const periodName = p => (!p.year ? 'all years' : !p.part ? p.year
  : /^Q/.test(p.part) ? `${p.part} ${p.year}` : `${MONTH_NAMES[Number(p.part) - 1]} ${p.year}`);
// The row an entry's own date puts it in under the period, or null: its year
// ('' for no date) every year; with a year chosen, 'YYYY-MM', or 'YYYY-?' for
// an entry of the year with no month (a whole year only).
function ownRow(reads, period) {
  if (!period.year) return reads ? reads.slice(0, 4) : '';
  if (!reads || reads.slice(0, 4) !== period.year) return null;
  const m = reads.slice(5);
  if (!m) return period.part ? null : period.year + '-?';
  return MONTHS[period.part].includes(m) ? period.year + '-' + m : null;
}
// The row a year with no month goes in: where a late job's entries count.
const lateRow = (year, period) => (!period.year ? year : year !== period.year || period.part ? null : year + '-?');
// The year Set years files a job under: on the job, or through the dialog
// (`hand`); '' for none.
const setYearOf = (p, hand) => {
  const y = String((hand && hand[p.id]) || p['home-year'] || '');
  return /^\d{4}$/.test(y) ? y : '';
};
// Whether a job has an entry with a date that can be read, and every such
// entry is dated after `end`, YYYY-MM-DD. One whose month cannot be read
// (14/05/2025 reads 2025-14-05) is after it only when its year is.
const allAfter = (mine, end) => {
  const dated = mine.map(e => sortDate(e[1])).filter(Boolean);
  return dated.length > 0
    && dated.every(d => (/^\d{4}-(0[1-9]|1[0-2])-/.test(d) ? d > end : d.slice(0, 4) > end.slice(0, 4)));
};
// The year a completed job's entries count in: the year Set years files it
// under, when every dated entry falls after that year; else '', and its
// entries keep their dates. Only a year set by hand moves money.
const lateYear = (stage, mine, set) => (stage === 'done' && set && allAfter(mine, set + '-12-31') ? set : '');
// A completed job counted in its year by its Projected Completion (no year set
// by hand) whose every dated entry falls after that day: the day, else ''. Its
// entries keep their dates, and Cost Booked names the job where they count in
// another row than the one it finished in.
function afterDate(p, stage, mine, set) {
  const pc = /^\d{4}-\d{2}-\d{2}/.test(p['end-date'] || '') ? p['end-date'].slice(0, 10) : '';
  return stage === 'done' && !set && pc && allAfter(mine, pc) ? pc : '';
}
const tally = () => ({ entries: 0, cost: 0 });
const add   = (t, v) => { t.entries++; t.cost += v; };
const sumUp = xs => xs.reduce((o, x) => ({ entries: o.entries + x.entries, cost: o.cost + x.cost }), tally());
// Cost Booked for the period, from a book: its rows and totals, each keeping
// a record per job, and what it leaves out — entries with no date that can be
// read (undated), the chosen year's with no month to read (unread) and those
// of jobs filed under it by hand (lateOut, with its jobs), out of a quarter or
// a month — entries of jobs filed by hand dated in the period that count in
// another year (away, with the jobs, the years they are filed under, the
// years the entries are dated in and the jobs' names, each in order; awayBy,
// the same by the row each entry's date puts it in), and those dated after
// `today` (ahead). Named besides, where the two cards part: the entries
// counted on completed jobs whose every entry is dated after their Projected
// Completion that count in another row than the one the job finished in — a
// later year under All years, a later month by month (afterIn, its jobs
// { id, name, date, cost, entries, later, fileable }, most cost first:
// `later` where some are dated in a later year than it finished; `fileable`
// where every entry on the job falls after that year) — and the dated entries
// of such jobs that finished in the period, left out of it (afterOut, its
// jobs alike, `rest` where a job has entries besides those, most cost first).
// A job with no name is "Untitled Project", as the page calls it. A job's
// record carries its Projected Completion (`after`) only where its entries
// are named so. `now` gives a job a status other than the book's, `hand` the
// year Set years files it under; `held`, every job's older rows not yet in
// hand, `waiting` (a Set of ids) those of some: then no entry of theirs moves
// and no such job is named. Each job's sums are added entry by entry in the
// book's order, as the page adds them.
function costBooked(bk, period, o = {}) {
  const now = o.now || {}, hand = o.hand || {}, today = o.today || '', waiting = o.waiting || new Set();
  const bucket = () => ({ jobs: 0, entries: 0, done: 0, ip: 0, aw: 0, other: 0, total: 0, list: [] });
  const away   = () => ({ entries: 0, cost: 0, jobs: 0, years: [], dated: [], names: [] });
  const named  = () => ({ entries: 0, cost: 0, jobs: [] });
  const v = { rows: {}, totals: bucket(), undated: tally(), unread: tally(), lateOut: { entries: 0, cost: 0, jobs: 0 },
              away: away(), awayBy: {}, afterIn: named(), afterOut: named(), ahead: tally() };
  for (const p of bk.projects) {
    const name   = p['project-name'] || 'Untitled Project';
    const status = now[p.id] || p.status || '';
    const stage  = STAGE_OF[status] || 'other';
    const mine   = bk.entries.filter(e => e[0] === p.id);
    const set    = setYearOf(p, hand);
    const wait   = Boolean(o.held) || waiting.has(p.id);
    const late   = wait ? '' : lateYear(stage, mine, set);
    const after  = wait || late ? '' : afterDate(p, stage, mine, set);
    // Whether Set years could move it: every entry after the year it finished.
    const fileable = Boolean(after) && allAfter(mine, after.slice(0, 4) + '-12-31');
    // The row it finished in, as Completed counts it, or null outside the
    // period: its entries are named where they count in another row.
    const finRow  = after ? ownRow(after.slice(0, 7), period) : null;
    const finHere = finRow !== null;
    const keys = {}, whole = tally(), here = tally(), gone = tally(), awayRows = new Set();
    let out = false;
    for (const [, date, reads, , cost] of mine) {
      const d   = sortDate(date);
      const own = ownRow(reads, period);
      const key = late ? lateRow(late, period) : own;
      if (late && d && own !== null && (period.year ? key === null : own !== key)) {
        for (const t of [v.away, v.awayBy[own] || (v.awayBy[own] = away())]) {
          add(t, cost);
          if (!t.years.includes(late)) t.years.push(late);
          if (!t.dated.includes(d.slice(0, 4))) t.dated.push(d.slice(0, 4));
        }
        awayRows.add(own);
      }
      if (key === null) {
        if (late) { if (late === period.year && own === null) { add(v.lateOut, cost); out = true; } }
        else if (!d) add(v.undated, cost);
        else if (d.slice(0, 4) === period.year && !reads.slice(5)) add(v.unread, cost);
        else if (finHere) add(gone, cost);
        continue;
      }
      const x = keys[key] || (keys[key] = { entries: 0, cost: 0, unread: tally(),
                                            named: Boolean(after) && key !== '' && key !== finRow });
      add(x, cost);
      if (!late && /\?$/.test(key)) add(x.unread, cost);
      add(whole, cost);
      if (after && d && key !== finRow) {
        add(here, cost);
        if (d.slice(0, 4) > after.slice(0, 4)) here.later = true;
      }
      if (today && !late && d > today && reads.slice(5)) add(v.ahead, cost);
    }
    if (awayRows.size) {
      v.away.jobs++; v.away.names.push(name);
      awayRows.forEach(k => { v.awayBy[k].jobs++; v.awayBy[k].names.push(name); });
    }
    if (out) v.lateOut.jobs++;
    if (here.entries) {
      v.afterIn.entries += here.entries; v.afterIn.cost += here.cost;
      v.afterIn.jobs.push({ id: p.id, name, date: after, cost: here.cost, entries: here.entries, later: Boolean(here.later), fileable });
    }
    if (gone.entries) {
      v.afterOut.entries += gone.entries; v.afterOut.cost += gone.cost;
      v.afterOut.jobs.push({ id: p.id, name, date: after, cost: gone.cost, entries: gone.entries, rest: mine.length > gone.entries, fileable });
    }
    const ks = Object.keys(keys);
    if (!ks.length) continue;
    const rec = x => ({ name, stage, status, entries: x.entries, cost: x.cost, late, after: x.named ? after : '', unread: x.unread });
    const unread = tally();
    for (const k of ks) {
      const x = keys[k], r = v.rows[k] || (v.rows[k] = bucket());
      r.jobs++; r.entries += x.entries; r[stage] += x.cost; r.total += x.cost; r.list.push(rec(x));
      unread.entries += x.unread.entries; unread.cost += x.unread.cost;
    }
    const t = v.totals;
    t.jobs++; t.entries += whole.entries; t[stage] += whole.cost; t.total += whole.cost;
    t.list.push(rec({ ...whole, unread, named: here.entries > 0 }));
  }
  // Most cost first; the note names them in two kinds (notesOf).
  v.afterIn.jobs.sort((a, b) => b.cost - a.cost || a.name.localeCompare(b.name));
  v.afterOut.jobs.sort((a, b) => b.cost - a.cost || a.name.localeCompare(b.name));
  [v.away, ...Object.values(v.awayBy)].forEach(t => { t.years.sort(); t.dated.sort(); t.names.sort((a, b) => a.localeCompare(b)); });
  return v;
}
// Newest first; the No date and "month not set" rows last.
const byRow = (a, b) => {
  const loose = k => k === '' || /\?$/.test(k);
  return loose(a) !== loose(b) ? (loose(a) ? 1 : -1) : a < b ? 1 : a > b ? -1 : 0;
};
const same  = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const canon = o => JSON.stringify(o ? Object.keys(o).sort().map(k => [k, o[k]]) : null);
const pair  = t => [t.entries, t.cost];
// What a period leaves out, and the jobs it names for entries dated after
// their Projected Completion, as the hand-worked tables write them: away
// [entries, cost, jobs, the years they are filed under, the years the entries
// are dated in, the jobs' names], lateOut [entries, cost, jobs], unread and
// undated [entries, cost], pcIn and pcOut [entries, cost, the jobs, most cost
// first].
const leftOf = v => Object.fromEntries([
  ['away',    v.away.entries    ? [v.away.entries, v.away.cost, v.away.jobs, v.away.years.join(' '), v.away.dated.join(' '), v.away.names.join(' + ')] : null],
  ['lateOut', v.lateOut.entries ? [v.lateOut.entries, v.lateOut.cost, v.lateOut.jobs] : null],
  ['unread',  v.unread.entries  ? pair(v.unread)  : null],
  ['undated', v.undated.entries ? pair(v.undated) : null],
  ['pcIn',    v.afterIn.entries  ? [v.afterIn.entries, v.afterIn.cost, v.afterIn.jobs.map(j => j.name).join(' + ')] : null],
  ['pcOut',   v.afterOut.entries ? [v.afterOut.entries, v.afterOut.cost, v.afterOut.jobs.map(j => j.name).join(' + ')] : null]]
  .filter(([, x]) => x));
// What a whole year's "month not set" row holds: the entries of jobs filed
// under it by hand [entries, cost, jobs], and entries whose month cannot be
// read [entries, cost].
const notSetOf = (v, period) => {
  const row = period.year && !period.part ? v.rows[period.year + '-?'] : null;
  if (!row) return null;
  const lateJobs = row.list.filter(j => j.late);
  const late = sumUp(lateJobs), unread = sumUp(row.list.map(j => j.unread));
  return Object.fromEntries([['late', late.entries ? [...pair(late), lateJobs.length] : null],
    ['unread', unread.entries ? pair(unread) : null]].filter(([, x]) => x));
};
// The model must say what the hand-worked figures say, or the book is wrong.
// Each hand-worked period: its rows top to bottom as [row, jobs, Completed,
// In Progress, Awarded, Other, Total], what it leaves out and names and, for
// a whole year, what its "month not set" row holds.
function handWorked(bk, period, o, h) {
  const v = costBooked(bk, period, o);
  const rows = Object.keys(v.rows).sort(byRow).map(k => [k, ...['jobs', 'done', 'ip', 'aw', 'other', 'total'].map(f => v.rows[k][f])]);
  if (!same(rows, h.rows) || canon(leftOf(v)) !== canon(h.left || {}) || canon(notSetOf(v, period)) !== canon(h.notSet || null)) {
    throw new Error(`the ${bk.name} book: ${periodName(period)} works out as ${JSON.stringify([rows, leftOf(v), notSetOf(v, period)])}`);
  }
}

// The main book's periods, each chosen on the pickers in turn.
const PERIODS = [
  { year: '',     part: '',   name: 'all years' },
  { year: '2026', part: '',   name: '2026' },
  { year: '2026', part: 'Q1', name: 'Q1 2026' },
  { year: '2026', part: '05', name: 'May 2026' },
  { year: '2025', part: '05', name: 'May 2025' },   // a new year keeps the month chosen
  { year: '2025', part: 'Q2', name: 'Q2 2025' },
  { year: '2025', part: '',   name: '2025' },
  { year: '2027', part: '',   name: '2027' },
];
const P = Object.fromEntries(PERIODS.map(p => [p.name, p]));
// Worked out by hand from the main book's entries.
const HAND = {
  'all years': { rows: [
    ['2026',    6, 124950, 183600, 14800, 1560, 324910],
    ['2025',    4, 177500,  89000,     0,    0, 266500],
    ['',        1,      0,   6300,     0,    0,   6300]] },
  '2026': { left: { undated: [1, 6300] }, rows: [
    ['2026-10', 2,      0,  52900, 14800,    0,  67700],
    ['2026-06', 1,   7000,      0,     0,    0,   7000],
    ['2026-05', 2,  73200,  34000,     0,    0, 107200],
    ['2026-04', 1,      0,  11000,     0,    0,  11000],
    ['2026-03', 3,  26750,  38400,     0, 1560,  66710],
    ['2026-02', 1,  18000,      0,     0,    0,  18000],
    ['2026-01', 1,      0,  47300,     0,    0,  47300]] },
  'Q1 2026': { left: { undated: [1, 6300] }, rows: [
    ['2026-03', 3,  26750,  38400,     0, 1560,  66710],
    ['2026-02', 1,  18000,      0,     0,    0,  18000],
    ['2026-01', 1,      0,  47300,     0,    0,  47300]] },
  'May 2026': { left: { undated: [1, 6300] }, rows: [
    ['2026-05', 2,  73200,  34000,     0,    0, 107200]] },
  // The day-first entry is counted in 2025 with no month: not in May.
  'May 2025': { left: { unread: [1, 21600], undated: [1, 6300] }, rows: [] },
  'Q2 2025':  { left: { unread: [1, 21600], undated: [1, 6300] }, rows: [
    ['2025-06', 1,   9000,      0,     0,    0,   9000]] },
  '2025': { left: { undated: [1, 6300] }, notSet: { unread: [1, 21600] }, rows: [
    ['2025-12', 1,      0,  64000,     0,    0,  64000],
    ['2025-11', 1,  58000,      0,     0,    0,  58000],
    ['2025-09', 1,      0,  25000,     0,    0,  25000],
    ['2025-08', 1,  31500,      0,     0,    0,  31500],
    ['2025-07', 1,  15400,      0,     0,    0,  15400],
    ['2025-06', 1,   9000,      0,     0,    0,   9000],
    ['2025-03', 1,  42000,      0,     0,    0,  42000],
    ['2025-?',  1,  21600,      0,     0,    0,  21600]] },
  '2027': { left: { undated: [1, 6300] }, rows: [] },
};
for (const p of PERIODS) {
  if (periodName(p) !== p.name) throw new Error(`the main book: ${p.name} is named ${periodName(p)}`);
  handWorked(MAIN, p, {}, HAND[p.name]);
}
// The late book's periods, worked out by hand: before Set years files Old
// Mill Courts, and after. Archive Oval's entries keep their dates throughout.
const LP = {
  all:  { year: '',     part: '' },
  y23:  { year: '2023', part: '' },
  q223: { year: '2023', part: 'Q2' },
  y22:  { year: '2022', part: '' },
  q222: { year: '2022', part: 'Q2' },
  nov:  { year: '2026', part: '11' },
  q426: { year: '2026', part: 'Q4' },
  y26:  { year: '2026', part: '' },
};
const AO = 'Archive Oval';
handWorked(LATE, LP.all, {}, { left: { pcIn: [3, 32250, AO] }, rows: [
  ['2026', 4, 52650,  6500, 0, 0, 59150],
  ['2025', 1,     0, 11000, 0, 0, 11000],
  ['2022', 1,  7800,     0, 0, 0,  7800]] });
// After: Old Mill Courts' 2 entries ($18,000), dated in 2026, count in 2022.
const OM_AWAY = [2, 18000, 1, '2022', '2026', 'Old Mill Courts'];
const NOV_ROWS = [['2026-11', 3, 34650, 6500, 0, 0, 41150]];
const LATE_HAND = [
  [LP.all,  { left: { away: OM_AWAY, pcIn: [3, 32250, AO] }, rows: [
    ['2026',    3, 34650,  6500, 0, 0, 41150],
    ['2025',    1,     0, 11000, 0, 0, 11000],
    ['2022',    2, 25800,     0, 0, 0, 25800]] }],
  [LP.y23,  { left: { pcOut: [3, 32250, AO] }, rows: [] }],
  [LP.q223, { left: { pcOut: [3, 32250, AO] }, rows: [] }],
  [LP.y22,  { notSet: { late: [2, 18000, 1] }, rows: [
    ['2022-05', 1,  7800,     0, 0, 0,  7800],
    ['2022-?',  1, 18000,     0, 0, 0, 18000]] }],
  [LP.q222, { left: { lateOut: [2, 18000, 1] }, rows: [
    ['2022-05', 1,  7800,     0, 0, 0,  7800]] }],
  [LP.nov,  { left: { away: OM_AWAY, pcIn: [3, 32250, AO] }, rows: NOV_ROWS }],
  [LP.q426, { left: { away: OM_AWAY, pcIn: [3, 32250, AO] }, rows: NOV_ROWS }],
  [LP.y26,  { left: { away: OM_AWAY, pcIn: [3, 32250, AO] }, rows: NOV_ROWS }],
];
for (const [p, h] of LATE_HAND) handWorked(LATE, p, { hand: HAND_SET }, h);
// The gate book: before its older rows are in, only the entries keyed in on
// 11/02/2026, on their dates, and nothing named; after, as the late book's.
handWorked(GATE_RECENT, LP.all, { held: true }, { rows: [['2026', 4, 52650, 6500, 0, 0, 59150]] });
handWorked(GATE, LP.all, {}, LATE_HAND[0][1]);

// The slipped book's periods, worked out by hand.
const SP = {
  all:  { year: '',     part: '' },
  y26:  { year: '2026', part: '' },
  may:  { year: '2026', part: '05' },
  y25:  { year: '2025', part: '' },
  q425: { year: '2025', part: 'Q4' },
  q225: { year: '2025', part: 'Q2' },
};
const SR = 'Seneca Ridge Fields', BR = 'Burrell Rec Fields';
// Under All years Burrell Rec Fields' entries, dated in 2025, are in the row
// Completed counts it in: it is not named there.
const SLIPPED_HAND = [
  [SP.all,  { left: { pcIn: [6, 64000, SR] }, rows: [
    ['2026',    2, 64000, 4500, 0, 0, 68500],
    ['2025',    1, 13000,    0, 0, 0, 13000]] }],
  [SP.y26,  { left: { pcIn: [6, 64000, SR] }, rows: [
    ['2026-06', 1, 18000,    0, 0, 0, 18000],
    ['2026-05', 2, 25200, 4500, 0, 0, 29700],
    ['2026-04', 1, 20800,    0, 0, 0, 20800]] }],
  [SP.may,  { left: { pcIn: [2, 25200, SR] }, rows: [
    ['2026-05', 2, 25200, 4500, 0, 0, 29700]] }],
  [SP.y25,  { left: { pcIn: [2, 13000, BR], pcOut: [6, 64000, SR] }, rows: [
    ['2025-10', 1,  7400,    0, 0, 0,  7400],
    ['2025-09', 1,  5600,    0, 0, 0,  5600]] }],
  [SP.q425, { left: { pcIn: [1, 7400, BR], pcOut: [6, 64000, SR] }, rows: [
    ['2025-10', 1,  7400,    0, 0, 0,  7400]] }],
  [SP.q225, { left: { pcOut: [2, 13000, BR] }, rows: [] }],
];
for (const [p, h] of SLIPPED_HAND) handWorked(SLIPPED, p, {}, h);

// The filed book's periods, worked out by hand. Brush Creek Park's entry with
// no date counts with its others: in 2022, with no month.
const FP = {
  all:  { year: '',     part: '' },
  y26:  { year: '2026', part: '' },
  oct:  { year: '2026', part: '10' },
  y25:  { year: '2025', part: '' },
  y22:  { year: '2022', part: '' },
  q222: { year: '2022', part: 'Q2' },
};
const FILED_HAND = [
  [FP.all,  { left: { away: [4, 22000, 2, '2021 2022', '2025 2026', 'Brush Creek Park + Kiski Valley Fields'] }, rows: [
    ['2026',    1,     0, 2500, 0, 0,  2500],
    ['2022',    1, 19500,    0, 0, 0, 19500],
    ['2021',    1,  4000,    0, 0, 0,  4000]] }],
  [FP.y26,  { left: { away: [2, 11000, 2, '2021 2022', '2026', 'Brush Creek Park + Kiski Valley Fields'] }, rows: [
    ['2026-10', 1,     0, 2500, 0, 0,  2500]] }],
  [FP.oct,  { left: { away: [1, 4000, 1, '2021', '2026', 'Kiski Valley Fields'] }, rows: [
    ['2026-10', 1,     0, 2500, 0, 0,  2500]] }],
  [FP.y25,  { left: { away: [2, 11000, 1, '2022', '2025', 'Brush Creek Park'] }, rows: [] }],
  [FP.y22,  { notSet: { late: [4, 19500, 1] }, rows: [
    ['2022-?',  1, 19500,    0, 0, 0, 19500]] }],
  [FP.q222, { left: { lateOut: [4, 19500, 1] }, rows: [] }],
];
for (const [p, h] of FILED_HAND) handWorked(FILED, p, {}, h);

// The naming book's periods, worked out by hand. A rain-out's entries are in
// the row Completed counts it in, every year and every month: never named.
const NP = {
  all:   { year: '',     part: '' },
  y26:   { year: '2026', part: '' },
  q226:  { year: '2026', part: 'Q2' },
  apr26: { year: '2026', part: '04' },
  may26: { year: '2026', part: '05' },
  jun26: { year: '2026', part: '06' },
  q326:  { year: '2026', part: 'Q3' },
  y23:   { year: '2023', part: '' },
  q223:  { year: '2023', part: 'Q2' },
};
const KO = 'Kingston Oval', MX = 'Month End Slip';
const N_MONTHS = {
  '2026-11': ['2026-11', 1,  5000,     0, 0, 0,  5000],
  '2026-09': ['2026-09', 1, 17400,     0, 0, 0, 17400],
  '2026-08': ['2026-08', 2,  6100, 25000, 0, 0, 31100],
  '2026-06': ['2026-06', 1, 15400,     0, 0, 0, 15400],
  '2026-05': ['2026-05', 2, 23900,     0, 0, 0, 23900],
  '2026-04': ['2026-04', 2, 18200, 25000, 0, 0, 43200],
};
const NAMING_HAND = [
  [NP.all,   { left: { pcIn: [2, 5000, KO] }, rows: [['2026', 8, 86000, 50000, 0, 0, 136000]] }],
  // Most cost first: Month End Slip, then Kingston Oval (the note names them
  // in two kinds, each in a sentence of its own).
  [NP.y26,   { left: { pcIn: [4, 15000, `${MX} + ${KO}`] }, rows: Object.values(N_MONTHS) }],
  [NP.q226,  { left: { pcIn: [2, 10000, MX] }, rows: ['2026-06', '2026-05', '2026-04'].map(k => N_MONTHS[k]) }],
  [NP.apr26, { left: { pcOut: [2, 10000, MX] }, rows: [N_MONTHS['2026-04']] }],
  [NP.may26, { left: { pcIn: [2, 10000, MX] }, rows: [N_MONTHS['2026-05']] }],
  [NP.jun26, { rows: [N_MONTHS['2026-06']] }],
  [NP.q326,  { rows: [N_MONTHS['2026-09'], N_MONTHS['2026-08']] }],
  [NP.y23,   { left: { pcOut: [2, 5000, KO] }, rows: [] }],
  [NP.q223,  { left: { pcOut: [2, 5000, KO] }, rows: [] }],
];
for (const [p, h] of NAMING_HAND) handWorked(NAMING, p, {}, h);
// Filed under 2023 with Set years, Kingston Oval's entries count in 2023, with
// no month: it is named for its Projected Completion no more, but as the job
// they are filed under.
const NAMING_SET = { ko: '2023' };
const KO_AWAY = [2, 5000, 1, '2023', '2026', KO];
const NAMING_FILED = [
  [NP.all,  { left: { away: KO_AWAY }, rows: [
    ['2026', 7, 81000, 50000, 0, 0, 131000],
    ['2023', 1,  5000,     0, 0, 0,   5000]] }],
  [NP.y26,  { left: { away: KO_AWAY, pcIn: [2, 10000, MX] }, rows: Object.values(N_MONTHS).slice(1) }],
  [NP.y23,  { notSet: { late: [2, 5000, 1] }, rows: [['2023-?', 1, 5000, 0, 0, 0, 5000]] }],
  [NP.q223, { left: { lateOut: [2, 5000, 1] }, rows: [] }],
];
for (const [p, h] of NAMING_FILED) handWorked(NAMING, p, { hand: NAMING_SET }, h);

// The wording book's periods, worked out by hand.
const WP = {
  all:   { year: '',     part: '' },
  y24:   { year: '2024', part: '' },
  q226:  { year: '2026', part: 'Q2' },
  jun26: { year: '2026', part: '06' },
  y26:   { year: '2026', part: '' },
  y25:   { year: '2025', part: '' },
  jun25: { year: '2025', part: '06' },
};
const RD = 'Rain Delay Field', SI = 'Sewickley Infield', HB = 'Hempfield Baseball', HS = 'Hempfield Softball', NT = 'Norwin Turf Field';
const W_MONTHS = {
  '2026-10': ['2026-10', 2, 16000, 0, 0, 0, 16000],
  '2026-07': ['2026-07', 2,  4000, 0, 0, 0,  4000],
  '2026-06': ['2026-06', 1,  6000, 0, 0, 0,  6000],
  '2026-05': ['2026-05', 1,  3000, 0, 0, 0,  3000],
};
const WORDING_HAND = [
  // Rain Delay Field's and Sewickley Infield's entries are in 2026, the year
  // they finished; Norwin Turf Field's in 2025, the year it finished.
  [WP.all,   { left: { pcIn: [3, 16000, `${HB} + ${HS}`] }, rows: [
    ['2026', 4, 29000, 0, 0, 0, 29000],
    ['2025', 1,  2000, 0, 0, 0,  2000]] }],
  [WP.y24,   { left: { pcOut: [3, 16000, `${HB} + ${HS}`] }, rows: [] }],
  // Each finished in Q2 with an entry in the month it finished, which says no
  // more than Completed does, and one after the quarter.
  [WP.q226,  { left: { pcOut: [2, 4000, `${RD} + ${SI}`] }, rows: [W_MONTHS['2026-06'], W_MONTHS['2026-05']] }],
  [WP.jun26, { left: { pcOut: [1, 2500, RD] }, rows: [W_MONTHS['2026-06']] }],
  [WP.y26,   { left: { pcIn: [5, 20000, `${HB} + ${HS} + ${RD} + ${SI}`] }, rows: Object.values(W_MONTHS) }],
  [WP.y25,   { left: { pcIn: [2, 2000, NT] }, rows: [['2025-08', 1, 2000, 0, 0, 0, 2000]] }],
  [WP.jun25, { left: { pcOut: [2, 2000, NT] }, rows: [] }],
];
for (const [p, h] of WORDING_HAND) handWorked(WORDING, p, {}, h);

// The retry book: before its older rows are in, the rows keyed in on
// 11/02/2026 alone, on their dates; after, Kensington Oval's in 2023.
const RP = { all: { year: '', part: '' } };
handWorked(RETRY_RECENT, RP.all, { held: true }, { rows: [['2026', 2, 32500, 18000, 0, 0, 50500]] });
handWorked(RETRY, RP.all, {}, { left: { away: [3, 32500, 1, '2023', '2026', 'Kensington Oval'] }, rows: [
  ['2026', 1,     0, 18000, 0, 0, 18000],
  ['2025', 1, 52000,     0, 0, 0, 52000],
  ['2023', 1, 32500,     0, 0, 0, 32500]] });

// The season book: most cost first, the slipped jobs ahead of the warranty
// visits; under All years the slipped jobs' entries are in 2026, the row
// Completed counts them in.
const SN = { all: { year: '', part: '' }, y26: { year: '2026', part: '' }, q326: { year: '2026', part: 'Q3' } };
const SEASON_IN = 'Latrobe Elementary + Unity Township Park + Norwin Softball + Greensburg Salem Track + Derry Area Baseball + Yough Soccer Field';
const SEASON_MONTHS = [
  ['2026-09', 3, 71800,     0, 0, 0, 71800],
  ['2026-08', 4, 50500, 21000, 0, 0, 71500],
  ['2026-07', 2,  2800, 15000, 0, 0, 17800]];
handWorked(SEASON, SN.all, {}, { left: { pcIn: [4, 17100, 'Norwin Softball + Greensburg Salem Track + Derry Area Baseball + Yough Soccer Field'] },
  rows: [['2026', 7, 125100, 36000, 0, 0, 161100]] });
handWorked(SEASON, SN.y26,  {}, { left: { pcIn: [9, 125100, SEASON_IN] }, rows: SEASON_MONTHS });
handWorked(SEASON, SN.q326, {}, { left: { pcIn: [9, 125100, SEASON_IN] }, rows: SEASON_MONTHS });

// The hidden book in 2026: the three at $2,500 each, by name, then the one at $100.
handWorked(HIDDEN, SN.y26, {}, { left: { pcIn: [4, 7600, 'Ligonier Valley Fields + Scottdale Courts + Southmoreland Sod + Jeannette Infield'] }, rows: [
  ['2026-03', 1,  100, 0, 0, 0,  100],
  ['2026-02', 3, 7500, 0, 0, 0, 7500]] });

// The untitled book under All years: two jobs, one name.
handWorked(UNTITLED, RP.all, {}, { left: { pcIn: [3, 9000, 'Untitled Project + Untitled Project'] },
  rows: [['2026', 3, 9000, 9000, 0, 0, 18000]] });

// The four book: every year, Q3 2026 and October 2026.
const FR = { all: { year: '', part: '' }, q326: { year: '2026', part: 'Q3' }, oct: { year: '2026', part: '10' } };
handWorked(FOUR, FR.all, {}, { left: { away: [4, 18000, 4, '2021 2022 2023 2024', '2026',
  `${AVONWORTH} + Bethel Park Turf + Chartiers Valley Oval + Deer Lakes Diamond`] }, rows: [
  ['2026', 1,    0, 15000, 0, 0, 15000],
  ['2024', 1, 6000,     0, 0, 0,  6000],
  ['2023', 1, 5000,     0, 0, 0,  5000],
  ['2022', 1, 4000,     0, 0, 0,  4000],
  ['2021', 1, 3000,     0, 0, 0,  3000]] });
handWorked(FOUR, FR.q326, {}, { left: { away: [3, 12000, 3, '2021 2022 2023', '2026', `${AVONWORTH} + Bethel Park Turf + Chartiers Valley Oval`] },
  rows: [['2026-09', 1, 0, 8000, 0, 0, 8000]] });
handWorked(FOUR, FR.oct, {}, { left: { away: [1, 6000, 1, '2024', '2026', 'Deer Lakes Diamond'] },
  rows: [['2026-10', 1, 0, 7000, 0, 0, 7000]] });

// The names book: every year, Q3 2026 and September 2026. Each filed job's
// entry counts in the year it is filed under.
const NM = { all: { year: '', part: '' }, q326: { year: '2026', part: 'Q3' }, sep: { year: '2026', part: '09' } };
const NAMES_FIVE = 'Brentwood Park + Hempfield North + Hempfield North + Mars Area + Seneca Valley';
handWorked(NAMES, NM.all, {}, { left: { away: [5, 37000, 5, '2020 2021 2022 2023 2024', '2026', NAMES_FIVE] }, rows: [
  ['2026', 1,     0, 5000, 0, 0,  5000],
  ['2024', 1,  8000,    0, 0, 0,  8000],
  ['2023', 1, 10000,    0, 0, 0, 10000],
  ['2022', 1,  9000,    0, 0, 0,  9000],
  ['2021', 1,  7000,    0, 0, 0,  7000],
  ['2020', 1,  3000,    0, 0, 0,  3000]] });
handWorked(NAMES, NM.q326, {}, { left: { away: [5, 37000, 5, '2020 2021 2022 2023 2024', '2026', NAMES_FIVE] },
  rows: [['2026-09', 1, 0, 5000, 0, 0, 5000]] });
handWorked(NAMES, NM.sep, {}, { left: { away: [4, 34000, 4, '2021 2022 2023 2024', '2026',
  'Brentwood Park + Hempfield North + Hempfield North + Mars Area'] }, rows: [['2026-09', 1, 0, 5000, 0, 0, 5000]] });

// The remedy book: Q2 2026, where Moon Area Field is named for its June entry
// and for its July one, and the whole of 2026.
const RM = { q226: { year: '2026', part: 'Q2' }, y26: { year: '2026', part: '' } };
handWorked(REMEDY, RM.q226, {}, { left: { pcIn: [3, 14000, `${SHO} + ${MAF}`], pcOut: [1, 2500, MAF] }, rows: [
  ['2026-06', 1, 5000,     0, 0, 0,  5000],
  ['2026-05', 2, 9000, 20000, 0, 0, 29000]] });
handWorked(REMEDY, RM.y26, {}, { left: { pcIn: [5, 20500, `${SHO} + ${MAF} + ${RPI}`] }, rows: [
  ['2026-10', 1, 4000,     0, 0, 0,  4000],
  ['2026-07', 1, 2500,     0, 0, 0,  2500],
  ['2026-06', 1, 5000,     0, 0, 0,  5000],
  ['2026-05', 2, 9000, 20000, 0, 0, 29000]] });

// The link book under All years, before Set years files Hempfield North under
// 2023 and after.
handWorked(LINK, RP.all, {}, { left: { pcIn: [2, 20000, HN] }, rows: [['2026', 2, 20000, 5000, 0, 0, 25000]] });
handWorked(LINK, RP.all, { hand: LINK_SET }, { left: { away: [2, 20000, 1, '2023', '2026', HN] }, rows: [
  ['2026', 1,     0, 5000, 0, 0,  5000],
  ['2023', 1, 20000,    0, 0, 0, 20000]] });

// The outage book under All years: with Kiski Valley Fields and Belle Vernon
// Field still waiting — the others read whole, Belle Vernon Field's 2025 entry
// not in hand — and with every row in.
const OUTAGE_TWO = { ...OUTAGE, entries: OUTAGE.entries.filter(e => e[0] !== 'bv' || e[1] === KEYED_IN) };
handWorked(OUTAGE_TWO, RP.all, { waiting: new Set(['kv', 'bv']) }, { left: { away: [2, 25000, 1, '2023', '2026', 'Kensington Oval'] }, rows: [
  ['2026', 3,  4000, 27000, 0, 0, 31000],
  ['2025', 1, 52000,     0, 0, 0, 52000],
  ['2023', 1, 25000,     0, 0, 0, 25000]] });
handWorked(OUTAGE, RP.all, {}, { left: { away: [3, 29000, 2, '2021 2023', '2026', 'Kensington Oval + Kiski Valley Fields'] }, rows: [
  ['2026', 2,     0, 27000, 0, 0, 27000],
  ['2025', 2, 52000, 26000, 0, 0, 78000],
  ['2023', 1, 25000,     0, 0, 0, 25000],
  ['2021', 1,  4000,     0, 0, 0,  4000]] });
// The down book, every row in.
handWorked(DOWN, RP.all, {}, { rows: [
  ['2026', 2, 27000, 18000, 0, 0, 45000],
  ['2025', 1, 52000,     0, 0, 0, 52000]] });
// The shrink book, every row in: Rostraver Athletic's entry in 2025.
handWorked(SHRINK, RP.all, {}, { rows: [
  ['2026', 1,     0, 22000, 0, 0, 22000],
  ['2025', 1, 22000,     0, 0, 0, 22000]] });
// The twin book: under All years only the Hempfield North finished in 2024 is
// named — the other's entries are in 2026, the year it finished — and in 2026
// both, the costlier first.
handWorked(TWIN, RP.all, {}, { left: { pcIn: [2, 9000, HN] }, rows: [['2026', 3, 16500, 20000, 0, 0, 36500]] });
handWorked(TWIN, SN.y26, {}, { left: { pcIn: [4, 16500, `${HN} + ${HN}`] }, rows: [
  ['2026-07', 1, 2500,     0, 0, 0,  2500],
  ['2026-06', 1, 5000,     0, 0, 0,  5000],
  ['2026-05', 2, 9000, 20000, 0, 0, 29000]] });
// The refile book under All years: before the panel moves Plum Creek Fields
// and Oakmont Turf, both named, Verona Park's entry on its date in 2025; and
// after, the two moved jobs' entries in 2025 beside it.
handWorked(REFILE, RP.all, {}, { left: { pcIn: [3, 13000, `${PCF} + ${OT}`] }, rows: [
  ['2026', 3, 13000, 12000, 0, 0, 25000],
  ['2025', 1,  8000,     0, 0, 0,  8000]] });
handWorked(REFILE, RP.all, { hand: REFILE_SET }, { left: { away: [3, 13000, 2, '2025', '2026', `${OT} + ${PCF}`] }, rows: [
  ['2026', 1,     0, 12000, 0, 0, 12000],
  ['2025', 3, 21000,     0, 0, 0, 21000]] });

const ALL = costBooked(MAIN, P['all years']);
// Every entry of the main book's jobs in each stage, whatever its date.
const stageSpend = st => MAIN.entries.filter(e => (STAGE_OF[MAIN.projects.find(p => p.id === e[0]).status] || 'other') === st)
  .reduce((s, e) => s + e[4], 0);

// As the card writes money: rounded to the dollar before its sign is read, so
// -$0.30 is $0.
const money = v => {
  const r = Math.sign(v) * Math.round(Math.abs(v));
  return (r < 0 ? '-$' : '$') + Math.abs(r).toLocaleString('en-US', { maximumFractionDigits: 0 });
};
const num = s => {
  const t = String(s == null ? '' : s).replace(/[^0-9.\-]/g, '');
  return t === '' || t === '-' ? null : parseFloat(t);
};
const pct = v => v.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 }) + '%';
const entriesOf = n => `${n} ${n === 1 ? 'entry' : 'entries'}`;
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const some = o => `${entriesOf(o.entries)} (${money(o.cost)})`;
const andList = xs => (xs.length > 1 ? `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}` : xs[0] || '');
const labelOf = k => (k === '' ? 'No date' : /^\d{4}$/.test(k) ? k : /\?$/.test(k) ? k.slice(0, 4) + ', month not set'
                    : MON[Number(k.slice(5)) - 1] + ' ' + k.slice(0, 4));
const COL_HEAD = { jobs: 'Jobs', done: 'Completed', ip: 'In Progress', aw: 'Awarded', other: 'Other', total: 'Total' };
// Each figure's label, on its tile and at the head of its breakdown.
const TILE = { total: 'Cost Booked', done: 'On Completed Jobs', ip: 'On Jobs In Progress', aw: 'On Awarded Jobs',
               other: 'On Other Jobs', jobs: 'Jobs With Entries' };
const CB_NOW = { done: 'completed', ip: 'in progress', aw: 'awarded', other: 'bidding, on hold or with no status' };
// The year picker's tooltip, and Cost Booked's: how the card counts.
const YEAR_TITLE = 'Narrow the stages to the jobs whose date falls in this period, with the cost and invoices dated in it, and Cost Booked to the entries dated '
  + 'in it, except a completed job filed under an earlier year with Set years whose every entry is dated after that '
  + 'year: its entries count in that year';
const CB_TIP = 'Each daily entry counts in the period its own date falls in, on any job and whatever its status or dates: '
  + 'the money spent in it. A completed job filed under a year with Set years, every entry dated after that year — '
  + 'history keyed in late — counts them in that year, with no month. Costed as each job\'s Actual Cost is — the '
  + 'entry\'s imported total where it has one, else its labor, equipment and material — and split by the stage each '
  + 'job is in now.';

// Entries dated in `where` that count in the year their job is filed under
// with Set years, the jobs named — a name two jobs share once, with how many
// ("Hempfield North (2 jobs)"); three names at most, then "K more", K the
// jobs left — in words that agree with the entries, the jobs and the years:
// the card's note and a breakdown's "Left out:" alike.
const awayWho = names => {
  const by = new Map();
  names.forEach(n => by.set(n, (by.get(n) || 0) + 1));
  const ns = [...by].map(([n, k]) => n + (k > 1 ? ` (${k} jobs)` : ''));
  return andList(ns.length > 3 ? [...ns.slice(0, 3), `${[...by.values()].slice(3).reduce((s, k) => s + k, 0)} more`] : ns);
};
const awayWords = (o, where) => `${some(o)} dated in ${where} ${o.entries === 1 ? 'counts' : 'count'} in ${andList(o.years)}, `
  + `the ${o.years.length === 1 ? 'year' : 'years'} ${awayWho(o.names)} ${o.jobs === 1 ? 'is' : 'are'} filed under with Set years`;
const aJob = k => (k === 1 ? 'a job' : plural(k, 'job'));
const pcOf = d => `Projected Completion ${usDate(d)}`;
// Jobs named with their Projected Completions, three at most.
const pcNamed = js => andList([...js.slice(0, 3).map(j => `${j.name} (${pcOf(j.date)})`),
                               ...(js.length > 3 ? [`${js.length - 3} more`] : [])]);
// What the card says after naming such jobs, for history keyed in late: Set
// years where it can move one — `file` the year, where the one job named can
// be moved; { name, year } for the one job of several it can move, where no
// other job named shares its name; 'all' where it can move every job named;
// 'some' where it can move some and not the rest — and `rest`, those it
// cannot move, by name where there is one whose name no other job named
// shares, else "the other" or "the others", sent to the dates the work was
// done; or, where it can move none, the dates the work was done ('its' or
// 'their' entries); then the other two readings.
const WARRANTY = 'if the entries are warranty or punch-list visits, they already count where they belong.';
const pcTail = (job, file, rest = '') => ' If that is history keyed in late, ' + (file === 'its' || file === 'their'
  ? `${file} entries need the dates the work was done`
  : `Set years can file ${file === 'all' ? 'a job under the year it finished,'
    : file === 'some' ? 'a job under the year it finished, where every entry on it is dated after that year,'
    : typeof file === 'object' ? `${file.name} under ${file.year}, the year it finished,`
    : `the job under ${file}, the year it finished,`} and its entries then count there, with no month${
      rest ? `; on ${rest}, the entries need the dates the work was done` : ''}`)
  + `; if ${job} ran late, its Projected Completion needs moving; ${WARRANTY}`;

// The line over the stage cards while a failed read of the daily rows is
// tried again, for the jobs still waiting for theirs (`waiting`, ids), or
// null where none is: the entries older than 90 days, or every entry where
// the read of the last 90 days failed too (`recent`); whose — nothing said
// where every job waits; else the names in order of name, a name jobs share
// once with how many ("Baldwin Oval (2 jobs)"), three names at most, else how
// many jobs — and the completed jobs among them filed with Set years whose
// entries in hand (`inHand`, of the book's entries) are dated, every one,
// after the year they are filed under: but for those still to come they
// would count there, and count on their own dates "for now". Not one with no
// entry in hand, nor one with an entry in or before that year, which rules
// the year out whatever comes. The one such job by name, unless another job
// still waiting shares it: then by its year alone ("a job filed under 2023").
function loadLine(bk, waiting, recent, inHand = () => false) {
  const left = bk.projects.filter(p => waiting.includes(p.id));
  if (!left.length) return null;
  const nm = p => p['project-name'] || 'Untitled Project';
  const by = new Map();
  left.map(nm).sort((a, b) => a.localeCompare(b)).forEach(n => by.set(n, (by.get(n) || 0) + 1));
  const whose = left.length === bk.projects.length ? ''
    : by.size <= 3 ? ` for ${andList([...by].map(([n, k]) => n + (k > 1 ? ` (${k} jobs)` : '')))}` : ` for ${left.length} jobs`;
  const filed = left.filter(p => STAGE_OF[p.status] === 'done' && setYearOf(p)
    && allAfter(bk.entries.filter(e => e[0] === p.id && inHand(e)), setYearOf(p) + '-12-31'));
  const late  = !filed.length ? ''
    : filed.length === 1 && by.get(nm(filed[0])) > 1 ? `, and a job filed under ${setYearOf(filed[0])} with Set years counts its entries on their own dates for now`
    : filed.length === 1 ? `, and ${nm(filed[0])}, filed under ${setYearOf(filed[0])} with Set years, counts its entries on their own dates for now`
    : `, and ${filed.length} jobs filed with Set years count their entries on their own dates for now`;
  return `${recent ? 'Daily entries' : 'Daily entries more than 90 days old'} could not be loaded from the server yet${whose}, `
    + `so the costs and margins here leave them out${late}; the page keeps trying.`;
}
// The entries the gate, paged, retry, outage, waits and namesake books' 90-day
// read answers with, in hand while the older rows' read fails.
const keyedIn = e => e[1] === KEYED_IN;

// The line while the gate, paged and retry books' older rows' read fails at
// boot: every job waits, the one filed with Set years named.
const GATE_LINE  = loadLine(GATE, GATE.projects.map(p => p.id), false, keyedIn);
const RETRY_LINE = loadLine(RETRY, RETRY.projects.map(p => p.id), false, keyedIn);
// Cost Booked's note, first, while the line shows: it is read a screen or more
// below the line.
const POINTER = 'Daily entries that could not be loaded yet are left out: the line over the cards says which.';
// The Activity Log with no entry in hand while the read of the last 90 days
// fails: why, not "No daily entries yet." And while only the older rows' read
// fails, the last 90 days holding none — a quiet season — why, all the same.
const ACTIVITY_DOWN = 'No daily entries loaded yet: they could not be read from the server, and the page keeps trying.';
const ACTIVITY_OLD  = 'No daily entries loaded yet: those more than 90 days old could not be read from the server, and the page keeps trying.';
const ACTIVITY_NONE = 'No daily entries yet. Open a project in Project Dashboard to add daily records.';

// The card's notes: what the period leaves out, or holds besides the entries
// dated in it, sentence by sentence. A read of the daily rows that failed is
// said by the line over the cards (loadLine); while it shows (`left`), the
// note begins by pointing to it (POINTER) and says no more of it.
function notesOf(v, period, left) {
  const name = periodName(period), y = period.year;
  const isAre = (o, a, b) => (o.entries === 1 ? a : b);
  const notes = left ? [POINTER] : [], away = v.away;
  if (away.entries) notes.push(`${awayWords(away, y ? name : andList(away.dated))}${y ? ', with no month' : ''}.`);
  const row = y && !period.part ? v.rows[y + '-?'] : null;
  if (row) {
    const lateJobs = row.list.filter(j => j.late);
    const late = sumUp(lateJobs), unread = sumUp(row.list.map(j => j.unread));
    notes.push(`The "${y}, month not set" row holds ${andList([
      late.entries ? `${some(late)} on ${aJob(lateJobs.length)} filed under ${y} with Set years` : '',
      unread.entries ? `${some(unread)} whose month cannot be read` : ''].filter(Boolean))}.`);
  }
  const noMonth = sumUp([v.lateOut, v.unread]);
  if (noMonth.entries) {
    notes.push(`${some(noMonth)} counted in ${y} ${isAre(noMonth, 'has', 'have')} no month (${andList([
      v.lateOut.entries ? `${entriesOf(v.lateOut.entries)} on ${aJob(v.lateOut.jobs)} filed under ${y} with Set years` : '',
      v.unread.entries ? `${entriesOf(v.unread.entries)} whose month cannot be read` : ''].filter(Boolean))}), so ${isAre(noMonth, 'it is', 'they are')} not in ${name}.`);
  }
  // Completed jobs whose every entry is dated after their Projected
  // Completion, where the cards part: the entries counted in a later year or
  // month than the job finished in — named in two kinds, each in a sentence
  // of its own, the kind with more cost first (kind 0 on a tie): kind 0 the
  // jobs whose every entry falls after the year they finished, kind 1 the
  // rest — and those of a job that finished in the period dated after it.
  const aft = v.afterIn, gone = v.afterOut, pc = [];
  [aft.jobs.filter(j => j.fileable), aft.jobs.filter(j => !j.fileable)]
    .map((js, kind) => ({ js, kind, ...sumUp(js) })).filter(k => k.js.length)
    .sort((a, b) => b.cost - a.cost || a.kind - b.kind)
    .forEach(k => {
      const unit  = !y || k.js.every(j => j.later) ? 'year' : 'month';
      const after = k.kind === 0 ? 'the year it finished' : 'it';
      pc.push(k.js.length === 1
        ? `Includes ${some(k)} on ${k.js[0].name} dated in a later ${unit} than its ${pcOf(k.js[0].date)}: every entry on that completed job is dated after ${after}.`
        : `Includes ${some(k)} on ${k.js.length} completed jobs dated in a later ${unit} than their Projected Completion, every entry on each dated after ${after}: ${pcNamed(k.js)}.`);
    });
  if (gone.entries) {
    const their = gone.jobs.length === 1 ? 'its' : 'their';
    const which = gone.jobs.some(j => j.rest) ? `${gone.entries} of ${their} entries (${money(gone.cost)})` : `${their} ${some(gone)}`;
    const tail  = `${isAre(gone, 'is', 'are')} dated after ${name} and ${isAre(gone, 'counts', 'count')} where ${isAre(gone, 'it is', 'they are')} dated`;
    pc.push(gone.jobs.length === 1
      ? `${gone.jobs[0].name} finished in ${name} by its ${pcOf(gone.jobs[0].date)}, but ${which} ${tail}.`
      : `${gone.jobs.length} jobs finished in ${name} by their Projected Completion, but ${which} ${tail}: ${pcNamed(gone.jobs)}.`);
  }
  if (pc.length) {
    // Told apart by job, not by name: two jobs can share one, and one job
    // can be named for entries in the period and after it. The one job Set
    // years can file is named, and so is the one it cannot — where no other
    // job named shares its name, which would tell neither apart.
    const jobs = [...aft.jobs, ...gone.jobs];
    const file = jobs.filter(j => j.fileable), rest = jobs.filter(j => !j.fileable);
    const ids = new Set(jobs.map(j => j.id)), files = new Set(file.map(j => j.id)), rests = new Set(rest.map(j => j.id));
    const one = ids.size === 1;
    const alone = j => !jobs.some(x => x.name === j.name && x.id !== j.id);
    notes.push(pc.join(' ') + pcTail(one ? 'the job' : 'a job',
      !files.size ? (one ? 'its' : 'their') : one ? file[0].date.slice(0, 4)
      : files.size === 1 && alone(file[0]) ? { name: file[0].name, year: file[0].date.slice(0, 4) }
      : rests.size ? 'some' : 'all',
      !files.size || !rests.size ? '' : rests.size > 1 ? 'the others' : alone(rest[0]) ? rest[0].name : 'the other'));
  }
  const out = v.undated;
  if (out.entries) notes.push(`${some(out)} ${isAre(out, 'carries', 'carry')} no date that can be read, so ${isAre(out, 'it is', 'they are')} in no period.`);
  if (v.ahead.entries) notes.push(`Includes ${some(v.ahead)} dated after today.`);
  return notes;
}
// The Set years the note offers, for one who may edit jobs: a button opening
// the panel on Completed and the year the jobs it can file finished in, "Move
// ticked jobs to" on that year too, or on every year ('*') where they
// finished in more than one, "Move ticked jobs to" on no year ('?': "Choose a
// year…", Move waiting for one); null where the note offers none.
function setYearsCall(v) {
  const file = [...v.afterIn.jobs, ...v.afterOut.jobs].filter(j => j.fileable);
  if (!file.length) return null;
  const years = new Set(file.map(j => j.date.slice(0, 4)));
  const y = years.size === 1 ? [...years][0] : '';
  return `openHomeYears('done','${y || '*'}','${y || '?'}')`;
}

// The card as it should be drawn for the period: its columns, its rows (each
// cell's data-sb and text), its tiles, its notes and the line it shows with
// nothing to list. `o.left`: the line over the cards shows (some entries
// could not be loaded yet), so the note begins by pointing to it, and every
// year with nothing to list says "No daily entries loaded yet."
function expectedCard(bk, period, o) {
  const v = costBooked(bk, period, o), t = v.totals;
  const name = periodName(period);
  const byMonth = Boolean(period.year);
  const other = t.list.some(j => j.stage === 'other');
  const cols = ['jobs', 'done', 'ip', 'aw', ...(other ? ['other'] : []), 'total'];
  const cell = (c, f) => (f === 'jobs' ? String(c.jobs) : money(c[f]));
  const keys = Object.keys(v.rows).sort(byRow);
  const years = keys.filter(k => /^\d{4}$/.test(k)).sort();
  const span = byMonth ? name : !years.length ? 'no dates set'
             : years.length === 1 ? years[0] : `${years[0]} – ${years[years.length - 1]}`;
  // A share only of a total above nothing, with no part below nothing.
  const shares = t.total >= 0.5 && ['done', 'ip', 'aw', 'other'].every(k => t[k] > -0.005);
  const share = x => (shares ? `${pct(x / t.total * 100)} of the cost` : '');
  const tiles = !t.jobs ? [] : [
    { key: 'cost|*|total', label: TILE.total, value: money(t.total), sub: span },
    { key: 'cost|*|done',  label: TILE.done,  value: money(t.done),  sub: share(t.done) },
    { key: 'cost|*|ip',    label: TILE.ip,    value: money(t.ip),    sub: share(t.ip) },
    { key: 'cost|*|aw',    label: TILE.aw,    value: money(t.aw),    sub: share(t.aw) },
    ...(other ? [{ key: 'cost|*|other', label: TILE.other, value: money(t.other), sub: 'bidding, on hold or no status' }] : []),
    { key: 'cost|*|jobs',  label: TILE.jobs,  value: String(t.jobs), sub: entriesOf(t.entries) },
  ];
  return {
    period, name, v, other, keys,
    basis: byMonth ? 'by month of entry' : 'by year of entry',
    heads: !t.jobs ? [] : [byMonth ? 'Month' : 'Year', ...cols.map(f => COL_HEAD[f])],
    rows: keys.map(k => [{ key: `cost|${k}|year`, text: labelOf(k) },
                         ...cols.map(f => ({ key: `cost|${k}|${f}`, text: cell(v.rows[k], f) }))]),
    tiles,
    notes: notesOf(v, period, Boolean(o && o.left)),
    setYears: setYearsCall(v),
    empty: t.jobs ? null : !byMonth ? (o && o.left ? 'No daily entries loaded yet.' : 'No daily entries yet.')
         : v.away.entries ? `No cost counts in ${name}.` : `No daily entries dated in ${name}.`,
  };
}
// The breakdown a figure should open: its heading, its figure and label, what
// it says it counts, and a row a job — name, cost, entries, high to low — with
// the lines under the name, and a total row once there are two jobs or more.
function expectedTip(exp, key) {
  const [, row, field] = key.split('|');
  const all = row === '*';
  const c = all ? exp.v.totals : exp.v.rows[row];
  const f = field === 'year' ? 'jobs' : field;
  const only = STAGE_NOW[f] ? f : null;
  const list = c.list.filter(j => !only || j.stage === only).slice()
    .sort((a, b) => b.cost - a.cost || a.name.localeCompare(b.name));
  const where = all ? exp.name : labelOf(row);
  const lateHere = list.some(j => j.late);
  // The entries dated in the figure's period that count in another year: with
  // a year chosen, all of them; on a row, those its own date puts there.
  const gone = all ? (exp.period.year ? exp.v.away : null) : (/^\d{4}(-\d{2})?$/.test(row) ? exp.v.awayBy[row] : null);
  const which = row === '' ? 'each daily entry whose date cannot be read'
              : all && !exp.period.year ? 'every daily entry'
              : /\?$/.test(row) ? `each daily entry counted in ${row.slice(0, 4)} with no month`
              : `each daily entry dated in ${where}${lateHere ? ' or counted in it by Set years' : ''}`;
  const how = (f === 'jobs'
    ? `The jobs with ${which.replace(/^(every|each) /, 'a ')}, whatever their status or dates.`
    : `${which.charAt(0).toUpperCase() + which.slice(1)}${only ? ` on a job now ${CB_NOW[only]}` : ''}, costed as the job's Actual Cost is — its imported total where it has one, else its labor, equipment and material — added up by job.`)
    + (lateHere ? ' A completed job filed under a year with Set years, every entry dated after that year, counts them in that year, with no month.' : '')
    // Those entries are on completed jobs: a figure of another stage has none to leave out.
    + (gone && gone.entries && (!only || only === 'done') ? ` Left out: ${awayWords(gone, where)}.` : '');
  return {
    head: `Cost booked · ${where}`,
    fig: f === 'jobs' ? String(c.jobs) : money(c[f]),
    label: TILE[f],
    how,
    rows: list.map(j => [j.name, money(j.cost), String(j.entries)]),
    subs: list.map(j => [`now ${j.status || 'with no status'}`,
      j.late ? `filed under ${j.late} with Set years, every entry dated after it: counted in ${j.late}, with no month` : '',
      j.after ? `every entry dated after its ${pcOf(j.after)}` : '',
      j.unread.entries ? `${entriesOf(j.unread.entries)} whose month cannot be read` : ''].filter(Boolean)),
    foot: list.length > 1 ? [`Total · ${list.length} jobs`, money(list.reduce((s, j) => s + j.cost, 0)),
                             String(list.reduce((s, j) => s + j.entries, 0))] : null,
  };
}

// ── The page ────────────────────────────────────────────────────────────────
const deferred = () => { let open; const p = new Promise(r => { open = r; }); return { p, open }; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
// Opens a page on a book. A job the page saves is served back as saved, and
// the job index with the stamp it was saved with, as the server would. The
// page is handed back drawn with every row in and its older rows' read
// answered — the second read of every row, about two seconds after the last
// 90 days' (loadProjects' orphan check is the first) — save with `backfill`:
// 'hold' holds that read until `fill.release` is opened, a number answers it
// with that status; or with `paged`, { size, then }: every read of every row
// answered `size` rows a page, in the book's order (job order), saying
// whether there are more, and the older rows' read's page after the first,
// asked for at its offset (`fill.page2`), answered as `then` says — 'rows',
// with its rows; a number, with that status; 'drop', its connection dropped.
// Either way the page is handed back once the older rows' read is out
// (`fill.asked`), as the page drew itself. `serve(read)` may hold any other
// read of the rows ({ hold: a promise }), then answer it with a status
// ({ status }) or drop its connection ({ drop: true }): `read` is { kind,
// round, n, offset, at, job }, `kind` 'recent' for a read of the last 90
// days, 'full' for a read of every row and 'job' for a job's own read (its
// Daily Tracking's Reload: `job` its id), `n` the n-th read of every row since
// the round-th read of the last 90 days (0 for that read, null for a job's),
// `at` the time the stub had it (Date.now()); `sent`, once answered, how many
// rows it sent. `index` ({ ts }) is the index's stamp, which a test moves for
// a poll to find. `recent` picks the rows the 90-day read answers with (by
// default, those dated on or after the day it asks from). `reads.log` holds
// every read of the rows, in order; `rows`, the rows served, to which a test
// adds a row a colleague saves and from which it takes one removed. `saved`
// holds each job as the page last saved it, by key; `puts`, how many times
// the page saved it.
async function openPage(browser, cfg, o = {}) {
  const bk   = o.book || MAIN;
  const ctx  = await browser.newContext(o.ctx || { viewport: { width: 1500, height: 1000 } });
  const page = await ctx.newPage();
  const errors = [], saved = {}, puts = {};
  const fill = { asked: deferred(), release: deferred(), answered: deferred(), page2: deferred() };
  const reads = { recent: 0, log: [] };
  const index = o.index || { ts: 1000 };
  const rows  = bk.rows.map(r => ({ ...r }));
  let fullReads = 0;
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.dismiss().catch(() => {}));
  await page.addInitScript(({ t, division }) => {
    localStorage.setItem('fct_token', t);
    localStorage.setItem('fct_user', JSON.stringify({ id: 7, username: 'hudockben', role: 'admin',
      companyCode: 'FCT', isPlatformAdmin: true, allowedDivisions: ['turf', 'paving', 'kiewit'] }));
    localStorage.setItem('fct_division', division);
    // Mathis's greeting, seen: no bubble over the page.
    ['turf', 'paving', 'kiewit', 'personal'].forEach(d => sessionStorage.setItem('fct_mathis_nudge_' + d, '1'));
  }, { t: TOKEN, division: cfg.division });
  // The lists record, changed one entry at a time (build 6; Turf seeds its
  // CRM pick lists once): its endpoint by the server's own rules.
  const listsStub = listServer(cfg.lists, { equipment: [], employees: [], suppliers: [] });
  await page.route('**/api/**', async route => {
    const req = route.request();
    const u   = new URL(req.url());
    const p   = u.pathname;
    const m   = req.method();
    const json = (b, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) }).catch(() => {});
    if (p === '/api/data/' + cfg.lists && (m === 'GET' || m === 'POST')) {
      if (m === 'GET') return json(listsStub.read());
      let body = null; try { body = JSON.parse(req.postData() || 'null'); } catch { /* none */ }
      const r = listsStub.post(body);
      return json(r.body, r.status);
    }
    if (p === '/api/daily-rows') {
      if (m !== 'GET') return json({ ok: true });
      const since  = u.searchParams.get('since') || '';
      const pid    = u.searchParams.get('projectId') || '';
      const offset = Number(u.searchParams.get('offset')) || 0;
      const kind   = pid ? 'job' : since ? 'recent' : 'full';
      if (kind === 'recent') { fullReads = 0; reads.recent++; }
      else if (kind === 'full' && !offset) fullReads++;
      const read = { kind, round: reads.recent, n: kind === 'recent' ? 0 : kind === 'full' ? fullReads : null, offset, at: Date.now() };
      if (pid) read.job = pid;
      reads.log.push(read);
      const send = (list, more) => { read.sent = list.length; return json({ rows: list.map(r => ({ ...r })), hasMore: more }); };
      if (kind !== 'full') {
        const how = (o.serve && o.serve(read)) || {};
        if (how.hold) await how.hold;
        if (how.drop) return route.abort('connectionreset').catch(() => {});
        if (how.status) return json({ error: 'down' }, how.status);
        if (kind === 'job') return send(rows.filter(r => r._projectId === pid), false);
        return send(rows.filter(o.recent || (r => r.date >= since)), false);
      }
      // The boot's older rows' read: the second read of every row.
      if (read.round === 1 && read.n === 2) {
        if (!offset && (o.backfill || o.paged)) fill.asked.open();
        if (!offset && o.backfill) {
          if (o.backfill === 'hold') await fill.release.p;
          else { fill.answered.open(); return json({ error: 'down' }, o.backfill); }
        }
        if (offset && o.paged) {
          fill.page2.open();
          if (o.paged.then === 'drop') { fill.answered.open(); return route.abort('connectionreset').catch(() => {}); }
          if (typeof o.paged.then === 'number') { fill.answered.open(); return json({ error: 'down' }, o.paged.then); }
        }
      }
      const how = (o.serve && o.serve(read)) || {};
      if (how.hold) await how.hold;
      if (how.drop) return route.abort('connectionreset').catch(() => {});
      if (how.status) return json({ error: 'down' }, how.status);
      const size = o.paged ? o.paged.size : Infinity;
      return send(rows.slice(offset, offset + size), offset + size < rows.length);
    }
    if (p === '/api/purchase-orders') return json(m === 'GET' ? { purchaseOrders: [], updatedAt: null } : { ok: true });
    if (p === '/api/deadlines') return json(m === 'GET' ? { deadlines: [] } : { ok: true });
    if (p === '/api/data/_batch') {
      const keys = (u.searchParams.get('keys') || '').split(',');
      const values = {};
      for (const pr of bk.projects) {
        const k = cfg.project + pr.id;
        if (keys.includes(k)) values[k] = JSON.parse(JSON.stringify(saved[k] || pr));
      }
      if (keys.includes(cfg.lists)) values[cfg.lists] = listsStub.read().value;
      return json({ values });
    }
    if (p === '/api/data/' + cfg.index) {
      if (m === 'PUT') {
        try { const v = JSON.parse(req.postData() || '{}').value; if (v && v._ts) index.ts = v._ts; } catch { /* kept as it was */ }
        return json({ ok: true });
      }
      return json({ value: { ids: bk.projects.map(pr => pr.id), _ts: index.ts } });
    }
    if (m === 'PUT' && p.startsWith('/api/data/')) {
      const k = decodeURIComponent(p.slice('/api/data/'.length));
      if (k.startsWith(cfg.project)) {
        puts[k] = (puts[k] || 0) + 1;
        try { saved[k] = JSON.parse(req.postData() || '{}').value; } catch { /* kept as it was */ }
      }
      return json({ ok: true });
    }
    if (p.startsWith('/api/data/')) return json({ value: null });
    return json({});
  });
  await page.goto((await BASE) + '/' + cfg.file);
  if (o.backfill || o.paged) {
    // As the page drew itself once the boot was done, with the older rows'
    // read out: held, answered with an error, or paged.
    const out = await Promise.race([fill.asked.p.then(() => true), sleep(30000).then(() => false)]);
    await page.evaluate(() => (typeof _bootReady !== 'undefined' ? _bootReady.catch(() => {}) : null)).catch(() => {});
    await page.waitForSelector('#home-content .stage-card', { timeout: 20000 }).catch(() => {});
    return { ctx, page, errors, saved, puts, fill, out, reads, index, rows };
  }
  await page.waitForFunction(({ n, r }) => typeof projectsList !== 'undefined' && projectsList.length === n
    && getAllDailyRows().length === r, { n: bk.projects.length, r: bk.rows.length }, { timeout: 30000 });
  // The older rows' read answered — with older rows or none — whatever the
  // count says, then drawn once more with every row in.
  await page.evaluate(() => (typeof _drBackfillDone !== 'undefined' ? _drBackfillDone : null));
  await page.evaluate(() => { activeTab = 'home'; renderHomeTab(); });
  await page.waitForSelector('#home-content .stage-card');
  return { ctx, page, errors, saved, puts, reads, index, rows };
}
// Two frames drawn: what a redraw just wrote is on screen.
const frames = page => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
// Waits until `cond()` holds or `ms` have passed: whether it held.
async function until(cond, ms) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) return false;
    await sleep(50);
  }
  return true;
}
// The read of every row the stub had as the n-th since the round-th read of
// the last 90 days, at `offset`; undefined when it had none.
const readOf = (reads, round, n, offset = 0) => reads.log.find(x => x.round === round && x.n === n && x.offset === offset);
// For openPage's `serve`: the boot round's n-th read of every row — the
// page's first try again after its backfill failed, by default — held at the
// stub until `release` is opened, then answered as any other; `asked` opens
// when it comes.
function heldRetry(n = 3) {
  const h = { asked: deferred(), release: deferred() };
  h.serve = read => (read.round === 1 && read.n === n && !read.offset ? (h.asked.open(), { hold: h.release.p }) : null);
  return h;
}
// Every job's history in hand and no redraw waiting, then two frames drawn:
// whether it came to that within `ms`.
async function landed(page, ms = 15000) {
  const done = await page.waitForFunction(() => typeof projectsList !== 'undefined' && projectsList.length > 0
    && projectsList.every(p => _drHistoryIn(p)) && !_jobFiguresTimer, null, { timeout: ms, polling: 100 })
    .then(() => true, () => false);
  await frames(page);
  return done;
}
// The line over the stage cards, as drawn: its words (null where there is
// none), how many such lines the tab has, whether it is the first thing in
// the stage stack, any markup a name was let in as, what follows it in the
// stack (each card's name, in order), whether Cost Booked's note begins by
// pointing to it (POINTER; `cbNote`, that note), and what the rest of the
// tab — the rest of Cost Booked's note among it — says of entries that could
// not be loaded.
const readLine = page => page.evaluate(pointer => {
  const tx = e => (e ? e.textContent.replace(/\s+/g, ' ').trim() : null);
  const home  = document.getElementById('home-content');
  const stack = document.querySelector('#home-content .stage-stack');
  const ls = [...document.querySelectorAll('#home-content .stage-load-note')];
  const l = ls[0] || null;
  const cb = [...document.querySelectorAll('#home-content .stage-stack > .stage-card')]
    .find(c => tx(c.querySelector('.stage-name')) === 'Cost Booked');
  const cbNote = cb ? tx(cb.querySelector('.stage-note')) : null;
  const points = Boolean(cbNote && cbNote.startsWith(pointer));
  const rest = home ? home.cloneNode(true) : null;
  if (rest) rest.querySelectorAll('.stage-load-note').forEach(x => x.remove());
  // The words around "could not be loaded", from "Daily entries" where they
  // begin so, to the end of their clause — past the pointer Cost Booked's
  // note begins with.
  let t = rest ? rest.textContent.replace(/\s+/g, ' ') : '';
  if (points) t = t.replace(pointer, '');
  const at = t.indexOf('could not be loaded');
  const from = at < 0 ? -1 : t.lastIndexOf('Daily entries', at) >= Math.max(0, at - 200) ? t.lastIndexOf('Daily entries', at) : Math.max(0, at - 80);
  const said = at < 0 ? null : t.slice(from, at + Math.max(0, t.slice(at).search(/[.;]|$/)));
  return { text: tx(l), n: ls.length, first: Boolean(l && stack && stack.firstElementChild === l),
           markup: l ? l.querySelectorAll('*').length : 0,
           after: stack ? [...stack.children].filter(c => c !== l)
             .map(c => (c.classList.contains('stage-card') ? tx(c.querySelector('.stage-name')) : c.className)) : [],
           points, cbNote, elsewhere: said ? said.trim() : null };
}, POINTER);
// Whether the line over the cards comes to read `s` within `ms`.
const lineComes = (page, s, ms) => page.waitForFunction(x => {
  const l = document.querySelector('#home-content .stage-load-note');
  return Boolean(l) && l.textContent.replace(/\s+/g, ' ').trim() === x;
}, s, { timeout: ms, polling: 100 }).then(() => true, () => false);
// The line as a check reads it: one line, first in the stack, reading `want`,
// Cost Booked's note beginning by pointing to it (POINTER) — none of either
// where null — and nothing more of entries that could not be loaded anywhere
// else on the tab, not in the rest of Cost Booked's note. '' when so, else
// what differs.
const lineDiff = (line, want) => {
  if (!line) return 'no tab';
  const besides = line.elsewhere ? `; elsewhere on the tab: "${line.elsewhere}"` : '';
  if (want === null) {
    return line.n || line.points || line.elsewhere
      ? `${line.n ? `a line: "${line.text}"` : 'no line'}${line.points ? `; Cost Booked's note points to a line: "${line.cbNote}"` : ''}${besides}` : '';
  }
  if (line.n !== 1) return `${line.n} lines over the cards${besides}`;
  if (line.text !== want) return `"${line.text}", not "${want}"${besides}`;
  if (!line.first) return 'not first in the stack' + besides;
  if (line.markup) return 'a name let in as markup' + besides;
  if (!line.points) return `Cost Booked's note does not point to the line: "${line.cbNote || ''}"${besides}`;
  return besides.slice(2);
};
// The Activity Log as drawn: the line it shows with no entry to list (null
// where it lists some), and how many entries it lists; null with no log.
const readActivity = page => page.evaluate(() => {
  const head = [...document.querySelectorAll('#home-content .home-section-title')]
    .find(p => p.textContent.trim() === 'Activity Log');
  const next = head ? head.nextElementSibling : null;
  return !head ? null : {
    empty: next && next.classList.contains('home-empty') ? next.textContent.replace(/\s+/g, ' ').trim() : null,
    items: next && next.classList.contains('activity-feed') ? next.querySelectorAll('.activity-row').length : 0 };
});
// A colleague saves a job and the tab is shown again: the index's stamp moves
// and the page, sent the visibilitychange a browser sends then, polls.
async function pollAfterSave(pg) {
  pg.index.ts += 7;
  await pg.page.evaluate(() => {
    if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
    document.dispatchEvent(new Event('visibilitychange'));
  });
}
// Reads a job's daily rows whole as the office does, every step a click: the
// Project Dashboard, the job's Daily Tracking, its Reload — once the job's own
// read has answered and the button is back — then Back and the Home tab.
// '' when it went through, else where it stopped.
async function readWhole(pg, id) {
  const { page } = pg;
  const mine = () => pg.reads.log.filter(x => x.kind === 'job' && x.job === id && x.sent !== undefined).length;
  try {
    await closeTip(page);
    await page.locator('.tab-btn[data-tab="info"]').click({ timeout: 5000 });
    const open = page.locator(`#pcard-${id} button`, { hasText: 'Daily Tracking' });
    await open.waitFor({ state: 'visible', timeout: 10000 });
    await open.click({ timeout: 5000 });
    await page.waitForSelector('#daily-fullscreen', { state: 'visible', timeout: 8000 });
    // Opened on a job with no rows in hand, the page reads them by itself,
    // the Reload held off till that read is done; a click on it holds the
    // button off till its own read has been answered and taken in.
    const before = mine();
    await page.locator('#daily-fs-reload').click({ timeout: 10000 });
    if (!(await until(() => mine() > before, 10000))) return 'its read was not answered';
    await page.waitForFunction(() => { const b = document.getElementById('daily-fs-reload'); return b && !b.disabled; },
      null, { timeout: 10000, polling: 100 });
    await page.locator('#daily-fullscreen button', { hasText: 'Back' }).first().click({ timeout: 5000 });
    await page.locator('.tab-btn[data-tab="home"]').click({ timeout: 5000 });
    await page.waitForSelector('#home-content .stage-card', { timeout: 10000 });
    await frames(page);
    return '';
  } catch (e) { return String(e && e.message || e).split('\n')[0]; }
}
// The browser's today and the days before it, YYYY-MM-DD, as the page works
// them out (_localDateStr of now less n days): { n: date }.
async function browserDays(browser, ns) {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const ds = await page.evaluate(xs => xs.map(n => {
    const d = new Date(Date.now() - n * 24 * 60 * 60 * 1000);
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }), ns);
  await ctx.close();
  return Object.fromEntries(ns.map((n, i) => [n, ds[i]]));
}
// The page's own today, YYYY-MM-DD.
const todayOf = page => page.evaluate(() => (typeof _localDateStr === 'function' ? _localDateStr() : ''));

// The Cost Booked card as drawn, or null when there is none: the cards in
// order, its basis, columns, rows (each cell's data-sb and text), tiles,
// note and empty line; the buttons in the note (`links`: tag, type, words and
// what a click runs) and how many other elements are in it (`markup`: a job's
// name let in as markup).
const readCard = page => page.evaluate(() => {
  const tx = e => (e ? e.textContent.replace(/\s+/g, ' ').trim() : null);
  const cards = [...document.querySelectorAll('#home-content .stage-stack > .stage-card')];
  const card  = cards.find(c => tx(c.querySelector('.stage-name')) === 'Cost Booked');
  if (!card) return null;
  return {
    order: cards.map(c => tx(c.querySelector('.stage-name'))),
    basis: tx(card.querySelector('.stage-basis')),
    heads: [...card.querySelectorAll('.stage-table thead th')].map(tx),
    rows:  [...card.querySelectorAll('.stage-table tbody tr')].map(tr =>
      [...tr.children].map(td => ({ key: td.dataset.sb || null, text: tx(td) }))),
    loose: [...card.querySelectorAll('.stage-table tbody tr.stage-yr-none')].map(tr => tx(tr.children[0])),
    tiles: [...card.querySelectorAll('.stage-strip [data-sb]')].map(t => ({ key: t.dataset.sb,
      label: tx(t.querySelector('.home-metric-label')), value: tx(t.querySelector('.home-metric-value')),
      sub: tx(t.querySelector('.home-metric-sub')) })),
    note:  tx(card.querySelector('.stage-note')),
    empty: tx(card.querySelector('.stage-empty')),
    links: [...card.querySelectorAll('.stage-note .stage-note-link')].map(b => ({ tag: b.tagName.toLowerCase(),
      type: b.getAttribute('type'), text: tx(b), onclick: b.getAttribute('onclick') })),
    markup: [...card.querySelectorAll('.stage-note *')].filter(e => !e.matches('.stage-note-link')).length,
  };
});
// The breakdown on screen: pinned or not, its heading, the figure's label and
// value, how it is counted, its columns, a row a job read by column — its
// name, its Cost Booked and its Entries — with the lines under the name, the
// total row read so, every cell as drawn, and any markup a name was let in as.
const readTip = page => page.evaluate(() => {
  const t = document.querySelector('.stage-tip');
  if (!t) return null;
  const tx = e => (e ? e.textContent.replace(/\s+/g, ' ').trim() : '');
  // A job's cell without the lines under its name.
  const own = td => {
    if (!td) return '';
    const c = td.cloneNode(true);
    c.querySelectorAll('.stage-tip-sub').forEach(s => s.remove());
    return tx(c);
  };
  const heads = [...t.querySelectorAll('thead th')].map(tx);
  const at = (tr, h) => { const i = heads.indexOf(h); return i >= 0 && tr.children[i] ? tx(tr.children[i]) : null; };
  const trs = [...t.querySelectorAll('tbody tr')];
  const foot = t.querySelector('tfoot tr');
  return { pinned: t.classList.contains('pinned'), head: tx(t.querySelector('.stage-tip-head span')),
           name: tx(t.querySelector('.stage-tip-fig span')), fig: tx(t.querySelector('.stage-tip-fig strong')),
           how: tx(t.querySelector('.stage-tip-how')), heads,
           rows: trs.map(tr => [own(tr.children[0]), at(tr, 'Cost Booked'), at(tr, 'Entries')]),
           subs: trs.map(tr => (tr.children[0] ? [...tr.children[0].querySelectorAll('.stage-tip-sub')].map(tx) : [])),
           cells: trs.map(tr => [...tr.children].map(tx)),
           foot: foot ? [tx(foot.children[0]), at(foot, 'Cost Booked'), at(foot, 'Entries')] : null,
           text: tx(t), markup: t.querySelectorAll('.stage-tip-table b').length };
});
// A figure as shown: a tile's value, or a cell's text; null when not drawn.
const shownOf = (page, key) => page.evaluate(k => {
  const a = document.querySelector(`#home-content [data-sb="${k}"]`);
  return a ? (a.querySelector('.home-metric-value') || a).textContent.replace(/\s+/g, ' ').trim() : null;
}, key);

// A scroll closes the breakdown, and Playwright scrolls a figure into view
// before pointing at it, so a figure is centred first and that scroll's event
// let land (see test-home-stage-breakdown-browser.js). False, at once, when
// the figure is not drawn.
async function centre(page, key) {
  const found = await page.evaluate(k => {
    const el = document.querySelector(`#home-content [data-sb="${k}"]`);
    if (el) el.scrollIntoView({ block: 'center' });
    return Boolean(el);
  }, key);
  await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
  return found;
}
const fig = (page, key) => page.locator(`#home-content [data-sb="${key}"]`);
const clickFig = async (page, key) => {
  if (!(await centre(page, key))) return false;
  try { await fig(page, key).click({ timeout: 5000 }); return true; } catch { return false; }
};
const closeTip = async page => { await page.keyboard.press('Escape'); await page.mouse.move(5, 5); };
// Clicks a figure, reads the breakdown it pins open and closes it again.
async function tipOf(page, key) {
  if (!(await clickFig(page, key))) return null;
  const t = await readTip(page);
  await closeTip(page);
  return t;
}

const SEL = {
  year: '#home-content .stage-period select[aria-label="Period: year"]',
  part: '#home-content .stage-period select[aria-label="Period: part of the year"]',
};
const pickers = page => page.evaluate(sel => {
  const y = document.querySelector(sel.year), p = document.querySelector(sel.part);
  return { year: y ? y.value : null, part: p ? p.value : null };
}, SEL);
// Chooses from a period picker as a person would, on the visible select.
// False, at once, when the picker is not there to choose from.
async function pick(page, which, value) {
  await closeTip(page);   // nothing pinned open over the heading
  const sel = page.locator(SEL[which]);
  if ((await sel.count()) !== 1 || !(await sel.isVisible())) return false;
  try { await sel.selectOption({ value }, { timeout: 5000 }); } catch { return false; }
  return (await page.locator(SEL[which]).inputValue({ timeout: 2000 }).catch(() => null)) === value;
}
// Brings the pickers to the period, the year first: a new year keeps the part
// of the year chosen before, so the part picker is set only when it differs.
// True when both pickers then read the period.
async function choose(page, period) {
  const now = await pickers(page);
  if (now.year !== period.year && !(await pick(page, 'year', period.year))) return false;
  if (period.year && (await pickers(page)).part !== period.part && !(await pick(page, 'part', period.part))) return false;
  return same(await pickers(page), { year: period.year, part: period.year ? period.part : null });
}
// Files a job under a year through Set years, as the office does: the
// heading's Set years…, every year listed, the year chosen on the job's row,
// Done. '' when it went through, else what stood in the way.
async function setYearByHand(page, name, year) {
  await closeTip(page);
  const btn = page.locator('#home-content .stage-years-btn');
  if ((await btn.count()) !== 1) return 'no Set years… button';
  await btn.click();
  if (!(await page.locator('#home-years-overlay.open').count())) return 'Set years did not open';
  const counting = page.locator('#home-years-body .home-years-filters label', { hasText: 'Counting in' }).locator('select');
  if ((await counting.count()) !== 1) return 'no Counting in filter';
  await counting.selectOption('*');   // every year, so the job is listed whatever year it counts in now
  const row = page.locator('#home-years-body tbody tr', { hasText: name });
  if ((await row.count()) !== 1) return `${await row.count()} rows for ${name}`;
  try { await row.locator('select').selectOption(year, { timeout: 5000 }); } catch { return `no ${year} to choose`; }
  await page.click('#home-years-overlay .home-years-foot .btn');
  return (await page.locator('#home-years-overlay.open').count()) ? 'Set years stayed open' : '';
}
// The Set years panel as it stands: open or not, its Stage and Counting in
// filters and the year "Move ticked jobs to" is on (value and words shown),
// the jobs it lists, and each job's row, cell by cell, a select read as the
// words it shows.
const yearsPanel = page => page.evaluate(() => {
  const ov = document.getElementById('home-years-overlay');
  const picked = sel => (sel ? { value: sel.value, shown: sel.selectedOptions[0] ? sel.selectedOptions[0].textContent.trim() : '' } : null);
  const filter = t => {
    const l = [...document.querySelectorAll('#home-years-body .home-years-filters label')]
      .find(x => x.textContent.trim().startsWith(t));
    return picked(l && l.querySelector('select'));
  };
  const trs = [...document.querySelectorAll('#home-years-body tbody tr')];
  return { open: Boolean(ov && ov.classList.contains('open')), stage: filter('Stage'), year: filter('Counting in'),
           bulk: picked(document.getElementById('home-years-bulk-year')),
           listed: trs.map(tr => (tr.children[1] ? tr.children[1].textContent.trim() : '')).filter(Boolean),
           rows: trs.map(tr => [...tr.children].map(td => {
             const sel = td.querySelector('select');
             return sel ? picked(sel).shown : td.textContent.replace(/\s+/g, ' ').trim();
           })) };
});
// Clicks a Set years button — by default the one in Cost Booked's note — as a
// person would, and reads the panel it opens, then closes it with Done; null
// when there is no such button.
async function clickNoteSetYears(page, sel = '#home-content .stage-note .stage-note-link') {
  await closeTip(page);
  const btn = page.locator(sel);
  if ((await btn.count()) !== 1) return null;
  try { await btn.click({ timeout: 5000 }); } catch { return null; }
  await page.waitForSelector('#home-years-overlay.open', { timeout: 5000 }).catch(() => {});
  const panel = await yearsPanel(page);
  if (panel.open) await page.click('#home-years-overlay .home-years-foot .btn');
  return panel;
}
// The note as one who may not edit jobs reads it: the page's own
// perm.canEdit turned off and the tab drawn again, then turned back on.
async function readOnlyCard(page) {
  await page.evaluate(() => { perm.canEdit = false; renderHomeTab(); });
  await frames(page);
  const card = await readCard(page);
  await page.evaluate(() => { perm.canEdit = true; renderHomeTab(); });
  await frames(page);
  return card;
}

// ── Comparing ───────────────────────────────────────────────────────────────
const first = (a, b) => {   // the first place two lists part, for the detail
  const n = Math.max((a || []).length, (b || []).length);
  for (let i = 0; i < n; i++) {
    if (!same((a || [])[i], (b || [])[i])) return `#${i}: ${JSON.stringify((a || [])[i])} ≠ ${JSON.stringify((b || [])[i])}`;
  }
  return '';
};
const rowsDiff = (card, exp) => (!card ? 'no Cost Booked card'
  : !same(card.heads, exp.heads) ? `columns ${JSON.stringify(card.heads)}`
  : first(card.rows, exp.rows));
const tilesDiff = (card, exp) => (!card ? 'no Cost Booked card' : first(card.tiles, exp.tiles));
// The notes, sentence for sentence: what the period leaves out, and what its
// "month not set" row holds.
const noteDiff = (card, exp) => {
  if (!card) return 'no Cost Booked card';
  const want = exp.notes.join(' ');
  return (card.note || '') === want ? '' : `"${card.note}", not "${want}"`;
};
const labels = card => (card ? card.rows.map(r => r[0].text) : null);
const tileOf = (card, f) => ((card && card.tiles.find(t => t.key === 'cost|*|' + f)) || {});
const cellOf = (card, row, f) => {
  const c = card && card.rows.flat().find(x => x.key === `cost|${row}|${f}`);
  return c ? c.text : null;
};
// A job's line in a breakdown, by column: its cost and entries, and the lines
// under its name.
const jobRow = (t, name) => {
  const i = t ? t.rows.findIndex(r => r[0] === name) : -1;
  return i < 0 ? null : { cost: t.rows[i][1], entries: t.rows[i][2], subs: t.subs[i] };
};
// Every figure of the card: pins its breakdown and checks it shows the figure
// as drawn and lists exactly the jobs the figure is made of — each with its
// cost, its entries and, under its name, the status it has now — adding up to
// it. Its label and what it says it counts are kept apart (`named`,
// `worded`). Returns the breakdowns read, by key.
async function checkTips(page, card, exp) {
  const tips = new Map(), bad = [], named = [], worded = [];
  if (!card) return { tips, bad: ['no Cost Booked card'], named, worded, n: 0 };
  // Each figure as drawn, by its data-sb, and the figures the card should draw.
  const drawn = new Map([...card.tiles.map(t => [t.key, t.value]),
                         ...card.rows.flatMap(row => row.map(c => [c.key, c.text]))].filter(([k]) => k));
  const want  = [...exp.tiles.map(t => t.key), ...exp.rows.flatMap(row => row.map(c => c.key))];
  const keys  = [...new Set([...want, ...drawn.keys()])];
  for (const key of keys) {
    if (!want.includes(key)) { bad.push(`${key}: drawn, but the card has no such figure`); continue; }
    if (!drawn.has(key)) { bad.push(`${key}: not drawn`); continue; }
    const t = await tipOf(page, key);
    tips.set(key, t);
    if (!t) { bad.push(`${key}: no breakdown`); continue; }
    const [, row, field] = key.split('|');
    const w = expectedTip(exp, key);
    // A row's own cell lists the row's jobs, so its figure is the row's Jobs.
    const shown = drawn.get(field === 'year' ? `cost|${row}|jobs` : key);
    const why = [];
    if (!t.pinned) why.push('not pinned');
    if (t.head !== w.head) why.push(`heading "${t.head}"`);
    if (t.fig !== shown) why.push(`figure ${t.fig}, drawn ${shown}`);
    if (t.fig !== w.fig) why.push(`figure ${t.fig}, want ${w.fig}`);
    if (!same(t.heads, ['Job', 'Cost Booked', 'Entries'])) why.push(`columns ${JSON.stringify(t.heads)}`);
    if (!same(t.rows, w.rows)) why.push(`jobs ${first(t.rows, w.rows)}`);
    if (!same(t.subs, w.subs)) why.push(`under the names ${first(t.subs, w.subs)}`);
    if (!same(t.foot, w.foot)) why.push(`total row ${JSON.stringify(t.foot)}`);
    // As drawn: the jobs' costs add up to the figure, their entries to the
    // total row's, and a Jobs figure lists as many jobs as it counts.
    const jobs = field === 'jobs' || field === 'year';
    const sum  = t.rows.reduce((s, r) => s + (num(r[1]) || 0), 0);
    const ents = t.rows.reduce((s, r) => s + (num(r[2]) || 0), 0);
    if (jobs ? t.rows.length !== num(t.fig) : sum !== num(t.fig)) why.push(`rows make ${jobs ? t.rows.length : sum}`);
    if (t.foot && (num(t.foot[1]) !== sum || num(t.foot[2]) !== ents)) why.push('total row does not add up');
    if (t.markup) why.push('a name let in as markup');
    if (why.length) bad.push(`${key}: ${why.join('; ')}`);
    if (t.name !== w.label) named.push(`${key}: "${t.name}", not "${w.label}"`);
    if (t.how !== w.how) worded.push(`${key}: "${t.how}"`);
  }
  return { tips, bad, named, worded, n: keys.length };
}
// Gathers every breakdown's label and wording, for the checks on them all.
const tipsOkFor = acc => (label, r) => {
  acc.n += r.n; acc.named.push(...r.named); acc.worded.push(...r.worded);
  ok(`${label} (${r.n} figures)`, r.n > 0 && !r.bad.length, r.bad.slice(0, 4).join(' | '));
};

// ── The main book ───────────────────────────────────────────────────────────
async function runMain(browser, cfg, acc) {
  say(`\n${cfg.file}`);
  const { ctx, page, errors } = await openPage(browser, cfg);
  const o = { today: await todayOf(page) };
  const tipsOk = tipsOkFor(acc);

  // ── All years ──
  let exp  = expectedCard(MAIN, P['all years'], o);
  let card = await readCard(page);
  const allYears = card;
  ok('a fourth card, Cost Booked, follows Completed, In Progress and Awarded, counting by year of entry, with Invoiced vs Cost after it',
    card && same(card.order, ['Completed', 'In Progress', 'Awarded', 'Cost Booked', 'Invoiced vs Cost']) && card.basis === exp.basis
    && card.heads[0] === 'Year', card ? JSON.stringify([card.order, card.basis, card.heads[0]]) : 'no Cost Booked card');
  const yearTitle = await page.evaluate(sel => { const y = document.querySelector(sel); return y ? y.title : null; }, SEL.year);
  ok('  the year picker\'s tooltip says it narrows Cost Booked too, to the entries dated in the period, except those of a '
     + 'completed job filed under an earlier year with Set years, every entry dated after that year: "' + YEAR_TITLE + '"',
    yearTitle === YEAR_TITLE, yearTitle);
  const cbTitles = await page.evaluate(() => {
    const card = [...document.querySelectorAll('#home-content .stage-stack > .stage-card')]
      .find(c => (c.querySelector('.stage-name') || {}).textContent === 'Cost Booked');
    const th = card && card.querySelector('.stage-table thead th');
    return card ? [card.querySelector('.stage-basis').title, th ? th.title : null] : null;
  });
  ok('  Cost Booked\'s heading and its Year column say how it counts, history keyed in late too: "A completed job filed '
     + 'under a year with Set years, every entry dated after that year — history keyed in late — counts them in that '
     + 'year, with no month."', same(cbTitles, [CB_TIP, CB_TIP]), JSON.stringify(cbTitles));
  ok('  a row a year, newest first, and the entry with no date that can be read in a No date row last',
    same(labels(card), ['2026', '2025', 'No date']) && same(card.loose, ['No date']), JSON.stringify(labels(card)));
  ok('  each row: its jobs with entries and their cost by the stage each job is in now — Completed, In Progress, '
     + 'Awarded, Other for the bidding job, Total', !rowsDiff(card, exp), rowsDiff(card, exp));
  ok('  the tiles: Cost Booked over 2025 – 2026, the part on each stage with its share, On Other Jobs ("bidding, on '
     + 'hold or no status"), Jobs With Entries', !tilesDiff(card, exp), tilesDiff(card, exp));
  ok('  Jobs With Entries is the 8 jobs with an entry, over 20 entries — not the award or the job on hold with none',
    tileOf(card, 'jobs').value === '8' && tileOf(card, 'jobs').sub === '20 entries', JSON.stringify(tileOf(card, 'jobs')));
  ok('  no note: every entry is in a row, the one with no date in No date', !noteDiff(card, exp), noteDiff(card, exp));
  let r = await checkTips(page, card, exp);
  tipsOk('  every figure\'s breakdown lists exactly the jobs behind it — each with its cost and entries, and under its '
         + 'name the status it has now — high to low, and adds up to it', r);
  const jobsTip = r.tips.get('cost|*|jobs');
  ok('  Jobs With Entries lists those 8 jobs, high to low, Plum Borough (awarded) and Greensburg Track (on hold) not among them',
    jobsTip && same(jobsTip.rows.map(x => x[0]), ALL.totals.list.slice().sort((a, b) => b.cost - a.cost).map(j => j.name))
    && !/Plum Borough|Greensburg Track/.test(jobsTip.text), jobsTip ? JSON.stringify(jobsTip.rows.map(x => x[0])) : 'none');
  const noDate = r.tips.get('cost||ip') || {};
  ok('  the No date row is the entry that cannot be read: Latrobe Multi, now In Progress, $6,300, 1 entry',
    same((r.tips.get('cost||year') || {}).rows, [['Latrobe Multi', '$6,300', '1']])
    && same(noDate.rows, [['Latrobe Multi', '$6,300', '1']]) && same(noDate.subs, [['now In Progress']])
    && /whose date cannot be read/.test(noDate.how || ''), JSON.stringify([noDate.rows, noDate.subs, noDate.how]));
  ok('  the entry written day first (14/05/2025) is in 2025: Day-First Import\'s 2 entries, $37,000, now Complete',
    same(jobRow(r.tips.get('cost|2025|done'), 'Day-First Import'), { cost: '$37,000', entries: '2', subs: ['now Complete'] }),
    JSON.stringify(jobRow(r.tips.get('cost|2025|done'), 'Day-First Import')));
  ok('  a job\'s name is shown as text, never markup',
    Boolean(jobRow(r.tips.get('cost|*|done'), TRICKY)) && r.tips.get('cost|*|done').markup === 0,
    JSON.stringify((r.tips.get('cost|*|done') || {}).rows));

  // Each stage counts every entry of its jobs, in its own card and here.
  const doneSpend = await shownOf(page, 'done|*|actual'), ipSpend = await shownOf(page, 'ip|*|actual');
  ok(`(control) Completed's Actual Cost and In Progress's Actual Spend are every entry of their jobs, the undated `
     + `and day-first ones too (${money(stageSpend('done'))}, ${money(stageSpend('ip'))})`,
    doneSpend === money(stageSpend('done')) && ipSpend === money(stageSpend('ip')), `${doneSpend}, ${ipSpend}`);
  ok('under All years, each stage\'s Actual Cost in its card is Cost Booked\'s On <stage> Jobs: Completed\'s is On '
     + 'Completed Jobs, In Progress\'s On Jobs In Progress',
    card && doneSpend === tileOf(card, 'done').value && ipSpend === tileOf(card, 'ip').value
    && doneSpend === money(stageSpend('done')) && ipSpend === money(stageSpend('ip')),
    `${doneSpend} / ${tileOf(card, 'done').value}, ${ipSpend} / ${tileOf(card, 'ip').value}`);
  ok(`  and On Awarded Jobs is every entry of the awarded jobs (${money(stageSpend('aw'))}), which their own card shows no spend for`,
    tileOf(card, 'aw').value === money(stageSpend('aw')) && !(await shownOf(page, 'aw|*|actual')), tileOf(card, 'aw').value);

  // A job in progress since 2025: counted in 2025, each year's spend in that
  // year, on its card as on Cost Booked (whole in 2025 till 2026-12-01). In
  // 2026 its $134,200 joins Latrobe Multi's $55,700, the undated entry
  // counting with its job.
  const ip25 = await shownOf(page, 'ip|2025|actual'), ip26row = await shownOf(page, 'ip|2026|actual');
  ok('(control) In Progress counts Franklin Regional, in progress since September 2025, in 2025 with the spend dated '
     + 'there, $89,000; its $134,200 dated 2026 counts in 2026, beside Latrobe Multi\'s $55,700 ($189,900)',
    ip25 === '$89,000' && ip26row === '$189,900', `${ip25}, ${ip26row}`);
  const ipTip = await tipOf(page, 'ip|2025|actual');
  ok('(control)   its breakdown splits that spend by the years its entries are dated in: 2025 $89,000 · 2026 $134,200',
    ipTip && ipTip.text.includes('entries: 2025 $89,000 · 2026 $134,200'), ipTip ? ipTip.text.slice(0, 240) : 'none');
  const fr = key => jobRow(r.tips.get(key), 'Franklin Regional');
  ok('  Cost Booked splits it so: 2 entries, $89,000 under 2025, and 3 entries, $134,200 under 2026',
    same(fr('cost|2025|ip'), { cost: '$89,000', entries: '2', subs: ['now In Progress'] })
    && same(fr('cost|2026|ip'), { cost: '$134,200', entries: '3', subs: ['now In Progress'] })
    && same(fr('cost|*|ip'), { cost: '$223,200', entries: '5', subs: ['now In Progress'] }),
    JSON.stringify([fr('cost|2025|ip'), fr('cost|2026|ip')]));

  // ── 2026 ──
  let picked = await choose(page, P['2026']);
  exp  = expectedCard(MAIN, P['2026'], o);
  card = await readCard(page);
  ok('choosing 2026 on the year picker: Cost Booked goes by month of entry, a row a month with entries, newest first',
    picked && card && card.basis === exp.basis && card.heads[0] === 'Month'
    && same(labels(card), ['Oct 2026', 'Jun 2026', 'May 2026', 'Apr 2026', 'Mar 2026', 'Feb 2026', 'Jan 2026']),
    JSON.stringify([picked, card && card.basis, labels(card)]));
  ok('  each month: its jobs and their cost by stage — the survey on the bidding job under Other in March',
    !rowsDiff(card, exp), rowsDiff(card, exp));
  const sums = c => (c ? ['jobs', 'done', 'ip', 'aw', 'other', 'total'].map(f => {
    const i = c.heads.indexOf(COL_HEAD[f]);
    return i < 0 ? 0 : c.rows.reduce((s, row) => s + num(row[i].text), 0);
  }) : null);
  // A year's row under All years: worked out by hand, and as the card drew it.
  const yearRow = y => HAND['all years'].rows.find(x => x[0] === y).slice(2);
  const drawnRow = y => {
    const row = allYears && allYears.rows.find(x => x[0].text === y);
    return row ? ['done', 'ip', 'aw', 'other', 'total'].map(f => {
      const i = allYears.heads.indexOf(COL_HEAD[f]);
      return i < 0 ? 0 : num(row[i].text);
    }) : null;
  };
  ok('  the months add up to 2026\'s row under All years, stage by stage',
    card && same(sums(card).slice(1), yearRow('2026')) && same(drawnRow('2026'), yearRow('2026')),
    JSON.stringify([sums(card), drawnRow('2026')]));
  ok('  the tiles narrow to 2026: the cost booked in it, the part on each stage, the 6 jobs with entries over 11 entries',
    !tilesDiff(card, exp), tilesDiff(card, exp));
  ok('  a note: the 1 entry with no date that can be read ($6,300) is in no period', !noteDiff(card, exp), noteDiff(card, exp));
  r = await checkTips(page, card, exp);
  tipsOk('  every figure\'s breakdown lists exactly its jobs and adds up to it', r);
  const howMar = (r.tips.get('cost|2026-03|other') || {}).how || '';
  ok('  a month\'s breakdown says what it counts: the entries dated in it, on jobs now bidding, on hold or with no '
     + 'status, costed as the job\'s Actual Cost is',
    /^Each daily entry dated in Mar 2026 on a job now bidding, on hold or with no status, costed as the job's Actual Cost is /.test(howMar)
    && !/Cost Tracking/.test(howMar), howMar);
  const ip26 = await shownOf(page, 'ip|*|actual');
  ok('  In Progress holds Latrobe Multi, started in March 2026, with its $55,700 (its undated entry too), and Franklin '
     + 'Regional\'s 3 entries dated 2026, $134,200 ($189,900); Cost Booked\'s On Jobs In Progress is 2026\'s dated entries of '
     + 'both ($183,600): the undated $6,300 counts with its job on the card and in no period on Cost Booked',
    picked && ip26 === '$189,900' && tileOf(card, 'ip').value === '$183,600'
    && same(jobRow(r.tips.get('cost|*|ip'), 'Franklin Regional'), { cost: '$134,200', entries: '3', subs: ['now In Progress'] }),
    `${ip26}, ${tileOf(card, 'ip').value}`);

  // ── Q1 2026 ──
  picked = await choose(page, P['Q1 2026']);
  exp  = expectedCard(MAIN, P['Q1 2026'], o);
  card = await readCard(page);
  ok('Q1 on the part picker: January to March 2026 only, newest first, Other still there for March\'s survey',
    picked && same(labels(card), ['Mar 2026', 'Feb 2026', 'Jan 2026']) && !rowsDiff(card, exp), rowsDiff(card, exp) || JSON.stringify(labels(card)));
  ok('  the tiles narrow to Q1 2026', !tilesDiff(card, exp), tilesDiff(card, exp));
  ok('  the note still counts the entry with no date', !noteDiff(card, exp), noteDiff(card, exp));
  r = await checkTips(page, card, exp);
  tipsOk('  every figure\'s breakdown lists exactly its jobs and adds up to it', r);

  // ── May 2026 ──
  picked = await choose(page, P['May 2026']);
  exp  = expectedCard(MAIN, P['May 2026'], o);
  card = await readCard(page);
  ok('May: May 2026 alone, and no Other column or tile — the bidding job has no entry in May',
    picked && same(labels(card), ['May 2026']) && !rowsDiff(card, exp) && !card.heads.includes('Other'),
    rowsDiff(card, exp) || JSON.stringify(card && card.heads));
  ok('  the tiles narrow to May 2026, with no On Other Jobs', !tilesDiff(card, exp), tilesDiff(card, exp));
  ok('  the note counts the entry with no date', !noteDiff(card, exp), noteDiff(card, exp));
  r = await checkTips(page, card, exp);
  tipsOk('  every figure\'s breakdown lists exactly its jobs and adds up to it', r);

  // ── May 2025: the year changes, May stays ──
  picked = await choose(page, P['May 2025']);
  exp  = expectedCard(MAIN, P['May 2025'], o);
  card = await readCard(page);
  ok('2025 on the year picker keeps May: no entry has a month to read in May 2025, and the card says so',
    picked && card && card.empty === exp.empty && !card.tiles.length && !card.rows.length,
    JSON.stringify([picked, card && card.empty]));
  ok('  the notes count the two apart: the day-first entry, whose "month 14" is no month, is counted in 2025 with no '
     + 'month, so not in May (1 entry, $21,600); the one with no date that can be read is in no period (1 entry, $6,300)',
    !noteDiff(card, exp), noteDiff(card, exp));

  // ── Q2 2025 ──
  picked = await choose(page, P['Q2 2025']);
  exp  = expectedCard(MAIN, P['Q2 2025'], o);
  card = await readCard(page);
  ok('Q2 2025: June\'s entry alone; the day-first entry, of 14 May, is in no quarter',
    picked && same(labels(card), ['Jun 2025']) && !rowsDiff(card, exp) && !tilesDiff(card, exp),
    rowsDiff(card, exp) || tilesDiff(card, exp));
  ok('  the notes: the day-first entry counted in 2025 has no month, so it is not in Q2 2025 ($21,600), and the entry '
     + 'with no date is in no period ($6,300)', !noteDiff(card, exp), noteDiff(card, exp));
  r = await checkTips(page, card, exp);
  tipsOk('  every figure\'s breakdown lists exactly its jobs and adds up to it', r);

  // ── The whole of 2025 ──
  picked = await choose(page, P['2025']);
  exp  = expectedCard(MAIN, P['2025'], o);
  card = await readCard(page);
  ok('Whole year 2025: a row a month, and the day-first entry in a "2025, month not set" row last',
    picked && same(labels(card), ['Dec 2025', 'Nov 2025', 'Sep 2025', 'Aug 2025', 'Jul 2025', 'Jun 2025', 'Mar 2025',
      '2025, month not set']) && same(card.loose, ['2025, month not set']), JSON.stringify(labels(card)));
  ok('  each month: its jobs and their cost by stage, and no Other column — the bidding job has no entry in 2025',
    !rowsDiff(card, exp) && !card.heads.includes('Other'), rowsDiff(card, exp));
  ok('  the months and the month-not-set row add up to 2025\'s row under All years, stage by stage',
    card && same(sums(card).slice(1), yearRow('2025')) && same(drawnRow('2025'), yearRow('2025')),
    JSON.stringify([sums(card), drawnRow('2025')]));
  ok('  the tiles narrow to 2025: the 4 jobs with entries over 8 entries, the day-first one among them',
    !tilesDiff(card, exp), tilesDiff(card, exp));
  ok('  the notes: the "2025, month not set" row holds 1 entry ($21,600) whose month cannot be read, and the entry '
     + 'with no date is in no period ($6,300)', !noteDiff(card, exp), noteDiff(card, exp));
  r = await checkTips(page, card, exp);
  tipsOk('  every figure\'s breakdown lists exactly its jobs and adds up to it', r);
  const notSet = r.tips.get('cost|2025-?|done') || {};
  ok('  the month-not-set row\'s breakdown is the day-first entry: Day-First Import, $21,600, 1 entry, and under its '
     + 'name "1 entry whose month cannot be read"',
    same(notSet.rows, [['Day-First Import', '$21,600', '1']])
    && same(notSet.subs, [['now Complete', '1 entry whose month cannot be read']]), JSON.stringify([notSet.rows, notSet.subs]));
  const ipSep = await shownOf(page, 'ip|2025-09|actual'), ipAll25 = await shownOf(page, 'ip|*|actual');
  const ipDec = await shownOf(page, 'ip|2025-12|actual');
  ok('  In Progress counts Franklin Regional in September 2025, the month it started, with its September $25,000, and '
     + 'its December $64,000 in December ($89,000 in all), as Cost Booked\'s On Jobs In Progress has its 2025 entries',
    picked && ipSep === '$25,000' && ipDec === '$64,000' && ipAll25 === '$89,000' && tileOf(card, 'ip').value === '$89,000'
    && same(fr('cost|2025-09|ip'), { cost: '$25,000', entries: '1', subs: ['now In Progress'] })
    && same(fr('cost|2025-12|ip'), { cost: '$64,000', entries: '1', subs: ['now In Progress'] }),
    `${ipSep}, ${ipDec}, ${ipAll25}, ${tileOf(card, 'ip').value}`);

  // ── 2027: awarded work set to start, nothing spent in it ──
  picked = await choose(page, P['2027']);
  exp  = expectedCard(MAIN, P['2027'], o);
  card = await readCard(page);
  ok('2027, the year an award is set to start: no daily entries dated in it, said so, and the note for the undated entry',
    picked && card && card.empty === exp.empty && !card.rows.length && !noteDiff(card, exp),
    JSON.stringify([picked, card && card.empty, card && card.note]));

  // ── Back to every year ──
  picked = await choose(page, P['all years']);
  card = await readCard(page);
  ok('back on All years the card is as it was, the part picker gone',
    picked && Boolean(card) && same(card, allYears), first(card && card.rows, allYears && allYears.rows));

  // ── The bid is won ──
  // A poll brings the bidding job back as Awarded. The stage is the one each
  // job is in now, so its survey moves from Other to Awarded, and with no job
  // outside the stages left with entries the Other column goes. A breakdown
  // pinned open follows its figure through the redraw, with the new figure.
  exp = expectedCard(MAIN, P['all years'], { ...o, now: { bid1: 'Awarded' } });
  const pinnedAw = await clickFig(page, 'cost|*|aw');
  await page.evaluate(() => { getProj('bid1').status = 'Awarded'; renderHomeTab(); });
  const followed = await readTip(page);
  await closeTip(page);
  card = await readCard(page);
  ok('the bid won (a poll brings it back Awarded): its survey moves from Other to Awarded, and with no job outside '
     + 'the stages left with entries the Other column and tile go',
    !rowsDiff(card, exp) && !tilesDiff(card, exp) && !card.heads.includes('Other')
    && tileOf(card, 'aw').value === money(stageSpend('aw') + stageSpend('other')), rowsDiff(card, exp) || tilesDiff(card, exp));
  const wonTip = expectedTip(exp, 'cost|*|aw');
  ok('  a breakdown pinned open on On Awarded Jobs follows the redraw, with the new figure and the won job in it, now Awarded',
    pinnedAw && followed && followed.pinned && followed.fig === tileOf(card, 'aw').value
    && same(followed.rows, wonTip.rows) && same(followed.subs, wonTip.subs),
    JSON.stringify(followed && [followed.fig, followed.rows, followed.subs]));

  ok('(control) no page errors', !errors.length, errors.join(' | '));
  await ctx.close();
}

// ── The late book: history keyed in late ────────────────────────────────────
// What the card says after naming jobs whose every entry is dated after their
// Projected Completion, written out, for history keyed in late: Set years
// offered for the one job and its year, for several jobs it can move, or for
// some of the jobs named, the others sent to the dates the work was done; or,
// where it can move none, the dates the work was done for the one job's
// entries or several jobs'. The warranty clause in every one.
const TAIL_THE  = y => ` If that is history keyed in late, Set years can file the job under ${y}, the year it finished, and its entries then count there, with no month; if the job ran late, its Projected Completion needs moving; if the entries are warranty or punch-list visits, they already count where they belong.`;
const TAIL_ALL  = ' If that is history keyed in late, Set years can file a job under the year it finished, and its entries then count there, with no month; if a job ran late, its Projected Completion needs moving; if the entries are warranty or punch-list visits, they already count where they belong.';
const TAIL_SOME = ' If that is history keyed in late, Set years can file a job under the year it finished, where every entry on it is dated after that year, and its entries then count there, with no month; on the others, the entries need the dates the work was done; if a job ran late, its Projected Completion needs moving; if the entries are warranty or punch-list visits, they already count where they belong.';
// The one job of several Set years can file, by name, and the rest: the one
// other job by name, or "the others".
const TAIL_ONE  = (name, y, rest) => ` If that is history keyed in late, Set years can file ${name} under ${y}, the year it finished, and its entries then count there, with no month; on ${rest}, the entries need the dates the work was done; if a job ran late, its Projected Completion needs moving; if the entries are warranty or punch-list visits, they already count where they belong.`;
const TAIL_NONE = ' If that is history keyed in late, its entries need the dates the work was done; if the job ran late, its Projected Completion needs moving; if the entries are warranty or punch-list visits, they already count where they belong.';
const TAIL_NONE_A = ' If that is history keyed in late, their entries need the dates the work was done; if a job ran late, its Projected Completion needs moving; if the entries are warranty or punch-list visits, they already count where they belong.';
const AO_NOTE  = 'Includes 3 entries ($32,250) on Archive Oval dated in a later year than its Projected Completion 05/19/2023: every entry on that completed job is dated after the year it finished.' + TAIL_THE('2023');
const AO_GONE  = w => `Archive Oval finished in ${w} by its Projected Completion 05/19/2023, but its 3 entries ($32,250) are dated after ${w} and count where they are dated.` + TAIL_THE('2023');
const OM_AWAY_NOTE = w => `2 entries ($18,000) dated in ${w} count in 2022, the year Old Mill Courts is filed under with Set years`;
async function runLate(browser, cfg, acc) {
  say(`\n${cfg.file} · history keyed in late`);
  const { ctx, page, errors } = await openPage(browser, cfg, { book: LATE });
  const today = await todayOf(page);
  const tipsOk = tipsOkFor(acc);
  const AO_LINE = 'every entry dated after its Projected Completion 05/19/2023';
  const OM_LINE = 'filed under 2022 with Set years, every entry dated after it: counted in 2022, with no month';

  // ── All years, before Set years ──
  let exp  = expectedCard(LATE, LP.all, { today });
  let card = await readCard(page);
  const tip26 = await tipOf(page, 'cost|2026|done');
  const aoBefore = jobRow(tip26, 'Archive Oval'), before = jobRow(tip26, 'Old Mill Courts');
  ok('Archive Oval, finished 05/19/2023 by its Projected Completion, every entry keyed in on 11/02/2026: under All '
     + 'years its 3 entries ($32,250) count in 2026, the year they are dated in — a Projected Completion moves no money '
     + '— and the rows are as worked out by hand, with no 2023',
    same(labels(card), ['2026', '2025', '2022']) && cellOf(card, '2026', 'done') === '$52,650' && !rowsDiff(card, exp)
    && same(aoBefore, { cost: '$32,250', entries: '3', subs: ['now Complete', AO_LINE] }),
    rowsDiff(card, exp) || JSON.stringify([labels(card), aoBefore]));
  ok('  a note names it, "dated after the year it finished", and offers Set years for 2023: "' + AO_NOTE + '"',
    card && card.note === AO_NOTE && !noteDiff(card, exp), noteDiff(card, exp) || (card && card.note));
  ok('(control)   Old Mill Courts, completed and dated by its entries alone, keeps them on their date while no year '
     + 'is set for it: 2 entries, $18,000, in 2026', before && before.cost === '$18,000' && before.entries === '2',
    JSON.stringify(before));

  // ── The note's Set years: a button for one who may edit jobs ──
  const link = card && card.links.length === 1 ? card.links[0] : null;
  const plain = await readOnlyCard(page);
  ok('for one who may edit jobs the note\'s "Set years" is a button (button.stage-note-link) that opens the Set years '
     + 'panel on Completed and 2023, the year Archive Oval finished in, "Move ticked jobs to" on 2023 too '
     + '(openHomeYears(\'done\',\'2023\',\'2023\')); without edit rights it is plain text, and the note reads the same',
    Boolean(link) && link.tag === 'button' && link.type === 'button' && link.text === 'Set years'
    && link.onclick === "openHomeYears('done','2023','2023')" && link.onclick === exp.setYears && card.markup === 0
    && Boolean(plain) && !plain.links.length && plain.markup === 0 && plain.note === card.note,
    JSON.stringify([card && card.links, plain && plain.links, plain && plain.note]));
  const opened = await clickNoteSetYears(page);
  ok('  a real click on it opens the Set years panel on Completed, "Counting in 2023", listing Archive Oval, the job the '
     + 'note names',
    Boolean(opened) && opened.open && same(opened.stage, { value: 'done', shown: 'Completed' })
    && same(opened.year, { value: '2023', shown: '2023' }) && same(opened.listed, ['Archive Oval'])
    && !(await page.locator('#home-years-overlay.open').count()), JSON.stringify(opened));
  ok('  and "Move ticked jobs to" starts on 2023, the year the note says Archive Oval can be filed under — not 2022, the '
     + 'year before the one listed', Boolean(opened) && same(opened.bulk, { value: '2023', shown: '2023' }),
    JSON.stringify(opened && opened.bulk));

  // ── Set years files Old Mill Courts under 2022 ──
  const filed = await setYearByHand(page, 'Old Mill Courts', HAND_SET.l2);
  const done22 = await shownOf(page, 'done|2022|jobs'), done26 = await shownOf(page, 'done|2026|jobs');
  // A 2026 row may stand on Completed with no job in it: the cost dated
  // there of a job counted in another year.
  ok('(control) Set years… files Old Mill Courts under 2022 through its dialog: Completed counts it in 2022 with '
     + 'Ridge Fields, and no completed job in 2026', !filed && done22 === '2' && (done26 === null || done26 === '0'),
    filed || `2022: ${done22}, 2026: ${done26}`);

  // ── All years, after ──
  const o = { today, hand: HAND_SET };
  exp  = expectedCard(LATE, LP.all, o);
  card = await readCard(page);
  ok('filed under 2022 with Set years, every entry dated after that year: Old Mill Courts\' 2 entries ($18,000) count '
     + 'in 2022, with Ridge Fields\' May 2022 entry — All years has a row a year, 2026, 2025 and 2022, as worked out by hand',
    same(labels(card), ['2026', '2025', '2022']) && cellOf(card, '2022', 'done') === '$25,800' && !rowsDiff(card, exp),
    rowsDiff(card, exp) || JSON.stringify(labels(card)));
  ok('  the notes name the job filed under 2022 — "' + OM_AWAY_NOTE('2026') + '." — and Archive Oval as before',
    card && card.note === `${OM_AWAY_NOTE('2026')}. ${AO_NOTE}` && !noteDiff(card, exp), noteDiff(card, exp) || (card && card.note));
  let r = await checkTips(page, card, exp);
  tipsOk('  every figure\'s breakdown lists exactly the jobs behind it and adds up to it', r);
  const ao  = jobRow(r.tips.get('cost|2026|done'), 'Archive Oval');
  const om  = jobRow(r.tips.get('cost|2022|done'), 'Old Mill Courts');
  const rf  = jobRow(r.tips.get('cost|2022|done'), 'Ridge Fields');
  const aoT = jobRow(r.tips.get('cost|*|done'), 'Archive Oval'), omT = jobRow(r.tips.get('cost|*|done'), 'Old Mill Courts');
  ok('  under each job\'s name its breakdown says why its entries count where they do: Archive Oval "' + AO_LINE + '" on '
     + '2026\'s row, Old Mill Courts "' + OM_LINE + '" on 2022\'s — and both on the totals',
    same(ao, { cost: '$32,250', entries: '3', subs: ['now Complete', AO_LINE] })
    && same(om, { cost: '$18,000', entries: '2', subs: ['now Complete', OM_LINE] })
    && same(aoT && aoT.subs, ['now Complete', AO_LINE]) && same(omT && omT.subs, ['now Complete', OM_LINE]),
    JSON.stringify([ao, om, aoT && aoT.subs, omT && omT.subs]));
  const how26 = (r.tips.get('cost|2026|total') || {}).how || '', how22 = (r.tips.get('cost|2022|done') || {}).how || '';
  ok('  2026\'s row says what it leaves out, naming the job — "Left out: ' + OM_AWAY_NOTE('2026') + '." — and 2022\'s, '
     + 'which holds them, that it counts "each daily entry dated in 2022 or counted in it by Set years"',
    how26.endsWith(` Left out: ${OM_AWAY_NOTE('2026')}.`)
    && how22.startsWith('Each daily entry dated in 2022 or counted in it by Set years on a job now completed, ') && !/Left out/.test(how22),
    JSON.stringify([how26, how22]));
  const rf26 = jobRow(r.tips.get('cost|2026|done'), 'Ridge Fields');
  ok('(control)   Ridge Fields, finished 09/30/2022 with an entry before and one after, keeps both on their dates: '
     + '$7,800 in 2022, $2,400 in 2026', rf && rf.cost === '$7,800' && rf.entries === '1'
    && rf26 && rf26.cost === '$2,400' && rf26.entries === '1', JSON.stringify([rf, rf26]));
  const vt25 = jobRow(r.tips.get('cost|2025|ip'), 'Valley Turf'), vt26 = jobRow(r.tips.get('cost|2026|ip'), 'Valley Turf');
  ok('(control)   Valley Turf, in progress since 04/01/2024 with every entry after its start, keeps them on their '
     + 'dates: $11,000 in 2025, $6,500 in 2026', vt25 && vt25.cost === '$11,000' && vt26 && vt26.cost === '$6,500',
    JSON.stringify([vt25, vt26]));
  const doneActual = await shownOf(page, 'done|*|actual');
  ok('(control)   under All years every entry counts once — $77,950 booked, 4 jobs over 9 entries — and Completed\'s '
     + 'Actual Cost is still On Completed Jobs ($60,450)',
    tileOf(card, 'total').value === '$77,950' && tileOf(card, 'jobs').value === '4' && tileOf(card, 'jobs').sub === '9 entries'
    && doneActual === '$60,450' && tileOf(card, 'done').value === doneActual,
    `${tileOf(card, 'total').value}, ${tileOf(card, 'jobs').value} · ${tileOf(card, 'jobs').sub}; ${doneActual} / ${tileOf(card, 'done').value}`);

  // ── The whole of 2023, the year Archive Oval finished in ──
  let picked = await choose(page, LP.y23);
  exp  = expectedCard(LATE, LP.y23, o);
  card = await readCard(page);
  ok('the whole of 2023, the year Archive Oval finished in: none of its entries, which count where they are dated — '
     + '"No daily entries dated in 2023." — and a note: "' + AO_GONE('2023') + '"',
    picked && card && card.empty === 'No daily entries dated in 2023.' && card.empty === exp.empty && !card.rows.length
    && card.note === AO_GONE('2023') && !noteDiff(card, exp),
    JSON.stringify([picked, card && card.empty]) + ' ' + (noteDiff(card, exp) || (card && card.note)));

  // ── Q2 2023 ──
  picked = await choose(page, LP.q223);
  exp  = expectedCard(LATE, LP.q223, o);
  card = await readCard(page);
  ok('Q2 2023, the quarter it finished in: none of its entries, and the note says so of Q2 2023: "' + AO_GONE('Q2 2023') + '"',
    picked && card && card.empty === exp.empty && !card.rows.length && card.note === AO_GONE('Q2 2023') && !noteDiff(card, exp),
    JSON.stringify([picked, card && card.empty]) + ' ' + (noteDiff(card, exp) || (card && card.note)));

  // ── The whole of 2022 ──
  picked = await choose(page, LP.y22);
  exp  = expectedCard(LATE, LP.y22, o);
  card = await readCard(page);
  const NOT_SET_22 = 'The "2022, month not set" row holds 2 entries ($18,000) on a job filed under 2022 with Set years.';
  ok('the whole of 2022: Ridge Fields\' entry in May, Old Mill Courts\' 2 entries ($18,000) in "2022, month not set", '
     + 'and a note on what that row holds: "' + NOT_SET_22 + '"',
    picked && same(labels(card), ['May 2022', '2022, month not set']) && !rowsDiff(card, exp) && !tilesDiff(card, exp)
    && card.note === NOT_SET_22 && !noteDiff(card, exp), rowsDiff(card, exp) || tilesDiff(card, exp) || noteDiff(card, exp));
  r = await checkTips(page, card, exp);
  tipsOk('  every figure\'s breakdown lists exactly its jobs and adds up to it', r);

  // ── Q2 2022: a quarter of the year Old Mill Courts is filed under ──
  picked = await choose(page, LP.q222);
  exp  = expectedCard(LATE, LP.q222, o);
  card = await readCard(page);
  const OUT_Q2 = '2 entries ($18,000) counted in 2022 have no month (2 entries on a job filed under 2022 with Set years), '
    + 'so they are not in Q2 2022.';
  ok('Q2 2022: Ridge Fields\' May entry alone; Old Mill Courts\' entries, counted in 2022 with no month, are left out, '
     + 'the note saying why: "' + OUT_Q2 + '"',
    picked && same(labels(card), ['May 2022']) && !rowsDiff(card, exp) && !tilesDiff(card, exp)
    && card.note === OUT_Q2 && !noteDiff(card, exp), rowsDiff(card, exp) || tilesDiff(card, exp) || noteDiff(card, exp) || (card && card.note));

  // ── November 2026, the month every entry here was keyed in ──
  picked = await choose(page, LP.nov);
  exp  = expectedCard(LATE, LP.nov, o);
  card = await readCard(page);
  ok('November 2026, the month the entries are dated in: Archive Oval\'s 3 ($32,250) count in it with Ridge Fields\' '
     + '$2,400 and Valley Turf\'s $6,500 ($41,150, 3 jobs); Old Mill Courts\', filed under 2022, are left out',
    picked && same(labels(card), ['Nov 2026']) && !rowsDiff(card, exp) && !tilesDiff(card, exp)
    && tileOf(card, 'total').value === '$41,150' && tileOf(card, 'jobs').value === '3',
    rowsDiff(card, exp) || tilesDiff(card, exp) || JSON.stringify(labels(card)));
  ok('  the notes name the job filed under 2022 — "' + OM_AWAY_NOTE('November 2026') + ', with no month." — and Archive Oval',
    card && card.note === `${OM_AWAY_NOTE('November 2026')}, with no month. ${AO_NOTE}` && !noteDiff(card, exp),
    noteDiff(card, exp) || (card && card.note));
  r = await checkTips(page, card, exp);
  tipsOk('  every figure\'s breakdown lists exactly its jobs and adds up to it', r);
  const howNov = (r.tips.get('cost|*|total') || {}).how || '', howRow = (r.tips.get('cost|2026-11|total') || {}).how || '';
  const howIp = (r.tips.get('cost|*|ip') || {}).how || '';
  ok('  its Cost Booked breakdown and November\'s row say what they leave out, naming the job: "Left out: '
     + OM_AWAY_NOTE('November 2026') + '." and "… dated in Nov 2026 …" — On Jobs In Progress, with no such entry, says '
     + 'nothing of them',
    howNov.endsWith(` Left out: ${OM_AWAY_NOTE('November 2026')}.`) && howRow.endsWith(` Left out: ${OM_AWAY_NOTE('Nov 2026')}.`)
    && Boolean(howIp) && !/Left out/.test(howIp), JSON.stringify([howNov, howRow, howIp]));

  // ── Q4 2026, and the whole of 2026: the same entries, the same notes ──
  for (const [p, w] of [[LP.q426, 'Q4 2026'], [LP.y26, '2026']]) {
    picked = await choose(page, p);
    exp  = expectedCard(LATE, p, o);
    card = await readCard(page);
    ok(`${w}: November's row alone, and the same notes, of ${w}, naming the job: "${OM_AWAY_NOTE(w)}, with no month." and Archive Oval`,
      picked && same(labels(card), ['Nov 2026']) && !rowsDiff(card, exp)
      && card.note === `${OM_AWAY_NOTE(w)}, with no month. ${AO_NOTE}` && !noteDiff(card, exp),
      rowsDiff(card, exp) || noteDiff(card, exp) || (card && card.note));
  }

  ok('(control) no page errors', !errors.length, errors.join(' | '));
  await ctx.close();
}

// ── The slipped book: Projected Completions never moved ────────────────────
async function runSlipped(browser, cfg, acc) {
  say(`\n${cfg.file} · a job pushed to the next season, its Projected Completion never moved`);
  const { ctx, page, errors } = await openPage(browser, cfg, { book: SLIPPED });
  const o = { today: await todayOf(page) };
  const tipsOk = tipsOkFor(acc);
  const SR_LINE = 'every entry dated after its Projected Completion 10/31/2025';
  const BR_LINE = 'every entry dated after its Projected Completion 06/30/2025';
  const SR_IN = (n, c) => `Includes ${n} (${c}) on Seneca Ridge Fields dated in a later year than its Projected Completion 10/31/2025: every entry on that completed job is dated after the year it finished.`;
  const SR_GONE = w => `Seneca Ridge Fields finished in ${w} by its Projected Completion 10/31/2025, but its 6 entries ($64,000) are dated after ${w} and count where they are dated.`;
  const BR_IN = (n, c) => `Includes ${n} (${c}) on Burrell Rec Fields dated in a later month than its Projected Completion 06/30/2025: every entry on that completed job is dated after it.`;
  // Seneca Ridge Fields alone: every entry after 2025, the year it finished.
  const SR_TAIL = TAIL_THE('2025');

  // ── All years ──
  let exp  = expectedCard(SLIPPED, SP.all, o);
  let card = await readCard(page);
  ok('a job pushed to the next season, its Projected Completion never moved — Seneca Ridge Fields, Complete, started '
     + '08/04/2025, due 10/31/2025, worked April to June 2026: under All years its 6 entries ($64,000) count in 2026, '
     + 'where they are dated, as worked out by hand',
    same(labels(card), ['2026', '2025']) && cellOf(card, '2026', 'done') === '$64,000' && !rowsDiff(card, exp) && !tilesDiff(card, exp),
    rowsDiff(card, exp) || tilesDiff(card, exp) || JSON.stringify(labels(card)));
  const ALL_NOTE = SR_IN('6 entries', '$64,000') + SR_TAIL;
  ok('  a note names it alone, "dated in a later year", every entry "dated after the year it finished", and offers Set '
     + 'years for 2025, the year it finished — not Burrell Rec Fields, due 06/30/2025, whose entries are dated in 2025, '
     + 'the row Completed counts it in: "' + ALL_NOTE + '"',
    card && card.note === ALL_NOTE && !noteDiff(card, exp), noteDiff(card, exp) || (card && card.note));
  let r = await checkTips(page, card, exp);
  tipsOk('  every figure\'s breakdown lists exactly the jobs behind it and adds up to it, an "every entry dated after" '
         + 'line under Seneca Ridge Fields\' name alone', r);
  const sr = jobRow(r.tips.get('cost|2026|done'), 'Seneca Ridge Fields'), srT = jobRow(r.tips.get('cost|*|done'), 'Seneca Ridge Fields');
  ok('  under its name in the breakdowns, on 2026\'s row and the totals: "' + SR_LINE + '"',
    same(sr, { cost: '$64,000', entries: '6', subs: ['now Complete', SR_LINE] }) && same(srT && srT.subs, ['now Complete', SR_LINE]),
    JSON.stringify([sr, srT]));
  const br = jobRow(r.tips.get('cost|2025|done'), 'Burrell Rec Fields'), brT = jobRow(r.tips.get('cost|*|done'), 'Burrell Rec Fields');
  ok('  and no "every entry dated after" line under Burrell Rec Fields\' name, on 2025\'s row or the totals: its '
     + 'entries are not named there',
    same(br, { cost: '$13,000', entries: '2', subs: ['now Complete'] }) && same(brT && brT.subs, ['now Complete']),
    JSON.stringify([br, brT]));
  const done25 = await shownOf(page, 'done|2025|jobs');
  // Its entries, every one dated after its Projected Completion, keep their
  // dates: its $64,000 counts in Completed's 2026, a row of cost alone.
  const done26sr = await shownOf(page, 'done|2026|jobs'), cost26sr = await shownOf(page, 'done|2026|actual');
  ok('(control) Completed counts it, and Burrell Rec Fields, in 2025, the year of their Projected Completions; its $64,000, '
     + 'dated 2026, counts in 2026, a row with no job in it',
    done25 === '2' && done26sr === '0' && cost26sr === '$64,000', `${done25}; 2026: ${done26sr} jobs, ${cost26sr}`);

  // ── 2026 ──
  let picked = await choose(page, SP.y26);
  exp  = expectedCard(SLIPPED, SP.y26, o);
  card = await readCard(page);
  ok('2026: its entries in the months they are dated in — April, May and June — and the note of its 6 entries: "'
     + SR_IN('6 entries', '$64,000') + SR_TAIL + '"',
    picked && same(labels(card), ['Jun 2026', 'May 2026', 'Apr 2026']) && !rowsDiff(card, exp)
    && card.note === SR_IN('6 entries', '$64,000') + SR_TAIL && !noteDiff(card, exp),
    rowsDiff(card, exp) || noteDiff(card, exp) || (card && card.note));

  // ── May 2026 ──
  picked = await choose(page, SP.may);
  exp  = expectedCard(SLIPPED, SP.may, o);
  card = await readCard(page);
  ok('May 2026 holds its May entries: Seneca Ridge Fields\' 2 ($25,200) beside Mars Area Multi\'s $4,500 ($29,700), '
     + 'and the note counts them: "' + SR_IN('2 entries', '$25,200') + '…"',
    picked && same(labels(card), ['May 2026']) && cellOf(card, '2026-05', 'done') === '$25,200' && !rowsDiff(card, exp)
    && !tilesDiff(card, exp) && card.note === SR_IN('2 entries', '$25,200') + SR_TAIL && !noteDiff(card, exp),
    rowsDiff(card, exp) || tilesDiff(card, exp) || noteDiff(card, exp) || (card && card.note));
  r = await checkTips(page, card, exp);
  tipsOk('  every figure\'s breakdown lists exactly its jobs and adds up to it', r);

  // ── The whole of 2025, the year it finished in ──
  picked = await choose(page, SP.y25);
  exp  = expectedCard(SLIPPED, SP.y25, o);
  card = await readCard(page);
  // One job Set years can file and one it cannot: each named.
  const SR_BR_TAIL = TAIL_ONE('Seneca Ridge Fields', '2025', 'Burrell Rec Fields');
  const Y25_NOTE = BR_IN('2 entries', '$13,000') + ' ' + SR_GONE('2025') + SR_BR_TAIL;
  ok('the whole of 2025, the year it finished in: none of its entries, which are dated in 2026 — only Burrell Rec '
     + 'Fields\', in September and October, "dated in a later month" than its June Projected Completion — and Set '
     + 'years offered for the one job it can file, by name, and the dates the work was done for the other, by name: "'
     + Y25_NOTE + '"',
    picked && same(labels(card), ['Oct 2025', 'Sep 2025']) && !rowsDiff(card, exp) && card.note === Y25_NOTE && !noteDiff(card, exp),
    rowsDiff(card, exp) || noteDiff(card, exp) || (card && card.note));

  // ── Q4 2025 ──
  picked = await choose(page, SP.q425);
  exp  = expectedCard(SLIPPED, SP.q425, o);
  card = await readCard(page);
  const Q4_NOTE = BR_IN('1 entry', '$7,400') + ' ' + SR_GONE('Q4 2025') + SR_BR_TAIL;
  ok('Q4 2025, the quarter it finished in, alike, Set years named for Seneca Ridge Fields and the dates the work was '
     + 'done for Burrell Rec Fields, the job Set years cannot file: "' + Q4_NOTE + '"',
    picked && same(labels(card), ['Oct 2025']) && !rowsDiff(card, exp) && card.note === Q4_NOTE && !noteDiff(card, exp),
    rowsDiff(card, exp) || noteDiff(card, exp) || (card && card.note));
  r = await checkTips(page, card, exp);
  tipsOk('  every figure\'s breakdown lists exactly its jobs and adds up to it', r);

  // ── Q2 2025, the quarter Burrell Rec Fields finished in ──
  picked = await choose(page, SP.q225);
  exp  = expectedCard(SLIPPED, SP.q225, o);
  card = await readCard(page);
  const Q2_NOTE = 'Burrell Rec Fields finished in Q2 2025 by its Projected Completion 06/30/2025, but its 2 entries '
    + '($13,000) are dated after Q2 2025 and count where they are dated.' + TAIL_NONE;
  ok('Q2 2025, the quarter Burrell Rec Fields finished in: "No daily entries dated in Q2 2025." and, Set years being '
     + 'of no use — its entries are dated in 2025, the year it finished — history keyed in late sent to the dates the '
     + 'work was done: "' + Q2_NOTE + '"',
    picked && card && card.empty === 'No daily entries dated in Q2 2025.' && card.empty === exp.empty
    && card.note === Q2_NOTE && !noteDiff(card, exp),
    JSON.stringify([picked, card && card.empty]) + ' ' + (noteDiff(card, exp) || (card && card.note)));

  ok('(control) no page errors', !errors.length, errors.join(' | '));
  await ctx.close();
}

// ── The filed book: jobs filed under different years with Set years ───────
async function runFiled(browser, cfg, acc) {
  say(`\n${cfg.file} · jobs filed under different years with Set years`);
  const { ctx, page, errors } = await openPage(browser, cfg, { book: FILED });
  const o = { today: await todayOf(page) };
  const tipsOk = tipsOkFor(acc);
  const notes = [];   // every period's note, for the entry with no date
  const BC_LINE = 'filed under 2022 with Set years, every entry dated after it: counted in 2022, with no month';

  // ── All years ──
  let exp  = expectedCard(FILED, FP.all, o);
  let card = await readCard(page);
  notes.push(['All years', card && card.note]);
  ok('(control) two completed jobs filed under different years with Set years, their entries dated in 2025 and 2026: '
     + 'under All years Brush Creek Park\'s count in 2022 — its entry with no date that can be read with them, 4 entries, '
     + '$19,500, and no No date row — and Kiski Valley Fields\' in 2021',
    same(labels(card), ['2026', '2022', '2021']) && cellOf(card, '2022', 'done') === '$19,500' && !rowsDiff(card, exp)
    && !card.loose.length, rowsDiff(card, exp) || JSON.stringify(labels(card)));
  const ALL_NOTE = '4 entries ($22,000) dated in 2025 and 2026 count in 2021 and 2022, the years Brush Creek Park and Kiski Valley Fields are filed under with Set years.';
  ok('  the note lists both years they are dated in and both they count in, and names the 2 jobs: "' + ALL_NOTE + '"',
    card && card.note === ALL_NOTE && !noteDiff(card, exp), noteDiff(card, exp) || (card && card.note));
  let r = await checkTips(page, card, exp);
  tipsOk('  every figure\'s breakdown lists exactly the jobs behind it and adds up to it', r);
  const bc = jobRow(r.tips.get('cost|2022|done'), 'Brush Creek Park');
  const how26 = (r.tips.get('cost|2026|total') || {}).how || '', how22 = (r.tips.get('cost|2022|done') || {}).how || '';
  const LEFT_26 = ' Left out: 2 entries ($11,000) dated in 2026 count in 2021 and 2022, the years Brush Creek Park and Kiski Valley Fields are filed under with Set years.';
  ok('  2026\'s row says what it leaves out, naming the jobs — "' + LEFT_26.trim() + '" — and 2022\'s, which holds Brush Creek Park\'s 4 '
     + 'entries, that it counts "each daily entry dated in 2022 or counted in it by Set years", the job\'s line saying why',
    how26.endsWith(LEFT_26) && how22.startsWith('Each daily entry dated in 2022 or counted in it by Set years on a job now completed, ')
    && same(bc, { cost: '$19,500', entries: '4', subs: ['now Complete', BC_LINE] }), JSON.stringify([how26, how22, bc]));

  // ── 2026 ──
  let picked = await choose(page, FP.y26);
  exp  = expectedCard(FILED, FP.y26, o);
  card = await readCard(page);
  notes.push(['2026', card && card.note]);
  const Y26_NOTE = '2 entries ($11,000) dated in 2026 count in 2021 and 2022, the years Brush Creek Park and Kiski Valley Fields are filed under with Set years, with no month.';
  ok('2026: only Penn Trafford Rec\'s October entry counts, and the note names the 2 jobs: "' + Y26_NOTE + '"',
    picked && same(labels(card), ['Oct 2026']) && !rowsDiff(card, exp) && !tilesDiff(card, exp)
    && card.note === Y26_NOTE && !noteDiff(card, exp), rowsDiff(card, exp) || tilesDiff(card, exp) || noteDiff(card, exp) || (card && card.note));
  r = await checkTips(page, card, exp);
  // Penn Trafford Rec's entry alone: the same before only Set years moved money.
  tipsOk('(control)   every figure\'s breakdown lists exactly its jobs and adds up to it', r);
  const howTile = (r.tips.get('cost|*|total') || {}).how || '', howOct = (r.tips.get('cost|2026-10|total') || {}).how || '';
  const LEFT_OCT = ' Left out: 1 entry ($4,000) dated in Oct 2026 counts in 2021, the year Kiski Valley Fields is filed under with Set years.';
  ok('a breakdown of a period the filed jobs\' entries are dated in says what it leaves out, naming the jobs: 2026\'s Cost Booked tile, "'
     + LEFT_26.trim() + '", and October\'s row alike, "' + LEFT_OCT.trim() + '"',
    howTile === 'Each daily entry dated in 2026, costed as the job\'s Actual Cost is — its imported total where it has '
      + 'one, else its labor, equipment and material — added up by job.' + LEFT_26
    && howOct.endsWith(LEFT_OCT), JSON.stringify([howTile, howOct]));

  // ── October 2026: one entry on one job ──
  picked = await choose(page, FP.oct);
  exp  = expectedCard(FILED, FP.oct, o);
  card = await readCard(page);
  notes.push(['October 2026', card && card.note]);
  const OCT_NOTE = '1 entry ($4,000) dated in October 2026 counts in 2021, the year Kiski Valley Fields is filed under with Set years, with no month.';
  ok('October 2026, one entry on one job, the job named: "' + OCT_NOTE + '"',
    picked && same(labels(card), ['Oct 2026']) && !rowsDiff(card, exp) && card.note === OCT_NOTE && !noteDiff(card, exp),
    rowsDiff(card, exp) || noteDiff(card, exp) || (card && card.note));

  // ── The whole of 2025: two entries on one job ──
  picked = await choose(page, FP.y25);
  exp  = expectedCard(FILED, FP.y25, o);
  card = await readCard(page);
  notes.push(['2025', card && card.note]);
  const Y25_NOTE = '2 entries ($11,000) dated in 2025 count in 2022, the year Brush Creek Park is filed under with Set years, with no month.';
  ok('the whole of 2025, two entries on one job, the job named: "No cost counts in 2025." and "' + Y25_NOTE + '"',
    picked && card && card.empty === 'No cost counts in 2025.' && card.empty === exp.empty && card.note === Y25_NOTE
    && !noteDiff(card, exp), JSON.stringify([picked, card && card.empty]) + ' ' + (noteDiff(card, exp) || (card && card.note)));

  // ── The whole of 2022, the year Brush Creek Park is filed under ──
  picked = await choose(page, FP.y22);
  exp  = expectedCard(FILED, FP.y22, o);
  card = await readCard(page);
  notes.push(['2022', card && card.note]);
  const Y22_NOTE = 'The "2022, month not set" row holds 4 entries ($19,500) on a job filed under 2022 with Set years.';
  ok('the whole of 2022: Brush Creek Park\'s 4 entries, the one with no date among them, in "2022, month not set", and '
     + 'the note: "' + Y22_NOTE + '"',
    picked && same(labels(card), ['2022, month not set']) && cellOf(card, '2022-?', 'done') === '$19,500'
    && !rowsDiff(card, exp) && card.note === Y22_NOTE && !noteDiff(card, exp),
    rowsDiff(card, exp) || noteDiff(card, exp) || (card && card.note));
  r = await checkTips(page, card, exp);
  tipsOk('  every figure\'s breakdown lists exactly its jobs and adds up to it', r);

  // ── Q2 2022 ──
  picked = await choose(page, FP.q222);
  exp  = expectedCard(FILED, FP.q222, o);
  card = await readCard(page);
  notes.push(['Q2 2022', card && card.note]);
  const Q2_NOTE = '4 entries ($19,500) counted in 2022 have no month (4 entries on a job filed under 2022 with Set years), so they are not in Q2 2022.';
  ok('Q2 2022: the entry with no date is among the job\'s entries counted in 2022 with no month — "' + Q2_NOTE + '"',
    picked && card && card.empty === 'No daily entries dated in Q2 2022.' && card.note === Q2_NOTE && !noteDiff(card, exp),
    JSON.stringify([picked, card && card.empty]) + ' ' + (noteDiff(card, exp) || (card && card.note)));
  const undated = notes.filter(([, n]) => /carr(y|ies) no date/.test(n || ''));
  ok('no period says an entry carries no date that can be read — All years, 2026, October 2026, 2025, 2022, Q2 2022: '
     + 'the one on Brush Creek Park goes with its job', notes.length === 6 && !undated.length,
    undated.map(([w, n]) => `${w}: ${n}`).join(' | '));

  ok('(control) no page errors', !errors.length, errors.join(' | '));
  await ctx.close();
}

// ── The gate book: no entry moves before the job's older rows are in ───────
async function runGate(browser, cfg) {
  say(`\n${cfg.file} · before the older rows are in`);
  // The page's own figures, as it drew them: every row it holds, and the
  // note, before and after the older rows' read answers.
  const held = await openPage(browser, cfg, { book: GATE, backfill: 'hold', recent: gateRecent });
  const today = await todayOf(held.page);
  let exp  = expectedCard(GATE_RECENT, LP.all, { today, held: true });
  let card = await readCard(held.page);
  const rowsIn = await held.page.evaluate(() => getAllDailyRows().length);
  ok('with the older rows still on their way, Old Mill Courts — filed under 2022 with Set years — keeps its 2 entries '
     + '($18,000) on their dates: 2026\'s row holds them with Archive Oval\'s, Ridge Fields\' and Valley Turf\'s '
     + '(4 jobs, $59,150), as worked out by hand',
    held.out && rowsIn === GATE_RECENT.entries.length && same(labels(card), ['2026']) && cellOf(card, '2026', 'total') === '$59,150'
    && !rowsDiff(card, exp), `${rowsIn} rows in; ` + (rowsDiff(card, exp) || JSON.stringify(labels(card))));
  ok('  and no note: none counts in another year, and no job is named for entries dated after its Projected Completion — '
     + 'not Archive Oval, nor Ridge Fields, whose entry from before it finished is among the rows still on their way',
    card && card.note === null && !noteDiff(card, exp), card && card.note);
  const t0 = await tipOf(held.page, 'cost|*|done');
  ok('  nor under their names in the breakdown: each job just "now Complete"',
    t0 && t0.rows.length === 3 && t0.subs.every(s => same(s, ['now Complete'])), JSON.stringify(t0 && t0.subs));
  held.fill.release.open();
  await held.page.evaluate(() => _drBackfillDone);
  await held.page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
  exp  = expectedCard(GATE, LP.all, { today });
  card = await readCard(held.page);
  ok('once the older rows land the page draws again by itself: Old Mill Courts\' entries count in 2022, the year it is '
     + 'filed under, beside Ridge Fields\' 2022 entry, as worked out by hand',
    same(labels(card), ['2026', '2025', '2022']) && cellOf(card, '2022', 'done') === '$25,800' && !rowsDiff(card, exp),
    rowsDiff(card, exp) || JSON.stringify(labels(card)));
  ok('  and the notes show: "' + OM_AWAY_NOTE('2026') + '.", and Archive Oval named — not Ridge Fields, its 2022 entry in hand',
    card && card.note === `${OM_AWAY_NOTE('2026')}. ${AO_NOTE}` && !noteDiff(card, exp), noteDiff(card, exp) || (card && card.note));
  const errs = held.errors.slice();
  await held.ctx.close();

  // The older rows' read answering 500 on its first page: the history does
  // not come, and the line over the cards says why, until the page, trying
  // again by itself, has read it. The read used to take a failed page for one
  // with no rows, and the history for in hand; then, never to read it again.
  // The page's try again is held at the stub until the page as it stood has
  // been read.
  const retry = heldRetry();
  const failed = await openPage(browser, cfg, { book: GATE, backfill: 500, recent: gateRecent, serve: retry.serve });
  await failed.fill.answered.p;
  await failed.page.evaluate(() => _drBackfillDone);
  await frames(failed.page);
  exp = expectedCard(GATE_RECENT, LP.all, { today, held: true, left: true });
  const after500 = await readCard(failed.page), line500 = await readLine(failed.page);
  const nov = await choose(failed.page, LP.nov);
  const novCard = await readCard(failed.page), novLine = await readLine(failed.page);
  const novExp = expectedCard(GATE_RECENT, LP.nov, { today, held: true, left: true });
  const back = await choose(failed.page, LP.all);
  const again = await readCard(failed.page), backLine = await readLine(failed.page);
  ok('with the older rows\' read answering 500 on its first page, the history does not come yet: Old Mill Courts\' '
     + 'entries stay on their dates, in 2026, no job is named, and one line over the cards, first in the stack, says '
     + 'why — "' + GATE_LINE + '": Old Mill Courts, its entries in hand all dated after 2022, counting them on their '
     + 'own dates "for now", not "until they are" — Cost Booked\'s note pointing to it, "' + POINTER + '", and saying '
     + 'no more of it, right after, and once November 2026 and All years are chosen on the pickers',
    failed.out && !rowsDiff(after500, exp) && !noteDiff(after500, exp) && !lineDiff(line500, GATE_LINE)
    && nov && !rowsDiff(novCard, novExp) && !noteDiff(novCard, novExp) && !lineDiff(novLine, GATE_LINE)
    && back && !rowsDiff(again, exp) && !noteDiff(again, exp) && !lineDiff(backLine, GATE_LINE),
    (rowsDiff(after500, exp) || noteDiff(after500, exp) || lineDiff(line500, GATE_LINE))
    + (nov ? ` | Nov 2026: ${rowsDiff(novCard, novExp) || noteDiff(novCard, novExp) || lineDiff(novLine, GATE_LINE)}` : ' | Nov 2026 not chosen')
    + ` | All years again: ${lineDiff(backLine, GATE_LINE)}`);
  // The page's try again, let through: it answers with every row.
  const asked = await Promise.race([retry.asked.p.then(() => true), sleep(12000).then(() => false)]);
  retry.release.open();
  const inHand = asked && await landed(failed.page);
  const gap = asked ? readOf(failed.reads, 1, 3).at - readOf(failed.reads, 1, 2).at : null;
  const lexp = expectedCard(GATE, LP.all, { today });
  const after = await readCard(failed.page), afterLine = await readLine(failed.page);
  ok('  and about 2 s after it failed the page reads the rows again by itself — no reload, no click — and, that read '
     + 'answering, the history lands: Old Mill Courts\' entries count in 2022, Archive Oval is named and the line over '
     + 'the cards is gone, as worked out by hand',
    asked && inHand && gap >= 1900 && gap <= 6000 && failed.reads.recent === 1 && !rowsDiff(after, lexp)
    && Boolean(after) && after.note === `${OM_AWAY_NOTE('2026')}. ${AO_NOTE}` && !noteDiff(after, lexp) && !lineDiff(afterLine, null),
    `tried again: ${asked}${asked ? `, ${gap} ms after it failed` : ''}; 90-day reads: ${failed.reads.recent}; `
    + (rowsDiff(after, lexp) || noteDiff(after, lexp) || lineDiff(afterLine, null)));
  errs.push(...failed.errors);
  await failed.ctx.close();
  ok('(control) no page errors', !errs.length, errs.join(' | '));
}

// ── The paged book: the older rows' read, page by page ─────────────────────
// The gate book, five rows a page in job order: the first page Archive Oval's
// and Old Mill Courts' entries, saying there are more; the second, at offset
// 5, Ridge Fields' (its 2022 entry among them) and Valley Turf's (its 2025
// one).
async function runPaged(browser, cfg) {
  say(`\n${cfg.file} · the older rows' read, page by page`);
  const errs = [];
  for (const [then, what] of [[500, 'the second page answering 500'], ['drop', 'the second page\'s connection dropped']]) {
    // The page's try again is held at the stub until the page as it stood
    // after the failure has been read.
    const retry = heldRetry();
    const pg = await openPage(browser, cfg, { book: GATE, recent: gateRecent, paged: { size: 5, then }, serve: retry.serve });
    // On to the second page, or done with the first as the whole history.
    const asked2 = await Promise.race([pg.fill.page2.p.then(() => true),
      pg.page.evaluate(() => _drBackfillDone).then(() => false, () => false)]);
    await pg.page.evaluate(() => _drBackfillDone);
    await frames(pg.page);
    const today = await todayOf(pg.page);
    const exp = expectedCard(GATE_RECENT, LP.all, { today, held: true, left: true });
    const novExp = expectedCard(GATE_RECENT, LP.nov, { today, held: true, left: true });
    const first = await readCard(pg.page), firstLine = await readLine(pg.page);
    // Drawn again on the pickers meanwhile.
    const nov = await choose(pg.page, LP.nov);
    const novCard = await readCard(pg.page), novLine = await readLine(pg.page);
    const back = await choose(pg.page, LP.all);
    const later = await readCard(pg.page), laterLine = await readLine(pg.page);
    if (then === 500) {
      ok('the older rows\' read is read page by page: its first page saying there are more, the page asks for the '
         + 'second, at offset 5', pg.out && asked2 && pg.reads.log.some(x => x.round === 1 && x.offset === 5),
        JSON.stringify(pg.reads.log));
    }
    ok(`with ${what}, the history does not come yet: Old Mill Courts' entries stay on their dates, in 2026, no job is `
       + 'named — not Ridge Fields either, its 2022 entry on the page that failed — and the line over the cards, first '
       + 'in the stack, says the older entries could not be loaded yet, Old Mill Courts counting its entries on their own '
       + 'dates "for now", Cost Booked\'s note pointing to it and saying no more, as the page drew itself and once '
       + 'November 2026 and All years are chosen',
      pg.out && !rowsDiff(first, exp) && !noteDiff(first, exp) && !lineDiff(firstLine, GATE_LINE)
      && nov && !rowsDiff(novCard, novExp) && !noteDiff(novCard, novExp) && !lineDiff(novLine, GATE_LINE)
      && back && !rowsDiff(later, exp) && !noteDiff(later, exp) && !lineDiff(laterLine, GATE_LINE),
      (rowsDiff(first, exp) || noteDiff(first, exp) || lineDiff(firstLine, GATE_LINE))
      + (nov ? ` | Nov 2026: ${rowsDiff(novCard, novExp) || noteDiff(novCard, novExp) || lineDiff(novLine, GATE_LINE)}` : ' | Nov 2026 not chosen')
      + ` | later: ${rowsDiff(later, exp) || noteDiff(later, exp) || lineDiff(laterLine, GATE_LINE)}`);
    // The page's try again, let through: every page answers.
    const asked = await Promise.race([retry.asked.p.then(() => true), sleep(12000).then(() => false)]);
    retry.release.open();
    const inHand = asked && await landed(pg.page);
    const failedAt = readOf(pg.reads, 1, 2, 5);
    const gap = asked && failedAt ? readOf(pg.reads, 1, 3).at - failedAt.at : null;
    const lexp = expectedCard(GATE, LP.all, { today });
    const card = await readCard(pg.page), line = await readLine(pg.page);
    ok(`  and once a try works the history lands: about 2 s after ${then === 500 ? 'that page failed' : 'the connection dropped'} `
       + 'the page reads every page again by itself, with no reload, and Old Mill Courts\' entries move to 2022 beside '
       + 'Ridge Fields\' 2022 entry, Archive Oval named — not Ridge Fields — and the line over the cards gone',
      asked && inHand && gap >= 1900 && gap <= 6000 && pg.reads.recent === 1 && Boolean(readOf(pg.reads, 1, 3, 5))
      && !rowsDiff(card, lexp) && Boolean(card) && card.note === `${OM_AWAY_NOTE('2026')}. ${AO_NOTE}` && !noteDiff(card, lexp)
      && !lineDiff(line, null),
      `tried again: ${asked}${asked ? `, ${gap} ms after it failed` : ''}; 90-day reads: ${pg.reads.recent}; `
      + (rowsDiff(card, lexp) || noteDiff(card, lexp) || lineDiff(line, null)));
    errs.push(...pg.errors);
    await pg.ctx.close();
  }
  // Both pages answering.
  const two = await openPage(browser, cfg, { book: GATE, recent: gateRecent, paged: { size: 5, then: 'rows' } });
  const asked2 = await Promise.race([two.fill.page2.p.then(() => true),
    two.page.evaluate(() => _drBackfillDone).then(() => false, () => false)]);
  await two.page.evaluate(() => _drBackfillDone);
  await frames(two.page);
  const today = await todayOf(two.page);
  const exp = expectedCard(GATE, LP.all, { today });
  const card = await readCard(two.page);
  ok('with both pages answering — the first saying there are more, the second not — the second page\'s rows are in the '
     + 'figures, Valley Turf\'s July 2025 entry ($11,000) in 2025 and Ridge Fields\' May 2022 one ($7,800) in 2022, and '
     + 'Old Mill Courts\' entries move to 2022 beside it ($25,800), as worked out by hand',
    two.out && asked2 && same(labels(card), ['2026', '2025', '2022']) && cellOf(card, '2025', 'ip') === '$11,000'
    && cellOf(card, '2022', 'done') === '$25,800' && !rowsDiff(card, exp),
    `second page asked: ${asked2}; ` + (rowsDiff(card, exp) || JSON.stringify(labels(card))));
  ok('  and the notes show, Archive Oval named and not Ridge Fields, its 2022 entry in hand: "' + OM_AWAY_NOTE('2026')
     + '. ' + AO_NOTE + '"', card && card.note === `${OM_AWAY_NOTE('2026')}. ${AO_NOTE}` && !noteDiff(card, exp),
    noteDiff(card, exp) || (card && card.note));
  errs.push(...two.errors);
  await two.ctx.close();
  ok('(control) no page errors', !errs.length, errs.join(' | '));
}

// ── The poll book: a poll's reload, with its older rows' read held ─────────
// The rows are dated from the page's own today: the 90-day window is the
// page's. A colleague saves a job — the index's stamp moves — and the tab is
// shown again: the page polls, reloads the jobs, and that reload's older
// rows' read is held. Every draw of Cost Booked is recorded meanwhile.
async function runPoll(browser, cfg) {
  say(`\n${cfg.file} · a poll's reload, with its older rows' read held`);
  const D = await browserDays(browser, [5, 10, 19, 20, 60, 90, 150]);
  const POLL = pollBook(n => D[n]);
  // Hilltop Courts' entry from 150 days back alone is outside the 90-day read.
  if (POLL.entries.filter(e => e[1] < D[90]).length !== 1) throw new Error('the poll book: one entry is to be older than 90 days');
  const index = { ts: 1000 };
  const held = { round: 0, asked: deferred(), release: deferred() };
  const pg = await openPage(browser, cfg, { book: POLL, index, serve: read => {
    if (!held.round || read.round !== held.round || read.n !== 2) return null;
    held.asked.open();
    return { hold: held.release.p };
  } });
  const { page } = pg;
  const today = await todayOf(page);
  let exp  = expectedCard(POLL, LP.all, { today });
  let card = await readCard(page);
  ok('(control) before the poll: Keyed In Field\'s 2 entries ($40,000) count in 2023, the year it is filed under, and '
     + 'Hilltop Courts\' 2 ($15,000), the one from 150 days back among them, in 2022, as worked out by hand',
    !rowsDiff(card, exp) && cellOf(card, '2023', 'done') === '$40,000' && cellOf(card, '2022', 'done') === '$15,000',
    rowsDiff(card, exp) || JSON.stringify(card && card.rows.map(r => r.map(c => c.text))));
  // Every draw of the card from here: each row's Completed figure, and whether
  // the jobs drawn are the reload's.
  await page.evaluate(() => {
    window.__cbDraws = [];
    const before = new WeakSet(projectsList);
    const rec = () => {
      const c = [...document.querySelectorAll('#home-content .stage-stack > .stage-card')]
        .find(x => (x.querySelector('.stage-name') || {}).textContent === 'Cost Booked');
      const done = {};
      if (c) c.querySelectorAll('td[data-sb$="|done"]').forEach(td => { done[td.dataset.sb.split('|')[1]] = td.textContent.trim(); });
      const fresh = projectsList.length > 0 && !projectsList.some(p => before.has(p));
      const s = JSON.stringify(done) + fresh;
      const last = window.__cbDraws[window.__cbDraws.length - 1];
      if (!last || last.s !== s) window.__cbDraws.push({ s, done, fresh });
    };
    new MutationObserver(rec).observe(document.getElementById('home-content'), { childList: true, subtree: true, characterData: true });
    rec();
  });
  // A colleague saves a job, and the tab is shown again.
  held.round = pg.reads.recent + 1;
  index.ts += 7;
  await page.evaluate(() => {
    if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const reloaded = await Promise.race([held.asked.p.then(() => true), sleep(30000).then(() => false)]);
  await page.waitForFunction(() => window.__cbDraws.some(d => d.fresh), null, { timeout: 15000 }).catch(() => {});
  await frames(page);
  ok('(control) setup: the tab shown again, the page polls, finds the index\'s new stamp and reloads the jobs — a new '
     + 'read of the last 90 days, the reload\'s older rows\' read held — and draws them',
    reloaded && pg.reads.recent === held.round && (await page.evaluate(() => window.__cbDraws.some(d => d.fresh))),
    JSON.stringify(pg.reads.log));
  // While held: Hilltop Courts waits, its older entry still to come.
  const during = await readCard(page);
  const recentYear = D[10].slice(0, 4);
  const hc = jobRow(await tipOf(page, `cost|${recentYear}|done`), 'Hilltop Courts');
  ok('(control) while the reload\'s older rows are held, Hilltop Courts waits: its entry from 150 days back is gone and '
     + 'its recent one ($3,000) counts on its date, in ' + recentYear + ' — nothing in 2022, no Set years line under its name',
    during && cellOf(during, '2022', 'done') === null && same(hc, { cost: '$3,000', entries: '1', subs: ['now Complete'] }),
    JSON.stringify([during && during.rows.map(r => r.map(c => c.text)), hc]));
  held.release.open();
  await page.evaluate(() => _drBackfillDone);
  await frames(page);
  exp  = expectedCard(POLL, LP.all, { today });
  card = await readCard(page);
  ok('(control) once the held read answers, Hilltop Courts moves: both its entries ($15,000) count in 2022 again, as '
     + 'worked out by hand', !rowsDiff(card, exp) && cellOf(card, '2022', 'done') === '$15,000',
    rowsDiff(card, exp) || JSON.stringify(card && card.rows.map(r => r.map(c => c.text))));
  const draws = await page.evaluate(() => window.__cbDraws);
  // Keyed In Field's money ($25,000 and $15,000) in any row but 2023: no other
  // completed job puts $15,000 in a row outside 2022.
  const flipped = draws.filter(d => Object.entries(d.done).some(([k, v]) => k !== '2023' && k !== '2022' && (num(v) || 0) >= 15000));
  ok('Keyed In Field, filed under 2023 with every entry within the last 90 days, never shows its money in the year its '
     + 'entries are dated in: in every draw of the card through the reload, 2023 holds its $40,000',
    reloaded && draws.length > 1 && !flipped.length && draws.every(d => d.done['2023'] === '$40,000'),
    `${draws.length} draws: ` + draws.map(d => JSON.stringify(d.done) + (d.fresh ? ' (reloaded)' : '')).join(' → '));
  ok('(control) no page errors', !pg.errors.length, pg.errors.join(' | '));
  await pg.ctx.close();
}

// ── Side by side ────────────────────────────────────────────────────────────
// Runs books side by side on one page's turn, each in browser contexts of its
// own, their lines printed in the order given; one that stops short is a
// failure, and the others carry on.
async function sideBySide(...runs) {
  const bufs = runs.map(() => []);
  const done = await Promise.allSettled(runs.map((run, i) => lines.run(bufs[i], run)));
  done.forEach((d, i) => {
    bufs[i].forEach(l => say(l));
    if (d.status === 'rejected') {
      failed++;
      say(`  ✗ the checks stopped short — ${d.reason && d.reason.stack ? d.reason.stack : d.reason}`);
    }
  });
}

// ── The retry book: a backfill that fails is tried again ───────────────────
// Three pages side by side: the older rows' read answering 500 once, the
// page's next try answering (held at the stub until the page as it stood has
// been read); every try answering 500; and a poll's reload while a try is
// pending, the reload's own reads answering.
const RETRY_AWAY = '3 entries ($32,500) dated in 2026 count in 2023, the year Kensington Oval is filed under with Set years.';
async function runRetry(browser, cfg) {
  say(`\n${cfg.file} · a backfill that fails, tried again`);
  const errs = [];
  // Every try of the boot's backfill from the second on (the boot round's
  // 3rd read of every row and later) answering 500.
  const failing = read => (read.round === 1 && read.n >= 3 ? { status: 500 } : null);
  await sideBySide(
    async () => {
      const retry = heldRetry();
      const pg = await openPage(browser, cfg, { book: RETRY, recent: gateRecent, backfill: 500, serve: retry.serve });
      await pg.fill.answered.p;
      const shown = await lineComes(pg.page, RETRY_LINE, 10000);
      const today = await todayOf(pg.page);
      let exp  = expectedCard(RETRY_RECENT, RP.all, { today, held: true, left: true });
      let card = await readCard(pg.page), line = await readLine(pg.page);
      ok('a backfill that fails once — the older rows\' read answering 500 —: within a few seconds the line over the '
         + 'cards, first in the stack, reads "' + RETRY_LINE + '" — "for now", not "until they are" — Cost Booked\'s '
         + 'note pointing to it, "' + POINTER + '", and carrying no more of it, and Kensington Oval, filed under 2023 '
         + 'with Set years, has its 3 entries ($32,500) on their dates, in 2026, as worked out by hand',
        pg.out && shown && !lineDiff(line, RETRY_LINE) && Boolean(card) && card.note === POINTER && !noteDiff(card, exp)
        && !rowsDiff(card, exp) && cellOf(card, '2026', 'done') === '$32,500' && cellOf(card, '2023', 'done') === null,
        lineDiff(line, RETRY_LINE) || rowsDiff(card, exp) || noteDiff(card, exp));
      // The page's try again, let through: it answers with every row.
      const asked = await Promise.race([retry.asked.p.then(() => true), sleep(12000).then(() => false)]);
      retry.release.open();
      const inHand = asked && await landed(pg.page);
      const gap = asked ? readOf(pg.reads, 1, 3).at - readOf(pg.reads, 1, 2).at : null;
      exp  = expectedCard(RETRY, RP.all, { today });
      card = await readCard(pg.page); line = await readLine(pg.page);
      ok('  about 2 s later the page reads the rows again by itself — no reload, no click — and the history lands: '
         + 'Rostraver Athletic, finished in 2025, has its $52,000 in 2025, Kensington Oval\'s $32,500 has moved to 2023, '
         + 'the year it is filed under, and the note says so, the line over the cards gone: "' + RETRY_AWAY + '"',
        asked && inHand && gap >= 1900 && gap <= 6000 && pg.reads.recent === 1 && !rowsDiff(card, exp)
        && cellOf(card, '2025', 'done') === '$52,000' && cellOf(card, '2023', 'done') === '$32,500'
        && Boolean(card) && card.note === RETRY_AWAY && !noteDiff(card, exp) && !lineDiff(line, null),
        `tried again: ${asked}${asked ? `, ${gap} ms after it failed` : ''}; 90-day reads: ${pg.reads.recent}; `
        + (rowsDiff(card, exp) || noteDiff(card, exp) || lineDiff(line, null)));
      errs.push(...pg.errors);
      await pg.ctx.close();
    },
    async () => {
      const pg = await openPage(browser, cfg, { book: RETRY, recent: gateRecent, backfill: 500, serve: failing });
      await pg.fill.answered.p;
      const twice  = await until(() => Boolean(readOf(pg.reads, 1, 3)), 10000);
      const thrice = twice && await until(() => Boolean(readOf(pg.reads, 1, 4)), 15000);
      await frames(pg.page);
      const today = await todayOf(pg.page);
      const exp  = expectedCard(RETRY_RECENT, RP.all, { today, held: true, left: true });
      const card = await readCard(pg.page), line = await readLine(pg.page);
      const at = n => readOf(pg.reads, 1, n).at;
      const g1 = twice ? at(3) - at(2) : null, g2 = thrice ? at(4) - at(3) : null;
      const full = pg.reads.log.filter(x => x.round === 1 && x.n > 0).length;
      ok('a backfill that keeps failing keeps the line over the cards — Kensington Oval counting its entries on their '
         + 'own dates "for now" — Cost Booked\'s note pointing to it, and the entries on their dates, and is tried '
         + 'again by itself: about 2 s after it failed, then 5 s after that — 4 full reads by then, the orphan check\'s '
         + 'and three of the backfill\'s, each answered 500, and no reload',
        thrice && g1 >= 1900 && g1 <= 4500 && g2 >= 4900 && g2 <= 9000 && full === 4 && pg.reads.recent === 1
        && !lineDiff(line, RETRY_LINE) && Boolean(card) && card.note === POINTER && !noteDiff(card, exp) && !rowsDiff(card, exp),
        `tries ${g1 === null ? 'none' : g1 + ' ms'} and ${g2 === null ? 'none' : g2 + ' ms'} after the one before; `
        + `${full} full reads; ` + (lineDiff(line, RETRY_LINE) || rowsDiff(card, exp) || noteDiff(card, exp)));
      errs.push(...pg.errors);
      await pg.ctx.close();
    },
    async () => {
      const pg = await openPage(browser, cfg, { book: RETRY, recent: gateRecent, backfill: 500, serve: failing });
      await pg.fill.answered.p;
      // Tried again 2 s after it failed, and failed: the next try is 5 s off.
      const twice = await until(() => Boolean(readOf(pg.reads, 1, 3)), 10000);
      const t3 = twice ? readOf(pg.reads, 1, 3).at : Date.now();
      // A colleague saves a job and the tab is shown again: the page polls and
      // reloads the jobs, and the reload's own reads answer.
      await pollAfterSave(pg);
      const reloaded = await until(() => Boolean(readOf(pg.reads, 2, 2)), 15000);
      const inHand = reloaded && await landed(pg.page);
      // Past the time the old try was due, 5 s after the one that failed, and
      // a margin: nothing is to be read meanwhile.
      await sleep(Math.max(0, t3 + 7500 - Date.now()));
      const today = await todayOf(pg.page);
      const exp  = expectedCard(RETRY, RP.all, { today });
      const card = await readCard(pg.page), line = await readLine(pg.page);
      const own  = readOf(pg.reads, 2, 2);
      const more = own ? pg.reads.log.slice(pg.reads.log.indexOf(own) + 1) : [];
      ok('with a try again pending — the page tried again 2 s after the failure, failed again, and was to try 5 s later — '
         + 'a poll\'s reload reads the rows anew and its own backfill lands the history, the line over the cards gone; '
         + 'and the old tries stop: nothing is read after the reload\'s own reads, past the time the next was due',
        twice && reloaded && inHand && pg.reads.recent === 2 && !more.length && !rowsDiff(card, exp)
        && Boolean(card) && card.note === RETRY_AWAY && !noteDiff(card, exp) && !lineDiff(line, null),
        `tried again: ${twice}; reloaded: ${reloaded}; read after the reload's own: ${JSON.stringify(more)}; `
        + (rowsDiff(card, exp) || noteDiff(card, exp) || lineDiff(line, null)));
      errs.push(...pg.errors);
      await pg.ctx.close();
    });
  ok('(control) no page errors', !errs.length, errs.join(' | '));
}

// ── The season, hidden and untitled books: the two kinds named apart ───────
const SEASON_WARRANTY = 'Includes 4 entries ($17,100) on 4 completed jobs dated in a later year than their Projected '
  + 'Completion, every entry on each dated after the year it finished: Norwin Softball (Projected Completion '
  + '05/23/2025), Greensburg Salem Track (Projected Completion 09/27/2024), Derry Area Baseball (Projected Completion '
  + '06/30/2023) and 1 more.';
const SEASON_SLIPPED = 'Includes 5 entries ($108,000) on 2 completed jobs dated in a later month than their Projected '
  + 'Completion, every entry on each dated after it: Latrobe Elementary (Projected Completion 06/12/2026) and Unity '
  + 'Township Park (Projected Completion 07/02/2026).';
async function runSeason(browser, cfg) {
  say(`\n${cfg.file} · warranty visits and jobs that slipped, named apart`);
  const { ctx, page, errors } = await openPage(browser, cfg, { book: SEASON });
  const o = { today: await todayOf(page) };
  let exp  = expectedCard(SEASON, SN.all, o);
  let card = await readCard(page);
  const ALL_NOTE = SEASON_WARRANTY + TAIL_ALL;
  ok('under All years the four warranty jobs, finished 2022–2025 with only 2026 visits, are named, every entry "dated '
     + 'after the year it finished", three by name and 1 more, with Set years advice — not Latrobe Elementary and Unity '
     + 'Township Park, whose entries are in 2026, the row Completed counts them in: "' + ALL_NOTE + '"',
    !rowsDiff(card, exp) && Boolean(card) && card.note === ALL_NOTE && !noteDiff(card, exp),
    rowsDiff(card, exp) || noteDiff(card, exp));
  const NOTE = SEASON_SLIPPED + ' ' + SEASON_WARRANTY + TAIL_SOME;
  for (const [p, w] of [[SN.y26, '2026'], [SN.q326, 'Q3 2026']]) {
    const picked = await choose(page, p);
    exp  = expectedCard(SEASON, p, o);
    card = await readCard(page);
    ok(`${w}: Latrobe Elementary and Unity Township Park — due 06/12/2026 and 07/02/2026, worked in August and September, `
       + 'their Projected Completions never moved — are named in a sentence of their own, first, their entries costing '
       + 'more ($108,000), and the four warranty jobs in the other, three by name and 1 more: "' + NOTE + '"',
      picked && !rowsDiff(card, exp) && Boolean(card) && card.note === NOTE && !noteDiff(card, exp),
      rowsDiff(card, exp) || noteDiff(card, exp));
  }
  ok('(control) no page errors', !errors.length, errors.join(' | '));
  await ctx.close();
}

const HIDDEN_NOTE = 'Includes 3 entries ($7,500) on 3 completed jobs dated in a later year than their Projected Completion, '
  + 'every entry on each dated after it: Ligonier Valley Fields (Projected Completion 11/15/2025), Scottdale Courts '
  + '(Projected Completion 11/15/2025) and Southmoreland Sod (Projected Completion 11/15/2025). Includes 1 entry ($100) '
  + 'on Jeannette Infield dated in a later year than its Projected Completion 09/30/2023: every entry on that completed '
  + 'job is dated after the year it finished.' + TAIL_ONE('Jeannette Infield', '2023', 'the others');
async function runHidden(browser, cfg) {
  say(`\n${cfg.file} · the one job Set years can file, beside costlier ones it cannot`);
  const { ctx, page, errors } = await openPage(browser, cfg, { book: HIDDEN });
  const o = { today: await todayOf(page) };
  const picked = await choose(page, SN.y26);
  const exp  = expectedCard(HIDDEN, SN.y26, o);
  const card = await readCard(page);
  ok('2026: Jeannette Infield — finished 09/30/2023, its one entry ($100) keyed in on 03/01/2026, the one job Set years '
     + 'can file — is named in a sentence of its own, not left to "and 1 more" behind three jobs finished 11/15/2025 '
     + 'whose entries, in December and February, Set years cannot move, and named in the advice too ("Set years can '
     + 'file Jeannette Infield under 2023"): "' + HIDDEN_NOTE + '"',
    picked && !rowsDiff(card, exp) && Boolean(card) && card.note === HIDDEN_NOTE && !noteDiff(card, exp),
    rowsDiff(card, exp) || noteDiff(card, exp));
  const OTHERS = '; on the others, the entries need the dates the work was done; ';
  ok('(control)   with three jobs Set years cannot file, the advice sends them together to the dates the work was '
     + 'done: "' + OTHERS.slice(2, -2) + '"', picked && Boolean(card) && (card.note || '').includes(OTHERS), card && card.note);
  ok('(control) no page errors', !errors.length, errors.join(' | '));
  await ctx.close();
}

const UNTITLED_NOTE = 'Includes 3 entries ($9,000) on 2 completed jobs dated in a later year than their Projected '
  + 'Completion, every entry on each dated after the year it finished: Untitled Project (Projected Completion '
  + '06/30/2024) and Untitled Project (Projected Completion 09/30/2023).' + TAIL_ALL;
// The Set years panel's "Move ticked jobs to": the year its list shows (value,
// words, and whether that choice is one that can be chosen), whether it is
// the very list marked before (`__bulk`, not drawn anew) and has the focus,
// whether Move is disabled, how far the panel is scrolled and the status
// beside Done.
const moveState = page => page.evaluate(() => {
  const sel = document.getElementById('home-years-bulk-year');
  const btn = document.querySelector('#home-years-body .home-years-bulk button');
  const opt = sel && sel.selectedOptions[0];
  return { value: sel ? sel.value : null, shown: opt ? opt.textContent.trim() : null, choosable: Boolean(opt && !opt.disabled),
           same: Boolean(sel && sel.__bulk), focused: Boolean(sel && document.activeElement === sel),
           disabled: btn ? btn.disabled : null, scroll: (document.getElementById('home-years-body') || {}).scrollTop,
           status: ((document.getElementById('home-years-status') || {}).textContent || '').trim() };
});
// A job's row in the Set years panel, by its id: its box ticked or not, and
// each cell, a select read as the words it shows; null where it is not listed.
const yearsRowOf = (page, id) => page.evaluate(i => {
  const cb = document.querySelector(`#home-years-body tbody input[type="checkbox"][data-id="${i}"]`);
  const tr = cb && cb.closest('tr');
  return !tr ? null : { ticked: cb.checked, cells: [...tr.children].map(td => {
    const s = td.querySelector('select');
    return s ? (s.selectedOptions[0] ? s.selectedOptions[0].textContent.trim() : '') : td.textContent.replace(/\s+/g, ' ').trim();
  }) };
}, id);
// Chooses `value` in a select as a person does: its list opened by a click,
// ArrowDown to the option — past those that cannot be chosen — and Enter.
// Whether the select then shows `value`.
async function chooseInList(page, sel, value) {
  const downs = await page.evaluate(([s, v]) => {
    const el = document.querySelector(s);
    if (!el) return -1;
    const opts = [...el.options], at = opts.findIndex(x => x.value === v);
    return at <= el.selectedIndex ? -1 : opts.slice(el.selectedIndex + 1, at + 1).filter(x => !x.disabled).length;
  }, [sel, value]);
  if (downs < 0) return false;
  try {
    await page.locator(sel).click({ timeout: 5000 });
    for (let i = 0; i < downs; i++) await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
  } catch { return false; }
  return page.waitForFunction(([s, v]) => { const el = document.querySelector(s); return Boolean(el && el.value === v); },
    [sel, value], { timeout: 3000, polling: 50 }).then(() => true, () => false);
}
async function runUntitled(browser, cfg) {
  say(`\n${cfg.file} · two jobs with one name, and the Set years their note offers`);
  const pg = await openPage(browser, cfg, { book: UNTITLED });
  const { page } = pg;
  const o = { today: await todayOf(page) };
  const exp  = expectedCard(UNTITLED, RP.all, o);
  const card = await readCard(page);
  ok('two jobs with no name, both "Untitled Project" — finished 06/30/2024 and 09/30/2023, each with its history keyed '
     + 'in in 2026 — are told as two jobs: "a job under the year it finished", never "the job under 2024": "' + UNTITLED_NOTE + '"',
    !rowsDiff(card, exp) && Boolean(card) && card.note === UNTITLED_NOTE && !/the job under/.test(card.note)
    && !noteDiff(card, exp), rowsDiff(card, exp) || noteDiff(card, exp));
  const link = card && card.links.length === 1 ? card.links[0] : null;
  // A real click on the note's Set years, and the panel kept open: every step
  // from here a click or a key. Untitled Project, finished 06/30/2024 (u1),
  // ticked; 2024 chosen in "Move ticked jobs to", the list as it stands marked
  // first; Move; then the job ticked again and moved to 2024 again.
  const key = cfg.project + 'u1';
  const tick = () => page.locator('#home-years-body tbody input[type="checkbox"][data-id="u1"]').click({ timeout: 5000 });
  const move = () => page.locator('#home-years-body .home-years-bulk button', { hasText: 'Move' }).click({ timeout: 5000 });
  const s = {};
  let why = '';
  try {
    await closeTip(page);
    await page.locator('#home-content .stage-note .stage-note-link').click({ timeout: 5000 });
    await page.waitForSelector('#home-years-overlay.open', { timeout: 5000 });
    s.opened = await yearsPanel(page);
    s.start = await moveState(page);
    await tick();
    s.ticked = await moveState(page);
    s.tickedRow = await yearsRowOf(page, 'u1');
    await page.evaluate(() => { const l = document.getElementById('home-years-bulk-year'); if (l) l.__bulk = true; });
    s.before = await moveState(page);
    s.chose = await chooseInList(page, '#home-years-bulk-year', '2024');
    s.picked = await moveState(page);
    await move();
    s.savedOnce = await until(() => (pg.puts[key] || 0) >= 1, 5000);
    s.puts1 = pg.puts[key] || 0;
    s.home1 = pg.saved[key] ? pg.saved[key]['home-year'] : null;
    s.moved = await moveState(page);
    s.movedRow = await yearsRowOf(page, 'u1');
    await tick();
    await move();
    s.again = await moveState(page);
    s.againRow = await yearsRowOf(page, 'u1');
    // A job's save goes out about 600 ms after the change that makes it.
    s.savedAgain = await until(() => (pg.puts[key] || 0) > 1, 2500);
    s.puts2 = pg.puts[key] || 0;
    await page.click('#home-years-overlay .home-years-foot .btn', { timeout: 5000 });
  } catch (e) { why = String(e && e.message || e).split('\n')[0]; }
  const { opened, start, ticked, tickedRow, before, picked, moved, movedRow, again, againRow } = s;
  ok('  its Set years — the two having finished in different years — opens the panel on Completed and every year ("All '
     + 'years"), listing both (openHomeYears(\'done\',\'*\',\'?\'))', Boolean(link) && link.onclick === "openHomeYears('done','*','?')"
    && link.onclick === exp.setYears
    && Boolean(opened) && opened.open && same(opened.stage, { value: 'done', shown: 'Completed' })
    && same(opened.year, { value: '*', shown: 'All years' }) && same(opened.listed, ['Untitled Project', 'Untitled Project']),
    why || JSON.stringify([link, opened]));
  ok('  and "Move ticked jobs to" starts on "Choose a year…", which cannot be chosen, and Move is disabled — no one year '
     + 'fits the two: not on From dates, on which Move moved nothing and said "moved — saved", nor on the year before this one',
    Boolean(opened) && same(opened.bulk, { value: '?', shown: 'Choose a year…' }) && Boolean(start) && !start.choosable
    && start.disabled === true, why || JSON.stringify(start));
  ok('  ticking Untitled Project, finished 06/30/2024, leaves Move disabled: no year is chosen yet',
    Boolean(tickedRow) && tickedRow.ticked && Boolean(ticked) && ticked.value === '?' && ticked.disabled === true,
    why || JSON.stringify([tickedRow, ticked]));
  ok('  choosing 2024 in that list — opened by a click, ArrowDown, Enter — enables Move, disabled until then',
    s.chose === true && Boolean(before) && before.disabled === true && Boolean(picked) && picked.value === '2024'
    && picked.disabled === false, why || JSON.stringify({ chose: s.chose, before, picked }));
  ok('(control)   and the list keeps its place and the focus: the same list, not drawn anew, still focused, on 2024, the '
     + 'panel scrolled as it was',
    s.chose === true && Boolean(picked) && Boolean(before) && picked.same && picked.focused && picked.value === '2024'
    && picked.scroll === before.scroll,
    why || JSON.stringify(picked));
  ok('(control)   Move files the job under 2024 — the status "1 job moved — saved", its row "2024 ✓ moved", counted by '
     + '"year set by hand" — and the job is saved once, under 2024',
    !why && s.savedOnce && s.puts1 === 1 && s.home1 === '2024' && Boolean(moved) && moved.status === '1 job moved — saved'
    && Boolean(movedRow) && /^2024/.test(movedRow.cells[3]) && /moved/.test(movedRow.cells[3]) && movedRow.cells[4] === 'year set by hand',
    why || JSON.stringify({ saves: s.puts1, under: s.home1, status: moved && moved.status, row: movedRow && movedRow.cells }));
  ok('  ticking it again — filed under 2024 now — and moving it to 2024 again leaves it as it was: no second save of the '
     + 'job at the stub, its row still "2024 ✓ moved", and the status stays "1 job moved — saved" — moved and moved again '
     + 'to that year, it is counted once, as moved, not also as "1 job was set so already — not moved"',
    !why && Boolean(again) && again.status === '1 job moved — saved'
    && !s.savedAgain && s.puts2 === 1 && Boolean(againRow) && /^2024/.test(againRow.cells[3]) && /moved/.test(againRow.cells[3]),
    why || JSON.stringify({ saves: s.puts2, status: again && again.status, row: againRow && againRow.cells }));
  ok('(control) no page errors', !pg.errors.length, pg.errors.join(' | '));
  await pg.ctx.close();
}

// ── The four and visit books: the jobs filed with Set years, named ─────────
const FOUR_ALL = `4 entries ($18,000) dated in 2026 count in 2021, 2022, 2023 and 2024, the years ${AVONWORTH}, Bethel `
  + 'Park Turf, Chartiers Valley Oval and 1 more are filed under with Set years.';
const FOUR_Q3  = `3 entries ($12,000) dated in Q3 2026 count in 2021, 2022 and 2023, the years ${AVONWORTH}, Bethel Park `
  + 'Turf and Chartiers Valley Oval are filed under with Set years, with no month.';
const FOUR_OCT = '1 entry ($6,000) dated in October 2026 counts in 2024, the year Deer Lakes Diamond is filed under with '
  + 'Set years, with no month.';
async function runFour(browser, cfg) {
  say(`\n${cfg.file} · four jobs filed with Set years, named`);
  const { ctx, page, errors } = await openPage(browser, cfg, { book: FOUR });
  const o = { today: await todayOf(page) };
  let exp  = expectedCard(FOUR, FR.all, o);
  let card = await readCard(page);
  ok('four completed jobs filed under 2021 to 2024 with Set years, their entries dated in 2026: under All years each '
     + 'one\'s in its year, and the note names them, three and 1 more, a name with markup in it shown as text: "' + FOUR_ALL + '"',
    !rowsDiff(card, exp) && Boolean(card) && card.note === FOUR_ALL && card.markup === 0 && !noteDiff(card, exp),
    rowsDiff(card, exp) || noteDiff(card, exp) || `markup in the note: ${card && card.markup}`);
  const tip26 = await tipOf(page, 'cost|2026|total');
  const LEFT  = ' Left out: ' + FOUR_ALL;
  ok('  2026\'s row says what it leaves out, naming them alike: "' + LEFT.trim() + '"',
    Boolean(tip26) && tip26.how.endsWith(LEFT) && tip26.how === expectedTip(exp, 'cost|2026|total').how,
    tip26 && tip26.how);
  let picked = await choose(page, FR.q326);
  exp  = expectedCard(FOUR, FR.q326, o);
  card = await readCard(page);
  ok('Q3 2026: the three dated in September, named: "' + FOUR_Q3 + '"',
    picked && !rowsDiff(card, exp) && Boolean(card) && card.note === FOUR_Q3 && card.markup === 0 && !noteDiff(card, exp),
    rowsDiff(card, exp) || noteDiff(card, exp));
  const tipSep = await tipOf(page, 'cost|2026-09|total');
  ok('  September\'s row names them in what it leaves out',
    Boolean(tipSep) && tipSep.how === expectedTip(exp, 'cost|2026-09|total').how
    && tipSep.how.endsWith(`the years ${AVONWORTH}, Bethel Park Turf and Chartiers Valley Oval are filed under with Set years.`),
    tipSep && tipSep.how);
  picked = await choose(page, FR.oct);
  exp  = expectedCard(FOUR, FR.oct, o);
  card = await readCard(page);
  ok('October 2026: the one dated in it, named: "' + FOUR_OCT + '"',
    picked && !rowsDiff(card, exp) && Boolean(card) && card.note === FOUR_OCT && !noteDiff(card, exp),
    rowsDiff(card, exp) || noteDiff(card, exp));
  ok('(control) no page errors', !errors.length, errors.join(' | '));
  await ctx.close();
}

// The visit book is dated from the page's own today. A colleague logs the
// visit and saves: the row is served from then on, the index's stamp moves,
// and the tab is shown again, so the page polls and reloads the jobs.
async function runVisit(browser, cfg) {
  say(`\n${cfg.file} · a warranty visit logged on a job filed with Set years`);
  const D = await browserDays(browser, [2, 40]);
  const BEFORE = visitBook(n => D[n], false), AFTER = visitBook(n => D[n], true);
  const reload = deferred();
  const pg = await openPage(browser, cfg, { book: BEFORE, serve: read => {
    if (read.round === 2 && read.n === 2) reload.open();
    return null;
  } });
  const { page } = pg;
  const today = await todayOf(page);
  const month = { year: D[2].slice(0, 4), part: D[2].slice(5, 7) };
  const name  = periodName(month);
  const picked = await choose(page, month);
  let exp  = expectedCard(BEFORE, month, { today });
  let card = await readCard(page);
  ok(`(control) before the visit: ${name} holds Quaker Valley's entry alone ($22,000), Montour Field's history — filed `
     + `under 2023, keyed in on ${usDate(D[40])} — counting in 2023, and no note`,
    picked && !rowsDiff(card, exp) && Boolean(card) && card.note === null && !noteDiff(card, exp),
    rowsDiff(card, exp) || noteDiff(card, exp));
  pg.rows.push({ ...AFTER.rows[AFTER.rows.length - 1] });
  await pollAfterSave(pg);
  const reloaded = await Promise.race([reload.p.then(() => true), sleep(30000).then(() => false)]);
  if (reloaded) await page.evaluate(() => _drBackfillDone);
  const inHand = await landed(page);
  exp  = expectedCard(AFTER, month, { today });
  card = await readCard(page);
  const NOTE = `1 entry ($1,850) dated in ${name} counts in 2023, the year Montour Field is filed under with Set years, with no month.`;
  ok(`a warranty visit a colleague logs on Montour Field (${usDate(D[2])}, $1,850), brought by a poll's reload, counts in `
     + `2023 with the job's other entries, and ${name}'s note names the job: "${NOTE}"`,
    reloaded && inHand && pg.reads.recent === 2 && !rowsDiff(card, exp) && Boolean(card) && card.note === NOTE
    && !noteDiff(card, exp), `reloaded: ${reloaded}; ` + (rowsDiff(card, exp) || noteDiff(card, exp)));
  const tip  = await tipOf(page, 'cost|*|total');
  const LEFT = ` Left out: 1 entry ($1,850) dated in ${name} counts in 2023, the year Montour Field is filed under with Set years.`;
  ok(`  and ${name}'s Cost Booked breakdown names it in what it leaves out: "${LEFT.trim()}"`,
    Boolean(tip) && tip.how.endsWith(LEFT) && tip.how === expectedTip(exp, 'cost|*|total').how, tip && tip.how);
  ok('(control) no page errors', !pg.errors.length, pg.errors.join(' | '));
  await pg.ctx.close();
}

// A Completed figure's breakdown, on a job's row: its Counted by cell, the
// words and the lines under them; null when the figure or the job is not
// there.
async function countedBy(page, key, name) {
  if (!(await clickFig(page, key))) return null;
  const r = await page.evaluate(n => {
    const t = document.querySelector('.stage-tip');
    if (!t) return null;
    const tx = e => (e ? e.textContent.replace(/\s+/g, ' ').trim() : '');
    const i = [...t.querySelectorAll('thead th')].map(tx).indexOf('Counted by');
    const tr = [...t.querySelectorAll('tbody tr')].find(x => tx(x.children[0]).startsWith(n));
    if (i < 0 || !tr || !tr.children[i]) return null;
    const c = tr.children[i].cloneNode(true);
    const subs = [...c.querySelectorAll('.stage-tip-sub')].map(tx);
    c.querySelectorAll('.stage-tip-sub').forEach(s => s.remove());
    return { words: tx(c), subs };
  }, name);
  await closeTip(page);
  return r;
}
// The jobs in breakdowns read, by name, that carry a line naming their
// Projected Completion: [figure, job, line].
const pcLines = (tips, names) => [...tips].flatMap(([key, t]) => (!t ? [] : t.rows.flatMap((row, i) =>
  names.includes(row[0]) ? t.subs[i].filter(s => /every entry dated after/.test(s)).map(s => [key, row[0], s]) : [])));

// ── The naming book: a job named only where the two cards part ─────────────
async function runNaming(browser, cfg, acc) {
  say(`\n${cfg.file} · a season of short jobs: named only where the cards part`);
  const { ctx, page, errors } = await openPage(browser, cfg, { book: NAMING });
  const o = { today: await todayOf(page) };
  const tipsOk = tipsOkFor(acc);
  const MX_LINE = 'every entry dated after its Projected Completion 04/30/2026';
  const KO_LINE = 'every entry dated after its Projected Completion 05/19/2023';
  const KO_IN = 'Includes 2 entries ($5,000) on Kingston Oval dated in a later year than its Projected Completion '
    + '05/19/2023: every entry on that completed job is dated after the year it finished.' + TAIL_THE('2023');
  const MX_IN = 'Includes 2 entries ($10,000) on Month End Slip dated in a later month than its Projected Completion '
    + '04/30/2026: every entry on that completed job is dated after it.' + TAIL_NONE;
  const notes = [];   // [period, note], every period read before Set years
  const tips = new Map();
  const at = async (p, h = o) => {
    const picked = await choose(page, p);
    const card = await readCard(page);
    return { picked, card, exp: expectedCard(NAMING, p, h) };
  };

  // ── All years ──
  let exp  = expectedCard(NAMING, NP.all, o);
  let card = await readCard(page);
  notes.push(['All years', card && card.note]);
  ok('(control) a season of short jobs — five rain-outs, each finished a few days before its only entries, a slip '
     + 'across a month end, history keyed in late — counts under All years in 2026, where every entry is dated, as worked '
     + 'out by hand', !rowsDiff(card, exp) && !tilesDiff(card, exp), rowsDiff(card, exp) || tilesDiff(card, exp));
  ok('  the note names Kingston Oval alone — finished 05/19/2023, keyed in on 11/02/2026, $5,000, less than any other '
     + 'job here — "dated in a later year", every entry "dated after the year it finished", with Set years advice for '
     + '2023; not Month End Slip, whose entries are in 2026, the year it finished, nor a rain-out: "' + KO_IN + '"',
    card && card.note === KO_IN && !noteDiff(card, exp), noteDiff(card, exp) || (card && card.note));
  let r = await checkTips(page, card, exp);
  r.tips.forEach((t, k) => tips.set('All years ' + k, t));
  tipsOk('  every figure\'s breakdown lists exactly the jobs behind it and adds up to it, an "every entry dated after" '
         + 'line under Kingston Oval\'s name alone', r);
  const koT = jobRow(r.tips.get('cost|*|done'), KO), mxT = jobRow(r.tips.get('cost|*|done'), MX);
  ok('  under Kingston Oval\'s name on the totals: "' + KO_LINE + '"; under Month End Slip\'s, nothing of the kind',
    same(koT && koT.subs, ['now Complete', KO_LINE]) && same(mxT && mxT.subs, ['now Complete']), JSON.stringify([koT, mxT]));

  // ── 2026, by month ──
  let picked;
  ({ picked, card, exp } = await at(NP.y26));
  notes.push(['2026', card && card.note]);
  const Y26_NOTE = 'Includes 2 entries ($10,000) on Month End Slip dated in a later month than its Projected Completion '
    + '04/30/2026: every entry on that completed job is dated after it. Includes 2 entries ($5,000) on Kingston Oval '
    + 'dated in a later year than its Projected Completion 05/19/2023: every entry on that completed job is dated after '
    + 'the year it finished.' + TAIL_ONE(KO, '2023', MX);
  ok('2026, by month: each job in a sentence of its own, neither hidden behind the other — Month End Slip first, its '
     + 'May entries costing more, in a later month than its 04/30/2026 Projected Completion, then Kingston Oval, every '
     + 'entry dated after the year it finished; no rain-out; Set years offered for Kingston Oval, by name, the one job '
     + 'it can file, and the dates the work was done for Month End Slip, by name: "' + Y26_NOTE + '"',
    picked && !rowsDiff(card, exp) && card.note === Y26_NOTE && !noteDiff(card, exp),
    rowsDiff(card, exp) || noteDiff(card, exp) || (card && card.note));
  const opened26 = await clickNoteSetYears(page);
  ok('  its Set years opens the panel on Completed and 2023, the year Kingston Oval — the one job it can file — finished '
     + 'in, listing it', Boolean(opened26) && opened26.open && opened26.stage && opened26.stage.value === 'done'
    && opened26.year && opened26.year.value === '2023' && same(opened26.listed, [KO]),
    JSON.stringify([card && card.links, opened26]));

  // ── Q2 2026 ──
  ({ picked, card, exp } = await at(NP.q226));
  notes.push(['Q2 2026', card && card.note]);
  ok('Q2 2026: Month End Slip named, its May entries in a later month than it finished, with no Set years advice — its '
     + 'entries are in 2026, the year it finished — history keyed in late sent to the dates the work was done, and no '
     + 'rain-out: "' + MX_IN + '"',
    picked && !rowsDiff(card, exp) && card.note === MX_IN && !noteDiff(card, exp),
    rowsDiff(card, exp) || noteDiff(card, exp) || (card && card.note));
  r = await checkTips(page, card, exp);
  r.tips.forEach((t, k) => tips.set('Q2 2026 ' + k, t));
  tipsOk('  every figure\'s breakdown lists exactly its jobs and adds up to it, an "every entry dated after" line under '
         + 'Month End Slip\'s name alone, on May\'s row and the totals', r);
  const mxMay = jobRow(r.tips.get('cost|2026-05|done'), MX), n2May = jobRow(r.tips.get('cost|2026-05|done'), 'Irwin Infield Mix');
  ok('  on May 2026\'s row Month End Slip carries "' + MX_LINE + '", and Irwin Infield Mix, finished 05/07 and worked '
     + '05/11, nothing', same(mxMay, { cost: '$10,000', entries: '2', subs: ['now Complete', MX_LINE] })
    && same(n2May, { cost: '$13,900', entries: '1', subs: ['now Complete'] }), JSON.stringify([mxMay, n2May]));

  // ── April 2026, the month Month End Slip finished in ──
  ({ picked, card, exp } = await at(NP.apr26));
  notes.push(['April 2026', card && card.note]);
  const MX_GONE = 'Month End Slip finished in April 2026 by its Projected Completion 04/30/2026, but its 2 entries '
    + '($10,000) are dated after April 2026 and count where they are dated.' + TAIL_NONE;
  ok('April 2026, the month it finished: "' + MX_GONE + '" — and not North Hills Sod Repair, finished 04/23 and worked '
     + '04/27 and 04/28', picked && !rowsDiff(card, exp) && card.note === MX_GONE && !noteDiff(card, exp),
    rowsDiff(card, exp) || noteDiff(card, exp) || (card && card.note));

  // ── May 2026 ──
  ({ picked, card, exp } = await at(NP.may26));
  notes.push(['May 2026', card && card.note]);
  ok('May 2026, the month its entries are dated in: the same note of Month End Slip, and not Irwin Infield Mix: "' + MX_IN + '"',
    picked && !rowsDiff(card, exp) && card.note === MX_IN && !noteDiff(card, exp),
    rowsDiff(card, exp) || noteDiff(card, exp) || (card && card.note));

  // ── June 2026 and Q3 2026: rain-outs only ──
  for (const [p, w] of [[NP.jun26, 'June 2026'], [NP.q326, 'Q3 2026']]) {
    ({ picked, card, exp } = await at(p));
    notes.push([w, card && card.note]);
    const t = await tipOf(page, 'cost|*|done');
    tips.set(w + ' cost|*|done', t);
    ok(`${w}: rain-outs alone — ${w === 'June 2026' ? 'Delmont Goal Mouths, finished 06/04 and worked 06/08 and 06/09' : 'Export Topdress and Jeannette Sod Patch'} — and no note`,
      picked && !rowsDiff(card, exp) && card && card.note === null && Boolean(t) && !noteDiff(card, exp),
      rowsDiff(card, exp) || (card && card.note));
  }
  const rainNamed = notes.filter(([, n]) => RAIN_OUTS.some(j => (n || '').includes(j)));
  ok('the five rain-outs, their entries in the month Completed counts them in, are named in no period — ' + notes.map(([w]) => w).join(', '),
    notes.length === 7 && !rainNamed.length, rainNamed.map(([w, n]) => `${w}: ${n}`).join(' | '));
  const rainLines = pcLines(tips, RAIN_OUTS);
  ok(`  and carry no "every entry dated after" line under their names in any breakdown read (${tips.size})`,
    tips.size > 0 && !rainLines.length, rainLines.slice(0, 4).map(x => x.join(': ')).join(' | '));

  // ── 2023 and Q2 2023, where Kingston Oval finished ──
  ({ picked, card, exp } = await at(NP.y23));
  const KO_GONE = w => `Kingston Oval finished in ${w} by its Projected Completion 05/19/2023, but its 2 entries ($5,000) `
    + `are dated after ${w} and count where they are dated.` + TAIL_THE('2023');
  ok('2023, the year Kingston Oval finished: "its 2 entries ($5,000)", every one dated after it, and the advice for the '
     + 'one job Set years can move: "' + KO_GONE('2023') + '"',
    picked && card && card.empty === exp.empty && card.note === KO_GONE('2023') && !noteDiff(card, exp),
    JSON.stringify([picked, card && card.empty]) + ' ' + (noteDiff(card, exp) || (card && card.note)));
  ({ picked, card, exp } = await at(NP.q223));
  ok('Q2 2023 alike: "' + KO_GONE('Q2 2023') + '"',
    picked && card && card.note === KO_GONE('Q2 2023') && !noteDiff(card, exp), noteDiff(card, exp) || (card && card.note));

  // ── Set years files Kingston Oval under 2023, as the note advises ──
  picked = await choose(page, NP.all);
  const filed = await setYearByHand(page, KO, NAMING_SET.ko);
  const h = { ...o, hand: NAMING_SET };
  ({ card, exp } = { card: await readCard(page), exp: expectedCard(NAMING, NP.all, h) });
  const KO_AWAY_NOTE = '2 entries ($5,000) dated in 2026 count in 2023, the year Kingston Oval is filed under with Set years.';
  ok('(control) Set years… files Kingston Oval under 2023 through its dialog', picked && !filed, filed);
  ok('  filed under 2023, every entry dated after that year: under All years its 2 entries ($5,000) count in 2023, and '
     + 'the note says so, naming the job it is filed under, and no longer for its Projected Completion: "' + KO_AWAY_NOTE + '"',
    same(labels(card), ['2026', '2023']) && cellOf(card, '2023', 'done') === '$5,000' && !rowsDiff(card, exp)
    && card.note === KO_AWAY_NOTE && !noteDiff(card, exp), rowsDiff(card, exp) || noteDiff(card, exp) || (card && card.note));
  ({ picked, card, exp } = await at(NP.y23, h));
  const may23 = await shownOf(page, 'done|2023-05|jobs'), notSet23 = await shownOf(page, 'done|2023-?|jobs');
  const cb = await countedBy(page, 'done|2023-05|jobs', KO);
  ok('the whole of 2023: Completed keeps Kingston Oval in May 2023, the month of its Projected Completion, counted by '
     + '"year set by hand" with "month from its Projected Completion 05/19/2023" under it — not in "2023, month not set"',
    picked && may23 === '1' && notSet23 === null && cb && cb.words === 'year set by hand'
    && same(cb.subs, ['month from its Projected Completion 05/19/2023']),
    JSON.stringify({ may23, notSet23, cb }));
  const NOT_SET_23 = 'The "2023, month not set" row holds 2 entries ($5,000) on a job filed under 2023 with Set years.';
  ok('(control)   and Cost Booked puts its money in "2023, month not set" ($5,000), the note saying what that row holds: "'
     + NOT_SET_23 + '"', same(labels(card), ['2023, month not set']) && cellOf(card, '2023-?', 'done') === '$5,000'
    && !rowsDiff(card, exp) && card.note === NOT_SET_23 && !noteDiff(card, exp),
    rowsDiff(card, exp) || noteDiff(card, exp) || (card && card.note));
  ({ picked, card, exp } = await at(NP.q223, h));
  const mayQ2 = await shownOf(page, 'done|2023-05|jobs');
  ok('Q2 2023: Kingston Oval is on Completed, in May 2023', picked && mayQ2 === '1', String(mayQ2));
  const OUT_Q2_23 = '2 entries ($5,000) counted in 2023 have no month (2 entries on a job filed under 2023 with Set years), '
    + 'so they are not in Q2 2023.';
  ok('(control)   and Cost Booked\'s note says its entries have no month: "' + OUT_Q2_23 + '"',
    card && card.empty === 'No daily entries dated in Q2 2023.' && card.empty === exp.empty && card.note === OUT_Q2_23
    && !noteDiff(card, exp), JSON.stringify([card && card.empty]) + ' ' + (noteDiff(card, exp) || (card && card.note)));

  ok('(control) no page errors', !errors.length, errors.join(' | '));
  await ctx.close();
}

// ── The wording book: the note's other forms ───────────────────────────────
async function runWording(browser, cfg, acc) {
  say(`\n${cfg.file} · the note's other forms`);
  const { ctx, page, errors } = await openPage(browser, cfg, { book: WORDING });
  const o = { today: await todayOf(page) };
  const tipsOk = tipsOkFor(acc);
  const notes = [];
  const at = async p => {
    const picked = await choose(page, p);
    const card = await readCard(page);
    notes.push([periodName(p), card && card.note]);
    return { picked, card, exp: expectedCard(WORDING, p, o) };
  };

  // ── All years ──
  let exp  = expectedCard(WORDING, WP.all, o);
  let card = await readCard(page);
  notes.push(['all years', card && card.note]);
  const ALL_W = 'Includes 3 entries ($16,000) on 2 completed jobs dated in a later year than their Projected Completion, '
    + 'every entry on each dated after the year it finished: Hempfield Baseball (Projected Completion 08/16/2024) and '
    + 'Hempfield Softball (Projected Completion 09/20/2024).' + TAIL_ALL;
  ok('under All years two jobs finished in 2024, every entry keyed in in 2026, named together, "dated in a later year", '
     + 'every entry on each "dated after the year it finished", with Set years advice for several jobs — and none of '
     + 'those whose entries are in the year they finished: "' + ALL_W + '"',
    !rowsDiff(card, exp) && card && card.note === ALL_W && !noteDiff(card, exp),
    rowsDiff(card, exp) || noteDiff(card, exp) || (card && card.note));

  // ── 2024, the year they finished ──
  let picked;
  ({ picked, card, exp } = await at(WP.y24));
  const Y24_W = '2 jobs finished in 2024 by their Projected Completion, but their 3 entries ($16,000) are dated after '
    + '2024 and count where they are dated: Hempfield Baseball (Projected Completion 08/16/2024) and Hempfield Softball '
    + '(Projected Completion 09/20/2024).' + TAIL_ALL;
  ok('2024, the year they finished: "their 3 entries ($16,000)", every one dated after it: "' + Y24_W + '"',
    picked && card && card.empty === 'No daily entries dated in 2024.' && card.note === Y24_W && !noteDiff(card, exp),
    JSON.stringify([picked, card && card.empty]) + ' ' + (noteDiff(card, exp) || (card && card.note)));

  // ── Q2 2026 ──
  ({ picked, card, exp } = await at(WP.q226));
  const Q2_W = '2 jobs finished in Q2 2026 by their Projected Completion, but 2 of their entries ($4,000) are dated '
    + 'after Q2 2026 and count where they are dated: Rain Delay Field (Projected Completion 06/26/2026) and Sewickley '
    + 'Infield (Projected Completion 05/27/2026).' + TAIL_NONE_A;
  ok('Q2 2026: two jobs, each with an entry in the month it finished and one after the quarter — "2 of their entries '
     + '($4,000)" — none named for the entry in its own month, and no Set years advice: history keyed in late sent to '
     + 'the dates the work was done ("their entries need the dates the work was done; if a job ran late"): "' + Q2_W + '"',
    picked && !rowsDiff(card, exp) && card.note === Q2_W && !noteDiff(card, exp),
    rowsDiff(card, exp) || noteDiff(card, exp) || (card && card.note));
  const r = await checkTips(page, card, exp);
  tipsOk('  every figure\'s breakdown lists exactly its jobs and adds up to it, with no "every entry dated after" line: '
         + 'neither job\'s entries count in another month than it finished in', r);
  const lines = pcLines(r.tips, [RD, SI]);
  ok('  under Rain Delay Field\'s and Sewickley Infield\'s names, on June\'s and May\'s rows and the totals, no "every '
     + 'entry dated after" line', r.n > 0 && !lines.length, lines.slice(0, 3).map(x => x.join(': ')).join(' | '));

  // ── June 2026 ──
  ({ picked, card, exp } = await at(WP.jun26));
  const JUN_W = 'Rain Delay Field finished in June 2026 by its Projected Completion 06/26/2026, but 1 of its entries '
    + '($2,500) is dated after June 2026 and counts where it is dated.' + TAIL_NONE;
  ok('June 2026: one job with an entry in June and one after — "1 of its entries ($2,500) is dated after June 2026" — '
     + 'and "its entries need the dates the work was done; if the job ran late": "' + JUN_W + '"',
    picked && !rowsDiff(card, exp) && card.note === JUN_W && !noteDiff(card, exp),
    rowsDiff(card, exp) || noteDiff(card, exp) || (card && card.note));

  // ── 2026, by month ──
  ({ picked, card, exp } = await at(WP.y26));
  const Y26_W = 'Includes 3 entries ($16,000) on 2 completed jobs dated in a later year than their Projected Completion, '
    + 'every entry on each dated after the year it finished: Hempfield Baseball (Projected Completion 08/16/2024) and '
    + 'Hempfield Softball (Projected Completion 09/20/2024). Includes 2 entries ($4,000) on 2 completed jobs dated in a '
    + 'later month than their Projected Completion, every entry on each dated after it: Rain Delay Field (Projected '
    + 'Completion 06/26/2026) and Sewickley Infield (Projected Completion 05/27/2026).' + TAIL_SOME;
  ok('2026, by month: four jobs named in two sentences, none left to "and 1 more" — the two Set years can move, every '
     + 'entry dated after the year they finished and costing more, first, then the two whose entries are in the year '
     + 'they finished — and Set years offered only where every entry on a job is dated after the year it finished, the '
     + 'dates the work was done for the others: "' + Y26_W + '"',
    picked && !rowsDiff(card, exp) && card.note === Y26_W && !noteDiff(card, exp),
    rowsDiff(card, exp) || noteDiff(card, exp) || (card && card.note));

  // ── 2025: a punch list ──
  ({ picked, card, exp } = await at(WP.y25));
  const Y25_W = 'Includes 2 entries ($2,000) on Norwin Turf Field dated in a later month than its Projected Completion '
    + '06/13/2025: every entry on that completed job is dated after it.' + TAIL_NONE;   // the year it finished: Set years cannot file it
  const nt = jobRow(await tipOf(page, 'cost|*|done'), NT);
  ok('2025: a Substantially Complete job whose only entries are a punch list after its Projected Completion is named, '
     + 'with the warranty clause and no Set years advice, history keyed in late sent to the dates the work was done: "' + Y25_W + '"',
    picked && !rowsDiff(card, exp) && card.note === Y25_W && !noteDiff(card, exp)
    && same(nt, { cost: '$2,000', entries: '2', subs: ['now Substantially Complete', 'every entry dated after its Projected Completion 06/13/2025'] }),
    (rowsDiff(card, exp) || noteDiff(card, exp) || (card && card.note)) + ' ' + JSON.stringify(nt));
  ({ picked, card, exp } = await at(WP.jun25));
  const JUN25_W = 'Norwin Turf Field finished in June 2025 by its Projected Completion 06/13/2025, but its 2 entries '
    + '($2,000) are dated after June 2025 and count where they are dated.' + TAIL_NONE;
  ok('June 2025, the month it finished: "its 2 entries ($2,000)", every one dated after it, and "its entries need the '
     + 'dates the work was done": "' + JUN25_W + '"',
    picked && card && card.empty === exp.empty && card.note === JUN25_W && !noteDiff(card, exp),
    JSON.stringify([picked, card && card.empty]) + ' ' + (noteDiff(card, exp) || (card && card.note)));

  const bare = notes.filter(([, n]) => !String(n || '').endsWith('; ' + WARRANTY));
  ok(`every note here names a job and ends with the warranty clause — "${WARRANTY}" (${notes.length} periods)`,
    notes.length === 7 && !bare.length, bare.map(([w, n]) => `${w}: ${n}`).join(' | '));
  ok('(control) no page errors', !errors.length, errors.join(' | '));
  await ctx.close();
}

// ── The returns book: the stage cards' money ───────────────────────────────
async function runReturns(browser, cfg) {
  say(`\n${cfg.file} · returns on the stage cards`);
  const { ctx, page, errors } = await openPage(browser, cfg, { book: RETURNS });
  const card = await readCard(page);
  // A stage breakdown's figure, and the job's line in the figure's column.
  const lineOf = (t, name, col) => {
    const row = t && t.cells.find(c => c[0].startsWith(name));
    return row ? row[t.heads.indexOf(col)] : null;
  };
  const ipTile = await shownOf(page, 'ip|*|actual'), ipCell = await shownOf(page, 'ip|2025|actual');
  const ipTip = await tipOf(page, 'ip|*|actual'), ipRowTip = await tipOf(page, 'ip|2025|actual');
  const ip = [ipTile, ipCell, ipTip && ipTip.fig, lineOf(ipTip, 'Return Yard', 'Actual Spend'),
              ipRowTip && ipRowTip.fig, lineOf(ipRowTip, 'Return Yard', 'Actual Spend')];
  ok('an In Progress job with two -$2,000 returns reads -$4,000 on Actual Spend — its tile, its row\'s cell, and the '
     + 'figure and its line in each one\'s breakdown — as Cost Booked\'s On Jobs In Progress does, not $-4,000',
    ip.every(x => x === '-$4,000') && tileOf(card, 'ip').value === '-$4,000', JSON.stringify([...ip, tileOf(card, 'ip').value]));
  const doneTile = await shownOf(page, 'done|*|actual'), doneCell = await shownOf(page, 'done|2025|actual');
  const doneTip = await tipOf(page, 'done|*|actual'), doneRowTip = await tipOf(page, 'done|2025|actual');
  const done = [doneTile, doneCell, doneTip && doneTip.fig, lineOf(doneTip, 'Credit Field', 'Actual Cost'),
                doneRowTip && doneRowTip.fig, lineOf(doneRowTip, 'Credit Field', 'Actual Cost')];
  ok('a completed job netting -$0.30 (a $120.00 entry, a $120.30 return) reads $0 on Actual Cost — tile, row cell and '
     + 'breakdowns — as On Completed Jobs does, never $-0',
    done.every(x => x === '$0') && tileOf(card, 'done').value === '$0', JSON.stringify([...done, tileOf(card, 'done').value]));
  const minus = await page.evaluate(() => {
    const stack = document.querySelector('#home-content .stage-stack');
    return stack ? (stack.textContent.match(/\$-[\d,]*/g) || []) : null;
  });
  ok('  no figure on the stage cards reads "$-…"', Array.isArray(minus) && !minus.length
    && ![ipTip, ipRowTip, doneTip, doneRowTip].some(t => t && /\$-/.test(t.text)), JSON.stringify(minus));
  ok('(control) no page errors', !errors.length, errors.join(' | '));
  await ctx.close();
}

// ── The odd book: odd cents, returns and a date years ahead ────────────────
async function runOdd(browser, cfg) {
  say(`\n${cfg.file} · odd cents, returns and a date years ahead`);
  const { ctx, page, errors } = await openPage(browser, cfg, { book: ODD });
  const o = { today: await todayOf(page) };

  // ── All years ──
  let exp  = expectedCard(ODD, LP.all, o);
  let card = await readCard(page);
  const actual = await shownOf(page, 'done|*|actual');
  const aTip = await tipOf(page, 'done|*|actual'), bTip = await tipOf(page, 'cost|*|done');
  const aRow = aTip && aTip.cells.find(c => c[0].startsWith('Odd Cents Field'));
  const aJob = aRow ? aRow[aTip.heads.indexOf('Actual Cost')] : null;
  const bJob = jobRow(bTip, 'Odd Cents Field');
  ok('a completed job whose entries are $1,000.29, $28.11 and $0.10 ($1,028.4999… added one by one) shows one '
     + 'dollar figure on Completed\'s Actual Cost and Cost Booked\'s On Completed Jobs, and on its line in each breakdown',
    /^\$1,02[89]$/.test(actual || '') && tileOf(card, 'done').value === actual && aJob === actual && bJob && bJob.cost === actual,
    `Actual Cost ${actual} (its line ${aJob}), On Completed Jobs ${tileOf(card, 'done').value} (its line ${bJob && bJob.cost})`);
  ok('an entry dated 04/15/2062, after today whatever the machine\'s date, is counted, in a 2062 row, and a note says '
     + 'so: "Includes 1 entry ($4,250) dated after today."',
    (labels(card) || [])[0] === '2062' && cellOf(card, '2062', 'ip') === '$4,250'
    && card.note === 'Includes 1 entry ($4,250) dated after today.' && !noteDiff(card, exp),
    `${JSON.stringify(labels(card))}: ${card && card.note}`);

  // ── 2025, then April ──
  let picked = await choose(page, { year: '2025', part: '' });
  const year25 = await readCard(page);
  picked = picked && await choose(page, { year: '2025', part: '04' });
  exp  = expectedCard(ODD, { year: '2025', part: '04' }, o);
  card = await readCard(page);
  const aprTip = await tipOf(page, 'cost|2025-04|ip');
  const aprRy  = jobRow(aprTip, 'Return Yard');
  const shown  = c => (c ? [...c.rows.flat().map(x => x.text), ...c.tiles.map(t => t.value)] : []);
  const minus0 = [...shown(year25), ...shown(card), ...(aprTip ? [aprTip.fig, ...aprTip.rows.map(x => x[1])] : [])]
    .filter(s => s === '-$0');
  ok('April 2025, whose entries net to -$0.30 (a $120.00 entry and a $120.30 return), shows $0, never -$0: on its row '
     + 'in the whole of 2025, its own row and tiles, and its breakdown',
    picked && cellOf(year25, '2025-04', 'ip') === '$0' && cellOf(year25, '2025-04', 'total') === '$0'
    && cellOf(card, '2025-04', 'ip') === '$0' && cellOf(card, '2025-04', 'total') === '$0'
    && tileOf(card, 'total').value === '$0' && tileOf(card, 'ip').value === '$0'
    && aprTip && aprTip.fig === '$0' && aprRy && aprRy.cost === '$0' && !minus0.length,
    `row ${cellOf(year25, '2025-04', 'total')}; tiles ${tileOf(card, 'total').value} / ${tileOf(card, 'ip').value}; `
    + `breakdown ${aprTip && aprTip.fig}, ${aprRy && aprRy.cost}`);

  // ── June 2025 ──
  picked = await choose(page, { year: '2025', part: '06' });
  exp  = expectedCard(ODD, { year: '2025', part: '06' }, o);
  card = await readCard(page);
  ok('June 2025, a $2,000 return beside $1,000 of work (-$1,000 booked): no tile gives a share of the cost',
    picked && tileOf(card, 'total').value === '-$1,000' && ['done', 'ip', 'aw'].every(f => tileOf(card, f).sub === '')
    && !tilesDiff(card, exp), tilesDiff(card, exp) || JSON.stringify(card && card.tiles.map(t => t.sub)));

  // ── August 2025 ──
  picked = await choose(page, { year: '2025', part: '08' });
  exp  = expectedCard(ODD, { year: '2025', part: '08' }, o);
  card = await readCard(page);
  ok('August 2025, a $2,000 return on a job in progress beside $3,000 bought for an award: $1,000 booked, but with '
     + 'In Progress below nothing no tile gives a share either',
    picked && tileOf(card, 'total').value === '$1,000' && tileOf(card, 'ip').value === '-$2,000'
    && ['done', 'ip', 'aw'].every(f => tileOf(card, f).sub === '') && !tilesDiff(card, exp),
    tilesDiff(card, exp) || JSON.stringify(card && card.tiles.map(t => t.sub)));

  // ── 2062 ──
  picked = await choose(page, { year: '2062', part: '' });
  card = await readCard(page);
  ok('  2062 on the year picker: April 2062\'s entry, and the same note',
    picked && same(labels(card), ['Apr 2062']) && card.note === 'Includes 1 entry ($4,250) dated after today.',
    `${picked}: ${JSON.stringify(labels(card))}, ${card && card.note}`);

  ok('(control) no page errors', !errors.length, errors.join(' | '));
  await ctx.close();
}

// ── A touch screen, and phones ──────────────────────────────────────────────
async function runTouch(browser, cfg) {
  say(`\n${cfg.file} · a touch screen and phones`);
  const touch = await openPage(browser, cfg, { ctx: { viewport: { width: 1024, height: 768 }, hasTouch: true, isMobile: true } });
  let tapped = await centre(touch.page, 'cost|*|total');
  if (tapped) tapped = await touch.page.locator('#home-content [data-sb="cost|*|total"]').tap({ timeout: 5000 }).then(() => true, () => false);
  const tt = tapped ? await readTip(touch.page) : null;
  ok('a tap opens a Cost Booked breakdown where there is no hover, pinned, with every job',
    tt && tt.pinned && tt.fig === money(ALL.totals.total) && tt.rows.length === ALL.totals.jobs, JSON.stringify(tt && [tt.fig, tt.rows.length]));
  ok('(control)   and no page errors there', !touch.errors.length, touch.errors.join(' | '));
  await touch.ctx.close();

  // A phone held upright: the cost must stay in view beside each job.
  const phoneErrors = [];
  for (const width of [360, 390, 414]) {
    const ph = await openPage(browser, cfg, { ctx: { viewport: { width, height: 800 }, hasTouch: true, isMobile: true } });
    let on = await centre(ph.page, 'cost|*|total');
    if (on) on = await ph.page.locator('#home-content [data-sb="cost|*|total"]').tap({ timeout: 5000 }).then(() => true, () => false);
    const g = on ? await ph.page.evaluate(() => {
      const t = document.querySelector('.stage-tip');
      if (!t) return null;
      const box = t.getBoundingClientRect();
      // The panel's inside, within its border: what shows without scrolling it sideways.
      const inner = { left: box.left + t.clientLeft, right: box.left + t.clientLeft + t.clientWidth };
      const heads = [...t.querySelectorAll('.stage-tip-table thead th')].map(th => th.textContent.trim());
      const i = heads.indexOf('Cost Booked');
      const cells = i < 0 ? [] : [...t.querySelectorAll('.stage-tip-table tr')].map(tr => tr.children[i]).filter(Boolean)
        .map(c => { const r = c.getBoundingClientRect(); return { text: c.textContent.trim(), left: r.left, right: r.right }; });
      return { pinned: t.classList.contains('pinned'), vw: document.documentElement.clientWidth,
               left: box.left, right: box.right, inner, heads, cells,
               jobs: t.querySelectorAll('.stage-tip-table tbody tr').length };
    }) : null;
    const out = g ? g.cells.filter(c => c.left < g.inner.left - 0.5 || c.right > g.inner.right + 0.5) : [];
    const px = v => Math.round(v);
    ok(`on a ${width}px phone a tap on Cost Booked's tile pins its breakdown, every cell of its Cost Booked column — `
       + `heading, ${ALL.totals.jobs} jobs and total — inside the panel`,
      g && g.pinned && g.jobs === ALL.totals.jobs && g.cells.length === ALL.totals.jobs + 2 && !out.length
      && g.left >= 0 && g.right <= g.vw,
      !g ? 'no breakdown' : `panel ${px(g.inner.left)}–${px(g.inner.right)} of ${g.vw}px, columns ${JSON.stringify(g.heads)}`
        + (out.length ? `; outside: ${out.slice(0, 3).map(c => `${c.text} ${px(c.left)}–${px(c.right)}`).join(', ')}` : ''));
    phoneErrors.push(...ph.errors);
    await ph.ctx.close();
  }
  ok('(control)   and no page errors on the phones', !phoneErrors.length, phoneErrors.join(' | '));
}

// ── The names book: a name two filed jobs share, listed once ───────────────
const NAMES_FOUR_WHO = 'Brentwood Park, Hempfield North (2 jobs) and Mars Area';
const NAMES_FIVE_WHO = 'Brentwood Park, Hempfield North (2 jobs), Mars Area and 1 more';
async function runNames(browser, cfg) {
  say(`\n${cfg.file} · two filed jobs sharing a name`);
  const { ctx, page, errors } = await openPage(browser, cfg, { book: NAMES });
  const o = { today: await todayOf(page) };
  let exp  = expectedCard(NAMES, NM.all, o);
  let card = await readCard(page);
  const ALL = `5 entries ($37,000) dated in 2026 count in 2020, 2021, 2022, 2023 and 2024, the years ${NAMES_FIVE_WHO} are filed under with Set years.`;
  ok('five completed jobs filed with Set years, two of them both called Hempfield North: under All years the note lists '
     + 'the shared name once, with how many, and "1 more" counts the one job left: "' + ALL + '"',
    !rowsDiff(card, exp) && Boolean(card) && card.note === ALL && !noteDiff(card, exp), rowsDiff(card, exp) || noteDiff(card, exp));
  let picked = await choose(page, NM.q326);
  exp  = expectedCard(NAMES, NM.q326, o);
  card = await readCard(page);
  const Q3 = `5 entries ($37,000) dated in Q3 2026 count in 2020, 2021, 2022, 2023 and 2024, the years ${NAMES_FIVE_WHO} are filed under with Set years, with no month.`;
  ok('Q3 2026, the five dated in it, alike: "' + Q3 + '"',
    picked && !rowsDiff(card, exp) && Boolean(card) && card.note === Q3 && !noteDiff(card, exp), rowsDiff(card, exp) || noteDiff(card, exp));
  const tile = await tipOf(page, 'cost|*|total'), sep = await tipOf(page, 'cost|2026-09|total');
  const LEFT_Q3  = ` Left out: 5 entries ($37,000) dated in Q3 2026 count in 2020, 2021, 2022, 2023 and 2024, the years ${NAMES_FIVE_WHO} are filed under with Set years.`;
  const LEFT_SEP = ` Left out: 4 entries ($34,000) dated in Sep 2026 count in 2021, 2022, 2023 and 2024, the years ${NAMES_FOUR_WHO} are filed under with Set years.`;
  ok('  and the breakdowns\' "Left out:" alike: Q3 2026\'s Cost Booked, "… ' + NAMES_FIVE_WHO + ' are filed under …", and '
     + 'September\'s row, its four, "… ' + NAMES_FOUR_WHO + ' are filed under …"',
    Boolean(tile) && tile.how.endsWith(LEFT_Q3) && tile.how === expectedTip(exp, 'cost|*|total').how
    && Boolean(sep) && sep.how.endsWith(LEFT_SEP) && sep.how === expectedTip(exp, 'cost|2026-09|total').how,
    JSON.stringify([tile && tile.how, sep && sep.how]));
  picked = await choose(page, NM.sep);
  exp  = expectedCard(NAMES, NM.sep, o);
  card = await readCard(page);
  const SEP = `4 entries ($34,000) dated in September 2026 count in 2021, 2022, 2023 and 2024, the years ${NAMES_FOUR_WHO} are filed under with Set years, with no month.`;
  ok('September 2026, the four dated in it: Mars Area named, where the shared name, listed twice, took its place: "' + SEP + '"',
    picked && !rowsDiff(card, exp) && Boolean(card) && card.note === SEP && !noteDiff(card, exp), rowsDiff(card, exp) || noteDiff(card, exp));
  ok('(control) no page errors', !errors.length, errors.join(' | '));
  await ctx.close();
}

// ── The remedy book: the advice names the one job meant ────────────────────
async function runRemedy(browser, cfg) {
  say(`\n${cfg.file} · the advice names the job meant`);
  const { ctx, page, errors } = await openPage(browser, cfg, { book: REMEDY });
  const o = { today: await todayOf(page) };
  let picked = await choose(page, RM.q226);
  let exp  = expectedCard(REMEDY, RM.q226, o);
  let card = await readCard(page);
  const Q2 = `Includes 2 entries ($9,000) on ${SHO} dated in a later year than its Projected Completion 09/30/2024: every `
    + `entry on that completed job is dated after the year it finished. Includes 1 entry ($5,000) on ${MAF} dated in a `
    + `later month than its Projected Completion 05/15/2026: every entry on that completed job is dated after it. ${MAF} `
    + 'finished in Q2 2026 by its Projected Completion 05/15/2026, but 1 of its entries ($2,500) is dated after Q2 2026 and '
    + 'counts where it is dated.' + TAIL_ONE(SHO, '2024', MAF);
  ok(`Q2 2026: one job Set years can file — ${SHO}, finished in 2024, keyed in in May — and one it cannot, ${MAF}, named `
     + 'for its June entry and for its July one: the advice names each, as text, and tells the second as one job ("on '
     + `${MAF}", not "on the others"): "${Q2}"`,
    picked && !rowsDiff(card, exp) && Boolean(card) && card.note === Q2 && card.markup === 0 && !noteDiff(card, exp),
    rowsDiff(card, exp) || noteDiff(card, exp) || `markup in the note: ${card && card.markup}`);
  picked = await choose(page, RM.y26);
  exp  = expectedCard(REMEDY, RM.y26, o);
  card = await readCard(page);
  const Y26 = `Includes 3 entries ($11,500) on 2 completed jobs dated in a later month than their Projected Completion, every `
    + `entry on each dated after it: ${MAF} (Projected Completion 05/15/2026) and ${RPI} (Projected Completion 08/14/2026). `
    + `Includes 2 entries ($9,000) on ${SHO} dated in a later year than its Projected Completion 09/30/2024: every entry on `
    + 'that completed job is dated after the year it finished.' + TAIL_ONE(SHO, '2024', 'the others');
  ok(`2026: the one job Set years can file named, ${SHO}, beside two it cannot, sent together to the dates the work was `
     + `done: "${Y26}"`,
    picked && !rowsDiff(card, exp) && Boolean(card) && card.note === Y26 && card.markup === 0 && !noteDiff(card, exp),
    rowsDiff(card, exp) || noteDiff(card, exp) || `markup in the note: ${card && card.markup}`);
  const OTHERS = '; on the others, the entries need the dates the work was done; ';
  ok('(control)   with two jobs Set years cannot file, the advice keeps "' + OTHERS.slice(2, -2) + '"',
    picked && Boolean(card) && (card.note || '').includes(OTHERS), card && card.note);
  ok('(control) no page errors', !errors.length, errors.join(' | '));
  await ctx.close();
}

// ── The link book: the note's Set years, a job ticked and moved ────────────
async function runLink(browser, cfg) {
  say(`\n${cfg.file} · the note's Set years, a job ticked and moved`);
  const pg = await openPage(browser, cfg, { book: LINK });
  const { page } = pg;
  const o = { today: await todayOf(page) };
  // The heading's Set years… on a period's year.
  let picked = await choose(page, { year: '2023', part: '' });
  const heading = picked ? await clickNoteSetYears(page, '#home-content .stage-years-btn') : null;
  ok('(control) the heading\'s Set years…, 2023 chosen on the pickers, opens on 2023 and still starts "Move ticked jobs '
     + 'to" on the year before the one it lists, 2022',
    Boolean(heading) && heading.open && same(heading.year, { value: '2023', shown: '2023' })
    && same(heading.bulk, { value: '2022', shown: '2022' }), JSON.stringify(heading));
  picked = await choose(page, { year: '', part: '' });
  let exp  = expectedCard(LINK, RP.all, o);
  let card = await readCard(page);
  const NOTE = 'Includes 2 entries ($20,000) on Hempfield North dated in a later year than its Projected Completion '
    + '05/19/2023: every entry on that completed job is dated after the year it finished.' + TAIL_THE('2023');
  ok('(control) Hempfield North, finished 05/19/2023, its entries dated in 2026: under All years the note names it and '
     + 'offers Set years for 2023, a button: "' + NOTE + '"',
    picked && !rowsDiff(card, exp) && Boolean(card) && card.note === NOTE && !noteDiff(card, exp) && card.links.length === 1,
    rowsDiff(card, exp) || noteDiff(card, exp) || JSON.stringify(card && card.links));
  // A real click on the note's Set years; the job ticked and Move pressed, as
  // the panel opened.
  let opened = null, moved = null, why = '';
  try {
    await closeTip(page);
    await page.locator('#home-content .stage-note .stage-note-link').click({ timeout: 5000 });
    await page.waitForSelector('#home-years-overlay.open', { timeout: 5000 });
    opened = await yearsPanel(page);
    await page.locator('#home-years-body tbody tr', { hasText: HN }).locator('input[type="checkbox"]').click({ timeout: 5000 });
    await page.locator('#home-years-body .home-years-bulk button', { hasText: 'Move' }).click({ timeout: 5000 });
    moved = await yearsPanel(page);
    await page.click('#home-years-overlay .home-years-foot .btn', { timeout: 5000 });
  } catch (e) { why = String(e && e.message || e).split('\n')[0]; }
  ok('a click on the note\'s Set years opens the panel on Completed and 2023, listing Hempfield North, with "Move ticked '
     + 'jobs to" on 2023, the year the note says — not 2022, the year before the one listed',
    Boolean(opened) && opened.open && same(opened.stage, { value: 'done', shown: 'Completed' })
    && same(opened.year, { value: '2023', shown: '2023' }) && same(opened.listed, [HN])
    && same(opened.bulk, { value: '2023', shown: '2023' }), why || JSON.stringify(opened));
  // Saved as the page saves a job, a moment after.
  const key = cfg.project + 'hn';
  await until(() => Boolean(pg.saved[key]), 5000);
  exp  = expectedCard(LINK, RP.all, { ...o, hand: LINK_SET });
  card = await readCard(page);
  const row = moved && moved.rows.find(r => r[1] === HN);
  const AWAY = `2 entries ($20,000) dated in 2026 count in 2023, the year ${HN} is filed under with Set years.`;
  ok('ticking Hempfield North and pressing Move files it under 2023 — the panel says it moved, counted by "year set by '
     + 'hand", and the job is saved so — and its 2 entries ($20,000) count in 2023 on Cost Booked, the note naming the year '
     + 'it is filed under and its advice gone: "' + AWAY + '"',
    !why && Boolean(row) && /^2023/.test(row[3]) && /moved/.test(row[3]) && row[4] === 'year set by hand'
    && Boolean(pg.saved[key]) && pg.saved[key]['home-year'] === '2023' && !rowsDiff(card, exp)
    && cellOf(card, '2023', 'done') === '$20,000' && Boolean(card) && card.note === AWAY && !noteDiff(card, exp) && !card.links.length,
    why || `${JSON.stringify(row)}; saved under ${pg.saved[key] && pg.saved[key]['home-year']}; `
      + (rowsDiff(card, exp) || noteDiff(card, exp)));
  ok('(control) no page errors', !pg.errors.length, pg.errors.join(' | '));
  await pg.ctx.close();
}

// ── The refile book: a job moved, then every job moved to that year ───────
const REFILE_NOTE = 'Includes 3 entries ($13,000) on 2 completed jobs dated in a later year than their Projected '
  + `Completion, every entry on each dated after the year it finished: ${PCF} (Projected Completion 10/31/2025) and `
  + `${OT} (Projected Completion 09/27/2024).` + TAIL_ALL;
async function runRefile(browser, cfg) {
  say(`\n${cfg.file} · a job moved, then every job moved to that year`);
  const pg = await openPage(browser, cfg, { book: REFILE });
  const { page } = pg;
  const o = { today: await todayOf(page) };
  const exp  = expectedCard(REFILE, RP.all, o);
  const card = await readCard(page);
  const link = card && card.links.length === 1 ? card.links[0] : null;
  const saves = id => pg.puts[cfg.project + id] || 0;
  const savedYear = id => (pg.saved[cfg.project + id] ? pg.saved[cfg.project + id]['home-year'] : null);
  const box  = id => page.locator(`#home-years-body tbody input[type="checkbox"][data-id="${id}"]`);
  const move = () => page.locator('#home-years-body .home-years-bulk button', { hasText: 'Move' }).click({ timeout: 5000 });
  // A real click on the note's Set years, and the panel kept open: every step
  // from here a click or a key. Plum Creek Fields ticked, 2025 chosen in "Move
  // ticked jobs to", Move; then Select all and Move, the list still on 2025;
  // then Verona Park moved to 2024 by the year on its own row.
  const s = {};
  let why = '';
  try {
    await closeTip(page);
    await page.locator('#home-content .stage-note .stage-note-link').click({ timeout: 5000 });
    await page.waitForSelector('#home-years-overlay.open', { timeout: 5000 });
    s.opened = await yearsPanel(page);
    await box('pc').click({ timeout: 5000 });
    s.chose = await chooseInList(page, '#home-years-bulk-year', '2025');
    await move();
    // A job's save goes out about 600 ms after the change that makes it.
    s.savedOnce = await until(() => saves('pc') >= 1, 5000);
    s.first = await moveState(page);
    await page.locator('#home-years-body .home-years-bulk input[type="checkbox"]').click({ timeout: 5000 });
    s.ticked = await page.evaluate(() => [...document.querySelectorAll('#home-years-body tbody input[type="checkbox"]')]
      .filter(c => c.checked).map(c => c.dataset.id));
    s.all = await moveState(page);
    await move();
    s.second = await moveState(page);
    s.rows = { pc: await yearsRowOf(page, 'pc'), ot: await yearsRowOf(page, 'ot'), vp: await yearsRowOf(page, 'vp') };
    s.otSaved = await until(() => saves('ot') >= 1, 5000);
    s.more = await until(() => saves('pc') > 1 || saves('ot') > 1 || saves('vp') > 0, 2500);
    s.puts = { pc: saves('pc'), ot: saves('ot'), vp: saves('vp') };
    // Cost Booked behind the panel, drawn anew with each move.
    s.card = await readCard(page);
    s.rowChose = await chooseInList(page, '#home-years-body tbody select[data-id="vp"]', '2024');
    s.third = await moveState(page);
    s.vpRow = await yearsRowOf(page, 'vp');
    s.vpSaved = await until(() => saves('vp') >= 1, 5000);
    await page.click('#home-years-overlay .home-years-foot .btn', { timeout: 5000 });
  } catch (e) { why = String(e && e.message || e).split('\n')[0]; }
  const { opened, first, all, second, rows, puts, third, vpRow } = s;
  const vpOpen = opened && opened.rows.find(r => r[1] === VP);
  ok(`(control) ${PCF} and ${OT} — finished 10/31/2025 and 09/27/2024, every entry keyed in in 2026 — are named under All `
     + 'years, and a click on the note\'s Set years opens the panel on Completed and every year, "Move ticked jobs to" on '
     + `"Choose a year…", listing the three completed jobs — ${VP} among them, filed under 2025 with Set years already: "`
     + REFILE_NOTE + '"',
    !why && !rowsDiff(card, exp) && Boolean(card) && card.note === REFILE_NOTE && !noteDiff(card, exp)
    && Boolean(link) && link.onclick === "openHomeYears('done','*','?')" && link.onclick === exp.setYears
    && Boolean(opened) && opened.open && same(opened.stage, { value: 'done', shown: 'Completed' })
    && same(opened.year, { value: '*', shown: 'All years' }) && same(opened.listed, [OT, PCF, VP])
    && same(opened.bulk, { value: '?', shown: 'Choose a year…' })
    && Boolean(vpOpen) && vpOpen[3] === '2025' && vpOpen[4] === 'year set by hand',
    why || rowsDiff(card, exp) || noteDiff(card, exp) || JSON.stringify([link, opened]));
  ok(`(control)   ${PCF} ticked, 2025 chosen in that list — a click, ArrowDown, Enter — and Move: filed under 2025, `
     + 'saved once, "1 job moved — saved"',
    !why && s.chose === true && s.savedOnce && savedYear('pc') === '2025' && Boolean(first) && first.status === '1 job moved — saved',
    why || JSON.stringify({ chose: s.chose, saves: saves('pc'), under: savedYear('pc'), status: first && first.status }));
  ok(`  then Select all — the three ticked — and Move, the list still on 2025: ${OT} moves, and the status reads "2 jobs `
     + `moved — saved; 1 job was set so already — not moved" — ${VP}, filed under 2025 before the panel opened, the one `
     + `set so already, and ${PCF}, moved a moment before, counted once, as moved — not "2 jobs moved — saved; 2 jobs were `
     + 'set so already — not moved"',
    !why && same([...(s.ticked || [])].sort(), ['ot', 'pc', 'vp']) && Boolean(all) && all.value === '2025' && all.disabled === false
    && Boolean(second) && second.status === '2 jobs moved — saved; 1 job was set so already — not moved',
    why || JSON.stringify({ ticked: s.ticked, list: all && all.value, status: second && second.status }));
  const moved = r => Boolean(r) && /^2025/.test(r.cells[3]) && /moved/.test(r.cells[3]) && r.cells[4] === 'year set by hand';
  ok(`(control)   and the saves at the stub agree: ${OT} saved once, under 2025; ${PCF} not saved again; ${VP}, set so `
     + 'already, not saved — its row "2025", not marked moved, the other two "2025 ✓ moved"',
    !why && s.otSaved && !s.more && same(puts, { pc: 1, ot: 1, vp: 0 }) && savedYear('ot') === '2025'
    && Boolean(rows) && moved(rows.pc) && moved(rows.ot) && Boolean(rows.vp) && rows.vp.cells[3] === '2025'
    && rows.vp.cells[4] === 'year set by hand',
    why || JSON.stringify({ saves: puts, rows: rows && [rows.pc, rows.ot, rows.vp].map(r => r && r.cells) }));
  const exp2 = expectedCard(REFILE, RP.all, { ...o, hand: REFILE_SET });
  const AWAY = `3 entries ($13,000) dated in 2026 count in 2025, the year ${OT} and ${PCF} are filed under with Set years.`;
  ok(`(control)   and Cost Booked, behind the panel, counts the two moved jobs' entries in 2025, beside ${VP}'s, as worked `
     + 'out by hand, the note naming the year they are filed under: "' + AWAY + '"',
    !why && !rowsDiff(s.card, exp2) && cellOf(s.card, '2025', 'done') === '$21,000' && Boolean(s.card) && s.card.note === AWAY
    && !noteDiff(s.card, exp2), why || rowsDiff(s.card, exp2) || noteDiff(s.card, exp2));
  ok(`(control)   ${VP} then moved to 2024 by the year on its own row — a click, ArrowDown, Enter — is a job moved, no `
     + 'longer one set so already: "3 jobs moved — saved", its row "2024 ✓ moved", saved once, under 2024',
    !why && s.rowChose === true && Boolean(third) && third.status === '3 jobs moved — saved' && Boolean(vpRow)
    && /^2024/.test(vpRow.cells[3]) && /moved/.test(vpRow.cells[3]) && s.vpSaved && saves('vp') === 1 && savedYear('vp') === '2024',
    why || JSON.stringify({ chose: s.rowChose, status: third && third.status, row: vpRow && vpRow.cells, saves: saves('vp'), under: savedYear('vp') }));
  ok('(control) no page errors', !pg.errors.length, pg.errors.join(' | '));
  await pg.ctx.close();
}

// ── The outage book: the older rows' read failing, the jobs read whole ─────
// The boot's older rows' read answers 500, and so does every try of it after
// (the boot round's 3rd read of every row and on); the 90-day read and each
// job's own read answer. A poll's reload's own older rows' read is held
// until `reload.release` is opened.
async function runOutage(browser, cfg) {
  say(`\n${cfg.file} · the older rows' read failing, the jobs read whole one by one`);
  const reload = { asked: deferred(), release: deferred() };
  const pg = await openPage(browser, cfg, { book: OUTAGE, recent: gateRecent, backfill: 500, serve: read => (
    read.kind !== 'full' ? null
    : read.round === 1 && read.n >= 3 ? { status: 500 }
    : read.round === 2 && read.n === 2 && !read.offset ? (reload.asked.open(), { hold: reload.release.p }) : null) });
  const { page } = pg;
  await pg.fill.answered.p;
  const today = await todayOf(page);
  let waiting = OUTAGE.projects.map(p => p.id);
  let want = loadLine(OUTAGE, waiting, false, keyedIn);
  const shown = await lineComes(page, want, 10000);
  let line = await readLine(page);
  const exp0 = expectedCard({ ...OUTAGE, entries: OUTAGE.entries.filter(e => e[1] === KEYED_IN) }, RP.all, { today, held: true, left: true });
  const card0 = await readCard(page);
  const done = { jobs: await shownOf(page, 'done|*|jobs'), contract: await shownOf(page, 'done|*|contract') };
  ok('the older rows\' read failing, every job waits, and one line over the cards says so for every job, the 2 completed '
     + 'jobs filed with Set years among them, their entries in hand all dated after their years, counting them on their own '
     + 'dates "for now" — "' + want + '" — first in the stack, the Completed card beneath it with its figures (3 jobs, '
     + '$200,000 contract), Cost Booked\'s note pointing to it and saying no more',
    pg.out && shown && !lineDiff(line, want) && same(line.after, ['Completed', 'In Progress', 'Awarded', 'Cost Booked', 'Invoiced vs Cost'])
    && done.jobs === '3' && done.contract === '$200,000' && !rowsDiff(card0, exp0) && !noteDiff(card0, exp0),
    lineDiff(line, want) || rowsDiff(card0, exp0) || noteDiff(card0, exp0) || JSON.stringify([line.after, done]));
  // Each job read whole by its own Daily Tracking's Reload, in turn: the line
  // the Home tab draws when it is shown again.
  const readOut = async id => {
    const why = await readWhole(pg, id);
    waiting = waiting.filter(x => x !== id);
    want = loadLine(OUTAGE, waiting, false, keyedIn);
    return { why, line: await readLine(page) };
  };
  let r = await readOut('ra');
  ok('Rostraver Athletic read whole by its own Daily Tracking\'s Reload, every step a click: the line speaks for the 4 '
     + 'jobs still waiting, by how many — "' + want + '"', !r.why && !lineDiff(r.line, want), r.why || lineDiff(r.line, want));
  r = await readOut('cs');
  ok('California Sod read whole too: the 3 still waiting are named, in order of name, a name with markup in it shown as '
     + 'text — "' + want + '"',
    !r.why && !lineDiff(r.line, want), r.why || lineDiff(r.line, want));
  r = await readOut('ko');
  const card2 = await readCard(page);
  const exp2 = expectedCard(OUTAGE_TWO, RP.all, { today, waiting: new Set(waiting) });
  ok('Kensington Oval read whole too: the 2 still waiting named, in order of name, and Kiski Valley Fields, the one job '
     + 'filed with Set years among them, with its year — "' + want + '"', !r.why && !lineDiff(r.line, want), r.why || lineDiff(r.line, want));
  // Cost Booked's own note, whatever else the page says of the failure.
  const away2 = exp2.notes.join(' ');
  ok('(control)   Kensington Oval, read whole, counts its entries in 2023, the year it is filed under, and Kiski Valley '
     + 'Fields, still waiting, its entry on its date, as worked out by hand, the note saying so: "' + away2 + '"',
    !rowsDiff(card2, exp2) && cellOf(card2, '2023', 'done') === '$25,000' && Boolean(card2) && (card2.note || '').endsWith(away2),
    rowsDiff(card2, exp2) || (card2 && card2.note));
  r = await readOut('bv');
  ok(`${BELLE} read whole too: Kiski Valley Fields alone — "${want}"`, !r.why && !lineDiff(r.line, want),
    r.why || lineDiff(r.line, want));
  r = await readOut('kv');
  const flags = await page.evaluate(() => ({ failed: _drBackfillFailed,
    recent: typeof _drRecentFailed === 'undefined' ? null : _drRecentFailed }));
  const cardKv = await readCard(page);
  ok('Kiski Valley Fields read whole, the last job waiting: no line, and the page no longer counts the older rows\' read '
     + 'as failed (_drBackfillFailed false), nothing being missing',
    !r.why && !lineDiff(r.line, null) && flags.failed === false && flags.recent !== true,
    r.why || `${lineDiff(r.line, null)} ${JSON.stringify(flags)}`);
  ok('Cost Booked\'s own card, read a screen or more below the line, says so too while jobs wait: with Kensington Oval '
     + 'read whole its note begins "' + POINTER + '", then says its own — "' + away2 + '" — and once the last job is '
     + 'read whole the pointer goes with the line',
    Boolean(card2) && card2.note === `${POINTER} ${away2}` && Boolean(cardKv) && !(cardKv.note || '').includes(POINTER),
    JSON.stringify([card2 && card2.note, cardKv && cardKv.note]));
  // A colleague saves a job: the poll's reload, the server answering again,
  // its own older rows' read held.
  await pollAfterSave(pg);
  const asked = await Promise.race([reload.asked.p.then(() => true), sleep(20000).then(() => false)]);
  await page.waitForFunction(() => !_jobFiguresTimer, null, { timeout: 10000, polling: 100 }).catch(() => {});
  await frames(page);
  const waits = await page.evaluate(() => projectsList.filter(p => !_drHistoryIn(p)).map(p => p.id));
  line = await readLine(page);
  ok('a later poll\'s reload, the server answering again, its own older rows\' read held: while its jobs wait — '
     + `Rostraver Athletic and ${BELLE} among them, their 2025 entries to come — no line over the cards, and no word `
     + 'anywhere on the tab of entries that could not be loaded',
    asked && pg.reads.recent === 2 && waits.includes('ra') && waits.includes('bv') && !lineDiff(line, null),
    `asked: ${asked}; waiting: ${JSON.stringify(waits)}; ${lineDiff(line, null)}`);
  reload.release.open();
  const inHand = asked && await landed(page);
  const exp = expectedCard(OUTAGE, RP.all, { today });
  const card = await readCard(page);
  line = await readLine(page);
  ok('(control)   once that read answers, every job\'s history is in hand: Cost Booked counts every entry as worked out '
     + 'by hand — Kensington Oval\'s in 2023, Kiski Valley Fields\' in 2021 — with no line over the cards',
    inHand && !rowsDiff(card, exp) && !noteDiff(card, exp) && !lineDiff(line, null),
    rowsDiff(card, exp) || noteDiff(card, exp) || lineDiff(line, null));
  ok('(control) no page errors', !pg.errors.length, pg.errors.join(' | '));
  await pg.ctx.close();
}

// ── The down book: every read of the daily rows failing from the boot ──────
// Every read of the rows answers 500 until the service is back; the page's
// first try again of the older rows' read — the boot round's 3rd read of
// every row — is held until then.
async function runDown(browser, cfg) {
  say(`\n${cfg.file} · every read of the daily rows failing from the boot`);
  const retry = heldRetry();
  let down = true;
  const pg = await openPage(browser, cfg, { book: DOWN, backfill: 500,
    serve: read => retry.serve(read) || (down ? { status: 500 } : null) });
  const { page } = pg;
  await pg.fill.answered.p;
  const LINE = loadLine(DOWN, DOWN.projects.map(p => p.id), true);
  const shown = await lineComes(page, LINE, 10000);
  const line = await readLine(page);
  const card = await readCard(page);
  const done = { jobs: await shownOf(page, 'done|*|jobs'), contract: await shownOf(page, 'done|*|contract'),
                 actual: await shownOf(page, 'done|*|actual') };
  const log = await readActivity(page);
  ok('every read of the daily rows failing from the boot, the last 90 days\' too: one line over the cards says so of '
     + 'every entry, not only those more than 90 days old — "' + LINE + '" — first in the stack, the Completed card '
     + 'beneath it still showing its figures (2 jobs, $170,000 contract, $0 actual cost), and Cost Booked "No daily '
     + 'entries loaded yet.", its note pointing to the line and saying no more of it',
    pg.out && shown && !lineDiff(line, LINE) && same(line.after, ['Completed', 'In Progress', 'Awarded', 'Cost Booked', 'Invoiced vs Cost'])
    && done.jobs === '2' && done.contract === '$170,000' && done.actual === '$0'
    && Boolean(card) && card.empty === 'No daily entries loaded yet.' && card.note === POINTER,
    lineDiff(line, LINE) || JSON.stringify([line.after, done, card && card.empty, card && card.note]));
  ok('  with no entry in hand, Cost Booked\'s every-year empty state and the Activity Log say why, not that there are '
     + 'none: "No daily entries loaded yet." and "' + ACTIVITY_DOWN + '" — not "No daily entries yet." and "'
     + ACTIVITY_NONE + '"',
    Boolean(card) && card.empty === 'No daily entries loaded yet.' && Boolean(log) && log.empty === ACTIVITY_DOWN && !log.items,
    JSON.stringify([card && card.empty, log]));
  // The service answers again; the page's own try again, let through.
  down = false;
  const asked = await Promise.race([retry.asked.p.then(() => true), sleep(12000).then(() => false)]);
  retry.release.open();
  const inHand = asked && await landed(page);
  const all = inHand && await page.evaluate(n => getAllDailyRows().length === n, DOWN.rows.length);
  const today = await todayOf(page);
  const exp = expectedCard(DOWN, RP.all, { today });
  const after = await readCard(page), lineAfter = await readLine(page);
  const actual = await shownOf(page, 'done|*|actual');
  const logAfter = await readActivity(page);
  ok('(control) once the service answers, the page\'s own try again brings every entry — no reload, no click: Cost '
     + 'Booked as worked out by hand, the Completed card\'s Actual Cost $79,000, and the line gone',
    asked && all && !rowsDiff(after, exp) && !noteDiff(after, exp) && actual === '$79,000' && !lineDiff(lineAfter, null),
    `tried again: ${asked}; every row in: ${all}; Actual Cost ${actual}; `
    + (rowsDiff(after, exp) || noteDiff(after, exp) || lineDiff(lineAfter, null)));
  ok(`(control)   and the empty states go with it: Cost Booked lists the entries, and the Activity Log all ${DOWN.rows.length}`,
    asked && all && Boolean(after) && after.empty === null && after.rows.length > 0
    && Boolean(logAfter) && logAfter.empty === null && logAfter.items === DOWN.rows.length,
    JSON.stringify([after && after.empty, logAfter]));
  ok('(control) no page errors', !pg.errors.length, pg.errors.join(' | '));
  await pg.ctx.close();
}

// ── The quiet book: a quiet season, its older rows' read failing ──────────
// The read of the last 90 days answers with none, whatever the day; the
// boot's older rows' read answers 500, and the page's first try again of it
// — the boot round's 3rd read of every row — is held until let through.
async function runQuiet(browser, cfg) {
  say(`\n${cfg.file} · a quiet season: every entry more than 90 days old, their read failing`);
  const retry = heldRetry();
  const pg = await openPage(browser, cfg, { book: QUIET, recent: () => false, backfill: 500, serve: retry.serve });
  const { page } = pg;
  await pg.fill.answered.p;
  const LINE = loadLine(QUIET, QUIET.projects.map(p => p.id), false);
  const shown = await lineComes(page, LINE, 10000);
  const line = await readLine(page);
  const card = await readCard(page);
  const log  = await readActivity(page);
  const recent = pg.reads.log.find(x => x.kind === 'recent');
  const rowsIn = await page.evaluate(() => getAllDailyRows().length);
  ok('(control) a quiet season — every entry more than 90 days old, the read of the last 90 days finding none, the older '
     + 'rows\' read failing: the line over the cards says the older entries could not be loaded — "' + LINE + '" — and '
     + 'Cost Booked "No daily entries loaded yet.", its note pointing to the line',
    pg.out && shown && Boolean(recent) && recent.sent === 0 && rowsIn === 0 && !lineDiff(line, LINE)
    && Boolean(card) && card.empty === 'No daily entries loaded yet.' && card.note === POINTER,
    `the 90-day read sent ${recent && recent.sent} rows; ${rowsIn} in hand; `
    + (lineDiff(line, LINE) || JSON.stringify([card && card.empty, card && card.note])));
  ok('  and the Activity Log says why it lists nothing — "' + ACTIVITY_OLD + '" — not "' + ACTIVITY_NONE + '", as if '
     + 'the season had none',
    Boolean(log) && log.empty === ACTIVITY_OLD && !log.items, JSON.stringify(log));
  // The page's own try again, let through.
  const asked = await Promise.race([retry.asked.p.then(() => true), sleep(12000).then(() => false)]);
  retry.release.open();
  const inHand = asked && await landed(page);
  const logAfter = await readActivity(page), lineAfter = await readLine(page);
  ok(`(control)   once the page's own try again lands — no reload, no click — the Activity Log lists the entries, all `
     + `${QUIET.rows.length}, and the line goes`,
    asked && inHand && Boolean(logAfter) && logAfter.empty === null && logAfter.items === QUIET.rows.length
    && !lineDiff(lineAfter, null),
    `tried again: ${asked}; every job's history in: ${inHand}; ` + (lineDiff(lineAfter, null) || JSON.stringify(logAfter)));
  ok('(control) no page errors', !pg.errors.length, pg.errors.join(' | '));
  await pg.ctx.close();
}

// ── The reload book: a poll's reload while every read of the rows fails ────
// A healthy boot; then every read of the rows answers 500 while `down`, and
// a colleague's save brings a poll's reload. The line shows at once, its
// 90-day read failing; the service stays down until the reload's own older
// rows' read — the reload round's 2nd read of every row — has failed too, and
// the reload's first try again of it — the 3rd — is held until the service is
// back. `older`: one job's one entry is 150 days old.
async function runReload(browser, cfg, older) {
  say(`\n${cfg.file} · a poll's reload while every read of the daily rows fails, `
      + (older ? 'one entry older than 90 days' : 'every entry within 90 days'));
  const D = await browserDays(browser, [5, 20, 35, 45, 60, 70, 140, 150, 170]);
  const BK = reloadBook(n => D[n], older);
  const held = { asked: deferred(), release: deferred() };
  let down = false;
  const pg = await openPage(browser, cfg, { book: BK, serve: read => {
    if (read.kind === 'full' && read.round === 2 && read.n === 3 && !read.offset) { held.asked.open(); return { hold: held.release.p }; }
    return down ? { status: 500 } : null;
  } });
  const { page } = pg;
  const today = await todayOf(page);
  const exp = expectedCard(BK, RP.all, { today });
  let card = await readCard(page);
  ok('(control) a healthy boot: every entry in hand, Cost Booked as worked out by hand',
    !rowsDiff(card, exp) && !noteDiff(card, exp), rowsDiff(card, exp) || noteDiff(card, exp));
  down = true;
  await pollAfterSave(pg);
  const LINE = loadLine(BK, BK.projects.map(p => p.id), true);
  const shown = await lineComes(page, LINE, 15000);
  // Whether the line came before the reload's own older rows' read was made.
  const early = shown && !readOf(pg.reads, 2, 2);
  const line = await readLine(page);
  card = await readCard(page);
  const log = await readActivity(page);
  const rowsIn = await page.evaluate(() => getAllDailyRows().length);
  ok('every read of the daily rows failing, a colleague\'s save brings a poll\'s reload: the jobs lose their rows — Cost '
     + 'Booked "No daily entries loaded yet.", its note pointing to the line, and the Activity Log "' + ACTIVITY_DOWN
     + '" — and one line over the cards says every entry could not be loaded, not only the older ones, at once, before '
     + 'the reload\'s own older rows\' read is made: "' + LINE + '"',
    pg.reads.recent === 2 && shown && early && !lineDiff(line, LINE) && rowsIn === 0 && Boolean(card)
    && card.empty === 'No daily entries loaded yet.' && card.note === POINTER && Boolean(log) && log.empty === ACTIVITY_DOWN,
    `90-day reads: ${pg.reads.recent}; the line ${shown ? (early ? 'at once' : 'after the older rows\' read') : 'not shown'}; `
    + `${rowsIn} rows in hand; ` + (lineDiff(line, LINE) || JSON.stringify([card && card.empty, card && card.note, log])));
  // The reload's own older rows' read fails too, the service still down; then
  // it answers again, and the page's own try again is let through.
  const failedToo = await until(() => Boolean(readOf(pg.reads, 2, 2)), 15000);
  down = false;
  held.release.open();
  const back = await page.waitForFunction(n => typeof projectsList !== 'undefined' && getAllDailyRows().length === n
    && projectsList.every(p => _drHistoryIn(p)) && !_jobFiguresTimer, BK.rows.length, { timeout: 15000, polling: 100 })
    .then(() => true, () => false);
  await frames(page);
  card = await readCard(page);
  const lineBack = await readLine(page);
  const tried = Boolean(readOf(pg.reads, 2, 3));
  ok('(control) the reload\'s own older rows\' read failing too, once the service answers the page\'s own try again '
     + 'brings every entry back — no reload, no click — Cost Booked as worked out by hand, and the line gone'
     + (older ? '' : ': the reload used to take the failed read for every job\'s whole history and never try again, '
       + '"No daily entries yet." staying'),
    failedToo && back && tried && !rowsDiff(card, exp) && !noteDiff(card, exp) && !lineDiff(lineBack, null),
    `older rows' read failed too: ${failedToo}; tried again: ${tried}; every entry back: ${back}; `
    + (card && card.empty ? `Cost Booked: "${card.empty}"` : rowsDiff(card, exp) || noteDiff(card, exp) || lineDiff(lineBack, null)));
  ok('(control) no page errors', !pg.errors.length, pg.errors.join(' | '));
  await pg.ctx.close();
}

// ── The shrink book: rows removed on the server before the try again ───────
async function runShrink(browser, cfg) {
  say(`\n${cfg.file} · rows removed on the server before the older rows' read is tried again`);
  const retry = heldRetry();
  const pg = await openPage(browser, cfg, { book: SHRINK, recent: gateRecent, backfill: 500, serve: retry.serve });
  const { page } = pg;
  await pg.fill.answered.p;
  const asked = await Promise.race([retry.asked.p.then(() => true), sleep(12000).then(() => false)]);
  // Two of California Sod's entries removed on the server meanwhile — a
  // payroll un-approve — so the try reads fewer rows than the 90-day read had.
  pg.rows.filter(r => r._projectId === 'cs').slice(0, 2).forEach(r => pg.rows.splice(pg.rows.indexOf(r), 1));
  retry.release.open();
  const inHand = asked && await landed(page);
  const recent = pg.reads.log.find(x => x.kind === 'recent'), tried = readOf(pg.reads, 1, 3);
  const card = await readCard(page), line = await readLine(page);
  const tip = await tipOf(page, 'cost|2025|done');
  ok('rows removed on the server before the try again — two of California Sod\'s four, so the try reads 3 rows where the '
     + '90-day read had 4 — and Rostraver Athletic\'s 2025 entry ($22,000) lands all the same: Cost Booked counts it in '
     + '2025, on Completed, and the line over the cards is gone',
    asked && inHand && Boolean(recent) && recent.sent === 4 && Boolean(tried) && tried.sent === 3
    && cellOf(card, '2025', 'done') === '$22,000'
    && same(jobRow(tip, 'Rostraver Athletic'), { cost: '$22,000', entries: '1', subs: ['now Complete'] }) && !lineDiff(line, null),
    `tried again: ${asked}; the 90-day read sent ${recent && recent.sent}, the try ${tried && tried.sent}; `
    + `2025 on Completed: ${cellOf(card, '2025', 'done')}; ${lineDiff(line, null)}`);
  ok('(control) no page errors', !pg.errors.length, pg.errors.join(' | '));
  await pg.ctx.close();
}

// ── The waits book: the jobs the line names ────────────────────────────────
// The older rows' read failing, and every try of it — the 90-day read and
// each job's own read answering — or, with `every`, every read of the rows
// failing, the 90-day read too.
async function runWaits(browser, cfg, every) {
  say(`\n${cfg.file} · ` + (every ? 'every read of the daily rows failing: jobs filed with Set years, none of their entries in hand'
    : 'the older rows\' read failing: the jobs waiting named, and the filed ones that count on their own dates'));
  const pg = await openPage(browser, cfg, { book: WAITS, recent: gateRecent, backfill: 500, serve: read => (
    read.kind === 'job' ? null : every || (read.kind === 'full' && read.round === 1 && read.n >= 3) ? { status: 500 } : null) });
  const { page } = pg;
  await pg.fill.answered.p;
  let waiting = WAITS.projects.map(p => p.id);
  if (every) {
    const want = loadLine(WAITS, waiting, true);
    const shown = await lineComes(page, want, 10000);
    const line = await readLine(page);
    const inHand = await page.evaluate(() => getAllDailyRows().length);
    ok('every read of the daily rows failing, the 90-day read too: no entry is in hand, and the line names no job as '
       + 'counting its entries on their own dates — not Kensington Oval nor Hempfield Park, filed with Set '
       + 'years, none of their entries in hand: "' + want + '"',
      pg.out && shown && inHand === 0 && !lineDiff(line, want), `${inHand} rows in hand; ${lineDiff(line, want)}`);
  } else {
    const want = loadLine(WAITS, waiting, false, keyedIn);
    const shown = await lineComes(page, want, 10000);
    const line = await readLine(page);
    ok('the older rows\' read failing, every job waits: the line names Kensington Oval — filed under 2023 with Set years, '
       + 'its entries in hand all keyed in on 11/02/2026, after that year — as counting its entries on '
       + 'their own dates "for now", not "until they are": the entries still to come could rule 2023 out too — "' + want + '"',
      pg.out && shown && !lineDiff(line, want), lineDiff(line, want));
    ok('  and it alone of the 2 jobs filed with Set years: not Hempfield Park, filed under 2026, its entry in hand dated '
       + '11/02/2026, in that year, which rules the year out whatever comes',
      Boolean(line.text) && line.text.includes(', and Kensington Oval, filed under 2023 with Set years, counts its entries ')
      && !/Hempfield Park|2 jobs filed/.test(line.text), line.text);
    // Jobs read whole by their own Daily Tracking's Reload, every step a click.
    const readOut = async id => {
      const why = await readWhole(pg, id);
      waiting = waiting.filter(x => x !== id);
      return { why, want: loadLine(WAITS, waiting, false, keyedIn), line: await readLine(page) };
    };
    let r = await readOut('cs');
    ok('California Sod read whole: 4 jobs still waiting, under 3 names, are named — in order of name, the name two of '
       + 'them share once, with how many: "for Baldwin Oval (2 jobs), Hempfield Park and Kensington Oval", not "for 4 '
       + 'jobs" — "' + r.want + '"',
      !r.why && r.want.includes(' for Baldwin Oval (2 jobs), Hempfield Park and Kensington Oval, ') && !lineDiff(r.line, r.want),
      r.why || lineDiff(r.line, r.want));
    r = await readOut('ko');
    ok('Kensington Oval read whole too: the two waiting jobs that share a name said once, with how many — "for Baldwin '
       + 'Oval (2 jobs) and Hempfield Park" — and no job named as counting its entries on their own dates, Hempfield '
       + 'Park\'s entry in 2026 ruling its year out: "' + r.want + '"',
      !r.why && r.want.includes(' for Baldwin Oval (2 jobs) and Hempfield Park, ') && !lineDiff(r.line, r.want),
      r.why || lineDiff(r.line, r.want));
  }
  ok('(control) no page errors', !pg.errors.length, pg.errors.join(' | '));
  await pg.ctx.close();
}

// ── The namesake book: a filed job whose name another waiting job shares ───
// The older rows' read failing, and every try of it; the 90-day read and each
// job's own read answering.
async function runNamesake(browser, cfg) {
  say(`\n${cfg.file} · a filed job whose name another job waiting shares`);
  const pg = await openPage(browser, cfg, { book: NAMESAKE, recent: gateRecent, backfill: 500, serve: read => (
    read.kind === 'full' && read.round === 1 && read.n >= 3 ? { status: 500 } : null) });
  const { page } = pg;
  await pg.fill.answered.p;
  let waiting = NAMESAKE.projects.map(p => p.id);
  const want = loadLine(NAMESAKE, waiting, false, keyedIn);
  const shown = await lineComes(page, want, 10000);
  const line = await readLine(page);
  const BY_YEAR = ', and a job filed under 2023 with Set years counts its entries on their own dates for now; ';
  ok('the older rows\' read failing, every job waits, two of them called Kensington Oval — one completed and filed under '
     + '2023 with Set years, its entries in hand all keyed in on 11/02/2026, the other in progress: the line tells the '
     + 'filed one by its year, not by the name both carry — "' + want + '", not "…, and Kensington Oval, filed under 2023 '
     + 'with Set years, counts its entries …"',
    pg.out && shown && want.includes(BY_YEAR) && !lineDiff(line, want), lineDiff(line, want));
  // Jobs read whole by their own Daily Tracking's Reload, every step a click.
  const readOut = async id => {
    const why = await readWhole(pg, id);
    waiting = waiting.filter(x => x !== id);
    return { why, want: loadLine(NAMESAKE, waiting, false, keyedIn), line: await readLine(page) };
  };
  let r = await readOut('cs');
  ok('California Sod read whole: the two called Kensington Oval wait, their name said once, with how many, and the filed '
     + 'one told by its year — "' + r.want + '"',
    !r.why && r.want.includes(' for Kensington Oval (2 jobs), ') && r.want.includes(BY_YEAR) && !lineDiff(r.line, r.want),
    r.why || lineDiff(r.line, r.want));
  r = await readOut('k2');
  ok('(control) the Kensington Oval in progress read whole too: the filed one waits alone, its name its own, and the line '
     + 'says it — "' + r.want + '"',
    !r.why && r.want.includes(' for Kensington Oval, ')
    && r.want.includes(', and Kensington Oval, filed under 2023 with Set years, counts its entries ') && !lineDiff(r.line, r.want),
    r.why || lineDiff(r.line, r.want));
  ok('(control) no page errors', !pg.errors.length, pg.errors.join(' | '));
  await pg.ctx.close();
}

// ── The twin book: the advice names no name two jobs named share ───────────
const TWIN_ALL = `Includes 2 entries ($9,000) on ${HN} dated in a later year than its Projected Completion 09/30/2024: `
  + 'every entry on that completed job is dated after the year it finished.' + TAIL_THE('2024');
const TWIN_26 = `Includes 2 entries ($9,000) on ${HN} dated in a later year than its Projected Completion 09/30/2024: `
  + `every entry on that completed job is dated after the year it finished. Includes 2 entries ($7,500) on ${HN} dated `
  + 'in a later month than its Projected Completion 05/15/2026: every entry on that completed job is dated after it.'
  + ' If that is history keyed in late, Set years can file a job under the year it finished, where every entry on it is '
  + 'dated after that year, and its entries then count there, with no month; on the other, the entries need the dates '
  + 'the work was done; if a job ran late, its Projected Completion needs moving; if the entries are warranty or '
  + 'punch-list visits, they already count where they belong.';
async function runTwin(browser, cfg) {
  say(`\n${cfg.file} · two jobs called Hempfield North in one note`);
  const { ctx, page, errors } = await openPage(browser, cfg, { book: TWIN });
  const o = { today: await todayOf(page) };
  let exp  = expectedCard(TWIN, RP.all, o);
  let card = await readCard(page);
  ok('(control) under All years only the Hempfield North finished in 2024 is named — the other\'s entries are in 2026, '
     + 'the year it finished — and the advice is for that one job: "' + TWIN_ALL + '"',
    !rowsDiff(card, exp) && Boolean(card) && card.note === TWIN_ALL && !noteDiff(card, exp),
    rowsDiff(card, exp) || noteDiff(card, exp));
  const picked = await choose(page, SN.y26);
  exp  = expectedCard(TWIN, SN.y26, o);
  card = await readCard(page);
  const link = card && card.links.length === 1 ? card.links[0] : null;
  ok('2026: one note names both jobs called Hempfield North — the one finished in 2024, its entries keyed in in May, which '
     + 'Set years can file, and the one finished 05/15/2026 and worked in June and July, which it cannot — and its advice '
     + 'names neither, the name telling them apart no better: "a job under the year it finished, where every entry on it '
     + 'is dated after that year, …; on the other, …", not "Hempfield North under 2024, …; on Hempfield North, …": "'
     + TWIN_26 + '"',
    picked && !rowsDiff(card, exp) && Boolean(card) && card.note === TWIN_26 && !noteDiff(card, exp)
    && Boolean(link) && link.onclick === "openHomeYears('done','2024','2024')" && link.onclick === exp.setYears,
    rowsDiff(card, exp) || noteDiff(card, exp) || JSON.stringify(card && card.links));
  ok('(control) no page errors', !errors.length, errors.join(' | '));
  await ctx.close();
}

// Every book, on one page.
async function runPage(browser, cfg) {
  const acc = { n: 0, named: [], worded: [] };
  await runMain(browser, cfg, acc);
  await runLate(browser, cfg, acc);
  await runSlipped(browser, cfg, acc);
  await runFiled(browser, cfg, acc);
  await runNaming(browser, cfg, acc);
  await runWording(browser, cfg, acc);
  say(`\n${cfg.file} · every breakdown above`);
  ok(`every figure's breakdown is headed with its tile's label — Cost Booked, On Completed Jobs, On Jobs In `
     + `Progress, On Awarded Jobs, On Other Jobs, Jobs With Entries (${acc.n} breakdowns)`,
    acc.n > 0 && !acc.named.length, acc.named.slice(0, 4).join(' | '));
  ok(`every breakdown says what it counts — and a money figure's, that its entries are costed as the job's Actual `
     + `Cost is, not "as on Cost Tracking" (${acc.n} breakdowns)`,
    acc.n > 0 && !acc.worded.length, acc.worded.slice(0, 2).join(' | '));
  await runGate(browser, cfg);
  await runPaged(browser, cfg);
  await runRetry(browser, cfg);
  await runPoll(browser, cfg);
  await sideBySide(() => runSeason(browser, cfg), () => runHidden(browser, cfg), () => runUntitled(browser, cfg),
    () => runNames(browser, cfg), () => runTwin(browser, cfg));
  await sideBySide(() => runFour(browser, cfg), () => runVisit(browser, cfg), () => runRemedy(browser, cfg),
    () => runLink(browser, cfg), () => runRefile(browser, cfg));
  await sideBySide(() => runOutage(browser, cfg), () => runDown(browser, cfg), () => runQuiet(browser, cfg),
    () => runShrink(browser, cfg), () => runWaits(browser, cfg, false));
  await sideBySide(() => runReload(browser, cfg, false), () => runReload(browser, cfg, true), () => runWaits(browser, cfg, true),
    () => runNamesake(browser, cfg));
  await runReturns(browser, cfg);
  await runOdd(browser, cfg);
  await runTouch(browser, cfg);
}

(async () => {
  const browser = await chromium.launch(fs.existsSync(CHROME) ? { executablePath: CHROME } : {});
  // Turf and Paving side by side; a page that stops short is a failure.
  const runs = PAGES.map(cfg => {
    const buf = [];
    const done = lines.run(buf, () => runPage(browser, cfg)).catch(e => {
      failed++;
      buf.push(`  ✗ ${cfg.file}: the checks stopped short — ${e && e.stack ? e.stack : e}`);
    });
    return { buf, done };
  });
  try {
    for (const r of runs) {
      await r.done;
      r.buf.splice(0).forEach(l => console.log(l));
    }
  } finally {
    runs.forEach(r => r.buf.splice(0).forEach(l => console.log(l)));
    await browser.close();
    server.close();
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
