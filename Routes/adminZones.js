import express from "express";
import { Auth, authorizeRoles, requireScreenPermission } from "../Middleware/Auth.js";
import {
  listCityZones,
  getCityZone,
  createCityZone,
  updateCityZone,
  deleteCityZone,
  listZoneServiceMappings,
  createZoneServiceMappings,
  deleteZoneServiceMapping,
  toggleZoneServices,
  listZoneTechnicianCandidates,
} from "../Controllers/cityZoneController.js";

const router = express.Router();

router.use(Auth, authorizeRoles("Admin", "Owner"));

/* ================= CITY ZONES (Admin/Owner) ================= */

// List all zones (?operationalCityId=...&active=true|false)
router.get("/zones", requireScreenPermission("city_zones", "view"), listCityZones);

// Get single zone
router.get("/zones/:id", requireScreenPermission("city_zones", "view"), getCityZone);

// Create zone
router.post("/zones", requireScreenPermission("city_zones", "manage_zones"), createCityZone);

// Update zone
router.put("/zones/:id", requireScreenPermission("city_zones", "manage_zones"), updateCityZone);

// Delete zone
router.delete("/zones/:id", requireScreenPermission("city_zones", "manage_zones"), deleteCityZone);

/* ================= ZONE-SERVICE MAPPINGS (Admin/Owner) ================= */

// List mappings (?zoneId=...&serviceId=...)
router.get("/zone-mappings", requireScreenPermission("city_zones", "view"), listZoneServiceMappings);

// Create/upsert mappings (bulk)
router.post("/zone-mappings", requireScreenPermission("city_zones", "manage_service_availability"), createZoneServiceMappings);

// Delete a single mapping
router.delete("/zone-mappings/:zoneId/:serviceId", requireScreenPermission("city_zones", "manage_service_availability"), deleteZoneServiceMapping);

// Bulk toggle all services in a zone
router.put("/zones/:zoneId/services/toggle", requireScreenPermission("city_zones", "manage_service_availability"), toggleZoneServices);

// Technician candidates inside zone polygon but not yet approved (registration ≠ approval)
router.get("/zones/:zoneId/technician-candidates", requireScreenPermission("city_zones", "view"), listZoneTechnicianCandidates);

export default router;
