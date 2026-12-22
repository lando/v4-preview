-- MySQL dump 10.13  Distrib 8.4.3, for Linux (x86_64)
--
-- Host: db.example.com    Database: shop
-- ------------------------------------------------------
/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */;
/*!50503 SET NAMES utf8mb4 */;
/*!40101 SET @OLD_SQL_MODE=@@SQL_MODE, SQL_MODE='NO_AUTO_VALUE_ON_ZERO' */;

DROP TABLE IF EXISTS `notes`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `notes` (
  `id` int NOT NULL,
  `body` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs NOT NULL,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

LOCK TABLES `notes` WRITE;
INSERT INTO `notes` VALUES (1,'it\'s\n) COLLATE=utf8mb4_0900_ai_ci;');
UNLOCK TABLES;
/*!50003 DROP FUNCTION IF EXISTS `same` */;
DELIMITER ;;
CREATE FUNCTION `same`(p varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs) RETURNS varchar(20) CHARSET utf8mb4 COLLATE utf8mb4_0900_as_cs
    NO SQL
RETURN p ;;
DELIMITER ;
/*!40101 SET SQL_MODE=@OLD_SQL_MODE */;
/*!40101 SET CHARACTER_SET_CLIENT=@OLD_CHARACTER_SET_CLIENT */;

-- Dump completed on 2026-12-20 10:00:00
