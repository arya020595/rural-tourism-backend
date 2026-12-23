const { DataTypes } = require("sequelize");
const sequelize = require("../config/db");

const Booking = sequelize.define(
  "booking",
  {
    id: {
      type: DataTypes.BIGINT,
      autoIncrement: true,
      primaryKey: true,
    },
    idempotencyKey: {
      type: DataTypes.STRING(36),
      allowNull: true,
      defaultValue: null,
      field: "idempotency_key",
    },
    legacyReceiptId: {
      type: DataTypes.STRING(255),
      allowNull: true,
      defaultValue: null,
      field: "legacy_receipt_id",
    },
    version: {
      type: DataTypes.INTEGER,
      allowNull: false,
      defaultValue: 0,
    },
    bookingType: {
      type: DataTypes.ENUM("activity", "accommodation", "package"),
      allowNull: false,
      field: "booking_type",
    },
    customerType: {
      type: DataTypes.ENUM("tourist", "company"),
      allowNull: false,
      defaultValue: "tourist",
      field: "customer_type",
    },
    touristFullName: {
      type: DataTypes.STRING(255),
      allowNull: true,
      field: "tourist_full_name",
    },
    citizenship: {
      type: DataTypes.STRING(100),
      allowNull: true,
    },
    noOfPaxAntarbangsa: {
      type: DataTypes.INTEGER,
      allowNull: true,
      defaultValue: 0,
      field: "no_of_pax_antarbangsa",
      validate: {
        min: 0,
      },
    },
    noOfPaxDomestik: {
      type: DataTypes.INTEGER,
      allowNull: true,
      defaultValue: 0,
      field: "no_of_pax_domestik",
      validate: {
        min: 0,
      },
    },
    productId: {
      type: DataTypes.INTEGER,
      allowNull: true,
      field: "product_id",
    },
    productName: {
      type: DataTypes.STRING(255),
      allowNull: true,
      field: "product_name",
    },
    activityDate: {
      type: DataTypes.DATE,
      allowNull: true,
      field: "activity_date",
    },
    totalPrice: {
      type: DataTypes.DECIMAL(12, 2),
      allowNull: true,
      field: "total_price",
    },
    totalDeposit: {
      type: DataTypes.DECIMAL(12, 2),
      allowNull: true,
      field: "total_deposit",
    },
    userId: {
      type: DataTypes.INTEGER,
      allowNull: true,
      field: "user_id",
    },
    userFullname: {
      type: DataTypes.STRING(255),
      allowNull: false,
      field: "user_fullname",
    },
    checkInDate: {
      type: DataTypes.DATEONLY,
      allowNull: true,
      field: "check_in_date",
    },
    checkOutDate: {
      type: DataTypes.DATEONLY,
      allowNull: true,
      field: "check_out_date",
    },
    checkInTime: {
      type: DataTypes.TIME,
      allowNull: true,
      field: "check_in_time",
    },
    checkOutTime: {
      type: DataTypes.TIME,
      allowNull: true,
      field: "check_out_time",
    },
    totalOfNight: {
      type: DataTypes.INTEGER,
      allowNull: true,
      field: "total_of_night",
      validate: {
        min: 0,
      },
    },
    status: {
      type: DataTypes.STRING(50),
      allowNull: false,
      defaultValue: "booked",
    },
    receiptCreatedAt: {
      type: DataTypes.DATE,
      allowNull: true,
      field: "receipt_created_at",
    },
    recalledBy: {
      type: DataTypes.STRING,
      allowNull: true,
      field: "recalled_by",
    },
    recalledAt: {
      type: DataTypes.DATE,
      allowNull: true,
      field: "recalled_at",
    },
    operatorName: {
      type: DataTypes.STRING(255),
      allowNull: true,
      field: "operator_name",
    },
    companyId: {
      type: DataTypes.INTEGER,
      allowNull: true,
      field: "company_id",
    },
    companyName: {
      type: DataTypes.STRING(255),
      allowNull: true,
      field: "company_name",
    },
    phoneNumber: {
      type: DataTypes.STRING(20),
      allowNull: true,
      field: "phone_number",
    },
    email: {
      type: DataTypes.STRING(255),
      allowNull: true,
      field: "email",
    },
  },
  {
    tableName: "bookings",
    timestamps: true,
    createdAt: "created_at",
    updatedAt: "updated_at",
  },
);

module.exports = Booking;
