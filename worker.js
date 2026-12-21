// === NightTap Cloudflare Worker Backend (Assets + KV + Hardware Lock + Resend) ===
const SENDER_EMAIL = "NightTap Security <verify2@nighttap.com>"; // Update to match your verified Resend domain

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type"
    }
  });
}

function parseWearableId(tagId) {
  if (typeof tagId !== "string") return null;
  const clean = tagId.trim();
  if (!clean.startsWith("NT-")) return null;

  const hwMatch = clean.match(/^(NT-[A-Z0-9-]+)-(RING|BRACELET|KEYCHAIN)$/i);
  if (hwMatch) {
    const baseCode = hwMatch[1].toUpperCase();
    const hyphens = (baseCode.match(/-/g) || []).length;
    if (hyphens < 2 || baseCode.length < 10) return null;
    const suffix = hwMatch[2].charAt(0).toUpperCase() + hwMatch[2].slice(1).toLowerCase();
    return {
      baseCode,
      suffix,
      hardware: "NightTap " + suffix,
      fullTagId: baseCode + "-" + suffix
    };
  }

  const baseCode = clean.toUpperCase();
  const hyphens = (baseCode.match(/-/g) || []).length;
  if (hyphens < 2 || baseCode.length < 10) return null;
  return {
    baseCode,
    suffix: "",
    hardware: "",
    fullTagId: baseCode
  };
}

function maskPhone(phone) {
  if (!phone || typeof phone !== "string") return "";
  const cleaned = phone.trim();
  if (cleaned.length <= 4) return "****";
  return "*".repeat(cleaned.length - 4) + cleaned.slice(-4);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "OPTIONS") {
      return jsonResponse({ ok: true }, 204);
    }

    // ---------------------------------------------------------
    // 1. GET /api/tag?id=<tagId> -> Check Ownership, Hardware Lock & Lost Mode
    // ---------------------------------------------------------
    if (path === "/api/tag" && request.method === "GET") {
      const rawId = (url.searchParams.get("id") || "").trim();
      const parsed = parseWearableId(rawId);

      if (!parsed) {
        return jsonResponse({ error: "Invalid NightTap tag ID." }, 400);
      }
      if (!env.NIGHTTAP_TAGS) {
        return jsonResponse({ error: "KV binding NIGHTTAP_TAGS missing." }, 500);
      }

      const raw = await env.NIGHTTAP_TAGS.get(`tag:${parsed.baseCode}`);
      if (!raw) {
        return jsonResponse({ claimed: false, tagId: parsed.fullTagId });
      }

      try {
        const record = JSON.parse(raw);

        if (record.lockedSuffix && parsed.suffix && record.lockedSuffix !== parsed.suffix) {
          return jsonResponse({
            claimed: true,
            hardwareMismatch: true,
            lockedHardware: record.hardware || ("NightTap " + record.lockedSuffix),
            error: `Hardware mismatch: this tag is permanently registered as a ${record.hardware || ("NightTap " + record.lockedSuffix)}.`
          }, 403);
        }

        if (record.status === "lost") {
          return jsonResponse({
            claimed: true,
            tagId: record.tagId || parsed.fullTagId,
            status: "lost",
            hardware: record.hardware || "NightTap Wearable",
            ownerName: record.showName !== "no" ? (record.firstName || record.username || "") : "",
            lostNote: record.lostNote || "",
            rewardNote: record.rewardNote || "",
            showName: record.showName || "yes",
            emailHash: record.emailHash || "",
            passHash: record.passHash || ""
          });
        }

        return jsonResponse({
          claimed: true,
          tagId: record.tagId || parsed.fullTagId,
          status: record.status || "active",
          hardware: record.hardware || "NightTap Wearable",
          email: record.email || "",
          username: record.username || "",
          firstName: record.firstName || "",
          maskedPhone: record.maskedPhone || maskPhone(record.phone),
          emailHash: record.emailHash || "",
          phoneHash: record.phoneHash || "",
          passHash: record.passHash || "",
          backupHash: record.backupHash || "",
          priName: record.priName || "",
          priPhone: record.priPhone || "",
          backups: record.backups || [],
          med: record.med || {},
          ride: record.ride || "uber",
          taxi: record.taxi || "",
          home: record.home || "",
          homeLat: record.homeLat || null,
          homeLng: record.homeLng || null,
          caller: record.caller || "Dad",
          style: record.style || "ios",
          delay: record.delay || 5,
          swipeDir: record.swipeDir || "ltr",
          em: record.em || "999",
          safeZone: record.safeZone || "none",
          updatedAt: record.updatedAt || null
        });
      } catch (e) {
        return jsonResponse({ claimed: false, tagId: parsed.fullTagId });
      }
    }

    // ---------------------------------------------------------
    // 2. POST /api/tag -> Claim (with Hardware Lock), Update, or Unlink
    // ---------------------------------------------------------
    if (path === "/api/tag" && request.method === "POST") {
      if (!env.NIGHTTAP_TAGS) {
        return jsonResponse({ error: "KV binding NIGHTTAP_TAGS missing." }, 500);
      }

      let body;
      try {
        body = await request.json();
      } catch (e) {
        return jsonResponse({ error: "Invalid JSON payload." }, 400);
      }

      const { action, tagId, data } = body || {};
      const parsed = parseWearableId(tagId || "");

      if (!parsed) {
        return jsonResponse({ error: "Invalid NightTap tag ID." }, 400);
      }

      const kvKey = `tag:${parsed.baseCode}`;
      const existingRaw = await env.NIGHTTAP_TAGS.get(kvKey);
      const existing = existingRaw ? JSON.parse(existingRaw) : null;

      if (action === "unlink") {
        await env.NIGHTTAP_TAGS.delete(kvKey);
        return jsonResponse({ ok: true, claimed: false, tagId: parsed.fullTagId });
      }

      if (action === "claim" && existing) {
        return jsonResponse({ error: "This wearable ID is already claimed and locked." }, 409);
      }

      if (existing && existing.lockedSuffix && parsed.suffix && existing.lockedSuffix !== parsed.suffix) {
        return jsonResponse({
          error: `Hardware mismatch: this wearable is locked as a ${existing.hardware || ("NightTap " + existing.lockedSuffix)}.`
        }, 403);
      }

      if (action === "claim" || action === "update") {
        const payload = data || {};
        const lockedSuffix = (existing && existing.lockedSuffix) || parsed.suffix || "";
        const lockedHardware = (existing && existing.hardware) || parsed.hardware || payload.hardware || "NightTap Ring";
        const primaryPhone = payload.phone || (existing && existing.phone) || "";

        const updatedRecord = {
          ...(existing || {}),
          ...payload,
          tagId: (existing && existing.tagId) || parsed.fullTagId,
          baseCode: parsed.baseCode,
          lockedSuffix,
          hardware: lockedHardware,
          status: payload.status || (existing && existing.status) || "active",
          phone: primaryPhone,
          maskedPhone: payload.maskedPhone || maskPhone(primaryPhone),
          claimedAt: (existing && existing.claimedAt) || new Date().toISOString(),
          updatedAt: new Date().toISOString()
        };

        await env.NIGHTTAP_TAGS.put(kvKey, JSON.stringify(updatedRecord));
        return jsonResponse({
          ok: true,
          claimed: true,
          tagId: updatedRecord.tagId,
          hardware: lockedHardware,
          status: updatedRecord.status
        });
      }

      return jsonResponse({ error: "Unsupported action." }, 400);
    }

    // ---------------------------------------------------------
    // 3. POST /api/send-code -> Email 6-Digit Code via Resend
    // ---------------------------------------------------------
    if (path === "/api/send-code" && request.method === "POST") {
      let body;
      try {
        body = await request.json();
      } catch (e) {
        return jsonResponse({ error: "Invalid JSON payload." }, 400);
      }

      const email = (body?.email || "").trim().toLowerCase();
      const purpose = body?.purpose === "reset" ? "reset" : "verify";

      if (!email || !email.includes("@")) {
        return jsonResponse({ error: "Valid email required." }, 400);
      }

      const array = new Uint32Array(1);
      crypto.getRandomValues(array);
      const code = String(100000 + (array[0] % 900000));

      if (env.NIGHTTAP_TAGS) {
        await env.NIGHTTAP_TAGS.put(
          `code:${purpose}:${email}`,
          JSON.stringify({ code, createdAt: Date.now() }),
          { expirationTtl: 600 }
        );
      }

      if (!env.RESEND_API_KEY) {
        return jsonResponse({ ok: true, sent: false, code });
      }

      const subject =
        purpose === "reset"
          ? `NightTap Passcode Reset Code: ${code}`
          : `NightTap Verification Code: ${code}`;

      const htmlBody = `
        <div style="font-family:sans-serif;max-width:460px;margin:0 auto;padding:24px;border:1px solid #e5e7eb;border-radius:12px;">
          <h2 style="margin:0 0 10px;color:#111827;">NightTap Security</h2>
          <p style="color:#374151;font-size:15px;">Your 6-digit code to ${purpose === "reset" ? "reset your passcode" : "verify your device"} is:</p>
          <div style="margin:18px 0;padding:14px;background:#f3f4f6;border-radius:8px;text-align:center;font-size:28px;font-weight:bold;letter-spacing:6px;color:#111827;">${code}</div>
          <p style="color:#6b7280;font-size:13px;">Expires in 10 minutes.</p>
        </div>
      `;

      const resendEndpoint = ["https://api.", "resend.com", "/emails"].join("");
      const resendRes = await fetch(resendEndpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.RESEND_API_KEY}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          from: SENDER_EMAIL,
          to: [email],
          subject,
          html: htmlBody
        })
      });

      if (!resendRes.ok) {
        return jsonResponse({ error: "Resend email failed." }, 502);
      }

      return jsonResponse({ ok: true, sent: true });
    }
        // ---------------------------------------------------------
    // 3B. POST /api/submit-item — Verify HTTPS Link & Email Admin via Resend
    // ---------------------------------------------------------
    if (path === "/api/submit-item" && request.method === "POST") {
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResponse({ error: "Invalid JSON payload." }, 400);
      }

      const name = String(body?.name || "").trim().slice(0, 100);
      const itemUrl = String(body?.url || "").trim();
      const desc = String(body?.desc || "").trim().slice(0, 400);

      if (!name || !desc || !/^https:\/\/[a-z0-9.-]+\.[a-z]{2,}/i.test(itemUrl)) {
        return jsonResponse({ error: "Valid product name, description, and https:// URL required." }, 400);
      }

      // Verify the submitted website actually responds online
      try {
        const check = await fetch(itemUrl, { method: "HEAD", redirect: "follow" });
        if (!check.ok && check.status >= 400) {
          return jsonResponse({ error: "Website link returned an error (" + check.status + ")." }, 400);
        }
      } catch {
        return jsonResponse({ error: "Could not reach that website URL to verify it." }, 400);
      }

      if (env.RESEND_API_KEY && env.ADMIN_EMAIL) {
        const fromAddress = env.SENDER_EMAIL || "NightTap Store <verify@nighttap.co.uk>";
        await fetch("https://resend.com", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${env.RESEND_API_KEY}`,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            from: fromAddress,
            to: [env.ADMIN_EMAIL],
            subject: `New NightTap Safety Item Submission: ${name}`,
            html: `<p><strong>Product:</strong> ${name}</p><p><strong>Verified URL:</strong> <a href="${itemUrl}">${itemUrl}</a></p><p><strong>Description:</strong> ${desc}</p>`
          })
        });
      }

      return jsonResponse({ ok: true, verified: true });
    }
    
    // ---------------------------------------------------------
    // 4. POST /api/verify-code -> Check 6-Digit Code Against KV
    // ---------------------------------------------------------
    if (path === "/api/verify-code" && request.method === "POST") {
      let body;
      try {
        body = await request.json();
      } catch (e) {
        return jsonResponse({ error: "Invalid JSON payload." }, 400);
      }

      const email = (body?.email || "").trim().toLowerCase();
      const purpose = body?.purpose === "reset" ? "reset" : "verify";
      const code = String(body?.code || "").trim();

      if (!env.NIGHTTAP_TAGS) {
        return jsonResponse({ ok: false, error: "KV missing" }, 500);
      }

      const kvKey = `code:${purpose}:${email}`;
      const raw = await env.NIGHTTAP_TAGS.get(kvKey);
      if (!raw) {
        return jsonResponse({ ok: false, error: "Code expired or not found." }, 400);
      }

      const stored = JSON.parse(raw);
      if (stored.code !== code) {
        return jsonResponse({ ok: false, error: "Incorrect 6-digit code." }, 400);
      }

      await env.NIGHTTAP_TAGS.delete(kvKey);
      return jsonResponse({ ok: true });
    }

    return env.ASSETS.fetch(request);
  }
};
