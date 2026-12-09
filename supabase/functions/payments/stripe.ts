// Mažas Stripe REST klientas be papildomų bibliotekų.
export const SITE = Deno.env.get("SITE_URL") ?? "https://dropis.vercel.app";

function flatten(obj: Record<string, unknown>, prefix = "", out: [string, string][] = []): [string, string][] {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === "object" && !Array.isArray(v)) flatten(v as Record<string, unknown>, key, out);
    else if (Array.isArray(v)) v.forEach((item, i) => {
      if (typeof item === "object") flatten(item as Record<string, unknown>, `${key}[${i}]`, out);
      else out.push([`${key}[${i}]`, String(item)]);
    });
    else out.push([key, String(v)]);
  }
  return out;
}

export async function stripe(path: string, params?: Record<string, unknown>, opts: { method?: string; idem?: string; account?: string } = {}) {
  const key = Deno.env.get("STRIPE_SECRET_KEY");
  if (!key) throw new Error("Mokėjimai dar nesukonfigūruoti (trūksta STRIPE_SECRET_KEY)");
  const method = opts.method ?? (params ? "POST" : "GET");
  const headers: Record<string, string> = { Authorization: `Bearer ${key}` };
  let body: string | undefined;
  if (method !== "GET" && params) {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams(flatten(params)).toString();
  }
  if (opts.idem) headers["Idempotency-Key"] = opts.idem;
  if (opts.account) headers["Stripe-Account"] = opts.account;
  const res = await fetch(`https://api.stripe.com/v1/${path}`, { method, headers, body });
  const json = await res.json();
  if (!res.ok) throw new Error(json?.error?.message ?? `Stripe klaida ${res.status}`);
  return json;
}

export const accountReady = (a: any) =>
  !!(a && a.details_submitted && a.payouts_enabled && a.capabilities?.transfers === "active");

// Stripe API v2 (JSON) – naujos įmonių paskyros (Accounts v2)
export const V2_VERSION = "2026-11-18.endive";
export async function stripe2(path: string, body?: Record<string, unknown>, opts: { method?: string; idem?: string } = {}) {
  const key = Deno.env.get("STRIPE_SECRET_KEY");
  if (!key) throw new Error("Mokėjimai dar nesukonfigūruoti (trūksta STRIPE_SECRET_KEY)");
  const method = opts.method ?? (body ? "POST" : "GET");
  const headers: Record<string, string> = { Authorization: `Bearer ${key}`, "Stripe-Version": V2_VERSION };
  if (body) headers["Content-Type"] = "application/json";
  if (opts.idem) headers["Idempotency-Key"] = opts.idem;
  const res = await fetch(`https://api.stripe.com/v2/${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const json = await res.json();
  if (!res.ok) throw new Error(json?.error?.message ?? `Stripe klaida ${res.status}`);
  return json;
}

// v2 paskyra paruošta, kai gali gauti pervedimus ir išmokas
export async function accountReadyById(id: string) {
  const a = await stripe2(`core/accounts/${id}?include=configuration.recipient&include=requirements`);
  const sb = a?.configuration?.recipient?.capabilities?.stripe_balance ?? {};
  const ready = sb?.stripe_transfers?.status === "active" && (sb?.payouts ? sb.payouts.status === "active" : true);
  const due = (a?.requirements?.entries ?? []).filter((e: any) => e?.minimum_deadline?.status === "currently_due" || e?.minimum_deadline?.status === "past_due").length;
  return { ready, submitted: due === 0, raw: a };
}
