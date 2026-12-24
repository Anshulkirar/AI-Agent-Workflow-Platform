"use client";

import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { useOrganization } from "@/lib/organizations/context";
import { subscriptionApi, type CurrentPlan } from "@/lib/subscriptions";

/** The plan in force for this organization, from the API. null while loading or if unavailable. */
export function useCurrentPlan() {
  const { organization } = useOrganization();
  // Re-read on navigation, so a change made on the billing page shows up.
  const pathname = usePathname();
  const [plan, setPlan] = useState<(CurrentPlan & { organizationId: string }) | null>(null);
  useEffect(() => {
    let live = true;
    subscriptionApi.entitlements(organization.id).then(
      (value) => live && setPlan({ ...value, organizationId: organization.id }),
      () => live && setPlan(null),
    );
    return () => {
      live = false;
    };
  }, [organization.id, pathname]);
  return plan?.organizationId === organization.id ? plan : null;
}
