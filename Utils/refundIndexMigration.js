import Refund from "../Schemas/Refund.js";

/**
 * Drops the old unique `providerRefundId_1` index, which counted null as a
 * value and so blocked every manual refund after the first. The schema builds
 * its replacement (`uniq_provider_refund_id`). Safe to run on every boot.
 */
export const dropLegacyRefundIndex = async () => {
  try {
    const indexes = await Refund.collection.indexes();
    const legacy = indexes.find((i) => i.name === "providerRefundId_1" && i.unique);
    if (!legacy) return false;
    await Refund.collection.dropIndex("providerRefundId_1");
    await Refund.createIndexes();
    console.log("[RefundIndex] dropped legacy providerRefundId_1");
    return true;
  } catch (e) {
    if (e?.codeName === "NamespaceNotFound" || e?.codeName === "IndexNotFound") return false;
    console.error("[RefundIndex] could not drop providerRefundId_1 - manual refunds will fail:", e?.message || e);
    return false;
  }
};
