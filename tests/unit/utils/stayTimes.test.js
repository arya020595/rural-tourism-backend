const bookingsService = require("../../../services/bookingsService");
const { bookingValidator } = require("../../../validators/bookingValidator");
const { normalizeTimeOnly } = require("../../../utils/normalizers");
const { packageItemWhen } = require("../../../utils/packageItemFormat");

describe("optional stay times", () => {
  test("normalizeTimeOnly accepts 24h times only", () => {
    expect(normalizeTimeOnly("15:00")).toBe("15:00:00");
    expect(normalizeTimeOnly("00:00:00")).toBe("00:00:00");
    for (const bad of ["", null, undefined, "25:00", "3:00 PM"]) {
      expect(normalizeTimeOnly(bad)).toBeNull();
    }
  });

  test("package text shows each time only when set, midnight included", () => {
    const stay = { productType: "accommodation", checkInDate: "2026-12-24", checkOutDate: "2026-12-26" };
    expect(packageItemWhen(stay).main).toBe("24-12-2026 – 26-12-2026");
    expect(packageItemWhen({ ...stay, checkInTime: "15:00:00" }).main).toBe("24-12-2026, 03:00 PM – 26-12-2026");
    expect(packageItemWhen({ ...stay, checkOutTime: "00:00:00" }).main).toBe("24-12-2026 – 26-12-2026, 12:00 AM");
  });

  test("update keeps a missing time, clears an empty one, saves a valid one", () => {
    expect(bookingsService.buildUpdatePayload({})).not.toHaveProperty("checkInTime");
    expect(bookingsService.buildUpdatePayload({ check_in_time: "" }).checkInTime).toBeNull();
    expect(bookingsService.buildUpdatePayload({ check_out_time: "12:00" }).checkOutTime).toBe("12:00:00");
  });

  test("an invalid time is rejected", () => {
    expect(bookingValidator.validateUpdate({ check_in_time: "25:00" }).isValid).toBe(false);
    expect(bookingValidator.validateUpdate({ check_in_time: null }).isValid).toBe(true);
    expect(() =>
      bookingsService.normalizePackageItemDates({ product_type: "accommodation", check_in_time: "3pm" }),
    ).toThrow(/check_in_time/);
  });

  test("package items keep times for a stay and drop them for an activity", () => {
    const item = { check_in_time: "15:00", check_out_time: "12:00" };
    expect(bookingsService.normalizePackageItemDates({ ...item, product_type: "accommodation" }))
      .toMatchObject({ checkInTime: "15:00:00", checkOutTime: "12:00:00" });
    expect(bookingsService.normalizePackageItemDates({ ...item, product_type: "activity" }))
      .toMatchObject({ checkInTime: null, checkOutTime: null });
  });
});
