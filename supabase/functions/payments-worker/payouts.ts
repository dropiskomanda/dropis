import { stripe } from "./stripe.ts";

export async function stripeFeeOf(pi: string) {
  const p = await stripe(`payment_intents/${pi}?expand[]=latest_charge.balance_transaction`);
  const bt = p.latest_charge?.balance_transaction;
  return { fee: bt ? bt.fee / 100 : null, charge: p.latest_charge?.id ?? p.latest_charge };
}

// Įmonė išsiima visą piniginėje esančią (jau paruoštą) sumą – be jokių papildomų atskaitymų.
export async function payoutSeller(db: any, p: { id: string; stripe_account_id: string }, month: string, label: string) {
  const b = await stripe("balance", undefined, { account: p.stripe_account_id });
  const cents = (b.available ?? []).filter((x: any) => x.currency === "eur").reduce((t: number, x: any) => t + x.amount, 0);
  if (cents <= 0) return { amount: 0 };
  const po = await stripe("payouts", { amount: cents, currency: "eur", description: label },
    { account: p.stripe_account_id, idem: `payout-${p.id}-${cents}-${new Date().toISOString().slice(0, 16)}` });
  await db.from("reservations").update({ settled: true }).eq("seller_id", p.id).eq("settled", false).not("transfer_id", "is", null);
  await db.from("profiles").update({ last_payout_month: month }).eq("id", p.id);
  return { amount: cents / 100, arrival: po.arrival_date };
}

export const ltMonth = () => {
  const lt = new Date(new Date().toLocaleString("en-US", { timeZone: "Europe/Vilnius" }));
  return { lt, month: `${lt.getFullYear()}-${String(lt.getMonth() + 1).padStart(2, "0")}` };
};
