import GlobalSetting from "../Schemas/GlobalSetting.js";

/**
 * 📋 COMPLAINT CATEGORIES
 * Canonical registry of report/complaint categories across all reporters
 * (customer, technician, admin) and classes (A = pre-filled outcome, B = disputed
 * fact, C = conduct / safety).
 *
 * Overridable via GlobalSetting key `report.categories`.
 */

export const STATIC_REPORT_CATEGORIES = [
  {
    key: "quality_dispute",
    severity: "normal",
    label: "Quality Dispute",
    description: "Work did not meet agreed quality standards.",
    class: "B",
    filedBy: ["customer"],
    bookingTypes: ["service", "product"],
    defaultFaultParty: "technician",
  },
  {
    key: "damage",
    severity: "normal",
    label: "Damage",
    description: "Property or item was damaged during the service.",
    class: "B",
    filedBy: ["customer"],
    bookingTypes: ["service", "product"],
    defaultFaultParty: "technician",
  },
  {
    key: "incomplete_work",
    severity: "normal",
    label: "Incomplete Work",
    description: "Service was left unfinished or not as described.",
    class: "B",
    filedBy: ["customer"],
    bookingTypes: ["service"],
    defaultFaultParty: "technician",
  },
  {
    key: "technician_misconduct",
    severity: "critical",
    label: "Technician Misconduct",
    description: "Unprofessional or inappropriate behaviour by the technician.",
    class: "C",
    filedBy: ["customer"],
    bookingTypes: ["service"],
    defaultFaultParty: "technician",
  },
  {
    key: "goodwill",
    severity: "normal",
    label: "Goodwill / Courtesy",
    description: "Customer goodwill adjustment, no fault assigned.",
    class: "B",
    filedBy: ["customer"],
    bookingTypes: ["service", "product"],
    defaultFaultParty: "platform",
  },
  {
    key: "product_issue",
    severity: "normal",
    label: "Product Issue",
    description: "Defective, wrong, or damaged product delivered.",
    class: "B",
    filedBy: ["customer"],
    bookingTypes: ["product"],
    defaultFaultParty: "platform",
  },
  {
    key: "post_completion_cancellation",
    severity: "high",
    label: "Post-Completion Cancellation",
    description: "Technician cancelled after the service was marked complete.",
    class: "A",
    filedBy: ["customer"],
    bookingTypes: ["service"],
    defaultFaultParty: "technician",
    penaltyPolicy: "post_completion_cancellation",
  },
  {
    key: "technician_no_show",
    severity: "high",
    label: "Technician No-Show",
    description: "Assigned technician failed to arrive for the scheduled job.",
    class: "A",
    filedBy: ["customer"],
    bookingTypes: ["service"],
    defaultFaultParty: "technician",
    penaltyPolicy: "technician_no_show",
  },
  {
    key: "technician_cancelled_late",
    severity: "high",
    label: "Technician Late Cancellation",
    description: "Technician cancelled close to or after start of scheduled slot.",
    class: "A",
    filedBy: ["customer"],
    bookingTypes: ["service"],
    defaultFaultParty: "technician",
    penaltyPolicy: "technician_cancelled_late",
  },
  {
    key: "overcharge",
    severity: "high",
    label: "Overcharge",
    description: "Customer was charged more than the agreed quote or booking total.",
    class: "A",
    filedBy: ["customer"],
    bookingTypes: ["service", "product"],
    defaultFaultParty: "platform",
  },
  {
    key: "duplicate_payment",
    severity: "high",
    label: "Duplicate Payment",
    description: "Customer was charged multiple times for the same booking.",
    class: "A",
    filedBy: ["customer"],
    bookingTypes: ["service", "product"],
    defaultFaultParty: "platform",
  },
  {
    key: "customer_no_show",
    severity: "high",
    label: "Customer No-Show",
    description: "Customer was unavailable at the service site during arrival window.",
    class: "A",
    filedBy: ["technician"],
    bookingTypes: ["service"],
    defaultFaultParty: "customer",
    penaltyPolicy: "customer_no_show",
  },
  {
    key: "customer_late_cancellation",
    severity: "high",
    label: "Customer Late Cancellation",
    description: "Customer cancelled after technician started travel or arrived.",
    class: "A",
    filedBy: ["technician"],
    bookingTypes: ["service"],
    defaultFaultParty: "customer",
    penaltyPolicy: "customer_late_cancellation",
  },
  {
    key: "customer_misconduct",
    severity: "critical",
    label: "Customer Misconduct",
    description: "Abusive or unsafe behaviour by the customer toward the technician.",
    class: "C",
    filedBy: ["technician"],
    bookingTypes: ["service"],
    defaultFaultParty: "customer",
  },
  {
    key: "unsafe_site",
    severity: "critical",
    label: "Unsafe Site",
    description: "Work location posed a safety hazard to the technician.",
    class: "C",
    filedBy: ["technician"],
    bookingTypes: ["service"],
    defaultFaultParty: "customer",
  },
  {
    key: "customer_payment_dispute",
    severity: "normal",
    label: "Customer Payment Dispute",
    description: "Dispute regarding offline/cash payment collection from customer.",
    class: "B",
    filedBy: ["technician"],
    bookingTypes: ["service"],
    defaultFaultParty: "customer",
  },
  {
    key: "false_complaint_flag",
    severity: "normal",
    label: "False Complaint Flag",
    description: "Internal admin flag for demonstrably false or abusive customer complaints.",
    class: "B",
    filedBy: ["admin"],
    bookingTypes: ["service", "product"],
    defaultFaultParty: "customer",
  },
  {
    key: "other",
    severity: "normal",
    label: "Other",
    description: "Any other complaint not covered above.",
    class: "B",
    filedBy: ["customer", "technician", "admin"],
    bookingTypes: ["service", "product"],
    defaultFaultParty: "platform",
  },
];

export const REPORT_CATEGORY_KEYS = STATIC_REPORT_CATEGORIES.map((c) => c.key);

const KEY = "report.categories";

const mergeCategories = (stored = []) => {
  const merged = new Map(STATIC_REPORT_CATEGORIES.map((category) => [category.key, category]));
  for (const category of stored) {
    if (!category?.key) continue;
    merged.set(category.key, { ...(merged.get(category.key) || {}), ...category });
  }
  return Array.from(merged.values());
};

export const getReportCategories = async ({ filedBy = null } = {}) => {
  let list = STATIC_REPORT_CATEGORIES;
  try {
    const doc = await GlobalSetting.findOne({ key: KEY }).lean();
    const stored = doc?.value && Array.isArray(doc.value) ? doc.value : [];
    list = mergeCategories(stored);
  } catch {
    list = STATIC_REPORT_CATEGORIES;
  }
  if (filedBy) {
    return list.filter((c) => !Array.isArray(c.filedBy) || c.filedBy.includes(filedBy));
  }
  return list;
};

export const getCategoryMeta = async (category) => {
  const categories = await getReportCategories();
  return categories.find((item) => item.key === category) || null;
};

export const isValidCategory = async (category) => {
  if (typeof category !== "string") return false;
  return Boolean(await getCategoryMeta(category));
};
