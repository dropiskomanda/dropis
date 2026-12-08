import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { stripe, accountReady } from "./stripe.ts";
import { payoutSeller, ltMonth, stripeFeeOf } from "./payouts.ts";

// Kviečiama kas minutę (pg_cron). Apdoroja tik tai, kas jau yra duomenų bazėje:
// neapmokėtas rezervacijas, pervedimus įmonėms, grąžinimus pirkėjams, įmonių paskyrų būseną.
Deno.serve(async () => {
  if (!Deno.env.get("STRIPE_SECRET_KEY")) return new Response(JSON.stringify({ skipped: "no key" }));
  const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const out = { confirmed: 0, released: 0, transfers: 0, refunds: 0, errors: 0, accounts: 0, payouts: 0 };
  const now = Date.now();

  // 1) Neapmokėtos rezervacijos
  const { data: pend } = await db.from("reservations").select("id,checkout_session,created_at")
    .eq("status", "laukia_mokejimo").lt("created_at", new Date(now - 60_000).toISOString()).limit(30);
  for (const r of pend ?? []) {
    try {
      const age = now - new Date(r.created_at).getTime();
      if (!r.checkout_session) { if (age > 10 * 60_000) { await db.rpc("payment_expired", { p_id: r.id }); out.released++; } continue; }
      const s = await stripe(`checkout/sessions/${r.checkout_session}`);
      if (s.status === "complete" && s.payment_status === "paid") { await db.rpc("payment_confirmed", { p_id: r.id, p_pi: s.payment_intent }); out.confirmed++; }
      else if (s.status === "expired") { await db.rpc("payment_expired", { p_id: r.id }); out.released++; }
      else if (age > 40 * 60_000 && s.status === "open") {
        await stripe(`checkout/sessions/${r.checkout_session}/expire`, {});
        await db.rpc("payment_expired", { p_id: r.id }); out.released++;
      }
    } catch (_) { out.errors++; }
  }

  // 2) Pervedimai ir grąžinimai
  const { data: jobs } = await db.from("payment_jobs").select("*").eq("status", "laukia").lt("attempts", 6).order("id").limit(20);
  for (const j of jobs ?? []) {
    const { data: r } = await db.from("reservations").select("*").eq("id", j.reservation_id).single();
    try {
      if (!r?.payment_intent) throw new Error("Nėra mokėjimo");
      if (j.kind === "transfer") {
        const { data: seller } = await db.from("profiles").select("stripe_account_id").eq("id", r.seller_id).single();
        if (!seller?.stripe_account_id) throw new Error("Įmonė neprijungusi išmokų");
        const sf = await stripeFeeOf(r.payment_intent);
        const cents = Math.round((Number(r.amount) - Number(r.fee ?? 0)) * 100);
        const t = await stripe("transfers", {
          amount: cents, currency: "eur", destination: seller.stripe_account_id,
          source_transaction: sf.charge, transfer_group: `res_${r.id}`,
          description: `Dropis užsakymas ${r.code}`, metadata: { reservation_id: r.id },
        }, { idem: `transfer-${r.id}` });
        await db.from("reservations").update({ pay_status: "pervesta", transfer_id: t.id, stripe_fee: sf.fee, pay_error: null }).eq("id", r.id);
        out.transfers++;
      } else {
        const sf = await stripeFeeOf(r.payment_intent);
        const total = Math.round(Number(r.amount) * 100), keep = Math.round((sf.fee ?? 0) * 100);
        const rf = await stripe("refunds", { payment_intent: r.payment_intent, amount: Math.max(total - keep, 0), metadata: { reservation_id: r.id } }, { idem: `refund-${r.id}` });
        await db.from("reservations").update({ pay_status: "grazinta", refund_id: rf.id, stripe_fee: sf.fee, pay_error: null }).eq("id", r.id);
        out.refunds++;
      }
      await db.from("payment_jobs").update({ status: "atlikta", attempts: j.attempts + 1, error: null }).eq("id", j.id);
    } catch (e) {
      out.errors++;
      const msg = String((e as Error).message).slice(0, 500);
      const failed = j.attempts + 1 >= 6;
      await db.from("payment_jobs").update({ attempts: j.attempts + 1, error: msg, status: failed ? "klaida" : "laukia" }).eq("id", j.id);
      if (failed && r) await db.from("reservations").update({ pay_status: "klaida", pay_error: msg }).eq("id", r.id);
    }
  }

  // 3) Įmonių, kurios dar baigia registraciją, būsena
  const { data: accs } = await db.from("profiles").select("id,stripe_account_id").not("stripe_account_id", "is", null).eq("stripe_ready", false).limit(10);
  for (const p of accs ?? []) {
    try {
      const a = await stripe(`accounts/${p.stripe_account_id}`);
      if (accountReady(a)) { await db.from("profiles").update({ stripe_ready: true }).eq("id", p.id); out.accounts++; }
    } catch (_) { out.errors++; }
  }

  // 4) Mėnesio išmokos įmonėms: kiekvieno mėnesio 1 d. nuo 9 val. (Vilniaus laiku)
  const { lt, month } = ltMonth();
  if (lt.getDate() === 1 && lt.getHours() >= 9) {
    const { data: sellers } = await db.from("profiles").select("id,stripe_account_id,last_payout_month,last_auto_payout")
      .eq("stripe_ready", true).not("stripe_account_id", "is", null).or(`last_auto_payout.is.null,last_auto_payout.neq.${month}`).limit(5);
    for (const p of sellers ?? []) {
      try {
        const r = await payoutSeller(db, p as any, month, `Dropis išmoka ${month}`, { auto: true });
        if (r.amount) out.payouts++;
        await db.from("profiles").update({ last_auto_payout: month }).eq("id", p.id);
      } catch (_) { out.errors++; }
    }
  }

  return new Response(JSON.stringify(out), { headers: { "Content-Type": "application/json" } });
});
