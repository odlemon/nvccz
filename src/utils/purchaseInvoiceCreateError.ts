import { VendorPolicyError } from "../config/vendorStatus";

export type PurchaseInvoiceCreateErrorResponse = {
  statusCode: number;
  message: string;
  code: string;
};

/** Return the intended HTTP response for a vendor lifecycle refusal during bill capture. */
export function purchaseInvoiceCreateErrorResponse(error: unknown): PurchaseInvoiceCreateErrorResponse | null {
  if (!(error instanceof VendorPolicyError)) {
    // A reference the caller sent that does not resolve is the caller's mistake: a 400 naming the field, not a 500.
    const msg = String((error as any)?.message || "");
    if (/Vendor not found/i.test(msg)) return { statusCode: 400, message: "vendorId does not match a vendor", code: "VENDOR_NOT_FOUND" };
    if (/Currency not found/i.test(msg)) return { statusCode: 400, message: "currencyId does not match a currency", code: "CURRENCY_NOT_FOUND" };
    return null;
  }

  return {
    statusCode: error.statusCode,
    message: error.message,
    code: error.code,
  };
}
