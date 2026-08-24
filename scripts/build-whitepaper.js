#!/usr/bin/env node
/**
 * Build the Vektes whitepaper PDF from Markdown.
 *
 * Usage:
 *   npm run whitepaper                      # builds ../Vektes_Protocol_Whitepaper.{md->pdf}
 *   node scripts/build-whitepaper.js [in.md] [out.pdf]
 *
 * Requires: `marked` (devDependency) and a Chromium browser (Chrome or Edge).
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const { marked } = require("marked");

// Repo root is one level above /scripts; the whitepaper lives beside the repo dir.
const REPO_ROOT = path.resolve(__dirname, "..");
const DEFAULT_IN = path.resolve(REPO_ROOT, "..", "Vektes_Protocol_Whitepaper.md");

const inMd = path.resolve(process.argv[2] || DEFAULT_IN);
const outPdf = path.resolve(
  process.argv[3] || inMd.replace(/\.md$/i, ".pdf")
);

if (!fs.existsSync(inMd)) {
  console.error(`Input Markdown not found: ${inMd}`);
  process.exit(1);
}

function findBrowser() {
  const candidates = [
    process.env.CHROME_PATH,
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p));
}

const CSS = `
:root { --ink:#0f1e2e; --muted:#5b6b7a; --accent:#0bb489; --line:#dce3ea; --code-bg:#f4f7f9; }
* { box-sizing: border-box; }
@page { size: A4; margin: 22mm 20mm; }
html { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
body { font-family: "Segoe UI","Helvetica Neue",Arial,sans-serif; color: var(--ink); font-size: 10.5pt; line-height: 1.55; margin: 0; }
h1 { font-size: 26pt; letter-spacing: -0.5px; margin: 0 0 2pt; }
h1 + p strong { color: var(--accent); }
h2 { font-size: 15pt; margin: 26pt 0 8pt; padding-top: 6pt; border-top: 2px solid var(--accent); page-break-after: avoid; }
h3 { font-size: 12pt; margin: 16pt 0 6pt; page-break-after: avoid; }
p, li { orphans: 3; widows: 3; }
a { color: var(--accent); text-decoration: none; }
blockquote { margin: 12pt 0; padding: 8pt 14pt; background: var(--code-bg); border-left: 3px solid var(--accent); color: var(--muted); font-size: 9.5pt; }
blockquote p { margin: 3pt 0; }
hr { border: none; border-top: 1px solid var(--line); margin: 18pt 0; }
table { border-collapse: collapse; width: 100%; margin: 10pt 0; font-size: 9pt; page-break-inside: avoid; }
th { background: var(--ink); color: #fff; text-align: left; }
th, td { border: 1px solid var(--line); padding: 5pt 8pt; vertical-align: top; }
tbody tr:nth-child(even) { background: #f7fafb; }
em { color: var(--muted); }
code { font-family: "Cascadia Code","Consolas",monospace; font-size: 8.7pt; background: var(--code-bg); padding: 1px 4px; border-radius: 3px; }
pre { background: var(--code-bg); border: 1px solid var(--line); border-radius: 5px; padding: 10pt 12pt; overflow: hidden; page-break-inside: avoid; margin: 10pt 0; }
pre code { background: none; padding: 0; font-size: 8.5pt; line-height: 1.45; }
h2, h3 { page-break-inside: avoid; }
`;

const browser = findBrowser();
if (!browser) {
  console.error(
    "No Chromium browser found. Install Chrome/Edge, or set CHROME_PATH to its executable."
  );
  process.exit(1);
}

const html = `<!doctype html><html><head><meta charset="utf-8">
<title>Vektes Protocol Whitepaper</title><style>${CSS}</style></head>
<body>${marked.parse(fs.readFileSync(inMd, "utf8"))}</body></html>`;

const tmpHtml = path.join(os.tmpdir(), `vektes_whitepaper_${process.pid}.html`);
fs.writeFileSync(tmpHtml, html);

try {
  execFileSync(
    browser,
    [
      "--headless",
      "--disable-gpu",
      "--no-pdf-header-footer",
      `--print-to-pdf=${outPdf}`,
      "file:///" + tmpHtml.replace(/\\/g, "/"),
    ],
    { stdio: "ignore" }
  );
} finally {
  fs.rmSync(tmpHtml, { force: true });
}

if (!fs.existsSync(outPdf)) {
  console.error("PDF was not produced.");
  process.exit(1);
}
const kb = (fs.statSync(outPdf).size / 1024).toFixed(0);
console.log(`Whitepaper PDF written: ${outPdf} (${kb} KB)`);
