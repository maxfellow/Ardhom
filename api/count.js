// Ardhom · plan reader
// Receives up to 3 plan page images (JPEG, base64) from the Plan your build page,
// asks Claude to read the walls, and returns a Kemp block estimate.
// Needs the ANTHROPIC_API_KEY environment variable in Vercel. The key never reaches the browser.

const MODEL = process.env.ARDHOM_MODEL || 'claude-sonnet-5-5';
const BLOCKS_PER_SQFT = 144 / (11.5 * 6); // 2.087, face of an 11.5 × 6 in block
const BREAKAGE = 1.04;
const DOOR_SQFT = 21;   // 3 × 7 ft
const WINDOW_SQFT = 16; // 4 × 4 ft
const MAX_IMAGES = 3;
const MAX_B64 = 1_400_000; // per image, about 1 MB

// light per-instance rate limit: 4 plans per IP per hour
const hits = new Map();
function limited(ip) {
  const now = Date.now(), hour = 3600_000;
  const list = (hits.get(ip) || []).filter(t => now - t < hour);
  if (list.length >= 4) { hits.set(ip, list); return true; }
  list.push(now); hits.set(ip, list); return false;
}

const PROMPT = `You are an estimator for Ardhom, a supplier of interlocking mud blocks in India.
Read the attached architectural floor plan (one or more pages) and measure the masonry walls.

Rules:
- Use the written dimensions on the drawing (feet and inches) wherever they exist. If a dimension is missing, estimate it from the scale of nearby dimensioned elements.
- If the same building appears twice (for example once furnished and once dimensioned), count it ONCE.
- Outer walls = the external perimeter walls of each building. Inner walls = partitions between rooms inside the building.
- Do not count glass walls, open sides, railings, columns, furniture, cars, steps or landscaping.
- Count doors and windows you can see in walls.
- Separate buildings (house, office, outhouse) should be listed separately.

Reply with JSON only, no other text, in exactly this shape:
{"is_floor_plan": true,
 "buildings":[{"name":"string","outer_running_ft":number,"inner_running_ft":number,"doors":number,"windows":number,"glass_running_ft":number}],
 "confidence":"high"|"medium"|"low",
 "notes":"one or two short sentences about assumptions, in plain English"}
If the image is not a floor plan, reply {"is_floor_plan": false, "buildings": [], "confidence":"low", "notes":"..."}.`;

function num(v, lo, hi) { v = Number(v); if (!isFinite(v)) return 0; return Math.min(hi, Math.max(lo, v)); }

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'method' });
  if (!process.env.ANTHROPIC_API_KEY) return res.status(503).json({ error: 'not_configured' });

  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'x';
  if (limited(ip)) return res.status(429).json({ error: 'too_many' });

  const body = req.body || {};
  const images = Array.isArray(body.images) ? body.images.slice(0, MAX_IMAGES) : [];
  if (!images.length) return res.status(400).json({ error: 'no_file' });
  for (const im of images) {
    if (typeof im !== 'string' || im.length > MAX_B64 || !/^[A-Za-z0-9+/=]+$/.test(im)) return res.status(400).json({ error: 'bad_file' });
  }
  const height = num(body.height || 10, 7, 30);
  const floors = Math.round(num(body.floors || 1, 1, 10));

  const content = images.map(data => ({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } }));
  content.push({ type: 'text', text: PROMPT });

  let out;
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: MODEL, max_tokens: 1500, messages: [{ role: 'user', content }] })
    });
    if (!r.ok) { console.error('anthropic', r.status, await r.text()); return res.status(502).json({ error: 'ai_failed' }); }
    const j = await r.json();
    const text = (j.content || []).filter(c => c.type === 'text').map(c => c.text).join('');
    const m = text.match(/\{[\s\S]*\}/);
    out = JSON.parse(m ? m[0] : text);
  } catch (e) {
    console.error(e); return res.status(502).json({ error: 'ai_failed' });
  }

  if (!out || out.is_floor_plan === false || !Array.isArray(out.buildings) || !out.buildings.length) {
    return res.status(200).json({ ok: false, reason: 'not_plan', notes: String(out && out.notes || '').slice(0, 300) });
  }

  const buildings = out.buildings.slice(0, 8).map(b => {
    const outer = num(b.outer_running_ft, 0, 5000), inner = num(b.inner_running_ft, 0, 5000);
    const doors = Math.round(num(b.doors, 0, 200)), windows = Math.round(num(b.windows, 0, 300));
    const openings = (doors * DOOR_SQFT + windows * WINDOW_SQFT) * floors;
    const outerArea = outer * height * floors, innerArea = inner * height * floors, gross = outerArea + innerArea;
    // split openings across outer and inner by area, never below 70% of the wall left
    const share = gross ? outerArea / gross : 0;
    const outerNet = Math.max(outerArea * 0.7, outerArea - openings * share);
    const innerNet = Math.max(innerArea * 0.7, innerArea - openings * (1 - share));
    return {
      name: String(b.name || 'Building').slice(0, 60),
      outer_ft: Math.round(outer), inner_ft: Math.round(inner), doors, windows,
      wall8_sqft: Math.round(outerNet), wall6_sqft: Math.round(innerNet),
      blocks8: Math.round(outerNet * BLOCKS_PER_SQFT * BREAKAGE),
      blocks6: Math.round(innerNet * BLOCKS_PER_SQFT * BREAKAGE)
    };
  });
  const sum = k => buildings.reduce((a, b) => a + b[k], 0);
  return res.status(200).json({
    ok: true, height, floors, buildings,
    total: { wall8_sqft: sum('wall8_sqft'), wall6_sqft: sum('wall6_sqft'), blocks8: sum('blocks8'), blocks6: sum('blocks6') },
    confidence: ['high', 'medium', 'low'].includes(out.confidence) ? out.confidence : 'medium',
    notes: String(out.notes || '').slice(0, 400)
  });
};
