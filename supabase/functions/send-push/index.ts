import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import webpush from "npm:web-push@3.6.7";

// Siunčia „push“ pranešimus į telefonus iš push_queue. Kviečiama kas minutę (pg_cron).
// VAPID raktai sugeneruojami pirmą kartą ir laikomi app_secrets (prieiga tik serveriui).
Deno.serve(async () => {
  const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const { data: rows } = await db.from("app_secrets").select("key,value").in("key", ["vapid_public", "vapid_private"]);
  let pub = rows?.find((r) => r.key === "vapid_public")?.value;
  let priv = rows?.find((r) => r.key === "vapid_private")?.value;
  if (!pub || !priv) {
    const k = webpush.generateVAPIDKeys();
    await db.from("app_secrets").upsert([{ key: "vapid_public", value: k.publicKey }, { key: "vapid_private", value: k.privateKey }]);
    pub = k.publicKey; priv = k.privateKey;
  }
  webpush.setVapidDetails("mailto:info@dropis.lt", pub, priv);

  const { data: items, error } = await db.rpc("claim_due_pushes", { p_limit: 50 });
  if (error) return new Response(JSON.stringify({ error: error.message }), { status: 500 });
  let sent = 0, failed = 0, removed = 0;
  for (const it of items ?? []) {
    const { data: subs } = await db.from("push_subscriptions").select("id,endpoint,p256dh,auth").eq("user_id", it.user_id);
    let ok = false, lastErr = "";
    for (const s of subs ?? []) {
      try {
        await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
          JSON.stringify({ title: it.title, body: it.body, url: it.url, tag: `dropis-${it.id}` }), { TTL: 3600 });
        ok = true;
      } catch (e: any) {
        lastErr = String(e?.statusCode ?? "") + " " + String(e?.body ?? e?.message ?? e).slice(0, 300);
        if (e?.statusCode === 404 || e?.statusCode === 410) { await db.from("push_subscriptions").delete().eq("id", s.id); removed++; }
      }
    }
    if (ok) sent++; else failed++;
    await db.from("push_queue").update({ status: ok ? "issiusta" : "klaida", error: ok ? null : lastErr || "nėra prenumeratų" }).eq("id", it.id);
  }
  return new Response(JSON.stringify({ sent, failed, removed }), { headers: { "Content-Type": "application/json" } });
});
