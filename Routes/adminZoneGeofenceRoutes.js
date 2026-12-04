import express from "express";
import {
  Auth,
  authorizeRoles,
  requireAnyScreenPermission,
  requireScreenPermission,
} from "../Middleware/Auth.js";
import {
  createDistrict,
  updateDistrict,
  listDistricts,
  createCityZone,
  listCityZones,
  grantDistrictPermission,
  revokeDistrictPermission,
  getImpactAnalysis,
  getSpatialHierarchy,
  getDistrictDashboardDetails,
  inspectJobLocation,
  rollbackPolygonVersion,
  getZoneHealthDashboard,
  listAdminTechnicians,
  getAdminTechnicianDetails,
  updateTechnicianVerification,
  getJobBroadcastAudit,
  validatePolygonPreview,
} from "../Controllers/adminZoneGeofenceController.js";

const router = express.Router();

// Protect all routes with Auth and Admin/Owner role check
router.use(Auth, authorizeRoles("Admin", "Owner"));

const anyOperationalScreen = requireAnyScreenPermission([
  ["dashboard", "view"],
  ["technicians", "view"],
  ["users", "view"],
  ["city_zones", "view"],
  ["scheduling", "view"],
  ["complaints", "view"],
  ["ratings", "view"],
]);

/* ================= DISTRICT ROUTES ================= */
router.post("/districts", authorizeRoles("Owner"), createDistrict);
router.put("/districts/:id", requireScreenPermission("city_zones", "manage_district_flags"), updateDistrict);
router.get("/districts", anyOperationalScreen, listDistricts);
router.get("/districts/:id/dashboard", requireScreenPermission("city_zones", "view"), getDistrictDashboardDetails);

/* ================= CITY ZONE ROUTES ================= */
router.post("/city-zones", requireScreenPermission("city_zones", "manage_zones"), createCityZone);
router.get("/city-zones", requireScreenPermission("city_zones", "view"), listCityZones);

/* ================= TECHNICIAN ZONE/GEOFENCE ROUTES ================= */
router.get(
  "/technicians",
  requireAnyScreenPermission([
    ["city_zones", "view"],
    ["technicians", "view"],
    ["scheduling", "view"],
  ]),
  listAdminTechnicians
);
router.get(
  "/technicians/:id/details",
  requireAnyScreenPermission([
    ["city_zones", "view"],
    ["technicians", "view"],
    ["scheduling", "view"],
  ]),
  getAdminTechnicianDetails
);
router.post(
  "/technicians/:id/verification",
  requireScreenPermission("technicians", "manage_work_status"),
  updateTechnicianVerification
);
router.post(
  "/technicians/grant-district",
  requireAnyScreenPermission([
    ["city_zones", "manage_tech_coverage"],
    ["technicians", "manage_district_coverage"],
  ]),
  grantDistrictPermission
);
router.post(
  "/technicians/revoke-district",
  requireAnyScreenPermission([
    ["city_zones", "manage_tech_coverage"],
    ["technicians", "manage_district_coverage"],
  ]),
  revokeDistrictPermission
);

/* ================= HIERARCHY, BROADCAST AUDIT & DIAGNOSTICS ================= */
router.get("/spatial-hierarchy", requireScreenPermission("city_zones", "view"), getSpatialHierarchy);
router.get("/impact-analysis", requireScreenPermission("city_zones", "view"), getImpactAnalysis);
router.get(
  "/jobs/:bookingId/location-inspect",
  requireAnyScreenPermission([
    ["city_zones", "view"],
    ["scheduling", "view"],
  ]),
  inspectJobLocation
);
router.get(
  "/jobs/:bookingId/broadcast-audit",
  requireAnyScreenPermission([
    ["city_zones", "view"],
    ["scheduling", "view"],
  ]),
  getJobBroadcastAudit
);
router.get(
  "/zone-health-dashboard",
  requireAnyScreenPermission([
    ["city_zones", "view"],
    ["scheduling", "view"],
  ]),
  getZoneHealthDashboard
);
router.get(
  "/health-dashboard",
  requireAnyScreenPermission([
    ["city_zones", "view"],
    ["scheduling", "view"],
  ]),
  getZoneHealthDashboard
);
router.get("/live-monitor", anyOperationalScreen, listDistricts);
router.post("/polygons/rollback", requireScreenPermission("city_zones", "manage_zones"), rollbackPolygonVersion);
router.post("/validate-polygon", requireScreenPermission("city_zones", "manage_zones"), validatePolygonPreview);

export default router;
