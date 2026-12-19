// Dev Weekends Level 0: the site checker.
// Course-owned file. Do not change it: the course checks that it is unchanged.
// It uses only what Node already has. No packages.
//
// Usage:
//   node .github/level0/check-site.mjs                 write the checklist, always exit 0
//   node .github/level0/check-site.mjs --strict        exit 1 if anything is not met
//   node .github/level0/check-site.mjs --strict --live also check the live site (waits up to 10 minutes)
// Other options: --dir <folder> --repo <owner/name> --base-url <url>
//                --timeout-seconds <n> --poll-seconds <n> --json

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const MIN_COMMITS = 5;
const MIN_PAGES = 3;
const MAX_PAGES = 15;
const MAX_PAGE_BYTES = 40000;
const PAGE_NAME = /^[a-z0-9][a-z0-9_-]*\.html$/;

// ---------- reading the site folder ----------

function walk(dir, base = "") {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".git") continue;
    const rel = base ? `${base}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...walk(path.join(dir, entry.name), rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

// A small reader for hand-written pages. It finds tags and their attributes.
// It skips comments and the inside of script and style. Names are lower-cased;
// attribute values keep their letters.
export function parseTags(html) {
  const tags = [];
  const n = html.length;
  let i = 0;
  while (i < n) {
    const lt = html.indexOf("<", i);
    if (lt < 0) break;
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end < 0 ? n : end + 3;
      continue;
    }
    const next = html[lt + 1];
    if (next === "!" || next === "?" || next === "/") {
      const end = html.indexOf(">", lt);
      i = end < 0 ? n : end + 1;
      continue;
    }
    const nameMatch = /^<([A-Za-z][A-Za-z0-9:-]*)/.exec(html.slice(lt, lt + 80));
    if (!nameMatch) {
      i = lt + 1;
      continue;
    }
    const name = nameMatch[1].toLowerCase();
    const attrs = new Map();
    let j = lt + nameMatch[0].length;
    while (j < n) {
      while (j < n && /[\s/]/.test(html[j])) j++;
      if (j >= n || html[j] === ">") break;
      const start = j;
      while (j < n && !/[\s=/>]/.test(html[j])) j++;
      const attrName = html.slice(start, j).toLowerCase();
      if (attrName === "") {
        j++;
        continue;
      }
      while (j < n && /\s/.test(html[j])) j++;
      let value = "";
      if (html[j] === "=") {
        j++;
        while (j < n && /\s/.test(html[j])) j++;
        const quote = html[j];
        if (quote === '"' || quote === "'") {
          const end = html.indexOf(quote, j + 1);
          if (end < 0) {
            value = html.slice(j + 1);
            j = n;
          } else {
            value = html.slice(j + 1, end);
            j = end + 1;
          }
        } else {
          const vStart = j;
          while (j < n && !/[\s>]/.test(html[j])) j++;
          value = html.slice(vStart, j);
        }
      }
      if (!attrs.has(attrName)) attrs.set(attrName, value);
    }
    i = j < n ? j + 1 : n;
    tags.push({ name, attrs });
    if (name === "script" || name === "style") {
      const close = new RegExp(`</${name}\\s*>`, "i").exec(html.slice(i));
      i = close ? i + close.index + close[0].length : n;
    }
  }
  return tags;
}

const hasScheme = (value) => /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value) || value.startsWith("//");

/** The file part of a relative address: no #part, no ?part, no leading ./ */
function targetOf(value) {
  let v = value.trim().split("#")[0].split("?")[0];
  while (v.startsWith("./")) v = v.slice(2);
  try {
    v = decodeURIComponent(v);
  } catch {
    // keep v as written
  }
  return v;
}

/** Where a relative src or href points inside the site: { target, ok, near } or { problem } */
function resolveLocal(site, value) {
  const v = value.trim();
  if (v === "" || hasScheme(v)) return { external: true };
  if (v.startsWith("/")) return { problem: "slash" };
  const target = path.posix.normalize(targetOf(v));
  if (target === "" || target === ".") return { external: true };
  if (target.startsWith("..")) return { problem: "outside" };
  if (site.fileSet.has(target)) return { target, ok: true };
  return { target, ok: false, near: site.lowerMap.get(target.toLowerCase()) };
}

function limit(list, max = 5) {
  return list.length <= max ? list : [...list.slice(0, max), `and ${list.length - max} more.`];
}

// ---------- the criteria ----------

function loadSite(dir) {
  const files = walk(dir);
  const fileSet = new Set(files);
  const lowerMap = new Map();
  for (const f of files) lowerMap.set(f.toLowerCase(), f);
  const rootHtml = files.filter((f) => !f.includes("/") && f.endsWith(".html")).sort();
  const pages = rootHtml;
  const validPages = rootHtml.filter((f) => PAGE_NAME.test(f));
  const badNames = rootHtml.filter((f) => !PAGE_NAME.test(f));
  const parsed = new Map();
  for (const page of rootHtml) parsed.set(page, parseTags(fs.readFileSync(path.join(dir, page), "utf8")));
  return { dir, files, fileSet, lowerMap, rootHtml, pages, validPages, badNames, parsed };
}

function countCommits(dir) {
  // Commits after the first one that change at least one file. A merge or an empty commit is not counted.
  const run = (args) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const root = run(["rev-list", "--max-parents=0", "HEAD"]).trim().split(/\s+/).filter(Boolean);
  const out = run(["log", "--no-merges", "--name-only", "--format=@@%H"]);
  let count = 0;
  for (const block of out.split("@@").slice(1)) {
    const [hash, ...rest] = block.split("\n");
    if (root.includes(hash.trim())) continue;
    if (rest.some((line) => line.trim() !== "")) count++;
  }
  return count;
}

function checkCommits(site) {
  let count;
  try {
    count = countCommits(site.dir);
  } catch {
    return { met: false, message: "I could not read your commits. Make sure this folder is your repository (Chapter 7.6).", details: [] };
  }
  if (count >= MIN_COMMITS) return { met: true, message: `You have ${count} commits of your own. You need at least ${MIN_COMMITS}.`, details: [] };
  return {
    met: false,
    message: `You have ${count} of the ${MIN_COMMITS} commits you need. Change your site, then add, commit and push (Chapters 8.2, 8.5 and 11.2).`,
    details: [],
  };
}

function checkPages(site) {
  const details = [];
  for (const needed of ["index.html", "projects.html"]) {
    if (!site.fileSet.has(needed)) {
      const near = site.lowerMap.get(needed);
      details.push(near ? `${needed} is missing. I found ${near}: file names must be all lowercase (Chapter 2.1).` : `${needed} is missing (Chapter 4.1).`);
    }
  }
  for (const bad of site.badNames) details.push(`The file name ${bad} is not allowed. Use lowercase letters, numbers and hyphens, with no spaces (Chapter 2.1).`);
  if (site.rootHtml.length > MAX_PAGES) details.push(`You have ${site.rootHtml.length} .html pages. The check reads at most ${MAX_PAGES}. Move the extra pages out of the main folder (Chapter 11.2).`);
  for (const page of site.rootHtml) {
    const size = fs.statSync(path.join(site.dir, page)).size;
    if (size > MAX_PAGE_BYTES) details.push(`${page} is too big (${size} bytes). The check reads pages up to ${MAX_PAGE_BYTES} bytes. Make the page shorter (Chapter 11.2).`);
  }
  if (site.validPages.length < MIN_PAGES) details.push(`You have ${site.validPages.length} pages in the main folder. You need at least ${MIN_PAGES} (Chapter 11.2).`);
  if (details.length === 0) return { met: true, message: `You have ${site.validPages.length} pages: ${site.validPages.join(", ")}.`, details };
  return { met: false, message: details[0], details: limit(details.slice(1)) };
}

function pageLinks(site, page) {
  const targets = new Set();
  for (const tag of site.parsed.get(page)) {
    if (tag.name !== "a" || !tag.attrs.has("href")) continue;
    const href = tag.attrs.get("href");
    if (hasScheme(href)) continue;
    targets.add(targetOf(href));
  }
  return targets;
}

function checkLinksBetween(site) {
  if (site.pages.length < 2) return { met: false, message: "There are not enough pages to link yet (Chapter 4.2).", details: [] };
  const problems = [];
  for (const page of site.pages) {
    const links = pageLinks(site, page);
    for (const other of site.pages) {
      if (other === page || links.has(other)) continue;
      const wrongCase = [...links].find((l) => l.toLowerCase() === other.toLowerCase());
      problems.push(
        wrongCase ? `${page} links to ${wrongCase}, but the file is ${other}. Letter case must match (Chapter 4.2).` : `${page} does not link to ${other} (Chapters 4.2 and 4.5).`
      );
    }
  }
  if (problems.length === 0) return { met: true, message: "Every page links to every other page.", details: [] };
  return { met: false, message: problems[0], details: limit(problems.slice(1)) };
}

function checkLinksExist(site) {
  const problems = [];
  for (const page of site.rootHtml) {
    const seen = new Set();
    for (const tag of site.parsed.get(page)) {
      if (tag.name === "base") continue;
      if (tag.name === "img" && (tag.attrs.get("src") ?? "").trim() === "") {
        problems.push(`${page}: a picture has no src. Give it the path of your picture file, such as images/me.jpg (Chapter 4.3).`);
        continue;
      }
      if (tag.name === "img") {
        const src = tag.attrs.get("src").trim();
        if (src.startsWith("#") || hasScheme(src)) {
          problems.push(`${page}: the picture ${src} is not a file in your site folder. Use a picture file in your site folder, such as images/me.jpg (Chapter 4.3).`);
          continue;
        }
      }
      for (const attr of ["href", "src"]) {
        if (!tag.attrs.has(attr)) continue;
        const value = tag.attrs.get(attr).trim();
        if (value === "" || value.startsWith("#") || hasScheme(value)) continue;
        const key = `${attr}:${value}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (value.startsWith("/")) {
          problems.push(`${page}: ${value} starts with /. Take the first / away so the link works on your live site (Chapter 4.2).`);
          continue;
        }
        const target = path.posix.normalize(targetOf(value));
        if (target === "" || target === ".") continue;
        if (target.startsWith("..")) {
          problems.push(`${page}: ${value} goes outside your site folder (Chapter 4.2).`);
          continue;
        }
        if (site.fileSet.has(target)) continue;
        const near = site.lowerMap.get(target.toLowerCase());
        problems.push(
          near
            ? `${page}: ${value} should be ${near}. Letter case must match exactly (Chapter 4.2).`
            : `${page}: ${value} points to a file that is not in your site (Chapter 4.2).`
        );
      }
    }
  }
  if (problems.length === 0) return { met: true, message: "Every link and picture path in your pages points to a file that exists.", details: [] };
  return { met: false, message: problems[0], details: limit(problems.slice(1)) };
}

function checkStylesheet(site) {
  const problems = [];
  if (!site.fileSet.has("styles.css")) {
    const near = site.lowerMap.get("styles.css");
    problems.push(near ? `styles.css is missing. I found ${near}: the name must be exactly styles.css (Chapter 5.2).` : "styles.css is missing (Chapter 5.2).");
  }
  for (const page of site.pages) {
    const linked = site.parsed.get(page).some(
      (tag) =>
        tag.name === "link" &&
        (tag.attrs.get("rel") ?? "").toLowerCase().split(/\s+/).includes("stylesheet") &&
        targetOf(tag.attrs.get("href") ?? "") === "styles.css"
    );
    if (!linked) problems.push(`${page} does not link styles.css. Add <link rel="stylesheet" href="styles.css"> inside head (Chapter 5.2).`);
  }
  if (site.pages.length === 0) problems.push("There are no pages yet (Chapter 4.1).");
  if (problems.length === 0) return { met: true, message: "Every page links styles.css.", details: [] };
  return { met: false, message: problems[0], details: limit(problems.slice(1)) };
}

function allImages(site) {
  const list = [];
  for (const page of site.pages) {
    for (const tag of site.parsed.get(page)) if (tag.name === "img") list.push({ page, tag });
  }
  return list;
}

function checkPicture(site) {
  const count = allImages(site).filter(({ tag }) => resolveLocal(site, tag.attrs.get("src") ?? "").ok === true).length;
  if (count > 0) return { met: true, message: `Your site has ${count} picture${count === 1 ? "" : "s"}.`, details: [] };
  return { met: false, message: "Your site has no working picture yet. Add an img tag whose src is a picture file in your site folder (Chapter 4.3).", details: [] };
}

function checkAlt(site) {
  const images = allImages(site);
  if (images.length === 0) return { met: false, message: "There is no picture to check yet. Add one first (Chapter 4.3).", details: [] };
  const problems = [];
  for (const { page, tag } of images) {
    const src = tag.attrs.get("src") ?? "(no src)";
    if (!tag.attrs.has("alt")) problems.push(`${page}: the picture ${src} has no alt. Describe the picture in words (Chapter 4.3).`);
    else if (tag.attrs.get("alt").trim() === "") problems.push(`${page}: the alt of ${src} is empty. Describe the picture in words (Chapter 4.3).`);
  }
  if (problems.length === 0) return { met: true, message: "Every picture has alt text.", details: [] };
  return { met: false, message: problems[0], details: limit(problems.slice(1)) };
}

function checkFlex(site) {
  if (!site.fileSet.has("styles.css")) return { met: false, message: "styles.css is missing, so I cannot look for display: flex (Chapter 5.2).", details: [] };
  const css = fs.readFileSync(path.join(site.dir, "styles.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  if (/display\s*:\s*flex\b/i.test(css)) return { met: true, message: "styles.css uses display: flex.", details: [] };
  return { met: false, message: "styles.css does not use display: flex yet. Use it to lay out your menu (Chapter 6.5).", details: [] };
}

function checkViewport(site) {
  const problems = [];
  for (const page of site.pages) {
    const ok = site.parsed.get(page).some(
      (tag) => tag.name === "meta" && (tag.attrs.get("name") ?? "").toLowerCase() === "viewport" && /width\s*=\s*device-width/i.test(tag.attrs.get("content") ?? "")
    );
    if (!ok) problems.push(`${page} has no viewport line. Add <meta name="viewport" content="width=device-width"> inside head (Chapter 6.6).`);
  }
  if (site.pages.length === 0) problems.push("There are no pages yet (Chapter 4.1).");
  if (problems.length === 0) return { met: true, message: "Every page has the viewport line.", details: [] };
  return { met: false, message: problems[0], details: limit(problems.slice(1)) };
}

// ---------- the live site ----------

export function pagesAddress(repository) {
  const [owner, repo] = repository.split("/");
  const host = `https://${owner.toLowerCase()}.github.io/`;
  return repo.toLowerCase() === `${owner.toLowerCase()}.github.io` ? host : `${host}${repo}/`;
}

const normaliseBody = (text) =>
  text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/, ""))
    .join("\n")
    .replace(/\s+$/, "");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Everything on the live site that must match the repository: each page, styles.css and each local picture. */
function liveItems(site, base) {
  const items = site.pages.map((p) => ({ rel: p, url: p === "index.html" ? base : base + encodeURI(p), text: true }));
  if (site.fileSet.has("styles.css")) items.push({ rel: "styles.css", url: base + "styles.css", text: true });
  const seen = new Set();
  for (const page of site.pages) {
    for (const tag of site.parsed.get(page)) {
      if (tag.name !== "img") continue;
      const r = resolveLocal(site, tag.attrs.get("src") ?? "");
      if (!r.ok || seen.has(r.target)) continue;
      seen.add(r.target);
      items.push({ rel: r.target, url: base + r.target.split("/").map(encodeURIComponent).join("/"), text: false });
    }
  }
  return items;
}

async function checkLive(site, { baseUrl, timeoutMs, pollMs }) {
  if (site.pages.length === 0) return { met: false, message: "There are no pages to look for on your live site (Chapter 4.1).", details: [] };
  const base = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  const items = liveItems(site, base);
  const deadline = Date.now() + timeoutMs;
  let last = new Map();
  let round = 0;
  for (;;) {
    round++;
    // One complete round: every item is fetched again, and the check passes only when all match in the same round.
    const state = new Map();
    for (const item of items) {
      const entry = { ok: false, status: 0, timedOut: false };
      state.set(item.rel, entry);
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        entry.timedOut = true;
        continue;
      }
      try {
        const res = await fetch(item.url + `?check=${round}`, { headers: { "cache-control": "no-cache" }, signal: AbortSignal.timeout(remaining) });
        entry.status = res.status;
        if (res.status === 200) {
          const mine = fs.readFileSync(path.join(site.dir, item.rel));
          if (item.text) entry.ok = normaliseBody(await res.text()) === normaliseBody(mine.toString("utf8"));
          else entry.ok = Buffer.from(await res.arrayBuffer()).equals(mine);
        }
      } catch (error) {
        entry.status = 0;
        entry.timedOut = error?.name === "TimeoutError" || error?.name === "AbortError";
      }
    }
    last = state;
    if ([...state.values()].every((e) => e.ok)) return { met: true, message: `Your live site at ${base} shows the same pages, styles and pictures as your repository.`, details: [] };
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(pollMs, remaining));
    if (Date.now() >= deadline) break;
  }
  const bad = items.filter((i) => !last.get(i.rel).ok);
  const details = [];
  const timedOut = bad.filter((i) => last.get(i.rel).timedOut);
  const notAnswering = bad.filter((i) => !last.get(i.rel).timedOut && last.get(i.rel).status !== 200);
  const different = bad.filter((i) => !last.get(i.rel).timedOut && last.get(i.rel).status === 200);
  if (notAnswering.length > 0) {
    const sample = last.get(notAnswering[0].rel);
    details.push(`${base} did not answer with ${notAnswering.map((i) => i.rel).slice(0, 3).join(", ")} (${sample.status ? `status ${sample.status}` : "no answer"}). Is GitHub Pages turned on? Chapter 8.4`);
  }
  if (different.length > 0) details.push(`${different.map((i) => i.rel).slice(0, 5).join(", ")} on your live site is not the same as your file yet. Wait a few minutes and run the check again.`);
  if (timedOut.length > 0) details.push("Your live site did not answer in time. Wait a few minutes and run the check again.");
  details.push("A change can take up to 10 minutes to appear. Wait a few minutes and run the check again.");
  return { met: false, message: details[0], details: limit(details.slice(1)) };
}

// ---------- running and reporting ----------

export const CRITERIA = [
  { id: "commits", title: "At least 5 commits of your own", run: checkCommits },
  { id: "pages", title: "index.html, projects.html and at least 3 pages", run: checkPages },
  { id: "links-between", title: "Every page links to every other page", run: checkLinksBetween },
  { id: "links-exist", title: "Every link and picture path points to a file that exists, with the same letters", run: checkLinksExist },
  { id: "stylesheet", title: "Every page links styles.css", run: checkStylesheet },
  { id: "picture", title: "At least one picture", run: checkPicture },
  { id: "alt", title: "Every picture has alt text", run: checkAlt },
  { id: "flex", title: "styles.css uses display: flex", run: checkFlex },
  { id: "viewport", title: "Every page has the viewport line", run: checkViewport },
];

export async function runChecks({ dir, live = false, repository = "", baseUrl = "", timeoutMs = 600000, pollMs = 15000 }) {
  const site = loadSite(dir);
  const results = [];
  for (const criterion of CRITERIA) {
    const r = criterion.run(site);
    results.push({ id: criterion.id, title: criterion.title, ...r });
  }
  if (live) {
    const address = baseUrl || (repository.includes("/") ? pagesAddress(repository) : "");
    let r;
    if (!address) r = { met: false, message: "I could not work out your live address from the repository name.", details: [] };
    else r = await checkLive(site, { baseUrl: address, timeoutMs, pollMs });
    results.push({ id: "live", title: "Your live site shows your pages", ...r });
  }
  return results;
}

function toMarkdown(results, { strict }) {
  const done = results.filter((r) => r.met).length;
  const lines = [];
  lines.push(`## Level 0 site checklist: ${done} of ${results.length} done`, "");
  lines.push(strict ? "This is the capstone check. Every line must be done." : "This list is only a guide. Nothing here is an error. Keep going until every line is done.", "");
  lines.push("| | What the check looks for |", "|---|---|");
  for (const r of results) lines.push(`| ${r.met ? "Done" : "Not yet"} | ${r.title} |`);
  lines.push("");
  for (const r of results.filter((x) => !x.met)) {
    lines.push(`- ${r.message}`);
    for (const d of r.details) lines.push(`  - ${d}`);
  }
  if (results.every((r) => r.met)) lines.push("Everything on the list is done.");
  return lines.join("\n") + "\n";
}

function toText(results) {
  const lines = [];
  for (const r of results) {
    lines.push(`${r.met ? "Done   " : "Not yet"}  ${r.title}`);
    if (!r.met) {
      lines.push(`         ${r.message}`);
      for (const d of r.details) lines.push(`         ${d}`);
    }
  }
  return lines.join("\n") + "\n";
}

function parseArgs(argv) {
  const opts = { strict: false, live: false, json: false, dir: process.cwd(), repo: process.env.GITHUB_REPOSITORY ?? "", baseUrl: "", timeout: 600, poll: 15 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--strict") opts.strict = true;
    else if (a === "--live") opts.live = true;
    else if (a === "--json") opts.json = true;
    else if (a === "--dir") opts.dir = path.resolve(argv[++i]);
    else if (a === "--repo") opts.repo = argv[++i];
    else if (a === "--base-url") opts.baseUrl = argv[++i];
    else if (a === "--timeout-seconds") opts.timeout = parseFloat(argv[++i]);
    else if (a === "--poll-seconds") opts.poll = parseFloat(argv[++i]);
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  let results;
  try {
    results = await runChecks({
      dir: opts.dir,
      live: opts.live,
      repository: opts.repo,
      baseUrl: opts.baseUrl,
      timeoutMs: opts.timeout * 1000,
      pollMs: opts.poll * 1000,
    });
  } catch (error) {
    const message = `The checker could not finish: ${error?.message ?? error}. Run it again in a few minutes.`;
    console.log(message);
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${message}\n`);
    process.exit(opts.strict ? 1 : 0);
  }
  if (opts.json) console.log(JSON.stringify(results, null, 2));
  else console.log(toText(results));
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, toMarkdown(results, { strict: opts.strict }));
  const allMet = results.every((r) => r.met);
  process.exit(opts.strict && !allMet ? 1 : 0);
}

import { fileURLToPath } from "node:url";
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();