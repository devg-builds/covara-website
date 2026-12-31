const crypto = require("crypto");
const { createClient } = require("@supabase/supabase-js");

const SUPABASE_URL = "https://ekqxrttxkntvcqyojfjq.supabase.co";
const SUPABASE_ANON_KEY = "sb_publishable_AYrayKhIpdftrYfyxt9dhA_P3WNxlRZ";
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PW_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";

// A client logs in with their CUC ID; behind the scenes each CUC maps to a fixed
// internal login address. Keep this identical to the mapping in login.html.
function loginEmailFor(cuc) {
  const digits = String(cuc).replace(/\D/g, "").padStart(3, "0");
  return `covaraglobal+cuc${digits}@gmail.com`;
}

function generatePassword(len = 10) {
  let out = "";
  for (let i = 0; i < len; i++) out += PW_ALPHABET[crypto.randomInt(PW_ALPHABET.length)];
  return out;
}

async function logActivity(admin, actorId, action, target, detail) {
  const { error } = await admin.from("admin_activity").insert({ actor_id: actorId, action, target, detail });
  if (error) console.error("admin-clients: activity log failed:", error.message);
}

function clip(v, max) {
  return String(v || "").trim().slice(0, max);
}

module.exports = async (req, res) => {
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  if (!SERVICE_ROLE_KEY) {
    console.error("admin-clients: SUPABASE_SERVICE_ROLE_KEY not set");
    return res.status(500).json({ error: "Server misconfigured" });
  }

  // ---- verify the caller is a signed-in admin (using their own token) ----
  const token = (req.headers.authorization || "").replace("Bearer ", "");
  if (!token) return res.status(401).json({ error: "Missing session token" });

  const callerClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    global: { headers: { Authorization: `Bearer ${token}` } },
  });
  const { data: userData, error: userErr } = await callerClient.auth.getUser(token);
  if (userErr || !userData?.user) return res.status(401).json({ error: "Invalid or expired session" });
  const { data: callerProfile } = await callerClient
    .from("profiles").select("is_admin").eq("id", userData.user.id).single();
  if (!callerProfile?.is_admin) return res.status(403).json({ error: "Admin access required" });

  const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);
  const body = req.body || {};
  const action = String(body.action || "");

  // ================= CREATE =================
  if (action === "create") {
    const fullName = clip(body.fullName, 100);
    const contactEmail = clip(body.contactEmail, 150);
    const phone = clip(body.phone, 25);
    let password = String(body.password || "");

    if (!fullName) return res.status(400).json({ error: "Client name is required." });
    if (contactEmail && !EMAIL_RE.test(contactEmail)) return res.status(400).json({ error: "Contact email looks invalid." });
    if (!password) password = generatePassword();
    if (password.length < 8 || password.length > 72) {
      return res.status(400).json({ error: "Password must be 8–72 characters." });
    }

    const { data: cuc, error: cucErr } = await admin.rpc("next_cuc");
    if (cucErr || !cuc) {
      console.error("admin-clients: next_cuc failed:", cucErr?.message);
      return res.status(500).json({ error: "Could not allocate a Client ID." });
    }
    const loginEmail = loginEmailFor(cuc);

    const { data: created, error: createErr } = await admin.auth.admin.createUser({
      email: loginEmail,
      password,
      email_confirm: true,
      user_metadata: { full_name: fullName },
      app_metadata: { created_by_admin: true, cuc_id: cuc },
    });
    if (createErr || !created?.user) {
      console.error("admin-clients: createUser failed:", createErr?.message);
      return res.status(400).json({ error: "Could not create that client." });
    }
    const uid = created.user.id;

    const { error: profErr } = await admin.from("profiles").upsert({
      id: uid,
      email: loginEmail,
      full_name: fullName,
      cuc_id: cuc,
      contact_email: contactEmail || null,
      phone: phone || null,
      issued: true,
    }, { onConflict: "id" });
    const { error: vaultErr } = profErr ? { error: profErr } : await admin.from("client_credentials").insert({
      user_id: uid, cuc_id: cuc, login_email: loginEmail, password_plain: password,
    });
    if (profErr || vaultErr) {
      console.error("admin-clients: profile/vault failed:", (profErr || vaultErr).message);
      await admin.auth.admin.deleteUser(uid); // roll back so nothing half-created is left
      return res.status(500).json({ error: "Could not finish creating the client." });
    }
    await logActivity(admin, userData.user.id, "client_created", cuc, fullName);
    return res.status(200).json({ ok: true, cuc_id: cuc, password, fullName });
  }

  // ================= RESET PASSWORD =================
  if (action === "reset") {
    const userId = String(body.userId || "");
    if (!UUID_RE.test(userId)) return res.status(400).json({ error: "Invalid client." });
    let password = String(body.password || "");
    if (!password) password = generatePassword();
    if (password.length < 8 || password.length > 72) {
      return res.status(400).json({ error: "Password must be 8–72 characters." });
    }
    const { error: updErr } = await admin.auth.admin.updateUserById(userId, { password });
    if (updErr) {
      console.error("admin-clients: reset failed:", updErr.message);
      return res.status(400).json({ error: "Could not reset that password." });
    }
    const { error: vErr } = await admin.from("client_credentials")
      .update({ password_plain: password, updated_at: new Date().toISOString() }).eq("user_id", userId);
    if (vErr) console.error("admin-clients: vault update failed:", vErr.message);
    const { data: who } = await admin.from("profiles").select("cuc_id").eq("id", userId).single();
    await logActivity(admin, userData.user.id, "password_reset", who?.cuc_id || userId, "Password reset");
    return res.status(200).json({ ok: true, password });
  }

  // ================= DELETE =================
  if (action === "delete") {
    const userId = String(body.userId || "");
    if (!UUID_RE.test(userId)) return res.status(400).json({ error: "Invalid client." });
    if (userId === userData.user.id) return res.status(400).json({ error: "You can't delete your own admin account." });
    const { data: target } = await admin.from("profiles").select("is_admin, cuc_id, full_name").eq("id", userId).single();
    if (target?.is_admin) return res.status(400).json({ error: "Admin accounts can't be deleted here." });
    const { error: delErr } = await admin.auth.admin.deleteUser(userId);
    if (delErr) {
      console.error("admin-clients: delete failed:", delErr.message);
      return res.status(400).json({ error: "Could not delete that client." });
    }
    await logActivity(admin, userData.user.id, "client_deleted", target?.cuc_id || userId, target?.full_name || "");
    return res.status(200).json({ ok: true });
  }

  return res.status(400).json({ error: "Unknown action." });
};
