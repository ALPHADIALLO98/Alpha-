// Who may do what in the administrator area.
// Areas: people (users, enrolments), teaching (courses, classes, timetable, certificates),
// finance (invoices, payments, teacher pay, reports), support (approvals, announcements), system (settings, activity log).
// 'w' = view and change, 'r' = view only, missing = no access.
const AREAS = ['people', 'teaching', 'finance', 'support', 'system'];
const LEVELS = {
  owner:    { label: 'Owner', manage: true,  perms: { people: 'w', teaching: 'w', finance: 'w', support: 'w', system: 'w' },
              desc: 'The academy owner. Full control, and the only one who can add, change or remove other administrators.' },
  full:     { label: 'Full administrator', manage: false, perms: { people: 'w', teaching: 'w', finance: 'w', support: 'w', system: 'w' },
              desc: 'Everything the owner can do, except managing administrators. Cannot touch the owner.' },
  finance:  { label: 'Finance', manage: false, perms: { people: 'r', teaching: 'r', finance: 'w', support: 'r' },
              desc: 'Invoices, payments, teacher pay and reports. Can only look at people and classes.' },
  academic: { label: 'Academic', manage: false, perms: { people: 'w', teaching: 'w', support: 'w' },
              desc: 'Students, teachers, classes, timetable, certificates and approvals. No money pages, no settings.' },
  support:  { label: 'Support', manage: false, perms: { people: 'r', teaching: 'r', support: 'w' },
              desc: 'Approvals, announcements and helping people. Can look at people and classes, not change them.' },
};
const HIRED = ['full', 'finance', 'academic', 'support'];
const permsOf = (level) => ({ ...((LEVELS[level] || {}).perms || {}) });
const allows = (level, area, write) => { const p = (LEVELS[level] || {}).perms || {}; const v = p[area]; return write ? v === 'w' : v === 'w' || v === 'r'; };

// first path segment -> area (GET on 'open' segments is allowed for every administrator)
const SEGMENT_AREA = {
  users: 'people', applications: 'people', tasks: 'support', site: 'support', recordings: 'teaching', quality: 'teaching', shifts: 'people', timesheets: 'finance', 'users.csv': 'people', 'parent-links': 'people', enrollments: 'people',
  courses: 'teaching', schools: 'teaching', classes: 'teaching', sessions: 'teaching', timetable: 'teaching', certificates: 'teaching', 'zoom-status': 'teaching', 'unmarked-sessions': 'teaching',
  payments: 'finance', 'payments.csv': 'finance', invoices: 'finance', 'invoices.csv': 'finance', payroll: 'finance', 'payroll.csv': 'finance', teachers: 'finance', reports: 'finance',
  pending: 'support', announcements: 'support',
  settings: 'system', audit: 'system', 'audit.csv': 'system',
};
const OPEN_GET = new Set(['stats', 'schools', 'settings', 'attention', 'team', 'zoom-status']);
function areaOf(method, path) {
  const seg = path.split('/')[1] || '';
  if (/^\/users\/\d+\/(approve|reject)$/.test(path)) return 'support';
  if (seg === 'team' || seg === 'attention' || seg === 'stats') return null; // handled in their own routes
  if (method === 'GET' && OPEN_GET.has(seg)) return null;
  return SEGMENT_AREA[seg] || 'system';
}
function guard(req, res, next) {
  const area = areaOf(req.method, req.path);
  if (!area) return next();
  const write = !['GET', 'HEAD'].includes(req.method);
  if (allows(req.user.admin_level || 'full', area, write)) return next();
  res.status(403).json({ error: write ? 'Your administrator level can look at this but not change it.' : 'Your administrator level does not include this area.' });
}
module.exports = { AREAS, LEVELS, HIRED, permsOf, allows, guard };
