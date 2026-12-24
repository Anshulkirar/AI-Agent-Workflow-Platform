// Checks our request shapes against the providers' test modes. Creates throwaway test objects only.
import { loadConfig } from "./config.js";
import {
  cancelAtProvider,
  createRazorpayPlan,
  createRazorpaySubscription,
  createStripeSubscriptionCheckout,
} from "./modules/subscriptions/provider-api.js";

const config = loadConfig();
const none = "00000000-0000-0000-0000-000000000000";

async function check(name: string, key: string | undefined, prefix: string, run: () => Promise<string>) {
  if (!key) return console.log(`${name}: skipped, no key set`);
  // Never against live keys: this creates subscriptions.
  if (!key.startsWith(prefix)) return fail(name, `refused: the key must start with ${prefix}`);
  await run().then((result) => console.log(`${name}: OK, ${result}`), (error: Error) => fail(name, error.message));
}

function fail(name: string, message: string) {
  console.error(`${name}: ${message}`);
  process.exitCode = 1;
}

await check("Stripe", config.STRIPE_SECRET_KEY, "sk_test_", async () => {
  const session = await createStripeSubscriptionCheckout(config, {
    attemptId: none, organizationId: none, planCode: "starter", interval: "monthly", amountMinor: 1900,
  });
  return `created subscription checkout ${session.id}`;
});

await check("Razorpay", config.RAZORPAY_KEY_ID, "rzp_test_", async () => {
  const providerPlanId = await createRazorpayPlan(config, { planCode: "starter", interval: "monthly", amountMinor: 157700 });
  const { id } = await createRazorpaySubscription(config, { providerPlanId, interval: "monthly", organizationId: none });
  await cancelAtProvider(config, "razorpay", id, false);
  return `created plan ${providerPlanId}, then created and canceled subscription ${id}`;
});
