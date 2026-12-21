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
