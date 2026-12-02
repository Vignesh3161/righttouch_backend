import express from "express";
import {
  Auth,
  authorizeRoles,
  requireAnyScreenPermission,
  requireScreenPermission,
} from "../Middleware/Auth.js";
import {
  listOperationalCities,
  getOperationalCityById,
  getActiveOperationalCity,
  getActivePolygons,
  createOperationalCity,
  updateOperationalCity,
  updateDistrictStatus,
  updateDistrictRegistration,
  updateDistrictJobs,
  getDistrictTechnicians,
  activateOperationalCity,
  deleteOperationalCity,
} from "../Controllers/operationalCityController.js";

const router = express.Router();
const admin = authorizeRoles("Admin", "Owner");
const ownerOnly = authorizeRoles("Owner");

/**
 * @openapi
 * components:
 *   schemas:
 *     OperationalDistrict:
 *       type: object
 *       properties:
 *         _id:
 *           type: string
 *           example: "65f987654321fedcba543210"
 *         name:
 *           type: string
 *           example: "Madurai District"
 *         city:
 *           type: string
 *           example: "Madurai"
 *         state:
 *           type: string
 *           example: "Tamil Nadu"
 *         country:
 *           type: string
 *           example: "India"
 *         active:
 *           type: boolean
 *           example: true
 *         isRegistrationEnabled:
 *           type: boolean
 *           example: true
 *         isJobEnabled:
 *           type: boolean
 *           example: true
 *         polygon:
 *           type: object
 *           properties:
 *             type:
 *               type: string
 *               example: "Polygon"
 *             coordinates:
 *               type: array
 *               items:
 *                 type: array
 *                 items:
 *                   type: array
 *                   items:
 *                     type: number
 */

/* ================= OPERATIONAL CITY / DISTRICT MASTER ROUTES (Admin/Owner) ================= */

/**
 * @openapi
 * /admin/districts:
 *   get:
 *     summary: List all operational districts / cities
 *     tags:
 *       - Admin - Operational Districts
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: active
 *         schema:
 *           type: boolean
 *         description: Filter by active status
 *     responses:
 *       200:
 *         description: List of districts retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   example: true
 *                 districts:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/OperationalDistrict'
 *   post:
 *     summary: Create a new operational district / city with boundary polygon
 *     tags:
 *       - Admin - Operational Districts
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - name
 *             properties:
 *               name:
 *                 type: string
 *                 example: "Madurai District"
 *               city:
 *                 type: string
 *                 example: "Madurai"
 *               state:
 *                 type: string
 *                 example: "Tamil Nadu"
 *               country:
 *                 type: string
 *                 example: "India"
 *               polygon:
 *                 type: object
 *                 description: GeoJSON Polygon definition
 *     responses:
 *       201:
 *         description: Operational district created successfully
 *       400:
 *         description: Validation failed
 */
router.get("/districts", Auth, listOperationalCities);
router.get("/operational-cities", Auth, listOperationalCities);
router.get("/admin/districts", Auth, listOperationalCities);

/**
 * @openapi
 * /admin/operational-cities/active:
 *   get:
 *     summary: Get single active operational city / district
 *     tags:
 *       - Admin - Operational Districts
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Active city returned
 */
router.get("/operational-cities/active", Auth, getActiveOperationalCity);

/**
 * @openapi
 * /admin/operational-cities/polygons:
 *   get:
 *     summary: Get all active polygons for operational districts
 *     tags:
 *       - Admin - Operational Districts
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Active polygons list returned
 */
router.get("/operational-cities/polygons", Auth, getActivePolygons);

/**
 * @openapi
 * /admin/districts/{id}:
 *   get:
 *     summary: Get single operational district by ID
 *     tags:
 *       - Admin - Operational Districts
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Operational district found
 *       404:
 *         description: District not found
 *   put:
 *     summary: Update an operational district
 *     tags:
 *       - Admin - Operational Districts
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *     responses:
 *       200:
 *         description: District updated successfully
 *   delete:
 *     summary: Delete an operational district
 *     tags:
 *       - Admin - Operational Districts
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: District deleted successfully
 */
router.get("/districts/:id", Auth, getOperationalCityById);
router.get("/operational-cities/:id", Auth, getOperationalCityById);
router.get("/admin/districts/:id", Auth, getOperationalCityById);

router.post("/districts", Auth, ownerOnly, createOperationalCity);
router.post("/operational-cities", Auth, ownerOnly, createOperationalCity);
router.post("/admin/districts", Auth, ownerOnly, createOperationalCity);

router.put("/districts/:id", Auth, admin, requireScreenPermission("city_zones", "manage_district_flags"), updateOperationalCity);
router.put("/operational-cities/:id", Auth, admin, requireScreenPermission("city_zones", "manage_district_flags"), updateOperationalCity);
router.put("/admin/districts/:id", Auth, admin, requireScreenPermission("city_zones", "manage_district_flags"), updateOperationalCity);

/**
 * @openapi
 * /admin/districts/{id}/status:
 *   patch:
 *     summary: Toggle district operational active/inactive status
 *     tags:
 *       - Admin - Operational Districts
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               active:
 *                 type: boolean
 *                 example: true
 *     responses:
 *       200:
 *         description: Status updated
 * /admin/districts/{id}/registration:
 *   patch:
 *     summary: Toggle technician registration flag for a district
 *     tags:
 *       - Admin - Operational Districts
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               isRegistrationEnabled:
 *                 type: boolean
 *                 example: true
 *     responses:
 *       200:
 *         description: Registration status updated
 * /admin/districts/{id}/jobs:
 *   patch:
 *     summary: Toggle job dispatch/booking flag for a district
 *     tags:
 *       - Admin - Operational Districts
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               isJobEnabled:
 *                 type: boolean
 *                 example: true
 *     responses:
 *       200:
 *         description: Jobs status updated
 * /admin/districts/{id}/technicians:
 *   get:
 *     summary: Get all technicians belonging or assigned to a district
 *     tags:
 *       - Admin - Operational Districts
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Technicians list returned
 */
router.patch("/districts/:id/status", Auth, admin, requireScreenPermission("city_zones", "manage_district_flags"), updateDistrictStatus);
router.patch("/districts/:id/registration", Auth, admin, requireScreenPermission("city_zones", "manage_district_flags"), updateDistrictRegistration);
router.patch("/districts/:id/jobs", Auth, admin, requireScreenPermission("city_zones", "manage_district_flags"), updateDistrictJobs);
router.get("/districts/:id/technicians", Auth, admin, requireAnyScreenPermission([["city_zones", "view"], ["technicians", "view"]]), getDistrictTechnicians);
router.patch("/admin/districts/:id/status", Auth, admin, requireScreenPermission("city_zones", "manage_district_flags"), updateDistrictStatus);
router.patch("/admin/districts/:id/registration", Auth, admin, requireScreenPermission("city_zones", "manage_district_flags"), updateDistrictRegistration);
router.patch("/admin/districts/:id/jobs", Auth, admin, requireScreenPermission("city_zones", "manage_district_flags"), updateDistrictJobs);
router.get("/admin/districts/:id/technicians", Auth, admin, requireAnyScreenPermission([["city_zones", "view"], ["technicians", "view"]]), getDistrictTechnicians);

/**
 * @openapi
 * /admin/operational-cities/{id}/activate:
 *   post:
 *     summary: Set a district as active
 *     tags:
 *       - Admin - Operational Districts
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: City activated
 */
router.post("/operational-cities/:id/activate", Auth, ownerOnly, activateOperationalCity);

router.delete("/districts/:id", Auth, ownerOnly, deleteOperationalCity);
router.delete("/operational-cities/:id", Auth, ownerOnly, deleteOperationalCity);
router.delete("/admin/districts/:id", Auth, ownerOnly, deleteOperationalCity);

export default router;