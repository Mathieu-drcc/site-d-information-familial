// Assemble l'appli et le serveur en un seul fichier : dist/worker.js
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
const at = (p) => new URL(p, import.meta.url);
let html = readFileSync(at("app/index.html"), "utf8");
const swap = (a, b) => { if (html.split(a).length !== 2) throw new Error("introuvable : " + a); html = html.replace(a, () => b); };
swap('<html lang="fr">', '<html lang="fr" data-mode="serveur">');
swap('content="width=device-width,initial-scale=1"', 'content="width=device-width,initial-scale=1,viewport-fit=cover"');
html = html.replace(/<meta name="claude:search"[^>]*>/, () => `<link rel="manifest" href="app.webmanifest">
<link rel="apple-touch-icon" href="icon-180.png"><link rel="icon" href="icon-192.png">
<meta name="theme-color" content="#c8102e"><meta name="mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-title" content="Famille">`);
const icons = Object.fromEntries([180, 192, 512].map((s) => [`icon-${s}.png`, readFileSync(at(`app/icon-${s}.png`)).toString("base64")]));
const src = readFileSync(at("serveur/src.js"), "utf8")
  .replace('import HTML from "app";', () => "const HTML = " + JSON.stringify(html) + ";")
  .replace('import ICONS from "icons";', () => "const ICONS = " + JSON.stringify(icons) + ";");
mkdirSync(at("dist/"), { recursive: true });
writeFileSync(at("dist/worker.js"), src);
console.log("dist/worker.js", (src.length / 1024).toFixed(0) + " Ko");
