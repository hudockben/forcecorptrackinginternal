/* eslint-disable no-undef, no-unused-vars */
'use strict';
/*
 * The phone Daily Entry form's save as every job page had it up to
 * cb7223c (tracker.html, paving.html, kiewit-pinetree.html and
 * kiewit-mansio.html carried it word for word), kept here as it was so the
 * tests can run what a phone still open on that build sends.
 *
 * It put a code block's Quantity on every ticked crew member's row
 * (`quantity: b.quantity` inside `checkedEmps.forEach`), so a crew of 3
 * putting down 100 SY was stored as 300, and with no crew ticked a typed
 * quantity was dropped (the machines' rows carry 0). The server now counts
 * such a save's quantity once (api/lib/qty-once.js); the form as it is now
 * puts it on one row and says qtyOnce.
 *
 * Used by scripts/test-qty-once-sql.js (run in a vm over stand-in form
 * fields, its save sent to the real api/daily-rows.js) and
 * scripts/test-mob-qty-once-browser.js (put in place of the page's own on an
 * open page, as a tab loaded before the fix still runs it).
 *
 * Not loaded by any page.
 */
async function submitMobileEntry() {
  const projId    = document.getElementById('mob-project').value;
  const date      = document.getElementById('mob-date').value;
  const fieldType = document.getElementById('mob-field-type').value;
  const checkedEmps = [...document.querySelectorAll('.mob-emp-cb:checked')].map(cb => cb.value);
  const entryNotes  = (document.getElementById('mob-notes')?.value || '').trim();

  // Collect all code blocks
  const codeBlocks = [...document.querySelectorAll('#mob-code-blocks .mob-code-block')].map(el => {
    const idx = el.dataset.blockIdx;
    return {
      cc:       el.querySelector(`.mob-cc-sel[data-block="${idx}"]`)?.value   || '',
      sc:       el.querySelector(`.mob-sc-sel[data-block="${idx}"]`)?.value   || '',
      hours:    parseFloat(el.querySelector(`.mob-hrs-inp[data-block="${idx}"]`)?.value)  || 0,
      jobClass: el.querySelector(`.mob-jc-sel[data-block="${idx}"]`)?.value   || '',
      rate:     parseFloat(el.querySelector(`.mob-rate-inp[data-block="${idx}"]`)?.value) || 0,
      quantity: parseFloat(el.querySelector(`.mob-qty-inp[data-block="${idx}"]`)?.value)  || 0,
    };
  });

  // Collect every equipment block — each piece carries its own hours and operator
  const equipBlocks = _mobCollectEquipBlocks();

  if (!projId)              { alert('Please select a project.'); return; }
  if (!date)                { alert('Please select a date.'); return; }
  if (checkedEmps.length === 0 && equipBlocks.length === 0) { alert('Select at least one employee or add equipment.'); return; }
  if (checkedEmps.length > 0 && codeBlocks.every(b => b.hours <= 0)) { alert('Enter hours in at least one code block.'); return; }
  const eqNoName = equipBlocks.findIndex(e => !e.name);
  if (eqNoName >= 0) { alert(`Pick the machine for Equipment ${eqNoName + 1}, or clear its hours.`); return; }
  const eqNoHours = equipBlocks.find(e => e.hours <= 0);
  if (eqNoHours) { alert(`Enter hours for ${eqNoHours.name}, or remove it.`); return; }

  const proj = getProj(projId);
  if (!proj) { alert('Project not found.'); return; }

  // Build per-employee rate/job_class lookup from stored employee list
  const isPW = proj.prevailing_wage || false;
  // Below level 3 the form reads no rate: the rows go without money, and the
  // server prices them from the lists (api/lib/daily-money.js).
  const costFree = typeof perm !== 'undefined' && Boolean(perm) && perm.canSeeJobCost === false;
  const empRateMap = {};
  (lists.employees || []).forEach(e => {
    empRateMap[e.name] = costFree ? { job_class: e.job_class || '' } : {
      job_class: e.job_class || '',
      rate: isPW ? (parseFloat(e.prevailing_rate) || 0) : (parseFloat(e.non_prevailing_rate) || 0),
    };
  });

  const newRows = [];
  // First labor row created for each employee — the row an operator's equipment
  // merges onto, so one machine stays on the same line as its operator's time.
  const primaryRowByEmp = {};

  // One labor row per employee per code block
  codeBlocks.forEach(b => {
    if (b.hours <= 0 && checkedEmps.length > 0) return;
    checkedEmps.forEach(emp => {
      const empData = empRateMap[emp] || {};
      const row = {
        id: uid(), date, field_type: fieldType, employee: emp,
        cost_code: b.cc, sub_code: b.sc,
        job_class: b.jobClass || empData.job_class || '',
        rate: empData.rate || 0, labor_hours: b.hours,
        equipment: '', equip_unit_cost: 0, equip_hours: 0,
        material: '', supplier: '', po_num: '', units_purchased: 0, unit_cost: 0, material_cost: 0,
        quantity: b.quantity, num_laborers: 0, notes: entryNotes,
      };
      newRows.push(row);
      if (!primaryRowByEmp[emp]) primaryRowByEmp[emp] = row;
    });
  });

  // Equipment. The first piece assigned to an operator rides on that operator's
  // labor row; every additional piece — and any piece whose operator isn't on the
  // crew — gets its own row, still credited to the operator when one was picked.
  // Rows without an operator stay unattributed (shared equipment), as before.
  const firstBlock = codeBlocks[0] || {};
  equipBlocks.forEach(eq => {
    const primary = eq.operator ? primaryRowByEmp[eq.operator] : null;
    if (primary && !primary.equipment) {
      primary.equipment       = eq.name;
      primary.equip_unit_cost = eq.uc;
      primary.equip_hours     = eq.hours;
      return;
    }
    newRows.push({
      id: uid(), date, field_type: fieldType, employee: eq.operator || '',
      cost_code: firstBlock.cc || '', sub_code: firstBlock.sc || '', job_class: '',
      rate: 0, labor_hours: 0,
      equipment: eq.name, equip_unit_cost: eq.uc, equip_hours: eq.hours,
      material: '', supplier: '', po_num: '', units_purchased: 0, unit_cost: 0, material_cost: 0,
      quantity: 0, num_laborers: 0, notes: entryNotes,
    });
  });

  if (newRows.length === 0) { alert('Nothing to submit.'); return; }
  // Built without money below level 3 (above): none of its keys is kept on them.
  if (costFree) newRows.forEach(r => { ['rate', 'equip_unit_cost', 'unit_cost', 'material_cost'].forEach(k => { delete r[k]; }); });

  // Persist last project
  // Never in the way of the save below: with storage full it threw first.
  try { localStorage.setItem('mob_last_proj', projId); } catch { _fctSetMakingRoom('mob_last_proj', projId); }

  // Save state for Repeat Last Entry
  _mobLastEntry = { projId, fieldType, codeBlocks, checkedEmps, equipBlocks,
    notes: entryNotes,
    // legacy fields for badge summary
    cc: codeBlocks[0]?.cc, sc: codeBlocks[0]?.sc, hours: codeBlocks[0]?.hours };

  // Add to project and save
  if (!proj.dailyRows) proj.dailyRows = [];
  proj.dailyRows.push(...newRows);
  // The rows are saved by drPostBulk below; the job record is unchanged
  // (_projBlob leaves the rows out), so it is not saved. Sent, this page's
  // copy of the job went over the server's whole, and a phone's copy, held
  // while a crew fills in the day, can be minutes old: an invoice the office
  // keyed on the job meanwhile was gone. The job list's stamp still moves, so
  // other pages read the jobs again. Before the jobs have loaded nothing is
  // written: saveProject's banner said the entry was not saved and to make it
  // again, though drPostBulk saved it, and the labour went in twice.
  if (_projectsLoaded) saveProjectIndex();

  // Sync to DB row-by-row table
  try { await drPostBulk(projId, newRows); } catch(e) { console.warn('drPostBulk failed:', e.message); }

  // #3 — Update badge
  updateMobEntryBadge();

  const empCount     = checkedEmps.length;
  const blockSummary = codeBlocks.filter(b=>b.hours>0).map(b=>`${b.cc||'?'} ${b.hours}h`).join(' · ');
  const equipLabel   = equipBlocks.length
    ? ' + ' + equipBlocks.map(e => `${e.name} (${e.hours}h${e.operator ? ' — ' + e.operator : ''})`).join(', ')
    : '';
  const msg = `${newRows.length} row${newRows.length!==1?'s':''} added — ${empCount} emp · ${blockSummary}${equipLabel}`;

  renderMobileEntryForm(msg);
}

module.exports = { source: submitMobileEntry.toString() };
