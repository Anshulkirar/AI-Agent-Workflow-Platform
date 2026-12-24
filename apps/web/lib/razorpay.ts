// Razorpay has no hosted redirect for subscriptions here: its checkout.js opens over the page.
type Options = {
  keyId: string;
  subscriptionId: string;
  description: string;
  onPaid: (paymentId: string, signature: string) => void;
};

type CheckoutConstructor = new (options: Record<string, unknown>) => { open: () => void };

const SRC = "https://checkout.razorpay.com/v1/checkout.js";

function loadCheckout() {
  const loaded = () => (window as { Razorpay?: CheckoutConstructor }).Razorpay;
  return new Promise<CheckoutConstructor>((resolve, reject) => {
    if (loaded()) return resolve(loaded()!);
    const script = document.createElement("script");
    script.src = SRC;
    script.onload = () => resolve(loaded()!);
    script.onerror = () => {
      script.remove();
      reject(new Error("Could not load Razorpay checkout. Check your connection."));
    };
    document.body.appendChild(script);
  });
}

export async function openRazorpayCheckout({ keyId, subscriptionId, description, onPaid }: Options) {
  const Razorpay = await loadCheckout();
  new Razorpay({
    key: keyId,
    subscription_id: subscriptionId,
    name: "AgentFlow",
    description,
    handler: (response: { razorpay_payment_id: string; razorpay_signature: string }) =>
      onPaid(response.razorpay_payment_id, response.razorpay_signature),
  }).open();
}
