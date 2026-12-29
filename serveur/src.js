// Serveur du calendrier familial : un seul Worker Cloudflare et une base D1 (liaison "DB").
// Le lien secret de la famille (/xxxxxxxxxxxx/) est la seule clé : qui a le lien lit et écrit.
import HTML from "app";
import ICONS from "icons";

const KINDS = new Set(["events", "members", "news"]);
const ID = /^[a-z0-9]{6,32}$/;
const MAX_BYTES = 6000, MAX_ITEMS = 8000, KEEP_NEWS = 80;

const HEAD = {
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex, nofollow",
  "X-Content-Type-Options": "nosniff",
};
const CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
const page = (body, status = 200) => new Response(body, { status, headers: { ...HEAD, "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": CSP, "Cache-Control": "no-cache" } });
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...HEAD, "Content-Type": "application/json", "Cache-Control": "no-store" } });

const small = (title, inner) => `<!DOCTYPE html><html lang="fr"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#c8102e;color:#fff;font:17px/1.5 system-ui,sans-serif}main{max-width:26rem;padding:24px}h1{font-size:34px;line-height:1.1;margin:0 0 12px}button{font:inherit;font-weight:700;border:0;border-radius:14px;padding:14px 20px;background:#fff;color:#a30d25;cursor:pointer}</style><main>${inner}</main></html>`;

let ready;
async function init(db) {
  await db.batch([
    db.prepare("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)"),
    db.prepare("CREATE TABLE IF NOT EXISTS items (kind TEXT NOT NULL, id TEXT NOT NULL, data TEXT, rev INTEGER NOT NULL, PRIMARY KEY (kind, id))"),
    db.prepare("INSERT OR IGNORE INTO meta (k, v) VALUES ('rev', '1')"),
  ]);
}
const meta = async (db, k) => (await db.prepare("SELECT v FROM meta WHERE k = ?").bind(k).first())?.v ?? null;

function newKey() {
  const a = "abcdefghjkmnpqrstuvwxyz23456789", out = [];
  while (out.length < 14) for (const b of crypto.getRandomValues(new Uint8Array(20))) if (b < 248 && out.length < 14) out.push(a[b % 31]);
  return out.join("");
}

async function state(db, since) {
  // Rien de neuf : on s'arrête là, sans relire tout le calendrier (les lectures gratuites sont limitées par jour).
  if (since && Number(await meta(db, "rev")) === since) return { rev: since, same: true };
  const [r, rows] = await db.batch([
    db.prepare("SELECT v FROM meta WHERE k = 'rev'"),
    db.prepare("SELECT kind, id, data, rev FROM items WHERE data IS NOT NULL"),
  ]);
  const rev = Number(r.results[0].v);
  const out = { rev, events: [], members: [], news: [] };
  for (const x of rows.results) out[x.kind].push({ ...JSON.parse(x.data), id: x.id, rev: x.rev });
  return out;
}

// Une demande = une ou plusieurs écritures, appliquées toutes ou aucune.
async function write(db, ops) {
  if (!Array.isArray(ops) || !ops.length || ops.length > 5) return json({ error: "demande" }, 400);
  for (const o of ops) {
    if (!o || !KINDS.has(o.kind) || !ID.test(o.id || "")) return json({ error: "demande" }, 400);
    if (o.data !== null && (typeof o.data !== "object" || Array.isArray(o.data))) return json({ error: "demande" }, 400);
    if (o.data && new TextEncoder().encode(JSON.stringify(o.data)).length > MAX_BYTES) return json({ error: "trop-long" }, 413);
  }
  // "base" est la version que la personne avait sous les yeux : si elle a changé, on refuse au lieu d'écraser.
  for (const o of ops) {
    if (o.base === undefined) continue;
    const cur = await db.prepare("SELECT rev, data FROM items WHERE kind = ? AND id = ?").bind(o.kind, o.id).first();
    if ((cur?.rev ?? 0) !== o.base) return json({ error: "conflit", gone: !cur?.data }, 409);
  }
  const { n } = await db.prepare("SELECT COUNT(*) AS n FROM items WHERE data IS NOT NULL").first();
  if (n > MAX_ITEMS) return json({ error: "plein" }, 507);
  const put = "INSERT INTO items (kind, id, data, rev) VALUES (?1, ?2, ?3, (SELECT CAST(v AS INTEGER) FROM meta WHERE k = 'rev')) ON CONFLICT (kind, id) DO UPDATE SET data = excluded.data, rev = excluded.rev";
  const res = await db.batch([
    db.prepare("UPDATE meta SET v = CAST(v AS INTEGER) + 1 WHERE k = 'rev'"),
    ...ops.map((o) => db.prepare(put).bind(o.kind, o.id, o.data ? JSON.stringify(o.data) : null)),
    db.prepare("DELETE FROM items WHERE kind = 'news' AND id NOT IN (SELECT id FROM items WHERE kind = 'news' AND data IS NOT NULL ORDER BY json_extract(data, '$.at') DESC LIMIT ?)").bind(KEEP_NEWS),
    db.prepare("SELECT v FROM meta WHERE k = 'rev'"),
  ]);
  return json({ rev: Number(res.at(-1).results[0].v) });
}

const SW = `const C="calendrier-1";
self.addEventListener("install",()=>self.skipWaiting());
self.addEventListener("activate",e=>e.waitUntil(self.clients.claim()));
self.addEventListener("fetch",e=>{const u=new URL(e.request.url);
if(e.request.method!=="GET"||u.pathname.endsWith("/api"))return;
if(u.origin!==location.origin&&!/fonts\\.(googleapis|gstatic)\\.com$/.test(u.hostname))return;
e.respondWith(fetch(e.request).then(r=>{if(r.ok||r.type==="opaque"){const k=r.clone();e.waitUntil(caches.open(C).then(c=>c.put(e.request,k)))}return r}).catch(async()=>(await caches.match(e.request))||Response.error()))});`;

export default {
  async fetch(req, env) {
    const db = env.DB, url = new URL(req.url);
    if (!db) return page(small("À terminer", "<h1>Il manque la base de données</h1><p>Ajoute une liaison D1 nommée DB à ce Worker, puis recharge la page.</p>"), 500);
    try {
      await (ready ??= init(db).catch((e) => { ready = undefined; throw e; }));
      const key = await meta(db, "key");
      if (url.pathname === "/robots.txt") return new Response("User-agent: *\nDisallow: /\n");
      if (!key) {
        if (url.pathname === "/creer" && req.method === "POST") {
          await db.prepare("INSERT OR IGNORE INTO meta (k, v) VALUES ('key', ?)").bind(newKey()).run();
          return new Response(null, { status: 303, headers: { ...HEAD, Location: `/${await meta(db, "key")}/` } });
        }
        return page(small("Créer le calendrier", '<h1>Créer le calendrier de la famille</h1><p>Un lien secret va être fabriqué. Garde-le et envoie-le à ta famille : toute personne qui l’a peut voir et modifier le calendrier.</p><form method="post" action="/creer"><button>Créer le calendrier</button></form>'));
      }
      const [, k, file, ...rest] = url.pathname.split("/");
      if (k !== key || rest.length) return page(small("Lien incomplet", "<h1>Il faut le lien complet</h1><p>Demande à quelqu’un de la famille de te renvoyer le lien du calendrier.</p>"), 404);
      if (file === undefined) return new Response(null, { status: 301, headers: { ...HEAD, Location: `/${key}/` } });
      if (file === "api") {
        if (req.method === "GET") return json(await state(db, Number(url.searchParams.get("since")) || 0));
        if (req.method !== "POST" || !(req.headers.get("Content-Type") || "").startsWith("application/json")) return json({ error: "demande" }, 405);
        let body; try { body = await req.json(); } catch { return json({ error: "demande" }, 400); }
        return await write(db, body?.ops);
      }
      if (file === "") return page(HTML);
      if (file === "sw.js") return new Response(SW, { headers: { ...HEAD, "Content-Type": "text/javascript", "Cache-Control": "no-cache" } });
      if (file === "app.webmanifest") return new Response(JSON.stringify({
        name: "Calendrier familial", short_name: "Famille", lang: "fr", id: `/${key}/`, start_url: `/${key}/`, scope: `/${key}/`, display: "standalone",
        background_color: "#c8102e", theme_color: "#c8102e",
        icons: [192, 512].map((s) => ({ src: `icon-${s}.png`, sizes: `${s}x${s}`, type: "image/png", purpose: "any maskable" })),
      }), { headers: { ...HEAD, "Content-Type": "application/manifest+json" } });
      if (Object.hasOwn(ICONS, file)) return new Response(Uint8Array.from(atob(ICONS[file]), (c) => c.charCodeAt(0)), { headers: { ...HEAD, "Content-Type": "image/png", "Cache-Control": "max-age=604800" } });
      return new Response("Introuvable", { status: 404, headers: HEAD });
    } catch (e) {
      console.error(e);
      return url.pathname.endsWith("/api") ? json({ error: "serveur" }, 500) : page(small("Petit souci", "<h1>Le calendrier ne répond pas</h1><p>Réessaie dans une minute.</p>"), 500);
    }
  },
};
