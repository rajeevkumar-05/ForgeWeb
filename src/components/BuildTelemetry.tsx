import { Activity, AlertTriangle, Wrench } from "lucide-react";
import type { BuildResponse } from "../lib/forgeweb-api";

const number = new Intl.NumberFormat("en-US");

/**
 * Real build telemetry from the server record: current stage, the provider/model
 * that handled the last call, measured token usage, repair attempts and the
 * actionable error. Nothing here is simulated or interpolated client-side.
 */
export function BuildTelemetry({ build }: { build: BuildResponse }) {
  const usage = build.usage;
  const repairs = build.repairs ?? [];
  const running = !["awaiting_confirmation", "completed", "failed", "needs_context"].includes(build.status);
  if (!usage?.calls && !repairs.length && !build.error && !running) return null;
  return (
    <div className="build-telemetry" aria-label="Build telemetry">
      {running && <p className="build-telemetry-stage" role="status"><Activity /> <strong>{build.status}</strong> {build.stageDetail}</p>}
      {usage && usage.calls > 0 && (
        <dl className="build-telemetry-usage">
          <div><dt>Last model</dt><dd>{usage.lastProvider} · {usage.lastModel}{usage.lastTask ? ` (${usage.lastTask})` : ""}</dd></div>
          <div><dt>Provider calls</dt><dd>{usage.calls}{usage.failedCalls ? ` (${usage.failedCalls} failed)` : ""}</dd></div>
          <div><dt>Tokens in / out</dt><dd>{number.format(usage.inputTokens)} / {number.format(usage.outputTokens)}{usage.thinkingTokens ? ` (incl. ${number.format(usage.thinkingTokens)} thinking)` : ""}</dd></div>
          <div><dt>Estimated cost</dt><dd>{usage.estimatedCostUsd === null ? "Unavailable for this model" : `$${usage.estimatedCostUsd.toFixed(4)}`}</dd></div>
        </dl>
      )}
      {repairs.length > 0 && (
        <ol className="build-telemetry-repairs" aria-label="Repair attempts">
          {repairs.map((repair) => (
            <li key={`${repair.attempt}-${repair.at}`} className={`is-${repair.status}`}>
              <Wrench /> Repair {repair.attempt}: {repair.check} — {repair.status === "repaired" ? `changed ${repair.modifiedFiles.join(", ")}` : repair.message}
            </li>
          ))}
        </ol>
      )}
      {build.error && (
        <div className="build-telemetry-error" role="alert">
          <AlertTriangle />
          <div>
            <strong>{build.error.code}</strong>
            <p>{build.error.message}</p>
            {build.error.action && <p className="build-telemetry-action">{build.error.action}</p>}
            {build.error.resumable === false && <p className="build-telemetry-action">Fix the configuration before resuming; retrying unchanged will fail the same way.</p>}
          </div>
        </div>
      )}
    </div>
  );
}
