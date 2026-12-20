"use strict";
/* Keeps the notification queue drained between scheduled runs.
 *
 * The cron in push-sender.yml is best effort: GitHub often delays or skips it,
 * so a queued message can sit for many minutes. This poller stays alive for a
 * few hours at a time, checks the queue cheaply every POLL_SECONDS and runs
 * send.js only when something is waiting. An idle cycle costs one document
 * read, so a whole day of polling stays inside the Firestore free tier.
 *
 * send.js is unchanged: it still claims every item with a conditional write, so
 * two pollers, a manual run and the cron can never send the same message twice.
 *
 * Near GitHub's 6-hour job limit the loop stops itself and re-dispatches this
 * workflow, so the chain continues; a schedule on the same workflow restarts it
 * if the chain ever dies.
 */
const { spawn } = require("child_process");
const path = require("path");

const PROJECT = process.env.FB_PROJECT_ID || "nms-derma-quiz";
const API_KEY = process.env.FB_API_KEY || "AIzaSyAHMZFF4bvfkQ81UjHmivWdIQK9POc_3aY";
const APP_ID = process.env.APP_ID || "derma-visual-quiz-v1";
const DATA = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/artifacts/${APP_ID}/public/data`;

const POLL_SECONDS = Number(process.env.POLL_SECONDS || 12);
const MAX_MINUTES = Number(process.env.POLL_MAX_MINUTES || 345);
const FULL_RUN_EVERY = Number(process.env.FULL_RUN_EVERY || 40);
const REPO = process.env.GITHUB_REPOSITORY || "";
const WORKFLOW = process.env.POLLER_WORKFLOW || "push-poller.yml";
const RUN_ID = process.env.GITHUB_RUN_ID || "";
const GH_TOKEN = process.env.GITHUB_TOKEN || "";
const REF = process.env.GITHUB_REF_NAME || "main";

const deadline = Date.now() + MAX_MINUTES * 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...args) => console.log(new Date().toISOString(), ...args);

let token = "";
let tokenAt = 0;

async function authToken() {
  if (token && Date.now() - tokenAt < 50 * 60 * 1000) return token;
  const res = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=${API_KEY}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ returnSecureToken: true })
  });
  if (!res.ok) throw new Error(`anonymous sign-in failed: ${res.status}`);
  const data = await res.json();
  token = data.idToken;
  tokenAt = Date.now();
  return token;
}

/* One document read when the queue is empty: ask for a single queued item. */
async function queueHasWork() {
  const t = await authToken();
  const body = {
    structuredQuery: {
      from: [{ collectionId: "pushQueue" }],
      where: { fieldFilter: { field: { fieldPath: "status" }, op: "EQUAL", value: { stringValue: "queued" } } },
      limit: 1
    }
  };
  const res = await fetch(`${DATA}:runQuery`, {
    method: "POST",
    headers: { Authorization: `Bearer ${t}`, "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  if (!res.ok) throw new Error(`queue check failed: ${res.status}`);
  const rows = await res.json();
  return Array.isArray(rows) && rows.some((row) => row && row.document);
}

/* send.js prints a line per phase; keep the ones that say what happened to a
   message so a long quiet poller does not fill the log. */
function runSender() {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(__dirname, "send.js")], { cwd: __dirname, env: process.env });
    const keep = /accepting|dropping|sending q_|item q_|subscription .* is gone|failed|error/i;
    let buf = "";
    const handle = (chunk) => {
      buf += chunk.toString();
      const lines = buf.split("\n");
      buf = lines.pop();
      for (const line of lines) {
        if (keep.test(line)) log("sender:", line.replace(/^\S+\s+/, ""));
      }
    };
    child.stdout.on("data", handle);
    child.stderr.on("data", handle);
    child.on("close", (code) => resolve(code));
  });
}

async function github(pathname, init) {
  if (!GH_TOKEN || !REPO) return null;
  return fetch(`https://api.github.com/repos/${REPO}${pathname}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${GH_TOKEN}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
      ...((init && init.headers) || {})
    }
  });
}

/* A manual dispatch or a queued fallback could start a second poller; one is
   enough, and the claim in send.js makes handing over safe. */
async function anotherPollerIsRunning() {
  const res = await github(`/actions/workflows/${WORKFLOW}/runs?status=in_progress&per_page=10`);
  if (!res || !res.ok) return false;
  const data = await res.json();
  return (data.workflow_runs || []).some((run) => String(run.id) !== String(RUN_ID));
}

async function redispatch() {
  const res = await github(`/actions/workflows/${WORKFLOW}/dispatches`, {
    method: "POST",
    body: JSON.stringify({ ref: REF })
  });
  if (!res) return "no token, cannot re-dispatch";
  return `HTTP ${res.status}`;
}

async function main() {
  log(`poller start run=${RUN_ID || "local"} every=${POLL_SECONDS}s limit=${MAX_MINUTES}min`);
  if (await anotherPollerIsRunning()) {
    log("another poller is already in progress; leaving the queue to it");
    return;
  }
  let fails = 0;
  let cycles = 0;
  let heartbeat = Date.now();
  while (Date.now() < deadline) {
    cycles += 1;
    try {
      const work = await queueHasWork();
      fails = 0;
      if (work) {
        const code = await runSender();
        log(`sender run finished (exit ${code})`);
      } else if (cycles % FULL_RUN_EVERY === 0) {
        /* a full pass now and then clears a claim left by a killed run and
           drops subscriptions the push service reports gone */
        await runSender();
      }
    } catch (err) {
      fails += 1;
      const wait = Math.min(60, 5 * Math.pow(2, Math.min(fails, 4)));
      log(`poll error (${fails}): ${err.message}; waiting ${wait}s`);
      await sleep(wait * 1000);
      continue;
    }
    if (Date.now() - heartbeat > 30 * 60 * 1000) {
      heartbeat = Date.now();
      log(`alive, cycles=${cycles}`);
    }
    const left = deadline - Date.now();
    if (left > 0) await sleep(Math.min(POLL_SECONDS * 1000, left));
  }
  log("poller reached its time limit; handing the chain over");
  log(`re-dispatch: ${await redispatch()}`);
}

main().then(() => process.exit(0)).catch((err) => {
  console.error(err);
  process.exit(1);
});
