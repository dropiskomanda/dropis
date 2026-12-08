// Išmoka įmonei taip, kad Dropis niekada neliktų minuse.
// Dropis uždarbis nuo įmonės = Σ(fee − tikras Stripe mokestis) už dar neatsiskaitytus užsakymus.
// Išmokos kaina = 0,10 € + 0,25 % (+ 2 €, jei tai pirma išmoka šį mėnesį).
// Automatinė mėnesio išmoka daroma tik tada, kai uždarbio užtenka – kitaip pinigai perkeliami į kitą mėnesį.
// „Išsiimti dabar“: jei uždarbio neužtenka, įmonė mato mokestį ir pati sutinka (trūkumas grąžinamas iš paskutinių pervedimų).
import { stripe } from "./stripe.ts";

export async function stripeFeeOf(pi: string) {
  const p = await stripe(`payment_intents/${pi}?expand[]=latest_charge.balance_transaction`);
  const bt = p.latest_charge?.balance_transaction;
  return { fee: bt ? bt.fee / 100 : null, charge: p.latest_charge?.id ?? p.latest_charge };
}

export async function payoutSeller(db: any, p: { id: string; stripe_account_id: string; last_payout_month: string | null }, month: string, label: string, mode: { auto?: boolean; accept?: boolean } = {}) {
  const b = await stripe("balance", undefined, { account: p.stripe_account_id });
  const avail = (b.available ?? []).filter((x: any) => x.currency === "eur").reduce((t: number, x: any) => t + x.amount, 0) / 100;
  if (avail <= 0) return { amount: 0, cost: 0 };
  const { data: rs } = await db.from("reservations").select("id,fee,stripe_fee,transfer_id,created_at")
    .eq("seller_id", p.id).eq("settled", false).not("transfer_id", "is", null).order("id", { ascending: false });
  const margin = (rs ?? []).reduce((t: number, r: any) => t + Number(r.fee ?? 0) - Number(r.stripe_fee ?? 0.4), 0);
  const fixed = (p.last_payout_month === month ? 0 : 2) + 0.10;
  const r2 = (n: number) => Math.round(n * 100) / 100;
  let cost = r2(Math.max(0, fixed + avail * 0.0025 - margin));
  if (cost >= avail) return { amount: 0, cost: 0, skipped: true };
  if (cost > 0 && mode.auto) return { amount: 0, cost, skipped: true };
  if (cost > 0 && !mode.accept) return { amount: 0, cost, needConfirm: true, net: r2(avail - cost) };
  // Trūkumą paimame iš paskutinių pervedimų įmonei
  let left = Math.round(cost * 100);
  for (const r of rs ?? []) {
    if (left <= 0) break;
    const t = await stripe(`transfers/${r.transfer_id}`);
    const can = t.amount - t.amount_reversed;
    const take = Math.min(can, left);
    if (take > 0) {
      await stripe(`transfers/${r.transfer_id}/reversals`, { amount: take, description: "Dropis pervedimo mokestis" }, { idem: `rev-${r.id}-${month}-${take}` });
      left -= take;
    }
  }
  if (left > 0) cost = r2(cost - left / 100);
  const amount = r2(avail - cost);
  const po = await stripe("payouts", { amount: Math.round(amount * 100), currency: "eur", description: label },
    { account: p.stripe_account_id, idem: `payout-${p.id}-${month}-${Math.round(amount * 100)}` });
  const ids = (rs ?? []).map((r: any) => r.id);
  if (ids.length) await db.from("reservations").update({ settled: true }).in("id", ids);
  await db.from("profiles").update({ last_payout_month: month }).eq("id", p.id);
  return { amount, cost, arrival: po.arrival_date };
}

export const ltMonth = () => {
  const lt = new Date(new Date().toLocaleString("en-US", { timeZone: "Europe/Vilnius" }));
  return { lt, month: `${lt.getFullYear()}-${String(lt.getMonth() + 1).padStart(2, "0")}` };
};
