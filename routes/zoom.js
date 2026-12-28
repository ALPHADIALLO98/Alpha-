// Zoom Server-to-Server OAuth: creates a meeting and returns the links.
// Needs ZOOM_ACCOUNT_ID, ZOOM_CLIENT_ID and ZOOM_CLIENT_SECRET (set in Render, never in the website).
const configured = () => !!(process.env.ZOOM_ACCOUNT_ID && process.env.ZOOM_CLIENT_ID && process.env.ZOOM_CLIENT_SECRET);
async function token() {
  const basic = Buffer.from(`${process.env.ZOOM_CLIENT_ID}:${process.env.ZOOM_CLIENT_SECRET}`).toString('base64');
  const r = await fetch(`https://zoom.us/oauth/token?grant_type=account_credentials&account_id=${encodeURIComponent(process.env.ZOOM_ACCOUNT_ID)}`,
    { method: 'POST', headers: { Authorization: 'Basic ' + basic } });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.access_token) throw new Error('Zoom refused the sign-in. Check ZOOM_ACCOUNT_ID, ZOOM_CLIENT_ID and ZOOM_CLIENT_SECRET.');
  return d.access_token;
}
async function createMeeting({ topic, startsAt, durationMin }) {
  if (!configured()) throw Object.assign(new Error('Zoom is not connected yet. Paste a meeting link instead, or ask the administrator to connect Zoom.'), { code: 'NOT_CONFIGURED' });
  const t = await token();
  const r = await fetch('https://api.zoom.us/v2/users/me/meetings', {
    method: 'POST', headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' },
    body: JSON.stringify({ topic: String(topic).slice(0, 190), type: 2, start_time: new Date(startsAt).toISOString().replace(/\.\d+Z$/, 'Z'), duration: durationMin, timezone: 'UTC',
      settings: { join_before_host: false, waiting_room: true, mute_upon_entry: true } })
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.message || 'Zoom could not create the meeting.');
  return { id: String(d.id), joinUrl: d.join_url, startUrl: d.start_url, passcode: d.password || null };
}
module.exports = { configured, createMeeting };
