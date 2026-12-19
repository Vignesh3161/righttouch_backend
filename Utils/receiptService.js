import Receipt from "../Schemas/Receipt.js";
import ServiceBooking from "../Schemas/ServiceBooking.js";
import ProductBooking from "../Schemas/ProductBooking.js";
import Payment from "../Schemas/Payment.js";
import { paiseToRupees } from "./money.js";
import { getCompanyInvoiceProfile } from "./companyProfile.js";

const fyPrefix = () => {
  const now = new Date();
  const fyStart = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
  return `RT/${fyStart}-${String(fyStart + 1).slice(2)}`;
};

let receiptSeq = 0;
const nextReceiptNumber = async () => {
  receiptSeq += 1;
  return `${fyPrefix()}/${String(receiptSeq).padStart(6, "0")}`;
};

/**
 * Create (idempotently) an immutable receipt for a successful payment.
 * Mirrors the booking/payment snapshot + dynamic Admin company invoice profile.
 */
export const ensureReceipt = async (paymentId) => {
  const existing = await Receipt.findOne({ paymentId }).lean();
  if (existing) return existing;

  const payment = await Payment.findById(paymentId).lean();
  if (!payment || payment.status !== "success") return null;

  const isService = payment.itemType === "service";
  const [booking, company] = await Promise.all([
    isService
      ? ServiceBooking.findById(payment.bookingId).lean()
      : ProductBooking.findById(payment.bookingId).lean(),
    getCompanyInvoiceProfile(),
  ]);

  const receipt = new Receipt({
    paymentId: payment._id,
    bookingId: payment.bookingId,
    customerId: booking?.customerId,
    receiptNumber: await nextReceiptNumber(),
    basePaise: payment.baseAmountPaise,
    gstPaise: payment.gstAmountPaise,
    tipPaise: payment.tipAmountPaise,
    catalogDiscountPaise: booking?.financialSnapshot?.discountAmountPaise || 0,
    discountPaise: payment.rewardDiscountPaise || 0,
    totalPaise: payment.totalAmountPaise,
    supplierName: company.legalName || company.brandName || "RightTouch",
    supplierBrandName: company.brandName || "RightTouch",
    supplierGstin: company.gstin || "",
    supplierAddress: company.address || "",
    supplierEmail: company.supportEmail || "",
    companyLogoUrl: company.logoUrl || "",
    customerName: booking?.customerName || booking?.name || "Customer",
    customerAddress: booking?.addressLine || booking?.address?.addressLine || null,
    sacCode: isService ? company.serviceSacCode || "998311" : company.productSacCode || "9971",
  });
  await receipt.save();
  return receipt;
};

/** Build a printable invoice HTML (used by the PDF/signed-URL step). */
export const buildInvoiceHtml = (receipt) => {
  const ru = (p) => (p == null ? "0.00" : paiseToRupees(p).toFixed(2));
  const logoHtml = receipt.companyLogoUrl
    ? `<img src="${receipt.companyLogoUrl}" alt="${receipt.supplierBrandName || receipt.supplierName}" style="max-height:56px;max-width:180px;object-fit:contain;margin-bottom:8px;" />`
    : "";
  return `<!doctype html><html><head><meta charset="utf-8"><title>Tax Invoice ${receipt.receiptNumber}</title></head>
<body style="font-family:Arial;padding:24px;color:#111827">
  ${logoHtml}
  <h2 style="margin:4px 0">${receipt.supplierName}${receipt.supplierGstin ? ` <span style="font-size:14px;color:#374151">(GSTIN: ${receipt.supplierGstin})</span>` : ""}</h2>
  ${receipt.supplierAddress ? `<p style="margin:2px 0;color:#4b5563">${receipt.supplierAddress}</p>` : ""}
  ${receipt.supplierEmail ? `<p style="margin:2px 0;color:#4b5563">${receipt.supplierEmail}</p>` : ""}
  <p>Receipt: <b>${receipt.receiptNumber}</b> &nbsp;|&nbsp; SAC/HSN: <b>${receipt.sacCode || "—"}</b></p>
  <p>Billed to: ${receipt.customerName}</p>
  <p>Address: ${receipt.customerAddress || "—"}</p>
  <hr/>
  <table style="border-collapse:collapse;width:100%;max-width:420px">
    <tr><td style="padding:4px 0">Taxable value</td><td style="text-align:right">₹${ru(receipt.basePaise)}</td></tr>
    <tr><td style="padding:4px 0">GST</td><td style="text-align:right">₹${ru(receipt.gstPaise)}</td></tr>
    <tr><td style="padding:4px 0">Tip</td><td style="text-align:right">₹${ru(receipt.tipPaise)}</td></tr>
    ${receipt.catalogDiscountPaise > 0 ? `<tr><td style="padding:4px 0">Service discount (incl. in price)</td><td style="text-align:right">-₹${ru(receipt.catalogDiscountPaise)}</td></tr>` : ""}
    ${receipt.discountPaise > 0 ? `<tr><td style="padding:4px 0">Reward discount</td><td style="text-align:right">-₹${ru(receipt.discountPaise)}</td></tr>` : ""}
    <tr><td style="padding:8px 0;border-top:1px solid #d1d5db"><b>Total</b></td><td style="text-align:right;padding:8px 0;border-top:1px solid #d1d5db"><b>₹${ru(receipt.totalPaise)}</b></td></tr>
  </table>
</body></html>`;
};
