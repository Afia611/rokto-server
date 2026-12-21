import type { Db, ObjectId } from "mongodb";
import type { PublicUser } from "./serialize-user.js";
import { HttpError } from "./http-error.js";

export interface FundingDocument {
  _id?: ObjectId;
  tranId: string;
  userId: string;
  name: string;
  amount: number;
  currency: "BDT";
  status: "pending" | "paid" | "review";
  createdAt: Date;
  paidAt: Date | null;
}

export const fundingCollection = (db: Db) =>
  db.collection<FundingDocument>("funding");

export async function ensureFundingIndexes(db: Db) {
  await fundingCollection(db).createIndexes([
    {
      key: { tranId: 1 },
      unique: true,
      name: "funding_transaction_unique",
    },
    {
      key: { status: 1, paidAt: -1 },
      name: "funding_status_paidAt",
    },
  ]);
}

export function parseAmount(value: unknown): number | null {
  if (typeof value !== "string" && typeof value !== "number") {
    return null;
  }

  const text = String(value);

  if (!/^\d+(?:\.\d{1,2})?$/.test(text)) {
    return null;
  }

  const amount = Number(text);

  return Number.isFinite(amount) ? amount : null;
}

type GatewayValidation = {
  status?: unknown;
  tran_id?: unknown;
  val_id?: unknown;
  amount?: unknown;
  currency?: unknown;
  risk_level?: unknown;
};

export interface FundingGateway {
  checkout(input: {
    transaction: FundingDocument;
    user: PublicUser;
    phone: string;
  }): Promise<string>;

  validate(valId: string): Promise<GatewayValidation>;
}

export function createSandboxGateway(options: {
  storeId: string;
  password: string;
  serverUrl: string;
}): FundingGateway {
  // Sandbox environment only — no real payments.
  const host = "https://sandbox.sslcommerz.com";

  async function request(url: string, init?: RequestInit) {
    try {
      const response = await fetch(url, {
        ...init,
        redirect: "error",
        signal: AbortSignal.timeout(20000),
      });

      if (!response.ok) {
        throw new Error("Gateway error");
      }

      return (await response.json()) as Record<string, unknown>;
    } catch {
      // Never expose provider credentials or customer information.
      throw new HttpError(
        502,
        "PAYMENT_GATEWAY_ERROR",
        "The payment gateway is temporarily unavailable. Please try again."
      );
    }
  }

  return {
    async checkout({ transaction, user, phone }) {
      const callback = options.serverUrl + "/api/funding";

      const body = new URLSearchParams({
        store_id: options.storeId,
        store_passwd: options.password,
        total_amount: transaction.amount.toFixed(2),
        currency: "BDT",
        tran_id: transaction.tranId,

        // Payment callbacks
        success_url: callback + "/success",
        fail_url: callback + "/fail",
        cancel_url: callback + "/cancel",
        ipn_url: callback + "/ipn",

        // Product information
        product_name: "Rokto sandbox community funding",
        product_category: "donation",
        product_profile: "non-physical-goods",
        shipping_method: "NO",
        num_of_item: "1",

        // Customer information
        cus_name: user.name,
        cus_email: user.email,
        cus_phone: phone,
        cus_add1:
          [user.upazila, user.district]
            .filter(Boolean)
            .join(", ") || "Bangladesh",
        cus_city: user.district || "Dhaka",
        cus_state: user.district || "Dhaka",

        // Sample postcode for sandbox testing only.
        cus_postcode: "1000",
        cus_country: "Bangladesh",
      });

      const result = await request(
        host + "/gwprocess/v4/api.php",
        {
          method: "POST",
          body,
        }
      );

      if (
        result.status !== "SUCCESS" ||
        typeof result.GatewayPageURL !== "string"
      ) {
        throw new HttpError(
          502,
          "PAYMENT_CHECKOUT_FAILED",
          "Could not start sandbox checkout. Verify your store configuration."
        );
      }

      let url: URL;

      try {
        url = new URL(result.GatewayPageURL);
      } catch {
        throw new HttpError(
          502,
          "PAYMENT_CHECKOUT_FAILED",
          "Invalid gateway response."
        );
      }

      if (url.origin !== host) {
        throw new HttpError(
          502,
          "PAYMENT_CHECKOUT_FAILED",
          "Invalid gateway destination."
        );
      }

      return url.href;
    },

    async validate(valId) {
      const params = new URLSearchParams({
        val_id: valId,
        store_id: options.storeId,
        store_passwd: options.password,
        format: "json",
      });

      return request(
        host + "/validator/api/validationserverAPI.php?" + params
      );
    },
  };
}