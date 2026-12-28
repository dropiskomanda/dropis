import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { stripe, stripe2, SITE, accountReadyById } from "./stripe.ts";
import { payoutSeller, ltMonth } from "./payouts.ts";

// Naudotojo veiksmai su mokėjimais: apmokėjimo pradžia, patvirtinimas, įmonės išmokų prijungimas.
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...cors, "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const url = Deno.env.get("SUPABASE_URL")!;
  const auth = req.headers.get("Authorization") ?? "";
  const userDb = createClient(url, Deno.env.get("SUPABASE_ANON_KEY")!, { global: { headers: { Authorization: auth } } });
  const admin = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const { data: { user } } = await userDb.auth.getUser();
  if (!user) return json({ error: "Reikia prisijungti" }, 401);
  let body: any = {};
  try { body = await req.json(); } catch (_) { /* tuščias */ }
  const action = body.action;

  try {
    if (action === "start") {
      const { data: r, error } = await userDb.rpc("reserve_offer_pay", { p_offer_id: Number(body.offer_id), p_qty: Math.max(1, Math.min(10, Math.floor(Number(body.qty) || 1))) });
      if (error) return json({ error: error.message }, 400);
      // Grąžiname į tą patį adresą, iš kurio pirkėjas atėjo – kitu adresu jis būtų neprisijungęs
      const org = req.headers.get("Origin") ?? "";
      const back = ["https://dropis.lt", "https://www.dropis.lt", "https://dropis.vercel.app"].includes(org) ? org : SITE;
      try {
        const { data: o } = await admin.from("offers").select("title,business_name").eq("id", r.offer_id).single();
        const s = await stripe("checkout/sessions", {
          mode: "payment",
          locale: "lt",
          customer_email: user.email,
          expires_at: Math.floor(Date.now() / 1000) + 31 * 60,
          success_url: `${back}/#rezervacijos?mok=${r.id}`,
          cancel_url: `${back}/#pasiulymas?id=${r.offer_id}&mok=atsaukta&r=${r.id}`,
          line_items: [{ quantity: Number(r.qty ?? 1), price_data: { currency: "eur", unit_amount: Math.round(Number(r.item_price ?? (Number(r.amount) - Number(r.buyer_fee ?? 0))) * 100 / Number(r.qty ?? 1)),
            product_data: { name: `${o?.title ?? "Pasiūlymas"} – ${o?.business_name ?? ""}`.slice(0, 250), description: `Užsakymo kodas ${r.code}` } } }]
            .concat(Number(r.buyer_fee) > 0 ? [{ quantity: 1, price_data: { currency: "eur", unit_amount: Math.round(Number(r.buyer_fee) * 100),
              product_data: { name: "Dropis mokestis", description: "Padengia išlaidas, leidžiančias saugiai ir sklandžiai naudotis Dropis" } } }] : []),
          metadata: { reservation_id: r.id },
          payment_intent_data: { capture_method: "manual", metadata: { reservation_id: r.id }, transfer_group: `res_${r.id}` },
        }, { idem: `checkout-${r.id}-${r.created_at}` });
        await admin.from("reservations").update({ checkout_session: s.id, checkout_url: s.url }).eq("id", r.id);
        return json({ url: s.url, reservation_id: r.id });
      } catch (e) {
        await admin.rpc("payment_expired", { p_id: r.id });
        return json({ error: String((e as Error).message) }, 400);
      }
    }

    if (action === "confirm") {
      const { data: r } = await admin.from("reservations").select("*").eq("id", Number(body.reservation_id)).eq("buyer_id", user.id).maybeSingle();
      if (!r) return json({ error: "Rezervacija nerasta" }, 404);
      if (r.status !== "laukia_mokejimo") return json({ status: r.status });
      if (!r.checkout_session) return json({ status: r.status });
      const s = await stripe(`checkout/sessions/${r.checkout_session}`);
      if (s.status === "complete") {
        await admin.rpc("payment_confirmed", { p_id: r.id, p_pi: s.payment_intent });
        return json({ status: "rezervuota" });
      }
      if (s.status === "expired") { await admin.rpc("payment_expired", { p_id: r.id }); return json({ status: "nebegalioja" }); }
      return json({ status: "laukia_mokejimo", url: s.url });
    }

    // ---- Įmonės išmokos (Stripe Connect Express) ----
    const { data: p } = await admin.from("profiles").select("id,role,is_admin,email,stripe_account_id,stripe_ready,business,last_payout_month").eq("id", user.id).single();
    if (!p || (p.role !== "pardavejas" && !p.is_admin)) return json({ error: "Tik įmonėms" }, 403);

    if (action === "onboard") {
      let acct = p.stripe_account_id;
      if (!acct) {
        const a = await stripe2("core/accounts", {
          display_name: p.business ?? undefined,
          contact_email: p.email ?? user.email,
          identity: { country: "LT" },
          dashboard: "express",
          defaults: { currency: "eur", locales: ["lt-LT"], responsibilities: { fees_collector: "application", losses_collector: "application" } },
          configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { requested: true } } } } },
          metadata: { user_id: user.id },
        }, { idem: `acct-v2b-${user.id}` });
        acct = a.id;
        await admin.from("profiles").update({ stripe_account_id: acct }).eq("id", user.id);
      }
      const link = await stripe2("core/account_links", {
        account: acct,
        use_case: { type: "account_onboarding", account_onboarding: {
          refresh_url: `${SITE}/#verslas?stripe=retry`, return_url: `${SITE}/#verslas?stripe=done` } },
      });
      return json({ url: link.url });
    }

    if (action === "status") {
      if (!p.stripe_account_id) return json({ has: false, ready: false });
      const { ready, submitted } = await accountReadyById(p.stripe_account_id);
      if (ready !== p.stripe_ready) await admin.from("profiles").update({ stripe_ready: ready }).eq("id", user.id);
      if (!ready) return json({ has: true, ready, submitted });
      let schedule_error: string | null = null;
      try {
        const a1 = await stripe(`accounts/${p.stripe_account_id}`);
        if (a1.settings?.payouts?.schedule?.interval !== "manual")
          await stripe(`accounts/${p.stripe_account_id}`, { settings: { payouts: { schedule: { interval: "manual" } } } });
      } catch (e) { schedule_error = String((e as Error).message); }
      const b = await stripe("balance", undefined, { account: p.stripe_account_id });
      const sum = (arr: any[]) => (arr ?? []).filter((x) => x.currency === "eur").reduce((t, x) => t + x.amount, 0) / 100;
      return json({ has: true, ready, submitted: true, available: sum(b.available), pending: sum(b.pending), schedule_error });
    }

    if (action === "payout") {
      if (!p.stripe_account_id || !p.stripe_ready) return json({ error: "Išmokos dar neprijungtos" }, 400);
      const { month } = ltMonth();
      const r: any = await payoutSeller(admin, p as any, month, "Dropis išmoka");
      if (!r.amount) return json({ error: "Šiuo metu nėra pinigų, kuriuos galima išsiimti. Nauji pinigai būna paruošti po kelių dienų." }, 400);
      return json({ ok: true, amount: r.amount });
    }

    if (action === "history") {
      const { data: rs } = await admin.from("reservations").select("id,code,qty,amount,fee,item_price,pay_status,paid_at,created_at,offer_id,offers(title)")
        .eq("seller_id", p.id).in("pay_status", ["pervesta", "apmoketa"]).order("id", { ascending: false }).limit(50);
      const sales = (rs ?? []).map((r: any) => ({ code: r.code, title: r.offers?.title ? (r.offers.title + (Number(r.qty) > 1 ? ` × ${r.qty}` : "")) : null, at: r.paid_at ?? r.created_at,
        amount: Math.round((Number(r.amount) - Number(r.fee ?? 0)) * 100) / 100, done: r.pay_status === "pervesta" }));
      let payouts: any[] = [];
      if (p.stripe_account_id) {
        try {
          const po = await stripe("payouts?limit=30", undefined, { account: p.stripe_account_id });
          payouts = (po.data ?? []).map((x: any) => ({ amount: x.amount / 100, status: x.status, at: new Date(x.created * 1000).toISOString() }));
        } catch (_) { /* nėra išmokų */ }
      }
      return json({ sales, payouts });
    }

    if (action === "dashboard") {
      if (!p.stripe_account_id) return json({ error: "Išmokos dar neprijungtos" }, 400);
      const l = await stripe(`accounts/${p.stripe_account_id}/login_links`, {});
      return json({ url: l.url });
    }

    return json({ error: "Nežinomas veiksmas" }, 400);
  } catch (e) {
    return json({ error: String((e as Error).message) }, 400);
  }
});
