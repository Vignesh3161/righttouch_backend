import mongoose from "mongoose";
import dotenv from "dotenv";
dotenv.config();

import Category from "../Schemas/Category.js";
import Service from "../Schemas/Service.js";
import Product from "../Schemas/Product.js";
import User from "../Schemas/User.js";
import { syncServiceToZones } from "../Services/zoneWriteService.js";

const APPLY = process.argv.includes("--apply");

const categories = [
  {
    category: "Air Conditioner Services",
    description:
      "Installation, deep cleaning, gas top-up and repair services for split and window air conditioners.",
    categoryType: "service",
  },
  {
    category: "Washing Machine Services",
    description:
      "Repair, installation and maintenance services for front-load and top-load washing machines.",
    categoryType: "service",
  },
  {
    category: "Air Conditioners",
    description:
      "Split, window and inverter air conditioners for residential and commercial use.",
    categoryType: "product",
  },
  {
    category: "Washing Machines",
    description:
      "Front-load and top-load washing machines with installation and AMC options.",
    categoryType: "product",
  },
];

const services = [
  {
    categoryName: "Air Conditioner Services",
    data: {
      serviceName: "Split AC Deep Cleaning & Gas Top-Up",
      description:
        "Complete deep cleaning of split AC indoor and outdoor units including coil, filter, blower and drain cleaning, followed by a refrigerant pressure check and gas top-up up to 200g. The service ends with a cooling performance test.",
      serviceType: "Maintenance",
      pricingType: "fixed",
      serviceCost: 1499,
      minimumVisitCharge: 199,
      serviceDiscountPercentage: 10,
      commissionPercentage: 12,
      whatIncluded: [
        "Deep cleaning of indoor and outdoor units",
        "Coil, filter and blower cleaning",
        "Drain pipe flushing",
        "Gas pressure check and top-up up to 200g",
        "Post-service cooling performance test",
      ],
      whatNotIncluded: [
        "Spare parts replacement",
        "Copper pipe extension",
        "Wall cutting or civil work",
        "Stabilizer repair",
      ],
      serviceImages: [
        "https://placehold.co/1200x800/0f766e/ffffff/png?text=Split+AC+Deep+Clean",
        "https://placehold.co/1200x800/115e59/ffffff/png?text=AC+Gas+Top-Up",
      ],
      serviceHighlights: [
        "Trained AC technicians",
        "90-minute service",
        "30-day service warranty",
        "Eco-friendly cleaning chemicals",
      ],
      serviceWarranty: "30 days",
      frequentlyAskedQuestions: [
        "How long does the service take? — Approximately 90 minutes per unit depending on condition.",
        "Is gas top-up included? — Up to 200g is included; additional gas is charged separately.",
        "Do you clean the outdoor unit? — Yes, both indoor and outdoor units are cleaned.",
      ],
      supportedBrands: ["Daikin", "LG", "Samsung", "Voltas", "Hitachi", "Blue Star"],
      rectifyMethod: [
        "Pressure test the refrigerant circuit",
        "Clean condenser and evaporator coils",
        "Flush the drain line",
        "Verify cooling performance after service",
      ],
      faultReasons: [
        "Low cooling due to dust-clogged filters",
        "Restricted airflow from dirty coils",
        "Blocked drain line causing water leakage",
        "Low refrigerant pressure",
      ],
      toolsEquipments: [
        "Vacuum pump",
        "Pressure gauge manifold",
        "Fin comb",
        "Coil cleaning spray",
        "Drain flushing pump",
      ],
      serviceChecklist: [
        "Inspect indoor and outdoor units",
        "Clean filters and coils",
        "Flush drain pipe",
        "Check gas pressure",
        "Test cooling and airflow",
      ],
      requiresSpareParts: true,
      duration: "90 mins",
      durationMinutes: 90,
      siteVisitRequired: false,
      isPopular: true,
      isRecommended: true,
      isActive: true,
      zoneRestricted: false,
    },
  },
  {
    categoryName: "Washing Machine Services",
    data: {
      serviceName: "Front-Load Washing Machine Drum Repair",
      description:
        "Diagnosis and repair of front-load washing machine drum, bearing and spider assembly issues. Includes drum removal, bearing replacement, alignment, leak testing and a full wash-cycle verification.",
      serviceType: "Repair",
      pricingType: "fixed",
      serviceCost: 2499,
      minimumVisitCharge: 299,
      serviceDiscountPercentage: 0,
      commissionPercentage: 15,
      whatIncluded: [
        "Drum and bearing inspection",
        "Bearing and spider assembly replacement",
        "Drum alignment and resealing",
        "Leak and vibration test",
        "Full wash-cycle verification",
      ],
      whatNotIncluded: [
        "Motor replacement",
        "PCB or control board repair",
        "Door lock assembly replacement",
        "Water inlet or drain pump replacement",
      ],
      serviceImages: [
        "https://placehold.co/1200x800/1d4ed8/ffffff/png?text=Washing+Machine+Repair",
        "https://placehold.co/1200x800/1e40af/ffffff/png?text=Drum+Repair",
      ],
      serviceHighlights: [
        "Experienced appliance technicians",
        "Genuine spare parts",
        "90-day repair warranty",
        "Same-day diagnosis available",
      ],
      serviceWarranty: "90 days",
      frequentlyAskedQuestions: [
        "How long does the repair take? — Around 120 minutes for most front-load models.",
        "Are spare parts included? — Bearings and seals are included; other parts are quoted separately.",
        "Is there a warranty on the repair? — Yes, the repair carries a 90-day warranty.",
      ],
      supportedBrands: ["LG", "Samsung", "Bosch", "IFB", "Whirlpool", "Haier"],
      rectifyMethod: [
        "Inspect drum bearings and spider assembly",
        "Replace worn bearings and seals",
        "Realign and reseal the drum",
        "Run a full wash cycle and check for leaks",
      ],
      faultReasons: [
        "Worn drum bearings causing loud noise",
        "Broken spider arm causing drum wobble",
        "Water leakage from the drum seal",
        "Drum not spinning due to coupling failure",
      ],
      toolsEquipments: [
        "Bearing puller",
        "Torque wrench",
        "Silicone sealant",
        "Vibration meter",
        "Multimeter",
      ],
      serviceChecklist: [
        "Disconnect power and water supply",
        "Remove and inspect the drum",
        "Replace bearings and seals",
        "Reassemble and align the drum",
        "Run a leak and spin test",
      ],
      requiresSpareParts: true,
      duration: "120 mins",
      durationMinutes: 120,
      siteVisitRequired: false,
      isPopular: false,
      isRecommended: true,
      isActive: true,
      zoneRestricted: false,
    },
  },
];

const products = [
  {
    categoryName: "Air Conditioners",
    data: {
      productName: "1.5 Ton 5 Star Inverter Split Air Conditioner",
      productType: "Hardware",
      description:
        "Energy-efficient 1.5 ton 5 star inverter split air conditioner with dual inverter compressor, R32 refrigerant and a copper condenser. Suitable for bedrooms and small living rooms up to 180 sq.ft.",
      pricingModel: "fixed",
      estimatedPriceFrom: 38999,
      estimatedPriceTo: 45999,
      estimatedPriceFromPaise: 3899900,
      estimatedPriceToPaise: 4599900,
      productGst: 18,
      quoteRequired: false,
      siteInspectionRequired: true,
      installationDuration: "3-4 hours",
      usageType: "Residential",
      whatIncluded: [
        "Indoor and outdoor unit installation",
        "Standard copper piping up to 3 metres",
        "Wall bracket and drain pipe",
        "Vacuuming and gas leak test",
        "Demo of operating modes and remote",
      ],
      whatNotIncluded: [
        "Extra copper piping beyond 3 metres",
        "Wall cutting or civil work",
        "Stabilizer and electrical wiring",
        "Annual maintenance contract",
      ],
      productImages: [
        "https://placehold.co/1200x800/e2e8f0/0f172a/png?text=1.5+Ton+Inverter+Split+AC",
        "https://placehold.co/1200x800/cbd5e1/0f172a/png?text=Split+AC+Product",
      ],
      technicalSpecifications: {
        capacity: "1.5 Ton",
        starRating: "5 Star (BEE)",
        inverter: "Yes, dual inverter",
        refrigerant: "R32",
        coverageArea: "Up to 180 sq.ft.",
        noiseLevel: "32 dB (indoor)",
      },
      warrantyPeriod: "10 years compressor, 5 years PCB, 1 year product",
      amcAvailable: true,
      amcPricePerYear: 3499,
      complianceCertificates: [
        "BEE 5 Star Rating",
        "ISI Certified",
        "RoHS Compliant",
      ],
      faqs: [
        {
          question: "Is installation included in the price?",
          answer:
            "Standard installation with up to 3 metres of copper piping is included. Extra piping and civil work are charged separately.",
        },
        {
          question: "What is the warranty period?",
          answer:
            "The product carries 10 years compressor warranty, 5 years PCB warranty and 1 year comprehensive product warranty.",
        },
        {
          question: "Does it work with a stabilizer?",
          answer:
            "The inverter model is designed to operate on a stable power supply, but a stabilizer is recommended in areas with frequent voltage fluctuations.",
        },
      ],
      isActive: true,
    },
  },
  {
    categoryName: "Washing Machines",
    data: {
      productName: "7 Kg Front Load Washing Machine",
      productType: "Hardware",
      description:
        "7 kg front-load washing machine with 14 wash programs, 1200 RPM spin speed and a 5 star energy rating. Ideal for families of 3 to 5 members.",
      pricingModel: "fixed",
      estimatedPriceFrom: 28999,
      estimatedPriceTo: 33999,
      estimatedPriceFromPaise: 2899900,
      estimatedPriceToPaise: 3399900,
      productGst: 18,
      quoteRequired: false,
      siteInspectionRequired: true,
      installationDuration: "2-3 hours",
      usageType: "Residential",
      whatIncluded: [
        "Standard installation and levelling",
        "Inlet and drain hose connection",
        "Water inlet tap adapter",
        "Power-on and wash-cycle demo",
        "Removal of packing materials",
      ],
      whatNotIncluded: [
        "Plumbing modifications",
        "Electrical socket installation",
        "Extended warranty",
        "Dismantling or relocation",
      ],
      productImages: [
        "https://placehold.co/1200x800/dbeafe/1e3a8a/png?text=7+Kg+Front+Load+Washer",
        "https://placehold.co/1200x800/bfdbfe/1e3a8a/png?text=Front+Load+Washer",
      ],
      technicalSpecifications: {
        capacity: "7 Kg",
        washPrograms: "14",
        spinSpeed: "1200 RPM",
        energyRating: "5 Star (BEE)",
        drumType: "Front Load",
        wifi: "No",
      },
      warrantyPeriod: "2 years comprehensive, 10 years motor",
      amcAvailable: true,
      amcPricePerYear: 2499,
      complianceCertificates: ["BEE 5 Star Rating", "ISI Certified"],
      faqs: [
        {
          question: "Is installation included in the price?",
          answer:
            "Standard installation with inlet and drain hose connection is included. Plumbing modifications are charged separately.",
        },
        {
          question: "What is the warranty period?",
          answer:
            "The product carries a 2-year comprehensive warranty and a 10-year motor warranty.",
        },
        {
          question: "Can it be used with a hard water supply?",
          answer:
            "Yes, the machine supports hard water, but using a water softener is recommended to protect the drum and heating element.",
        },
      ],
      isActive: true,
    },
  },
];

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const nameRegex = (value) => new RegExp(`^${escapeRegex(value)}$`, "i");

const formatInr = (value) =>
  `₹${Number(value || 0).toLocaleString("en-IN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;

async function ensureCategory(def) {
  const existing = await Category.findOne({
    category: nameRegex(def.category),
    categoryType: def.categoryType,
  });

  if (existing) {
    console.log(
      `[SKIP] category ${def.categoryType} "${def.category}" (${existing._id})`
    );
    return { doc: existing, created: false };
  }

  if (!APPLY) {
    console.log(`[PLAN] category ${def.categoryType} "${def.category}"`);
    return { doc: null, created: true };
  }

  const doc = await Category.create(def);
  console.log(
    `[CREATE] category ${def.categoryType} "${def.category}" (${doc._id})`
  );
  return { doc, created: true };
}

async function ensureService(entry, categoryId, actorId) {
  const { categoryName, data } = entry;
  const existing = categoryId
    ? await Service.findOne({
        serviceName: nameRegex(data.serviceName),
        categoryId,
        deletedAt: null,
      })
    : null;

  if (existing) {
    console.log(`[SKIP] service "${data.serviceName}" (${existing._id})`);
    if (APPLY) {
      const sync = await syncServiceToZones({
        serviceId: existing._id,
        actorId,
      });
      console.log(
        `[SYNC] service "${data.serviceName}" zones total=${sync.total} enabled=${sync.enabled} disabled=${sync.disabled}`
      );
    }
    return { created: false, doc: existing };
  }

  if (!APPLY) {
    console.log(
      `[PLAN] service "${data.serviceName}" under "${categoryName}" cost=${formatInr(
        data.serviceCost
      )} discount=${data.serviceDiscountPercentage}% commission=${
        data.commissionPercentage
      }%`
    );
    return { created: true, doc: null };
  }

  if (!categoryId) {
    throw new Error(`Category not found for service "${data.serviceName}"`);
  }

  const doc = await Service.create({ ...data, categoryId });
  const sync = await syncServiceToZones({ serviceId: doc._id, actorId });

  console.log(
    `[CREATE] service "${doc.serviceName}" (${doc._id}) selling=${formatInr(
      doc.discountedPrice
    )} commission=${formatInr(doc.commissionAmount)} technician=${formatInr(
      doc.technicianAmount
    )}`
  );
  console.log(
    `[SYNC] service "${doc.serviceName}" zones total=${sync.total} enabled=${sync.enabled} disabled=${sync.disabled}`
  );

  return { created: true, doc };
}

async function ensureProduct(entry, categoryId) {
  const { categoryName, data } = entry;
  const existing = categoryId
    ? await Product.findOne({
        productName: nameRegex(data.productName),
        categoryId,
      })
    : null;

  if (existing) {
    console.log(`[SKIP] product "${data.productName}" (${existing._id})`);
    return { created: false, doc: existing };
  }

  if (!APPLY) {
    console.log(
      `[PLAN] product "${data.productName}" under "${categoryName}" price=${formatInr(
        data.estimatedPriceFrom
      )}-${formatInr(data.estimatedPriceTo)}`
    );
    return { created: true, doc: null };
  }

  if (!categoryId) {
    throw new Error(`Category not found for product "${data.productName}"`);
  }

  const doc = await Product.create({ ...data, categoryId });
  console.log(
    `[CREATE] product "${doc.productName}" (${doc._id}) price=${formatInr(
      doc.estimatedPriceFrom
    )}-${formatInr(doc.estimatedPriceTo)}`
  );
  return { created: true, doc };
}

async function run() {
  if (!process.env.MONGO_URI) {
    console.error("MONGO_URI is not set in environment.");
    process.exit(1);
  }

  console.log(
    APPLY
      ? "Mode: APPLY (writing to MongoDB)"
      : "Mode: DRY RUN (no writes). Re-run with --apply to persist."
  );

  await mongoose.connect(process.env.MONGO_URI, {
    serverSelectionTimeoutMS: 10000,
  });

  try {
    const owner = await User.findOne({ role: "Owner" }).select("_id").lean();
    const actorId = owner?._id || null;
    if (actorId) console.log(`Actor: Owner ${actorId}`);

    const categoryDocs = new Map();
    let categoriesCreated = 0;
    let categoriesSkipped = 0;

    for (const def of categories) {
      const result = await ensureCategory(def);
      categoryDocs.set(`${def.categoryType}:${def.category}`, result.doc);
      if (result.created) categoriesCreated += 1;
      else categoriesSkipped += 1;
    }

    let servicesCreated = 0;
    let servicesSkipped = 0;

    for (const entry of services) {
      const category = categoryDocs.get(`service:${entry.categoryName}`);
      const result = await ensureService(
        entry,
        category?._id || null,
        actorId
      );
      if (result.created) servicesCreated += 1;
      else servicesSkipped += 1;
    }

    let productsCreated = 0;
    let productsSkipped = 0;

    for (const entry of products) {
      const category = categoryDocs.get(`product:${entry.categoryName}`);
      const result = await ensureProduct(entry, category?._id || null);
      if (result.created) productsCreated += 1;
      else productsSkipped += 1;
    }

    console.log(
      `Summary: categories created=${categoriesCreated} skipped=${categoriesSkipped}; services created=${servicesCreated} skipped=${servicesSkipped}; products created=${productsCreated} skipped=${productsSkipped}`
    );

    if (!APPLY) {
      console.log(
        "Dry run complete. Re-run with --apply to write these records."
      );
    }
  } finally {
    await mongoose.disconnect();
  }
}

run().catch((err) => {
  console.error("seedDetailedCatalog failed:", err);
  process.exit(1);
});
