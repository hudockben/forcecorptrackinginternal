'use strict';
/* Mathis — the tools the model may call, and what happens when it calls them.
 *
 * Phase 1 and 2 prefetched exactly one division's digest and handed it over. A
 * tool loop replaces that: the model asks for what it needs, which is what lets
 * it drill down, and lets somebody who holds two divisions get an answer that
 * covers both. Widening what the model can reach is the whole point, so the
 * narrowing has to move somewhere it cannot be talked out of.
 *
 * It moves here, and it is two rules.
 *
 *   THE ENUM IS BUILT PER REQUEST, FROM THIS CALLER'S SCOPE. A static list of
 *   every division would tell a paving foreman that a quarry and an
 *   intercompany division exist — the tool schema is prompt text the model can
 *   quote. What a user cannot reach, they should not be able to read the name
 *   of. So the enum is the intersection of their live scope with the divisions
 *   that have a digest, and for someone holding one division it has one entry.
 *
 *   THE ENUM IS NOT THE CHECK. A schema is a hint to the model, not a
 *   constraint on the bytes that come back: a model can emit any string, and a
 *   `strict` flag is a promise from the API rather than a guarantee from this
 *   process. So every handler re-resolves the division it was handed through
 *   the same resolveDivision the endpoint uses, against roles re-read from the
 *   database on this turn. If the two ever disagree, the check wins.
 *
 * Tool results are digests — the same objects Phase 2 built, unchanged — so a
 * figure the model sees is a figure this server fetched and authorised, and the
 * widget renders it from the digest rather than out of the reply.
 */

const ctx     = require('./mathis-context');
const digests = require('./mathis-digests');
const help    = require('./mathis-help');
const data    = require('./mathis-data');

// Divisions with a digest behind them. Anything else is answered by saying
// what is missing, not by a tool that returns an apology as if it were data.
// Divisions the nightly snapshot writes history for.
const JOB_HISTORY_DIVISIONS = ['turf', 'paving', 'kiewit', 'mansio'];

const SUPPORTED = ['turf', 'paving', 'kiewit', 'mansio', 'quarry', 'dust', 'trucking',
                   'intercompany', 'payroll', 'scheduler', 'executive', 'fuel_admin',
                   'purchase_orders'];

// The field-side keys. These are not divisions you get FIGURES for — they are
// queues you have your OWN rows in, so they belong to a different tool with a
// different promise: nobody else's records, ever.
const PERSONAL_AREAS = ['timesheet', 'fuel', 'driver', 'quarry_sales', 'safety'];

const HUMAN = {
  turf: 'Turf Management', paving: 'Paving', kiewit: 'Kiewit Pinetree',
  mansio: 'Kiewit Mansio',
  quarry: 'Quarry', dust: 'Dust Control', trucking: 'Trucking',
  intercompany: 'Intercompany', payroll: 'Payroll', scheduler: 'Scheduler',
  executive: 'Executive', fuel_admin: 'Fuel Administration',
  purchase_orders: 'Purchase Orders',
};

const MAX_LIMIT = digests.MAX_JOB_ROWS;

/* What the widget asking can draw, as it says in its request body.
 *
 * A tool whose answer is a kind of digest only the newer widget renders is
 * offered only to a widget that says it renders that kind. Users keep tabs
 * open for days, so for a while after a deploy older copies of mathis.js are
 * still asking — and an older copy handed a digest it has no renderer for
 * drops it without a word, while the reply refers to a table that never
 * draws. Not offering the tool to that copy keeps its answers whole.
 *
 * A capability is a CLAIM about the screen, never a permission: the tool it
 * unlocks still re-checks every level it reads. Adding one later (a document
 * library, say) is a key here and an entry in RENDER_FOR_TOOL. */
const RENDER_CAPS = ['query'];
const RENDER_FOR_TOOL = { query_data: 'query' };
const MAX_RENDERS = 8;

/** The known capabilities in a request body's `renders`; anything else is ignored. */
function rendersFrom(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const r of raw.slice(0, MAX_RENDERS)) {
    if (typeof r !== 'string' || r.length > 24) continue;
    const k = r.trim().toLowerCase();
    if (RENDER_CAPS.includes(k) && !out.includes(k)) out.push(k);
  }
  return out;
}

/** True when `name` needs a capability the asking widget did not claim. */
function needsUnclaimedRender(name, renders) {
  const need = RENDER_FOR_TOOL[name];
  return Boolean(need) && !(Array.isArray(renders) && renders.includes(need));
}

/** The divisions this caller may actually be given figures for. */
function reachableDivisions(scope) {
  return SUPPORTED.filter(d => scope.includes(d));
}

/**
 * The personal queues this caller can be shown their own rows in.
 *
 * 'timesheet' is always offered. Every one of these reads only rows keyed to
 * this user, and refusing somebody their own hours because an administrator
 * never ticked a box would be a strange kind of security.
 */
function personalAreas(scope) {
  const areas = PERSONAL_AREAS.filter(a => a === 'timesheet' || scope.includes(a));
  return areas.length ? areas : ['timesheet'];
}

const AREA_LABEL = {
  timesheet:    'timesheet entries — hours logged, what is still in draft',
  fuel:         'fuel fill-ups they submitted',
  driver:       'hauls the dispatcher has assigned to them',
  quarry_sales: 'scale-house loads they recorded',
  safety:       'safety documents they have been asked to read, and which of them they have signed',
};

/**
 * query_data's definition, built from what THIS caller can reach: the dataset
 * enum and every field list are theirs. The shape of a query is described
 * once; the datasets are listed compactly, one line each.
 */
function queryDataTool(catalog) {
  const lines = catalog.map(d =>
    `- ${d.key}: ${d.about}.${d.dateField ? ` Dated by ${d.dateField}.` : ''} Fields: ${d.fields.join(', ')}.`);
  return {
    name: 'query_data',
    description:
      'Filter, group and total the company\'s own records — the tool for any question the division figures do not answer directly: "man-hours per ton by week", "which vendors did we spend most with", "every day this machine ran last month", "who worked on this job and how many hours", "what is booked on this job this week". You name a dataset and the fields; this server reads the rows this user is allowed to see and does the arithmetic. It never runs anything you write. '
      + 'Shape: filters [{field, op, value}] (ops: eq, ne, in, not_in, contains, not_contains, starts_with, gt, gte, lt, lte, between, is_empty, not_empty; text matches ignore case); date_from / date_to (YYYY-MM-DD) on the dataset\'s date; group_by up to 3 fields, and a date field may be bucketed as "date:week", "date:month", "date:quarter", "date:year" or "date:day"; metrics [{fn, field}] with fn count, count_distinct, sum, avg, min, max, ratio (sum of field over sum of `per`, e.g. quantity per labor_hours) or per_day (sum of field over the number of distinct days); with no group_by and no metrics you get the matching rows themselves, `columns` choosing which fields. '
      + 'Call it as many times as the question needs, e.g. once per dataset when following one job across several. Each result says which divisions it covers and which it left out and why — read that before stating a total. '
      + 'Datasets available to this user:\n' + lines.join('\n'),
    input_schema: {
      type: 'object',
      properties: {
        dataset: { type: 'string', enum: catalog.map(d => d.key), description: 'Which dataset to read. Only the values listed are available to this user.' },
        filters: {
          type: 'array',
          maxItems: 12,
          items: {
            type: 'object',
            properties: {
              field: { type: 'string' },
              op: { type: 'string', enum: ['eq', 'ne', 'in', 'not_in', 'contains', 'not_contains', 'starts_with', 'gt', 'gte', 'lt', 'lte', 'between', 'is_empty', 'not_empty'] },
              value: { description: 'A value; a list for in / not_in; [low, high] for between; omitted for is_empty / not_empty.' },
            },
            required: ['field', 'op'],
          },
        },
        date_from: { type: 'string', description: 'YYYY-MM-DD, inclusive.' },
        date_to: { type: 'string', description: 'YYYY-MM-DD, inclusive.' },
        group_by: { type: 'array', maxItems: 3, items: { type: 'string' }, description: 'Fields to group by; a date field may carry a bucket, e.g. "date:month".' },
        metrics: {
          type: 'array',
          maxItems: 8,
          items: {
            type: 'object',
            properties: {
              fn: { type: 'string', enum: ['count', 'count_distinct', 'sum', 'avg', 'min', 'max', 'ratio', 'per_day'] },
              field: { type: 'string' },
              per: { type: 'string', description: 'For ratio: the field to divide by.' },
            },
            required: ['fn'],
          },
        },
        columns: { type: 'array', maxItems: 20, items: { type: 'string' }, description: 'For a plain list of rows: which fields to show.' },
        sort: {
          type: 'object',
          properties: { by: { type: 'string' }, dir: { type: 'string', enum: ['asc', 'desc'] } },
          required: ['by'],
        },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Rows or groups to return. Totals still cover everything matched.' },
      },
      required: ['dataset'],
    },
  };
}

/**
 * The tool definitions for one request. `scope` must be the freshly computed
 * division scope, not anything the client sent.
 *
 * Returns [] when there is nothing to offer beyond the caller's own timesheet —
 * which is itself a tool, because a field employee asking about their hours is
 * the most common question this thing will ever get.
 */
/**
 * `division` is the page the user is standing on, and it decides one thing
 * only: whether get_help is offered. Help is written for the three job pages
 * and nothing else, so a quarry foreman is not handed a tool that would
 * describe somebody else's screen to them as if it were theirs.
 */
/**
 * `opts.renders` is what the asking widget can draw (rendersFrom of its
 * request body). A tool whose digest needs a capability it did not claim is
 * left out, so a widget that claims nothing gets the tool set it was built
 * against.
 */
function toolsFor(scope, division, authz, opts) {
  const renders = (opts && Array.isArray(opts.renders)) ? opts.renders : [];
  const reachable = reachableDivisions(scope);
  const tools = [];

  if (reachable.length) {
    tools.push({
      name: 'get_division_figures',
      description:
        'Fetch the current figures for one division the user has access to. Returns a digest: the figures themselves plus a "limits" list describing what this division\'s data cannot answer. Call it once per division you need. Available: '
        + reachable.map(d => `${d} (${HUMAN[d]})`).join(', ')
        // Naming turf, paving and kiewit here to explain `limit` would tell a
        // quarry foreman those divisions exist. The sentence is division-free
        // for the same reason the enum is scoped.
        + '. A division that runs jobs returns per-job financials, its purchase orders, its cost-code catalogue, its equipment roster and hours, its employee roster and job assignments, and a count of the paperwork on file — file names only, never contents. Pay rates and worked hours come back only for callers whose access level includes them; the digest says which. Without `job` it reads the most recent handful, which `limit` sizes; with `job` it searches every job in the division by name and number.',
      input_schema: {
        type: 'object',
        properties: {
          division: {
            type: 'string',
            enum: reachable,
            description: 'Which division to read. Only the values listed are available to this user.',
          },
          job: {
            type: 'string',
            maxLength: 80,
            description: 'A job name or job number to look up. Use this WHENEVER the user names a specific job — it searches every job in the division, while the default read is only the most recent handful. Partial names match.',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: MAX_LIMIT,
            // Naming the job divisions here would tell a quarry foreman they
            // exist, for the sake of a hint the digest itself already gives.
            description: `How many of the most recent jobs to read. Ignored by a division that does not run jobs. Defaults to ${digests.DEFAULT_JOB_ROWS}, capped at ${MAX_LIMIT}.`,
          },
        },
        required: ['division'],
      },
    });
  }

  const areas = personalAreas(scope);
  tools.push({
    name: 'get_my_records',
    description:
      "Fetch the asking user's OWN records from one of their queues. Nobody else's are available through this or any other tool, in aggregate or otherwise. Available: "
      + areas.map(a => `${a} (${AREA_LABEL[a]})`).join('; ')
      + '. Timesheet data carries no pay rate, so it cannot answer anything about money.',
    input_schema: {
      type: 'object',
      properties: {
        area: {
          type: 'string',
          enum: areas,
          description: 'Which of the user\'s own queues to read. Only the values listed are available.',
        },
      },
      required: ['area'],
    },
  });

  // Written-down help about the screen, offered only where something is
  // actually written. Mathis cannot see the page — the browser sends a
  // message, a division and a thread id — so without this the honest answer to
  // "where do I click" is "I don't know", and the tempting one is a menu path
  // that does not exist.
  //
  // A tool rather than part of the system prompt, so nobody asking about
  // profit pays for a paragraph about the upload button.
  // Movement over time, for the divisions that run jobs. A separate tool
  // rather than a block on every job digest: most questions are about now, and
  // a series of ninety days would ride along with all of them for the few that
  // are not.
  const jobDivs = reachable.filter(d => JOB_HISTORY_DIVISIONS.includes(d));
  if (jobDivs.length) {
    tools.push({
      name: 'get_job_history',
      description:
        'How a job division has MOVED over time — contract, cost and projected profit per day, and how far each job has shifted across the window. This is the only history in the system: everything else you can fetch is today. It comes from a nightly snapshot, so it begins the night that snapshot started running and answers nothing about a period before that. Use it for "how has this trended", "what changed this month", "is this getting worse". Available: '
        + jobDivs.map(d => `${d} (${HUMAN[d]})`).join(', ') + '.',
      input_schema: {
        type: 'object',
        properties: {
          division: {
            type: 'string',
            enum: jobDivs,
            description: 'Which division to read. Only the values listed are available to this user.',
          },
          days: {
            type: 'integer',
            minimum: 1,
            maximum: digests.MAX_HISTORY_DAYS,
            description: `How many days back to look. Defaults to ${digests.DEFAULT_HISTORY_DAYS}, capped at ${digests.MAX_HISTORY_DAYS}. Asking for more than has been captured is not an error — the digest says how far back it actually goes.`,
          },
        },
        required: ['division'],
      },
    });
  }

  // The data engine: any filter, grouping and total over the company's own
  // records, tiered by level. Offered whenever the caller can read at least
  // one dataset; its enum and field lists are built from what THEY can reach,
  // for the same reason get_division_figures' enum is.
  // `authz` must be this turn's, re-read like `scope`; without it the tool is
  // simply not offered. Nor is it to a widget that cannot draw its table —
  // see RENDER_CAPS.
  if (!needsUnclaimedRender('query_data', renders)) {
    const catalog = authz ? data.catalogFor(authz) : [];
    if (catalog.length) {
      tools.push(queryDataTool(catalog));
    }
  }

  const topics = help.topicsFor(division);
  if (topics.length) {
    tools.push({
      name: 'get_help',
      description:
        'Look up what is written down about THIS page — where a control is, which permission level a thing needs, how a screen is laid out. Use it for "how do I", "where is", "who can" questions about the interface, not for figures. It returns written text and a "limits" list; what comes back is all that is written, and you still cannot see the screen. Topics: '
        + topics.map(t => `${t} (${help.helpFor(division, t).about})`).join('; ') + '.',
      input_schema: {
        type: 'object',
        properties: {
          topic: {
            type: 'string',
            enum: topics,
            description: 'Which topic to read. Only the values listed exist.',
          },
        },
        required: ['topic'],
      },
    });
  }

  return tools;
}

/** A short line for the user, so a slow answer shows what it is doing. */
const AREA_STEP = {
  timesheet: 'Reading your timesheet', fuel: 'Reading your fill-ups',
  driver: 'Reading your hauls', quarry_sales: 'Reading your loads',
  safety: 'Reading your safety sign-offs',
};
function stepLabel(name, input) {
  if (name === 'get_help') return 'Checking how this page works';
  if (name === 'query_data') {
    const ds = data.registry.get(String((input && input.dataset) || ''));
    return ds ? `Querying ${ds.label.toLowerCase()}` : 'Querying company records';
  }
  if (name === 'get_job_history') {
    const d = input && input.division;
    return d && HUMAN[d] ? `Reading how ${HUMAN[d]} has moved` : 'Reading how things have moved';
  }
  if (name === 'get_my_records') return AREA_STEP[input && input.area] || 'Reading your records';
  const d = input && input.division;
  return d && HUMAN[d] ? `Reading ${HUMAN[d]} figures` : 'Reading figures';
}

/**
 * stepLabel for the asking user's screen.
 *
 * The model can put anything in a tool's input, enum or no enum, so the
 * division, dataset or area it names is kept only when this caller can reach
 * it — the scope and catalogue from roles re-read this turn — and otherwise
 * the label is the generic one. A step reading "Querying quarry sales" to a
 * login with no quarry would tell it the quarry exists, whatever the tool
 * then refuses.
 */
function stepLabelFor(scope, authz, name, input) {
  const i = (input && typeof input === 'object') ? input : {};
  const held = {};
  if (name === 'query_data') {
    const key = typeof i.dataset === 'string' ? i.dataset : '';
    let known = false;
    try { known = Boolean(key) && data.catalogFor(authz).some(ds => ds.key === key); } catch { known = false; }
    if (known) held.dataset = key;
  } else if (name === 'get_my_records') {
    if (typeof i.area === 'string' && personalAreas(scope || []).includes(i.area)) held.area = i.area;
  } else if (typeof i.division === 'string' && reachableDivisions(scope || []).includes(i.division)) {
    held.division = i.division;
  }
  return stepLabel(name, held);
}

/**
 * Run one tool call.
 *
 * Returns { digest } on success or { error } with a sentence addressed to the
 * model. An error is a normal outcome — the model asked for something it may
 * not have, and being told so is how it learns to say that to the user instead
 * of guessing. It is never a thrown exception, because a throw would lose the
 * turn and the question with it.
 */
async function runTool(c, name, input) {
  if (name === 'query_data') {
    // The engine re-derives every level it uses from c.authz — the roles
    // re-read this turn — and refuses what they do not cover. The enum the
    // model was shown is a convenience, never the check.
    return await data.runQuery(c, input || {});
  }

  if (name === 'get_help') {
    // The page is c.division — what the server resolved for this request — and
    // never anything the model passed in. There is no division argument on
    // this tool for exactly that reason: help about a page the user is not on
    // is help about a screen they cannot check.
    const topic = String((input && input.topic) || '');
    const found = help.helpFor(c.division, topic);
    if (!found) {
      return { error: help.topicsFor(c.division).length
        ? `There is nothing written down under "${topic.slice(0, 40)}".`
        : 'Nothing is written down about this page. Say you can look up figures but cannot walk them through the screen.' };
    }
    return { help: found };
  }

  if (name === 'get_my_records') {
    const area = String((input && input.area) || 'timesheet');
    if (!PERSONAL_AREAS.includes(area)) {
      return { error: `There is no records area called ${area.slice(0, 40)}.` };
    }
    // Every one of these reads by user_id, so the area does not need a
    // division check — but a queue the user has no part in is still not
    // theirs to browse, so anything beyond timesheet needs the grant.
    if (area !== 'timesheet' && !ctx.resolveDivision(area, c.authz)) {
      return { error: 'That queue is not available to this user.' };
    }
    return { digest: await digests.buildDigest(c, area, {}) };
  }

  if (name === 'get_job_history') {
    // Same re-authorisation as the figures tool, for the same reason: the enum
    // is a convenience for the model, never the check.
    const division = ctx.resolveDivision(input && input.division, c.authz);
    if (!division) {
      return { error: 'That division is not available to this user. Tell them you cannot see it — do not name other divisions.' };
    }
    if (!JOB_HISTORY_DIVISIONS.includes(division)) {
      return { error: 'Only the job divisions keep a history. Say that this one does not.' };
    }
    const raw = input && input.days;
    const days = Number.isFinite(Number(raw)) ? Number(raw) : undefined;
    const digest = await digests.jobHistory(c, division, { days });
    if (!digest) return { error: 'The history could not be read just now.' };
    return { digest };
  }

  if (name === 'get_division_figures') {
    // Not `input.division` straight into a read. resolveDivision normalises the
    // string and checks it against roles re-read this turn, so a division the
    // model invented, or one it saw in an earlier turn of a conversation whose
    // access has since been revoked, is refused here regardless of the enum.
    const division = ctx.resolveDivision(input && input.division, c.authz);
    if (!division) {
      return { error: 'That division is not available to this user. Tell them you cannot see it — do not name other divisions.' };
    }
    if (!SUPPORTED.includes(division)) {
      return { error: ctx.NOT_YET[division] || 'That division is not wired into Mathis yet.' };
    }

    const raw = input && input.limit;
    const limit = Number.isFinite(Number(raw)) ? Math.min(Math.max(1, Math.floor(Number(raw))), MAX_LIMIT) : undefined;
    // Free text, but it never reaches a query: it is matched in JS against
    // project names already read and already authorised for this caller. The
    // digest layer caps and strips it like every other string a colleague
    // could have typed.
    const job = typeof (input && input.job) === 'string' ? input.job : undefined;

    const digest = await digests.buildDigest(c, division, { limit, job });
    return { digest };
  }

  return { error: `There is no tool called ${String(name).slice(0, 40)}.` };
}

module.exports = {
  SUPPORTED,
  JOB_HISTORY_DIVISIONS,
  PERSONAL_AREAS,
  personalAreas,
  HUMAN,
  MAX_LIMIT,
  RENDER_CAPS,
  RENDER_FOR_TOOL,
  rendersFrom,
  needsUnclaimedRender,
  reachableDivisions,
  toolsFor,
  stepLabel,
  stepLabelFor,
  runTool,
};
