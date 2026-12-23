-- MySQL dump 10.13  Distrib 8.4.3, for Linux (x86_64)
--
-- Host: db.example.com    Database: shop
-- ------------------------------------------------------
DROP TABLE IF EXISTS `notes`;
CREATE TABLE `notes` (
  `body` varchar(191) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_ja_0900_as_cs;
INSERT INTO `notes` VALUES ('さくら');

-- Dump completed on 2026-12-20 10:00:00
