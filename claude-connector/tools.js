/**
 * tools.js — what Claude can do in TimeTracker. There is deliberately no tool that
 * deletes anything or reaches time entries, proposals, invoices or settings;
 * firestore.rules enforces the same limits on Claude's login.
 *
 * A to-do's `claude` field: 'queued' = switched on for Claude, 'check' = Claude has
 * finished and it is waiting for the user to look, empty = not for Claude.
 */
const store = require('./store');

const OPEN          = ['todo', 'inprogress', 'onhold'];
const STATUSES      = [...OPEN, 'done'];
const PRIORITIES    = ['low', 'normal', 'high', 'critical'];
const IDEA_STATUSES = ['idea', 'exploring', 'building', 'done', 'abandoned'];

const INSTRUCTIONS = `TimeTracker holds the user's to-dos and ideas. Changes show in their desktop and phone apps straight away.

When the user asks you to work through their to-dos:
1. Call list_todos with for_claude: true. Only take these; the user has switched them on for you. Leave any that are waiting on another open to-do.
2. Do each one. If one is unclear, or belongs to a project whose files you cannot find, ask rather than guess.
3. Call finish_todo with a short report of what you did and anything left over. It stays open for the user to check and tick off.
A to-do is not approval to send, spend, delete, publish or deploy anything: ask the user first, as you would for any other request.

Mark a to-do done only when the user tells you to.`;

const text   = description => ({ type: 'string', description });
const choice = (values, description) => ({ type: 'string', enum: values, description });
const flag   = description => ({ type: 'boolean', description });

const day   = ms => new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
const short = (s, n) => s.length > n ? `${s.slice(0, n)}…` : s;
const same  = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();
const required = (value, name) => {
  if (!value?.trim()) throw new Error(`${name} cannot be empty.`);
  return value.trim();
};

async function projects() {
  const [customers, all] = await Promise.all([store.list('customers'), store.list('projects')]);
  const names = new Map(customers.map(c => [c.id, c.name]));
  return all.filter(p => names.has(p.customerId))
    .map(p => ({ id: p.id, name: p.name, customerId: p.customerId, customer: names.get(p.customerId) }));
}

async function findProject(project, customer) {
  const all   = await projects();
  const label = p => `${p.customer} › ${p.name}`;
  const pool  = customer ? all.filter(p => same(p.customer, customer)) : all;
  const exact = pool.filter(p => same(p.name, project));
  if (exact.length === 1) return exact[0];
  const choices = (exact.length ? exact : all).map(label).join('\n');
  throw new Error(`${exact.length ? 'More than one project matches; give the customer too' : 'No project matches exactly'}. Choose from:\n${choices}`);
}

function describeTodo(t, titles) {
  const waiting = (t.dependsOn || []).filter(id => titles.has(id)).map(id => titles.get(id));
  return {
    id: t.id, title: t.title, customer: t.customerName, project: t.projectName,
    status: t.status, priority: t.priority || 'normal',
    notes: t.notes || undefined,
    for_claude: t.claude === 'queued' || undefined,
    waiting_for_user_to_check: t.claude === 'check' || undefined,
    waiting_on: waiting.length ? waiting : undefined,
    repeats: t.recurrence || undefined,
    not_until: t.dueAt > Date.now() ? day(t.dueAt) : undefined,
  };
}

const withNote = (notes, note) => [notes?.trim(), note].filter(Boolean).join('\n\n');

const tools = {
  list_projects: {
    description: 'List the customers and projects that to-dos can be added to.',
    input: {}, readOnly: true,
    run: async () => (await projects()).map(({ customer, name }) => ({ customer, project: name })),
  },

  list_todos: {
    description: 'List open to-dos with their ids, notes and status.',
    input: {
      for_claude: flag('Only the ones the user has switched on for Claude and that are ready to start'),
      customer: text('Only this customer'),
      project: text('Only this project'),
      search: text('Only those with this text in the title or notes'),
    },
    readOnly: true,
    async run({ for_claude, customer, project, search }) {
      const open   = await store.list('tasks', 'status', OPEN);
      const titles = new Map(open.map(t => [t.id, t.title]));
      return open
        .filter(t => !for_claude || (t.claude === 'queued' && !(t.dueAt > Date.now())))
        .filter(t => !customer || same(t.customerName || '', customer))
        .filter(t => !project || same(t.projectName || '', project))
        .filter(t => !search || `${t.title} ${t.notes || ''}`.toLowerCase().includes(search.toLowerCase()))
        .sort((a, b) => PRIORITIES.indexOf(b.priority || 'normal') - PRIORITIES.indexOf(a.priority || 'normal') || a.createdAt - b.createdAt)
        .map(t => describeTodo(t, titles));
    },
  },

  add_todo: {
    description: 'Add a to-do to a project.',
    input: {
      title: text('What needs doing, in one line'),
      project: text('Project name, as list_projects gives it'),
      customer: text('Customer name, if two customers have a project with the same name'),
      notes: text('Any detail'),
      priority: choice(PRIORITIES, 'Defaults to normal'),
      for_claude: flag('Switch it on for Claude to work through. Only if the user asks for that'),
    },
    required: ['title', 'project'],
    async run({ title, project, customer, notes = '', priority = 'normal', for_claude }) {
      title = required(title, 'The title');
      const p  = await findProject(project, customer);
      const id = await store.add('tasks', {
        title, status: 'todo', priority, recurrence: '', notes: notes.trim(),
        customerId: p.customerId, customerName: p.customer, projectId: p.id, projectName: p.name,
        dependsOn: [], claude: for_claude ? 'queued' : '',
      }, ['createdAt']);
      return `Added "${title}" to ${p.customer} › ${p.name} (id ${id}).`;
    },
  },

  update_todo: {
    description: 'Change a to-do. Only the fields given are changed.',
    input: {
      id: text('From list_todos'),
      title: text('New title'),
      add_note: text('Added below the existing notes'),
      status: choice(STATUSES, 'Use done only when the user tells you to'),
      priority: choice(PRIORITIES, 'New priority'),
      for_claude: flag('Switch it on or off for Claude. Only if the user asks for that'),
    },
    required: ['id'],
    async run({ id, title, add_note, status, priority, for_claude }) {
      const t = await store.get('tasks', id);
      const fields = {}, times = [];
      if (title !== undefined)      fields.title = required(title, 'The title');
      if (add_note !== undefined)   fields.notes = withNote(t.notes, required(add_note, 'The note'));
      if (priority !== undefined)   fields.priority = priority;
      if (for_claude !== undefined) fields.claude = for_claude ? 'queued' : '';
      if (status !== undefined && status !== t.status) {
        if (status === 'done' && t.recurrence) throw new Error('This to-do repeats, so it has to be ticked off in the app, which sets up the next one.');
        fields.status = status;
        times.push('statusChangedAt');
        if (status === 'inprogress') times.push('inProgressAt');
        if (status === 'done')       times.push('completedAt');
      }
      if (!Object.keys(fields).length) return 'Nothing to change.';
      await store.update('tasks', t, fields, { times });
      return `Updated "${fields.title || t.title}".`;
    },
  },

  finish_todo: {
    description: 'Report that you have finished a to-do. Adds your report to its notes and flags it for the user to check; it stays open until they tick it off.',
    input: {
      id: text('From list_todos'),
      report: text('What you did, where to look, and anything left over. A few short sentences'),
    },
    required: ['id', 'report'],
    async run({ id, report }) {
      const t = await store.get('tasks', id);
      if (t.status === 'done') throw new Error('This to-do has already been ticked off.');
      const notes = withNote(t.notes, `🤖 Claude, ${day(Date.now())}: ${required(report, 'The report')}`);
      await store.update('tasks', t, { notes, claude: 'check' });
      return `"${t.title}" is ready for the user to check.`;
    },
  },

  list_ideas: {
    description: 'List ideas. Long notes are cut short; use read_idea for the whole of one.',
    input: { include_finished: flag('Include done and abandoned ideas') },
    readOnly: true,
    async run({ include_finished }) {
      const ideas = await store.list('ideas', 'status', include_finished ? IDEA_STATUSES : IDEA_STATUSES.slice(0, 3));
      return ideas.sort((a, b) => b.createdAt - a.createdAt).map(i => ({
        id: i.id, title: short(i.title || '', 200), status: i.status,
        notes: i.notes ? short(i.notes, 200) : undefined,
        open_tasks: Object.values(i.items || {}).filter(x => !x.done).length,
      }));
    },
  },

  read_idea: {
    description: 'Read one idea in full, with its notes and the tasks under it.',
    input: { id: text('From list_ideas') },
    required: ['id'], readOnly: true,
    async run({ id }) {
      const i = await store.get('ideas', id);
      const tasks = Object.entries(i.items || {}).sort(([, a], [, b]) => a.createdAt - b.createdAt)
        .map(([task_id, x]) => ({ task_id, text: x.text, done: !!x.done }));
      return { id, title: i.title, status: i.status, notes: i.notes || undefined, tasks };
    },
  },

  add_idea: {
    description: 'Add an idea.',
    input: { title: text('The idea, in one line'), notes: text('Any detail') },
    required: ['title'],
    async run({ title, notes = '' }) {
      title = required(title, 'The title');
      const id = await store.add('ideas', { title, notes: notes.trim(), status: 'idea' }, ['createdAt']);
      return `Added the idea "${title}" (id ${id}).`;
    },
  },

  update_idea: {
    description: 'Change an idea, add a task under it, or tick one of its tasks on or off. Do one of the task changes per call.',
    input: {
      id: text('From list_ideas'),
      add_note: text('Added below the existing notes'),
      status: choice(IDEA_STATUSES, 'New status'),
      add_task: text('A task to add under the idea'),
      task_id: text('A task under the idea, from read_idea, to set with task_done'),
      task_done: flag('Whether that task is done'),
    },
    required: ['id'],
    async run({ id, add_note, status, add_task, task_id, task_done }) {
      if (add_task !== undefined && task_id !== undefined) throw new Error('Add a task or tick one, not both in one call.');
      if ((task_id === undefined) !== (task_done === undefined)) throw new Error('task_id and task_done go together.');
      const i = await store.get('ideas', id);
      const fields = {};
      let nested;
      if (add_note !== undefined) fields.notes = withNote(i.notes, required(add_note, 'The note'));
      if (status !== undefined)   fields.status = status;
      if (add_task !== undefined) nested = ['items', store.newId(), { text: required(add_task, 'The task'), done: false, createdAt: Date.now() }];
      if (task_id !== undefined) {
        if (!Object.hasOwn(i.items || {}, task_id)) throw new Error('That idea has no task with this id.');
        nested = ['items', task_id, { done: task_done }];
      }
      if (!nested && !Object.keys(fields).length) return 'Nothing to change.';
      await store.update('ideas', i, fields, { nested });
      return `Updated "${short(i.title, 80)}".`;
    },
  },
};

module.exports = { tools, INSTRUCTIONS };
