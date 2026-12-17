/**
 * Canonical Admin RBAC & Screen Permission Catalog.
 *
 * Owner accounts always have unrestricted global access across every screen,
 * action, and district. Admin accounts are always district-scoped and only
 * allowed the operational screens and sub-actions granted by an Owner.
 */

export const ADMIN_MODULES = Object.freeze({
  dashboard: {
    key: "dashboard",
    label: "Operations Dashboard",
    description: "View operations KPIs and service bookings for assigned districts.",
    paths: ["/dashboard", "/insights"],
    actions: [
      { key: "view", label: "View Operations Overview", description: "View district service booking KPIs and recent activity." },
    ],
  },
  technicians: {
    key: "technicians",
    label: "Technician Management",
    description: "Manage technicians, KYC/bank verification, training, base location, district coverage, and work status inside assigned districts.",
    paths: ["/admin-management", "/skill-requests"],
    actions: [
      { key: "view", label: "View Technicians", description: "View technician profiles, KYC, bank details, and wallet summaries in assigned districts." },
      { key: "verify_kyc", label: "Verify KYC, Bank & GSTIN", description: "Approve, reject, or update technician KYC, bank, and GSTIN details." },
      { key: "manage_training", label: "Manage Training", description: "Mark technician onboarding/training completed or pending." },
      { key: "manage_work_status", label: "Manage Work Status", description: "Approve, set pending, or suspend technicians in assigned districts." },
      { key: "manage_base_location", label: "Manage Base Location", description: "Set or verify technician service base origin in assigned districts." },
      { key: "manage_district_coverage", label: "Manage District Coverage", description: "Grant or revoke assigned district coverage for technicians." },
      { key: "manage_skills", label: "Review Skill Requests", description: "Approve or reject technician requests to add a service skill." },
    ],
  },
  users: {
    key: "users",
    label: "User Management",
    description: "View and support customers located or booking in assigned districts.",
    paths: ["/user-management"],
    actions: [
      { key: "view", label: "View Customers", description: "View customer profiles, addresses, and booking history in assigned districts." },
      { key: "allocate_technician", label: "Allocate Technician", description: "Assist with customer technician allocation inside assigned districts." },
    ],
  },
  city_zones: {
    key: "city_zones",
    label: "City & Zones",
    description: "Manage zones, service availability, district toggles, and technician zone coverage inside assigned districts (creating/deleting Districts and deleting zones stay Owner-only).",
    paths: ["/city-zones", "/city-zones/edit-district/:id", "/city-zones/create-zone", "/city-zones/edit-zone/:id"],
    actions: [
      { key: "view", label: "View Districts & Zones", description: "View assigned districts, city zones, spatial hierarchy, and live monitors." },
      { key: "manage_zones", label: "Manage City Zones", description: "Create, edit, or toggle micro-zones inside assigned districts. Deleting zones stays Owner-only." },
      { key: "manage_service_availability", label: "Manage Service Availability", description: "Toggle service availability matrix and zone-service mappings in assigned districts." },
      { key: "manage_district_flags", label: "Manage District Flags", description: "Toggle registration, job dispatch, and active status on assigned districts." },
      { key: "manage_tech_coverage", label: "Manage Technician Zone Coverage", description: "Grant or revoke technician permissions inside assigned districts." },
    ],
  },
  scheduling: {
    key: "scheduling",
    label: "Scheduling & Dispatch",
    description: "Manage scheduled job pool, live bookings, dispatch outbox, no-show claims, and zone health inside assigned districts.",
    paths: ["/scheduling-ops", "/dispatch-ops"],
    actions: [
      { key: "view", label: "View Scheduling & Dispatch", description: "View scheduled pool, bookings, dispatch queue, zone health, and metrics for assigned districts." },
      { key: "assign_dispatch", label: "Assign & Dispatch Bookings", description: "Manually assign/reassign bookings, notify technicians, and retry/rebroadcast dispatch items." },
      { key: "modify_bookings", label: "Cancel, Reschedule & Archive", description: "Cancel, reschedule, soft-archive bookings, and review customer no-show claims in assigned districts." },
    ],
  },
  complaints: {
    key: "complaints",
    label: "Complaint Management",
    description: "Investigate complaints, update statuses, and adjudicate penalties inside assigned districts (cash refunds stay Owner-only).",
    paths: ["/complaints"],
    actions: [
      { key: "view", label: "View Complaints", description: "View complaints and evidence linked to assigned districts." },
      { key: "manage_complaints", label: "Investigate & Update Status", description: "Assign, add notes, request info, update status, or dismiss complaints." },
      { key: "record_manual_refund", label: "Record Manual Bank Refunds", description: "Record an externally completed customer bank transfer with UTR and proof after Owner/Finance approval." },
      { key: "abandon_refunds", label: "Request / Review Refund Abandonment", description: "Request refund abandonment or review its compensating Finance approval. Owner/Finance approval remains distinct from the requester." },
      { key: "adjudicate_penalties", label: "Approve / Reject / Waive Penalties", description: "Recommend, approve, reject, or waive penalties and penalty reversals in assigned districts." },
    ],
  },
  ratings: {
    key: "ratings",
    label: "Ratings & Reviews",
    description: "View and moderate customer ratings and reviews inside assigned districts (deleting ratings stays Owner-only).",
    paths: ["/reports-ratings"],
    actions: [
      { key: "view", label: "View Ratings", description: "View ratings and reviews for bookings and technicians in assigned districts." },
      { key: "edit", label: "Edit / Moderate Ratings", description: "Edit or moderate rating comments and scores in assigned districts." },
    ],
  },
});

export const OWNER_ONLY_MODULES = Object.freeze([
  { key: "credentials", label: "Credentials Management", reason: "Create/edit Owner & Admin accounts and roles." },
  { key: "permissions", label: "Admin Permissions & Governance", reason: "Assign districts and screen permissions to Admins." },
  { key: "products", label: "Product Management & Insights", reason: "Global product catalog and sales analytics." },
  { key: "services", label: "Service Management", reason: "Global service catalog, pricing, and base commission rules." },
  { key: "finance", label: "Finance Tracking", reason: "Global revenue ledger and financial breakdown." },
  { key: "payouts", label: "Pay to Technician & Wallet Freeze", reason: "Technician bank payouts, wallet adjustments, and payout holds." },
  { key: "commissions", label: "Commission Management", reason: "Platform commission rules and GST settings." },
  { key: "rewards", label: "Rewards Management", reason: "Global loyalty & reward policy configuration." },
  { key: "districts_master", label: "Create / Delete Top-Level Districts", reason: "Adding or removing operational districts is Owner-only." },
  { key: "system_configs", label: "Global Controls & Destructive Deletes", reason: "Global dispatch worker, pool timing rules, customer bank refunds, and every destructive delete action." },
]);

export const ADMIN_MODULE_KEYS = Object.freeze(Object.keys(ADMIN_MODULES));

/**
 * Normalize raw adminPermissions into canonical shape:
 * {
 *   [moduleKey]: { enabled: boolean, actions: string[] }
 * }
 * Unknown keys/actions (including Owner-only modules) are stripped.
 */
export const normalizeAdminPermissions = (raw) => {
  const input = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const normalized = {};

  for (const moduleKey of ADMIN_MODULE_KEYS) {
    const def = ADMIN_MODULES[moduleKey];
    const allowedActionKeys = def.actions.map((a) => a.key);
    const entry = input[moduleKey];

    let enabled = false;
    let actions = [];

    if (typeof entry === "boolean") {
      enabled = entry;
      actions = entry ? [...allowedActionKeys] : [];
    } else if (entry && typeof entry === "object") {
      const rawActions = Array.isArray(entry.actions)
        ? entry.actions.map((a) => String(a).trim()).filter((a) => allowedActionKeys.includes(a))
        : [];
      const uniqueActions = Array.from(new Set(rawActions));
      enabled = Boolean(entry.enabled);
      if (enabled) {
        // Ensure "view" is always included when a module is enabled
        if (allowedActionKeys.includes("view") && !uniqueActions.includes("view")) {
          uniqueActions.unshift("view");
        }
        actions = uniqueActions.length > 0 ? uniqueActions : ["view"];
      } else {
        actions = [];
      }
    }

    normalized[moduleKey] = {
      enabled,
      actions,
    };
  }

  return normalized;
};

/**
 * Full-district preset: grants all 7 district operational screens and all district-level actions.
 */
export const buildFullDistrictAdminPermissions = () => {
  const preset = {};
  for (const moduleKey of ADMIN_MODULE_KEYS) {
    preset[moduleKey] = {
      enabled: true,
      actions: ADMIN_MODULES[moduleKey].actions.map((a) => a.key),
    };
  }
  return preset;
};

/**
 * Evaluate whether an Admin or Owner user has permission for (moduleKey, actionKey).
 */
export const hasScreenPermission = (user, moduleKey, actionKey = null) => {
  const role = String(user?.role || "").trim().toLowerCase();
  if (role === "owner") return true;
  if (role !== "admin") return false;

  const def = ADMIN_MODULES[moduleKey];
  if (!def) return false;

  const perms = user?.adminPermissions;
  if (!perms || typeof perms !== "object") return false;

  const mod = perms[moduleKey];
  if (!mod || mod.enabled !== true) return false;

  if (!actionKey) return true;
  return Array.isArray(mod.actions) && mod.actions.includes(actionKey);
};

export const countEnabledModules = (perms) => {
  const normalized = normalizeAdminPermissions(perms);
  return ADMIN_MODULE_KEYS.filter((k) => normalized[k]?.enabled).length;
};
