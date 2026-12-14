import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// ---------------------------------------------------------------------------
// Stripe is mocked: these tests never touch the network or a real account.
// ---------------------------------------------------------------------------
const create = vi.fn();
const ctor = vi.fn();
vi.mock("stripe", () => ({
  default: class {
    checkout = { sessions: { create } };
    constructor(key: string) {
      ctor(key);
    }
  },
}));

import { POST } from "./route";

const URL_ = "https://app.geniescrm.com/api/stripe/checkout";

function req(body: unknown, headers: Record<string, string> = {}) {
  return new NextRequest(URL_, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function call(body: unknown, headers?: Record<string, string>) {
  const res = await POST(req(body, headers));
  return { status: res.status, json: await res.json() };
}

beforeEach(() => {
  create.mockReset().mockResolvedValue({ url: "https://checkout.stripe.com/c/pay/cs_test_123" });
  ctor.mockReset();
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_dummy");
});
afterEach(() => vi.unstubAllEnvs());

describe("not configured", () => {
  it("returns configured:false (200) and never loads Stripe when the key is missing", async () => {
    vi.stubEnv("STRIPE_SECRET_KEY", "");
    const { status, json } = await call({ amount: 100 });
    expect(status).toBe(200);
    expect(json.configured).toBe(false);
    expect(json.error).toMatch(/STRIPE_SECRET_KEY/);
    expect(ctor).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });
});

describe("input validation", () => {
  it("rejects a malformed JSON body with 400", async () => {
    const { status, json } = await call("{not json");
    expect(status).toBe(400);
    expect(json.error).toBe("Invalid request body.");
    expect(create).not.toHaveBeenCalled();
  });

  it.each([
    ["missing", {}],
    ["zero", { amount: 0 }],
    ["negative", { amount: -10 }],
    ["below 50 cents", { amount: 0.49 }],
    ["non-numeric string", { amount: "abc" }],
    ["null", { amount: null }],
  ])("rejects an amount that is %s", async (_label, body) => {
    const { status, json } = await call(body);
    expect(status).toBe(400);
    expect(json.error).toMatch(/at least \$0\.50/);
    expect(create).not.toHaveBeenCalled();
  });

  it("accepts exactly $0.50 (the Stripe minimum)", async () => {
    const { status } = await call({ amount: 0.5 });
    expect(status).toBe(200);
    expect(create.mock.calls[0][0].line_items[0].price_data.unit_amount).toBe(50);
  });

  it("converts dollars to integer cents with rounding (no float drift)", async () => {
    await call({ amount: 19.99 }); // 19.99 * 100 = 1998.9999999999998 in IEEE-754
    expect(create.mock.calls[0][0].line_items[0].price_data.unit_amount).toBe(1999);
  });

  it("accepts a numeric string amount", async () => {
    await call({ amount: "125.50" });
    expect(create.mock.calls[0][0].line_items[0].price_data.unit_amount).toBe(12550);
  });
});

describe("happy path", () => {
  it("creates a one-off USD payment session and returns its URL", async () => {
    const { status, json } = await call(
      { amount: 250, description: "Invoice INV-1001", customer: "C-3001", invoiceId: "INV-1001" },
      { origin: "https://app.geniescrm.com" }
    );
    expect(status).toBe(200);
    expect(json).toEqual({ configured: true, url: "https://checkout.stripe.com/c/pay/cs_test_123" });
    expect(ctor).toHaveBeenCalledWith("sk_test_dummy");
    expect(create).toHaveBeenCalledTimes(1);
    const args = create.mock.calls[0][0];
    expect(args.mode).toBe("payment");
    expect(args.line_items).toEqual([
      {
        quantity: 1,
        price_data: { currency: "usd", unit_amount: 25000, product_data: { name: "Invoice INV-1001" } },
      },
    ]);
    expect(args.metadata).toEqual({ invoiceId: "INV-1001", customer: "C-3001" });
    expect(args.success_url).toBe("https://app.geniescrm.com/payment-success");
    expect(args.cancel_url).toBe("https://app.geniescrm.com/payment-cancelled");
  });

  it("defaults the product name and blanks missing metadata", async () => {
    await call({ amount: 10 });
    const args = create.mock.calls[0][0];
    expect(args.line_items[0].price_data.product_data.name).toBe("Genie's CRM Invoice");
    expect(args.metadata).toEqual({ invoiceId: "", customer: "" });
  });

  it("never echoes the secret key in the response", async () => {
    const { json } = await call({ amount: 10 });
    expect(JSON.stringify(json)).not.toContain("sk_test_dummy");
  });
});

describe("Stripe failures", () => {
  it("returns 500 when Stripe throws", async () => {
    create.mockRejectedValueOnce(new Error("Your card was declined."));
    const { status, json } = await call({ amount: 10 });
    expect(status).toBe(500);
    expect(json.error).toBe("Your card was declined.");
  });

  it("falls back to a generic message when the error has none", async () => {
    create.mockRejectedValueOnce({});
    const { status, json } = await call({ amount: 10 });
    expect(status).toBe(500);
    expect(json.error).toBe("Stripe error creating checkout session.");
  });
});

// ---------------------------------------------------------------------------
// KNOWN SECURITY GAPS — `it.fails` documents the desired behaviour. Each of
// these passes today *because* the route is vulnerable. When a gap is fixed
// the test starts failing: switch it from `it.fails` to `it`.
// ---------------------------------------------------------------------------
describe("known security gaps (expected to fail until fixed)", () => {
  it.fails("[P0] redirect URLs must not be taken from the attacker-controlled Origin header", async () => {
    await call({ amount: 10 }, { origin: "https://evil.example" });
    expect(create.mock.calls[0][0].success_url).not.toContain("evil.example");
  });

  it.fails("[P0] the amount must come from the server-side invoice, not the client", async () => {
    // Anyone can POST any amount for any invoiceId; the server never checks
    // the invoice total, so a $1,000 invoice can be "paid" with $0.50.
    await call({ amount: 0.5, invoiceId: "INV-1001" });
    expect(create).not.toHaveBeenCalled();
  });

  it.fails("[P1] unauthenticated callers must be rejected", async () => {
    // No session/auth check: the endpoint is open to the internet and can be
    // used to mint unlimited checkout sessions on the owner's Stripe account.
    const { status } = await call({ amount: 10 });
    expect(status).toBe(401);
  });

  it.fails("[P1] there must be an upper bound on the amount", async () => {
    const { status } = await call({ amount: 1e9 });
    expect(status).toBe(400);
  });

  it.fails("[P2] raw Stripe error messages must not be returned to the client", async () => {
    create.mockRejectedValueOnce(new Error("Invalid API Key provided: sk_live_****abcd"));
    const { json } = await call({ amount: 10 });
    expect(json.error).not.toMatch(/sk_live|API Key/);
  });

  it.fails("[P2] the description must be length-limited", async () => {
    const { status } = await call({ amount: 10, description: "x".repeat(10_000) });
    expect(status).toBe(400);
  });
});
