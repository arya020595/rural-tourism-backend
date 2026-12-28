const { Op } = require("sequelize");
const Booking = require("../models/bookingModel");
const BookingPackageCompany = require("../models/bookingPackageCompanyModel");
const {
  PACKAGE_ITEM_RECEIPT_ATTRIBUTES,
  toReceiptPackageItem,
  packageItemWhen,
} = require("../utils/packageItemFormat");
const Product = require("../models/productModel");
const UnifiedUser = require("../models/unifiedUserModel");
const Company = require("../models/companyModel");
const Role = require("../models/roleModel");
const {
  normalizeString,
  normalizeInt,
  normalizeNumber,
  normalizeNullableDate,
  normalizeWallClockDate,
  normalizeDateOnly,
  normalizeTimeOnly,
} = require("../utils/normalizers");
const { buildMeta } = require("../utils/helpers");
const { readAsBase64DataUri } = require("../utils/fileStorage");
const { BadRequestError } = require("./errors/AppError");

const ALLOWED_STATUSES = [
  "pending",
  "booked",
  "confirmed",
  "paid",
  "cancelled",
  "completed",
  "rejected",
];

const ALLOWED_BOOKING_TYPES = ["activity", "accommodation", "package"];
const ALLOWED_CUSTOMER_TYPES = ["tourist", "company"];

// Malaysia does not observe daylight saving, so this offset is constant
// year-round — safe to hardcode rather than depend on the server process's
// own TZ setting (which differs between local dev and staging/production).
const MALAYSIA_UTC_OFFSET_HOURS = 8;

/** Round a money amount to 2 decimal places (sen); passes null through. */
function roundMoney(value) {
  if (value === null || value === undefined) return value;
  return Math.round(value * 100) / 100;
}

/**
 * Builds the UTC instant corresponding to the start or end of a given
 * Malaysia-local calendar day (YYYY-MM-DD), independent of the server
 * process's own timezone.
 */
function buildMalaysiaDayBoundary(dateOnly, edge) {
  const [year, month, day] = dateOnly.split("-").map(Number);
  const hours = edge === "start" ? 0 : 23;
  const minutes = edge === "start" ? 0 : 59;
  const seconds = edge === "start" ? 0 : 59;
  const ms = edge === "start" ? 0 : 999;
  return new Date(
    Date.UTC(year, month - 1, day, hours - MALAYSIA_UTC_OFFSET_HOURS, minutes, seconds, ms),
  );
}

class BookingsService {
  parseStatusFilter(statusValue) {
    const raw = normalizeString(statusValue);
    if (!raw) return null;

    const statuses = raw
      .split(",")
      .map((item) => this.ensureStatusAllowed(item))
      .filter(Boolean);

    return Array.from(new Set(statuses));
  }

  parseDateRangeFilter(startDateRaw, endDateRaw) {
    if (
      (startDateRaw === undefined || startDateRaw === null || startDateRaw === "") &&
      (endDateRaw === undefined || endDateRaw === null || endDateRaw === "")
    ) {
      return null;
    }

    const startDateOnly =
      startDateRaw !== undefined && startDateRaw !== null && startDateRaw !== ""
        ? normalizeDateOnly(startDateRaw)
        : null;
    const endDateOnly =
      endDateRaw !== undefined && endDateRaw !== null && endDateRaw !== ""
        ? normalizeDateOnly(endDateRaw)
        : null;

    if (!startDateOnly && startDateRaw) {
      const error = new Error(
        "start_date must be a valid date in YYYY-MM-DD format",
      );
      error.statusCode = 400;
      throw error;
    }

    if (!endDateOnly && endDateRaw) {
      const error = new Error(
        "end_date must be a valid date in YYYY-MM-DD format",
      );
      error.statusCode = 400;
      throw error;
    }

    if (!startDateOnly || !endDateOnly) {
      const error = new Error("start_date and end_date must be provided together");
      error.statusCode = 400;
      throw error;
    }

    // Built using an explicit Malaysia (Asia/Kuala_Lumpur, UTC+8, no DST) offset
    // rather than the local Date constructor, which depends on the server
    // process's own TZ setting — local dev happened to run with
    // TZ=Asia/Kuala_Lumpur, but staging/production run in UTC, so the same
    // "local midnight" construction silently became a UTC-midnight bug again
    // there. Without this, any booking created between Malaysia midnight and
    // 8am has a UTC timestamp still on the *previous* UTC date, so it falls
    // outside the intended "today" window — see docs/debug/DEBUG_LOG_2026-10-04.md.
    const start = buildMalaysiaDayBoundary(startDateOnly, "start");
    const end = buildMalaysiaDayBoundary(endDateOnly, "end");

    if (end < start) {
      const error = new Error("end_date must be on or after start_date");
      error.statusCode = 400;
      throw error;
    }

    return { start, end };
  }

  ensureStatusAllowed(status) {
    const normalizedStatus = normalizeString(status).toLowerCase();

    if (!ALLOWED_STATUSES.includes(normalizedStatus)) {
      const error = new Error(
        `Invalid status. Allowed values: ${ALLOWED_STATUSES.join(", ")}`,
      );
      error.statusCode = 400;
      throw error;
    }

    return normalizedStatus;
  }

  ensureBookingTypeAllowed(type) {
    const normalizedType = normalizeString(type).toLowerCase();

    if (!ALLOWED_BOOKING_TYPES.includes(normalizedType)) {
      const error = new Error(
        `Invalid booking_type. Allowed values: ${ALLOWED_BOOKING_TYPES.join(", ")}`,
      );
      error.statusCode = 400;
      throw error;
    }

    return normalizedType;
  }

  ensureCustomerTypeAllowed(type) {
    const normalizedType = normalizeString(type).toLowerCase();

    if (!ALLOWED_CUSTOMER_TYPES.includes(normalizedType)) {
      const error = new Error(
        `Invalid customer_type. Allowed values: ${ALLOWED_CUSTOMER_TYPES.join(", ")}`,
      );
      error.statusCode = 400;
      throw error;
    }

    return normalizedType;
  }

  async resolveProductSnapshot(productId, bookingType, transaction = null) {
    const normalizedProductId = normalizeInt(productId, null);
    if (normalizedProductId === null) {
      const error = new Error("product_id must be an integer");
      error.statusCode = 400;
      throw error;
    }

    const normalizedBookingType = this.ensureBookingTypeAllowed(bookingType);

    const product = await Product.findByPk(normalizedProductId, {
      attributes: ["id", "name", "product_type"],
      transaction,
    });

    if (!product) {
      const error = new Error(
        `Product with id ${normalizedProductId} not found.`,
      );
      error.statusCode = 400;
      throw error;
    }

    if (product.product_type !== normalizedBookingType) {
      const error = new Error(
        `Selected product must be an ${normalizedBookingType} product.`,
      );
      error.statusCode = 400;
      throw error;
    }

    return {
      id: product.id,
      name: normalizeString(product.name),
      productType: product.product_type,
    };
  }

  /**
   * activity_date is the Malaysia date/time as the operator picked it, stored
   * "as typed" in the UTC fields (see normalizeWallClockDate) — the same on
   * every server, whatever its timezone. Readers must take the date/time
   * from the value directly, never convert it to Malaysia time again.
   */
  normalizeActivityDateTime(activityDateValue, bookingTimeValue) {
    const normalizedActivityDate = normalizeString(activityDateValue);
    if (!normalizedActivityDate) {
      return null;
    }

    if (/[T\s]\d{1,2}:\d{2}/.test(normalizedActivityDate)) {
      return normalizeWallClockDate(normalizedActivityDate);
    }

    const normalizedTime = normalizeString(bookingTimeValue);
    if (!normalizedTime) {
      return normalizeWallClockDate(normalizedActivityDate);
    }

    const dateOnly = normalizeDateOnly(normalizedActivityDate);
    if (!dateOnly) {
      return null;
    }

    const timeMatch = normalizedTime.match(
      /^([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/,
    );
    if (!timeMatch) {
      return null;
    }

    const hours = String(Number(timeMatch[1])).padStart(2, "0");
    const minutes = String(Number(timeMatch[2])).padStart(2, "0");
    const seconds = timeMatch[3]
      ? String(Number(timeMatch[3])).padStart(2, "0")
      : "00";

    return normalizeWallClockDate(`${dateOnly}T${hours}:${minutes}:${seconds}`);
  }

  computeNightDiff(checkInDate, checkOutDate) {
    const start = new Date(`${checkInDate}T00:00:00.000Z`);
    const end = new Date(`${checkOutDate}T00:00:00.000Z`);
    return Math.round((end.getTime() - start.getTime()) / 86400000);
  }

  validateStayFields(checkInDate, checkOutDate, totalOfNight, errors) {
    const hasAnyStayField =
      checkInDate !== null || checkOutDate !== null || totalOfNight !== null;

    if (!hasAnyStayField) {
      return { checkInDate: null, checkOutDate: null, totalOfNight: null };
    }

    if (!checkInDate) {
      errors.push("check_in_date is required when stay fields are provided");
    }

    if (!checkOutDate) {
      errors.push("check_out_date is required when stay fields are provided");
    }

    if (!checkInDate || !checkOutDate) {
      return { checkInDate, checkOutDate, totalOfNight };
    }

    const diffNights = this.computeNightDiff(checkInDate, checkOutDate);
    if (diffNights < 0) {
      errors.push("check_out_date must be on or after check_in_date");
      return { checkInDate, checkOutDate, totalOfNight };
    }

    if (totalOfNight === null) {
      return { checkInDate, checkOutDate, totalOfNight: diffNights };
    }

    if (totalOfNight < 0) {
      errors.push("total_of_night must be an integer >= 0");
      return { checkInDate, checkOutDate, totalOfNight };
    }

    if (totalOfNight !== diffNights) {
      errors.push(
        "total_of_night must match difference between check_in_date and check_out_date",
      );
    }

    return { checkInDate, checkOutDate, totalOfNight };
  }

  async resolveOperatorContext(authUser, transaction = null) {
    if (!authUser) {
      const error = new Error("Unauthorized. Please login first.");
      error.statusCode = 401;
      throw error;
    }

    const operatorUserId = normalizeInt(
      authUser.unified_user_id ?? authUser.id ?? authUser.legacy_user_id,
      null,
    );

    if (operatorUserId === null) {
      const error = new Error(
        "Invalid token payload: missing operator user id.",
      );
      error.statusCode = 401;
      throw error;
    }

    const user = await UnifiedUser.findByPk(operatorUserId, {
      attributes: ["id", "name", "username", "company_id"],
      transaction,
      include: [
        {
          model: Company,
          as: "company",
          required: false,
          attributes: ["id", "company_name"],
        },
      ],
    });

    if (!user) {
      const error = new Error("User not found.");
      error.statusCode = 404;
      throw error;
    }

    const userFullname =
      normalizeString(user.name) || normalizeString(user.username) || null;

    if (!userFullname) {
      const error = new Error("Operator full name is missing.");
      error.statusCode = 400;
      throw error;
    }

    const companyId = normalizeInt(user.company_id, null);
    const companyName = normalizeString(user.company?.company_name) || null;

    return {
      userId: operatorUserId,
      userFullname,
      companyId,
      companyName,
    };
  }

  isSuperadmin(authUser) {
    return (
      authUser?.role === "superadmin" ||
      (Array.isArray(authUser?.permissions) &&
        authUser.permissions.includes("*:*"))
    );
  }

  async resolveActorContext(authUser, transaction = null) {
    const operatorContext = await this.resolveOperatorContext(
      authUser,
      transaction,
    );

    return {
      ...operatorContext,
      isSuperadmin: this.isSuperadmin(authUser),
    };
  }

  async validateProductAccess(productId, actorContext, transaction = null) {
    const normalizedProductId = normalizeInt(productId, null);
    if (normalizedProductId === null) {
      const error = new Error("product_id must be an integer");
      error.statusCode = 400;
      throw error;
    }

    const product = await Product.findByPk(normalizedProductId, {
      attributes: ["id", "company_id", "name"],
      transaction,
    });

    if (!product) {
      const error = new Error("Invalid product_id");
      error.statusCode = 400;
      throw error;
    }

    if (actorContext.isSuperadmin) {
      return product;
    }

    const operatorCompanyId = normalizeInt(actorContext.companyId, null);
    const productCompanyId = normalizeInt(product.company_id, null);

    if (
      operatorCompanyId === null ||
      productCompanyId === null ||
      operatorCompanyId !== productCompanyId
    ) {
      const error = new Error(
        "Forbidden. You can only process bookings for products in your own company.",
      );
      error.statusCode = 403;
      throw error;
    }

    return product;
  }

  async resolveCompanySnapshot(
    companyId,
    fallbackName = "",
    transaction = null,
  ) {
    const normalizedCompanyId = normalizeInt(companyId, null);
    if (normalizedCompanyId === null) {
      const error = new Error("Company id must be an integer.");
      error.statusCode = 400;
      throw error;
    }

    const company = await Company.findByPk(normalizedCompanyId, {
      attributes: ["id", "company_name"],
      transaction,
    });

    if (!company) {
      const error = new Error(
        `Company with id ${normalizedCompanyId} not found.`,
      );
      error.statusCode = 400;
      throw error;
    }

    return {
      id: normalizedCompanyId,
      name:
        normalizeString(fallbackName) || normalizeString(company.company_name),
    };
  }

  async resolveCompanyAssociationId(companyId, transaction = null) {
    const normalizedCompanyId = normalizeInt(companyId, null);
    if (normalizedCompanyId === null) {
      const error = new Error("Company id must be an integer.");
      error.statusCode = 400;
      throw error;
    }

    // Collect all non-null association_ids for users belonging to this company
    const rows = await UnifiedUser.findAll({
      attributes: ["association_id", "id", "name"],
      where: {
        company_id: normalizedCompanyId,
        association_id: { [Op.not]: null },
      },
      transaction,
      raw: true,
    });

    if (!rows || rows.length === 0) {
      const error = new Error(
        `Company with id ${normalizedCompanyId} is not linked to an association.`,
      );
      error.statusCode = 400;
      throw error;
    }

    const assocSet = new Set(rows.map((r) => Number(r.association_id)));

    if (assocSet.size > 1) {
      // Ambiguous association mapping for this company — surface a clear error
      const details = rows
        .map(
          (r) => `user_id=${r.id} name="${r.name}" assoc=${r.association_id}`,
        )
        .join("; ");
      const error = new Error(
        `Company with id ${normalizedCompanyId} has multiple association_id values: ${[...assocSet].join(", ")}. Users: ${details}`,
      );
      error.statusCode = 400;
      throw error;
    }

    return Number([...assocSet][0]);
  }

  serializePackageCompany(record) {
    return {
      id: record.id,
      booking_package_id: record.bookingPackageId,
      referrer_id: record.referrerId,
      referral_company: record.referralCompany,
      referee_id: record.refereeId,
      referee_company: record.refereeCompany,
      description: record.description,
      per_price: record.perPrice,
      product_type: record.productType ?? null,
      activity_date: record.activityDate ?? null,
      check_in_date: record.checkInDate ?? null,
      check_out_date: record.checkOutDate ?? null,
      check_in_time: record.checkInTime ?? null,
      check_out_time: record.checkOutTime ?? null,
      created_at: record.created_at,
      updated_at: record.updated_at,
    };
  }

  serialize(record) {
    const packageCompanies = Array.isArray(record.package_companies)
      ? record.package_companies
      : [];

    return {
      id: record.id,
      idempotency_key: record.idempotencyKey,
      legacy_receipt_id: record.legacyReceiptId,
      // Migrated bookings show their original PE####### receipt number in
      // place of the internal id wherever a booking number is displayed;
      // native bookings (legacy_receipt_id null) show id as before — see
      // docs/LEGACY_DB_MIGRATION_ANALYSIS.md §8.9.
      display_receipt_id: record.legacyReceiptId || record.id,
      version: record.version,
      booking_type: record.bookingType,
      customer_type: record.customerType,
      tourist_full_name: record.touristFullName,
      phone_number: record.phoneNumber,
      email: record.email,
      citizenship: record.citizenship,
      no_of_pax_antarbangsa: record.noOfPaxAntarbangsa,
      no_of_pax_domestik: record.noOfPaxDomestik,
      total_pax:
        Number(record.noOfPaxAntarbangsa || 0) +
        Number(record.noOfPaxDomestik || 0),
      product_id: record.productId,
      product_name: record.productName,
      activity_date: record.activityDate,
      total_price: record.totalPrice,
      total_deposit: record.totalDeposit,
      user_id: record.userId,
      user_fullname: record.userFullname,
      check_in_date: record.checkInDate,
      check_out_date: record.checkOutDate,
      check_in_time: record.checkInTime ?? null,
      check_out_time: record.checkOutTime ?? null,
      total_of_night: record.totalOfNight,
      status: record.status,
      receipt_created_at: record.receiptCreatedAt,
      operator_name: record.operatorName,
      company_id: record.companyId,
      company_name: record.companyName,
      package_companies: packageCompanies.map((item) =>
        this.serializePackageCompany(item),
      ),
      created_at: record.created_at,
      updated_at: record.updated_at,
    };
  }

  serializeBookingSummary(record) {
    return {
      id: record.id,
      idempotency_key: record.idempotencyKey,
      legacy_receipt_id: record.legacyReceiptId,
      display_receipt_id: record.legacyReceiptId || record.id,
      version: record.version,
      booking_type: record.bookingType,
      customer_type: record.customerType,
      tourist_full_name: record.touristFullName,
      phone_number: record.phoneNumber,
      email: record.email,
      citizenship: record.citizenship,
      no_of_pax_antarbangsa: record.noOfPaxAntarbangsa,
      no_of_pax_domestik: record.noOfPaxDomestik,
      total_pax:
        Number(record.noOfPaxAntarbangsa || 0) +
        Number(record.noOfPaxDomestik || 0),
      product_id: record.productId,
      product_name: record.productName,
      activity_date: record.activityDate,
      total_price: record.totalPrice,
      total_deposit: record.totalDeposit,
      user_id: record.userId,
      user_fullname: record.userFullname,
      check_in_date: record.checkInDate,
      check_out_date: record.checkOutDate,
      check_in_time: record.checkInTime ?? null,
      check_out_time: record.checkOutTime ?? null,
      total_of_night: record.totalOfNight,
      status: record.status,
      receipt_created_at: record.receiptCreatedAt,
      operator_name: record.operatorName,
      company_id: record.companyId,
      company_name: record.companyName,
      package_companies: Array.isArray(record.package_companies)
        ? record.package_companies.map((item) =>
            this.serializePackageCompany(item),
          )
        : [],
      created_at: record.created_at,
      updated_at: record.updated_at,
    };
  }

  /**
   * Type and dates of one package item. All optional — app versions before
   * 1.0.9 send none (the app itself requires them) — but whatever is sent
   * must be valid and fit the type.
   */
  normalizePackageItemDates(item = {}) {
    const badRequest = (message) =>
      Object.assign(new Error(message), { statusCode: 400 });

    const typeRaw = normalizeString(item?.product_type ?? item?.productType);
    const productType = typeRaw ? typeRaw.toLowerCase() : null;
    if (productType && !["activity", "accommodation"].includes(productType)) {
      throw badRequest("product_type must be 'activity' or 'accommodation'.");
    }

    const activityRaw = item?.activity_date ?? item?.activityDate;
    const activityDate = activityRaw
      ? this.normalizeActivityDateTime(activityRaw, item?.activity_time ?? item?.activityTime)
      : null;
    if (activityRaw && !activityDate) {
      throw badRequest("Package item activity_date is not a valid date.");
    }

    const checkInRaw = item?.check_in_date ?? item?.checkInDate;
    const checkOutRaw = item?.check_out_date ?? item?.checkOutDate;
    const checkInDate = checkInRaw ? normalizeDateOnly(checkInRaw) : null;
    const checkOutDate = checkOutRaw ? normalizeDateOnly(checkOutRaw) : null;
    if ((checkInRaw && !checkInDate) || (checkOutRaw && !checkOutDate)) {
      throw badRequest("Package item check-in/check-out date is not a valid date.");
    }
    // A stay is at least one night.
    if (checkInDate && checkOutDate && checkOutDate <= checkInDate) {
      throw badRequest("Package item check_out_date must be after check_in_date.");
    }

    const times = {};
    for (const [key, snake] of [["checkInTime", "check_in_time"], ["checkOutTime", "check_out_time"]]) {
      const raw = item?.[snake] ?? item?.[key];
      times[key] = normalizeTimeOnly(raw);
      if (raw && !times[key]) {
        throw badRequest(`Package item ${snake} must be a time in HH:mm format.`);
      }
    }

    // Keep only the dates that belong to the item's type.
    if (productType === "activity") {
      return { productType, activityDate, checkInDate: null, checkOutDate: null, checkInTime: null, checkOutTime: null };
    }
    if (productType === "accommodation") {
      return { productType, activityDate: null, checkInDate, checkOutDate, ...times };
    }
    return { productType: null, activityDate, checkInDate, checkOutDate, ...times };
  }

  async normalizePackageCompanies(rawItems = [], transaction = null) {
    const items = Array.isArray(rawItems) ? rawItems : [];
    if (items.length === 0) return [];

    // Collect unique company IDs for both referrers and referees to avoid N+1 queries
    const companyIds = new Set();
    for (const item of items) {
      const referrerId = normalizeInt(item?.referrer_id, null);
      const refereeId = normalizeInt(item?.referee_id, null);
      if (referrerId !== null) companyIds.add(referrerId);
      if (refereeId !== null) companyIds.add(refereeId);
    }

    // Batch-fetch all needed companies in one query
    const companies = await Company.findAll({
      where: { id: [...companyIds] },
      attributes: ["id", "company_name"],
      transaction,
    });
    const companyMap = new Map(companies.map((c) => [c.id, c]));

    return Promise.all(
      items.map(async (item) => {
        const referrerId = normalizeInt(item?.referrer_id, null);
        const refereeId = normalizeInt(item?.referee_id, null);

        if (referrerId === null) {
          const error = new Error("referrer_id must be an integer.");
          error.statusCode = 400;
          throw error;
        }
        if (refereeId === null) {
          const error = new Error("referee_id must be an integer.");
          error.statusCode = 400;
          throw error;
        }

        const referrerCompany = companyMap.get(referrerId);
        if (!referrerCompany) {
          const error = new Error(`Company with id ${referrerId} not found.`);
          error.statusCode = 400;
          throw error;
        }
        const refereeCompany = companyMap.get(refereeId);
        if (!refereeCompany) {
          const error = new Error(`Company with id ${refereeId} not found.`);
          error.statusCode = 400;
          throw error;
        }

        const referrerAssociationId = await this.resolveCompanyAssociationId(
          referrerId,
          transaction,
        );
        const refereeAssociationId = await this.resolveCompanyAssociationId(
          refereeId,
          transaction,
        );

        if (referrerAssociationId !== refereeAssociationId) {
          const error = new Error(
            `Package companies must belong to the same association. Referrer (company ${referrerId}) is in association ${referrerAssociationId}, but referee (company ${refereeId}) is in association ${refereeAssociationId}.`,
          );
          error.statusCode = 400;
          throw error;
        }

        const perPrice = normalizeNumber(item?.per_price, null);
        if (perPrice === null || perPrice < 0) {
          const error = new Error("per_price must be numeric and >= 0");
          error.statusCode = 400;
          throw error;
        }

        const serviceName = normalizeString(item?.description);
        if (!serviceName) {
          const error = new Error("description is required for package item.");
          error.statusCode = 400;
          throw error;
        }

        const itemDates = this.normalizePackageItemDates(item);

        return {
          referrerId,
          referralCompany:
            normalizeString(item?.referral_company) ||
            normalizeString(referrerCompany.company_name),
          refereeId,
          refereeCompany:
            normalizeString(item?.referee_company) ||
            normalizeString(refereeCompany.company_name),
          description: serviceName,
          perPrice,
          ...itemDates,
          associationId: referrerAssociationId,
        };
      }),
    );
  }

  buildCreatePayload(data, operatorContext) {
    const bookingType = this.ensureBookingTypeAllowed(data.booking_type);
    const rawCustomerType = normalizeString(data.customer_type);
    const customerType = rawCustomerType
      ? this.ensureCustomerTypeAllowed(rawCustomerType)
      : "tourist";
    const touristFullName = normalizeString(data.tourist_full_name) || null;
    // Accept both snake_case (API clients) and camelCase (some frontends)
    const phoneNumber =
      normalizeString(data.phone_number ?? data.phoneNumber) || null;
    const email =
      normalizeString(
        data.email ?? data.emailAddress ?? data.email_address ?? data.email,
      ) || null;
    const citizenship = normalizeString(data.citizenship) || null;
    const noOfPaxAntarbangsa = normalizeInt(data.no_of_pax_antarbangsa, null);
    const noOfPaxDomestik = normalizeInt(data.no_of_pax_domestik, null);
    const productId = normalizeInt(data.product_id, null);
    const productName = normalizeString(data.product_name) || null;
    const activityDate = this.normalizeActivityDateTime(
      data.activity_date,
      data.bookingTime ?? data.booking_time,
    );
    const totalPrice = normalizeNumber(data.total_price, null);
    const totalDeposit = roundMoney(normalizeNumber(data.total_deposit, null));
    const status = data.status
      ? this.ensureStatusAllowed(data.status)
      : "pending";
    const receiptCreatedAt = normalizeNullableDate(data.receipt_created_at);
    const operatorName = normalizeString(data.operator_name) || null;

    const checkInDate = normalizeDateOnly(data.check_in_date) || null;
    const checkOutDate = normalizeDateOnly(data.check_out_date) || null;
    const totalOfNight = normalizeInt(data.total_of_night, null);

    const errors = [];

    if (!touristFullName) errors.push("tourist_full_name is required");
    if (!citizenship) errors.push("citizenship is required");

    if (noOfPaxAntarbangsa === null || noOfPaxAntarbangsa < 0) {
      errors.push("no_of_pax_antarbangsa must be an integer >= 0");
    }

    if (noOfPaxDomestik === null || noOfPaxDomestik < 0) {
      errors.push("no_of_pax_domestik must be an integer >= 0");
    }

    if (totalPrice === null || totalPrice < 0) {
      errors.push("total_price must be numeric and >= 0");
    }

    if (
      data.total_deposit !== undefined &&
      data.total_deposit !== null &&
      data.total_deposit !== "" &&
      (totalDeposit === null || totalDeposit < 0)
    ) {
      errors.push("total_deposit must be numeric and >= 0");
    }

    if (bookingType === "activity") {
      if (productId === null)
        errors.push("product_id is required for activity booking");
      if (!productName)
        errors.push("product_name is required for activity booking");
      if (!activityDate)
        errors.push("activity_date is required for activity booking");
    }

    let normalizedStay = {
      checkInDate: null,
      checkOutDate: null,
      totalOfNight: null,
    };
    if (bookingType === "accommodation") {
      normalizedStay = this.validateStayFields(
        checkInDate,
        checkOutDate,
        totalOfNight,
        errors,
      );

      if (!normalizedStay.checkInDate) {
        errors.push("check_in_date is required for accommodation booking");
      }

      if (!normalizedStay.checkOutDate) {
        errors.push("check_out_date is required for accommodation booking");
      }

      if (productId === null) {
        errors.push("product_id is required for accommodation booking");
      }

      if (!productName) {
        errors.push("product_name is required for accommodation booking");
      }
    }

    if (bookingType === "package") {
      normalizedStay = {
        checkInDate: null,
        checkOutDate: null,
        totalOfNight: null,
      };
    }

    if (errors.length > 0) {
      const error = new Error("Validation failed");
      error.statusCode = 400;
      error.details = errors;
      throw error;
    }

    return {
      bookingType,
      customerType: bookingType === "package" ? customerType : "tourist",
      touristFullName,
      phoneNumber,
      email,
      citizenship,
      noOfPaxAntarbangsa,
      noOfPaxDomestik,
      productId,
      productName,
      activityDate,
      totalPrice,
      totalDeposit: totalDeposit ?? null,
      userId: operatorContext.userId,
      userFullname: operatorContext.userFullname,
      checkInDate: normalizedStay.checkInDate,
      checkOutDate: normalizedStay.checkOutDate,
      totalOfNight: normalizedStay.totalOfNight,
      checkInTime: bookingType === "accommodation" ? normalizeTimeOnly(data.check_in_time) : null,
      checkOutTime: bookingType === "accommodation" ? normalizeTimeOnly(data.check_out_time) : null,
      status,
      receiptCreatedAt,
      operatorName,
      companyId: operatorContext.companyId,
      companyName: operatorContext.companyName,
    };
  }

  buildUpdatePayload(data) {
    const payload = {};

    if (data.booking_type !== undefined) {
      payload.bookingType = this.ensureBookingTypeAllowed(data.booking_type);
    }

    if (data.customer_type !== undefined) {
      payload.customerType = this.ensureCustomerTypeAllowed(data.customer_type);
    }

    if (data.tourist_full_name !== undefined) {
      const value = normalizeString(data.tourist_full_name);
      if (!value) {
        const error = new Error("tourist_full_name cannot be empty");
        error.statusCode = 400;
        throw error;
      }
      payload.touristFullName = value;
    }

    if (data.phone_number !== undefined || data.phoneNumber !== undefined) {
      payload.phoneNumber =
        normalizeString(data.phone_number ?? data.phoneNumber) || null;
    }

    if (
      data.email !== undefined ||
      data.emailAddress !== undefined ||
      data.emailAddress !== undefined ||
      data.email !== undefined
    ) {
      payload.email =
        normalizeString(data.email ?? data.emailAddress ?? data.email) || null;
    }

    if (data.citizenship !== undefined) {
      const value = normalizeString(data.citizenship);
      if (!value) {
        const error = new Error("citizenship cannot be empty");
        error.statusCode = 400;
        throw error;
      }
      payload.citizenship = value;
    }

    if (data.no_of_pax_antarbangsa !== undefined) {
      const value = normalizeInt(data.no_of_pax_antarbangsa, null);
      if (value === null || value < 0) {
        const error = new Error(
          "no_of_pax_antarbangsa must be an integer >= 0",
        );
        error.statusCode = 400;
        throw error;
      }
      payload.noOfPaxAntarbangsa = value;
    }

    if (data.no_of_pax_domestik !== undefined) {
      const value = normalizeInt(data.no_of_pax_domestik, null);
      if (value === null || value < 0) {
        const error = new Error("no_of_pax_domestik must be an integer >= 0");
        error.statusCode = 400;
        throw error;
      }
      payload.noOfPaxDomestik = value;
    }

    if (data.product_id !== undefined) {
      const value = normalizeInt(data.product_id, null);
      if (
        data.product_id !== null &&
        data.product_id !== "" &&
        value === null
      ) {
        const error = new Error("product_id must be an integer");
        error.statusCode = 400;
        throw error;
      }
      payload.productId = value;
    }

    if (data.product_name !== undefined) {
      payload.productName = normalizeString(data.product_name) || null;
    }

    if (data.activity_date !== undefined) {
      const value = this.normalizeActivityDateTime(
        data.activity_date,
        data.bookingTime ?? data.booking_time ?? data.time,
      );
      if (data.activity_date !== null && data.activity_date !== "" && !value) {
        const error = new Error("activity_date must be a valid timestamp");
        error.statusCode = 400;
        throw error;
      }
      payload.activityDate = value;
    } else if (
      data.bookingDate !== undefined ||
      data.booking_date !== undefined
    ) {
      const value = this.normalizeActivityDateTime(
        data.bookingDate ?? data.booking_date,
        data.bookingTime ?? data.booking_time ?? data.time,
      );

      if (value) {
        payload.activityDate = value;
      }
    }

    if (data.total_price !== undefined) {
      const value = normalizeNumber(data.total_price, null);
      if (
        data.total_price !== null &&
        data.total_price !== "" &&
        (value === null || value < 0)
      ) {
        const error = new Error("total_price must be numeric and >= 0");
        error.statusCode = 400;
        throw error;
      }
      payload.totalPrice = value;
    }

    if (data.total_deposit !== undefined) {
      const value = roundMoney(normalizeNumber(data.total_deposit, null));
      if (
        data.total_deposit !== null &&
        data.total_deposit !== "" &&
        (value === null || value < 0)
      ) {
        const error = new Error("total_deposit must be numeric and >= 0");
        error.statusCode = 400;
        throw error;
      }
      payload.totalDeposit = value;
    }

    // Missing keeps the saved time; null or "" clears it.
    if (data.check_in_time !== undefined) {
      payload.checkInTime = normalizeTimeOnly(data.check_in_time);
    }
    if (data.check_out_time !== undefined) {
      payload.checkOutTime = normalizeTimeOnly(data.check_out_time);
    }

    if (data.check_in_date !== undefined) {
      const value = normalizeDateOnly(data.check_in_date);
      if (data.check_in_date !== null && data.check_in_date !== "" && !value) {
        const error = new Error("check_in_date must be a valid date");
        error.statusCode = 400;
        throw error;
      }
      payload.checkInDate = value || null;
    }

    if (data.check_out_date !== undefined) {
      const value = normalizeDateOnly(data.check_out_date);
      if (
        data.check_out_date !== null &&
        data.check_out_date !== "" &&
        !value
      ) {
        const error = new Error("check_out_date must be a valid date");
        error.statusCode = 400;
        throw error;
      }
      payload.checkOutDate = value || null;
    }

    if (data.total_of_night !== undefined) {
      const value = normalizeInt(data.total_of_night, null);
      if (
        data.total_of_night !== null &&
        data.total_of_night !== "" &&
        (value === null || value < 0)
      ) {
        const error = new Error("total_of_night must be an integer >= 0");
        error.statusCode = 400;
        throw error;
      }
      payload.totalOfNight = value;
    }

    if (data.status !== undefined) {
      payload.status = this.ensureStatusAllowed(data.status);
    }

    if (data.receipt_created_at !== undefined) {
      const value = normalizeNullableDate(data.receipt_created_at);
      if (
        data.receipt_created_at !== null &&
        data.receipt_created_at !== "" &&
        !value
      ) {
        const error = new Error("receipt_created_at must be a valid timestamp");
        error.statusCode = 400;
        throw error;
      }
      payload.receiptCreatedAt = value;
    }

    if (data.operator_name !== undefined) {
      payload.operatorName = normalizeString(data.operator_name) || null;
    }

    return payload;
  }

  validateTypeSpecificRules(bookingType, draft, errors) {
    if (bookingType === "activity") {
      if (draft.productId === null || draft.productId === undefined) {
        errors.push("product_id is required for activity booking");
      }

      if (!normalizeString(draft.productName)) {
        errors.push("product_name is required for activity booking");
      }

      if (!draft.activityDate) {
        errors.push("activity_date is required for activity booking");
      }
    }

    if (bookingType === "accommodation") {
      const normalizedStay = this.validateStayFields(
        draft.checkInDate,
        draft.checkOutDate,
        draft.totalOfNight,
        errors,
      );
      draft.checkInDate = normalizedStay.checkInDate;
      draft.checkOutDate = normalizedStay.checkOutDate;
      draft.totalOfNight = normalizedStay.totalOfNight;

      if (draft.productId === null || draft.productId === undefined) {
        errors.push("product_id is required for accommodation booking");
      }

      if (!normalizeString(draft.productName)) {
        errors.push("product_name is required for accommodation booking");
      }

      if (!draft.checkInDate) {
        errors.push("check_in_date is required for accommodation booking");
      }

      if (!draft.checkOutDate) {
        errors.push("check_out_date is required for accommodation booking");
      }
    }
  }

  validateCreateRequiredFieldsForDraft(draft, errors) {
    if (!normalizeString(draft.touristFullName)) {
      errors.push("tourist_full_name is required");
    }

    if (!normalizeString(draft.citizenship)) {
      errors.push("citizenship is required");
    }

    const paxAntarbangsa = normalizeInt(draft.noOfPaxAntarbangsa, null);
    if (paxAntarbangsa === null || paxAntarbangsa < 0) {
      errors.push("no_of_pax_antarbangsa must be an integer >= 0");
    }

    const paxDomestik = normalizeInt(draft.noOfPaxDomestik, null);
    if (paxDomestik === null || paxDomestik < 0) {
      errors.push("no_of_pax_domestik must be an integer >= 0");
    }

    const totalPrice = normalizeNumber(draft.totalPrice, null);
    if (totalPrice === null || totalPrice < 0) {
      errors.push("total_price must be numeric and >= 0");
    }
  }

  async createBooking(data, authUser) {
    const packageCompaniesRaw = Array.isArray(data.package_companies)
      ? data.package_companies
      : [];

    const transaction = await Booking.sequelize.transaction();
    try {
      const actorContext = await this.resolveActorContext(
        authUser,
        transaction,
      );
      const payload = this.buildCreatePayload(data, actorContext);

      const idempotencyKey = normalizeString(data.idempotency_key) || null;
      if (idempotencyKey) {
        const existing = await Booking.findOne({
          where: { idempotencyKey },
          include: [
            {
              model: BookingPackageCompany,
              as: "package_companies",
              required: false,
            },
          ],
          transaction,
        });
        if (existing) {
          await transaction.commit();
          return this.serialize(existing);
        }
      }

      payload.idempotencyKey = idempotencyKey;
      payload.version = 0;

      // Made from a quotation (Convert to Booking / Receipt): lock it and
      // check it can still be converted; it is marked accepted below, in this
      // same transaction. A retried sync never reaches here (idempotency
      // early-return above). Lazy require: quotationService uses this service.
      const quotationId = normalizeInt(data.quotation_id, null);
      const quotationService = quotationId !== null ? require("./quotationService") : null;
      const quotation = quotationService
        ? await quotationService.lockForConversion(quotationId, actorContext, transaction)
        : null;

      // E-receipt bookings are created directly as "paid" (the booking-page
      // flow instead transitions to paid later, stamping receipt_created_at in
      // updateBooking). Stamp it here too so the receipt date is consistent
      // across both flows when none was supplied by the client.
      if (payload.status === "paid" && !payload.receiptCreatedAt) {
        payload.receiptCreatedAt = new Date();
      }

      if (
        payload.bookingType === "activity" ||
        payload.bookingType === "accommodation"
      ) {
        const product = await this.resolveProductSnapshot(
          payload.productId,
          payload.bookingType,
          transaction,
        );

        payload.productId = product.id;
        payload.productName = product.name;
      }

      if (
        payload.bookingType === "package" &&
        packageCompaniesRaw.length === 0
      ) {
        const error = new Error(
          "package_companies is required for package booking",
        );
        error.statusCode = 400;
        throw error;
      }

      if (
        payload.bookingType === "activity" ||
        payload.bookingType === "accommodation"
      ) {
        await this.validateProductAccess(
          payload.productId,
          actorContext,
          transaction,
        );
      }

      const packageCompanies =
        payload.bookingType === "package"
          ? await this.normalizePackageCompanies(
              packageCompaniesRaw,
              transaction,
            )
          : [];

      const created = await Booking.create(payload, { transaction });

      if (packageCompanies.length > 0) {
        const rows = packageCompanies.map((item) => ({
          bookingPackageId: created.id,
          referrerId: item.referrerId,
          referralCompany: item.referralCompany,
          refereeId: item.refereeId,
          refereeCompany: item.refereeCompany,
          description: item.description,
          perPrice: item.perPrice,
          associationId: item.associationId ?? null,
          productType: item.productType,
          activityDate: item.activityDate,
          checkInDate: item.checkInDate,
          checkOutDate: item.checkOutDate,
          checkInTime: item.checkInTime,
          checkOutTime: item.checkOutTime,
        }));

        await BookingPackageCompany.bulkCreate(rows, { transaction });
      }

      if (quotation) {
        await quotationService.markAccepted(quotation, created.id, transaction);
      }

      await transaction.commit();

      const record = await Booking.findByPk(created.id, {
        include: [
          {
            model: BookingPackageCompany,
            as: "package_companies",
            required: false,
          },
        ],
      });

      return this.serialize(record);
    } catch (error) {
      await transaction.rollback();
      throw error;
    }
  }

  async getBookings(query = {}, authUser = null) {
    const page = Math.max(1, normalizeInt(query.page, 1));
    const perPage = Math.max(
      1,
      Math.min(100, normalizeInt(query.per_page, 20)),
    );
    const offset = (page - 1) * perPage;

    const queryWhere = {};

    if (query.booking_type) {
      queryWhere.bookingType = this.ensureBookingTypeAllowed(
        query.booking_type,
      );
    }

    if (query.status) {
      const statuses = this.parseStatusFilter(query.status);
      if (statuses && statuses.length > 0) {
        queryWhere.status =
          statuses.length === 1 ? statuses[0] : { [Op.in]: statuses };
      }
    }

    if (query.user_id !== undefined) {
      const userId = normalizeInt(query.user_id, null);
      if (userId === null) {
        const error = new Error("user_id filter must be an integer");
        error.statusCode = 400;
        throw error;
      }
      queryWhere.userId = userId;
    }

    const actorContext = authUser
      ? await this.resolveActorContext(authUser)
      : null;

    if (actorContext && !actorContext.isSuperadmin) {
      const actorCompanyId = normalizeInt(actorContext.companyId, null);
      if (actorCompanyId === null) {
        const error = new Error("Operator company context is missing.");
        error.statusCode = 403;
        throw error;
      }
      queryWhere.companyId = actorCompanyId;
    }

    if (query.search) {
      const search = String(query.search).trim();
      if (search) {
        queryWhere[Op.or] = [
          { touristFullName: { [Op.like]: `%${search}%` } },
          { productName: { [Op.like]: `%${search}%` } },
          { userFullname: { [Op.like]: `%${search}%` } },
          { operatorName: { [Op.like]: `%${search}%` } },
          { companyName: { [Op.like]: `%${search}%` } },
          // Lets operators find a migrated booking by its old PE#######
          // receipt number — see docs/LEGACY_DB_MIGRATION_ANALYSIS.md §8.9.
          { legacyReceiptId: { [Op.like]: `%${search}%` } },
        ];
      }
    }

    // Apply the accumulated query filters
    const where = { ...queryWhere };
    const dateRange = this.parseDateRangeFilter(query.start_date, query.end_date);
    if (dateRange) {
      const statuses = Array.isArray(queryWhere.status)
        ? queryWhere.status
        : queryWhere.status?.[Op.in] ?? (queryWhere.status ? [queryWhere.status] : []);
      const isPaidQuery = statuses.some((s) => s === "paid" || s === "completed");
      if (isPaidQuery) {
        // For paid/completed receipts, match on receipt_created_at when available,
        // falling back to created_at for older records that predate the column.
        where[Op.or] = [
          {
            receiptCreatedAt: { [Op.between]: [dateRange.start, dateRange.end] },
          },
          {
            receiptCreatedAt: null,
            created_at: { [Op.between]: [dateRange.start, dateRange.end] },
          },
        ];
      } else {
        where.created_at = {
          [Op.between]: [dateRange.start, dateRange.end],
        };
      }
    }

    const { count, rows } = await Booking.findAndCountAll({
      where,
      include: [
        {
          model: BookingPackageCompany,
          as: "package_companies",
          required: false,
        },
      ],
      order: [["id", "DESC"]],
      limit: perPage,
      offset,
      distinct: true,
    });

    const totalPages = Math.ceil(count / perPage);

    return {
      data: rows.map((row) => this.serialize(row)),
      meta: buildMeta(count, page, perPage, totalPages),
    };
  }

  async getPackageBookings(query = {}, authUser = null) {
    const page = Math.max(1, normalizeInt(query.page, 1));
    const perPage = Math.max(
      1,
      Math.min(100, normalizeInt(query.per_page, 20)),
    );
    const offset = (page - 1) * perPage;

    const where = {};
    const bookingWhere = { bookingType: "package" };
    if (query.status) {
      const statuses = this.parseStatusFilter(query.status);
      if (statuses && statuses.length > 0) {
        bookingWhere.status =
          statuses.length === 1 ? statuses[0] : { [Op.in]: statuses };
      }
    }

    const dateRange = this.parseDateRangeFilter(query.start_date, query.end_date);
    if (dateRange) {
      bookingWhere.created_at = {
        [Op.between]: [dateRange.start, dateRange.end],
      };
    }

    const actorContext = authUser
      ? await this.resolveActorContext(authUser)
      : null;

    if (actorContext && !actorContext.isSuperadmin) {
      const actorCompanyId = normalizeInt(actorContext.companyId, null);
      if (actorCompanyId === null) {
        const error = new Error("Operator company context is missing.");
        error.statusCode = 403;
        throw error;
      }

      where[Op.or] = [
        { referrerId: actorCompanyId },
        { refereeId: actorCompanyId },
      ];
    }

    if (query.search) {
      const search = String(query.search).trim();
      if (search) {
        where[Op.and] = (where[Op.and] || []).concat({
          [Op.or]: [
            { referralCompany: { [Op.like]: `%${search}%` } },
            { refereeCompany: { [Op.like]: `%${search}%` } },
            { description: { [Op.like]: `%${search}%` } },
          ],
        });
      }
    }

    const { count, rows } = await BookingPackageCompany.findAndCountAll({
      where,
      include: [
        {
          model: Booking,
          as: "booking_package",
          required: true,
          where: bookingWhere,
          include: [
            {
              model: BookingPackageCompany,
              as: "package_companies",
              required: false,
            },
          ],
        },
      ],
      order: [["id", "DESC"]],
      limit: perPage,
      offset,
      distinct: true,
    });

    const totalPages = Math.ceil(count / perPage);

    return {
      data: rows.map((row) => ({
        ...this.serializePackageCompany(row),
        booking: this.serializeBookingSummary(row.booking_package),
      })),
      meta: buildMeta(count, page, perPage, totalPages),
    };
  }

  /**
   * Malaysia-local dates (YYYY-MM-DD) within [from, to] that have at least one
   * non-cancelled booking — used to mark dates in the booking-form calendar.
   * Activity/package bookings count on their activity date; accommodation
   * bookings count on every day from check-in to check-out.
   * @param {object} scope – policy scope where clause (e.g. { companyId }).
   */
  async getBookedDates(scope = {}, fromRaw, toRaw) {
    const from = normalizeDateOnly(fromRaw);
    const to = normalizeDateOnly(toRaw);
    if (!from || !to) {
      throw new BadRequestError(
        "from and to are required in YYYY-MM-DD format",
      );
    }
    if (to < from) {
      throw new BadRequestError("to must be on or after from");
    }
    const DAY_MS = 24 * 60 * 60 * 1000;
    const spanDays = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS;
    if (spanDays > 400) {
      throw new BadRequestError("Date range must be 400 days or less");
    }

    // Same date window for bookings and package items: activity_date is
    // stored "as typed" (wall-clock in the UTC fields), so its calendar day is
    // the UTC day — no +8h shift; stays overlap the window.
    const inWindow = () => ({
      [Op.or]: [
        {
          activityDate: {
            [Op.between]: [
              new Date(`${from}T00:00:00.000Z`),
              new Date(`${to}T23:59:59.999Z`),
            ],
          },
        },
        {
          checkInDate: { [Op.lte]: to },
          [Op.or]: [
            { checkOutDate: { [Op.gte]: from } },
            { checkOutDate: null, checkInDate: { [Op.gte]: from } },
          ],
        },
      ],
    });

    const bookingRows = await Booking.findAll({
      attributes: ["id", "bookingType", "activityDate", "checkInDate", "checkOutDate"],
      where: {
        ...scope,
        status: { [Op.notIn]: ["cancelled", "rejected"] },
        ...inWindow(),
      },
      raw: true,
    });

    // A package whose items have their own dates is shown on those dates
    // (below), not on the package's booking date. Older packages without
    // item dates keep using the package's date.
    const packageIds = bookingRows
      .filter((row) => row.bookingType === "package")
      .map((row) => row.id);
    const datedPackageIds = new Set(
      packageIds.length
        ? (
            await BookingPackageCompany.findAll({
              attributes: ["bookingPackageId"],
              where: {
                bookingPackageId: packageIds,
                [Op.or]: [
                  { activityDate: { [Op.ne]: null } },
                  { checkInDate: { [Op.ne]: null } },
                ],
              },
              raw: true,
            })
          ).map((row) => row.bookingPackageId)
        : [],
    );
    const rows = bookingRows.filter((row) => !datedPackageIds.has(row.id));

    // Package items this company provides (its own items, and items other
    // companies referred to it). Superadmin (empty scope) sees all items.
    const scopeCompanyId =
      scope && Object.prototype.hasOwnProperty.call(scope, "companyId")
        ? scope.companyId
        : undefined;
    const includeItems =
      Object.keys(scope || {}).length === 0 || scopeCompanyId != null;
    if (includeItems) {
      const itemRows = await BookingPackageCompany.findAll({
        attributes: ["activityDate", "checkInDate", "checkOutDate"],
        where: {
          ...(scopeCompanyId != null ? { refereeId: scopeCompanyId } : {}),
          ...inWindow(),
        },
        include: [
          {
            model: Booking,
            as: "booking_package",
            attributes: [],
            required: true,
            where: { status: { [Op.notIn]: ["cancelled", "rejected"] } },
          },
        ],
        raw: true,
      });
      rows.push(...itemRows);
    }

    const dates = new Set();

    for (const row of rows) {
      if (row.activityDate) {
        const day = new Date(row.activityDate).toISOString().slice(0, 10);
        if (day >= from && day <= to) dates.add(day);
      }

      if (row.checkInDate) {
        // Mark the nights only: check-in up to the night before check-out.
        // The check-out day itself is free for a new guest (same as the
        // calendar view). No check-out, or same-day → the check-in day.
        const start = row.checkInDate > from ? row.checkInDate : from;
        const lastNight =
          row.checkOutDate && row.checkOutDate > row.checkInDate
            ? new Date(Date.parse(`${row.checkOutDate}T00:00:00Z`) - DAY_MS)
                .toISOString()
                .slice(0, 10)
            : row.checkInDate;
        const end = lastNight < to ? lastNight : to;
        for (
          let t = Date.parse(`${start}T00:00:00Z`);
          t <= Date.parse(`${end}T00:00:00Z`);
          t += DAY_MS
        ) {
          dates.add(new Date(t).toISOString().slice(0, 10));
        }
      }
    }

    return [...dates].sort();
  }

  async getBookingById(id) {
    const bookingId = normalizeInt(id, null);
    if (bookingId === null) {
      const error = new Error("Invalid booking id");
      error.statusCode = 400;
      throw error;
    }

    const record = await Booking.findByPk(bookingId, {
      include: [
        {
          model: BookingPackageCompany,
          as: "package_companies",
          required: false,
        },
      ],
    });

    if (!record) {
      const error = new Error("Booking not found.");
      error.statusCode = 404;
      throw error;
    }

    return this.serialize(record);
  }

  /**
   * Resolve the email to show as "Issued By" on a receipt/PDF. Prefers the
   * company's own email; falls back to the booking creator's own login email
   * when the company has none set (common for companies with incomplete
   * profile data), so the field isn't left blank.
   */
  async resolveOperatorEmail(record, companyEmail) {
    if (companyEmail) return companyEmail;
    if (!record.userId) return null;

    const creator = await UnifiedUser.findByPk(record.userId, {
      attributes: ["email"],
    });
    return creator?.email || null;
  }

  async getBookingPdfData(id) {
    const bookingId = normalizeInt(id, null);
    if (bookingId === null) {
      const error = new Error("Invalid booking id");
      error.statusCode = 400;
      throw error;
    }

    const record = await Booking.findByPk(bookingId);
    if (!record) {
      const error = new Error("Booking not found.");
      error.statusCode = 404;
      throw error;
    }

    let companyEmail = null;
    let location = null;
    let companyLogoBase64 = null;
    if (record.companyId) {
      const company = await Company.findByPk(record.companyId, {
        attributes: ["email", "location", "operator_logo_image"],
      });
      if (company) {
        companyEmail = company.email;
        location = company.location;
        companyLogoBase64 = readAsBase64DataUri(company.operator_logo_image);
      }
    }
    const operatorEmail = await this.resolveOperatorEmail(record, companyEmail);

    const totalPax =
      Number(record.noOfPaxAntarbangsa || 0) +
      Number(record.noOfPaxDomestik || 0);

    // Package bookings have multiple items (no single productName), so load the
    // package list for the PDF the same way the payment receipt does.
    let packageItems = [];
    if (String(record.bookingType || "").toLowerCase() === "package") {
      const items = await BookingPackageCompany.findAll({
        where: { bookingPackageId: bookingId },
        attributes: PACKAGE_ITEM_RECEIPT_ATTRIBUTES,
        order: [["id", "ASC"]],
      });
      packageItems = items.map(toReceiptPackageItem);
    }

    return {
      id: record.id,
      company_id: record.companyId,
      bookingType: record.bookingType,
      touristFullName: record.touristFullName,
      companyName: record.companyName,
      productName: record.productName,
      packageItems,
      totalPax,
      location,
      activityDate: record.activityDate,
      checkInDate: record.checkInDate,
      checkOutDate: record.checkOutDate,
      checkInTime: record.checkInTime,
      checkOutTime: record.checkOutTime,
      totalOfNight: record.totalOfNight,
      status: record.status,
      operatorName: record.operatorName,
      operatorEmail,
      totalPrice: record.totalPrice,
      totalDeposit: record.totalDeposit,
      createdAt: record.created_at,
      companyLogoBase64,
    };
  }

  async getReceiptPdfData(id) {
    const bookingId = normalizeInt(id, null);
    if (bookingId === null) throw Object.assign(new Error("Invalid booking id"), { statusCode: 400 });

    const record = await Booking.findByPk(bookingId);
    if (!record) throw Object.assign(new Error("Booking not found."), { statusCode: 404 });

    let companyEmail = null;
    let location = null;
    let companyLogoBase64 = null;
    if (record.companyId) {
      const company = await Company.findByPk(record.companyId, {
        attributes: ["email", "location", "operator_logo_image"],
      });
      if (company) {
        companyEmail = company.email;
        location = company.location;
        companyLogoBase64 = readAsBase64DataUri(company.operator_logo_image);
      }
    }
    const operatorEmail = await this.resolveOperatorEmail(record, companyEmail);

    const totalPax =
      Number(record.noOfPaxAntarbangsa || 0) + Number(record.noOfPaxDomestik || 0);

    const bookingType = String(record.bookingType || "").toLowerCase();

    const base = {
      id: record.id,
      // Shown as "No Resit / Receipt No": the old system's receipt number for
      // migrated bookings, otherwise "BA_" + booking number — the same number
      // the booking deposit receipt has always printed (BA_2745).
      receiptNo:
        record.legacyReceiptId || `BA_${String(record.id).padStart(3, "0")}`,
      bookingType,
      touristFullName: record.touristFullName,
      companyName: record.companyName,
      customerType: String(record.customerType || "tourist").toLowerCase(),
      status: record.status,
      operatorName: record.operatorName,
      operatorEmail,
      totalPrice: record.totalPrice,
      // Show the receipt-issued date, matching the on-screen receipt page's
      // priority: receipt_created_at → updated_at → created_at.
      createdAt:
        record.receiptCreatedAt ||
        record.updated_at ||
        record.updatedAt ||
        record.created_at ||
        record.createdAt,
      companyLogoBase64,
      totalPax,
    };

    if (bookingType === "accommodation") {
      return {
        ...base,
        accommodationName: record.productName,
        checkInDate: record.checkInDate,
        checkOutDate: record.checkOutDate,
        checkInTime: record.checkInTime,
        checkOutTime: record.checkOutTime,
        totalNight: Number(record.totalOfNight || 0),
        totalRooms: totalPax,
        location,
      };
    }

    if (bookingType === "package") {
      const packageItems = await BookingPackageCompany.findAll({
        where: { bookingPackageId: bookingId },
        attributes: PACKAGE_ITEM_RECEIPT_ATTRIBUTES,
        order: [["id", "ASC"]],
      });
      return {
        ...base,
        packageItems: packageItems.map(toReceiptPackageItem),
        location,
      };
    }

    // activity
    return {
      ...base,
      activityName: record.productName,
      activityDate: record.activityDate,
      location,
    };
  }

  async updateBooking(id, data, authUser) {
    const bookingId = normalizeInt(id, null);
    if (bookingId === null) {
      const error = new Error("Invalid booking id");
      error.statusCode = 400;
      throw error;
    }

    const transaction = await Booking.sequelize.transaction();
    try {
      const actorContext = await this.resolveActorContext(
        authUser,
        transaction,
      );

      const record = await Booking.findByPk(bookingId, {
        transaction,
        include: [
          {
            model: BookingPackageCompany,
            as: "package_companies",
            required: false,
          },
        ],
      });

      if (!record) {
        const error = new Error("Booking not found.");
        error.statusCode = 404;
        throw error;
      }

      const idempotencyKey = normalizeString(data.idempotency_key) || null;
      const baseVersion =
        data.base_version !== undefined
          ? normalizeInt(data.base_version, null)
          : null;

      if (idempotencyKey && record.idempotencyKey === idempotencyKey) {
        await transaction.commit();
        return this.serialize(record);
      }

      if (baseVersion !== null && record.version !== baseVersion) {
        const { ConflictError } = require("./errors/AppError");
        throw new ConflictError(
          "Booking was modified by another user while you were offline",
          { serverVersion: record.version, serverData: this.serialize(record) },
        );
      }

      const payload = this.buildUpdatePayload(data);

      const nextBookingType = payload.bookingType ?? record.bookingType;
      const isBookingTypeChanged =
        payload.bookingType !== undefined &&
        payload.bookingType !== record.bookingType;

      const draft = {
        bookingType: nextBookingType,
        touristFullName:
          payload.touristFullName !== undefined
            ? payload.touristFullName
            : record.touristFullName,
        citizenship:
          payload.citizenship !== undefined
            ? payload.citizenship
            : record.citizenship,
        noOfPaxAntarbangsa:
          payload.noOfPaxAntarbangsa !== undefined
            ? payload.noOfPaxAntarbangsa
            : record.noOfPaxAntarbangsa,
        noOfPaxDomestik:
          payload.noOfPaxDomestik !== undefined
            ? payload.noOfPaxDomestik
            : record.noOfPaxDomestik,
        totalPrice:
          payload.totalPrice !== undefined
            ? payload.totalPrice
            : record.totalPrice,
        productId:
          payload.productId !== undefined
            ? payload.productId
            : record.productId,
        productName:
          payload.productName !== undefined
            ? payload.productName
            : record.productName,
        activityDate:
          payload.activityDate !== undefined
            ? payload.activityDate
            : record.activityDate,
        checkInDate:
          payload.checkInDate !== undefined
            ? payload.checkInDate
            : record.checkInDate,
        checkOutDate:
          payload.checkOutDate !== undefined
            ? payload.checkOutDate
            : record.checkOutDate,
        totalOfNight:
          payload.totalOfNight !== undefined
            ? payload.totalOfNight
            : record.totalOfNight,
      };

      if (
        draft.bookingType === "activity" ||
        draft.bookingType === "accommodation"
      ) {
        if (draft.productId !== null && draft.productId !== undefined) {
          const product = await this.resolveProductSnapshot(
            draft.productId,
            draft.bookingType,
            transaction,
          );

          draft.productId = product.id;
          draft.productName = product.name;
        }
      }

      const errors = [];
      this.validateTypeSpecificRules(draft.bookingType, draft, errors);
      if (isBookingTypeChanged) {
        this.validateCreateRequiredFieldsForDraft(draft, errors);
      }

      if (
        draft.bookingType === "activity" ||
        draft.bookingType === "accommodation"
      ) {
        await this.validateProductAccess(
          draft.productId,
          actorContext,
          transaction,
        );
      }

      if (draft.bookingType === "activity") {
        payload.checkInDate = null;
        payload.checkOutDate = null;
        payload.totalOfNight = null;
      }

      if (draft.bookingType !== "accommodation") {
        payload.checkInTime = null;
        payload.checkOutTime = null;
      }

      if (draft.bookingType === "accommodation") {
        payload.activityDate = null;
        payload.checkInDate = draft.checkInDate;
        payload.checkOutDate = draft.checkOutDate;
        payload.totalOfNight = draft.totalOfNight;
      }

      if (draft.bookingType === "package") {
        payload.activityDate = null;
        payload.checkInDate = null;
        payload.checkOutDate = null;
        payload.totalOfNight = null;
        payload.productId = null;
        payload.productName = null;
      } else {
        payload.customerType = "tourist";
      }

      const packageCompaniesRaw = data.package_companies;
      const hasPackageCompaniesInput = packageCompaniesRaw !== undefined;

      if (hasPackageCompaniesInput && !Array.isArray(packageCompaniesRaw)) {
        const error = new Error("package_companies must be an array");
        error.statusCode = 400;
        throw error;
      }

      if (draft.bookingType === "package") {
        const incomingArray = hasPackageCompaniesInput
          ? packageCompaniesRaw
          : null;
        const nextCount = hasPackageCompaniesInput
          ? incomingArray.length
          : (record.package_companies || []).length;

        if (nextCount === 0) {
          errors.push(
            "package booking must have at least 1 package_companies item",
          );
        }
      }

      if (Object.keys(payload).length === 0 && !hasPackageCompaniesInput) {
        const error = new Error("No valid fields provided for update");
        error.statusCode = 400;
        throw error;
      }

      if (errors.length > 0) {
        const error = new Error("Validation failed");
        error.statusCode = 400;
        error.details = errors;
        throw error;
      }

      payload.version = record.version + 1;
      if (idempotencyKey) payload.idempotencyKey = idempotencyKey;

      await record.update(payload, { transaction });

      if (hasPackageCompaniesInput) {
        await BookingPackageCompany.destroy({
          where: { bookingPackageId: record.id },
          transaction,
        });

        if (packageCompaniesRaw.length > 0) {
          const normalized = await this.normalizePackageCompanies(
            packageCompaniesRaw,
            transaction,
          );
          await BookingPackageCompany.bulkCreate(
            normalized.map((item) => ({
              bookingPackageId: record.id,
              referrerId: item.referrerId,
              referralCompany: item.referralCompany,
              refereeId: item.refereeId,
              refereeCompany: item.refereeCompany,
              description: item.description,
              perPrice: item.perPrice,
              associationId: item.associationId ?? null,
              productType: item.productType,
              activityDate: item.activityDate,
              checkInDate: item.checkInDate,
              checkOutDate: item.checkOutDate,
              checkInTime: item.checkInTime,
              checkOutTime: item.checkOutTime,
            })),
            { transaction },
          );
        }
      } else if (draft.bookingType !== "package") {
        await BookingPackageCompany.destroy({
          where: { bookingPackageId: record.id },
          transaction,
        });
      }

      await transaction.commit();

      const refreshed = await Booking.findByPk(record.id, {
        include: [
          {
            model: BookingPackageCompany,
            as: "package_companies",
            required: false,
          },
        ],
      });

      return this.serialize(refreshed);
    } catch (error) {
      await transaction.rollback();
      throw error;
    }
  }

  async updateBookingStatus(id, status, options = {}) {
    const bookingId = normalizeInt(id, null);
    if (bookingId === null) {
      const error = new Error("Invalid booking id");
      error.statusCode = 400;
      throw error;
    }

    const transaction = await Booking.sequelize.transaction();
    try {
      const record = await Booking.findByPk(bookingId, { transaction });
      if (!record) {
        const error = new Error("Booking not found.");
        error.statusCode = 404;
        throw error;
      }

      const normalizedStatus = this.ensureStatusAllowed(status);

      const updateData = { status: normalizedStatus };

      // Going to "paid": stamp the receipt-issued date.
      if (normalizedStatus === "paid" && record.status !== "paid") {
        // Use the model attribute name (camelCase) so Sequelize recognizes it.
        updateData.receiptCreatedAt = new Date();
      }

      // Recall (paid → pending): the receipt is derived from status +
      // receipt_created_at (there is no separate receipt record), so clearing
      // receipt_created_at fully "removes" the receipt. Stamp who/when for audit.
      if (
        options.isRecall &&
        record.status === "paid" &&
        normalizedStatus === "pending"
      ) {
        updateData.receiptCreatedAt = null;
        updateData.recalledBy = options.recalledBy || null;
        updateData.recalledAt = new Date();
      }

      await record.update(updateData, { transaction });
      await transaction.commit();

      const refreshed = await Booking.findByPk(record.id, {
        include: [
          {
            model: BookingPackageCompany,
            as: "package_companies",
            required: false,
          },
        ],
      });

      return this.serialize(refreshed);
    } catch (error) {
      await transaction.rollback();
      throw error;
    }
  }

  async deleteBooking(id) {
    const bookingId = normalizeInt(id, null);
    if (bookingId === null) {
      const error = new Error("Invalid booking id");
      error.statusCode = 400;
      throw error;
    }

    const transaction = await Booking.sequelize.transaction();
    try {
      const record = await Booking.findByPk(bookingId, { transaction });
      if (!record) {
        const error = new Error("Booking not found.");
        error.statusCode = 404;
        throw error;
      }

      await record.destroy({ transaction });
      await transaction.commit();
      return true;
    } catch (error) {
      await transaction.rollback();
      throw error;
    }
  }

  async getStatementData(year, type, fromMonth, toMonth, authUser) {
    const currentYear = new Date().getFullYear();
    const parsedYear = normalizeInt(year, currentYear);
    if (parsedYear < 2000 || parsedYear > currentYear) {
      const error = new Error(`year must be between 2000 and ${currentYear}`);
      error.statusCode = 400;
      throw error;
    }

    const ALLOWED_TYPES = ["activity", "accommodation", "package"];
    const normalizedType = normalizeString(type)?.toLowerCase() || "all";
    if (normalizedType !== "all" && !ALLOWED_TYPES.includes(normalizedType)) {
      const error = new Error(
        `type must be one of: all, ${ALLOWED_TYPES.join(", ")}`,
      );
      error.statusCode = 400;
      throw error;
    }

    const actorContext = await this.resolveActorContext(authUser);
    const companyId = normalizeInt(actorContext.companyId, null);

    if (!actorContext.isSuperadmin && companyId === null) {
      const error = new Error("No company associated with your account");
      error.statusCode = 403;
      throw error;
    }

    // Month range (defaults to full year if not specified)
    const parsedFrom = Math.min(12, Math.max(1, parseInt(fromMonth, 10) || 1));
    const parsedTo   = Math.min(12, Math.max(parsedFrom, parseInt(toMonth, 10) || 12));

    const maxMonthRange = Math.max(1, parseInt(process.env.STATEMENT_MAX_MONTH_RANGE, 10) || 3);
    if (parsedTo - parsedFrom + 1 > maxMonthRange) {
      const error = new Error(
        `Month range cannot exceed ${maxMonthRange} month${maxMonthRange === 1 ? "" : "s"}. Please narrow your selection.`,
      );
      error.statusCode = 400;
      throw error;
    }

    const startDate = new Date(`${parsedYear}-${String(parsedFrom).padStart(2, "0")}-01T00:00:00.000Z`);
    const endYear   = parsedTo === 12 ? parsedYear + 1 : parsedYear;
    const endMonth  = parsedTo === 12 ? 1 : parsedTo + 1;
    const endDate   = new Date(`${endYear}-${String(endMonth).padStart(2, "0")}-01T00:00:00.000Z`);

    // Paid money only, in the month it was received: paid/completed
    // bookings whose receipt falls in the period (older records without a
    // receipt date fall back to when the booking was made).
    const paidInPeriod = () => ({
      status: { [Op.in]: ["paid", "completed"] },
      [Op.or]: [
        { receiptCreatedAt: { [Op.gte]: startDate, [Op.lt]: endDate } },
        {
          receiptCreatedAt: null,
          created_at: { [Op.gte]: startDate, [Op.lt]: endDate },
        },
      ],
    });
    const bookingWhere = paidInPeriod();
    if (companyId !== null) {
      bookingWhere.companyId = companyId;
    }
    if (normalizedType !== "all") {
      bookingWhere.bookingType = normalizedType;
    }

    // Fetch company info
    const company = companyId !== null
      ? await Company.findByPk(companyId)
      : null;

    // Fetch owner: first operator_admin user belonging to this company
    let ownerName = "-";
    if (companyId !== null) {
      const adminRole = await Role.findOne({
        where: { name: "operator_admin" },
        attributes: ["id"],
      });
      if (adminRole) {
        const owner = await UnifiedUser.findOne({
          where: { company_id: companyId, role_id: adminRole.id },
          attributes: ["name"],
          order: [["id", "ASC"]],
        });
        ownerName = owner?.name || "-";
      }
    }

    // A company's statement shows its own share only. Activity and
    // accommodation bookings are its own; for packages (ones it created AND
    // ones other companies referred to it) only the items it provides count —
    // their names and the sum of their prices — never the other companies'
    // items. Superadmin (no company) sees whole packages.
    const companyScoped = companyId !== null;
    // Company + "package" type: packages come only from its items below.
    const skipBookings = companyScoped && normalizedType === "package";
    const bookings = skipBookings ? [] : await Booking.findAll({
      where: companyScoped
        ? {
            ...bookingWhere,
            bookingType:
              normalizedType === "all"
                ? { [Op.ne]: "package" }
                : normalizedType,
          }
        : bookingWhere,
      include: [
        {
          model: BookingPackageCompany,
          as: "package_companies",
          required: false,
          attributes: ["description", "perPrice", "productType", "activityDate", "checkInDate", "checkOutDate"],
        },
      ],
      order: [["created_at", "ASC"]],
    });

    // This company's package items, grouped by package booking.
    const packageShares = [];
    if (companyScoped && (normalizedType === "all" || normalizedType === "package")) {
      const items = await BookingPackageCompany.findAll({
        where: { refereeId: companyId },
        attributes: ["bookingPackageId", ...["description", "perPrice", "productType", "activityDate", "checkInDate", "checkOutDate"]],
        include: [
          {
            model: Booking,
            as: "booking_package",
            required: true,
            where: {
              bookingType: "package",
              ...paidInPeriod(),
            },
          },
        ],
        order: [["id", "ASC"]],
      });
      const byBooking = new Map();
      for (const item of items) {
        const booking = item.booking_package;
        if (!byBooking.has(booking.id)) {
          byBooking.set(booking.id, { booking, items: [], price: 0 });
        }
        const share = byBooking.get(booking.id);
        share.items.push(toReceiptPackageItem(item));
        share.price += Number(item.perPrice || 0);
      }
      packageShares.push(...byBooking.values());
    }

    const MONTH_NAMES = [
      "January", "February", "March", "April", "May", "June",
      "July", "August", "September", "October", "November", "December",
    ];

    // Receipt date & time in Malaysia time (timestamps are real UTC),
    // e.g. "14-10-2026, 04:25 PM".
    const formatReceiptDateTime = (value) => {
      const t = new Date(value);
      if (Number.isNaN(t.getTime())) return "-";
      const my = new Date(t.getTime() + 8 * 60 * 60 * 1000);
      const dd = String(my.getUTCDate()).padStart(2, "0");
      const mm = String(my.getUTCMonth() + 1).padStart(2, "0");
      const h = my.getUTCHours();
      const min = String(my.getUTCMinutes()).padStart(2, "0");
      return `${dd}-${mm}-${my.getUTCFullYear()}, ${String(h % 12 || 12).padStart(2, "0")}:${min} ${h >= 12 ? "PM" : "AM"}`;
    };

    // Booking date (when it was made), e.g. "14-10-2026", Malaysia time.
    const formatBookingDate = (value) => {
      const text = formatReceiptDateTime(value);
      return text === "-" ? "-" : text.split(",")[0];
    };

    // One statement line per receipt, bank-statement style: date (+ time),
    // a description (title + booking details), pax and amount. `items` are
    // the package items to list (this company's own only, when scoped).
    const TYPE_TITLES = {
      activity: "ACTIVITY",
      accommodation: "ACCOMMODATION",
      package: "PACKAGE",
    };
    // The statement description is English only ("1 malam/night" → "1 night").
    const englishNights = (text) => String(text || "").replace(/malam\//g, "");
    const toRow = (b, price, items = []) => {
      const paidAt = b.receiptCreatedAt || b.created_at;
      // Month in Malaysia time, so a receipt just after midnight on the 1st
      // isn't counted in the previous month.
      const myTime = new Date(new Date(paidAt).getTime() + 8 * 60 * 60 * 1000);
      const rawType = String(b.bookingType || "activity").toLowerCase();
      const receiptDateTime = formatReceiptDateTime(paidAt);
      const [receiptDate, receiptTime = ""] = receiptDateTime.split(", ");

      const details = [
        `Receipt No: ${b.legacyReceiptId || `BA_${String(b.id).padStart(3, "0")}`}`,
        `Customer: ${b.touristFullName || "-"}`,
        `Booked: ${formatBookingDate(b.created_at)}`,
      ];
      let name = b.productName || "-";
      if (rawType === "activity" && b.activityDate) {
        details.push(
          `Activity Date: ${packageItemWhen({ productType: "activity", activityDate: b.activityDate }).main}`,
        );
      } else if (rawType === "accommodation" && b.checkInDate) {
        const stay = packageItemWhen({
          productType: "accommodation",
          checkInDate: b.checkInDate,
          checkOutDate: b.checkOutDate,
        });
        details.push(`Stay: ${stay.main}${stay.sub ? ` (${englishNights(stay.sub)})` : ""}`);
      } else if (rawType === "package") {
        const names = items.map((it) => it.description).filter(Boolean);
        name = names.join(", ") || "-";
        items.forEach((it) => {
          const when = packageItemWhen(it);
          details.push(
            `• ${it.description || "-"}${when.main !== "-" ? ` — ${when.main}` : ""}${when.sub ? ` (${englishNights(when.sub)})` : ""}`,
          );
        });
      }

      return {
        year: myTime.getUTCFullYear(),
        month: MONTH_NAMES[myTime.getUTCMonth()],
        receiptDate,
        receiptTime,
        receiptDateTime,
        bookingDate: formatBookingDate(b.created_at),
        title:
          rawType === "package"
            ? TYPE_TITLES.package
            : `${TYPE_TITLES[rawType] || rawType.toUpperCase()} — ${String(name).toUpperCase()}`,
        details,
        // Listed in receipt order, oldest first.
        sortTime: new Date(paidAt).getTime() || 0,
        // Kept for the summary table (grouped by name + type).
        type: rawType.charAt(0).toUpperCase() + rawType.slice(1),
        name,
        noOfPax:
          Number(b.noOfPaxAntarbangsa || 0) + Number(b.noOfPaxDomestik || 0),
        totalPrice: Number(price || 0).toFixed(2),
      };
    };

    const transactions = [
      ...bookings.map((b) =>
        toRow(
          b,
          b.totalPrice,
          (b.package_companies || []).map(toReceiptPackageItem),
        ),
      ),
      ...packageShares.map((share) =>
        toRow(share.booking, share.price, share.items),
      ),
    ]
      .sort((a, b) => a.sortTime - b.sortTime)
      .map(({ sortTime, ...row }) => row);

    // Transaction table grouped by receipt month (rows are already in receipt
    // order), each with its own subtotal.
    const monthGroups = [];
    for (const row of transactions) {
      const label = `${row.month} ${row.year}`;
      let group = monthGroups[monthGroups.length - 1];
      if (!group || group.label !== label) {
        group = { label, rows: [], totalPax: 0, totalRevenue: 0 };
        monthGroups.push(group);
      }
      group.rows.push(row);
      group.totalPax += Number(row.noOfPax || 0);
      group.totalRevenue += Number(row.totalPrice || 0);
    }
    monthGroups.forEach((g) => {
      g.totalRevenue = g.totalRevenue.toFixed(2);
    });

    // Period = the months asked for (not the first/last transaction found,
    // which hid empty months at either end).
    const fromDate = `${MONTH_NAMES[parsedFrom - 1]} ${parsedYear}`;
    const toDate = `${MONTH_NAMES[parsedTo - 1]} ${parsedYear}`;
    const typeLabel = {
      all: "Semua/All",
      activity: "Aktiviti/Activity",
      accommodation: "Penginapan/Accommodation",
      package: "Pakej/Package",
    }[normalizedType] || normalizedType;

    // Created at date
    const now = new Date();
    const createdAt = `${now.getDate()} ${MONTH_NAMES[now.getMonth()]} ${now.getFullYear()}`;

    // Summary: group by name + type
    const groupMap = new Map();
    for (const t of transactions) {
      const key = `${t.name}||${t.type}`;
      if (!groupMap.has(key)) {
        groupMap.set(key, { name: t.name, type: t.type, totalPax: 0, totalRevenue: 0 });
      }
      const g = groupMap.get(key);
      g.totalPax += Number(t.noOfPax);
      g.totalRevenue += parseFloat(t.totalPrice);
    }
    const summary = Array.from(groupMap.values()).map((g, i) => ({
      no: i + 1,
      name: g.name,
      type: g.type,
      totalPax: g.totalPax,
      totalRevenue: g.totalRevenue.toFixed(2),
    }));
    const overallTotal = {
      totalPax: summary.reduce((s, g) => s + g.totalPax, 0),
      totalRevenue: summary.reduce((s, g) => s + parseFloat(g.totalRevenue), 0).toFixed(2),
    };

    return {
      company: company
        ? {
            name: company.company_name || "-",
            address: company.address || "-",
            location: company.location || "-",
            contactNo: company.contact_no || "-",
            establishedYear: new Date(company.created_at).getFullYear(),
            logoBase64: readAsBase64DataUri(company.operator_logo_image),
          }
        : null,
      ownerName,
      year: parsedYear,
      type: normalizedType,
      typeLabel,
      createdAt,
      fromDate,
      toDate,
      transactions,
      monthGroups,
      summary,
      overallTotal,
    };
  }
}

module.exports = new BookingsService();
