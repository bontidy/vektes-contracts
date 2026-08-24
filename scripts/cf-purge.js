// Cloudflare cache purge via a scoped API token (Cache Purge permission only).
// Reads .cf-purge (git-ignored). Native fetch, no deps.
//
//   node scripts/cf-purge.js verify                 # confirm the token works
//   node scripts/cf-purge.js everything             # purge everything on all configured zones
//   node scripts/cf-purge.js everything vektes      # ...one zone (vektes|alaru)
//   node scripts/cf-purge.js url https://app.vektes.com/admin https://app.vektes.com/.env
//
// NOTE: our app.vektes.com cache rule uses a custom cache key ("Ignore query string"), so purge-by-URL
// can silently miss stored objects — prefer `everything` for that zone.
const fs = require("fs");
const path = require("path");

const cfgPath = path.join(__dirname, "..", ".cf-purge");
if (!fs.existsSync(cfgPath)) {
  console.error("Missing .cf-purge (git-ignored). Copy .cf-purge.example → .cf-purge and fill it in.");
  process.exit(1);
}
const cfg = Object.fromEntries(
  fs.readFileSync(cfgPath, "utf8").split(/\r?\n/).filter((l) => l && !l.startsWith("#"))
    .map((l) => { const i = l.indexOf("="); return [l.slice(0, i).trim(), l.slice(i + 1).trim()]; })
);
const TOKEN = cfg.CLOUDFLARE_API_TOKEN;
const ZONES = { vektes: cfg.CF_ZONE_VEKTES, alaru: cfg.CF_ZONE_ALARU };
if (!TOKEN) { console.error("CLOUDFLARE_API_TOKEN missing in .cf-purge"); process.exit(1); }

const H = { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json" };
async function api(method, url, body) {
  const r = await fetch(url, { method, headers: H, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  return { ok: r.ok && j.success, j };
}

(async () => {
  const [, , cmd, ...rest] = process.argv;

  if (!cmd || cmd === "verify") {
    const v = await api("GET", "https://api.cloudflare.com/client/v4/user/tokens/verify");
    console.log("token verify:", v.ok ? "OK (" + (v.j.result && v.j.result.status) + ")" : "FAILED " + JSON.stringify(v.j.errors));
    console.log("zones configured:", Object.entries(ZONES).map(([k, v2]) => `${k}=${v2 ? "set" : "MISSING"}`).join("  "));
    if (!cmd) console.log("Usage: verify | everything [vektes|alaru] | url <urls...>");
    return;
  }

  if (cmd === "everything") {
    const which = rest[0] ? [rest[0]] : Object.keys(ZONES);
    for (const z of which) {
      if (!ZONES[z]) { console.log(`${z}: no zone id in .cf-purge`); continue; }
      const r = await api("POST", `https://api.cloudflare.com/client/v4/zones/${ZONES[z]}/purge_cache`, { purge_everything: true });
      console.log(`purge everything [${z}]: ${r.ok ? "OK" : "FAIL " + JSON.stringify(r.j.errors)}`);
    }
    return;
  }

  if (cmd === "url") {
    if (!rest.length) { console.error("give one or more URLs"); process.exit(1); }
    const r = await api("POST", `https://api.cloudflare.com/client/v4/zones/${ZONES.vektes}/purge_cache`, { files: rest });
    console.log(`purge urls [vektes]: ${r.ok ? "OK" : "FAIL " + JSON.stringify(r.j.errors)} (${rest.length} url(s))`);
    console.log("(reminder: purge-by-URL may miss objects under the custom cache key — use `everything` if so)");
    return;
  }

  console.log("Usage: node scripts/cf-purge.js verify | everything [vektes|alaru] | url <urls...>");
})().catch((e) => { console.error(e.message); process.exit(1); });
