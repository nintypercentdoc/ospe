"use strict";
/* Sends the quiz site's queued notifications.
 *
 * Reads the pushQueue collection, keeps only messages the owner is behind,
 * delivers them over Web Push to the matching subscriptions in pushSubs, marks
 * each message as sent and deletes subscriptions the push service reports as
 * gone.
 *
 * A message is the owner's when either
 *   - it carries createdByUid equal to OWNER_UID (the owner's Firebase Auth
 *     account, which the site signs in to for the composer), or
 *   - it is signed by a trusted owner device (the original path: OWNER_PUBLIC_KEY
 *     / OWNER_PUBLIC_KEYS plus keys approved from an already-trusted device).
 * Both are accepted, so the device path keeps working for anything already
 * queued while new messages can come from any browser the owner signs in on.
 *
 * Nothing is sent when no owner key is configured: those are the owner's
 * signing keys, enrolled from his devices. Until at least one is set this job
 * is a no-op. OWNER_PUBLIC_KEY takes one key; OWNER_PUBLIC_KEYS takes a comma
 * or space separated list; every key in either is trusted the same way.
 */
const crypto = require("crypto");
const webpush = require("web-push");

const PROJECT = process.env.FB_PROJECT_ID || "nms-derma-quiz";
const API_KEY = process.env.FB_API_KEY || "AIzaSyAHMZFF4bvfkQ81UjHmivWdIQK9POc_3aY";
const APP_ID = process.env.APP_ID || "derma-visual-quiz-v1";
const ROOT = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/artifacts/${APP_ID}/public/data`;
const VAPID_PUBLIC = (process.env.VAPID_PUBLIC_KEY || "").trim();
const VAPID_PRIVATE = (process.env.VAPID_PRIVATE_KEY || "").trim();
/* Every configured key is a root the sender trusts, so a device can be
   enrolled by listing its key here instead of walking the
   approve-from-another-device flow. */
function parseKeyList(...values) {
  const out = [];
  for (const value of values) {
    for (const part of String(value || "").split(/[\s,]+/)) {
      const key = part.trim();
      if (key && !out.includes(key)) out.push(key);
    }
  }
  return out;
}
const OWNER_PUBLIC_KEYS = parseKeyList(process.env.OWNER_PUBLIC_KEY, process.env.OWNER_PUBLIC_KEYS);
/* ==== the owner's notification account ===================================
   Hardcoded on purpose: there is no repository variable to create. This is the
   uid of the owner's Firebase Auth account (Firebase console → Authentication →
   Users; the site's admin tab shows the same uid once he signs in). A queue item
   whose createdByUid equals this is accepted even with no device signature.
   Set 2026-12-20; the same value is in index.html. */
const OWNER_UID = "brGj5wRWEaPMSql6Lv8vc8Ta3OL2";
const MAX_ITEMS = Number(process.env.MAX_ITEMS || 10);
const MAX_SUBS = Number(process.env.MAX_SUBS || 1000);
const DRY_RUN = process.env.DRY_RUN === "1";
const NOTIFICATION_TITLE = "كويز الجلدية";

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

function str(field) {
  return field && typeof field.stringValue === "string" ? field.stringValue : "";
}

function num(field) {
  if (!field) return 0;
  if (typeof field.integerValue === "string") return Number(field.integerValue);
  if (typeof field.doubleValue === "number") return field.doubleValue;
  return 0;
}

const RETRY_ATTEMPTS = Number(process.env.RETRY_ATTEMPTS || 3);
const RETRY_BASE_MS = Number(process.env.RETRY_BASE_MS || 500);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function anonSignIn() {
  if (process.env.FB_ID_TOKEN) return process.env.FB_ID_TOKEN.trim();
  const res = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=${API_KEY}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ returnSecureToken: true })
  });
  if (!res.ok) throw new Error(`anonymous sign-in failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  return data.idToken;
}

async function listDocs(col, token, pageSize = 300) {
  const out = [];
  let pageToken = "";
  do {
    const url = `${ROOT}/${col}?pageSize=${pageSize}${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) throw new Error(`listing ${col} failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
    const data = await res.json();
    for (const doc of data.documents || []) {
      out.push({ id: doc.name.split("/").pop(), fields: doc.fields || {}, updateTime: doc.updateTime || "" });
    }
    pageToken = data.nextPageToken || "";
  } while (pageToken && out.length < 5000);
  return out;
}

async function deleteDoc(col, id, token) {
  const res = await fetch(`${ROOT}/${col}/${encodeURIComponent(id)}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${token}` }
  });
  if (!res.ok && res.status !== 404) log(`could not delete ${col}/${id}: ${res.status}`);
}

/* Partial update through documents:commit, so the field mask travels in the
   body instead of the query string. */
async function commitUpdate(col, id, fields, token) {
  const name = `projects/${PROJECT}/databases/(default)/documents/artifacts/${APP_ID}/public/data/${col}/${id}`;
  const body = { writes: [{ update: { name, fields }, updateMask: { fieldPaths: Object.keys(fields) } }] };
  const res = await fetch(`https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents:commit`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  if (!res.ok) log(`commit ${col}/${id} failed: ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res.ok;
}

function docName(col, id) {
  return `projects/${PROJECT}/databases/(default)/documents/artifacts/${APP_ID}/public/data/${col}/${id}`;
}

/* Claim a message before sending it. The write is conditional on the document
   version we just read, so if another run claimed it first this fails with 409
   and we skip it. That is what keeps two overlapping runs from double-sending. */
async function claimItem(doc, token, runId) {
  const body = {
    writes: [{
      update: {
        name: docName("pushQueue", doc.id),
        fields: {
          status: { stringValue: "sending" },
          claimedAt: { integerValue: String(Date.now()) },
          claimer: { stringValue: runId }
        }
      },
      updateMask: { fieldPaths: ["status", "claimedAt", "claimer"] },
      currentDocument: { updateTime: doc.updateTime }
    }]
  };
  const res = await fetch(`https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents:commit`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  if (res.ok) return true;
  const text = await res.text();
  if (res.status === 409 || res.status === 400) {
    log(`could not claim ${doc.id} (another run has it): ${res.status}`);
  } else {
    log(`could not claim ${doc.id}: ${res.status} ${text.slice(0, 160)}`);
  }
  return false;
}

async function markSent(id, token, result) {
  const fields = {
    status: { stringValue: result.status },
    sentAt: { integerValue: String(Date.now()) },
    sent: { integerValue: String(result.sent) },
    failed: { integerValue: String(result.failed) },
    retries: { integerValue: String(result.retries) }
  };
  if (result.error) fields.error = { stringValue: result.error.slice(0, 500) };
  await commitUpdate("pushQueue", id, fields, token);
}

/* A subscription the push service says is gone: keep the device row, mark it
   stopped with the time, then drop the subscription itself. */
async function markSubStopped(sub, token, reason) {
  if (sub.uid) {
    await commitUpdate("pushDevices", sub.uid, {
      subscribed: { booleanValue: false },
      stoppedAt: { integerValue: String(Date.now()) },
      stopReason: { stringValue: reason }
    }, token);
  }
  await deleteDoc("pushSubs", sub.id, token);
}

/* One subscription, up to three attempts with a growing gap. 404/410 means the
   subscription is gone and is never retried. */
async function sendOne(sub, payload) {
  let last = null;
  for (let attempt = 1; attempt <= RETRY_ATTEMPTS; attempt++) {
    try {
      await webpush.sendNotification(
        { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
        payload,
        { TTL: 60 * 60 * 24 }
      );
      return { ok: true, attempts: attempt };
    } catch (err) {
      const status = err && err.statusCode;
      if (status === 404 || status === 410) return { ok: false, dead: true, status };
      last = err;
      if (attempt < RETRY_ATTEMPTS) await sleep(RETRY_BASE_MS * attempt);
    }
  }
  const status = last && last.statusCode;
  const body = last && (last.body || last.message);
  return { ok: false, status, reason: body ? String(body).slice(0, 160) : "unknown error" };
}

/* One small receipt per (message, device) so the owner's table can tell what the
   push service accepted. The service worker adds deliveredAt and openedAt. */
async function markEvent(msgId, sub, token) {
  const fields = {
    msgId: { stringValue: msgId },
    subId: { stringValue: sub.id },
    nameKey: { stringValue: sub.nameKey || "" },
    name: { stringValue: sub.name || "" },
    sentAt: { integerValue: String(Date.now()) }
  };
  await commitUpdate("pushEvents", msgId + "__" + sub.id, fields, token);
}

/* ---------- owner device keys ----------
 * The first device is the root: its public key is the OWNER_PUBLIC_KEY repo
 * variable, enrolled once by hand. Every other device key must carry an
 * approval signed by a key that is already trusted, so the set grows only from
 * a device the owner already trusts. Revocations are signed the same way, and
 * a revoked key takes the keys it approved with it.
 */
function keyIdOf(publicKeyB64) {
  return crypto.createHash("sha256").update(Buffer.from(publicKeyB64, "base64url")).digest("base64url").slice(0, 16);
}

function verifyWith(publicKeyB64, canonical, sigB64) {
  try {
    return crypto.verify(
      "sha256",
      Buffer.from(canonical, "utf8"),
      { key: ownerKeyObject(publicKeyB64), dsaEncoding: "ieee-p1363" },
      Buffer.from(sigB64, "base64url")
    );
  } catch (err) {
    return false;
  }
}

function approvalCanonical(rec) {
  return `approve\n${rec.publicKey}\n${rec.label}\n${rec.addedAt}\n${rec.id}`;
}

function revocationCanonical(rec) {
  return `revoke\n${rec.id}\n${rec.revokedAt}`;
}

async function loadOwnerKeys(token) {
  const docs = await listDocs("pushOwnerKeys", token);
  return docs.map((doc) => ({
    id: doc.id,
    publicKey: str(doc.fields.publicKey),
    label: str(doc.fields.label),
    addedAt: num(doc.fields.addedAt),
    approvedBy: str(doc.fields.approvedBy),
    approvalSig: str(doc.fields.approvalSig),
    revokedAt: num(doc.fields.revokedAt),
    revokedBy: str(doc.fields.revokedBy),
    revokedSig: str(doc.fields.revokedSig)
  })).filter((rec) => rec.publicKey);
}

/* ids that may send: root plus every approved device that is not revoked */
function trustedKeyIds(rootPublicKeys, records) {
  const roots = new Map(rootPublicKeys.map((key) => [keyIdOf(key), key]));
  let valid = new Map(roots);
  let revoked = new Set();

  for (let pass = 0; pass < 5; pass++) {
    /* grow the trusted set from the root */
    let grew = true;
    while (grew) {
      grew = false;
      for (const rec of records) {
        if (valid.has(rec.id) || revoked.has(rec.id)) continue;
        if (!rec.approvedBy || !rec.approvalSig) continue;
        const approver = valid.get(rec.approvedBy);
        if (!approver) continue;
        if (!verifyWith(approver, approvalCanonical(rec), rec.approvalSig)) continue;
        valid.set(rec.id, rec.publicKey);
        grew = true;
      }
    }
    /* revocations, signed by a trusted device or by the key itself */
    let revokedNow = false;
    for (const rec of records) {
      if (!rec.revokedAt || revoked.has(rec.id)) continue;
      const signer = valid.get(rec.revokedBy) || (rec.revokedBy === rec.id ? rec.publicKey : null);
      if (!signer) continue;
      if (!verifyWith(signer, revocationCanonical(rec), rec.revokedSig)) continue;
      revoked.add(rec.id);
      revokedNow = true;
    }
    if (!revokedNow) break;
    /* a revoked key must not keep the keys it approved: rebuild without it */
    valid = new Map(roots);
    for (const id of revoked) valid.delete(id);
  }
  for (const id of revoked) valid.delete(id);
  return { valid, revoked };
}

function ownerKeyObject(b64urlKey) {
  const raw = Buffer.from(b64urlKey, "base64url");
  if (raw.length !== 65 || raw[0] !== 4) {
    throw new Error("not an uncompressed P-256 public key");
  }
  return crypto.createPublicKey({
    key: {
      kty: "EC",
      crv: "P-256",
      x: raw.subarray(1, 33).toString("base64url"),
      y: raw.subarray(33, 65).toString("base64url")
    },
    format: "jwk"
  });
}

function signatureIsValid(item, publicKeyB64) {
  if (!item.sig) return false;
  const canonical = `${item.target}\n${item.text}\n${item.createdAt}`;
  try {
    return verifyWith(publicKeyB64, canonical, item.sig);
  } catch (err) {
    return false;
  }
}

async function main() {
  if (!VAPID_PUBLIC || !VAPID_PRIVATE) {
    log("VAPID keys are missing; nothing to do");
    return;
  }
  if (!OWNER_PUBLIC_KEYS.length && !OWNER_UID) {
    log("neither OWNER_UID nor an owner key is set (OWNER_PUBLIC_KEY or OWNER_PUBLIC_KEYS), so no message can be attributed to the owner; nothing will be sent");
    return;
  }
  log(OWNER_UID ? `owner account uid is configured (${OWNER_UID.slice(0, 6)}…)` : "no owner account uid; device keys only");
  /* a malformed key is skipped and named, so one bad value cannot stop the
     other devices from sending */
  const rootKeys = [];
  for (const key of OWNER_PUBLIC_KEYS) {
    try {
      ownerKeyObject(key);
      rootKeys.push(key);
    } catch (err) {
      log(`ignoring owner key ${keyIdOf(key)}: ${err.message}`);
    }
  }
  if (!rootKeys.length && !OWNER_UID) {
    log("no usable owner key and no owner account uid; nothing will be sent");
    return;
  }
  log(`owner root keys: ${rootKeys.map((key) => keyIdOf(key)).join(", ")}`);
  webpush.setVapidDetails("mailto:agent@instinct.com", VAPID_PUBLIC, VAPID_PRIVATE);

  const token = await anonSignIn();
  const runId = `${process.env.GITHUB_RUN_ID || "local"}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const queue = await listDocs("pushQueue", token);
  const STALE_CLAIM_MS = Number(process.env.STALE_CLAIM_MS || 10 * 60 * 1000);
  const pending = queue.filter((doc) => {
    const status = str(doc.fields.status);
    if (status === "sent" || status === "failed") return false; /* terminal: never sent twice */
    if (status === "sending") return Date.now() - num(doc.fields.claimedAt) > STALE_CLAIM_MS;
    return true;
  });
  log(`queue: ${queue.length} items, ${pending.length} pending`);

  /* report the trusted set on every run, including the runs with nothing to
     send, so a new key can be confirmed from the log alone */
  const ownerKeys = await loadOwnerKeys(token);
  const trusted = trustedKeyIds(rootKeys, ownerKeys);
  log(`owner devices: ${trusted.valid.size} trusted, ${trusted.revoked.size} revoked`);

  /* Publish the set this run actually trusts, so the owner tab shows the same
     picture instead of guessing from approval signatures. The tab treats an
     old or missing document as "unknown", never as trusted. */
  if (!DRY_RUN) {
    const wrote = await commitUpdate("pushTrust", "main", {
      trusted: { arrayValue: { values: [...trusted.valid.keys()].map((id) => ({ stringValue: id })) } },
      revoked: { arrayValue: { values: [...trusted.revoked].map((id) => ({ stringValue: id })) } },
      updatedAt: { integerValue: String(Date.now()) },
      runId: { stringValue: runId }
    }, token);
    if (wrote) log(`trusted set published: ${[...trusted.valid.keys()].join(", ")}`);
  }

  if (!pending.length) return;

  const subs = (await listDocs("pushSubs", token))
    .slice(0, MAX_SUBS)
    .map((doc) => ({
      id: doc.id,
      name: str(doc.fields.name),
      nameKey: str(doc.fields.nameKey),
      uid: str(doc.fields.uid),
      endpoint: str(doc.fields.endpoint),
      p256dh: str(doc.fields.p256dh),
      auth: str(doc.fields.auth)
    }))
    .filter((sub) => sub.endpoint && sub.p256dh && sub.auth);
  /* one delivery per endpoint: the same device can end up with two records
     (browser tab and installed app), and it must still get the message once */
  const seenEndpoints = new Set();
  const uniqueSubs = subs.filter((sub) => {
    if (seenEndpoints.has(sub.endpoint)) {
      log(`skipping ${sub.id}: same endpoint as another record`);
      return false;
    }
    seenEndpoints.add(sub.endpoint);
    return true;
  });
  log(`subscriptions: ${subs.length} (${uniqueSubs.length} unique endpoints)`);

  const dead = new Set();

  for (const doc of pending.slice(0, MAX_ITEMS)) {
    const item = {
      text: str(doc.fields.text),
      target: str(doc.fields.target) || "all",
      createdAt: num(doc.fields.createdAt),
      sig: str(doc.fields.sig),
      keyId: str(doc.fields.keyId)
    };

    const createdByUid = str(doc.fields.createdByUid);
    const signerKey = item.keyId ? trusted.valid.get(item.keyId) : null;
    const signedByTrustedDevice = Boolean(signerKey) && signatureIsValid(item, signerKey);
    const fromOwnerAccount = Boolean(OWNER_UID) && createdByUid === OWNER_UID;
    if (!item.text || !item.createdAt || !(signedByTrustedDevice || fromOwnerAccount)) {
      log(`dropping queue item ${doc.id}: neither written by the owner account nor signed by a trusted owner device`);
      if (!DRY_RUN) await deleteDoc("pushQueue", doc.id, token);
      continue;
    }
    log(`accepting ${doc.id} (${fromOwnerAccount ? "owner account" : "trusted device key"})`);

    if (!DRY_RUN && !(await claimItem(doc, token, runId))) continue;

    const targets = item.target === "all"
      ? uniqueSubs.filter((sub) => !dead.has(sub.id))
      : uniqueSubs.filter((sub) => sub.nameKey === item.target && !dead.has(sub.id));

    log(`sending ${doc.id} to ${targets.length} subscription(s), target=${item.target}`);
    const payload = (sub) => JSON.stringify({
      title: NOTIFICATION_TITLE,
      body: item.text,
      url: "./",
      msgId: doc.id,
      subId: sub.id,
      nameKey: sub.nameKey,
      name: sub.name,
      app: APP_ID
    });
    let sent = 0;
    let failed = 0;
    let retries = 0;
    const failures = [];

    for (const sub of targets) {
      if (DRY_RUN) {
        sent += 1;
        continue;
      }
      const result = await sendOne(sub, payload(sub));
      if (result.ok) {
        sent += 1;
        retries += result.attempts - 1;
        await markEvent(doc.id, sub, token);
      } else if (result.dead) {
        log(`subscription ${sub.id} (${sub.name}) is gone; marking the device stopped and removing it`);
        dead.add(sub.id);
        failures.push(`${sub.name || sub.id}: subscription gone`);
        await markSubStopped(sub, token, "gone");
      } else {
        failed += 1;
        retries += RETRY_ATTEMPTS - 1;
        failures.push(`${sub.name || sub.id}: ${result.reason}`);
        log(`send to ${sub.id} failed after ${RETRY_ATTEMPTS} attempts: ${result.status || ""} ${result.reason}`);
      }
    }

    /* nothing delivered means the message failed, whatever the reason */
    const status = sent > 0 ? "sent" : "failed";
    const reason = failures.length ? failures.join(" | ") : (targets.length === 0 ? "no subscriptions matched" : "");
    log(`item ${doc.id}: ${status} — sent ${sent}, failed ${failed}, extra attempts ${retries}`);
    if (!DRY_RUN) await markSent(doc.id, token, { status, sent, failed, retries, error: reason });
  }

  if (dead.size) log(`removed ${dead.size} dead subscription(s)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
