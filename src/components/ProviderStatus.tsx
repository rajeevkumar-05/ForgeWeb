import { useEffect, useState } from "react";
import { getHealth, type ServerHealth } from "../lib/forgeweb-api";

/**
 * Generation configuration as reported by the server's /api/health: active
 * provider and model, provider availability (open circuits), queue usage and
 * configuration warnings. Polled slowly; no secrets are ever returned.
 */
export function ProviderStatus({ refreshKey = 0 }: { refreshKey?: number }) {
  const [health, setHealth] = useState<ServerHealth | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    const load = () => getHealth().then((value) => { if (active) { setHealth(value); setError(""); } }, (reason: Error) => { if (active) setError(reason.message); });
    void load();
    const timer = window.setInterval(load, 15_000);
    return () => { active = false; window.clearInterval(timer); };
  }, [refreshKey]);
  if (error) return <p className="provider-status is-error" role="status">Control plane unavailable: {error}</p>;
  if (!health) return null;
  const generation = health.generation;
  const paused = (generation.health ?? []).filter((item) => !item.available);
  const configurationError = generation.configurationError ?? health.configuration?.error;
  if (configurationError) return <p className="provider-status is-error" role="alert">AI generation is not configured: {configurationError}</p>;
  return (
    <div className="provider-status" role="status" aria-label="Generation provider status">
      <span className={`provider-status-dot ${generation.configured ? (paused.length ? "is-warning" : "is-ok") : "is-off"}`} />
      <span>{generation.configured ? `${generation.provider} · ${generation.model}` : "AI off: built-in CRUD builder"}</span>
      {typeof generation.activeBuilds === "number" && <span className="provider-status-queue">{generation.activeBuilds}/{generation.maxConcurrentBuilds} generating</span>}
      {paused.map((item) => <span key={`${item.id}-${item.model}`} className="provider-status-paused">{item.id} paused until {new Date(item.pausedUntil!).toLocaleTimeString()}</span>)}
      {health.configuration?.warnings.map((warning) => <span key={warning} className="provider-status-warning">{warning}</span>)}
    </div>
  );
}
