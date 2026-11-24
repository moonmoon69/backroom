import { useState } from "react";
import { api, useProviders } from "../api.ts";
import type { ProviderInfo, UsageWindow } from "../types.ts";
import { usageRows } from "../usageFamilies.ts";
import { meterTone, resetsIn, timeOf, usageReset } from "./deskFormat.ts";
import { Dialog } from "./Dialog.tsx";

/**
 * Tiny usage meter: "Weekly 61%" with the reset time as a tooltip. A reading from before the reset shows no share.
 * `shown` is a shorter label for the meter in a family's row; the tooltip keeps the whole one.
 */
export function UsageMeter({ window, checkedAt, shown }: { window: UsageWindow; checkedAt: string | null; shown?: string }) {
  const wasReset = usageReset(window.resetsAt, checkedAt);
  const percent = wasReset ? null : window.usedPercent;
  const tone = percent === null ? "unknown" : meterTone(percent);
  const reset = resetsIn(window.resetsAt);
  const title = wasReset
    ? `${window.label} reset at ${timeOf(window.resetsAt)} · checking again`
    : `${window.label} ${percent === null ? "unknown" : `${Math.round(percent)}% used`}${reset ? ` · ${reset}` : ""}`;
  return (
    <span className={`usage-meter meter-${tone}`} title={title} role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent ?? undefined} aria-label={title}>
      <span className="usage-label mono">{shown ?? window.label}</span>
      <span className="meter-bar">
        <span className="meter-fill" style={{ width: `${Math.max(0, Math.min(100, percent ?? 0))}%` }} />
      </span>
      <span className="usage-pct mono">{percent === null ? "—" : `${Math.round(percent)}%`}</span>
    </span>
  );
}

/** A provider's meters, a family of windows on one row (usageFamilies.ts): the picker's header and Settings → Providers. */
export function UsageMeters({ provider }: { provider: ProviderInfo }) {
  return (
    <>
      {usageRows(provider.usageWindows).map((row) =>
        row.kind === "window" ? (
          <UsageMeter key={row.window.id} window={row.window} checkedAt={provider.usageCheckedAt} />
        ) : (
          <span key={`family:${row.family}`} className="usage-family">
            <span className="usage-family-name mono">{row.family}</span>
            {row.windows.map(({ window, short }) => (
              <UsageMeter key={window.id} window={window} checkedAt={provider.usageCheckedAt} shown={short} />
            ))}
          </span>
        ),
      )}
    </>
  );
}

/** Compact provider line for a picker group header: "Claude Max Subscription · ready" plus usage meters. */
export function ProviderLine({ provider }: { provider: ProviderInfo }) {
  const status = provider.enabled ? provider.status : "disabled";
  return (
    <span className={`provider-line status-${status}`}>
      <span className="provider-auth">{provider.authLabel ?? provider.authStatus}</span>
      <span className="muted"> · {status}</span>
      <UsageMeters provider={provider} />
    </span>
  );
}

/**
 * One provider's card, with its switch: Enable at once (T3 then checks it with its models, which can take a while),
 * Disable after a confirmation. `onAnswer` gets the providers as T3 has them after the write.
 */
function ProviderCard({ provider, onAnswer }: { provider: ProviderInfo; onAnswer: (providers: ProviderInfo[]) => void }) {
  const [confirming, setConfirming] = useState(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const status = provider.enabled ? provider.status : "disabled";
  const turn = async (enabled: boolean) => {
    setConfirming(false);
    setWorking(true);
    setError(null);
    try {
      onAnswer(await api.setProviderEnabled(provider.instanceId, enabled));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setWorking(false);
    }
  };
  return (
    <li className={`provider-card${provider.enabled ? "" : " disabled"}`}>
      <div className="provider-head">
        <span className="provider-name">{provider.displayName}</span>
        <span className={`pill pill-status status-${status}`}>{status}</span>
        {provider.version ? <span className="mono dim">v{provider.version}</span> : null}
        <span className="spacer" />
        <span className="mono muted">{provider.instanceId}</span>
        {!confirming ? (
          <button type="button" className="small" disabled={working} onClick={() => (provider.enabled ? setConfirming(true) : void turn(true))}>
            {provider.enabled ? "Disable" : "Enable"}
          </button>
        ) : null}
      </div>
      <div className="provider-meta">
        <span className="mono">{provider.authLabel ?? provider.authStatus}</span>
        {provider.message ? <span className="muted"> · {provider.message}</span> : null}
      </div>
      {provider.usageWindows.length > 0 ? (
        <div className="provider-usage">
          <UsageMeters provider={provider} />
          {provider.usageCheckedAt ? <span className="muted mono checked-at">checked {timeOf(provider.usageCheckedAt)}</span> : null}
        </div>
      ) : null}
      {working ? (
        <div className="update-status">
          <span className="spinner" aria-hidden="true" /> {provider.enabled ? `Turning ${provider.displayName} off…` : `Turning ${provider.displayName} on; T3 checks it and its models…`}
        </div>
      ) : null}
      {confirming ? (
        <div className="update-confirm" role="alert">
          <span>Turn {provider.displayName} off in T3? T3 holds the queue of each member on it until someone resumes it with Resume queue, and its models leave the model picker.</span>
          <span className="update-confirm-actions">
            <button type="button" className="small ghost" onClick={() => setConfirming(false)}>
              Cancel
            </button>
            <button type="button" className="small primary" onClick={() => void turn(false)}>
              Disable {provider.displayName}
            </button>
          </span>
        </div>
      ) : null}
      {error ? <div className="update-status status-error">{error}</div> : null}
    </li>
  );
}

/** Settings → Providers: every provider T3 has, each with its switch. Polls every 60s while open. */
export function ProvidersDialog({ onClose }: { onClose: () => void }) {
  const { providers, error, setProviders } = useProviders(true);
  return (
    <Dialog title="Providers" onClose={onClose} wide>
      {error ? <p className="status-error">{error}</p> : null}
      {!providers && !error ? <p className="muted mono">loading providers…</p> : null}
      {providers ? (
        <ul className="provider-list">
          {providers.map((provider) => (
            <ProviderCard key={provider.instanceId} provider={provider} onAnswer={setProviders} />
          ))}
        </ul>
      ) : null}
    </Dialog>
  );
}
