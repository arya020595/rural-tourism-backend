"use strict";

// Optional planned check-in / check-out time of an accommodation stay.
const TABLES = ["bookings", "booking_package_companies", "quotation_items"];
const COLUMNS = ["check_in_time", "check_out_time"];

module.exports = {
  async up(queryInterface, Sequelize) {
    for (const table of TABLES) {
      for (const column of COLUMNS) {
        await queryInterface.addColumn(table, column, { type: Sequelize.TIME, allowNull: true });
      }
    }
  },

  async down(queryInterface) {
    for (const table of TABLES) {
      for (const column of COLUMNS) {
        await queryInterface.removeColumn(table, column);
      }
    }
  },
};
