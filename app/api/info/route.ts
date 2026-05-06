export const dynamic = "force-dynamic";

const PORTS = ["8080", "8081"] as const;

type Info = { model: string | null };
type InfoResponse = Record<(typeof PORTS)[number], Info>;

async function fetchModel(port: string): Promise<string | null> {
  try {
    const r = await fetch(`http://localhost:${port}/v1/models`, {
      signal: AbortSignal.timeout(2000),
    });
    if (!r.ok) return null;
    const j = await r.json();
    const id =
      j?.data?.[0]?.id ?? j?.models?.[0]?.name ?? j?.models?.[0]?.model ?? null;
    return typeof id === "string" ? id : null;
  } catch {
    return null;
  }
}

export async function GET() {
  const entries = await Promise.all(
    PORTS.map(async (p) => [p, { model: await fetchModel(p) }] as const),
  );
  const out = Object.fromEntries(entries) as InfoResponse;
  return Response.json(out);
}
