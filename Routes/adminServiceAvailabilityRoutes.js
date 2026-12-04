import express from "express";
import {
  Auth,
  authorizeRoles,
  requireAnyScreenPermission,
  requireScreenPermission,
} from "../Middleware/Auth.js";
import {
  createServiceAvailability,
  updateServiceAvailability,
  getServiceAvailability,
  deleteServiceAvailability,
  dispatchDiagnostics,
  getServiceZoneMatrix,
  getServiceZoneDetail,
  toggleZoneAvailability,
  bulkToggleZoneAvailability,
  clearDistrictZoneAvailability,
  toggleServiceStatus,
} from "../Controllers/adminServiceAvailabilityController.js";
import {
  getScheduleSlotSetting,
  setScheduleSlotSetting,
  resetScheduleSlotSetting,
} from "../Controllers/adminSettingsController.js";

const router = express.Router();

// Schedule slot configuration (global bookable days, window and slot count)
router.get(
  "/settings/schedule-slots",
  Auth,
  authorizeRoles("Admin", "Owner"),
  requireAnyScreenPermission([["scheduling", "view"], ["city_zones", "view"]]),
  getScheduleSlotSetting
);

router.put(
  "/settings/schedule-slots",
  Auth,
  authorizeRoles("Owner"),
  setScheduleSlotSetting
);

router.post(
  "/settings/schedule-slots/reset",
  Auth,
  authorizeRoles("Owner"),
  resetScheduleSlotSetting
);

// Service-Zone Matrix & Checklist APIs (Defined BEFORE generic /:id parameter route)
router.get(
  "/service-availability/matrix",
  Auth,
  authorizeRoles("Admin", "Owner"),
  requireScreenPermission("city_zones", "view"),
  getServiceZoneMatrix
);

router.get(
  "/service-availability/service/:serviceId/detail",
  Auth,
  authorizeRoles("Admin", "Owner"),
  requireScreenPermission("city_zones", "view"),
  getServiceZoneDetail
);

router.post(
  "/service-availability/toggle-zone",
  Auth,
  authorizeRoles("Admin", "Owner"),
  requireScreenPermission("city_zones", "manage_service_availability"),
  toggleZoneAvailability
);

router.post(
  "/service-availability/bulk-toggle-zones",
  Auth,
  authorizeRoles("Admin", "Owner"),
  requireScreenPermission("city_zones", "manage_service_availability"),
  bulkToggleZoneAvailability
);

router.post(
  "/service-availability/clear-district-zones",
  Auth,
  authorizeRoles("Admin", "Owner"),
  requireScreenPermission("city_zones", "manage_service_availability"),
  clearDistrictZoneAvailability
);

router.post(
  "/service-availability/toggle-service-status",
  Auth,
  authorizeRoles("Owner"),
  toggleServiceStatus
);

// Admin Service Availability CRUD
router.post(
  "/service-availability",
  Auth,
  authorizeRoles("Admin", "Owner"),
  requireScreenPermission("city_zones", "manage_service_availability"),
  createServiceAvailability
);

router.get(
  "/service-availability",
  Auth,
  authorizeRoles("Admin", "Owner"),
  requireScreenPermission("city_zones", "view"),
  getServiceAvailability
);

router.put(
  "/service-availability/:id",
  Auth,
  authorizeRoles("Admin", "Owner"),
  requireScreenPermission("city_zones", "manage_service_availability"),
  updateServiceAvailability
);

router.delete(
  "/service-availability/:id",
  Auth,
  authorizeRoles("Owner"),
  deleteServiceAvailability
);

// Diagnostic Health Screen Endpoint
router.get(
  "/dispatch-debug",
  Auth,
  authorizeRoles("Admin", "Owner"),
  requireScreenPermission("city_zones", "view"),
  dispatchDiagnostics
);

export default router;
