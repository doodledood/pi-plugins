// Minimal Pi extension loaded only by headless triage calls when `triage.serviceTier` is set.
export default function serviceTierExtension(pi) {
  const tier = (process.env.PI_SERVICE_TIER || "").trim();
  if (!tier) return;
  pi.on("before_provider_request", (event, ctx) => {
    const modelId = String(ctx?.model?.id || "");
    const provider = String(ctx?.model?.provider || "");
    const isOpenAi = provider === "openai" || modelId.startsWith("openai/");
    if (!isOpenAi) return undefined;
    if (!event?.payload || typeof event.payload !== "object" || Array.isArray(event.payload)) return undefined;
    return { ...event.payload, service_tier: tier };
  });
}
