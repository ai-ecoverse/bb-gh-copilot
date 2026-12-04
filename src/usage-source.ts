import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { PROFILE } from './agent-entry.ts';
import type { CopilotUsageReading } from './copilot-usage.ts';
import {
  type UsageMeasurement,
  usageFetchMethod,
  usageListMethod,
  usageMeasurementSchema,
  usageSourceRpcContract,
} from './usage-contract.ts';

export const CACHE_TTL_MS = 60_000;

type LocalHost = { id: string; name: string };

export interface UsageSource {
  collect(refresh: boolean): Promise<UsageMeasurement>;
}

export function registerUsageSource(
  bb: Pick<BbPluginApi, 'rpc' | 'sdk'>,
  read: () => Promise<CopilotUsageReading>,
  now: () => number = Date.now
): UsageSource {
  let cached: UsageMeasurement | null = null;
  let pending: { refresh: boolean; promise: Promise<UsageMeasurement> } | null = null;

  async function localHost(): Promise<LocalHost | null> {
    const { primaryHostId } = await bb.sdk.system.config();
    if (!primaryHostId) return null;
    const hosts = await bb.sdk.hosts.list();
    const host = hosts.find((candidate) => candidate.id === primaryHostId);
    return host ? { id: host.id, name: host.name } : null;
  }

  async function providerEnabled(hostId: string): Promise<boolean> {
    try {
      const providers = await bb.sdk.providers.list({ hostId });
      return providers.some((provider) => provider.id === PROFILE.providerId);
    } catch {
      return false;
    }
  }

  const cachedAccountLabel = () =>
    cached?.usage.status === 'ok' ? cached.usage.accountEmail : null;

  const resourceId = (hostId: string) => JSON.stringify([hostId, PROFILE.providerId]);

  async function load(refresh: boolean): Promise<UsageMeasurement> {
    const previous = cached;
    if (
      !refresh &&
      previous?.usage.status === 'ok' &&
      previous.observedAt !== null &&
      now() - previous.observedAt < CACHE_TTL_MS
    ) {
      return previous;
    }
    let reading: CopilotUsageReading;
    try {
      reading = await read();
    } catch (error) {
      reading = {
        accountKey: null,
        usage: {
          status: 'error',
          plan: null,
          accountEmail: null,
          planLabel: null,
          message: `Copilot quota could not be collected: ${error instanceof Error ? error.message : String(error)}`,
        },
      };
    }
    const ok = reading.usage.status === 'ok';
    const value = usageMeasurementSchema.parse({
      accountKey:
        reading.usage.status === 'error'
          ? (reading.accountKey ?? previous?.accountKey ?? null)
          : reading.accountKey,
      observedAt: ok ? now() : (previous?.observedAt ?? null),
      usage: reading.usage,
    });
    cached = value;
    return value;
  }

  async function collect(refresh: boolean): Promise<UsageMeasurement> {
    if (pending) {
      if (!refresh || pending.refresh) return pending.promise;
      await pending.promise.catch(() => undefined);
      return collect(refresh);
    }
    const current = {
      refresh,
      promise: load(refresh).finally(() => {
        pending = null;
      }),
    };
    pending = current;
    return current.promise;
  }

  bb.rpc.register(
    usageSourceRpcContract,
    {
      async [usageListMethod]() {
        const host = await localHost();
        if (host === null || !(await providerEnabled(host.id))) return { resources: [] };
        return {
          resources: [
            {
              id: resourceId(host.id),
              accountKey: cached?.accountKey ?? null,
              providerId: PROFILE.providerId,
              label: cachedAccountLabel() ?? PROFILE.displayName,
              scope: { kind: 'host' as const, hostId: host.id, hostName: host.name },
            },
          ],
        };
      },
      async [usageFetchMethod]({ resourceId: requested, refresh }) {
        const host = await localHost();
        if (
          host === null ||
          requested !== resourceId(host.id) ||
          !(await providerEnabled(host.id))
        ) {
          throw new Error('Usage resource no longer exists.');
        }
        return collect(refresh);
      },
    },
    {
      experimental_discoverable: true,
      experimental_description:
        "GitHub Copilot premium-request, chat, and completion quota for the Copilot CLI login on the bb server's machine. Inventory reads metadata only.",
    }
  );

  return { collect };
}
