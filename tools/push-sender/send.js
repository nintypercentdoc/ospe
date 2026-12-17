"use strict";
/* Sends the quiz site's queued notifications.
 *
 * Reads the pushQueue collection, keeps only messages signed by the owner's
 * device, delivers them over Web Push to the matching subscriptions in
 * pushSubs, marks each message as sent and deletes subscriptions the push
 * service reports as gone.
 *
 * Nothing is sent when OWNER_PUBLIC_KEY is unset: that is the owner's signing
 * key, enrolled once from his device. Until it is set this job is a no-op.
 */
const crypto = require("crypto");
const webpush = require("web-push");

const PROJECT = process.env.FB_PROJECT_ID || "nms-derma-quiz";
const API_KEY = process.env.FB_API_KEY || "AIzaSyAHMZFF4bvfkQ81UjHmivWdIQK9POc_3aY";
const APP_ID = process.env.APP_ID || "derma-visual-quiz-v1";
const ROOT = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/artifacts/${APP_ID}/public/data`;
const VAPID_PUBLIC = (process.env.VAPID_PUBLIC_KEY || "").trim();
const VAPID_PRIVATE = (process.env.VAPID_PRIVATE_KEY || "").trim();
const OWNER_PUBLIC_KEY = (process.env.OWNER_PUBLIC_KEY || "").trim();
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

async function anonSignIn() {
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
      out.push({ id: doc.name.split("/").pop(), fields: doc.fields || {} });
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

async function markSent(id, token, sent, failed) {
  const fields = {
    status: { stringValue: "sent" },
    sentAt: { integerValue: String(Date.now()) },
    sent: { integerValue: String(sent) },
    failed: { integerValue: String(failed) }
  };
  await commitUpdate("pushQueue", id, fields, token);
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

function ownerKeyObject(b64urlKey) {
  const raw = Buffer.from(b64urlKey, "base64url");
  if (raw.length !== 65 || raw[0] !== 4) {
    throw new Error("OWNER_PUBLIC_KEY is not an uncompressed P-256 public key");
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

function signatureIsValid(item, keyObject) {
  if (!item.sig) return false;
  const canonical = `${item.target}\n${item.text}\n${item.createdAt}`;
  try {
    return crypto.verify(
      "sha256",
      Buffer.from(canonical, "utf8"),
      { key: keyObject, dsaEncoding: "ieee-p1363" },
      Buffer.from(item.sig, "base64url")
    );
  } catch (err) {
    return false;
  }
}

async function main() {
  if (!VAPID_PUBLIC || !VAPID_PRIVATE) {
    log("VAPID keys are missing; nothing to do");
    return;
  }
  if (!OWNER_PUBLIC_KEY) {
    log("OWNER_PUBLIC_KEY is not set, so no message can be verified; nothing will be sent");
    return;
  }
  const keyObject = ownerKeyObject(OWNER_PUBLIC_KEY);
  webpush.setVapidDetails("mailto:agent@instinct.com", VAPID_PUBLIC, VAPID_PRIVATE);

  const token = await anonSignIn();
  const queue = await listDocs("pushQueue", token);
  const pending = queue.filter((doc) => str(doc.fields.status) !== "sent");
  log(`queue: ${queue.length} items, ${pending.length} pending`);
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
  log(`subscriptions: ${subs.length}`);

  const dead = new Set();

  for (const doc of pending.slice(0, MAX_ITEMS)) {
    const item = {
      text: str(doc.fields.text),
      target: str(doc.fields.target) || "all",
      createdAt: num(doc.fields.createdAt),
      sig: str(doc.fields.sig)
    };

    if (!item.text || !item.createdAt || !signatureIsValid(item, keyObject)) {
      log(`dropping queue item ${doc.id}: not signed by the owner's key`);
      if (!DRY_RUN) await deleteDoc("pushQueue", doc.id, token);
      continue;
    }

    const targets = item.target === "all"
      ? subs.filter((sub) => !dead.has(sub.id))
      : subs.filter((sub) => sub.nameKey === item.target && !dead.has(sub.id));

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

    for (const sub of targets) {
      if (DRY_RUN) {
        sent += 1;
        continue;
      }
      try {
        await webpush.sendNotification(
          { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
          payload(sub),
          { TTL: 60 * 60 * 24 }
        );
        sent += 1;
        await markEvent(doc.id, sub, token);
      } catch (err) {
        const status = err && err.statusCode;
        if (status === 404 || status === 410) {
          log(`subscription ${sub.id} (${sub.name}) is gone; removing it`);
          dead.add(sub.id);
          await deleteDoc("pushSubs", sub.id, token);
        } else {
          failed += 1;
          log(`send to ${sub.id} failed: ${status || ""} ${(err && err.body ? err.body : String(err)).slice(0, 160)}`);
        }
      }
    }

    log(`item ${doc.id}: sent ${sent}, failed ${failed}`);
    if (!DRY_RUN) await markSent(doc.id, token, sent, failed);
  }

  if (dead.size) log(`removed ${dead.size} dead subscription(s)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
