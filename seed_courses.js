// Fills the courses table from the real site folders (run once: node seed_courses.js <path-to-alpha-academy>)
const fs = require('fs'), path = require('path');
require('dotenv').config();
const db = require('./db');
const root = process.argv[2] || path.join(__dirname, '..', 'alpha-academy');
const LEVELS = {
  english: { beginner: 'A1', 'pre-intermediate': 'A2', intermediate: 'B1-B2', advanced: 'C1', toefl: 'Exam', ielts: 'Exam' },
  french:  { beginner: 'A1', 'pre-intermediate': 'A2', intermediate: 'B1', advanced: 'B2-C1', 'delf-dalf': 'Exam', 'tcf-tef': 'Exam' },
};
const ACR = { html: 'HTML', css: 'CSS', sql: 'SQL', cpp: 'C++', ip: 'IP', toefl: 'TOEFL', ielts: 'IELTS', delf: 'DELF', dalf: 'DALF', tcf: 'TCF', tef: 'TEF', it: 'IT', ar: 'AR' };
const nice = (s) => s.split('-').map(w => ACR[w] || w[0].toUpperCase() + w.slice(1)).join(' ');
const count = (d) => fs.readdirSync(d).filter(f => f.endsWith('.html') && f !== 'index.html' && f !== 'live-session.html').length;
const dirs = (d) => fs.existsSync(d) ? fs.readdirSync(d).filter(x => fs.statSync(path.join(d, x)).isDirectory()) : [];
(async () => {
  await db.migrate();
  let n = 0;
  for (const school of ['english', 'french', 'arabic', 'it']) {
    for (const track of dirs(path.join(root, school))) {
      if (['reference', 'assets', 'images'].includes(track)) continue;
      for (const course of dirs(path.join(root, school, track))) {
        const d = path.join(root, school, track, course);
        const lessons = count(d); if (!lessons) continue;
        const title = (LEVELS[school] ? nice(track) + ': ' : '') + nice(course);
        await db.q(`INSERT INTO courses (school_id,track,slug,title,level,lessons,path) VALUES ($1,$2,$3,$4,$5,$6,$7)
                    ON CONFLICT (school_id,track,slug) DO UPDATE SET lessons=EXCLUDED.lessons, path=EXCLUDED.path`,
          [school, track, course, title, (LEVELS[school] || {})[track] || null, lessons, `${school}/${track}/${course}/index.html`]);
        n++;
      }
    }
  }
  console.log('courses synced:', n); await db.pool.end();
})().catch(e => { console.error(e); process.exit(1); });
