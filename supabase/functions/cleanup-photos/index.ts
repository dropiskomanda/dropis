import { createClient } from "npm:@supabase/supabase-js@2";

// Kasdien ištrina skelbimų nuotraukas, kurių nebenaudoja joks skelbimas. Ką trinti, sprendžia tik duomenų bazė.
Deno.serve(async () => {
  const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const { data, error } = await db.rpc("orphan_offer_photos");
  if (error) return Response.json({ error: "nepavyko" }, { status: 500 });
  const names = (data ?? []) as string[];
  let removed = 0;
  for (let i = 0; i < names.length; i += 100) {
    const r = await db.storage.from("offer-photos").remove(names.slice(i, i + 100));
    if (r.error) return Response.json({ error: "nepavyko", removed }, { status: 500 });
    removed += r.data?.length ?? 0;
  }
  return Response.json({ removed });
});
