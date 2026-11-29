#!/usr/bin/env node
/**
 * Checks a built site before it goes live. Run after `node build.js`.
 *
 *   node tools/check-site.js                    serve dist/ locally and check it
 *   node tools/check-site.js --url <https://…>  check a deployed copy instead
 *                                               (e.g. a Cloudflare preview)
 *   --qr <file>                                 also check the URLs decoded from
 *                                               the printed QR codes: one
 *                                               "<code> <url>" pair per line
 *
 * Fails (exit 1) when:
 *   - a QR path /p/<code> (exactly as printed, no trailing slash) does not open
 *     that product's page, or a decoded QR code is not <baseUrl>/p/<code>
 *   - any page does not return 200, or the unknown-URL page is missing
 *   - a page links to a file or page that does not exist
 *   - a product page has no pack photo, no product name, or an empty leaflet
 *   - a page throws a JavaScript error while loading
 *   - a template placeholder ({{…}}) leaked into the output
 */

const fs = require("fs");
const http = require("http");
const path = require("path");
const { JSDOM, VirtualConsole } = require("jsdom");

const ROOT = path.resolve(__dirname, "..");
const DIST = path.join(ROOT, "dist");
const site = JSON.parse(fs.readFileSync(path.join(ROOT, "site.config.json"), "utf8"));
const BASE_URL = site.baseUrl.replace(/\/$/, "");

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
};

const products = fs
  .readdirSync(path.join(ROOT, "products"))
  .filter((f) => f.endsWith(".json"))
  .map((f) => {
    const code = path.basename(f, ".json");
    const p = JSON.parse(fs.readFileSync(path.join(ROOT, "products", f), "utf8")).data.product;
    return { code, nameEn: p.name.en, nameAr: p.name.ar };
  });

const COMPANY_PAGES = ["/", "/ar/", "/products/", "/ar/products/", "/about/", "/ar/about/", "/contact/", "/ar/contact/"];

const failures = [];
const fail = (where, msg) => failures.push(`${where}: ${msg}`);
let passed = 0;
const ok = () => passed++;

/* ---------- a static server that behaves like Cloudflare Pages ---------- */

const TYPES = {
  ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript",
  ".json": "application/json", ".webp": "image/webp", ".png": "image/png",
  ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".ico": "image/x-icon",
};

function serve(dir) {
  const server = http.createServer((req, res) => {
    const urlPath = decodeURIComponent(new URL(req.url, "http://x").pathname);
    const file = path.join(dir, urlPath);
    if (!file.startsWith(dir)) { res.writeHead(400).end(); return; }
    let stat = null;
    try { stat = fs.statSync(file); } catch (e) {}
    if (stat && stat.isDirectory()) {
      if (!urlPath.endsWith("/")) {
        // Cloudflare Pages: /p/trud -> /p/trud/ (QR codes are printed without the slash)
        res.writeHead(308, { Location: urlPath + "/" }).end();
        return;
      }
      return send(res, path.join(file, "index.html"), 200);
    }
    if (stat && stat.isFile()) return send(res, file, 200);
    return send(res, path.join(dir, "404.html"), 404);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

function send(res, file, status) {
  if (!fs.existsSync(file)) { res.writeHead(404).end("not found"); return; }
  res.writeHead(status, { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream" });
  fs.createReadStream(file).pipe(res);
}

/* ---------- checks ---------- */

async function get(url) {
  const res = await fetch(url, { redirect: "follow" });
  return { status: res.status, finalUrl: res.url, text: await res.text() };
}

/** Loads the page as a browser would (scripts, styles, images) and reports JS errors. */
async function loadInBrowser(url) {
  const errors = [];
  const vc = new VirtualConsole();
  vc.on("jsdomError", (e) => {
    // jsdom has no layout engine and cannot parse some modern CSS; neither is a real-browser fault.
    if (/Could not parse CSS stylesheet|Not implemented/.test(e.message)) return;
    errors.push(e.message);
  });
  const dom = await JSDOM.fromURL(url, {
    runScripts: "dangerously",
    resources: "usable",
    pretendToBeVisual: true,
    virtualConsole: vc,
    beforeParse(win) {
      win.scrollTo = () => {};
      win.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
    },
  });
  await new Promise((r) => dom.window.addEventListener("load", r));
  await new Promise((r) => setTimeout(r, 200));
  return { dom, errors };
}

function localRefs(html, pageUrl, origin) {
  const refs = new Set();
  const re = /\s(?:href|src)="([^"#]+)"|url\(([^)]+)\)/g;
  let m;
  while ((m = re.exec(html))) {
    const raw = (m[1] || m[2]).replace(/^['"]|['"]$/g, "").replace(/&amp;/g, "&");
    if (/^(mailto:|tel:|data:|javascript:)/.test(raw)) continue;
    const u = new URL(raw, pageUrl);
    if (u.origin !== origin) continue;
    refs.add(u.pathname);
  }
  return refs;
}

async function checkPage(origin, p, opts) {
  const url = origin + p;
  let r;
  try { r = await get(url); } catch (e) { return fail(p, `request failed: ${e.message}`); }
  if (r.status !== 200) return fail(p, `HTTP ${r.status}`);
  if (/\{\{\w+\}\}/.test(r.text)) fail(p, "unfilled template placeholder in HTML");
  if (opts.product) {
    const pr = opts.product;
    if (!r.text.includes(pr.nameEn)) fail(p, `product name "${pr.nameEn}" not on the page`);
    if (!/class="pimg"[^>]*src="[^"]*\/assets\/img\//.test(r.text) && !/src="[^"]*\/assets\/img\/[^"]*"[^>]*class="pimg"/.test(r.text)) {
      fail(p, "no pack photo on the page");
    }
    if (/class="ph-pack/.test(r.text)) fail(p, "placeholder pack shown instead of a photo");
  }
  const { dom, errors } = await loadInBrowser(r.finalUrl);
  errors.forEach((e) => fail(p, `JavaScript error: ${e}`));
  if (opts.product && opts.leaflet) {
    const main = dom.window.document.querySelector("#main");
    const doors = dom.window.document.querySelectorAll("#doors button, #doors a");
    if (!doors.length && !(main && main.textContent.trim())) fail(p, "leaflet rendered empty");
  }
  dom.window.close();
  return r;
}

async function main() {
  let server = null;
  let origin = opt("--url");
  if (origin) {
    origin = origin.replace(/\/$/, "");
  } else {
    if (!fs.existsSync(path.join(DIST, "index.html"))) {
      console.error("dist/ is empty. Run `node build.js` first.");
      process.exit(2);
    }
    server = await serve(DIST);
    origin = `http://127.0.0.1:${server.address().port}`;
  }
  console.log(`Checking ${origin}\n`);

  const seenRefs = new Map(); // path -> page that referenced it

  // 1. QR paths, exactly as printed: <baseUrl>/p/<code> (no trailing slash)
  for (const pr of products) {
    const qrPath = `/p/${pr.code}`;
    const leaflet = !/"type":\s*"profile"/.test(fs.readFileSync(path.join(ROOT, "products", pr.code + ".json"), "utf8"));
    const before = failures.length;
    const r = await checkPage(origin, qrPath, { product: pr, leaflet });
    if (r && new URL(r.finalUrl).pathname.replace(/\/$/, "") !== qrPath) {
      fail(qrPath, `QR path ended up at ${r.finalUrl} instead of its own page`);
    }
    if (r) localRefs(r.text, r.finalUrl, origin).forEach((x) => seenRefs.has(x) || seenRefs.set(x, qrPath));
    if (failures.length === before) { ok(); console.log(`  ok  QR ${BASE_URL}${qrPath}`); }
    else console.log(`  FAIL QR ${BASE_URL}${qrPath}`);
  }

  // 2. Decoded QR images (CI generates and decodes them; see .github/workflows/checks.yml)
  const qrFile = opt("--qr");
  if (qrFile) {
    const lines = fs.readFileSync(qrFile, "utf8").split(/\r?\n/).filter(Boolean);
    const decoded = new Map(lines.map((l) => l.trim().split(/\s+/)));
    for (const pr of products) {
      const want = `${BASE_URL}/p/${pr.code}`;
      const got = decoded.get(pr.code);
      if (!got) fail(`qr/${pr.code}.png`, "could not be decoded");
      else if (got !== want) fail(`qr/${pr.code}.png`, `decodes to ${got}, expected ${want}`);
      else { ok(); console.log(`  ok  qr/${pr.code}.png decodes to ${got}`); }
    }
  }

  // 3. Company pages
  for (const p of COMPANY_PAGES) {
    const before = failures.length;
    const r = await checkPage(origin, p, {});
    if (r) localRefs(r.text, r.finalUrl, origin).forEach((x) => seenRefs.has(x) || seenRefs.set(x, p));
    if (failures.length === before) { ok(); console.log(`  ok  ${p}`); } else console.log(`  FAIL ${p}`);
  }

  // 4. Unknown URLs get the 404 page, not a crash
  const nf = await get(origin + "/p/does-not-exist/");
  if (nf.status !== 404 || !/<html/i.test(nf.text)) fail("/p/does-not-exist/", `expected the 404 page, got HTTP ${nf.status}`);
  else { ok(); console.log("  ok  unknown URL shows the 404 page"); }

  // 5. Every file and page those pages point at exists
  let broken = 0;
  for (const [ref, from] of seenRefs) {
    const res = await fetch(origin + ref, { redirect: "follow" });
    if (res.status !== 200) { fail(from, `broken link ${ref} (HTTP ${res.status})`); broken++; }
    else ok();
  }
  console.log(`  ${broken ? "FAIL" : "ok "} ${seenRefs.size} linked files and pages${broken ? `, ${broken} broken` : ""}`);

  if (server) server.close();

  console.log("");
  if (failures.length) {
    console.log(`${failures.length} problem(s):`);
    failures.forEach((f) => console.log("  - " + f));
    process.exit(1);
  }
  console.log(`All ${passed} checks passed.`);
  // Pages loaded from a live site can leave keep-alive connections and timers
  // open, which would keep Node running after the checks are done.
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
