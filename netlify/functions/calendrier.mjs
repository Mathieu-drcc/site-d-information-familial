// Serveur du calendrier familial : une fonction Netlify, avec les données dans Netlify Blobs.
// Le lien secret de la famille (/xxxxxxxxxxxxxx/) est la seule clé : qui a le lien lit et écrit.
import { createHash } from "node:crypto";
import { getStore } from "@netlify/blobs";
import { HTML, ICONS } from "../../dist/contenu.mjs";

export const config = { path: "/*" };

const KINDS = ["events", "members", "news"];
const ID = /^[a-z0-9]{6,32}$/;
const MAX_BYTES = 6000, MAX_ITEMS = 4000, KEEP_NEWS = 80;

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

const box = () => getStore({ name: "calendrier", consistency: "strong" });

let known;
const familyKey = async () => (known ??= (await box().get("cle")) ?? undefined);

function newKey() {
  const a = "abcdefghjkmnpqrstuvwxyz23456789", out = [];
  while (out.length < 14) for (const b of crypto.getRandomValues(new Uint8Array(20))) if (b < 248 && out.length < 14) out.push(a[b % 31]);
  return out.join("");
}

// Un fichier par élément ("events/abc", "members/abc", "news/abc"), jamais un gros fichier commun :
// deux personnes qui ajoutent quelque chose au même instant ne peuvent donc pas s'effacer.
// Contenu : { r, d }, où r change à chaque enregistrement et d est l'élément lui-même.
const path = (o) => `${o.kind}/${o.id}`;
const cache = new Map();
async function state(since) {
  const blobs = (await box().list()).blobs.filter((b) => KINDS.includes(b.key.split("/")[0])).sort((a, b) => (a.key < b.key ? -1 : 1));
  const rev = createHash("sha256").update(blobs.map((b) => b.key + " " + b.etag).join("\n")).digest("hex").slice(0, 24);
  if (rev === since) return { rev, same: true };
  // Seuls les fichiers nouveaux ou modifiés sont relus.
  const todo = blobs.filter((b) => cache.get(b.key)?.etag !== b.etag);
  await Promise.all(Array.from({ length: 30 }, async () => {
    for (let b; (b = todo.pop()); ) cache.set(b.key, { etag: b.etag, v: await box().get(b.key, { type: "json" }) });
  }));
  const seen = new Set(blobs.map((b) => b.key)), out = { rev, events: [], members: [], news: [] };
  for (const k of cache.keys()) if (!seen.has(k)) cache.delete(k);
  for (const { key } of blobs) {
    const [kind, id] = key.split("/"), v = cache.get(key).v;
    if (v) out[kind].push({ ...v.d, id, rev: v.r });
    else cache.delete(key);
  }
  return out;
}

async function write(ops) {
  if (!Array.isArray(ops) || !ops.length || ops.length > 5) return json({ error: "demande" }, 400);
  for (const o of ops) {
    if (!o || !KINDS.includes(o.kind) || !ID.test(o.id || "")) return json({ error: "demande" }, 400);
    if (o.data !== null && (typeof o.data !== "object" || Array.isArray(o.data))) return json({ error: "demande" }, 400);
    if (o.data && new TextEncoder().encode(JSON.stringify(o.data)).length > MAX_BYTES) return json({ error: "trop-long" }, 413);
  }
  // "base" est la version que la personne avait sous les yeux (0 : rien). Si elle a changé, on refuse au lieu d'écraser.
  const [{ blobs }, ...before] = await Promise.all([box().list(), ...ops.map((o) => (o.base === undefined ? null : box().getWithMetadata(path(o), { type: "json" })))]);
  for (const [i, o] of ops.entries()) if (o.base !== undefined && (before[i]?.data?.r ?? 0) !== o.base) return json({ error: "conflit", gone: !before[i]?.data }, 409);
  if (blobs.length > MAX_ITEMS && ops.some((o) => o.data && o.base === undefined)) return json({ error: "plein" }, 507);
  // Les ajouts d'abord, puis les modifications, puis la ligne des nouveautés. En cas d'échec, les ajouts sont retirés.
  const rank = (o) => (o.kind === "news" ? 2 : o.base === undefined ? 0 : 1), revs = [], added = [];
  const undo = () => Promise.allSettled(added.map((k) => box().delete(k)));
  try {
    for (const i of ops.keys().toArray().sort((a, b) => rank(ops[a]) - rank(ops[b]))) {
      const o = ops[i];
      if (!o.data) { await box().delete(path(o)); revs[i] = 0; continue; }
      const r = (revs[i] = newKey());
      const w = await box().setJSON(path(o), { r, d: o.data }, before[i] ? { onlyIfMatch: before[i].etag } : { onlyIfNew: true });
      if (!w.modified) { await undo(); return json({ error: "conflit", gone: false }, 409); }
      if (!before[i]) added.push(path(o));
    }
  } catch (e) { await undo(); throw e; }
  const old = blobs.map((b) => b.key).filter((k) => k.startsWith("news/")).sort().slice(0, -KEEP_NEWS);
  await Promise.allSettled(old.slice(0, 20).map((k) => box().delete(k)));
  return json({ revs });
}

const SW = `const C="calendrier-1";
self.addEventListener("install",()=>self.skipWaiting());
self.addEventListener("activate",e=>e.waitUntil(self.clients.claim()));
self.addEventListener("fetch",e=>{const u=new URL(e.request.url);
if(e.request.method!=="GET"||u.pathname.endsWith("/api"))return;
if(u.origin!==location.origin&&!/fonts\\.(googleapis|gstatic)\\.com$/.test(u.hostname))return;
e.respondWith(fetch(e.request).then(r=>{if(r.ok||r.type==="opaque"){const k=r.clone();e.waitUntil(caches.open(C).then(c=>c.put(e.request,k)))}return r}).catch(async()=>(await caches.match(e.request))||Response.error()))});`;

export default async (req) => {
  const url = new URL(req.url);
  try {
    if (url.pathname === "/robots.txt") return new Response("User-agent: *\nDisallow: /\n");
    const key = await familyKey();
    if (!key) {
      if (url.pathname === "/creer" && req.method === "POST") {
        await box().set("cle", newKey(), { onlyIfNew: true });
        return new Response(null, { status: 303, headers: { ...HEAD, Location: `/${await familyKey()}/` } });
      }
      return page(small("Créer le calendrier", '<h1>Créer le calendrier de la famille</h1><p>Un lien secret va être fabriqué. Garde-le et envoie-le à ta famille : toute personne qui l’a peut voir et modifier le calendrier.</p><form method="post" action="/creer"><button>Créer le calendrier</button></form>'));
    }
    const [, k, file, ...rest] = url.pathname.split("/");
    if (k !== key || rest.length) return page(small("Lien incomplet", "<h1>Il faut le lien complet</h1><p>Demande à quelqu’un de la famille de te renvoyer le lien du calendrier.</p>"), 404);
    if (file === undefined) return new Response(null, { status: 301, headers: { ...HEAD, Location: `/${key}/` } });
    if (file === "api") {
      if (req.method === "GET") { const s = url.searchParams.get("since"); return json(await state(s === "0" ? null : s)); }
      if (req.method !== "POST" || !(req.headers.get("Content-Type") || "").startsWith("application/json")) return json({ error: "demande" }, 405);
      let body; try { body = await req.json(); } catch { return json({ error: "demande" }, 400); }
      return await write(body?.ops);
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
};
