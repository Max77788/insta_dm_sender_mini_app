// server.js
// Express app to send Instagram DMs via instagram-private-api
// Routes:
//   GET  /         -> health check
//   POST /dm       -> send DM to a username using default or indexed account
//
// Env vars (examples):
//   Default account: username, password  (lowercase)
//   OR (also supported): USERNAME, PASSWORD (uppercase)
//   Indexed account: username_3, password_3  (lowercase)
//   OR (also supported): USERNAME_3, PASSWORD_3 (uppercase)
//
// Cookies per account are persisted under ./stuff_folder/ig.cookies.{key}.json
// so that subsequent calls avoid checkpoints whenever possible.

import express from "express";
import fs from "fs";
import path from "path";
import dotenv from "dotenv";
import {
  IgApiClient,
  IgCheckpointError,
  IgLoginTwoFactorRequiredError,
} from "instagram-private-api";

dotenv.config();

const app = express();
app.use(express.json());

const STUFF_DIR = "./stuff_folder";
if (!fs.existsSync(STUFF_DIR)) fs.mkdirSync(STUFF_DIR, { recursive: true });

/** Utility: tiny sleep */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Resolve credentials for default or indexed account.
 *  - If index is undefined/null: use DEFAULT (username/password) with uppercase fallback (USERNAME/PASSWORD).
 *  - If index is provided: use username_{i}/password_{i}, falling back to USERNAME_{i}/PASSWORD_{i}.
 *  - If indexed creds are missing, DO NOT fall back to default — return null.
 */
function resolveCreds(index) {
  if (index === undefined || index === null || index === "") {
    const u = process.env.IG_USERNAME;
    const p = process.env.IG_PASSWORD;
      if (!u || !p) return null;
      
      console.log(u, p);
    return { username: u, password: p, key: "default" };
  }

  const suf = String(index).trim();
  // Prefer lowercase pair first; then uppercase pair
  const u = process.env[`IG_USERNAME_${suf}`] ?? null;
  const p = process.env[`IG_PASSWORD_${suf}`] ?? null;

  if (!u || !p) return null;
  return { username: u, password: p, key: `idx${suf}` };
}

// console.log(process.env.IG_USERNAME)

/** Cookie/state persistence per account key */
function cookiesPathFor(key) {
  return path.join(STUFF_DIR, `ig.cookies.${key}.json`);
}

async function saveState(ig, key) {
  const state = await ig.state.serialize();
  delete state.constants;
  fs.writeFileSync(cookiesPathFor(key), JSON.stringify(state));
}

async function restoreStateIfExists(ig, key) {
  const p = cookiesPathFor(key);
  if (!fs.existsSync(p)) return false;
  const raw = fs.readFileSync(p, "utf8");
  await ig.state.deserialize(JSON.parse(raw));
  return true;
}

/** Login (non-interactive). Attempts to restore cookies first.
 *  If 2FA or checkpoint is triggered, returns a structured error so the route can respond.
 */
async function loginOrRestore({ username, password, key, proxyUrl }) {
  const ig = new IgApiClient();
  // Keep device "stable" per account to reduce risk of challenges
  ig.state.generateDevice(username);
  if (proxyUrl) ig.state.proxyUrl = proxyUrl;

  // 1) Try to restore an existing session
  const restored = await restoreStateIfExists(ig, key);
  if (restored) {
    try {
      await ig.account.currentUser();
      return { ig, restored: true };
    } catch {
      // fall through to fresh login
    }
  }

  // 2) Fresh login
  await ig.simulate.preLoginFlow();
  try {
    const user = await ig.account.login(username, password);
    // Optional: await ig.simulate.postLoginFlow();
    await saveState(ig, key);
    return { ig, restored: false, user };
  } catch (err) {
    // 2FA required — non-interactive server, so report back clearly
    if (err instanceof IgLoginTwoFactorRequiredError) {
      return {
        ig,
        error: {
          type: "2FA_REQUIRED",
          message:
            "Instagram 2FA is required for this account. Complete 2FA in a trusted environment, then retry. (Server is non-interactive.)",
          detail: extractTwoFactorHint(err),
        },
      };
    }
    // Checkpoint/challenge required
    if (err instanceof IgCheckpointError) {
      try {
        // Try automatic challenge flow
        await ig.challenge.auto(true).catch(() => {});
      } catch {}
      return {
        ig,
        error: {
          type: "CHECKPOINT_REQUIRED",
          message:
            "Instagram checkpoint/challenge required. Resolve the challenge for this account (open the IG app/site) and retry.",
        },
      };
    }
    // Other errors
    return {
      ig,
      error: {
        type: "LOGIN_FAILED",
        message: `Login failed: ${err?.message || String(err)}`,
      },
    };
  }
}

function extractTwoFactorHint(err) {
  try {
    const info = err.response?.body?.two_factor_info;
    if (!info) return null;
    return {
      totp_app_enabled: !!info.totp_two_factor,
      obfuscated_phone_number: info.obfuscated_phone_number || null,
      two_factor_identifier: info.two_factor_identifier || null,
    };
  } catch {
    return null;
  }
}

/** Ensure we can resolve a userId from a username (exact match preferred). */
async function resolveUserId(ig, handle) {
  // instagram-private-api has searchExact; fallback to search if needed
  try {
    const user = await ig.user.searchExact(handle);
    return user?.pk ? String(user.pk) : null;
  } catch {
    // Fallback: fuzzy search and pick exact username match ignoring case
    const results = await ig.user.search(handle);
    const exact =
      results?.find(
        (u) => String(u.username).toLowerCase() === String(handle).toLowerCase()
      ) || null;
    return exact?.pk ? String(exact.pk) : null;
  }
}

/** Send DM text to a userId */
async function sendDmToUser(ig, userId, text) {
  const thread = ig.entity.directThread([userId.toString()]);
  // Gentle delay to mimic human behavior
  await sleep(800 + Math.floor(Math.random() * 700));
  return thread.broadcastText(text);
}

/* ---------------------- Routes ---------------------- */

/** Health check */
app.get("/", (_req, res) => {
  res.json({
    ok: true,
    service: "ig-dm-service",
    time: new Date().toISOString(),
  });
});

/** Send DM
 *  POST /dm
 *  Body JSON:
 *    {
 *      "toUsername": "target_handle",        // required
 *      "fromIndex": 3,                       // optional, number or string
 *      "message": "custom message here"      // optional; default template used if omitted
 *    }
 *
 *  Behavior:
 *   - If fromIndex provided, use username_{i}/password_{i} (or USERNAME_{i}/PASSWORD_{i})
 *   - If missing indexed creds -> 400 (no fallback to default)
 *   - If fromIndex not provided -> use default username/password (or USERNAME/PASSWORD)
 */
app.post("/dm", async (req, res) => {
  const toUsername = req.body?.toUsername;
  const fromIndex = req.body?.fromIndex ?? undefined;
  const message =
    req.body?.message ??
    `hi ${
      toUsername?.split(".")[0] || "there"
    }, i doubt you will see this but I recently added that exercise you posted to my routine... it has helped a lot, allowing me to fit in a bit more and fit in clothes :) keep up the great work, love your content!!🍉`;

  if (!toUsername || typeof toUsername !== "string") {
    return res.status(400).json({
      ok: false,
      error: "MISSING_TO_USERNAME",
      message: "Provide 'toUsername' (string) in the request body.",
    });
  }

  // Resolve credentials per rules
  const creds = resolveCreds(fromIndex);
  if (!creds) {
    if (fromIndex !== undefined && fromIndex !== null && fromIndex !== "") {
      return res.status(400).json({
        ok: false,
        error: "INDEXED_ACCOUNT_NOT_FOUND",
        message:
          `No credentials found for index '${fromIndex}'. Expected env vars ` +
          `'username_${fromIndex}'/'password_${fromIndex}' or 'IG_USERNAME_${fromIndex}'/'IG_PASSWORD_${fromIndex}'. ` +
          "No fallback to default is allowed.",
      });
    }
    return res.status(400).json({
      ok: false,
      error: "DEFAULT_ACCOUNT_NOT_FOUND",
      message:
        "Default credentials not found. Set 'username'/'password' (or 'IG_USERNAME'/'IG_PASSWORD') in environment.",
    });
  }

  try {
    // Login or restore
    const { ig, error: loginError } = await loginOrRestore(creds);
    if (loginError) {
      return res.status(401).json({ ok: false, ...loginError });
    }

    // Resolve recipient
    const userId = await resolveUserId(ig, toUsername);
    if (!userId) {
      return res.status(404).json({
        ok: false,
        error: "USER_NOT_FOUND",
        message: `Could not resolve Instagram userId for handle '${toUsername}'.`,
      });
    }

    // Send the DM
    await sendDmToUser(ig, userId, message);

    // Persist state after successful action (good hygiene)
    await saveState(ig, creds.key);

    return res.json({
      ok: true,
      sent: {
        toUsername,
        userId,
        fromAccountKey: creds.key,
      },
    });
  } catch (err) {
    const msg = err?.message || String(err);
    // Specialized handling if a challenge randomly appears mid-flight
    if (err instanceof IgCheckpointError) {
      return res.status(401).json({
        ok: false,
        error: "CHECKPOINT_REQUIRED",
        message:
          "Instagram checkpoint/challenge occurred while sending DM. Resolve it in the IG app/site and retry.",
      });
    }
    if (err instanceof IgLoginTwoFactorRequiredError) {
      return res.status(401).json({
        ok: false,
        error: "2FA_REQUIRED",
        message:
          "Instagram 2FA required while sending DM. Complete 2FA for this account and retry.",
        detail: extractTwoFactorHint(err),
      });
    }
    return res.status(500).json({
      ok: false,
      error: "UNEXPECTED_ERROR",
      message: msg,
    });
  }
});

/* ---------------------- Boot ---------------------- */

const PORT = process.env.PORT || 3000;
// If running on platforms that manage the listener differently, adapt as needed.
app.listen(PORT, () => {
  console.log(`IG DM service running on :${PORT}`);
});

export default app;
