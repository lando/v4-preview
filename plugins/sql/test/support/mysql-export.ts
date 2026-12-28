export const MYSQL_NATIVE_HEADER =
  "-- MySQL dump 10.13  Distrib 8.4.13, for Linux (x86_64)\n" +
  "--\n-- Host: localhost    Database: sql-app\n" +
  "-- ------------------------------------------------------\n-- Server version\t8.4.13\n\n";

export const MARIADB_NATIVE_HEADER =
  "/*M!999999\\- enable the sandbox mode */ \n" +
  "-- MariaDB dump 10.19-11.4.14-MariaDB, for debian-linux-gnu (x86_64)\n" +
  "--\n-- Host: localhost    Database: sql-app\n" +
  "-- ------------------------------------------------------\n-- Server version\t11.4.14-MariaDB\n\n";

export const MYSQL_DUMP_BODY = "SELECT 1;\n-- Dump completed on 2026-12-25 00:00:00\n";

export const MYSQL_DEFAULTS_ROW = "utf8mb4\tutf8mb4_unicode_ci\n";

export const MYSQL_DEFAULTS_STATEMENT = "ALTER DATABASE CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;\n";
