# Mathis company knowledge loop: owner's request and first sketch (not built)

## The owner's words (2026-12-21, "few things to add to the list that do not need built right now")

"id like to get mathis to be able to learn from the conversation. a knowledge feedback loop. For example:
An employee investigates why a football field project exceeded its budget. Claude identifies that equipment hours were significantly underestimated.
The employee or authorized manager can submit this finding for review.
Once approved, the information becomes part of the company's shared knowledge and can be referenced in future analyses.
I want the system to distinguish between:
* Verified company facts.
* AI-generated observations.
* Unverified assumptions.
* Approved management decisions.
AI-generated conclusions should never automatically become authoritative financial or operational facts."

Place in the order: added at the END of the list (after small fixes) unless the owner moves it. Not to be built now.

## First sketch (for the plan later; nothing decided beyond the owner's words)

Four labels, each shown on every item and every time Mathis uses one:
- Verified company fact: the system's own records (daily tracking, POs, invoices, bid items, timesheets), always read live at the reader's level, with the records cited. A knowledge item never replaces a record; where an item and today's records disagree, the records win and Mathis says so.
- AI observation: what Mathis concluded from records (e.g. "equipment hours on Field X ran about 40% over the bid"), stored with the question, the records and the figures as of that day. Never treated as a fact.
- Unverified assumption: a cause or claim someone stated without support in the records (e.g. "the rain delays caused it").
- Approved management decision: a lesson or rule an authorized person approved (e.g. "bid equipment hours on synthetic turf fields at the higher rate from now on"), with who approved it, when, and what it was based on.

Flow: an answer in a Mathis conversation gets "Submit for review" (by the person who asked, or a manager). It becomes a draft item, labelled AI observation or assumption, holding the evidence snapshot. A reviewer approves (as a finding or as a management decision), edits, sends back, or rejects; every step is logged. Approved items can be retired or replaced later, never silently edited.

Guardrails: nothing Mathis writes becomes a fact or decision without a person's approval; approval never changes any record, bid, estimate or rate by itself (at most Mathis suggests, and the person makes the change through the normal confirm card); items carry their division and the level their content needs, so a finding with money is shown only to level 3/admin (the "match the pages" rules); Mathis cites each item with its label, approver and date, and keeps observations and assumptions out of figures.

Questions for the owner when it is planned:
1. Who may approve: division level 3, division admin, company admin, or a named approver role? A second approver for money findings?
2. Who may submit: anyone who can see the data, or level 2 and up?
3. Do approved items expire or come up for review (e.g. yearly)?
4. Should approved production-rate lessons feed bid checks and the production-rate answers (as context, never replacing the records)?
5. Where people browse the knowledge: a "Company knowledge" area in the Mathis library, by division and job?

## Owner's answers (2026-12-21, same day)

Their words: "1) level 3 or up 2) anyone who can see the data 3)dont need to expire unless they get off the board once decisioned 4) skip for now 5) that's fine but will it add nuance onto answer?"

1. Approvers: level 3 or up (level 3, admin, platform admin) in the item's division.
2. Submitters: anyone who can see the data the finding is about.
3. No expiry. Read as: a submission stays on the review board until it is decided (approved or rejected), then it comes off the board; approved items stay in the company knowledge with no expiry date. (Reading told to the owner to correct if wrong.)
4. Production-rate lessons feeding bid checks: skipped for now.
5. Browse in a "Company knowledge" section of the Mathis library by division and job: fine. Their question "will it add nuance onto answer?": answered yes, recommended as: only APPROVED items (findings and management decisions) are used in answers, and only when one bears directly on the question; one short labelled line under the answer (label, who approved, when, open link), within the "answer only what was asked" rule (2026-12-16: no extra tables, no flagging notes); if today's records disagree with an approved item, one line says so and the records win; pending submissions, AI observations and assumptions are not woven into answers, only shown when someone asks about them or browses; the line is shown only to readers who may see the data in it (money findings level 3/admin). Asked the owner to confirm "approved items only".

## Owner's choice on answers (2026-12-21, same day)

Asked "Should answers use only approved knowledge, as one short labelled line?", the owner chose "Include observations too".
So answers may carry, when an item bears directly on the question: approved items (findings and management decisions) AND AI observations, each as one short labelled line. An observation's line says plainly that it is an AI observation that no one has reviewed (or that it is awaiting review), so it never reads as a fact; it is never used in a figure. Not included: rejected items (never shown), and unverified assumptions (the owner named observations only; shown only when someone asks or browses). Still: only when an item bears directly on the question, records win when they disagree, and the reader's level decides what they see.
