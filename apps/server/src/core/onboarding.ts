import { getJson, putJson, type KVStore } from "../storage/types.ts";
import { withAccountWrite } from "./account-lifecycle.ts";
import { SHARED_SLUG } from "./bookmarklet-token.ts";

export const ONBOARDING_VERSION = 1;
export type OnboardingAction = "complete" | "skip";

export interface OnboardingState {
  needed: boolean;
  version: number;
  completedAt: string | null;
}

interface OnboardingRecord {
  version: number;
  status: OnboardingAction;
  completedAt: string;
}

function state(needed: boolean, completedAt: string | null = null): OnboardingState {
  return { needed, version: ONBOARDING_VERSION, completedAt };
}

async function currentRecord(store: KVStore, slug: string) {
  const record = await getJson<OnboardingRecord>(store, `onboarding:${slug}`);
  return record && record.version >= ONBOARDING_VERSION ? record : null;
}

export async function getOnboardingState(
  store: KVStore, slug: string,
): Promise<OnboardingState> {
  if (slug === SHARED_SLUG) return state(false);
  const record = await currentRecord(store, slug);
  return record ? state(false, record.completedAt) : state(true);
}

export async function completeOnboarding(
  store: KVStore, slug: string, action: OnboardingAction = "complete", now = Date.now(),
): Promise<OnboardingState> {
  if (slug === SHARED_SLUG) return state(false);
  return withAccountWrite(store, slug, async () => {
    const record = await currentRecord(store, slug);
    if (record) return state(false, record.completedAt);
    const completedAt = new Date(now).toISOString();
    await putJson(store, `onboarding:${slug}`, { version: ONBOARDING_VERSION, status: action, completedAt });
    return state(false, completedAt);
  });
}

export function deleteOnboardingData(store: KVStore, slug: string): Promise<void> {
  return store.delete(`onboarding:${slug}`);
}
