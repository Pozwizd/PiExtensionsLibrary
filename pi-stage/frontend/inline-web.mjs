import { readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";

const web = new URL("../web/", import.meta.url);

function read(name) {
  return readFileSync(new URL(name, web));
}

let html = read("index.html").toString("utf8");
const cssName = html.match(/href="(styles-[^"]+\.css)"/)?.[1];
if (!cssName) throw new Error("styles bundle not found");

let css = read(cssName).toString("utf8");
css = css.replace(/url\((?:["']?)([^"')]+)(?:["']?)\)/g, (match, raw) => {
  if (raw.startsWith("data:")) return match;
  const file = read(raw.replace(/^\.\//, ""));
  const mime = raw.endsWith(".woff2") ? "font/woff2" : "font/woff";
  return `url("data:${mime};base64,${file.toString("base64")}")`;
});

html = html.replace(/<link rel="stylesheet" href="styles-[^"]+\.css"[^>]*>/, `<style>${css}</style>`);
html = html.replace(/<noscript><link rel="stylesheet" href="styles-[^"]+\.css"><\/noscript>/, "");
html = html.replace(/^[ \t]*<link rel="icon"[^>]*>\r?\n/m, "");

for (const src of [...html.matchAll(/src="([^"]+\.js)"/g)].map((match) => match[1])) {
  const js = read(src).toString("utf8").replace(/<\/script/gi, "<\\/script");
  html = html.replace(`<script src="${src}" type="module"></script>`, `<script type="module">${js}</script>`);
}

writeFileSync(new URL("index.html", web), html);
// Hack's embedded fonts carry MIT and Bitstream notices not collected by Angular.
const fontLicense = readFileSync(new URL('./node_modules/hack-font/LICENSE.md', import.meta.url), 'utf8');
writeFileSync(new URL('hack-font-license.txt', web), fontLicense);
// The production page is self-contained. Keep notices, not duplicate JS/CSS/font assets.
const noticesUrl = new URL('3rdpartylicenses.txt', web);
writeFileSync(noticesUrl, readFileSync(noticesUrl, 'utf8').replace(/[ \t]+$/gm, ''));
const keep = new Set(['index.html', '3rdpartylicenses.txt', 'hack-font-license.txt']);
for (const entry of readdirSync(web)) {
  if (!keep.has(entry)) rmSync(new URL(entry, web), { recursive: true, force: true });
}
console.log("inlined", html.length);
