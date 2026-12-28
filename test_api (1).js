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
  await t('signup creates student', async () => { const r = await call('POST', '/signup', { name: 'Stu One', email: 'stu1@test.com', password: 'password1', role: 'admin' }, null); assert.equal(r.s, 200); assert.equal(r.d.user.role, 'student'); global.S1 = r.d.user; });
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

  console.log(`\n${passed} passed`);
})();
