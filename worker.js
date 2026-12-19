// === NightTap Cloudflare Worker Backend (Assets + KV + Resend) ===
const SENDER_EMAIL = "NightTap Security <verify@nighttap.co.uk>";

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

function isValidTagId(tagId) {
  if (typeof tagId !== "string") return false;
  if (tagId.length < 10 || !tagId.startsWith("NT-")) return false;
  const hyphenCount = (tagId.match(/-/g) || []).length;
  return hyphenCount >= 2;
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

    if (path === "/api/tag" && request.method === "GET") {
      const tagId = (url.searchParams.get("id") || "").trim();
      if (!isValidTagId(tagId)) {
        return jsonResponse({ error: "Invalid NightTap tag ID." }, 400);
      }
      if (!env.NIGHTTAP_TAGS) {
        return jsonResponse({ error: "KV binding NIGHTTAP_TAGS missing." }, 500);
      }

      const raw = await env.NIGHTTAP_TAGS.get(`tag:${tagId}`);
      if (!raw) {
        return jsonResponse({ claimed: false, tagId });
      }

      try {
        const record = JSON.parse(raw);

        if (record.status === "lost") {
          return jsonResponse({
            claimed: true,
            tagId,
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
          tagId,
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
        return jsonResponse({ claimed: false, tagId });
      }
    }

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
      const cleanId = (tagId || "").trim();
      if (!isValidTagId(cleanId)) {
        return jsonResponse({ error: "Invalid NightTap tag ID." }, 400);
      }

      const kvKey = `tag:${cleanId}`;
      const existingRaw = await env.NIGHTTAP_TAGS.get(kvKey);
      const existing = existingRaw ? JSON.parse(existingRaw) : null;

      if (action === "unlink") {
        await env.NIGHTTAP_TAGS.delete(kvKey);
        return jsonResponse({ ok: true, claimed: false, tagId: cleanId });
      }

      if (action === "claim" && existing) {
        return jsonResponse({ error: "This wearable is already linked to an account." }, 409);
      }

      if (action === "claim" || action === "update") {
        const payload = data || {};
        const primaryPhone = payload.phone || (existing && existing.phone) || "";
        const updatedRecord = {
          ...(existing || {}),
          ...payload,
          tagId: cleanId,
          status: payload.status || (existing && existing.status) || "active",
          phone: primaryPhone,
          maskedPhone: payload.maskedPhone || maskPhone(primaryPhone),
          claimedAt: (existing && existing.claimedAt) || new Date().toISOString(),
          updatedAt: new Date().toISOString()
        };

        await env.NIGHTTAP_TAGS.put(kvKey, JSON.stringify(updatedRecord));
        return jsonResponse({ ok: true, claimed: true, tagId: cleanId, status: updatedRecord.status });
      }

      return jsonResponse({ error: "Unsupported action." }, 400);
    }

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

      const resendRes = await fetch("https://resend.com", {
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

    // Serve index.html and static assets automatically from your GitHub repo!
    return env.ASSETS.fetch(request);
  }
};
