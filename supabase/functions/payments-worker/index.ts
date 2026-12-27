import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { stripe, accountReadyById } from "./stripe.ts";
import { stripeFeeOf } from "./payouts.ts";

async function capture(piId: string, resId: number) {
  const pi = await stripe(`payment_intents/${piId}`);
  if (pi.status === "requires_capture") await stripe(`payment_intents/${piId}/capture`, {}, { idem: `capture-${resId}` });
  else if (pi.status !== "succeeded") throw new Error(`Mokėjimo būsena: ${pi.status}`);
}

// Kviečiama kas minutę (pg_cron). Apdoroja tik tai, kas jau yra duomenų bazėje:
// neapmokėtas rezervacijas, pervedimus įmonėms, grąžinimus pirkėjams, įmonių paskyrų būseną.
Deno.serve(async () => {
  if (!Deno.env.get("STRIPE_SECRET_KEY")) return new Response(JSON.stringify({ skipped: "no key" }));
  const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const out = { confirmed: 0, released: 0, captured: 0, transfers: 0, refunds: 0, errors: 0, accounts: 0 };
  const now = Date.now();

  // 1) Neapmokėtos rezervacijos
  const { data: pend } = await db.from("reservations").select("id,checkout_session,created_at")
    .eq("status", "laukia_mokejimo").lt("created_at", new Date(now - 60_000).toISOString()).limit(30);
  for (const r of pend ?? []) {
    try {
      const age = now - new Date(r.created_at).getTime();
      if (!r.checkout_session) { if (age > 5 * 60_000) { await db.rpc("payment_expired", { p_id: r.id }); out.released++; } continue; }
      const s = await stripe(`checkout/sessions/${r.checkout_session}`);
      if (s.status === "complete") { await db.rpc("payment_confirmed", { p_id: r.id, p_pi: s.payment_intent }); out.confirmed++; }
      else if (s.status === "expired") { await db.rpc("payment_expired", { p_id: r.id }); out.released++; }
      else if (age > 5 * 60_000 && s.status === "open") {
        await stripe(`checkout/sessions/${r.checkout_session}/expire`, {});
        await db.rpc("payment_expired", { p_id: r.id }); out.released++;
      }
    } catch (_) { out.errors++; }
  }


  // 1b) Galutinis nuskaičiavimas: kai atšaukti nebegalima (likus 2 val. iki atsiėmimo) arba užsakymas jau užbaigtas
  const { data: unc } = await db.from("reservations").select("id,status,payment_intent,offer_id")
    .eq("pay_status", "apmoketa").is("captured_at", null).not("payment_intent", "is", null).limit(30);
  for (const r of unc ?? []) {
    try {
      if (r.status === "atsaukta") continue;
      const { data: o } = await db.from("offers").select("pickup_start").eq("id", r.offer_id).single();
      const due = r.status !== "rezervuota" || !o || new Date(o.pickup_start).getTime() - 2 * 3600_000 <= now;
      if (!due) continue;
      await capture(r.payment_intent, r.id);
      await db.from("reservations").update({ captured_at: new Date().toISOString() }).eq("id", r.id);
      out.captured++;
    } catch (_) { out.errors++; }
  }

  // 2) Pervedimai ir grąžinimai
  const { data: jobs } = await db.from("payment_jobs").select("*").eq("status", "laukia").lt("attempts", 6).order("id").limit(20);
  for (const j of jobs ?? []) {
    const { data: r } = await db.from("reservations").select("*").eq("id", j.reservation_id).single();
    const run = `${j.round ?? 0}-${j.attempts}`; // naujas bandymas – naujas raktas, kad Stripe negrąžintų senos klaidos
    try {
      if (!r?.payment_intent) throw new Error("Nėra mokėjimo");
      if (j.kind === "transfer") {
        const { data: rj } = await db.from("payment_jobs").select("id").eq("reservation_id", r.id).eq("kind", "refund").maybeSingle();
        if (!rj) {
          const { data: seller } = await db.from("profiles").select("stripe_account_id").eq("id", r.seller_id).single();
          if (!seller?.stripe_account_id) throw new Error("Įmonė neprijungusi išmokų");
          if (!r.captured_at) { await capture(r.payment_intent, r.id); await db.from("reservations").update({ captured_at: new Date().toISOString() }).eq("id", r.id); }
          const sf = await stripeFeeOf(r.payment_intent);
          const cents = Math.round((Number(r.amount) - Number(r.fee ?? 0)) * 100);
          const old = await stripe(`transfers?transfer_group=res_${r.id}&limit=1`);
          const t = old.data?.[0] ?? await stripe("transfers", {
            amount: cents, currency: "eur", destination: seller.stripe_account_id,
            source_transaction: sf.charge, transfer_group: `res_${r.id}`,
            description: `Dropis užsakymas ${r.code}`, metadata: { reservation_id: r.id },
          }, { idem: `transfer-${r.id}-${run}` });
          await db.from("reservations").update({ pay_status: "pervesta", transfer_id: t.id, stripe_fee: sf.fee, pay_error: null }).eq("id", r.id);
          out.transfers++;
        }
      } else {
        const pi = await stripe(`payment_intents/${r.payment_intent}`);
        let refundId: string | null = null, fee: number | null = null, covered = 0;
        if (pi.status === "requires_capture") {
          // Pinigai dar tik užblokuoti – nuimame blokavimą: pirkėjas atgauna viską, Stripe mokesčio nėra
          await stripe(`payment_intents/${r.payment_intent}/cancel`, { cancellation_reason: "requested_by_customer" }, { idem: `cancel-${r.id}-${run}` });
        } else if (pi.status !== "canceled") {
          // Jei įmonei jau pervesta – pirma atsiimame iš jos piniginės, tik tada grąžiname pirkėjui
          const tr = await stripe(`transfers?transfer_group=res_${r.id}&limit=10`);
          for (const t of tr.data ?? []) {
            const rest = t.amount - (t.amount_reversed ?? 0);
            if (rest <= 0) continue;
            try { await stripe(`transfers/${t.id}/reversals`, { amount: rest, metadata: { reservation_id: r.id } }, { idem: `reversal-${t.id}-${run}` }); }
            catch (e) {
              if (!j.force) throw Object.assign(new Error(`Nepavyko atsiimti iš įmonės: ${(e as Error).message}`), { final: true });
              covered += rest / 100;
            }
          }
          fee = (await stripeFeeOf(r.payment_intent)).fee;
          const done = await stripe(`refunds?payment_intent=${r.payment_intent}&limit=1`);
          const rf = done.data?.find((x: any) => x.status !== "failed" && x.status !== "canceled")
            ?? await stripe("refunds", { payment_intent: r.payment_intent, metadata: { reservation_id: r.id } }, { idem: `refund-${r.id}-${run}` });
          refundId = rf.id;
        }
        const { error } = await db.rpc("refund_done", { p_id: r.id, p_refund: refundId, p_fee: fee, p_covered: covered });
        if (error) throw new Error(error.message);
        out.refunds++;
      }
      await db.from("payment_jobs").update({ status: "atlikta", attempts: j.attempts + 1, error: null }).eq("id", j.id);
    } catch (e) {
      out.errors++;
      const msg = String((e as Error).message).slice(0, 500);
      const failed = (e as any).final || j.attempts + 1 >= 6;
      await db.from("payment_jobs").update({ attempts: j.attempts + 1, error: msg, status: failed ? "klaida" : "laukia" }).eq("id", j.id);
      // jau įmonei pervesto užsakymo būsena lieka „pervesta“, kol grąžinimas tikrai pavyksta
      if (failed && r && r.pay_status !== "pervesta") await db.from("reservations").update({ pay_status: "klaida", pay_error: msg }).eq("id", r.id);
    }
  }

  // 3) Įmonių, kurios dar baigia registraciją, būsena
  const { data: accs } = await db.from("profiles").select("id,stripe_account_id").not("stripe_account_id", "is", null).eq("stripe_ready", false).limit(10);
  for (const p of accs ?? []) {
    try {
      const { ready } = await accountReadyById(p.stripe_account_id);
      if (ready) { await db.from("profiles").update({ stripe_ready: true }).eq("id", p.id); out.accounts++; }
    } catch (_) { out.errors++; }
  }

  return new Response(JSON.stringify(out), { headers: { "Content-Type": "application/json" } });
});
