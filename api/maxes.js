// GET  /api/maxes  -> { maxes: [...] }   every Max on the map
// POST /api/maxes  -> { max }            add yourself, or update your own entry
// DELETE /api/maxes -> { ok }             remove your own entry
//
// Storage (Vercel Blob):
//   index.json        every Max in one file. This is what GET reads.
//   maxes/<id>.json   one file per Max, written alongside the index as a
//                     per-person backup, and used to rebuild the index.
// <id> is a SHA-256 of a random token that lives only in the submitter's
// browser, so the same browser can update its own pin and nobody else's.
//
// Keep storage calls cheap: Vercel's Hobby plan suspends the store after
// 10,000 simple / 2,000 advanced Blob operations a month. A page view costs at
// most one read of index.json, and the CDN caches GET responses, so most views
// cost nothing. Never go back to list() + one read per Max on page views.
//
// Without BLOB_READ_WRITE_TOKEN (local dev, PR previews) the API runs in demo
// mode: made-up Maxes, kept in memory, never the real sign-ups. See _demo.js.

import { put, list, get, del } from '@vercel/blob';
import { createHash } from 'node:crypto';
import { demo } from './_demo.js';

const ACCESS = process.env.BLOB_ACCESS === 'public' ? 'public' : 'private';
const PREFIX = 'maxes/';
const INDEX = 'index.json';
const DEMO = !process.env.BLOB_READ_WRITE_TOKEN;

// CDN caching for GET. The browser always revalidates; Vercel's CDN serves a
// cached copy for 5 minutes and a stale one while it refreshes in the background.
// After a write, the page patches the writer's own pin in locally (see index.html).
const CDN_CACHE = 'max-age=300, stale-while-revalidate=86400';

const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const sortMaxes = (arr) => arr.sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || ''));

async function readJson(pathname) {
  const res = await get(pathname, { access: ACCESS, useCache: false });
  if (!res) return null;
  return JSON.parse(await new Response(res.stream).text());
}

async function writeJson(pathname, data) {
  await put(pathname, JSON.stringify(data), {
    access: ACCESS,
    contentType: 'application/json',
    addRandomSuffix: false,
    allowOverwrite: true,
  });
}

// Expensive (one list + one read per Max). Only runs when index.json is missing,
// i.e. once after this change ships, never on normal page views.
async function rebuildIndex() {
  const out = [];
  let cursor;
  do {
    const page = await list({ prefix: PREFIX, cursor, limit: 1000 });
    cursor = page.hasMore ? page.cursor : undefined;
    for (const b of page.blobs) out.push(await readJson(b.pathname));
  } while (cursor);
  const maxes = sortMaxes(out.filter(Boolean));
  await writeJson(INDEX, maxes);
  return maxes;
}

async function readAll() {
  if (DEMO) return demo.readAll();
  const idx = await readJson(INDEX);
  return Array.isArray(idx) ? idx : rebuildIndex();
}

async function saveMax(max, all) {
  if (DEMO) return demo.save(max);
  await writeJson(`${PREFIX}${max.id}.json`, max);
  await writeJson(INDEX, sortMaxes([...all.filter((m) => m.id !== max.id), max]));
}

async function removeMax(id, all) {
  if (DEMO) return demo.remove(id);
  await del(`${PREFIX}${id}.json`);
  await writeJson(INDEX, all.filter((m) => m.id !== id));
}

async function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  const chunks = [];
  for await (const c of req) chunks.push(c);
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { return {}; }
}

export default async function handler(req, res) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (req.method === 'GET') {
      const maxes = await readAll();
      if (!DEMO) res.setHeader('Vercel-CDN-Cache-Control', CDN_CACHE);
      res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
      return res.status(200).end(JSON.stringify(DEMO ? { maxes, demo: true } : { maxes }));
    }

    if (req.method === 'POST') {
      const b = await readBody(req);

      // Honeypot: bots fill every field, people never see this one.
      if (b.website) return res.status(200).end(JSON.stringify({ ok: true }));

      const token = clean(b.token, 80);
      if (token.length < 20) return bad(res, 'Missing browser token. Reload the page and try again.');
      const id = createHash('sha256').update(token).digest('hex').slice(0, 20);

      const name = clean(b.name, 60);
      const city = clean(b.city, 80);
      const country = clean(b.country, 60);
      const lat = Number(b.lat), lng = Number(b.lng);
      const skills = (Array.isArray(b.skills) ? b.skills : String(b.skills || '').split(','))
        .map((s) => clean(s, 32)).filter(Boolean).slice(0, 6);
      const bald = b.bald === 'yes' ? 'yes' : b.bald === 'no' ? 'no' : '';

      if (!name) return bad(res, 'Add your name.');
      if (!city || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180)
        return bad(res, 'Pick your city from the suggestions so we can place your pin.');
      if (b.consent !== true) return bad(res, 'Tick the box to appear on the public map.');

      // Keep the original join date (and pin offset) when someone edits their entry.
      const all = await readAll();
      const prev = all.find((m) => m.id === id) || null;

      // Small random offset (~2 km) so Maxes in the same city don't stack, and nobody's exact spot is shown.
      const sameCity = prev && prev.city === city;
      const jlat = sameCity ? prev.lat : lat + (Math.random() - 0.5) * 0.04;
      const jlng = sameCity ? prev.lng : lng + (Math.random() - 0.5) * 0.06;

      const max = {
        id, name, city, country, skills, bald,
        lat: Math.round(jlat * 1e4) / 1e4,
        lng: Math.round(jlng * 1e4) / 1e4,
        createdAt: prev?.createdAt || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      await saveMax(max, all);
      return res.status(200).end(JSON.stringify({ max }));
    }

    if (req.method === 'DELETE') {
      const b = await readBody(req);
      const token = clean(b.token, 80);
      if (token.length < 20) return bad(res, 'This device has no pin to remove.');
      const id = createHash('sha256').update(token).digest('hex').slice(0, 20);
      await removeMax(id, await readAll());
      return res.status(200).end(JSON.stringify({ ok: true, id }));
    }

    res.setHeader('Allow', 'GET, POST, DELETE');
    return res.status(405).end(JSON.stringify({ error: 'Method not allowed' }));
  } catch (err) {
    console.error(err);
    const m = String(err && err.message);
    const msg = /suspend|blocked|limit/i.test(m)
      ? 'The map is taking a short break (storage limit reached). Max is on it.'
      : /token/i.test(m)
        ? 'Storage is not connected yet.'
        : 'Something went wrong on the server. Try again in a moment.';
    return res.status(500).end(JSON.stringify({ error: msg }));
  }
}

function bad(res, error) {
  return res.status(400).end(JSON.stringify({ error }));
}
