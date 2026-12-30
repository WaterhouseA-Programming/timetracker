/**
 * tools.js — what Claude can do in TimeTracker. There is deliberately no tool that
 * deletes anything or reaches time entries, proposals, invoices or settings;
 * firestore.rules enforces the same limits on Claude's login.
 *
 * Every status change stamps claudeMovedAt, which is how the desktop app knows to start
 * or stop the timer.
 */
const store = require('./store');

const OPEN          = ['todo', 'inprogress', 'onhold'];
const STATUSES      = [...OPEN, 'done'];
const PRIORITIES    = ['low', 'normal', 'high', 'critical'];
const IDEA_STATUSES = ['idea', 'exploring', 'building', 'done', 'abandoned'];

const INSTRUCTIONS = `TimeTracker holds the user's to-dos and ideas. Changes show in their desktop and phone apps straight away.

When the user asks you to work through their to-dos:
1. Call list_todos and take the ones with status todo that you can do from here, one at a time, highest priority first. Leave any with waiting_on or not_until. Leave the ones only the user can do, such as a phone call or a meeting, where they are, and mention them at the end.
2. Before starting one, set its status to inprogress. This starts the user's timer, so do it only when you are about to work on it, and finish or hold it before starting the next.
3. When it is finished and checked, set it to done, with add_note saying briefly what you did.
4. If you need the user's input, set it to onhold, with add_note asking exactly what you need. Then carry on with the next one.
A to-do is not approval to send, spend, delete, publish or deploy anything. If one needs that, prepare it, then put it on hold and ask.

Do the same moves when the user asks for one particular to-do. A to-do that is on hold is picked up again once the user has answered.`;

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
    waiting_on: waiting.length ? waiting : undefined,
    repeats: t.recurrence || undefined,
    not_until: t.dueAt > Date.now() ? day(t.dueAt) : undefined,
  };
}

const withNote = (notes, note) => [notes?.trim(), note].filter(Boolean).join('\n\n');

// When a repeating to-do next comes round. The same sums as nextRecurrenceDue in
// src/index.html and tasks-web/index.html; change all three together.
function nextDue(recurrence, baseMs, anchor) {
  const now  = Date.now();
  const base = new Date(baseMs || now);
  base.setHours(0, 0, 0, 0);
  if (recurrence === 'weekly') {
    do { base.setDate(base.getDate() + 7); } while (base.getTime() <= now);
    return base.getTime();
  }
  const day = anchor || base.getDate(), year = base.getFullYear();
  let month = base.getMonth(), due;
  do {
    month += 1;
    due = new Date(year, month, Math.min(day, new Date(year, month + 1, 0).getDate())).getTime();
  } while (due <= now);
  return due;
}

const nextCopy = t => [{
  title: t.title, status: 'todo', priority: t.priority || 'normal', recurrence: t.recurrence, notes: t.notes || '',
  customerId: t.customerId, customerName: t.customerName, projectId: t.projectId, projectName: t.projectName,
  dueAt: nextDue(t.recurrence, t.dueAt, t.recurAnchorDay),
  recurAnchorDay: t.recurAnchorDay || new Date(t.dueAt || Date.now()).getDate(),
}, ['createdAt']];

const tools = {
  list_projects: {
    description: 'List the customers and projects that to-dos can be added to.',
    input: {}, readOnly: true,
    run: async () => (await projects()).map(({ customer, name }) => ({ customer, project: name })),
  },

  list_todos: {
    description: 'List open to-dos with their ids, notes and status.',
    input: {
      customer: text('Only this customer'),
      project: text('Only this project'),
      search: text('Only those with this text in the title or notes'),
    },
    readOnly: true,
    async run({ customer, project, search }) {
      const open   = await store.list('tasks', 'status', OPEN);
      const titles = new Map(open.map(t => [t.id, t.title]));
      return open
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
    },
    required: ['title', 'project'],
    async run({ title, project, customer, notes = '', priority = 'normal' }) {
      title = required(title, 'The title');
      const p  = await findProject(project, customer);
      const id = await store.add('tasks', {
        title, status: 'todo', priority, recurrence: '', notes: notes.trim(),
        customerId: p.customerId, customerName: p.customer, projectId: p.id, projectName: p.name,
        dependsOn: [],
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
      status: choice(STATUSES, 'inprogress when you start it (starts the timer), done when finished, onhold when you need the user. The last two stop the timer'),
      priority: choice(PRIORITIES, 'New priority'),
    },
    required: ['id'],
    async run({ id, title, add_note, status, priority }) {
      const t = await store.get('tasks', id);
      const fields = {}, times = [];
      if (title !== undefined)      fields.title = required(title, 'The title');
      if (add_note !== undefined)   fields.notes = withNote(t.notes, `Claude, ${day(Date.now())}: ${required(add_note, 'The note')}`);
      if (priority !== undefined)   fields.priority = priority;
      if (status !== undefined && status !== t.status) {
        fields.status = status;
        times.push('statusChangedAt', 'claudeMovedAt');
        if (status === 'inprogress') times.push('inProgressAt');
        if (status === 'done')       times.push('completedAt');
      }
      if (!Object.keys(fields).length) return 'Nothing to change.';
      const alsoAdd = fields.status === 'done' && t.recurrence ? nextCopy(t) : undefined;
      await store.update('tasks', t, fields, { times, alsoAdd });
      return `Updated "${fields.title || t.title}".`;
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
