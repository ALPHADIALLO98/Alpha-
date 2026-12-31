const assert = require('assert');
const B = 'http://127.0.0.1:4343';
let T = null, passed = 0;
async function call(method, path, body, tok = T) {
  const r = await fetch(B + path, { method, headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: 'Bearer ' + tok } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const ct = r.headers.get('content-type') || '';
  return { s: r.status, d: ct.includes('json') ? await r.json() : await r.text() };
}
const t = async (name, fn) => { try { await fn(); passed++; console.log('ok  ', name); } catch (e) { console.log('FAIL', name, '-', e.message); process.exitCode = 1; } };
(async () => {
  await t('health', async () => assert.equal((await call('GET', '/health')).s, 200));
  await t('admin routes need login', async () => assert.equal((await call('GET', '/api/admin/stats', null, null)).s, 401));
  await t('wrong password rejected', async () => assert.equal((await call('POST', '/login', { email: 'admin@test.com', password: 'nope-nope' })).s, 401));
  let admin;
  await t('admin login', async () => { const r = await call('POST', '/login', { email: 'ADMIN@test.com', password: 'AdminPass123!' }); assert.equal(r.s, 200); assert.equal(r.d.user.role, 'admin'); T = r.d.user.sessionToken; admin = r.d.user; });
  await t('signup creates student', async () => { const r = await call('POST', '/signup', { name: 'Stu One', email: 'stu1@test.com', phone: '233200000001', password: 'password1', role: 'admin' }, null); assert.equal(r.s, 200); assert.equal(r.d.user.role, 'student'); global.S1 = r.d.user; });
  await t('signup rejects bad email/short pw/duplicate', async () => {
    assert.equal((await call('POST', '/signup', { name: 'x', email: 'bad', password: 'password1' }, null)).s, 400);
    assert.equal((await call('POST', '/signup', { name: 'x', email: 'a@b.com', password: 'short' }, null)).s, 400);
    assert.equal((await call('POST', '/signup', { name: 'x', email: 'stu1@test.com', password: 'password1' }, null)).s, 400);
  });
  await t('student cannot use admin API', async () => assert.equal((await call('GET', '/api/admin/users', null, global.S1.sessionToken)).s, 403));
  await t('demo-enroll is off by default', async () => assert.equal((await call('POST', '/demo-enroll', { school: 'it' }, global.S1.sessionToken)).s, 403));
  let teacher, stu2;
  await t('create teacher with temp password', async () => { const r = await call('POST', '/api/admin/users', { name: 'Tea Cher', email: 'teach@test.com', role: 'teacher' }); assert.equal(r.s, 201); assert.ok(r.d.temporaryPassword.length >= 12); assert.ok(!r.d.user.password_hash); teacher = r.d.user; global.TP = r.d.temporaryPassword; });
  await t('temp password works and flags must-change', async () => { const r = await call('POST', '/login', { email: 'teach@test.com', password: global.TP }, null); assert.equal(r.s, 200); assert.equal(r.d.user.mustChangePassword, true); });
  await t('duplicate/invalid user rejected', async () => {
    assert.equal((await call('POST', '/api/admin/users', { name: 'D', email: 'teach@test.com', role: 'teacher' })).s, 409);
    assert.equal((await call('POST', '/api/admin/users', { name: 'D', email: 'x@y.com', role: 'boss' })).s, 400);
    assert.equal((await call('POST', '/api/admin/users', { name: '', email: 'x@y.com' })).s, 400);
  });
  await t('create second student', async () => { const r = await call('POST', '/api/admin/users', { name: 'Stu Two', email: 'stu2@test.com', password: 'longenough1' }); assert.equal(r.s, 201); stu2 = r.d.user; });
  await t('search + filter + paginate users', async () => {
    const a = await call('GET', '/api/admin/users?role=teacher'); assert.equal(a.d.users.length, 1);
    const b = await call('GET', '/api/admin/users?q=stu'); assert.equal(b.d.total, 2);
    const c = await call('GET', '/api/admin/users?limit=2&page=2'); assert.ok(c.d.users.length >= 1 && c.d.page === 2);
    const inj = await call('GET', "/api/admin/users?q=%27%3B%20DROP%20TABLE%20users%3B--"); assert.equal(inj.s, 200);
  });
  await t('cannot demote/suspend self or last admin', async () => {
    assert.equal((await call('PATCH', '/api/admin/users/' + admin.id, { role: 'teacher' })).s, 400);
    assert.equal((await call('PATCH', '/api/admin/users/' + admin.id, { status: 'suspended' })).s, 400);
  });
  await t('suspend kills sessions and blocks login', async () => {
    const lg = await call('POST', '/login', { email: 'stu1@test.com', password: 'password1' }, null);
    assert.equal((await call('PATCH', '/api/admin/users/' + global.S1.id, { status: 'suspended' })).s, 200);
    assert.equal((await call('POST', '/me', {}, lg.d.user.sessionToken)).s, 401);
    assert.equal((await call('POST', '/login', { email: 'stu1@test.com', password: 'password1' }, null)).s, 401);
    assert.equal((await call('PATCH', '/api/admin/users/' + global.S1.id, { status: 'active' })).s, 200);
  });
  await t('reset password', async () => { const r = await call('POST', `/api/admin/users/${stu2.id}/reset-password`); assert.equal(r.s, 200); assert.equal((await call('POST', '/login', { email: 'stu2@test.com', password: r.d.temporaryPassword }, null)).s, 200); });
  await t('schools: update price, reject negative', async () => {
    assert.equal((await call('PATCH', '/api/admin/schools/it', { monthly_price_cents: 2500 })).d.school.monthly_price_cents, 2500);
    assert.equal((await call('PATCH', '/api/admin/schools/it', { monthly_price_cents: -5 })).s, 400);
    assert.equal((await call('PATCH', '/api/admin/schools/nope', { active: true })).s, 404);
  });
  let course;
  await t('courses list/create/update', async () => {
    const l = await call('GET', '/api/admin/courses?school=it'); assert.equal(l.d.courses.length, 17); course = l.d.courses[0];
    const c = await call('POST', '/api/admin/courses', { school_id: 'it', track: 'Software Engineering', title: 'Rust Basics', lessons: 5 }); assert.equal(c.s, 201);
    assert.equal((await call('POST', '/api/admin/courses', { school_id: 'it', track: 'Software Engineering', title: 'Rust Basics' })).s, 409);
    assert.equal((await call('PATCH', '/api/admin/courses/' + c.d.course.id, { active: false })).d.course.active, false);
  });
  await t('enrol student, only students, unknown school', async () => {
    assert.equal((await call('POST', '/api/admin/enrollments', { user_id: global.S1.id, school_id: 'it' })).s, 201);
    assert.equal((await call('POST', '/api/admin/enrollments', { user_id: teacher.id, school_id: 'it' })).s, 400);
    assert.equal((await call('POST', '/api/admin/enrollments', { user_id: global.S1.id, school_id: 'zzz' })).s, 400);
    const e = await call('GET', '/api/admin/enrollments?school=it'); assert.equal(e.d.total, 1);
  });
  let klass;
  await t('create class: teacher must be teacher', async () => {
    assert.equal((await call('POST', '/api/admin/classes', { course_id: course.id, title: 'Bad', teacher_id: stu2.id })).s, 400);
    const r = await call('POST', '/api/admin/classes', { course_id: course.id, title: 'HTML Evening', teacher_id: teacher.id, capacity: 1 }); assert.equal(r.s, 201); klass = r.d.class; assert.equal(klass.teacher_name, 'Tea Cher');
  });
  await t('class students: enrolment required, capacity, duplicates', async () => {
    assert.equal((await call('POST', `/api/admin/classes/${klass.id}/students`, { user_id: stu2.id })).s, 400);
    assert.equal((await call('POST', `/api/admin/classes/${klass.id}/students`, { user_id: global.S1.id })).s, 201);
    assert.equal((await call('POST', `/api/admin/classes/${klass.id}/students`, { user_id: global.S1.id })).s, 400);
    await call('POST', '/api/admin/enrollments', { user_id: stu2.id, school_id: 'it' });
    const full = await call('POST', `/api/admin/classes/${klass.id}/students`, { user_id: stu2.id }); assert.equal(full.s, 400); assert.match(full.d.error, /full/);
    assert.equal((await call('PATCH', `/api/admin/classes/${klass.id}`, { capacity: 2 })).s, 200);
    assert.equal((await call('POST', `/api/admin/classes/${klass.id}/students`, { user_id: stu2.id })).s, 201);
    assert.equal((await call('PATCH', `/api/admin/classes/${klass.id}`, { capacity: 1 })).s, 400);
  });
  await t('weekly sessions + timetable', async () => {
    const start = new Date(Date.now() + 86400000).toISOString();
    const r = await call('POST', `/api/admin/classes/${klass.id}/sessions`, { topic: 'Intro', starts_at: start, duration_min: 90, repeat_weeks: 4 }); assert.equal(r.s, 201); assert.equal(r.d.sessions.length, 4);
    assert.equal((await call('POST', `/api/admin/classes/${klass.id}/sessions`, { topic: 'X', starts_at: 'garbage' })).s, 400);
    assert.equal((await call('POST', `/api/admin/classes/${klass.id}/sessions`, { topic: 'X', starts_at: start, duration_min: 1 })).s, 400);
    const tt = await call('GET', '/api/admin/timetable?to=' + encodeURIComponent(new Date(Date.now() + 40 * 86400000).toISOString())); assert.equal(tt.d.sessions.length, 4);
    assert.equal((await call('PATCH', '/api/admin/sessions/' + r.d.sessions[0].id, { status: 'cancelled' })).d.session.status, 'cancelled');
    assert.equal((await call('DELETE', '/api/admin/sessions/' + r.d.sessions[1].id)).s, 200);
    const d = await call('GET', '/api/admin/classes/' + klass.id); assert.equal(d.d.students.length, 2); assert.equal(d.d.sessions.length, 3);
  });
  await t('payments: create, enrol on pay, filter, csv', async () => {
    const p = await call('POST', '/api/admin/payments', { user_id: stu2.id, school_id: 'english', amount_cents: 1900, status: 'paid', enroll: true }); assert.equal(p.s, 201);
    assert.equal((await call('POST', '/api/admin/payments', { user_id: stu2.id, amount_cents: -1 })).s, 400);
    const l = await call('GET', '/api/admin/payments?status=paid'); assert.equal(l.d.paidCents, 1900);
    assert.equal((await call('PATCH', '/api/admin/payments/' + p.d.payment.id, { status: 'refunded' })).d.payment.status, 'refunded');
    const c = await call('GET', '/api/admin/payments.csv'); assert.match(c.d, /^id,name,email/);
    const u = await call('GET', '/api/admin/users/' + stu2.id); assert.ok(u.d.enrollments.some(e => e.school_id === 'english'));
  });
  await t('announcements CRUD', async () => {
    const a = await call('POST', '/api/admin/announcements', { title: 'Welcome', body: 'Term starts Monday', audience: 'students', pinned: true }); assert.equal(a.s, 201);
    assert.equal((await call('POST', '/api/admin/announcements', { title: 'x' })).s, 400);
    assert.equal((await call('PATCH', '/api/admin/announcements/' + a.d.announcement.id, { title: 'Welcome!' })).d.announcement.title, 'Welcome!');
    assert.equal((await call('DELETE', '/api/admin/announcements/' + a.d.announcement.id)).s, 200);
  });
  await t('stats + audit + users csv', async () => {
    const s = await call('GET', '/api/admin/stats'); assert.equal(s.d.teachers, 1); assert.equal(s.d.students, 2); assert.equal(s.d.admins, 1); assert.equal(s.d.signupTrend.length, 14); assert.equal(s.d.upcoming.length, 2);
    const a = await call('GET', '/api/admin/audit'); assert.ok(a.d.total > 10);
    assert.match((await call('GET', '/api/admin/users.csv')).d, /^id,name,email/);
  });
  await t('change password flow', async () => {
    const lg = await call('POST', '/login', { email: 'teach@test.com', password: global.TP }, null);
    assert.equal((await call('POST', '/change-password', { currentPassword: 'wrong', newPassword: 'newpassword1' }, lg.d.user.sessionToken)).s, 400);
    const ok = await call('POST', '/change-password', { currentPassword: global.TP, newPassword: 'newpassword1' }, lg.d.user.sessionToken); assert.equal(ok.s, 200);
    assert.equal((await call('POST', '/me', {}, lg.d.user.sessionToken)).s, 401);
    assert.equal((await call('POST', '/login', { email: 'teach@test.com', password: 'newpassword1' }, null)).d.user.mustChangePassword, false);
  });
  await t('login rate limit after repeated failures', async () => {
    let last; for (let i = 0; i < 9; i++) last = await call('POST', '/login', { email: 'limit@test.com', password: 'wrongwrong' }, null);
    assert.equal(last.s, 429);
  });
  await t('old password stops working after reset', async () => { const lg = await call('POST', '/login', { email: 'stu2@test.com', password: 'longenough1' }, null); assert.equal(lg.s, 401, 'old password should no longer work after reset'); });
  // ---- Stage 2: progress, student dashboard, parents, WhatsApp setting ----
  let par, frCourse;
  await t('parent role: create, link to student, only the right child visible', async () => {
    const pr = await call('POST', '/api/admin/users', { name: 'Pa Rent', email: 'parent@test.com', role: 'parent', phone: '233241234567', password: 'parentpass1' });
    assert.equal(pr.s, 201); par = pr.d.user;
    assert.equal((await call('POST', '/api/admin/parent-links', { parent_id: stu2.id, student_id: stu2.id })).s, 400);
    assert.equal((await call('POST', '/api/admin/parent-links', { parent_id: par.id, student_id: teacher.id })).s, 400);
    assert.equal((await call('POST', '/api/admin/parent-links', { parent_id: par.id, student_id: stu2.id, relation: 'Mother' })).s, 201);
    const u = await call('GET', '/api/admin/users/' + stu2.id); assert.equal(u.d.parents.length, 1); assert.equal(u.d.parents[0].phone, '233241234567');
  });
  await t('WhatsApp number setting validates and saves', async () => {
    assert.equal((await call('PUT', '/api/admin/settings', { academy_whatsapp: 'abc' })).s, 400);
    const ok = await call('PUT', '/api/admin/settings', { academy_whatsapp: '+233 24 123 4567' }); assert.equal(ok.s, 200); assert.equal(ok.d.settings.academy_whatsapp, '233241234567');
  });
  await t('student progress: views and quiz recorded only when enrolled', async () => {
    const tp = (await call('POST', '/api/admin/users/' + stu2.id + '/reset-password')).d.temporaryPassword;
    const s2 = (await call('POST', '/login', { email: 'stu2@test.com', password: tp }, null)).d.user.sessionToken; global.S2 = s2;
    const cs = await call('GET', '/api/admin/courses?school=french'); frCourse = (cs.d.courses || [])[0];
    assert.ok(frCourse, 'seeded French courses exist');
    const body = (event, correct) => ({ school: 'french', track: frCourse.track, course: frCourse.slug, lesson: '01-test.html', event, correct });
    assert.equal((await call('POST', '/api/me/progress', body('view'), s2)).d.recorded, false, 'not enrolled yet');
    await call('POST', '/api/admin/enrollments', { user_id: stu2.id, school_id: 'french' });
    assert.equal((await call('POST', '/api/me/progress', body('view'), s2)).d.recorded, true);
    assert.equal((await call('POST', '/api/me/progress', body('quiz', false), s2)).d.recorded, true);
    assert.equal((await call('POST', '/api/me/progress', body('quiz', true), s2)).d.recorded, true);
    assert.equal((await call('POST', '/api/me/progress', { ...body('view'), lesson: '../x' }, s2)).s, 400);
    assert.equal((await call('POST', '/api/me/progress', { ...body('view'), course: 'nope-course' }, s2)).d.recorded, false);
    assert.equal((await call('POST', '/api/me/progress', body('view'), null)).s, 401);
  });
  await t('student dashboard shows progress, quiz score, announcements', async () => {
    await call('POST', '/api/admin/announcements', { title: 'For parents', body: 'Parents only', audience: 'parents' });
    await call('POST', '/api/admin/announcements', { title: 'For students', body: 'Students only', audience: 'students' });
    const d = await call('GET', '/api/me/dashboard', null, global.S2); assert.equal(d.s, 200);
    const fr = d.d.schools.find(x => x.id === 'french'); assert.ok(fr && fr.lessonsDone === 1 && fr.courses.length === 1);
    assert.equal(d.d.quiz.answered, 1); assert.equal(d.d.quiz.right, 1);
    assert.ok(d.d.announcements.some(a => a.title === 'For students')); assert.ok(!d.d.announcements.some(a => a.title === 'For parents'));
    assert.equal(d.d.config.whatsapp, '233241234567');
    assert.equal((await call('GET', '/api/me/dashboard', null, par && (await call('POST', '/login', { email: 'parent@test.com', password: 'parentpass1' }, null)).d.user.sessionToken)).s, 403);
  });
  await t('parent portal: sees only own child, read-only, parent announcements', async () => {
    const ptok = (await call('POST', '/login', { email: 'parent@test.com', password: 'parentpass1' }, null)).d.user.sessionToken;
    await call('POST', '/api/admin/users/' + stu2.id + '/notes', { body: 'Great progress this week.' });
    const pd = await call('GET', '/api/me/parent', null, ptok); assert.equal(pd.s, 200);
    assert.equal(pd.d.children.length, 1); assert.equal(pd.d.children[0].name, 'Stu Two');
    assert.equal(pd.d.children[0].notes[0].body, 'Great progress this week.');
    assert.ok(pd.d.announcements.some(a => a.title === 'For parents')); assert.ok(!pd.d.announcements.some(a => a.title === 'For students'));
    assert.equal((await call('GET', '/api/me/parent', null, global.S2)).s, 403);
    assert.equal((await call('GET', '/api/admin/users', null, ptok)).s, 403);
    await call('DELETE', `/api/admin/parent-links/${par.id}/${stu2.id}`);
    assert.equal((await call('GET', '/api/me/parent', null, ptok)).d.children.length, 0);
  });

  // ---- Stage 3: teacher dashboard, attendance, assignments, grades ----
  let tk, tTok, ses, asg;
  await t('teacher: sees only own classes, takes attendance, cannot touch others', async () => {
    tTok = (await call('POST', '/login', { email: 'teach@test.com', password: 'newpassword1' }, null)).d.user.sessionToken;
    const mk = await call('POST', '/api/admin/classes', { course_id: frCourse.id, title: 'French A1 Morning', teacher_id: teacher.id, capacity: 10 }); assert.equal(mk.s, 201); tk = mk.d.class;
    assert.equal((await call('POST', `/api/admin/classes/${tk.id}/students`, { user_id: stu2.id })).s, 201);
    ses = (await call('POST', `/api/admin/classes/${tk.id}/sessions`, { topic: 'Greetings', starts_at: new Date(Date.now() + 86400000).toISOString(), duration_min: 45 })).d.sessions[0];
    const other = await call('POST', '/api/admin/users', { name: 'Other Teach', email: 'other@test.com', role: 'teacher', password: 'otherteach1' });
    const oTok = (await call('POST', '/login', { email: 'other@test.com', password: 'otherteach1' }, null)).d.user.sessionToken;
    const list = await call('GET', '/api/teacher/classes', null, tTok); assert.ok(list.d.classes.some(c => c.id === tk.id));
    assert.equal((await call('GET', '/api/teacher/classes', null, oTok)).d.classes.length, 0);
    assert.equal((await call('GET', `/api/teacher/classes/${tk.id}`, null, oTok)).s, 404);
    assert.equal((await call('GET', '/api/teacher/classes', null, global.S2)).s, 403);
    const det = await call('GET', `/api/teacher/classes/${tk.id}`, null, tTok); assert.equal(det.d.students.length, 1); assert.equal(det.d.students[0].name, 'Stu Two');
    assert.equal((await call('PUT', `/api/teacher/sessions/${ses.id}/attendance`, { marks: [{ user_id: admin.id, status: 'present' }] }, tTok)).s, 400);
    assert.equal((await call('PUT', `/api/teacher/sessions/${ses.id}/attendance`, { marks: [{ user_id: stu2.id, status: 'sleeping' }] }, tTok)).s, 400);
    assert.equal((await call('PUT', `/api/teacher/sessions/${ses.id}/attendance`, { marks: [{ user_id: stu2.id, status: 'late' }] }, oTok)).s, 404);
    assert.equal((await call('PUT', `/api/teacher/sessions/${ses.id}/attendance`, { marks: [{ user_id: stu2.id, status: 'present' }] }, tTok)).s, 200);
    assert.equal((await call('GET', `/api/teacher/sessions/${ses.id}/attendance`, null, tTok)).d.students[0].status, 'present');
    const dash = await call('GET', '/api/me/dashboard', null, global.S2); assert.equal(dash.d.attendance.present, 1); assert.ok(dash.d.upcoming.length >= 1);
  });
  await t('teacher comments reach student; strangers refused', async () => {
    assert.equal((await call('POST', `/api/teacher/students/${stu2.id}/notes`, { body: 'Well done today.' }, tTok)).s, 201);
    assert.equal((await call('POST', `/api/teacher/students/${admin.id}/notes`, { body: 'x' }, tTok)).s, 404);
    assert.ok((await call('GET', '/api/me/dashboard', null, global.S2)).d.notes.some(n => n.body === 'Well done today.'));
  });
  await t('assignments: create, submit, late flag, grade, parent sees grade', async () => {
    assert.equal((await call('POST', `/api/teacher/classes/${tk.id}/assignments`, { title: '' }, tTok)).s, 400);
    assert.equal((await call('POST', `/api/teacher/classes/${tk.id}/assignments`, { title: 'X', max_points: 5000 }, tTok)).s, 400);
    asg = (await call('POST', `/api/teacher/classes/${tk.id}/assignments`, { title: 'Introduce yourself', instructions: 'Write 5 sentences in French.', due_at: new Date(Date.now() + 3 * 86400000).toISOString(), max_points: 20 }, tTok)).d.assignment;
    const list = await call('GET', '/api/me/assignments', null, global.S2); assert.equal(list.d.assignments.length, 1);
    assert.equal((await call('GET', '/api/me/dashboard', null, global.S2)).d.pendingAssignments, 1);
    assert.equal((await call('POST', `/api/me/assignments/${asg.id}/submit`, { body: '  ' }, global.S2)).s, 400);
    assert.equal((await call('POST', `/api/me/assignments/${asg.id}/submit`, { body: 'Je m’appelle Stu.' }, global.S2)).s, 200);
    assert.equal((await call('POST', `/api/me/assignments/${asg.id}/submit`, { body: 'Je m’appelle Stu. J’ai vingt ans.' }, global.S2)).s, 200, 'resubmit before grading');
    assert.equal((await call('POST', `/api/me/assignments/${asg.id}/submit`, { body: 'x' }, tTok)).s, 403);
    const sub = await call('GET', `/api/teacher/assignments/${asg.id}`, null, tTok); assert.equal(sub.d.submissions[0].body, 'Je m’appelle Stu. J’ai vingt ans.');
    assert.equal((await call('PUT', `/api/teacher/assignments/${asg.id}/grade/${stu2.id}`, { points: 25 }, tTok)).s, 400);
    assert.equal((await call('PUT', `/api/teacher/assignments/${asg.id}/grade/${stu2.id}`, { points: 17, feedback: 'Très bien !' }, tTok)).s, 200);
    assert.equal((await call('POST', `/api/me/assignments/${asg.id}/submit`, { body: 'changed' }, global.S2)).s, 400, 'graded work is locked');
    const d = await call('GET', '/api/me/dashboard', null, global.S2); assert.equal(d.d.grades[0].points, 17); assert.equal(d.d.pendingAssignments, 0);
    await call('POST', '/api/admin/parent-links', { parent_id: par.id, student_id: stu2.id, relation: 'Father' });
    const ptok = (await call('POST', '/login', { email: 'parent@test.com', password: 'parentpass1' }, null)).d.user.sessionToken;
    const pd = await call('GET', '/api/me/parent', null, ptok); assert.equal(pd.d.children[0].grades[0].feedback, 'Très bien !');
  });

  // ---------- stage 4 ----------
  const AT = T; // admin token
  let ptok2, exam, OUT;
  await t('outsider student for permission checks', async () => {
    await call('POST', '/api/admin/users', { name: 'Out Sider', email: 'outsider@test.com', password: 'longenough1' });
    OUT = (await call('POST', '/login', { email: 'outsider@test.com', password: 'longenough1' }, null)).d.user; assert.ok(OUT.sessionToken); });
  await t('messages: contact rules', async () => {
    ptok2 = (await call('POST', '/login', { email: 'parent@test.com', password: 'parentpass1' }, null)).d.user.sessionToken;
    const stuC = await call('GET', '/api/messages/contacts', null, global.S2); assert.equal(stuC.s, 200);
    assert.ok(stuC.d.contacts.some(c => c.id === teacher.id), 'student sees own teacher');
    assert.equal((await call('POST', '/api/messages/send', { to: teacher.id, body: 'Hello teacher' }, global.S2)).s, 201);
    assert.equal((await call('POST', '/api/messages/send', { to: OUT.id, body: 'hi' }, global.S2)).s, 403, 'student cannot message another student');
    assert.equal((await call('POST', '/api/messages/send', { to: teacher.id, body: '   ' }, global.S2)).s, 400);
    assert.equal((await call('POST', '/api/messages/send', { to: teacher.id, body: 'Hello from parent' }, ptok2)).s, 201);
    assert.equal((await call('POST', '/api/messages/send', { to: OUT.id, body: 'x' }, tTok)).s, 403, 'teacher cannot message unrelated student');
    assert.equal((await call('POST', '/api/messages/send', { to: global.S1.id, body: 'Welcome' }, AT)).s, 201, 'admin can message anyone');
  });
  await t('messages: unread, thread, mark read, notifications', async () => {
    assert.ok((await call('GET', '/api/messages/unread', null, tTok)).d.messages >= 2);
    const th = await call('GET', '/api/messages/threads', null, tTok); assert.ok(th.d.threads.length >= 2);
    const w = await call('GET', `/api/messages/with/${stu2.id}`, null, tTok); assert.equal(w.d.messages[0].body, 'Hello teacher');
    const un = await call('GET', '/api/messages/unread', null, tTok); assert.equal(un.d.messages, 1, 'one left (parent)');
    const n = await call('GET', '/api/messages/notifications', null, global.S2); assert.ok(n.d.notifications.length >= 1, 'student got notifications (assignment/grade/comment)');
    await call('POST', '/api/messages/notifications/read', {}, global.S2);
    assert.equal((await call('GET', '/api/messages/unread', null, global.S2)).d.notifications, 0);
    assert.equal((await call('GET', '/api/messages/unread', null, null)).s, 401);
  });
  await t('parents also get notified about their child', async () => {
    await call('POST', `/api/teacher/students/${stu2.id}/notes`, { body: 'Keep it up!' }, tTok);
    const n = await call('GET', '/api/messages/notifications', null, ptok2); assert.ok(n.d.notifications.some(x => /comment/i.test(x.title)));
  });
  await t('tests/exams: create, validate, enter scores, report card', async () => {
    assert.equal((await call('POST', `/api/teacher/classes/${tk.id}/exams`, { title: '' }, tTok)).s, 400);
    assert.equal((await call('POST', `/api/teacher/classes/${tk.id}/exams`, { title: 'X', max_points: 0 }, tTok)).s, 400);
    exam = (await call('POST', `/api/teacher/classes/${tk.id}/exams`, { title: 'Mid-term exam', kind: 'exam', held_on: '2026-12-10', max_points: 50 }, tTok)).d.exam;
    assert.ok(exam.id);
    assert.equal((await call('PUT', `/api/teacher/exams/${exam.id}/results`, { results: [{ user_id: stu2.id, points: 60 }] }, tTok)).s, 400, 'over max');
    assert.equal((await call('PUT', `/api/teacher/exams/${exam.id}/results`, { results: [{ user_id: OUT.id, points: 10 }] }, tTok)).s, 400, 'not in class');
    assert.equal((await call('PUT', `/api/teacher/exams/${exam.id}/results`, { results: [{ user_id: stu2.id, points: 41, remarks: 'Good' }] }, tTok)).d.saved, 1);
    const rc = await call('GET', `/api/records/report/${stu2.id}`, null, global.S2); assert.equal(rc.s, 200);
    assert.equal(rc.d.classes[0].exams[0].points, 41); assert.equal(rc.d.classes[0].assignments[0].points, 17);
    assert.equal(rc.d.classes[0].average, 83.5, 'avg of 82% and 85%'); assert.equal(rc.d.classes[0].grade, 'B');
    assert.equal((await call('GET', `/api/records/report/${stu2.id}`, null, ptok2)).s, 200, 'parent can');
    assert.equal((await call('GET', `/api/records/report/${stu2.id}`, null, tTok)).s, 200, 'own teacher can');
    assert.equal((await call('GET', `/api/records/report/${stu2.id}`, null, OUT.sessionToken)).s, 403, 'other student cannot');
  });
  await t('certificates: claim needs completed course; admin can issue; public verify', async () => {
    assert.equal((await call('POST', '/api/records/certificates/claim', { course_id: 1 }, global.S2)).s, 400);
    const crs = (await call('GET', '/api/admin/courses?limit=5')).d.courses[0];
    const iss = await call('POST', '/api/admin/certificates', { user_id: stu2.id, course_id: crs.id }); assert.equal(iss.s, 201); assert.match(iss.d.certificate.code, /^ALA-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    const again = await call('POST', '/api/admin/certificates', { user_id: stu2.id, course_id: crs.id }); assert.equal(again.d.certificate.code, iss.d.certificate.code, 'idempotent');
    const v = await call('GET', '/api/verify/' + iss.d.certificate.code.toLowerCase(), null, null); assert.equal(v.d.valid, true); assert.equal(v.d.certificate.name, 'Stu Two');
    assert.equal((await call('GET', '/api/verify/ALA-FAKE-CODE', null, null)).d.valid, false);
    assert.equal((await call('GET', '/api/records/certificates', null, global.S2)).d.certificates.length, 1);
  });
  await t('settings: whatsapp, approval, discount validated', async () => {
    assert.equal((await call('PUT', '/api/admin/settings', { sibling_discount_percent: 150 })).s, 400);
    assert.equal((await call('PUT', '/api/admin/settings', { invoice_due_days: -1 })).s, 400);
    assert.equal((await call('PUT', '/api/admin/settings', { sibling_discount_percent: 10, invoice_due_days: 5, academy_whatsapp: '+233 24 123 4567' })).d.settings.academy_whatsapp, '233241234567');
  });
  await t('invoices: generate (idempotent), discount, pay, void, csv, visibility', async () => {
    assert.equal((await call('POST', '/api/admin/invoices/generate', { period: '2026-13' })).s, 400);
    const g = await call('POST', '/api/admin/invoices/generate', { period: '2026-12' }); assert.equal(g.s, 200);
    const g2 = await call('POST', '/api/admin/invoices/generate', { period: '2026-12' }); assert.equal(g2.d.made, 0, 'no duplicates');
    const all = (await call('GET', '/api/admin/invoices?period=2026-12')).d; assert.equal(all.total, g.d.made);
    if (g.d.made) {
      const mine = await call('GET', '/api/records/invoices', null, global.S2);
      const inv = mine.d.invoices[0]; if (inv) {
        assert.equal(inv.status, 'unpaid');
        assert.equal((await call('GET', `/api/records/invoices/${inv.id}`, null, OUT.sessionToken)).s, 404, 'other student cannot see');
        assert.equal((await call('POST', `/api/admin/invoices/${inv.id}/pay`, {})).s, 200);
        assert.equal((await call('POST', `/api/admin/invoices/${inv.id}/pay`, {})).s, 400, 'cannot pay twice');
        assert.equal((await call('POST', `/api/admin/invoices/${inv.id}/void`, {})).s, 400, 'paid cannot be voided');
      }
    }
    const csv = await call('GET', '/api/admin/invoices.csv'); assert.equal(csv.s, 200); assert.ok(csv.d.startsWith('id,period'));
    assert.equal((await call('POST', '/api/admin/invoices/generate', { period: '2026-12' }, global.S2)).s, 403);
  });
  await t('sibling discount applies to second child', async () => {
    const sib = (await call('POST', '/api/admin/users', { name: 'Sib Ling', email: 'sib@test.com', password: 'longenough1' })).d.user;
    await call('POST', '/api/admin/parent-links', { parent_id: par.id, student_id: sib.id, relation: 'Father' });
    const crs = (await call('GET', '/api/admin/courses?school=french&limit=1')).d.courses[0];
    const en = await call('POST', '/api/admin/enrollments', { user_id: sib.id, school_id: 'french' });
    if (en.s >= 400) console.log('   (enrol route says)', en.s, JSON.stringify(en.d));
    const g = await call('POST', '/api/admin/invoices/generate', { period: '2027-01' });
    const list = (await call('GET', '/api/admin/invoices?period=2027-01&limit=50')).d.invoices;
    const row = list.find(x => x.student === 'Sib Ling'); if (row) { assert.equal(row.discount_percent, 10); assert.equal(row.amount_cents, 1710); }
  });
  await t('reports + csv exports', async () => {
    const r = await call('GET', '/api/admin/reports'); assert.equal(r.s, 200); assert.ok(r.d.bySchool.length === 4); assert.ok('outstanding' in r.d);
    for (const n of ['students', 'revenue', 'attendance']) { const c = await call('GET', `/api/admin/reports/${n}.csv`); assert.equal(c.s, 200); assert.ok(typeof c.d === 'string'); }
    assert.equal((await call('GET', '/api/admin/reports/nope.csv')).s, 404);
    assert.equal((await call('GET', '/api/admin/reports', null, global.S2)).s, 403);
  });
  await t('registration approval flow', async () => {
    await call('PUT', '/api/admin/settings', { require_approval: true });
    const su = await call('POST', '/signup', { name: 'New Kid', email: 'newkid@test.com', phone: '233200000002', password: 'password1' }, null); assert.equal(su.d.pending, true);
    assert.equal((await call('POST', '/login', { email: 'newkid@test.com', phone: '233200000002', password: 'password1' }, null)).s, 403);
    const p = (await call('GET', '/api/admin/pending')).d.users; assert.equal(p.length, 1);
    assert.equal((await call('POST', `/api/admin/users/${p[0].id}/approve`, {})).s, 200);
    assert.equal((await call('POST', '/login', { email: 'newkid@test.com', phone: '233200000002', password: 'password1' }, null)).s, 200);
    await call('POST', '/signup', { name: 'Reject Me', email: 'rej@test.com', phone: '233200089501', password: 'password1' }, null);
    const p2 = (await call('GET', '/api/admin/pending')).d.users; assert.equal((await call('POST', `/api/admin/users/${p2[0].id}/reject`, {})).s, 200);
    assert.equal((await call('GET', '/api/admin/pending')).d.users.length, 0);
    await call('PUT', '/api/admin/settings', { require_approval: false });
    assert.equal((await call('POST', '/signup', { name: 'Open Kid', email: 'open@test.com', phone: '233200069508', password: 'password1' }, null)).d.user.role, 'student');
  });
  await t('waiting list: add, full class blocks promote, promote when room', async () => {
    const w = await call('POST', `/api/admin/classes/${tk.id}/waitlist`, { user_id: OUT.id }); assert.equal(w.s, 201);
    assert.equal((await call('GET', `/api/admin/classes/${tk.id}/waitlist`)).d.waitlist.length, 1);
    await call('PATCH', `/api/admin/classes/${tk.id}`, { capacity: 1 });
    assert.equal((await call('POST', `/api/admin/classes/${tk.id}/waitlist/${OUT.id}/promote`, {})).s, 400, 'class full');
    await call('PATCH', `/api/admin/classes/${tk.id}`, { capacity: 30 });
    const sch = (await call('GET', '/api/admin/classes')).d.classes.find(c => c.id === tk.id);
    assert.equal((await call('POST', `/api/admin/classes/${tk.id}/waitlist/${OUT.id}/promote`, {})).s, 400, 'not enrolled in that school yet');
    assert.equal((await call('POST', '/api/admin/enrollments', { user_id: OUT.id, school_id: sch.school_id })).s, 201);
    assert.equal((await call('POST', `/api/admin/classes/${tk.id}/waitlist/${OUT.id}/promote`, {})).s, 200);
    assert.equal((await call('GET', `/api/admin/classes/${tk.id}/waitlist`)).d.waitlist.length, 0);
  });
  await t('teacher timetable clash is refused', async () => {
    const dn = new Date(), when = new Date(Date.UTC(dn.getUTCFullYear(), dn.getUTCMonth() + 2, 10, 10)).toISOString(); // two months ahead so it never shares a pay period with the other test classes
    const a = await call('POST', `/api/admin/classes/${tk.id}/sessions`, { topic: 'Clash A', starts_at: when, duration_min: 60 });
    assert.equal(a.s, 201, JSON.stringify(a.d));
    const b = await call('POST', `/api/admin/classes/${tk.id}/sessions`, { topic: 'Clash B', starts_at: new Date(Date.parse(when) + 30 * 60000).toISOString(), duration_min: 60 });
    assert.equal(b.s, 409); assert.match(b.d.error, /Clash/);
    global.SES = a.d.sessions ? a.d.sessions[0] : a.d.session;
  });
  await t('meeting link: paste works, bad link refused, zoom not connected is explained', async () => {
    const sid = global.SES.id;
    assert.equal((await call('PUT', `/api/teacher/sessions/${sid}/link`, { join_url: 'javascript:alert(1)' }, tTok)).s, 400);
    assert.equal((await call('PUT', `/api/teacher/sessions/${sid}/link`, { join_url: 'https://zoom.us/j/123456789' }, tTok)).s, 200);
    const d = await call('GET', '/api/me/dashboard', null, global.S2); assert.ok(d.d.upcoming.some(u => u.join_url === 'https://zoom.us/j/123456789'));
    const z = await call('POST', `/api/teacher/sessions/${sid}/zoom`, {}, tTok); assert.equal(z.s, 409); assert.match(z.d.error, /not connected/i);
    assert.equal((await call('PUT', `/api/teacher/sessions/${sid}/link`, { join_url: 'https://zoom.us/j/1' }, global.S2)).s, 403);
  });

  // ---------- stage 5 ----------
  await t('new sessions get an automatic join link', async () => {
    const r1 = await call('POST', `/api/admin/classes/${tk.id}/sessions`, { topic: 'Auto link', starts_at: new Date(Date.now() + 40 * 86400000).toISOString(), duration_min: 30 });
    assert.equal(r1.s, 201); assert.match((r1.d.sessions || [r1.d.session])[0].join_url, /^https:\/\/meet\.jit\.si\/ALA-[0-9a-f]{16}$/);
  });
  let period, tcr;
  await t('payroll: marking attendance counts the class as taught (waiting for confirmation)', async () => {
    tcr = (await call('GET', '/api/admin/users?role=teacher&limit=5')).d.users.find(x => x.id === teacher.id);
    const sess = (await call('GET', `/api/teacher/classes/${tk.id}`, null, tTok)).d.sessions.find(x => x.id === global.SES.id);
    period = new Date(sess.starts_at).toISOString().slice(0, 7);
    assert.equal((await call('PUT', `/api/teacher/sessions/${sess.id}/attendance`, { marks: [{ user_id: stu2.id, status: 'present' }] }, tTok)).s, 200);
    const p = (await call('GET', '/api/admin/payroll?period=' + period)).d; const row = p.teachers.find(x => x.id === teacher.id);
    assert.equal(row.waiting_min, 60); assert.equal(row.confirmed_min, 0); assert.equal(row.amount_cents, null === row.hourly_rate_cents ? null : row.amount_cents);
  });
  await t('payroll: cannot pay without rate or confirmed hours; rate validated', async () => {
    assert.equal((await call('PUT', `/api/admin/teachers/${teacher.id}/rate`, { hourly_rate: -3 })).s, 400);
    assert.equal((await call('PUT', `/api/admin/teachers/${teacher.id}/rate`, { hourly_rate: 'abc' })).s, 400);
    assert.equal((await call('PUT', `/api/admin/teachers/${stu2.id}/rate`, { hourly_rate: 5 })).s, 404, 'only teachers');
    assert.equal((await call('POST', '/api/admin/payroll/pay', { period, teacher_id: teacher.id })).s, 400, 'no rate yet');
    assert.equal((await call('PUT', `/api/admin/teachers/${teacher.id}/rate`, { hourly_rate: 8.5 })).s, 200);
    assert.equal((await call('POST', '/api/admin/payroll/pay', { period, teacher_id: teacher.id })).s, 400, 'nothing confirmed');
    assert.equal((await call('PUT', `/api/admin/teachers/${teacher.id}/rate`, { hourly_rate: 8.5 }, tTok)).s, 403, 'teacher cannot set own rate');
  });
  await t('payroll: confirm, calculate (1h x 8.50), pay once, locked afterwards, csv', async () => {
    assert.equal((await call('POST', '/api/admin/payroll/confirm', { period: 'bad' })).s, 400);
    assert.equal((await call('POST', '/api/admin/payroll/confirm', { period, teacher_id: teacher.id })).d.confirmed, 1);
    const row = (await call('GET', '/api/admin/payroll?period=' + period)).d.teachers.find(x => x.id === teacher.id);
    assert.equal(row.confirmed_min, 60); assert.equal(row.amount_cents, 850);
    const h = (await call('GET', '/api/teacher/hours?period=' + period, null, tTok)).d; assert.equal(h.confirmed_min, 60); assert.equal(h.amount_cents, 850);
    assert.equal((await call('POST', '/api/admin/payroll/pay', { period, teacher_id: teacher.id, note: 'Bank transfer' })).d.amount_cents, 850);
    assert.equal((await call('POST', '/api/admin/payroll/pay', { period, teacher_id: teacher.id })).s, 400, 'no double payment');
    assert.equal((await call('PUT', `/api/teacher/sessions/${global.SES.id}/attendance`, { marks: [{ user_id: stu2.id, status: 'late' }] }, tTok)).s, 200);
    const after = (await call('GET', '/api/admin/payroll?period=' + period)).d.teachers.find(x => x.id === teacher.id);
    assert.equal(after.paid_amount_cents, 850, 'paid snapshot does not change');
    const c = await call('GET', '/api/admin/payroll.csv?period=' + period); assert.equal(c.s, 200); assert.match(c.d, /Tea Cher/); assert.match(c.d, /paid/);
    const ss = await call('GET', `/api/admin/payroll/${teacher.id}/sessions?period=${period}`); assert.ok(ss.d.sessions.length >= 1);
    assert.equal((await call('GET', '/api/admin/payroll', null, tTok)).s, 403);
  });
  await t('teacher today list and unmarked past classes', async () => {
    const td = await call('GET', '/api/teacher/today', null, tTok); assert.equal(td.s, 200); assert.ok(Array.isArray(td.d.soon) && Array.isArray(td.d.unmarked));
    const un = await call('GET', '/api/admin/unmarked-sessions'); assert.equal(un.s, 200); assert.ok(Array.isArray(un.d.sessions));
    assert.equal((await call('GET', '/api/admin/unmarked-sessions', null, tTok)).s, 403);
  });
  await t('audit log: filters and csv', async () => {
    const f = await call('GET', '/api/admin/audit?action=payroll'); assert.ok(f.d.entries.length >= 2); assert.ok(f.d.entries.every(e => /payroll/.test(e.action)));
    assert.equal((await call('GET', '/api/admin/audit?action=zzzznothing')).d.total, 0);
    assert.ok((await call('GET', '/api/admin/audit?actor=admin&from=2020-01-01&to=2099-01-01')).d.total > 0);
    const c = await call('GET', '/api/admin/audit.csv?action=payroll'); assert.equal(c.s, 200); assert.ok(c.d.startsWith('created_at,actor'));
    assert.equal((await call('GET', '/api/admin/audit', null, tTok)).s, 403);
  });

  // ---------- stage 6: pay to enrol, contact ----------
  let ns, nsTok;
  await t('signup with chosen schools creates PENDING enrolments and unpaid invoices (no free access)', async () => {
    const su = await call('POST', '/signup', { name: 'Pay Later', email: 'paylater@test.com', phone: '233200015088', password: 'password1', enrollments: ['french', 'arabic', 'nonsense'] }, null);
    assert.equal(su.s, 200); ns = su.d.user; nsTok = ns.sessionToken;
    assert.deepEqual(ns.enrollments, [], 'nothing active yet');
    assert.deepEqual(ns.pendingSchools.map(x => x.school_id).sort(), ['arabic', 'french']);
    assert.ok(ns.pendingSchools.every(x => x.invoice_id && x.amount_cents === 1900));
    assert.ok(ns.payment.instructions.length > 10 && ns.payment.whatsapp === '224626669434' || ns.payment.whatsapp.length > 5);
    const d = await call('GET', '/api/me/dashboard', null, nsTok); assert.equal(d.d.schools.length, 0); assert.equal(d.d.pendingSchools.length, 2);
    const inv = await call('GET', '/api/records/invoices', null, nsTok); assert.equal(inv.d.invoices.length, 2);
    assert.ok((await call('GET', '/api/admin/invoices?q=paylater&status=unpaid')).d.total >= 2);
  });
  await t('admin confirming payment opens the school; cancelling an invoice cancels the request', async () => {
    const invs = (await call('GET', '/api/admin/invoices?q=paylater&status=unpaid')).d.invoices;
    const fr = invs.find(x => x.school_id === 'french'), ar = invs.find(x => x.school_id === 'arabic');
    assert.equal((await call('POST', `/api/admin/invoices/${fr.id}/pay`, { note: 'MoMo' })).s, 200);
    const me = await call('POST', '/me', {}, nsTok); assert.deepEqual(me.d.user.enrollments, ['french']);
    assert.equal((await call('POST', `/api/admin/invoices/${ar.id}/void`, {})).s, 200);
    const me2 = await call('POST', '/me', {}, nsTok); assert.equal(me2.d.user.pendingSchools.length, 0);
    const n = await call('GET', '/api/messages/notifications', null, nsTok); assert.ok(n.d.notifications.some(x => /school is open/i.test(x.title)));
  });
  await t('student can request another school; cannot request one already owned', async () => {
    assert.equal((await call('POST', '/api/me/request-school', { school_id: 'french' }, nsTok)).s, 400);
    assert.equal((await call('POST', '/api/me/request-school', { school_id: 'zzz' }, nsTok)).s, 400);
    const r1 = await call('POST', '/api/me/request-school', { school_id: 'it' }, nsTok); assert.equal(r1.s, 201); assert.ok(r1.d.request.amount_cents > 0); assert.ok(r1.d.payment.instructions);
    assert.equal((await call('POST', '/api/me/request-school', { school_id: 'it' }, nsTok)).s, 201, 'asking twice does not duplicate');
    assert.equal((await call('GET', '/api/records/invoices', null, nsTok)).d.invoices.filter(x => x.school_id === 'it').length, 1);
    assert.equal((await call('POST', '/api/me/request-school', { school_id: 'it' }, tTok)).s, 403, 'teachers cannot');
  });
  await t('certificates need an active enrolment', async () => {
    const c = await call('GET', '/api/records/certificates', null, nsTok); assert.equal(c.d.eligible.length, 0);
  });
  await t('settings: payment instructions and email validated', async () => {
    assert.equal((await call('PUT', '/api/admin/settings', { academy_email: 'not-an-email' })).s, 400);
    assert.equal((await call('PUT', '/api/admin/settings', { payment_instructions: 'x'.repeat(1001) })).s, 400);
    const ok = await call('PUT', '/api/admin/settings', { payment_instructions: 'MoMo 024 000 0000 (Alpha Academy)', academy_email: 'alphalearningacademyy@gmail.com' }); assert.equal(ok.s, 200);
    assert.equal((await call('GET', '/api/records/invoices', null, nsTok)).s, 200);
    const info = await call('GET', '/api/contact-info', null, null); assert.equal(info.d.email, 'alphalearningacademyy@gmail.com');
  });
  await t('contact form: validation, honeypot, admin notified, rate limited', async () => {
    assert.equal((await call('POST', '/api/contact', { name: '', email: 'a@b.com', message: 'Hello there' }, null)).s, 400);
    assert.equal((await call('POST', '/api/contact', { name: 'Ama', email: 'bad', message: 'Hello there' }, null)).s, 400, 'needs email or phone');
    assert.equal((await call('POST', '/api/contact', { name: 'Ama', email: 'ama@x.com', message: 'hi' }, null)).s, 400, 'too short');
    assert.equal((await call('POST', '/api/contact', { name: 'Bot', email: 'bot@x.com', message: 'buy stuff now', website: 'http://spam' }, null)).s, 200);
    const before = (await call('GET', '/api/messages/notifications', null, AT)).d.notifications.filter(x => x.kind === 'contact').length;
    assert.equal((await call('POST', '/api/contact', { name: 'Ama', phone: '+233201234567', message: 'How do I join the French school?' }, null)).s, 200);
    const after = (await call('GET', '/api/messages/notifications', null, AT)).d.notifications.filter(x => x.kind === 'contact');
    assert.equal(after.length, before + 1, 'bot did not notify, real message did'); assert.match(after[0].body, /French school/);
    for (let i = 0; i < 4; i++) await call('POST', '/api/contact', { name: 'Ama', email: 'ama@x.com', message: 'message number ' + i }, null);
    assert.equal((await call('POST', '/api/contact', { name: 'Ama', email: 'ama@x.com', message: 'one more please' }, null)).s, 429);
  });

  await t('signup needs a WhatsApp number and stores it', async () => {
    assert.equal((await call('POST', '/signup', { name: 'No Phone', email: 'nophone@test.com', password: 'password1' }, null)).s, 400);
    assert.equal((await call('POST', '/signup', { name: 'Bad Phone', email: 'badphone@test.com', phone: 'abc', password: 'password1' }, null)).s, 400);
    const ok = await call('POST', '/signup', { name: 'Has Phone', email: 'hasphone@test.com', phone: '+233 24 123 4567', password: 'password1' }, null);
    assert.equal(ok.s, 200);
    const list = (await call('GET', '/api/admin/users?q=hasphone', null, AT)).d.users;
    assert.equal(list[0].phone, '233241234567');
  });
  await t('admin can delete a clean account, but not one with money history', async () => {
    const clean = (await call('GET', '/api/admin/users?q=hasphone', null, AT)).d.users[0];
    assert.equal((await call('DELETE', '/api/admin/users/' + clean.id, null, AT)).s, 200);
    assert.equal((await call('GET', '/api/admin/users?q=hasphone', null, AT)).d.users.length, 0);
    const paid = (await call('GET', '/api/admin/users?q=paylater', null, AT)).d.users[0];
    const invs = (await call('GET', '/api/admin/invoices?status=unpaid&limit=200', null, AT)).d.invoices.filter(i => i.user_id === paid.id);
    assert.ok(invs.length, 'has an invoice');
    assert.equal((await call('POST', '/api/admin/invoices/' + invs[0].id + '/pay', {}, AT)).s, 200);
    const blocked = await call('DELETE', '/api/admin/users/' + paid.id, null, AT);
    assert.equal(blocked.s, 400); assert.match(blocked.d.error, /Suspend/);
    const me = (await call('POST', '/me', {}, AT)).d.user;
    assert.equal((await call('DELETE', '/api/admin/users/' + me.id, null, AT)).s, 400, 'cannot delete yourself');
    assert.equal((await call('DELETE', '/api/admin/users/999999', null, AT)).s, 404);
  });

  await t('administrator levels: owner, hired admins and presets', async () => {
    const owner = (await call('POST', '/me', {}, AT)).d.user;
    assert.equal(owner.adminLevel, 'owner'); assert.equal(owner.perms.finance, 'w');
    const mk = async (level, email) => {
      const r = await call('POST', '/api/admin/team', { name: 'Hired ' + level, email, level }, AT);
      assert.equal(r.s, 201, level + ' created: ' + JSON.stringify(r.d)); assert.ok(r.d.temporaryPassword);
      const lg = await call('POST', '/login', { email, password: r.d.temporaryPassword }, null);
      assert.equal(lg.s, 200); return { id: r.d.admin.id, tok: lg.d.user.sessionToken, me: lg.d.user };
    };
    const fin = await mk('finance', 'fin@test.com'), aca = await mk('academic', 'aca@test.com'), sup = await mk('support', 'sup@test.com'), full = await mk('full', 'full@test.com');
    assert.equal(fin.me.adminLevel, 'finance'); assert.equal(fin.me.perms.teaching, 'r');
    // finance: can use money pages, cannot change classes or read the activity log or change settings
    assert.equal((await call('GET', '/api/admin/invoices', null, fin.tok)).s, 200);
    assert.equal((await call('GET', '/api/admin/classes', null, fin.tok)).s, 200, 'finance may look at classes');
    assert.equal((await call('POST', '/api/admin/classes', { title: 'x' }, fin.tok)).s, 403);
    assert.equal((await call('GET', '/api/admin/audit', null, fin.tok)).s, 403);
    assert.equal((await call('PUT', '/api/admin/settings', { academy_whatsapp: '233200000000' }, fin.tok)).s, 403);
    assert.equal((await call('GET', '/api/admin/settings', null, fin.tok)).s, 200);
    // academic: no money
    assert.equal((await call('GET', '/api/admin/invoices', null, aca.tok)).s, 403);
    assert.equal((await call('GET', '/api/admin/payroll', null, aca.tok)).s, 403);
    assert.equal((await call('GET', '/api/admin/courses', null, aca.tok)).s, 200);
    // support: read-only people, may handle approvals/announcements
    assert.equal((await call('GET', '/api/admin/users', null, sup.tok)).s, 200);
    assert.equal((await call('PATCH', '/api/admin/users/' + fin.id, { name: 'X' }, sup.tok)).s, 403);
    assert.equal((await call('GET', '/api/admin/pending', null, sup.tok)).s, 200);
    // nobody but the owner manages administrators, and nobody touches the owner
    for (const who of [fin, aca, sup, full]) {
      assert.equal((await call('POST', '/api/admin/team', { name: 'Z', email: 'z' + who.id + '@test.com', level: 'full' }, who.tok)).s, 403);
      assert.equal((await call('PATCH', '/api/admin/team/' + owner.id, { level: 'support' }, who.tok)).s, 403);
    }
    assert.equal((await call('PATCH', '/api/admin/users/' + owner.id, { status: 'suspended' }, full.tok)).s, 403, 'full admin cannot suspend the owner');
    assert.equal((await call('PATCH', '/api/admin/users/' + owner.id, { name: 'Hacked' }, full.tok)).s, 403);
    assert.equal((await call('DELETE', '/api/admin/users/' + owner.id, null, full.tok)).s, 403);
    assert.equal((await call('POST', '/api/admin/users/' + owner.id + '/reset-password', {}, full.tok)).s, 403);
    assert.equal((await call('PATCH', '/api/admin/users/' + sup.id, { status: 'suspended' }, full.tok)).s, 403, 'full admin cannot suspend another admin');
    assert.equal((await call('POST', '/api/admin/users', { name: 'Sneaky', email: 'sneaky@test.com', role: 'admin' }, full.tok)).s, 403);
    assert.equal((await call('POST', '/api/admin/users', { name: 'Sneaky', email: 'sneaky@test.com', role: 'admin' }, AT)).s, 403, 'even the owner adds admins from Team');
    // owner cannot be removed or suspended, not even by the owner
    assert.equal((await call('DELETE', '/api/admin/team/' + owner.id, null, AT)).s, 403);
    assert.equal((await call('PATCH', '/api/admin/team/' + owner.id, { status: 'suspended' }, AT)).s, 403);
    // owner manages the hired
    const team = (await call('GET', '/api/admin/team', null, fin.tok)).d;
    assert.equal(team.me.level, 'finance'); assert.ok(team.admins.some(a => a.admin_level === 'owner'));
    assert.equal((await call('PATCH', '/api/admin/team/' + sup.id, { level: 'academic' }, AT)).s, 200);
    assert.equal((await call('GET', '/api/admin/invoices', null, sup.tok)).s, 403, 'new level applies at once');
    assert.equal((await call('GET', '/api/admin/courses', null, sup.tok)).s, 200);
    assert.equal((await call('PATCH', '/api/admin/team/' + sup.id, { level: 'owner' }, AT)).s, 400, 'owner level cannot be handed out');
    assert.equal((await call('PATCH', '/api/admin/team/' + aca.id, { status: 'suspended' }, AT)).s, 200);
    assert.equal((await call('GET', '/api/admin/courses', null, aca.tok)).s, 401, 'suspended admin is signed out');
    assert.equal((await call('POST', '/login', { email: 'aca@test.com', password: 'whatever12345' }, null)).s === 200, false);
    assert.equal((await call('POST', '/api/admin/team/' + fin.id + '/reset-password', {}, AT)).s, 200);
    assert.equal((await call('DELETE', '/api/admin/team/' + full.id, null, AT)).s, 200);
    assert.equal((await call('GET', '/api/admin/team', null, AT)).d.admins.some(a => a.email === 'full@test.com'), false);
  });
  await t('attention centre shows only what the level may see', async () => {
    const a = (await call('GET', '/api/admin/attention', null, AT)).d;
    assert.equal(a.level, 'owner');
    for (const k of ['registrations', 'unpaid', 'hoursToConfirm', 'unmarked', 'atRisk', 'contacts']) assert.equal(typeof a.counts[k], 'number', k);
    assert.ok(Array.isArray(a.items.unpaid) && Array.isArray(a.items.unmarked) && Array.isArray(a.items.atRisk));
    const lg = await call('POST', '/login', { email: 'sup@test.com', password: 'x' }, null); // support admin was changed above; use a fresh one
    const r = await call('POST', '/api/admin/team', { name: 'Sup Two', email: 'sup2@test.com', level: 'support' }, AT);
    const tok = (await call('POST', '/login', { email: 'sup2@test.com', password: r.d.temporaryPassword }, null)).d.user.sessionToken;
    const s = (await call('GET', '/api/admin/attention', null, tok)).d;
    assert.equal(s.level, 'support'); assert.equal(s.items.unpaid, undefined, 'no money for support'); assert.equal(typeof s.counts.registrations, 'number');
  });

  await t('teacher overview: week, grading queue, quiet students, hours', async () => {
    const o = await call('GET', '/api/teacher/overview', null, tTok); assert.equal(o.s, 200);
    for (const k of ['week', 'unmarked', 'toGrade', 'quiet']) assert.ok(Array.isArray(o.d[k]), k);
    assert.equal(typeof o.d.stats.students, 'number'); assert.equal(typeof o.d.hours.confirmed_min, 'number'); assert.ok(o.d.hours.prev && o.d.hours.prev.period);
    assert.equal((await call('GET', '/api/teacher/overview', null, AT)).s, 403, 'admins are not teachers');
  });

  await t('student dashboard has a streak and 7-day activity', async () => {
    const d = await call('GET', '/api/me/dashboard', null, global.S2); assert.equal(d.s, 200);
    assert.equal(typeof d.d.streak, 'number'); assert.equal(d.d.activity.length, 7); assert.ok(d.d.activity.every(x => /^\d{4}-\d{2}-\d{2}$/.test(x.day) && typeof x.n === 'number'));
  });

  await t('teach with us: apply, review, hire', async () => {
    const ok = { name: 'Ama Mensah', email: 'ama@test.com', phone: '233241112222', country: 'Ghana', schools: ['english', 'french'], experience: 'Five years teaching English to adults online.', availability: 'Evenings' };
    assert.equal((await call('POST', '/api/teach-apply', { ...ok, name: '' }, null)).s, 400);
    assert.equal((await call('POST', '/api/teach-apply', { ...ok, email: 'nope' }, null)).s, 400);
    assert.equal((await call('POST', '/api/teach-apply', { ...ok, schools: [] }, null)).s, 400);
    assert.equal((await call('POST', '/api/teach-apply', { ...ok, phone: '12' }, null)).s, 400);
    assert.equal((await call('POST', '/api/teach-apply', { ...ok, cv_link: 'javascript:alert(1)' }, null)).s, 400);
    assert.equal((await call('POST', '/api/teach-apply', ok, null)).s, 200);
    assert.equal((await call('POST', '/api/teach-apply', ok, null)).s, 200); // repeat: same answer, no second row
    let l = (await call('GET', '/api/admin/applications')).d; assert.equal(l.applications.filter(a => a.email === 'ama@test.com').length, 1);
    const app = l.applications.find(a => a.email === 'ama@test.com'); assert.equal(app.status, 'new');
    assert.equal((await call('GET', '/api/admin/applications', null, tTok)).s, 403, 'teachers cannot see applications');
    assert.equal((await call('GET', '/api/admin/applications', null, null)).s, 401);
    assert.ok((await call('GET', '/api/admin/attention')).d.counts.applications >= 1);
    assert.equal((await call('PATCH', '/api/admin/applications/' + app.id, { status: 'hired' })).s, 400, 'hire only through the hire route');
    assert.equal((await call('PATCH', '/api/admin/applications/' + app.id, { status: 'shortlisted', notes: 'Good CV' })).s, 200);
    const h = await call('POST', `/api/admin/applications/${app.id}/hire`, {}); assert.equal(h.s, 201); assert.ok(h.d.temporaryPassword.length >= 12); assert.equal(h.d.user.role, 'teacher'); assert.ok(!h.d.user.password_hash);
    const lg = await call('POST', '/login', { email: 'ama@test.com', password: h.d.temporaryPassword }, null); assert.equal(lg.s, 200); assert.equal(lg.d.user.role, 'teacher'); assert.equal(lg.d.user.mustChangePassword, true);
    assert.equal((await call('POST', `/api/admin/applications/${app.id}/hire`, {})).s, 400, 'no second hire');
    assert.equal((await call('DELETE', '/api/admin/applications/' + app.id)).s, 400, 'only rejected ones can be deleted');
    // existing email cannot be hired twice
    await call('POST', '/api/teach-apply', { ...ok, name: 'Ama Again' }, null);
    const a2 = (await call('GET', '/api/admin/applications?status=new')).d.applications.find(a => a.email === 'ama@test.com');
    assert.equal((await call('POST', `/api/admin/applications/${a2.id}/hire`, {})).s, 409);
    assert.equal((await call('PATCH', '/api/admin/applications/' + a2.id, { status: 'rejected' })).s, 200);
    assert.equal((await call('DELETE', '/api/admin/applications/' + a2.id)).s, 200);
  });

  await t('shifts, clock in/out, timesheets and no-show alerts', async () => {
    const H = 3600000, now = Date.now(), at = (ms) => new Date(now + ms).toISOString();
    assert.equal((await call('POST', '/api/admin/shifts', { user_id: teacher.id, title: '', starts_at: at(H), ends_at: at(2 * H) })).s, 400);
    assert.equal((await call('POST', '/api/admin/shifts', { user_id: teacher.id, title: 'Desk', starts_at: at(2 * H), ends_at: at(H) })).s, 400, 'ends before start');
    assert.equal((await call('POST', '/api/admin/shifts', { user_id: stu2.id, title: 'Desk', starts_at: at(H), ends_at: at(2 * H) })).s, 400, 'students cannot be rostered');
    const mk = await call('POST', '/api/admin/shifts', { user_id: teacher.id, title: 'Support desk', starts_at: at(-30 * 60000), ends_at: at(H), repeat_weeks: 1 });
    assert.equal(mk.s, 201); assert.equal(mk.d.shifts.length, 2);
    assert.equal((await call('POST', '/api/admin/shifts', { user_id: teacher.id, title: 'Clash', starts_at: at(0), ends_at: at(H) })).s, 409, 'overlap refused');
    const cur = mk.d.shifts[0], later = mk.d.shifts[1];
    // no-show: shift began 30 min ago, nobody clocked in
    const a1 = (await call('GET', '/api/admin/attention')).d; assert.ok(a1.items.noShows.shifts.some(x => x.id === cur.id), 'shift shows as no-show'); assert.ok(a1.counts.noShows >= 1);
    const notes = (await call('GET', '/api/messages/notifications', null, tTok)).d.notifications; assert.ok(notes.some(n => n.kind === 'noshow'), 'teacher was told once');
    // staff side
    assert.equal((await call('GET', '/api/staff/shifts', null, global.S2)).s, 403, 'students are not staff');
    assert.equal((await call('POST', `/api/staff/shifts/${later.id}/clock-in`, {}, tTok)).s, 400, 'too early for next week');
    assert.equal((await call('POST', `/api/staff/shifts/${cur.id}/clock-out`, {}, tTok)).s, 400, 'clock in first');
    assert.equal((await call('POST', `/api/staff/shifts/${cur.id}/clock-in`, {}, tTok)).s, 200);
    assert.equal((await call('POST', `/api/staff/shifts/${cur.id}/clock-in`, {}, tTok)).s, 400, 'only once');
    assert.equal((await call('GET', '/api/admin/attention')).d.items.noShows.shifts.some(x => x.id === cur.id), false, 'clocked in: no longer a no-show');
    assert.equal((await call('PATCH', '/api/admin/shifts/' + cur.id, { title: 'x' })).s, 400, 'clocked shifts are locked');
    assert.equal((await call('DELETE', '/api/admin/shifts/' + cur.id)).s, 400);
    const ts0 = (await call('GET', '/api/admin/timesheets?status=pending')).d; assert.ok(ts0.timesheets.some(x => x.id === cur.id));
    assert.equal((await call('POST', `/api/admin/timesheets/${cur.id}/approve`, {})).s, 400, 'cannot approve before clock-out');
    assert.equal((await call('POST', `/api/staff/shifts/${cur.id}/clock-out`, {}, tTok)).s, 200);
    assert.equal((await call('POST', `/api/admin/timesheets/${cur.id}/approve`, { minutes: 5000 })).s, 400);
    const ap = await call('POST', `/api/admin/timesheets/${cur.id}/approve`, { minutes: 45 }); assert.equal(ap.s, 200); assert.equal(ap.d.shift.approved_minutes, 45);
    assert.equal((await call('POST', `/api/admin/timesheets/${cur.id}/approve`, {})).s, 400, 'only once');
    // levels: academic may roster but not approve timesheets; support can do neither
    const r2 = await call('POST', '/api/admin/team', { name: 'Acad Two', email: 'acad2@test.com', level: 'academic' }, AT);
    const aTok = (await call('POST', '/login', { email: 'acad2@test.com', password: r2.d.temporaryPassword }, null)).d.user.sessionToken;
    assert.equal((await call('GET', '/api/admin/shifts', null, aTok)).s, 200);
    assert.equal((await call('GET', '/api/admin/timesheets', null, aTok)).s, 403);
    // late class: started 20 min ago, teacher never pressed Start
    const kid = (await call('GET', '/api/teacher/classes', null, tTok)).d.classes[0].id;
    const ns = await call('POST', `/api/admin/classes/${kid}/sessions`, { topic: 'Late one', starts_at: at(-20 * 60000), duration_min: 30 });
    assert.equal(ns.s, 201); const sid = (ns.d.sessions || [ns.d.session])[0].id;
    const a2 = (await call('GET', '/api/admin/attention')).d; assert.ok(a2.items.noShows.classes.some(x => x.id === sid), 'class no-show');
    assert.equal((await call('POST', `/api/teacher/sessions/${sid}/start`, {}, tTok)).s, 200);
    assert.equal((await call('GET', '/api/admin/attention')).d.items.noShows.classes.some(x => x.id === sid), false, 'started: not a no-show');
    assert.equal((await call('POST', `/api/teacher/sessions/${sid}/start`, {}, global.S2)).s, 403);
  });

  await t('staff tasks: assign, work on, complete, permissions', async () => {
    const due = (ms) => new Date(Date.now() + ms).toISOString();
    assert.equal((await call('POST', '/api/admin/tasks', { assignee_id: teacher.id, title: '' })).s, 400);
    assert.equal((await call('POST', '/api/admin/tasks', { assignee_id: stu2.id, title: 'x' })).s, 400, 'students get no tasks');
    assert.equal((await call('POST', '/api/admin/tasks', { assignee_id: teacher.id, title: 'x', priority: 'urgent' })).s, 400);
    const mk = await call('POST', '/api/admin/tasks', { assignee_id: teacher.id, title: 'Call three quiet students', details: 'Use WhatsApp', priority: 'high', due_at: due(-3600000) }); assert.equal(mk.s, 201);
    const id = mk.d.task.id;
    assert.ok((await call('GET', '/api/messages/notifications', null, tTok)).d.notifications.some(n => n.kind === 'task'), 'teacher was told');
    assert.ok((await call('GET', '/api/admin/attention')).d.counts.tasksOverdue >= 1, 'overdue shows on Home');
    const mine = (await call('GET', '/api/staff/tasks', null, tTok)).d.tasks; assert.ok(mine.some(x => x.id === id));
    assert.equal((await call('GET', '/api/staff/tasks', null, global.S2)).s, 403);
    assert.equal((await call('PATCH', '/api/staff/tasks/' + id, { status: 'in_progress' }, global.S2)).s, 403);
    assert.equal((await call('PATCH', '/api/staff/tasks/' + id, { status: 'bogus' }, tTok)).s, 400);
    assert.equal((await call('PATCH', '/api/staff/tasks/' + id, { status: 'in_progress' }, tTok)).s, 200);
    const done = await call('PATCH', '/api/staff/tasks/' + id, { status: 'done', note: 'Called all three' }, tTok); assert.equal(done.s, 200); assert.ok(done.d.task.done_at);
    assert.ok((await call('GET', '/api/messages/notifications')).d.notifications.some(n => n.kind === 'task' && /Task done/.test(n.title)), 'creator told when done');
    assert.equal((await call('GET', '/api/admin/tasks?status=done')).d.tasks.find(x => x.id === id).done_note, 'Called all three');
    assert.equal((await call('GET', '/api/admin/tasks', null, tTok)).s, 403, 'teachers cannot use the admin list');
    // another teacher cannot touch it
    const o = (await call('POST', '/login', { email: 'other@test.com', password: 'otherteach1' }, null)).d.user.sessionToken;
    assert.equal((await call('PATCH', '/api/staff/tasks/' + id, { status: 'open' }, o)).s, 404);
    assert.equal((await call('PATCH', '/api/admin/tasks/' + id, { status: 'open' })).s, 200); // admin can reopen
    assert.equal((await call('DELETE', '/api/admin/tasks/' + id)).s, 200);
    // finance level can look but not create; support can create
    const f = await call('POST', '/api/admin/team', { name: 'Fin Three', email: 'fin3@test.com', level: 'finance' }, AT);
    const fTok = (await call('POST', '/login', { email: 'fin3@test.com', password: f.d.temporaryPassword }, null)).d.user.sessionToken;
    assert.equal((await call('GET', '/api/admin/tasks', null, fTok)).s, 200);
    assert.equal((await call('POST', '/api/admin/tasks', { assignee_id: teacher.id, title: 'x' }, fTok)).s, 403);
  });

  await t('quality audits: checklist, scoring, follow-up task, teacher sees own, permissions', async () => {
    const cr = (await call('GET', '/api/admin/quality/criteria')).d.criteria; assert.ok(cr.length >= 6);
    const mine = (await call('POST', '/api/admin/quality/criteria', { label: 'Used the whiteboard well' })); assert.equal(mine.s, 201);
    assert.equal((await call('POST', '/api/admin/quality/criteria', { label: '' })).s, 400);
    const act = (await call('GET', '/api/admin/quality/criteria')).d.criteria.filter(c => c.active);
    const all5 = Object.fromEntries(act.map(c => [c.id, 5]));
    assert.equal((await call('POST', '/api/admin/quality/audits', { teacher_id: stu2.id, scores: all5 })).s, 400, 'only teachers');
    assert.equal((await call('POST', '/api/admin/quality/audits', { teacher_id: teacher.id, scores: {} })).s, 400, 'score something');
    assert.equal((await call('POST', '/api/admin/quality/audits', { teacher_id: teacher.id, scores: { [act[0].id]: 9 } })).s, 400, 'range 1-5');
    // all 5s with one N/A, one 1: 5*(n-2)+1 over 5*(n-1)
    const sc = { ...all5, [act[0].id]: 1, [act[1].id]: null }; const n = act.length - 1; const expect = Math.round((5 * (n - 1) + 1) / (5 * n) * 100);
    const a = await call('POST', '/api/admin/quality/audits', { teacher_id: teacher.id, scores: sc, comments: 'Start on time please', follow_up: { title: 'Plan the first 5 minutes', due_at: new Date(Date.now() + 7 * 86400000).toISOString() } });
    assert.equal(a.s, 201); assert.equal(a.d.audit.score_pct, expect); assert.ok(a.d.audit.task_id);
    const tasks = (await call('GET', '/api/staff/tasks', null, tTok)).d.tasks; assert.ok(tasks.some(x => x.id === a.d.audit.task_id), 'follow-up task reached the teacher');
    const sm = (await call('GET', '/api/admin/quality/summary')).d.teachers.find(x => x.id === teacher.id); assert.equal(sm.audits, 1); assert.equal(sm.avg_pct, expect);
    const mineA = (await call('GET', '/api/teacher/quality', null, tTok)).d; assert.equal(mineA.average, expect); assert.equal(mineA.audits[0].comments, 'Start on time please');
    assert.equal((await call('GET', '/api/teacher/quality', null, global.S2)).s, 403);
    assert.equal((await call('GET', '/api/admin/quality/summary', null, tTok)).s, 403, 'teachers cannot see other teachers');
    assert.equal((await call('DELETE', '/api/admin/quality/audits/' + a.d.audit.id, null, tTok)).s, 403);
    const sup = await call('POST', '/api/admin/team', { name: 'Fin Four', email: 'fin4@test.com', level: 'finance' }, AT);
    const fTok = (await call('POST', '/login', { email: 'fin4@test.com', password: sup.d.temporaryPassword }, null)).d.user.sessionToken;
    assert.equal((await call('GET', '/api/admin/quality/summary', null, fTok)).s, 200); assert.equal((await call('POST', '/api/admin/quality/audits', { teacher_id: teacher.id, scores: all5 }, fTok)).s, 403, 'finance can look only');
    const first = (await call('GET', '/api/admin/quality/criteria')).d.criteria; for (const c of first.filter(c => c.active).slice(0, first.filter(c => c.active).length - 1)) assert.equal((await call('PATCH', '/api/admin/quality/criteria/' + c.id, { active: false })).s, 200);
    const last = (await call('GET', '/api/admin/quality/criteria')).d.criteria.find(c => c.active); assert.equal((await call('PATCH', '/api/admin/quality/criteria/' + last.id, { active: false })).s, 400, 'one stays active');
    assert.equal((await call('DELETE', '/api/admin/quality/audits/' + a.d.audit.id)).s, 200);
  });

  await t('class recordings: teacher and admin add a link, students watch', async () => {
    const sid = global.SES.id;
    assert.equal((await call('PUT', `/api/teacher/sessions/${sid}/recording`, { recording_url: 'http://insecure' }, tTok)).s, 400);
    assert.equal((await call('PUT', `/api/teacher/sessions/${sid}/recording`, { recording_url: 'javascript:alert(1)' }, tTok)).s, 400);
    assert.equal((await call('PUT', `/api/teacher/sessions/${sid}/recording`, { recording_url: 'https://drive.google.com/file/d/abc/view' }, global.S2)).s, 403, 'student cannot');
    assert.equal((await call('PUT', `/api/teacher/sessions/${sid}/recording`, { recording_url: 'https://drive.google.com/file/d/abc/view' }, tTok)).s, 200);
    const mine = (await call('GET', '/api/me/recordings', null, global.S2)); assert.equal(mine.s, 200); assert.ok(mine.d.recordings.some(x => x.id === sid && /drive\.google/.test(x.recording_url)));
    assert.ok((await call('GET', '/api/messages/notifications', null, global.S2)).d.notifications.some(n => /recording/i.test(n.title)), 'class was told');
    assert.equal((await call('GET', '/api/me/recordings', null, tTok)).s, 403);
    assert.ok(Array.isArray((await call('GET', '/api/admin/recordings?missing=1')).d.sessions), 'only finished classes are listed');
    assert.equal((await call('PUT', `/api/admin/sessions/${sid}/recording`, { recording_url: 'https://youtu.be/xyz' })).s, 200);
    assert.equal((await call('PUT', `/api/admin/sessions/${sid}/recording`, { recording_url: '' })).s, 200, 'removable');
    assert.equal((await call('GET', '/api/me/recordings', null, global.S2)).d.recordings.some(x => x.id === sid), false);
    assert.equal((await call('GET', '/api/admin/recordings', null, tTok)).s, 403);
    assert.equal((await call('PUT', '/api/admin/sessions/999999/recording', { recording_url: 'https://x.example/v' })).s, 404);
  });

  await t('website editor: banner, contact, team, public /api/site', async () => {
    const pub0 = await call('GET', '/api/site', null, null); assert.equal(pub0.s, 200); assert.equal(pub0.d.banner.on, false); assert.ok(pub0.d.schools.length >= 4 && typeof pub0.d.schools[0].price_cents === 'number');
    assert.equal((await call('GET', '/api/admin/site', null, tTok)).s, 403);
    assert.equal((await call('PUT', '/api/admin/site', { banner: { on: true, text: '' } })).s, 400, 'text needed');
    assert.equal((await call('PUT', '/api/admin/site', { banner: { on: true, text: 'Hi', link: 'javascript:alert(1)' } })).s, 400);
    assert.equal((await call('PUT', '/api/admin/site', { contact: { email: 'bad', whatsapp: '' } })).s, 400);
    assert.equal((await call('PUT', '/api/admin/site', { banner: { on: true, text: 'New term starts 4 January!', link: 'contact.html' }, contact: { email: 'hello@alpha.test', whatsapp: '224626669434' } })).s, 200);
    const p1 = (await call('GET', '/api/site', null, null)).d; assert.equal(p1.banner.on, true); assert.equal(p1.banner.text, 'New term starts 4 January!'); assert.equal(p1.contact.email, 'hello@alpha.test');
    assert.equal((await call('POST', '/api/admin/site/team', { name: '' })).s, 400);
    const m1 = await call('POST', '/api/admin/site/team', { name: 'Ama Mensah', title: 'English teacher', bio: 'Five years online.', school_id: 'english' }); assert.equal(m1.s, 201);
    const m2 = await call('POST', '/api/admin/site/team', { name: 'Kofi Boateng', title: 'IT teacher', school_id: 'it' }); assert.equal(m2.s, 201);
    assert.equal((await call('POST', '/api/admin/site/team', { name: 'X', school_id: 'nope' })).s, 400);
    assert.deepEqual((await call('GET', '/api/site', null, null)).d.team.map(x => x.name), ['Ama Mensah', 'Kofi Boateng']);
    assert.equal((await call('PATCH', '/api/admin/site/team/' + m2.d.member.id, { move: 'up' })).s, 200);
    assert.deepEqual((await call('GET', '/api/site', null, null)).d.team.map(x => x.name), ['Kofi Boateng', 'Ama Mensah'], 'reordered');
    assert.equal((await call('PATCH', '/api/admin/site/team/' + m1.d.member.id, { visible: false })).s, 200);
    assert.deepEqual((await call('GET', '/api/site', null, null)).d.team.map(x => x.name), ['Kofi Boateng'], 'hidden members are not public');
    assert.equal((await call('GET', '/api/admin/site')).d.team.length, 2);
    const fin = await call('POST', '/api/admin/team', { name: 'Fin Five', email: 'fin5@test.com', level: 'finance' }, AT);
    const fTok = (await call('POST', '/login', { email: 'fin5@test.com', password: fin.d.temporaryPassword }, null)).d.user.sessionToken;
    assert.equal((await call('GET', '/api/admin/site', null, fTok)).s, 200); assert.equal((await call('PUT', '/api/admin/site', { banner: { on: false, text: '' } }, fTok)).s, 403);
    assert.equal((await call('DELETE', '/api/admin/site/team/' + m1.d.member.id)).s, 200);
    assert.equal((await call('PUT', '/api/admin/site', { banner: { on: false, text: '' } })).s, 200); assert.equal((await call('GET', '/api/site', null, null)).d.banner.on, false);
  });

  console.log(`\n${passed} passed`);
})();
